// dynamics.worklet.js - The alternative dynamics stages (1.5.0, decision D-01), each an AudioWorkletProcessor:
//
//   band-leveler       a leveler that acts only below 150 Hz: the "Bass only" mode of the AUTO stage
//   loudness-match     trims the gain so the processed music is as loud as the untouched tab: the MATCH stage
//   lookahead-limiter  a peak limiter that sees 5 ms ahead and never lets a sample over its ceiling: the "Look-ahead" mode
//                      (with processorOptions.truePeak it also keeps the peaks between samples under it, 1.5.13)
//
// None of them is in the signal path unless its mode is selected (offscreen.js routes around them with gains), so the
// default chain is the 1.4.0 chain unchanged. Each posts its working figure to the main thread every ~40 ms for the meters.

const METER_BLOCKS = 16; // 16 x 128 frames = 43 ms at 48 kHz

// B1: Demand-gated worklet meter posts. Defaults ON so standalone unit tests keep full meter output;
// offscreen.js pauses posts while no popup or side panel is polling GET_AUDIO_FRAME.
function bindMeterPort(proc) {
  proc.meterOn = true;
  if (proc.port) {
    proc.port.onmessage = (e) => {
      if (e && e.data && e.data.type === 'meters') proc.meterOn = !!e.data.on;
    };
  }
}

