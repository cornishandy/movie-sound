// Deterministic synthetic film-sound test signals (seeded noise, no randomness between runs).
import { biquadCoefficients } from './sim.mjs';

export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function white(n, seed) {
  const r = rng(seed), x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = 2 * r() - 1;
  return x;
}

// Paul Kellet's refined pink filter (within 0.05 dB of -3 dB/octave above ~10 Hz).
export function pink(n, seed) {
  const w = white(n, seed), x = new Float64Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const v = w[i];
    b0 = 0.99886 * b0 + v * 0.0555179; b1 = 0.99332 * b1 + v * 0.0750759; b2 = 0.969 * b2 + v * 0.153852;
    b3 = 0.8665 * b3 + v * 0.3104856; b4 = 0.55 * b4 + v * 0.5329522; b5 = -0.7616 * b5 - v * 0.016898;
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + v * 0.5362; b6 = v * 0.115926;
  }
  return x;
}

function runBiquad(x, c) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

// 4th-order Butterworth band-pass (two cascaded 2nd-order sections per edge; Q in linear terms).
const BW4_Q = [0.5411961, 1.3065630];
const qDb = (q) => 20 * Math.log10(q); // our biquadCoefficients takes lowpass/highpass Q in dB, as Web Audio does
export function bandpass(x, fs, lo, hi) {
  let y = x;
  if (lo > 0) for (const q of BW4_Q) y = runBiquad(y, biquadCoefficients('highpass', lo, qDb(q), 0, fs));
  if (hi < fs / 2) for (const q of BW4_Q) y = runBiquad(y, biquadCoefficients('lowpass', hi, qDb(q), 0, fs));
  return y;
}

// In-place radix-2 FFT (also used by metrics.mjs).
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const ar = re[i + j], ai = im[i + j];
        const br = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci;
        const bi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr;
        re[i + j] = ar + br; im[i + j] = ai + bi;
        re[i + j + len / 2] = ar - br; im[i + j + len / 2] = ai - bi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// Gaussian noise with every bit of its energy between lo and hi (built in the frequency domain, so the band edges are
// exact): the whisper, the speech band of the rumble test and the rumble itself all stay strictly inside their bands.
export function bandNoise(n, fs, lo, hi, seed) {
  let N = 1;
  while (N < n) N <<= 1;
  const r = rng(seed), re = new Float64Array(N), im = new Float64Array(N);
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r());
  const k0 = Math.max(1, Math.ceil(lo * N / fs)), k1 = Math.min(N / 2 - 1, Math.floor(hi * N / fs));
  for (let k = k0; k <= k1; k++) {
    re[k] = gauss(); im[k] = gauss();
    re[N - k] = re[k]; im[N - k] = -im[k];
  }
  // inverse transform via the conjugate trick; the result is real
  for (let k = 0; k < N; k++) im[k] = -im[k];
  fft(re, im);
  // the level white() noise (uniform +/-1) would have in this band
  const y = Float64Array.from(re.subarray(0, n));
  const want = Math.sqrt((Math.min(hi, fs / 2) - lo) / (fs / 2) / 3);
  const g = want / Math.max(rms(y), 1e-30);
  for (let i = 0; i < n; i++) y[i] *= g;
  return y;
}

// Syllable-rate envelope (about 4 syllables a second with short pauses), smooth, between `floor` and 1.
export function syllables(n, fs, seed, { rate = 4, floor = 0.08 } = {}) {
  const r = rng(seed), env = new Float64Array(n);
  let i = 0;
  while (i < n) {
    const len = Math.round(fs * (0.6 + 0.8 * r()) / rate);
    const gap = Math.round(fs * (r() < 0.25 ? 0.12 : 0.03));
    const peak = 0.6 + 0.4 * r();
    for (let j = 0; j < len && i < n; j++, i++) env[i] = floor + (peak - floor) * Math.pow(Math.sin(Math.PI * j / len), 1.5);
    for (let j = 0; j < gap && i < n; j++, i++) env[i] = floor;
  }
  return env;
}

export function rms(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
export function peakAbs(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; }
  return p;
}
export const dbfs = (v) => 20 * Math.log10(Math.max(v, 1e-12));
export function scaleRms(x, db) { const g = Math.pow(10, db / 20) / rms(x); return x.map((v) => v * g); }
export function scalePeak(x, db) { const g = Math.pow(10, db / 20) / peakAbs(x); return x.map((v) => v * g); }

// Speech stand-ins. Whisper: breathy band noise. Voiced: a 120-180 Hz glottal-pulse harmonic series shaped by
// three moving formants, plus a little breath; both band-limited to the telephone band (300-3400 Hz).
export function whisper(n, fs, seed, db = -34) {
  const env = syllables(n, fs, seed + 1);
  const x = bandNoise(n, fs, 300, 3400, seed).map((v, i) => v * env[i]);
  return scaleRms(x, db);
}

export function voiced(n, fs, seed, db = -20) {
  const r = rng(seed), env = syllables(n, fs, seed + 1);
  const x = new Float64Array(n);
  const harmPhase = Array.from({ length: 40 }, () => 2 * Math.PI * r()); // fixed random phases: speech-like crest factor
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    const f0 = 150 + 30 * Math.sin(2 * Math.PI * 0.7 * t) + 10 * Math.sin(2 * Math.PI * 3.1 * t);
    phase += f0 / fs;
    if (phase >= 1) phase -= 1;
    // band-limited sawtooth-ish glottal source: sum of harmonics up to 3.4 kHz with formant weighting
    const F = [500 + 200 * Math.sin(2 * Math.PI * 2.3 * t), 1500 + 400 * Math.sin(2 * Math.PI * 1.7 * t + 1), 2500];
    let s = 0;
    for (let h = 1; h * f0 < 3400; h++) {
      const f = h * f0;
      let wgt = 0;
      for (let k = 0; k < 3; k++) wgt += 1 / (1 + Math.pow((f - F[k]) / (90 + 40 * k), 2));
      s += (wgt / h) * Math.sin(2 * Math.PI * h * phase + harmPhase[h % 40]);
    }
    x[i] = s * env[i];
  }
  const breath = bandNoise(n, fs, 300, 3400, seed + 7);
  const bx = bandpass(x.map((v, i) => v + 0.03 * breath[i] * env[i]), fs, 300, 3400);
  return scaleRms(bx, db);
}

