// Measurements: band levels (as the bridge's own analyser computes them), ITU-R BS.1770 loudness, EBU loudness
// range, 4x-oversampled true peak, and band envelopes over time.
import { bandpass, fft } from './signals.mjs';

export const db = (p) => 10 * Math.log10(Math.max(p, 1e-30));   // power -> dB
export const dbv = (v) => 20 * Math.log10(Math.max(v, 1e-15));  // amplitude -> dB

export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const idx = Math.min(v.length - 1, Math.max(0, Math.round((p / 100) * (v.length - 1))));
  return v[idx];
}

const mono = (L, R, from, to) => {
  const n = to - from, m = new Float64Array(n);
  for (let i = 0; i < n; i++) m[i] = 0.5 * (L[from + i] + R[from + i]);
  return m;
};

// ---- FFT band levels -----------------------------------------------------------------------------------------
// Average power spectrum of the mono down-mix (Blackman window, as AnalyserNode uses), 50% overlap.
export function powerSpectrum(L, R, fs, { from = 0, to = L.length, size } = {}) {
  const N = size || (fs >= 88200 ? 8192 : 4096);
  const x = mono(L, R, from, to);
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / N) + 0.08 * Math.cos(4 * Math.PI * i / N);
  const spec = new Float64Array(N / 2 + 1);
  let frames = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let start = 0; start + N <= x.length; start += N / 2) {
    for (let i = 0; i < N; i++) { re[i] = x[start + i] * w[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) spec[k] += (re[k] * re[k] + im[k] * im[k]) / (N * N);
    frames++;
  }
  for (let k = 0; k <= N / 2; k++) spec[k] /= Math.max(1, frames);
  return { spec, hz: fs / N, N };
}

// Band power in dB with the bridge's own bin rule (bridge.js bandLevels: floor(lo/hz) .. ceil(hi/hz), from bin 1).
export function bandDb(ps, lo, hi) {
  let p = 0;
  for (let i = Math.max(1, Math.floor(lo / ps.hz)); i <= Math.min(ps.spec.length - 1, Math.ceil(hi / ps.hz)); i++) p += ps.spec[i];
  return db(p);
}

// ---- BS.1770 loudness ----------------------------------------------------------------------------------------
// K-weighting (ITU-R BS.1770 pre-filter + RLB high-pass) for any sample rate, from the analogue prototype libebur128
// uses. At 48 kHz this reproduces the coefficients published in BS.1770 to 1e-12. (The loudness-match worklet plugs the
// same numbers into RBJ cookbook formulas instead, which shifts its shelf up by about 12%: see tests/dsp-calibration.mjs.)
export function kWeightingCoefs(fs) {
  let f0 = 1681.974450955533, Q = 0.7071752369554196, K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = { b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0,
                  a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / fs);
  a0 = 1 + K / Q + K * K;
  const hpf = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  return [shelf, hpf];
}
function filt(x, c) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
function kSquares(L, R, fs) {
  const [s, h] = kWeightingCoefs(fs);
  const a = filt(filt(Float64Array.from(L), s), h), b = filt(filt(Float64Array.from(R), s), h);
  const z = new Float64Array(L.length);
  for (let i = 0; i < z.length; i++) z[i] = a[i] * a[i] + b[i] * b[i];
  return z;
}
function windowLoudness(z, fs, win, hop, from, to) {
  const W = Math.round(win * fs), H = Math.round(hop * fs), out = [];
  const cum = new Float64Array(z.length + 1);
  for (let i = 0; i < z.length; i++) cum[i + 1] = cum[i] + z[i];
  for (let s = from; s + W <= to; s += H) out.push({ t: (s + W) / fs, lufs: -0.691 + db((cum[s + W] - cum[s]) / W) });
  return out;
}

