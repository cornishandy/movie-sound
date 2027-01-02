// Dialogue-clarity and dynamics measurements for one preset + dynamics setting, on the synthetic scenarios.
// Shared by tests/dsp-calibration.mjs and tools/benchmark-dialogue-clarity.mjs.
import { biquadCoefficients, biquadResponseDb, renderChain } from './sim.mjs';
import * as S from './signals.mjs';
import * as M from './metrics.mjs';

export const BANDS = {
  dialogue: [300, 3400],   // telephone band: where speech intelligibility lives
  presence: [1000, 4000],  // consonants
  speech: [1000, 3000],    // the speech part of the rumble scenario
  rumble: [40, 100]        // the LFE bed of the rumble scenario
};

// Web Audio high-pass Q is in dB; matches STEEP_Q in bridge/bridge.js (4th-order Butterworth).
const STEEP_Q = [0.541196100146197, 1.306562964876377].map((q) => 20 * Math.log10(q));

// The static EQ the bridge builds for these params (HPF, low shelf, peaking mid, high shelf), as |H(f)| in dB.
export function eqResponse(bridge, params, fs) {
  const spec = bridge.DSP_SPEC;
  if (params.bypass) return () => 0;
  const off = params.stageBypass || {};
  const hpfFreq = off.hpf ? 20 : (params.hpf || 30);
  const steep = !off.hpf && params.hpfSlope === 24;
  const tight = params.bassShape === 'tight';
  const bassGain = off.bass ? 0 : (params.bass || 0);
  const bassShelf = tight ? 100 : params.bassShape === 'deep' ? 80 : spec.bass.frequency;
  const secs = [
    ...(steep
      ? STEEP_Q.map((q) => biquadCoefficients('highpass', hpfFreq, q, 0, fs))
      : [biquadCoefficients('highpass', hpfFreq, spec.hpf.Q, 0, fs)]),
    biquadCoefficients('lowshelf', bassShelf, 1, tight ? bassGain / 2 : bassGain, fs),
    ...(tight ? [biquadCoefficients('lowshelf', 100, 1, bassGain / 2, fs)] : []),
    biquadCoefficients('peaking', spec.mid.frequency, spec.mid.Q, off.mid ? 0 : params.mid, fs),
    biquadCoefficients('highshelf', spec.high.frequency, 1, off.high ? 0 : params.high, fs)
  ];
  const g = off.gain ? 1 : (params.gain == null ? 1 : params.gain);
  return (f) => secs.reduce((s, c) => s + biquadResponseDb(c, f, fs), 0) + 20 * Math.log10(g);
}

// Average EQ gain over a band for a flat (slope 0) or pink (slope -1) input spectrum, in dB.
export function eqBandGain(H, lo, hi, { slope = 0, step = 1 } = {}) {
  let pin = 0, pout = 0;
  for (let f = lo; f <= hi; f += step) { const w = Math.pow(f, slope); pin += w; pout += w * Math.pow(10, H(f) / 10); }
  return 10 * Math.log10(pout / pin);
}

function render(bridge, params, dynamics, x, fs, opts = {}) {
  const [L, R] = S.stereo(x, fs);
  const rows = [];
  const r = renderChain(bridge, params, dynamics, L, R, {
    sampleRate: fs, taps: true, ...opts,
    onBlock: (b, graph, meters) => {
      if ((b + 1) % 4 === 0 && bridge.appliedReductions) {
        const red = bridge.appliedReductions(graph, params, dynamics, meters);
        rows.push({ t: ((b + 1) * 128) / fs, leveler: red.leveler, limiter: red.limiter, total: red.leveler + red.limiter });
      }
    }
  });
  return { inL: L, inR: R, ...r, red: rows };
}

const segT = (seg, fs) => [seg[0] / fs, seg[1] / fs];