// ---- RBJ biquads (Direct Form I, one state per channel) ----
function coefs(type, f0, Q, fs, gainDb = 0) {
  const w0 = 2 * Math.PI * f0 / fs;
  const cosw = Math.cos(w0), sinw = Math.sin(w0);
  const alpha = sinw / (2 * Q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') {
    b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'highpass') {
    b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else { // highshelf
    const A = Math.pow(10, gainDb / 40), sA = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosw + sA); b1 = -2 * A * ((A - 1) + (A + 1) * cosw); b2 = A * ((A + 1) + (A - 1) * cosw - sA);
    a0 = (A + 1) - (A - 1) * cosw + sA; a1 = 2 * ((A - 1) - (A + 1) * cosw); a2 = (A + 1) - (A - 1) * cosw - sA;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

class Biquad {
  constructor(c) { this.c = c; this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0; }
  run(x) {
    const c = this.c;
    const y = c.b0 * x + c.b1 * this.x1 + c.b2 * this.x2 - c.a1 * this.y1 - c.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

const onePole = (seconds) => 1 - Math.exp(-1 / (seconds * sampleRate));
const dbOf = (ms) => 10 * Math.log10(ms + 1e-20);

// ---- Bass-only leveler ----
// Linkwitz-Riley 4th-order crossover at 150 Hz (two Butterworth sections per band); the two bands sum back flat.
// The low band drives a soft-knee gain computer (threshold -20 dBFS RMS, knee 20 dB, ratio 3.5:1, attack 10 ms,
// release 200 ms, detector 30 ms) and only the low band is turned down. No makeup gain: it never adds loudness.
// The detector measures the stereo energy of the low band, (L^2 + R^2) / 2 (1.5.13). Until 1.5.12 it squared the mono sum
// (L + R) / 2, so bass in opposite polarity on the two sides cancelled in the detector and was never levelled, and wide
// bass read up to 3 dB low. Bass that is the same on both sides (most of it) reads exactly as before.
const XOVER_HZ = 150;
class BandLeveler extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    // Default 1 keeps standalone unit tests bit-exact; offscreen.js parks idle stage via active=0.
    return [{ name: 'active', defaultValue: 1, automationRate: 'k-rate' }];
  }
  constructor() {
    super();
    bindMeterPort(this);
    const lp = coefs('lowpass', XOVER_HZ, Math.SQRT1_2, sampleRate);
    const hp = coefs('highpass', XOVER_HZ, Math.SQRT1_2, sampleRate);
    this.lp = [[new Biquad(lp), new Biquad(lp)], [new Biquad(lp), new Biquad(lp)]];
    this.hp = [[new Biquad(hp), new Biquad(hp)], [new Biquad(hp), new Biquad(hp)]];
    this.aDet = onePole(0.03);
    this.aAtt = onePole(0.01);
    this.aRel = onePole(0.2);
    this.T = -20; this.W = 20; this.R = 3.5;
    this.running = true;
    this.reset();
  }
  reset() {
    for (const pair of [...this.lp, ...this.hp]) {
      for (const f of pair) f.x1 = f.x2 = f.y1 = f.y2 = 0;
    }
    this.ms = 0;
    this.redDb = 0; // current reduction, <= 0
    this.meterMax = 0; this.blocks = 0;
  }
  process(inputs, outputs, params) {
    const isActive = !params || !params.active || params.active[0] > 1e-5;
    if (!isActive) {
      if (this.running) { this.reset(); this.running = false; }
      return true;
    }
    this.running = true;
    const input = inputs[0], output = outputs[0];
    const oL = output[0], oR = output[1] || output[0];
    if (!input || input.length === 0) { oL.fill(0); if (oR !== oL) oR.fill(0); this.tick(0); return true; }
    const L = input[0], R = input[1] || input[0];
    const slope = 1 / this.R - 1;
    let maxRed = 0;
    for (let n = 0; n < L.length; n++) {
      const lowL = this.lp[0][1].run(this.lp[0][0].run(L[n]));
      const lowR = this.lp[1][1].run(this.lp[1][0].run(R[n]));
      const highL = this.hp[0][1].run(this.hp[0][0].run(L[n]));
      const highR = this.hp[1][1].run(this.hp[1][0].run(R[n]));
      this.ms += (0.5 * (lowL * lowL + lowR * lowR) - this.ms) * this.aDet;
      const over = dbOf(this.ms) - this.T;
      let red = 0;
      if (2 * over > this.W) red = slope * over;
      else if (2 * over >= -this.W) { const k = over + this.W / 2; red = slope * k * k / (2 * this.W); }
      this.redDb += (red - this.redDb) * (red < this.redDb ? this.aAtt : this.aRel);
      const g = Math.pow(10, this.redDb / 20);
      oL[n] = highL + lowL * g;
      if (oR !== oL) oR[n] = highR + lowR * g;
      if (-this.redDb > maxRed) maxRed = -this.redDb;
    }
    this.tick(maxRed);
    return true;
  }
  tick(red) {
    if (red > this.meterMax) this.meterMax = red;
    if (++this.blocks >= METER_BLOCKS) {
      if (this.meterOn) this.port.postMessage({ red: this.meterMax });
      this.meterMax = 0; this.blocks = 0;
    }
  }
}

// ---- Loudness match ----
// Input 0: the processed signal (after the leveler, before Master Volume). Input 1: the untouched signal (before the
// HPF). Both are measured with the K-weighting of ITU-R BS.1770 (the measure streaming services use) over about 3 s,
// and the output is input 0 scaled so the two loudnesses agree; the scale moves slowly (0.4 s) and stays within
// -14 .. +6 dB. In silence the last value is held. Never parked: needs ~3 s running history to settle.
class LoudnessMatch extends AudioWorkletProcessor {
  constructor() {
    super();
    bindMeterPort(this);
    const shelf = coefs('highshelf', 1681.974450955533, 0.7071752369554196, sampleRate, 3.999843853973347);
    const hpf = coefs('highpass', 38.13547087602444, 0.5003270373238773, sampleRate);
    const chain = () => [new Biquad(shelf), new Biquad(hpf)];
    this.kProc = [chain(), chain()];
    this.kRef = [chain(), chain()];
    this.msProc = 0; this.msRef = 0;
    this.aMs = onePole(1.5);
    this.aG = onePole(0.4);
    this.g = 1; this.targetDb = 0;
    this.blocks = 0;
  }
  weigh(chains, L, R, n) {
    const a = chains[0][1].run(chains[0][0].run(L[n]));
    const b = chains[1][1].run(chains[1][0].run(R[n]));
    return 0.5 * (a * a + b * b);
  }
  process(inputs, outputs) {
    const proc = inputs[0], ref = inputs[1], output = outputs[0];
    const oL = output[0], oR = output[1] || output[0];
    if (!proc || proc.length === 0) { oL.fill(0); if (oR !== oL) oR.fill(0); this.tick(); return true; }
    const pL = proc[0], pR = proc[1] || proc[0];
    const hasRef = ref && ref.length > 0;
    const rL = hasRef ? ref[0] : null, rR = hasRef ? (ref[1] || ref[0]) : null;
    // B1 exact hoist: targetDb updates only once per block below, so gT is invariant across all 128 samples.
    const gT = Math.pow(10, this.targetDb / 20);
    for (let n = 0; n < pL.length; n++) {
      this.msProc += (this.weigh(this.kProc, pL, pR, n) - this.msProc) * this.aMs;
      if (hasRef) this.msRef += (this.weigh(this.kRef, rL, rR, n) - this.msRef) * this.aMs;
      this.g += (gT - this.g) * this.aG;
      oL[n] = pL[n] * this.g;
      if (oR !== oL) oR[n] = pR[n] * this.g;
    }
    // New target once per block (the averages move slowly); hold in silence.
    if (this.msRef > 1e-7 && this.msProc > 1e-7) {
      this.targetDb = Math.max(-14, Math.min(6, dbOf(this.msRef) - dbOf(this.msProc)));
    }
    this.tick();
    return true;
  }
  tick() {
    if (++this.blocks >= METER_BLOCKS) {
      if (this.meterOn) this.port.postMessage({ trim: 20 * Math.log10(this.g) });
      this.blocks = 0;
    }
  }
}

// ---- Look-ahead limiter ----
// The audio is delayed by L = 5 ms. For every incoming sample the gain that would keep it under the ceiling is computed;
// a sliding minimum over the last L+1 of those, a release of 80 ms that can only raise the gain slowly, and a moving
// average over L+1 samples give the gain applied to the delayed sample. Every term of that average is a minimum over a
// window that contains the delayed sample, so the applied gain is never above what that sample needs: no sample can
// exceed the ceiling, and the gain reaches each peak by a straight 5 ms ramp instead of a step.
//
// True peak (1.5.13, processorOptions.truePeak): the waveform a DAC rebuilds can swing above the samples between them
// (a quarter-rate sine with samples at 0.9 peaks at 1.27, +2.1 dBTP). With the option on, each target also covers the
// peak between the two samples just before the newest one, estimated at 4x oversampling (3 in-between points, 12-tap
// Kaiser-windowed sinc per point, as in ITU-R BS.1770's true-peak meter). That point is 6 samples old, well inside the
// 5 ms window, so the delay stays exactly 5 ms; the sample-peak target is still taken, so no sample can go higher than
// before. Without the option (the default) the output is sample for sample that of 1.5.1 (tests/unit/clicks.test.mjs).
const LA_CEILING = 0.93; // -0.63 dBFS: just under the point where the clean output ceiling starts to bend
const TP_TAPS = 12;
const TP_KERNEL = (() => {
  const half = TP_TAPS / 2, beta = 5;
  const i0 = (x) => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / 2 / k) * (x / 2 / k); s += t; } return s; };
  const out = new Float64Array(3 * TP_TAPS);
  for (let p = 0; p < 3; p++) {
    const phi = (p + 1) / 4;
    let sum = 0;
    for (let i = 0; i < TP_TAPS; i++) {
      const t = i - half + 1 - phi; // tap i weighs the sample t steps from the in-between point
      const r = t / half;
      const c = (Math.sin(Math.PI * t) / (Math.PI * t)) * i0(beta * Math.sqrt(1 - r * r)) / i0(beta);
      out[p * TP_TAPS + i] = c; sum += c;
    }
    for (let i = 0; i < TP_TAPS; i++) out[p * TP_TAPS + i] /= sum; // unity gain at DC
  }
  return out;
})();
// Exact L1 norm across the 3 true-peak phases (Hölder bound: |sum c_i x_i| <= TP_L1_MAX * max |x_i|).
// When every sample in the 12-tap window is <= TP_SKIP_THRESH, interPeak is mathematically < LA_CEILING, so gT === 1.
const TP_L1_MAX = (() => {
  let best = 0;
  for (let p = 0; p < 3 * TP_TAPS; p += TP_TAPS) {
    let s = 0;
    for (let i = 0; i < TP_TAPS; i++) s += Math.abs(TP_KERNEL[p + i]);
    if (s > best) best = s;
  }
  return best;
})();
const TP_SKIP_THRESH = (LA_CEILING / TP_L1_MAX) * 0.999999;