// Everything loudness-related for one stereo signal (optionally a segment).
export function loudness(L, R, fs, { from = 0, to = L.length } = {}) {
  const z = kSquares(L, R, fs);
  const momentary = windowLoudness(z, fs, 0.4, 0.1, from, to);
  const shortTerm = windowLoudness(z, fs, 3, 0.1, from, to);
  // integrated (BS.1770-4): 400 ms blocks with 75% overlap, -70 LUFS absolute gate, -10 LU relative gate
  const blocks = windowLoudness(z, fs, 0.4, 0.1, from, to).map((b) => b.lufs).filter((l) => l > -70);
  const powMean = (ls) => db(ls.reduce((s, l) => s + Math.pow(10, (l + 0.691) / 10), 0) / Math.max(1, ls.length)) - 0.691;
  const rel = powMean(blocks) - 10;
  const integrated = blocks.length ? powMean(blocks.filter((l) => l > rel)) : -Infinity;
  // loudness range (EBU Tech 3342): short-term values, -70 absolute gate, -20 LU relative gate, P95 - P10
  const st = shortTerm.map((b) => b.lufs).filter((l) => l > -70);
  const stRel = powMean(st) - 20;
  const stGated = st.filter((l) => l > stRel);
  const lra = stGated.length ? percentile(stGated, 95) - percentile(stGated, 10) : 0;
  const m = momentary.map((b) => b.lufs).filter((l) => l > -70);
  return { integrated, lra, momentary, shortTerm,
           spread: m.length ? percentile(m, 95) - percentile(m, 10) : 0,
           maxMomentary: m.length ? Math.max(...m) : -Infinity };
}

// ---- true peak -----------------------------------------------------------------------------------------------
// 4x oversampled peak (BS.1770-4 Annex 2 style): a 64-tap Blackman-windowed sinc polyphase interpolator.
const TP_TAPS = 16;
const TP_PHASES = (() => {
  const phases = [];
  for (let p = 1; p < 4; p++) {
    const h = new Float64Array(TP_TAPS);
    let sum = 0;
    for (let i = 0; i < TP_TAPS; i++) {
      const t = i - (TP_TAPS / 2 - 1) - p / 4;            // distance from the interpolated point, in samples
      const s = t === 0 ? 1 : Math.sin(Math.PI * t * 0.98) / (Math.PI * t * 0.98);
      const u = (i + 1 - p / 4) / TP_TAPS;                 // window position 0..1
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
      h[i] = s * w; sum += h[i];
    }
    for (let i = 0; i < TP_TAPS; i++) h[i] /= sum;
    phases.push(h);
  }
  return phases;
})();
export function truePeak(L, R, { from = 0, to = L.length } = {}) {
  let peak = 0;
  const back = TP_TAPS / 2 - 1; // taps span x[n-7] .. x[n+8] around the points n + 1/4, n + 2/4, n + 3/4
  for (const x of [L, R]) {
    for (let n = Math.max(from, back); n < Math.min(to, x.length - TP_TAPS / 2); n++) {
      const v = Math.abs(x[n]);
      if (v > peak) peak = v;
      for (const h of TP_PHASES) {
        let s = 0;
        for (let i = 0; i < TP_TAPS; i++) s += h[i] * x[n - back + i];
        const a = Math.abs(s);
        if (a > peak) peak = a;
      }
    }
  }
  return peak;
}

export function samplePeak(L, R, { from = 0, to = L.length } = {}) {
  let p = 0;
  for (let i = from; i < to; i++) { const a = Math.max(Math.abs(L[i]), Math.abs(R[i])); if (a > p) p = a; }
  return p;
}

// ---- band envelopes ------------------------------------------------------------------------------------------
// RMS of a band over consecutive windows (dB), for watching one part of the mix move over time.
export function bandEnvelope(L, R, fs, lo, hi, win = 0.05) {
  const m = mono(L, R, 0, L.length);
  const y = bandpass(m, fs, lo, hi);
  const W = Math.round(win * fs), out = [];
  for (let s = 0; s + W <= y.length; s += W) {
    let p = 0;
    for (let i = s; i < s + W; i++) p += y[i] * y[i];
    out.push({ t: (s + W / 2) / fs, db: db(p / W) });
  }
  return out;
}

export function segmentMean(series, t0, t1) {
  const v = series.filter((p) => p.t >= t0 && p.t < t1).map((p) => p.db);
  return v.length ? db(v.reduce((s, d) => s + Math.pow(10, d / 10), 0) / v.length) : -Infinity;
}

export function hashFloat32(...arrays) {
  // FNV-1a over the raw bytes: a quick determinism fingerprint
  let h = 0x811c9dc5;
  for (const a of arrays) {
    const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16).padStart(8, '0');
}