export function rumble(n, fs, seed, db = -18) { return scaleRms(bandNoise(n, fs, 40, 100, seed), db); }

// An explosion: a 5 ms attack, LF-heavy body (pink noise low-passed at 250 Hz plus a 45 Hz boom) and a crack
// (band noise to 6 kHz), decaying over about a second. Normalised to a sample peak of `peakDb`.
export function explosion(n, fs, seed, peakDb = 0) {
  const body = bandpass(pink(n + 4096, seed), fs, 25, 250).subarray(4096);
  const crack = bandNoise(n, fs, 800, 6000, seed + 3);
  const x = new Float64Array(n);
  const att = Math.round(0.005 * fs), bodyRms = rms(body);
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    const env = (i < att ? i / att : 1) * Math.exp(-t / 0.55);
    const crackEnv = (i < att ? i / att : 1) * Math.exp(-t / 0.08);
    x[i] = env * (body[i] * 1.0 + 0.6 * Math.sin(2 * Math.PI * 45 * t) * Math.exp(-t / 0.9) * bodyRms) + crackEnv * crack[i] * 0.5;
  }
  return scalePeak(x, peakDb);
}

export function silence(n) { return new Float64Array(n); }

export function concat(...parts) {
  const n = parts.reduce((s, p) => s + p.length, 0), out = new Float64Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function add(...parts) {
  const n = Math.max(...parts.map((p) => p.length)), out = new Float64Array(n);
  for (const p of parts) for (let i = 0; i < p.length; i++) out[i] += p[i];
  return out;
}

// Dual mono, like a centre-panned dialogue track. (An inter-channel delay would comb-filter the mono down-mix the
// bridge's analysers measure: a 0.3 ms offset notches 1.7 kHz, right in the speech band.)
export function stereo(x) {
  return [Float32Array.from(x), Float32Array.from(x)];
}

// The five scenarios of the calibration suite. Each has named segments (in samples) for the metrics.
export function scenarios(fs, { seconds = 1, only = null } = {}) {
  const S = (s) => Math.round(s * fs * seconds);
  const pre = S(0.5); // lead-in so the compressors start from rest, excluded from every metric
  const out = {};
  const want = (k) => !only || only.includes(k);

  if (want('whisper')) {
    const body = whisper(S(4), fs, 11, -34);
    out.whisper = { title: 'Whispered dialogue (-34 dBFS, 300 Hz-3.4 kHz)', x: concat(silence(pre), body),
      seg: { speech: [pre, pre + body.length] } };
  }
  if (want('dialogue')) {
    const body = voiced(S(4), fs, 21, -20);
    out.dialogue = { title: 'Normal dialogue (-20 dBFS)', x: concat(silence(pre), body), seg: { speech: [pre, pre + body.length] } };
  }
  if (want('explosion')) {
    const a = voiced(S(2), fs, 31, -20), boom = explosion(S(1.5), fs, 33, 0), b = voiced(S(3), fs, 35, -20);
    const x = concat(silence(pre), a, boom, b);
    out.explosion = { title: 'Explosion: dialogue at -20 dBFS, then a +18 to +24 dB jump to 0 dBFS', x,
      seg: { before: [pre, pre + a.length], boom: [pre + a.length, pre + a.length + boom.length], after: [pre + a.length + boom.length, x.length] } };
  }
  if (want('rumble')) {
    const n = S(6);
    const speech = bandNoise(n, fs, 1000, 3000, 41);
    const env = syllables(n, fs, 42);
    const sp = scaleRms(speech.map((v, i) => v * env[i]), -32);
    const rb = rumble(n, fs, 43, -18);
    out.rumble = { title: 'Rumble bed (40-100 Hz, -18 dBFS) masking speech (1-3 kHz, -32 dBFS)', x: concat(silence(pre), add(sp, rb)),
      parts: { speech: concat(silence(pre), sp), rumble: concat(silence(pre), rb) }, seg: { mix: [pre, pre + n] } };
  }
  if (want('recovery')) {
    // long enough (8 s / 4 s / 8 s at seconds = 1) for EBU loudness range, which uses 3 s windows
    const a = voiced(S(8), fs, 51, -20);
    const loudN = S(4);
    // action: broadband pink plus an LFE bed, mastered to a -1 dBFS sample peak (about -13 dBFS RMS)
    const loud = scalePeak(add(scaleRms(pink(loudN, 52), -9), scaleRms(bandNoise(loudN, fs, 30, 120, 53), -10)), -1);
    const b = voiced(S(8), fs, 55, -20);
    const x = concat(silence(pre), a, loud, b);
    out.recovery = { title: 'Quiet-loud-quiet: dialogue at -20 dBFS, 4 s of action peaking at -1 dBFS, dialogue again', x,
      seg: { before: [pre, pre + a.length], loud: [pre + a.length, pre + a.length + loudN], after: [pre + a.length + loudN, x.length] } };
  }
  return out;
}