// All metrics for one preset. `scen` comes from S.scenarios(fs, ...).
// `lite` skips the extra speech-alone render (rumble ducking) and the explosion envelopes, for quick sweeps.
export function measurePreset(bridge, params, dynamics, fs, scen, { only = null, lite = false } = {}) {
  const want = (k) => !only || only.includes(k);
  const H = eqResponse(bridge, params, fs);
  const out = { params, dynamics };
  const peaks = [];
  const note = (r) => {
    peaks.push({ sample: M.samplePeak(r.L, r.R), truePeak: M.truePeak(r.L, r.R),
                 preCeiling: r.graph.ceilingTap ? r.graph.ceilingTap.peak : 0, overUnity: r.graph.ceilingTap ? r.graph.ceilingTap.over1 : 0,
                 finite: r.L.every(Number.isFinite) && r.R.every(Number.isFinite) });
  };

  if (want('dialogue')) {
    const s = scen.dialogue, r = render(bridge, params, dynamics, s.x, fs);
    note(r);
    const opt = { from: s.seg.speech[0], to: s.seg.speech[1] };
    const pin = M.powerSpectrum(r.inL, r.inR, fs, opt), pout = M.powerSpectrum(r.L, r.R, fs, opt);
    out.dialogueBoost = M.bandDb(pout, ...BANDS.dialogue) - M.bandDb(pin, ...BANDS.dialogue);
    out.presenceBoost = M.bandDb(pout, ...BANDS.presence) - M.bandDb(pin, ...BANDS.presence);
    out.dialogueEq = eqBandGain(H, ...BANDS.dialogue, { slope: -1 });
    out.dialogueLimiterMax = Math.max(0, ...r.red.map((x) => x.total));
  }
  if (want('whisper')) {
    const s = scen.whisper, r = render(bridge, params, dynamics, s.x, fs);
    note(r);
    const [a, b] = s.seg.speech;
    out.whisperLift = M.dbv(S.rms(r.L, a, b)) - M.dbv(S.rms(r.inL, a, b));
  }
  if (want('rumble')) {
    const s = scen.rumble, r = render(bridge, params, dynamics, s.x, fs);
    note(r);
    const opt = { from: s.seg.mix[0], to: s.seg.mix[1] };
    const pin = M.powerSpectrum(r.inL, r.inR, fs, opt), pout = M.powerSpectrum(r.L, r.R, fs, opt);
    const srrIn = M.bandDb(pin, ...BANDS.speech) - M.bandDb(pin, ...BANDS.rumble);
    const srrOut = M.bandDb(pout, ...BANDS.speech) - M.bandDb(pout, ...BANDS.rumble);
    out.srrIn = srrIn; out.srrOut = srrOut; out.srrChange = srrOut - srrIn;
    out.srrChangeEq = eqBandGain(H, ...BANDS.speech) - eqBandGain(H, ...BANDS.rumble);
    // the same speech without the rumble, through the same chain: how much the rumble pushes the dialogue down
    if (!lite) {
      const alone = render(bridge, params, dynamics, s.parts.speech, fs);
      const pal = M.powerSpectrum(alone.L, alone.R, fs, opt);
      out.rumbleDucking = M.bandDb(pout, ...BANDS.speech) - M.bandDb(pal, ...BANDS.speech);
    }
    const [t0, t1] = segT(s.seg.mix, fs);
    const red = r.red.filter((x) => x.t >= t0 + 0.5 && x.t < t1).map((x) => x.total);
    out.rumbleReductionMean = red.length ? red.reduce((a, v) => a + v, 0) / red.length : 0;
    out.pumping = red.length ? M.percentile(red, 95) - M.percentile(red, 5) : 0;
  }
  if (want('explosion')) {
    const s = scen.explosion, r = render(bridge, params, dynamics, s.x, fs);
    note(r);
    const [b0, b1] = segT(s.seg.boom, fs);
    void b1;
    const during = r.red.filter((x) => x.t >= b0 && x.t < b1);
    out.explosionReductionMax = Math.max(0, ...during.map((x) => x.total));
    // how long the bang keeps the level turned down: from its onset to the last moment the reduction is still more than
    // 1 dB above what the dialogue before it needed
    const before = r.red.filter((x) => x.t < b0 && x.t >= b0 - 1).map((x) => x.total);
    const base = before.length ? Math.max(...before) : 0;
    const ducked = r.red.filter((x) => x.t >= b0 && x.total > base + 1);
    out.explosionDuck = ducked.length ? ducked[ducked.length - 1].t - b0 : 0;
    out.explosionPreCeiling = r.graph.ceilingTap ? M.dbv(r.graph.ceilingTap.peak) : null;
    out.explosionOverUnity = r.graph.ceilingTap ? r.graph.ceilingTap.over1 : 0;
    if (!lite) out.explosionTrace = r.red.map((x) => [x.t, x.total]);
    if (!lite) out.explosionEnvelope = { input: M.bandEnvelope(r.inL, r.inR, fs, 20, 20000, 0.02), output: M.bandEnvelope(r.L, r.R, fs, 20, 20000, 0.02),
                              dialogueOut: M.bandEnvelope(r.L, r.R, fs, 300, 3400, 0.02) };
  }
  if (want('recovery')) {
    const s = scen.recovery, r = render(bridge, params, dynamics, s.x, fs);
    note(r);
    const li = M.loudness(r.inL, r.inR, fs, { from: s.seg.before[0] }), lo = M.loudness(r.L, r.R, fs, { from: s.seg.before[0] });
    out.lraIn = li.lra; out.lraOut = lo.lra; out.spreadIn = li.spread; out.spreadOut = lo.spread;
    out.integratedIn = li.integrated; out.integratedOut = lo.integrated;
    // dialogue level right after the action vs before it (same input level): the "where did the voices go?" dip
    const envIn = M.bandEnvelope(r.inL, r.inR, fs, 300, 3400, 0.05), envOut = M.bandEnvelope(r.L, r.R, fs, 300, 3400, 0.05);
    const [a0, a1] = segT(s.seg.before, fs), [l1, e1] = [s.seg.loud[1] / fs, s.seg.after[1] / fs];
    const gainBefore = M.segmentMean(envOut, a0 + 0.5, a1) - M.segmentMean(envIn, a0 + 0.5, a1);
    out.postActionDip = (M.segmentMean(envOut, l1, l1 + 0.5) - M.segmentMean(envIn, l1, l1 + 0.5)) - gainBefore;
    const red = r.red.filter((x) => x.t >= l1);
    const back = red.find((x) => x.total <= 1);
    out.postActionRecovery = back ? back.t - l1 : Infinity;
    out.actionReductionMax = Math.max(0, ...r.red.filter((x) => x.t >= s.seg.loud[0] / fs && x.t < l1).map((x) => x.total));
    void e1;
  }
  out.peaks = peaks;
  out.worstSamplePeak = Math.max(0, ...peaks.map((p) => p.sample));
  out.worstTruePeak = Math.max(0, ...peaks.map((p) => p.truePeak));
  out.allFinite = peaks.every((p) => p.finite);
  return out;
}