// The highest in-between point of one channel; h holds its last TP_TAPS samples twice over, from `at` oldest first.
function interPeak(h, at) {
  let m = 0;
  for (let p = 0; p < 3 * TP_TAPS; p += TP_TAPS) {
    let y = 0;
    for (let i = 0; i < TP_TAPS; i++) y += TP_KERNEL[p + i] * h[at + i];
    if (y < 0) y = -y;
    if (y > m) m = y;
  }
  return m;
}
class LookaheadLimiter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    // Default 1 keeps standalone unit tests bit-exact; offscreen.js parks idle stage via active=0.
    return [{ name: 'active', defaultValue: 1, automationRate: 'k-rate' }];
  }
  constructor(options) {
    super();
    bindMeterPort(this);
    this.truePeak = !!(options && options.processorOptions && options.processorOptions.truePeak);
    this.hL = new Float64Array(2 * TP_TAPS); this.hR = new Float64Array(2 * TP_TAPS);
    this.L = Math.round(0.005 * sampleRate);
    const N = this.N = this.L + 1;
    this.dL = new Float32Array(N); this.dR = new Float32Array(N);
    // deque (ring). Sample indices are kept as doubles: an Int32Array wrapped after 2^31 samples (6.2 hours at 96 kHz) and
    // the expiry loop below then never ended, which stalled the whole audio engine (fixed in 1.5.2).
    this.qVal = new Float32Array(N + 1); this.qIdx = new Float64Array(N + 1);
    this.box = new Float64Array(N);
    this.aRel = onePole(0.08);
    this.running = true;
    this.reset();
  }
  reset() {
    this.hL.fill(0); this.hR.fill(0); this.hIdx = 0; this.tpHot = 0;
    this.dL.fill(0); this.dR.fill(0); this.dIdx = 0;
    this.qHead = 0; this.qTail = 0;
    this.box.fill(1); this.boxIdx = 0; this.boxSum = this.N;
    this.rel = 1;
    this.n = 0; this.since = 0;
    this.meterMin = 1; this.blocks = 0;
  }
  process(inputs, outputs, params) {
    const isActive = !params || !params.active || params.active[0] > 1e-5;
    if (!isActive) {
      if (this.running) { this.reset(); this.running = false; }
      return true;
    }
    this.running = true;
    const input = inputs[0], output = outputs[0];
    const oL = output[0], oR = output[1] || output[0];
    const silent = !input || input.length === 0;
    const L = silent ? null : input[0], R = silent ? null : (input[1] || input[0]);
    const N = this.N, cap = N + 1;
    let minG = 1;
    for (let i = 0; i < oL.length; i++) {
      const xL = silent ? 0 : L[i], xR = silent ? 0 : R[i];
      let peak = Math.max(Math.abs(xL), Math.abs(xR));
      if (this.truePeak) {
        const k = this.hIdx;
        this.hL[k] = this.hL[k + TP_TAPS] = xL; this.hR[k] = this.hR[k + TP_TAPS] = xR;
        this.hIdx = k + 1 === TP_TAPS ? 0 : k + 1;
        if (peak > TP_SKIP_THRESH) this.tpHot = TP_TAPS;
        if (this.tpHot > 0) {
          const ip = Math.max(interPeak(this.hL, this.hIdx), interPeak(this.hR, this.hIdx));
          if (ip > peak) peak = ip;
          this.tpHot--;
        }
      }
      const gT = peak > LA_CEILING ? LA_CEILING / peak : 1;
      // sliding minimum over the last N targets (monotonic deque)
      while (this.qTail !== this.qHead) {
        const back = this.qTail === 0 ? cap - 1 : this.qTail - 1;
        if (this.qVal[back] >= gT) this.qTail = back; else break;
      }
      this.qVal[this.qTail] = gT; this.qIdx[this.qTail] = this.n;
      if (++this.qTail === cap) this.qTail = 0;
      while (this.qIdx[this.qHead] <= this.n - N) {
        if (++this.qHead === cap) this.qHead = 0;
      }
      const m = this.qVal[this.qHead];
      // release: fall at once, rise slowly
      this.rel = m < this.rel ? m : this.rel + (m - this.rel) * this.aRel;
      // moving average over N
      this.boxSum += this.rel - this.box[this.boxIdx];
      this.box[this.boxIdx] = this.rel;
      this.boxIdx = this.boxIdx + 1 === N ? 0 : this.boxIdx + 1;
      const g = this.boxSum / N;
      // delayed sample out, new sample in
      const yL = this.dL[this.dIdx] * g, yR = this.dR[this.dIdx] * g;
      this.dL[this.dIdx] = xL; this.dR[this.dIdx] = xR;
      this.dIdx = this.dIdx + 1 === N ? 0 : this.dIdx + 1;
      oL[i] = yL; if (oR !== oL) oR[i] = yR;
      if (g < minG) minG = g;
      this.n++;
    }
    // re-sum the window now and then so rounding cannot drift the average
    if (++this.since >= 2048) { let s = 0; for (let k = 0; k < N; k++) s += this.box[k]; this.boxSum = s; this.since = 0; }
    if (minG < this.meterMin) this.meterMin = minG;
    if (++this.blocks >= METER_BLOCKS) {
      if (this.meterOn) this.port.postMessage({ red: -20 * Math.log10(this.meterMin) });
      this.meterMin = 1; this.blocks = 0;
    }
    return true;
  }
}

