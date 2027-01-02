// Offline render of Movie Sound's real audio graph: no browser, no AudioContext, no audio device.
//
// - bridge/bridge.js is loaded the way the repo's other tests load it (exports stripped, run in a vm sandbox), and its
//   own wireGraph() builds the chain, so the routing, the stage switches and every parameter value are the bridge's.
// - bridge/dynamics.worklet.js runs as-is: its three AudioWorkletProcessors are instantiated from the file.
// - The built-in nodes follow Chrome: BiquadFilterNode uses the Web Audio spec formulas (lowpass/highpass Q in dB,
//   shelves with S = 1, peaking with linear Q), DynamicsCompressorNode follows Blink's DynamicsCompressorKernel (6 ms
//   pre-delay, knee curve, auto makeup gain, adaptive release, 32-frame envelope divisions), WaveShaperNode follows the
//   spec curve mapping (inputs beyond +/-1 take the curve's end values), with 4x oversampling where the bridge asks.
//
// Nothing here writes anywhere or opens a device.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BLOCK = 128;
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ------------------------------------------------------------------ the real bridge and worklets

const EXPOSE = `
;globalThis.__movieSound = {
  wireGraph, applyPresetToGraph, applyDynamicsToGraph, presetParams, normaliseDynamics, DSP_SPEC,
  makeCeilingCurve, makeWarmCurve, FACTORY_PRESETS, STARTUP_PRESET_NAME, STARTUP_DYNAMICS, DEFAULT_DYNAMICS,
  LEVEL_BANDS, CEILING_KNEE, CEILING_MAX,
  appliedReductions: typeof appliedReductions === 'function' ? appliedReductions : null,
  appliedTrim: typeof appliedTrim === 'function' ? appliedTrim : null,
  validChromeParams: typeof validChromeParams === 'function' ? validChromeParams : null,
  validChromeDynamics: typeof validChromeDynamics === 'function' ? validChromeDynamics : null,
  chromeEffectiveParams: typeof chromeEffectiveParams === 'function' ? chromeEffectiveParams : null
};`;

export function loadBridge({ chromeSettings = true } = {}) {
  const sandbox = {
    console, Math, JSON, Object, Number, Array, String, Boolean, Symbol, Error, TypeError, Promise, Map, Set,
    Float32Array, Float64Array, Uint8Array, Int32Array, isFinite, isNaN, parseFloat, parseInt,
    setTimeout, clearTimeout,
    // wireGraph calls `new AudioWorkletNode(ctx, name, options)`: hand that to the simulated context.
    AudioWorkletNode: function AudioWorkletNode(ctx, name, options) { return ctx.createWorkletNode(name, options); }
  };
  vm.createContext(sandbox);
  if (chromeSettings) vm.runInContext(read('bridge/chrome-settings.js'), sandbox, { filename: 'chrome-settings.js' });
  vm.runInContext(read('bridge/bridge.js').replace(/^export /gm, '') + EXPOSE, sandbox, { filename: 'bridge.js' });
  const api = sandbox.__movieSound;
  api.chromeSettings = sandbox.CHROME_AUDIO_SETTINGS || null;
  return api;
}

export function loadWorklets(sampleRate) {
  const registry = {};
  class AudioWorkletProcessor {
    constructor() { this.port = { onmessage: null, postMessage() {} }; }
  }
  const sandbox = {
    Math, Float32Array, Float64Array, Array, Object, Number, console, sampleRate, AudioWorkletProcessor,
    registerProcessor: (name, cls) => { registry[name] = cls; }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('bridge/dynamics.worklet.js'), sandbox, { filename: 'dynamics.worklet.js' });
  return registry;
}

// ------------------------------------------------------------------ AudioParam and nodes