// Attack and release from a tone step, the classic compressor test: a 1 kHz tone at -24 dBFS, a +24 dB step to 0 dBFS for
// 1 s, then back to -24 dBFS. The chain's gain reduction is read against a second render of the same input 60 dB lower,
// where no dynamics stage acts, so the static EQ, the compressor's fixed makeup gain and every latency cancel out.
export function stepResponse(bridge, params, dynamics, fs, { hz = 1000, quietDb = -24, loudDb = 0 } = {}) {
  const pre = Math.round(0.5 * fs), q1 = Math.round(1.0 * fs), loud = Math.round(1.0 * fs), q2 = Math.round(1.5 * fs);
  const n = pre + q1 + loud + q2;
  const x = new Float64Array(n);
  const aq = Math.pow(10, quietDb / 20), al = Math.pow(10, loudDb / 20);
  for (let i = pre; i < n; i++) x[i] = (i < pre + q1 || i >= pre + q1 + loud ? aq : al) * Math.sin(2 * Math.PI * hz * (i - pre) / fs);
  const ref = x.map((v) => v * 1e-3);
  const [L, R] = S.stereo(x, fs), [rL, rR] = S.stereo(ref, fs);
  const a = renderChain(bridge, params, dynamics, L, R, { sampleRate: fs, taps: true });
  const b = renderChain(bridge, params, dynamics, rL, rR, { sampleRate: fs });
  const W = Math.max(1, Math.round(fs / hz)); // one cycle per window
  const rows = [];
  for (let s0 = 0; s0 + W <= n; s0 += W) {
    let pa = 0, pb = 0, pk = 0;
    for (let i = s0; i < s0 + W; i++) { pa += a.L[i] * a.L[i]; pb += b.L[i] * b.L[i]; pk = Math.max(pk, Math.abs(a.L[i])); }
    rows.push({ t: (s0 + W / 2) / fs, red: pb > 0 ? 10 * Math.log10(pb / Math.max(pa, 1e-30)) + 60 : 0, refDb: M.db(pb / W) + 60, peak: pk });
  }
  const tUp = (pre + q1) / fs, tDown = (pre + q1 + loud) / fs;
  const mean = (t0, t1) => { const v = rows.filter((r) => r.t >= t0 && r.t < t1).map((r) => r.red); return v.reduce((s, d) => s + d, 0) / v.length; };
  const quiet = mean(tUp - 0.4, tUp - 0.05), held = mean(tDown - 0.2, tDown - 0.02), tail = mean(tDown + 1.2, tDown + 1.45);
  // where the step reaches the output: the reference render's envelope crossing halfway (in dB) between its two levels
  const mid = (lo, hi) => (lo + hi) / 2;
  const refQ = rows.filter((r) => r.t >= tUp - 0.3 && r.t < tUp - 0.05).map((r) => r.refDb);
  const refL = rows.filter((r) => r.t >= tDown - 0.3 && r.t < tDown - 0.05).map((r) => r.refDb);
  const lvlQ = refQ.reduce((s, d) => s + d, 0) / refQ.length, lvlL = refL.reduce((s, d) => s + d, 0) / refL.length;
  const up = rows.find((r) => r.t >= tUp - 0.05 && r.refDb > mid(lvlQ, lvlL));
  const down = rows.find((r) => r.t >= tDown - 0.05 && r.refDb < mid(lvlQ, lvlL));
  const amount = held - quiet;
  const engaged = amount > 1;
  const reach = engaged && up ? rows.find((r) => r.t >= up.t - 0.01 && r.red >= held - 1) : null;
  const back = engaged && down ? rows.find((r) => r.t >= down.t && r.red <= tail + 1) : null;
  const early = up ? rows.filter((r) => r.t >= up.t && r.t < up.t + 0.05).reduce((m, r) => Math.max(m, r.peak), 0) : 0;
  const steady = rows.filter((r) => r.t >= tDown - 0.2 && r.t < tDown - 0.02).reduce((m, r) => Math.max(m, r.peak), 0);
  return {
    reductionDb: amount,                                      // extra gain reduction the +24 dB step causes, held
    quietReductionDb: quiet,                                  // reduction already on the -24 dBFS tone
    attackMs: reach ? (reach.t - up.t) * 1000 : null,         // step at the output -> within 1 dB of the held reduction
    releaseMs: back ? (back.t - down.t) * 1000 : null,        // step down at the output -> back within 1 dB of rest
    overshootDb: steady > 0 ? M.dbv(early) - M.dbv(steady) : 0, // first 50 ms peak vs the settled peak
    peakDb: M.dbv(M.samplePeak(a.L, a.R)),
    preCeilingDb: a.graph.ceilingTap ? M.dbv(a.graph.ceilingTap.peak) : null, // what reaches the output ceiling
    overUnity: a.graph.ceilingTap ? a.graph.ceilingTap.over1 : 0,           // samples the ceiling had to flatten
    trace: rows.filter((r, i) => i % 4 === 0).map((r) => [Math.round(r.t * 1e4) / 1e4, Math.round(r.red * 100) / 100]),
    tUp: up ? up.t : tUp, tDown: down ? down.t : tDown
  };
}

export function presetNames(bridge) {
  const chrome = Object.keys((bridge.chromeSettings && bridge.chromeSettings.presets) || {});
  const factory = Object.keys(bridge.FACTORY_PRESETS).filter((n) => !chrome.includes(n));
  return { chrome, factory, all: [...chrome, ...factory] };
}