registerProcessor('band-leveler', BandLeveler);
registerProcessor('loudness-match', LoudnessMatch);
registerProcessor('lookahead-limiter', LookaheadLimiter);

// ---- Bass guard (two stages selected together) ----
// Keep the highs out of the bass detector and vice versa. Both stages use
// stereo-linked gains and the same flat-summing LR4 split as Bass only.
class GuardSplit {
  constructor() {
    const lp = coefs('lowpass', XOVER_HZ, Math.SQRT1_2, sampleRate);
    const hp = coefs('highpass', XOVER_HZ, Math.SQRT1_2, sampleRate);
    this.lo1 = new Biquad(lp); this.lo2 = new Biquad(lp);
    this.hi1 = new Biquad(hp); this.hi2 = new Biquad(hp);
  }
  run(x) {
    this.lo = this.lo2.run(this.lo1.run(x));
    this.hi = this.hi2.run(this.hi1.run(x));
  }
  clear() {
    for (const f of [this.lo1, this.lo2, this.hi1, this.hi2]) f.x1 = f.x2 = f.y1 = f.y2 = 0;
  }
}

class GuardStage extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'active', defaultValue: 0, automationRate: 'k-rate' }];
  }
  constructor() {
    super();
    this.left = new GuardSplit();
    this.right = new GuardSplit();
    this.running = false;
  }
  active(params) {
    // Fade the parallel path out before parking it. Never replay a stale tail.
    if (params.active[0] > 1e-5) return this.running = true;
    if (this.running) {
      this.left.clear(); this.right.clear();
      this.reset();
      this.running = false;
    }
    return false;
  }
}