class Param {
  constructor(v, ctx = null) {
    this._value = v;
    this.defaultValue = v;
    this.ctx = ctx;
    this._events = [];
    if (ctx) ctx.params.push(this);
  }
  get value() { return this._value; }
  set value(v) {
    if (this._value !== v) {
      this._value = v;
      if (this.ctx) this.ctx.paramVersion++;
    }
  }
  hasPending() { return this._events.length > 0; }
  _schedule(v, t) {
    if (this.ctx && typeof t === 'number' && t > this.ctx.currentTime) {
      this._events.push({ t, v });
      this._events.sort((a, b) => a.t - b.t);
      this.ctx.paramVersion++;
      return;
    }
    this.value = v;
  }
  setTargetAtTime(v, t) { this._schedule(v, t); }
  setValueAtTime(v, t) { this._schedule(v, t); }
  linearRampToValueAtTime(v, t) { this._schedule(v, t); }
  cancelScheduledValues(t = 0) {
    const before = this._events.length;
    this._events = this._events.filter((e) => e.t < t);
    if (this.ctx && this._events.length !== before) this.ctx.paramVersion++;
  }
  advance(now) {
    while (this._events.length && this._events[0].t <= now) {
      const ev = this._events.shift();
      this._value = ev.v;
      if (this.ctx) this.ctx.paramVersion++;
    }
  }
}

const ZERO = new Float32Array(BLOCK);

class Node {
  constructor(ctx, kind) {
    this.ctx = ctx;
    this.kind = kind;
    this.inputs = [[]];
    this.out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    this.id = ctx.nodes.length;
    ctx.nodes.push(this);
  }
  connect(dest, output = 0, input = 0) {
    while (dest.inputs.length <= input) dest.inputs.push([]);
    if (!dest.inputs[input].includes(this)) {
      dest.inputs[input].push(this);
      this.ctx.topologyVersion++;
    }
    return dest;
  }
  disconnect(dest) {
    if (dest && dest.inputs) {
      for (const slot of dest.inputs) {
        const idx = slot.indexOf(this);
        if (idx >= 0) {
          slot.splice(idx, 1);
          this.ctx.topologyVersion++;
        }
      }
      return;
    }
    for (const node of this.ctx.nodes) {
      for (const slot of node.inputs) {
        const idx = slot.indexOf(this);
        if (idx >= 0) {
          slot.splice(idx, 1);
          this.ctx.topologyVersion++;
        }
      }
    }
  }
  // Sum of everything connected to input `i`, or null when nothing is connected (an unconnected input).
  mix(i, scratch) {
    const ups = this.inputs[i] || [];
    if (ups.length === 0) return null;
    if (ups.length === 1) return ups[0].out;
    const [L, R] = scratch;
    L.set(ups[0].out[0]); R.set(ups[0].out[1]);
    for (let u = 1; u < ups.length; u++) {
      const a = ups[u].out[0], b = ups[u].out[1];
      for (let n = 0; n < BLOCK; n++) { L[n] += a[n]; R[n] += b[n]; }
    }
    return scratch;
  }
}

class SourceNode extends Node {
  constructor(ctx) { super(ctx, 'source'); this.L = null; this.R = null; this.pos = 0; }
  render() {
    const [oL, oR] = this.out;
    for (let n = 0; n < BLOCK; n++) {
      const i = this.pos + n;
      oL[n] = i < this.L.length ? this.L[i] : 0;
      oR[n] = i < this.R.length ? this.R[i] : 0;
    }
    this.pos += BLOCK;
  }
}

class GainNode extends Node {
  constructor(ctx) { super(ctx, 'gain'); this.gain = new Param(1, ctx); this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)]; }
  render() {
    const x = this.mix(0, this.scratch) || [ZERO, ZERO];
    const g = this.gain.value, [oL, oR] = this.out;
    for (let n = 0; n < BLOCK; n++) { oL[n] = x[0][n] * g; oR[n] = x[1][n] * g; }
  }
}

// Web Audio BiquadFilterNode coefficients (spec section "Filters characteristics"; Blink biquad.cc does the same).
export function biquadCoefficients(type, frequency, Q, gainDb, fs) {
  const nyq = fs / 2;
  const f = Math.max(0, Math.min(1, frequency / nyq));
  const A = Math.pow(10, gainDb / 40);
  if (f <= 0 || f >= 1) {
    // degenerate ends: a constant gain (spec / Blink behaviour)
    const unity = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
    if (type === 'lowpass') return f >= 1 ? unity : { b0: 0, b1: 0, b2: 0, a1: 0, a2: 0 };
    if (type === 'highpass') return f >= 1 ? { b0: 0, b1: 0, b2: 0, a1: 0, a2: 0 } : unity;
    if (type === 'lowshelf') return f >= 1 ? { b0: A * A, b1: 0, b2: 0, a1: 0, a2: 0 } : unity;
    if (type === 'highshelf') return f >= 1 ? unity : { b0: A * A, b1: 0, b2: 0, a1: 0, a2: 0 };
    return unity;
  }
  const w0 = Math.PI * f, cosw = Math.cos(w0), sinw = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass' || type === 'highpass') {
    const alpha = sinw / (2 * Math.pow(10, Q / 20)); // Q in dB for these two types
    if (type === 'lowpass') { b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2; }
    else { b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2; }
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'lowshelf' || type === 'highshelf') {
    const alpha = 0.5 * sinw * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2); // shelf slope S = 1
    const k2 = 2 * Math.sqrt(A) * alpha, ap = A + 1, am = A - 1;
    if (type === 'lowshelf') {
      b0 = A * (ap - am * cosw + k2); b1 = 2 * A * (am - ap * cosw); b2 = A * (ap - am * cosw - k2);
      a0 = ap + am * cosw + k2; a1 = -2 * (am + ap * cosw); a2 = ap + am * cosw - k2;
    } else {
      b0 = A * (ap + am * cosw + k2); b1 = -2 * A * (am + ap * cosw); b2 = A * (ap + am * cosw - k2);
      a0 = ap - am * cosw + k2; a1 = 2 * (am - ap * cosw); a2 = ap - am * cosw - k2;
    }
  } else if (type === 'peaking') {
    if (!(Q > 0)) return { b0: A * A, b1: 0, b2: 0, a1: 0, a2: 0 };
    const alpha = sinw / (2 * Q); // linear Q
    b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
  } else {
    throw new Error('biquad type not modelled: ' + type);
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

// |H(f)| in dB of one biquad section.
export function biquadResponseDb(c, f, fs) {
  const w = 2 * Math.PI * f / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * c1 + c.b2 * c2, ni = -(c.b1 * s1 + c.b2 * s2);
  const dr = 1 + c.a1 * c1 + c.a2 * c2, di = -(c.a1 * s1 + c.a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

class BiquadNode extends Node {
  constructor(ctx) {
    super(ctx, 'biquad');
    this.type = 'lowpass';
    this.frequency = new Param(350, ctx); this.Q = new Param(1, ctx); this.gain = new Param(0, ctx); this.detune = new Param(0, ctx);
    this.state = [[0, 0, 0, 0], [0, 0, 0, 0]];
    this.key = ''; this.c = null;
    this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  }
  coefs() {
    const key = this.type + '|' + this.frequency.value + '|' + this.Q.value + '|' + this.gain.value;
    if (key !== this.key) {
      this.key = key;
      this.c = biquadCoefficients(this.type, this.frequency.value, this.Q.value, this.gain.value, this.ctx.sampleRate);
    }
    return this.c;
  }
  render() {
    const x = this.mix(0, this.scratch) || [ZERO, ZERO];
    const c = this.coefs();
    for (let ch = 0; ch < 2; ch++) {
      const s = this.state[ch], inp = x[ch], o = this.out[ch];
      let x1 = s[0], x2 = s[1], y1 = s[2], y2 = s[3];
      for (let n = 0; n < BLOCK; n++) {
        const xn = inp[n];
        const y = c.b0 * xn + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
        x2 = x1; x1 = xn; y2 = y1; y1 = y;
        o[n] = y;
      }
      // flush denormals the way audio engines do
      s[0] = x1; s[1] = x2; s[2] = Math.abs(y1) < 1e-30 ? 0 : y1; s[3] = Math.abs(y2) < 1e-30 ? 0 : y2;
    }
  }
}

// Blink DynamicsCompressorKernel (third_party/blink/renderer/platform/audio/dynamics_compressor_kernel.cc).
const PI2 = Math.PI / 2;
const lin2db = (x) => 20 * Math.log10(x);
const db2lin = (d) => Math.pow(10, 0.05 * d);
const MAX_PRE_DELAY = 1024, PRE_DELAY_MASK = 1023, DEFAULT_PRE_DELAY = 256;

export class CompressorKernel {
  constructor(sampleRate) {
    this.fs = sampleRate;
    this.pre = [new Float32Array(MAX_PRE_DELAY), new Float32Array(MAX_PRE_DELAY)];
    this.lastPreDelayFrames = DEFAULT_PRE_DELAY;
    this.readIdx = 0; this.writeIdx = DEFAULT_PRE_DELAY;
    this.detectorAverage = 0; this.compressorGain = 1; this.maxAttackDiffDb = -1;
    this.meteringGain = 1; // Blink starts the meter at 1 (dB) and it settles within a few ms
    this.meteringReleaseK = 1 - Math.exp(-1 / (sampleRate * 0.325));
    this.dbThreshold = NaN; this.dbKnee = NaN; this.ratio = NaN;
  }
  kneeCurve(x, k) {
    if (x < this.linearThreshold) return x;
    return this.linearThreshold + (1 - Math.exp(-k * (x - this.linearThreshold))) / k;
  }
  saturate(x, k) {
    if (x < this.kneeThreshold) return this.kneeCurve(x, k);
    const yDb = this.ykneeThresholdDb + this.slope * (lin2db(x) - this.kneeThresholdDb);
    return db2lin(yDb);
  }
  slopeAt(x, k) {
    if (x < this.linearThreshold) return 1;
    const x2 = x * 1.001;
    const xDb = lin2db(x), x2Db = lin2db(x2);
    const yDb = lin2db(this.kneeCurve(x, k)), y2Db = lin2db(this.kneeCurve(x2, k));
    return (y2Db - yDb) / (x2Db - xDb);
  }
  kAtSlope(desired) {
    const x = db2lin(this.dbThreshold + this.dbKnee);
    let minK = 0.1, maxK = 10000, k = 5;
    for (let i = 0; i < 15; i++) {
      const slope = this.slopeAt(x, k);
      if (slope < desired) maxK = k; else minK = k;
      k = Math.sqrt(minK * maxK);
    }
    return k;
  }
  updateStatic(dbThreshold, dbKnee, ratio) {
    if (dbThreshold !== this.dbThreshold || dbKnee !== this.dbKnee || ratio !== this.ratio) {
      this.dbThreshold = dbThreshold; this.linearThreshold = db2lin(dbThreshold); this.dbKnee = dbKnee;
      this.ratio = ratio; this.slope = 1 / ratio;
      const k = this.kAtSlope(1 / ratio);
      this.kneeThresholdDb = dbThreshold + dbKnee;
      this.kneeThreshold = db2lin(this.kneeThresholdDb);
      this.ykneeThresholdDb = lin2db(this.kneeCurve(this.kneeThreshold, k));
      this.k = k;
    }
    return this.k;
  }
  // Static makeup gain the kernel applies to everything (linear).
  makeupGain(dbThreshold, dbKnee, ratio) {
    const k = this.updateStatic(dbThreshold, dbKnee, ratio);
    return Math.pow(1 / this.saturate(1, k), 0.6);
  }
  setPreDelay(seconds) {
    let frames = Math.floor(seconds * this.fs);
    if (frames > MAX_PRE_DELAY - 1) frames = MAX_PRE_DELAY - 1;
    if (this.lastPreDelayFrames !== frames) {
      this.lastPreDelayFrames = frames;
      this.pre[0].fill(0); this.pre[1].fill(0);
      this.readIdx = 0; this.writeIdx = frames;
    }
  }
  process(inL, inR, outL, outR, frames, p) {
    const fs = this.fs;
    const k = this.updateStatic(p.threshold, p.knee, p.ratio);
    const fullRangeMakeup = Math.pow(1 / this.saturate(1, k), 0.6);
    const masterLinearGain = db2lin(0) * fullRangeMakeup;
    const attackFrames = Math.max(0.001, p.attack) * fs;
    const releaseFrames = fs * p.release;
    const satReleaseFrames = 0.0025 * fs;
    const y1 = releaseFrames * 0.09, y2 = releaseFrames * 0.16, y3 = releaseFrames * 0.42, y4 = releaseFrames * 0.98;
    const kA = 0.9999999999999998 * y1 + 1.8432219684323923e-16 * y2 - 1.9373394351676423e-16 * y3 + 8.824516011816245e-18 * y4;
    const kB = -1.5788320352845888 * y1 + 2.3305837032074286 * y2 - 0.9141194204840429 * y3 + 0.1623677525612032 * y4;
    const kC = 0.5334142869106424 * y1 - 1.272736789213631 * y2 + 0.9258856042207512 * y3 - 0.18656310191776226 * y4;
    const kD = 0.08783463138207234 * y1 - 0.1694162967925622 * y2 + 0.08588057951595272 * y3 - 0.00429891410546283 * y4;
    const kE = -0.042416883008123074 * y1 + 0.1115693827987602 * y2 - 0.09764676325265872 * y3 + 0.028494263462021576 * y4;
    this.setPreDelay(0.006);
    const divisions = frames / 32;
    let frame = 0;
    const preL = this.pre[0], preR = this.pre[1];
    for (let d = 0; d < divisions; d++) {
      if (!Number.isFinite(this.detectorAverage)) this.detectorAverage = 1;
      const desiredGain = this.detectorAverage;
      const scaledDesiredGain = Math.asin(desiredGain) / PI2;
      let envelopeRate;
      const isReleasing = scaledDesiredGain > this.compressorGain;
      let diffDb = lin2db(this.compressorGain / scaledDesiredGain);
      if (isReleasing) {
        this.maxAttackDiffDb = -1;
        if (!Number.isFinite(diffDb)) diffDb = -1;
        let x = Math.max(-12, Math.min(0, diffDb));
        x = 0.25 * (x + 12);
        const x2 = x * x, x3 = x2 * x, x4 = x2 * x2;
        const relFrames = kA + kB * x + kC * x2 + kD * x3 + kE * x4;
        envelopeRate = db2lin(5 / relFrames);
      } else {
        if (!Number.isFinite(diffDb)) diffDb = 1;
        if (this.maxAttackDiffDb === -1 || this.maxAttackDiffDb < diffDb) this.maxAttackDiffDb = diffDb;
        const eff = Math.max(0.5, this.maxAttackDiffDb);
        envelopeRate = 1 - Math.pow(0.25 / eff, 1 / attackFrames);
      }
      let readIdx = this.readIdx, writeIdx = this.writeIdx;
      let det = this.detectorAverage, cg = this.compressorGain;
      for (let n = 0; n < 32; n++, frame++) {
        const a = inL[frame], b = inR[frame];
        preL[writeIdx] = a; preR[writeIdx] = b;
        const absIn = Math.max(a < 0 ? -a : a, b < 0 ? -b : b);
        const shaped = this.saturate(absIn, k);
        const attenuation = absIn <= 0.0001 ? 1 : shaped / absIn;
        const attenuationDb = Math.max(2, -lin2db(attenuation));
        const satReleaseRate = db2lin(attenuationDb / satReleaseFrames) - 1;
        const rate = attenuation > det ? satReleaseRate : 1;
        det += (attenuation - det) * rate;
        det = Math.min(1, det);
        if (!Number.isFinite(det)) det = 1;
        if (envelopeRate < 1) cg += (scaledDesiredGain - cg) * envelopeRate;
        else { cg *= envelopeRate; cg = Math.min(1, cg); }
        const warped = Math.sin(PI2 * cg);
        const total = masterLinearGain * warped; // effect blend 1: fully wet
        const dbReal = lin2db(warped);           // the `reduction` meter excludes the makeup gain
        if (dbReal < this.meteringGain) this.meteringGain = dbReal;
        else this.meteringGain += (dbReal - this.meteringGain) * this.meteringReleaseK;
        outL[frame] = preL[readIdx] * total; outR[frame] = preR[readIdx] * total;
        readIdx = (readIdx + 1) & PRE_DELAY_MASK; writeIdx = (writeIdx + 1) & PRE_DELAY_MASK;
      }
      this.readIdx = readIdx; this.writeIdx = writeIdx;
      this.detectorAverage = Number.isFinite(det) ? det : 1;
      this.compressorGain = Number.isFinite(cg) ? cg : 1;
    }
  }
}

class CompressorNode extends Node {
  constructor(ctx) {
    super(ctx, 'compressor');
    this.threshold = new Param(-24, ctx); this.knee = new Param(30, ctx); this.ratio = new Param(12, ctx);
    this.attack = new Param(0.003, ctx); this.release = new Param(0.25, ctx);
    this.reduction = 0;
    this.kernel = new CompressorKernel(ctx.sampleRate);
    this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  }
  render() {
    const x = this.mix(0, this.scratch) || [ZERO, ZERO];
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    this.kernel.process(x[0], x[1], this.out[0], this.out[1], BLOCK, {
      threshold: clamp(this.threshold.value, -100, 0), knee: clamp(this.knee.value, 0, 40), ratio: clamp(this.ratio.value, 1, 20),
      attack: clamp(this.attack.value, 0, 1), release: clamp(this.release.value, 0, 1)
    });
    this.reduction = this.kernel.meteringGain;
  }
}

// WaveShaper: spec curve mapping, optional 4x oversampling (windowed-sinc up/down sampling).
function shapeSample(curve, x) {
  const N = curve.length;
  const v = (N - 1) / 2 * (x + 1);
  if (v <= 0) return curve[0];
  if (v >= N - 1) return curve[N - 1];
  const k = Math.floor(v), f = v - k;
  return (1 - f) * curve[k] + f * curve[k + 1];
}

function sincKernel(taps, cutoff) {
  const h = new Float64Array(taps), M = taps - 1;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - M / 2;
    const s = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / M) + 0.08 * Math.cos(4 * Math.PI * i / M); // Blackman
    h[i] = s * w; sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}
const OS_TAPS = 64;
const OS_KERNEL = sincKernel(OS_TAPS, 0.5 / 4 * 0.9);

class ShaperNode extends Node {
  constructor(ctx) {
    super(ctx, 'shaper');
    this.curve = null; this.oversample = 'none';
    this.hist = [new Float64Array(OS_TAPS), new Float64Array(OS_TAPS)]; // upsampled-domain history for the decimator
    this.upHist = [new Float64Array(OS_TAPS), new Float64Array(OS_TAPS)];
    this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  }
  render() {
    const x = this.mix(0, this.scratch) || [ZERO, ZERO];
    const curve = this.curve;
    for (let ch = 0; ch < 2; ch++) {
      const inp = x[ch], o = this.out[ch];
      if (!curve) { o.set(inp); continue; }
      if (this.oversample === 'none') {
        for (let n = 0; n < BLOCK; n++) o[n] = shapeSample(curve, inp[n]);
        continue;
      }
      if (this.oversample !== '4x') throw new Error('oversample not modelled: ' + this.oversample);
      // zero-stuff to 4x, interpolate (gain 4), shape, low-pass, take every 4th sample
      const up = this.upHist[ch], dn = this.hist[ch];
      for (let n = 0; n < BLOCK; n++) {
        let acc = 0;
        for (let p = 0; p < 4; p++) {
          up.copyWithin(1, 0, OS_TAPS - 1);
          up[0] = p === 0 ? inp[n] * 4 : 0;
          let s = 0;
          for (let t = 0; t < OS_TAPS; t++) s += OS_KERNEL[t] * up[t];
          dn.copyWithin(1, 0, OS_TAPS - 1);
          dn[0] = shapeSample(curve, s);
          if (p === 3) for (let t = 0; t < OS_TAPS; t++) acc += OS_KERNEL[t] * dn[t];
        }
        o[n] = acc;
      }
    }
  }
}

class WorkletNode extends Node {
  constructor(ctx, name, options = {}) {
    super(ctx, 'worklet:' + name);
    this.name = name;
    this.options = options;
    this.port = {
      onmessage: null,
      postMessage: (data) => {
        if (this.processor && this.processor.port && typeof this.processor.port.onmessage === 'function') {
          this.processor.port.onmessage({ data });
        }
      }
    };
    this.parameters = new Map();
    this.paramBufs = {};
    const n = options.numberOfInputs == null ? 1 : options.numberOfInputs;
    this.inputs = Array.from({ length: n }, () => []);
    this.scratches = Array.from({ length: n }, () => [new Float32Array(BLOCK), new Float32Array(BLOCK)]);
    const Cls = ctx.worklets[name];
    if (name === 'pitch-shifter') {
      this.parameters.set('semitones', new Param(0, ctx));
      this.paramBufs.semitones = new Float32Array(1);
      this.processor = null;
      return; // parked in movie mode (asserted at render)
    }
    if (!Cls) throw new Error('no processor registered as ' + name);
    const descs = typeof Cls.parameterDescriptors !== 'undefined' ? Cls.parameterDescriptors : [];
    for (const d of descs || []) {
      this.parameters.set(d.name, new Param(d.defaultValue ?? 0, ctx));
      this.paramBufs[d.name] = new Float32Array(1);
    }
    this.processor = new Cls(options);
    this.processor.port.postMessage = (data) => { if (typeof this.port.onmessage === 'function') this.port.onmessage({ data }); };
  }
  render() {
    const [oL, oR] = this.out;
    oL.fill(0); oR.fill(0);
    if (!this.processor) return;
    const ins = this.inputs.map((_, i) => {
      const m = this.mix(i, this.scratches[i]);
      return m ? [m[0], m[1]] : [];
    });
    for (const [k, p] of this.parameters) this.paramBufs[k][0] = p.value;
    this.processor.process(ins, [[oL, oR]], this.paramBufs);
  }
}

class AnalyserNode extends Node {
  constructor(ctx) {
    super(ctx, 'analyser');
    this.fftSize = 2048; this.smoothingTimeConstant = 0.8;
    this.peak = 0; this.over1 = 0; this.overCeiling = 0;
    this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  }
  render() {
    const x = this.mix(0, this.scratch);
    if (!x) return;
    for (let ch = 0; ch < 2; ch++) {
      const a = x[ch];
      for (let n = 0; n < BLOCK; n++) {
        const v = Math.abs(a[n]);
        if (v > this.peak) this.peak = v;
        if (v > 1) this.over1++;
      }
    }
  }
}

class Destination extends Node {
  constructor(ctx) { super(ctx, 'destination'); this.scratch = [new Float32Array(BLOCK), new Float32Array(BLOCK)]; }
  render() {
    const x = this.mix(0, this.scratch) || [ZERO, ZERO];
    this.out[0].set(x[0]); this.out[1].set(x[1]);
  }
}

export class SimContext {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.currentTime = 0;
    this.state = 'running';
    this.nodes = [];
    this.params = [];
    this.topologyVersion = 0;
    this.paramVersion = 0;
    this.worklets = loadWorklets(sampleRate);
    this.audioWorklet = { addModule: async () => {} };
    this.destination = new Destination(this);
  }
  advanceParams() {
    for (const p of this.params) {
      if (p.hasPending()) p.advance(this.currentTime);
    }
  }
  createGain() { return new GainNode(this); }
  createBiquadFilter() { return new BiquadNode(this); }
  createDynamicsCompressor() { return new CompressorNode(this); }
  createWaveShaper() { return new ShaperNode(this); }
  createAnalyser() { return new AnalyserNode(this); }
  createWorkletNode(name, options) { return new WorkletNode(this, name, options); }
  createSource() { return new SourceNode(this); }
}

// Processing order: everything upstream of the destination, inputs first. With `prune`, nodes whose every path to
// the destination passes through a gain of exactly 0 (with no scheduled fade-in pending) are skipped.
function renderOrder(ctx, prune) {
  const order = [], seen = new Set();
  const visit = (node) => {
    if (seen.has(node)) return;
    seen.add(node);
    if (!(prune && node.kind === 'gain' && node.gain.value === 0 && !node.gain.hasPending())) {
      for (const slot of node.inputs) for (const up of slot) visit(up);
    }
    order.push(node);
  };
  visit(ctx.destination);
  return order;
}

// Build the bridge's graph for (params, dynamics) and render a stereo buffer through it.
// Returns { L, R, graph, meters, trace } where trace has one row per meter period (16 blocks, as the worklets post).
// `missing` lists worklet processors to leave unregistered, to exercise the bridge's fallback when one fails to load.
export function renderChain(bridge, params, dynamics, L, R, { sampleRate = 48000, prune = true, taps = false, movieMode = true, onBlock = null, missing = [] } = {}) {
  const ctx = new SimContext(sampleRate);
  for (const name of missing) delete ctx.worklets[name];
  const source = ctx.createSource();
  const meters = { guard: 0, band: 0, trim: 0, lookahead: 0, error: null, worklets: true };
  const graph = bridge.wireGraph(ctx, source, params, dynamics, meters, movieMode);
  if (meters.error && !missing.length) throw new Error('worklet failed to load: ' + meters.error);
  if (graph.pitchWetGain && graph.pitchWetGain.gain.value !== 0) throw new Error('pitch shifting is not modelled (movie mode keeps it parked)');
  source.L = L; source.R = R;
  let order = [];
  let analysers = [];
  let orderKey = '';
  const syncOrder = () => {
    const key = ctx.topologyVersion + ':' + ctx.paramVersion;
    if (key === orderKey) return;
    orderKey = key;
    order = renderOrder(ctx, prune);
    analysers = taps ? ctx.nodes.filter((n) => n.kind === 'analyser' && n.inputs[0].length && n.inputs[0].every((u) => order.includes(u))) : [];
  };
  syncOrder();
  const frames = L.length;
  const blocks = Math.ceil(frames / BLOCK);
  const outL = new Float32Array(blocks * BLOCK), outR = new Float32Array(blocks * BLOCK);
  const trace = [];
  for (let b = 0; b < blocks; b++) {
    ctx.advanceParams();
    syncOrder();
    for (const node of order) node.render();
    for (const a of analysers) a.render();
    outL.set(ctx.destination.out[0], b * BLOCK); outR.set(ctx.destination.out[1], b * BLOCK);
    ctx.currentTime = ((b + 1) * BLOCK) / sampleRate;
    if (onBlock) onBlock(b, graph, meters);
    if ((b + 1) % 16 === 0) {
      trace.push({ t: ctx.currentTime, lookahead: meters.lookahead, band: meters.band, guard: meters.guard, trim: meters.trim,
                   comp: -graph.autoBalanceComp.reduction, fast: -graph.masterLimiter.reduction });
    }
  }
  return { L: outL.subarray(0, frames), R: outR.subarray(0, frames), graph, meters, trace, ctx, analysers };
}