// Gain of Full band on a steady 1 kHz sine, measured at 1 dB peak steps
// from -18 through +24 dBFS in Chrome. Below the knee it is constant.
const VOICE_DB = [
  2.86, 2.85, 2.82, 2.76, 2.67, 2.56, 2.43, 2.27, 2.08, 1.86, 1.61,
  1.32, 1.00, 0.64, 0.24, -0.20, -0.68, -1.21, -1.78, -2.40, -3.06, -3.74,
  -4.43, -5.13, -5.83, -6.53, -7.23, -7.93, -8.63, -9.32, -10.02, -10.72,
  -11.41, -12.09, -12.77, -13.45, -14.13, -14.80, -15.47, -16.18, -16.89, -17.61, -18.32
];
class VoiceLeveler extends GuardStage {
  constructor() {
    super();
    this.lowGain = 10 ** (2.87 / 20);
    this.decay = Math.exp(-1 / (0.060 * sampleRate));
    this.attack = onePole(0.010 / 16);
    this.release = onePole(0.200 / 16);
    this.high = new Float64Array(32);
    this.reset();
  }
  reset() {
    this.env = 0;
    this.db = VOICE_DB[0];
    this.gain = 10 ** (this.db / 20);
  }
  process(inputs, outputs, params) {
    if (!this.active(params)) return true; // worklet outputs start each block at zero
    const L = inputs[0][0], R = inputs[0][1] || L;
    const out = outputs[0], a = this.left, b = this.right;
    for (let start = 0; start < out[0].length; start += 16) {
      const end = Math.min(start + 16, out[0].length);
      for (let i = start, k = 0; i < end; i++, k += 2) {
        a.run(L ? L[i] : 0); b.run(R ? R[i] : 0);
        this.env = Math.max(Math.abs(a.hi), Math.abs(b.hi), this.env * this.decay);
        this.high[k] = a.hi; this.high[k + 1] = b.hi;
        out[0][i] = a.lo * this.lowGain;
        if (out[1]) out[1][i] = b.lo * this.lowGain;
      }
      const x = Math.min(42, Math.max(0, 20 * Math.log10(this.env + 1e-9) + 18));
      const j = Math.min(41, Math.floor(x));
      const target = VOICE_DB[j] + (x - j) * (VOICE_DB[j + 1] - VOICE_DB[j]);
      this.db += (target - this.db) * (target < this.db ? this.attack : this.release);
      const gain = 10 ** (this.db / 20), step = (gain - this.gain) / (end - start);
      for (let i = start, k = 0; i < end; i++, k += 2) {
        this.gain += step;
        out[0][i] += this.high[k] * this.gain;
        if (out[1]) out[1][i] += this.high[k + 1] * this.gain;
      }
      this.gain = gain;
    }
    return true;
  }
}

// After MATCH and Master, reserve room for the louder channel's upper band.
// Smooth the minimum gain over a 2 ms window. The final limiter and ceiling
// still protect the sum, including when the upper band alone is very loud.
class BassGuard extends GuardStage {
  constructor() {
    super();
    bindMeterPort(this);
    const n = this.size = Math.round(0.002 * sampleRate) + 1;
    this.lowL = new Float32Array(n); this.lowR = new Float32Array(n);
    this.highL = new Float32Array(n); this.highR = new Float32Array(n);
    this.minima = new Float64Array(n + 1);
    this.indices = new Float64Array(n + 1);
    this.box = new Float64Array(n);
    this.decay = Math.exp(-1 / (0.200 * sampleRate));
    this.release = onePole(0.250);
    this.reset();
  }
  reset() {
    this.lowL.fill(0); this.lowR.fill(0); this.highL.fill(0); this.highR.fill(0);
    this.box.fill(1); this.sum = this.size;
    this.pos = this.head = this.tail = this.frame = this.blocks = this.env = 0;
    this.gain = this.meter = 1;
  }
  process(inputs, outputs, params) {
    if (!this.active(params)) return true;
    const L = inputs[0][0], R = inputs[0][1] || L;
    const out = outputs[0], a = this.left, b = this.right, n = this.size, cap = n + 1;
    for (let i = 0; i < out[0].length; i++, this.frame++) {
      a.run(L ? L[i] : 0); b.run(R ? R[i] : 0);
      this.env = Math.max(Math.abs(a.hi), Math.abs(b.hi), this.env * this.decay);
      const room = Math.max(0.25, 0.93 - this.env);
      const peak = Math.max(Math.abs(a.lo), Math.abs(b.lo));
      const target = peak > room ? room / peak : 1;

      // Monotone deque, expiring before insertion so a full ring never looks empty.
      if (this.head !== this.tail && this.indices[this.head] <= this.frame - n) {
        if (++this.head === cap) this.head = 0;
      }
      while (this.tail !== this.head) {
        const prev = this.tail === 0 ? cap - 1 : this.tail - 1;
        if (this.minima[prev] < target) break;
        this.tail = prev;
      }
      this.minima[this.tail] = target; this.indices[this.tail] = this.frame;
      if (++this.tail === cap) this.tail = 0;
      const min = this.minima[this.head], pos = this.pos;
      this.gain = min < this.gain ? min : this.gain + (min - this.gain) * this.release;
      this.sum += this.gain - this.box[pos];
      this.box[pos] = this.gain;
      const gain = this.sum / n;
      this.meter = Math.min(this.meter, gain);
      out[0][i] = this.lowL[pos] * gain + this.highL[pos];
      if (out[1]) out[1][i] = this.lowR[pos] * gain + this.highR[pos];
      this.lowL[pos] = a.lo; this.lowR[pos] = b.lo;
      this.highL[pos] = a.hi; this.highR[pos] = b.hi;
      this.pos = pos + 1 === n ? 0 : pos + 1;
    }
    if (++this.blocks % METER_BLOCKS === 0) {
      if (this.meterOn) this.port.postMessage({ red: -20 * Math.log10(Math.max(1e-10, this.meter)) });
      this.meter = 1;
      if (this.blocks >= 2048) {
        this.sum = this.blocks = 0;
        for (let k = 0; k < n; k++) this.sum += this.box[k];
      }
    }
    return true;
  }
}
registerProcessor('voice-leveler', VoiceLeveler);
registerProcessor('bass-guard', BassGuard);
