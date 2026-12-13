#!/usr/bin/env node
// DSP measurement and calibration regression suite (no browser, no audio device, writes nothing).
//
// Seeded synthetic film sound (whisper, dialogue, explosion, rumble under speech, quiet-loud-quiet) is rendered offline
// through the bridge's own wireGraph() and the real bridge/dynamics.worklet.js (tools/dsp/sim.mjs), then checked for:
//   - the meters themselves (BS.1770 K-weighting, true peak, EBU loudness range) and the test signals' specs
//   - the Chrome node behaviour the bridge relies on (biquad Q units, compressor makeup gain)
//   - calibration against the Mother of Flies measurement (measurements/mother-of-flies-21-23.json)
//   - every preset: finite output, peak ceiling and true peak, bypass, speech-to-rumble against the EQ prediction
//   - each worklet on its own: crossover, loudness trim, look-ahead ceiling on adversarial input
//   - the gain-reduction meters reading the stage that is actually routed (the AUTO-off phantom reading)
//   - attack, release and the dialogue numbers of three reference settings (update BASELINE on purpose only)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadBridge, loadWorklets, renderChain, biquadCoefficients, biquadResponseDb, CompressorKernel } from '../tools/dsp/sim.mjs';
import * as S from '../tools/dsp/signals.mjs';
import * as M from '../tools/dsp/metrics.mjs';
import { BANDS, eqResponse, eqBandGain, measurePreset, stepResponse, presetNames } from '../tools/dsp/measure.mjs';

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const notes = [];
const note = (line) => notes.push(line);

const bridge = loadBridge();
const FS = 48000;
const STARTUP = bridge.STARTUP_DYNAMICS; // what the bridge starts with: look-ahead limiter, clean ceiling
const FAST = bridge.DEFAULT_DYNAMICS;    // factory dynamics: Chrome's DynamicsCompressor as the limiter
const NAMES = presetNames(bridge);
const MEAS = JSON.parse(fs.readFileSync(path.join(ROOT, 'measurements/mother-of-flies-21-23.json'), 'utf8')).summary;
const SCEN = S.scenarios(FS, { seconds: 0.5 });
const SWEEP = S.scenarios(FS, { seconds: 0.3, only: ['explosion', 'rumble'] }); // short takes for the all-preset sweeps
const LONG = S.scenarios(FS, { seconds: 1, only: ['recovery'] });               // 8 s / 4 s / 8 s, enough for loudness range
const LA_CEILING = 0.93; // dynamics.worklet.js LA_CEILING (-0.63 dBFS)

const fmt = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : String(v));
const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: got ${fmt(got)}, want ${want} +/- ${tol}`);
const atMost = (got, max, what) => assert.ok(got <= max, `${what}: got ${fmt(got)}, want <= ${max}`);
const atLeast = (got, min, what) => assert.ok(got >= min, `${what}: got ${fmt(got)}, want >= ${min}`);
const memo = new Map();
const once = (key, fn) => { if (!memo.has(key)) memo.set(key, fn()); return memo.get(key); };
const P = (name) => bridge.presetParams(name);

// Every preset through the explosion and the rumble scenarios plus a torture clip, once per dynamics setting.
function torture(fs) {
  const n = Math.round(0.25 * fs), x = new Float64Array(5 * n);
  const r = S.rng(99);
  for (let i = 0; i < n; i++) {
    x[n + i] = Math.sin(2 * Math.PI * 45 * i / fs);                  // full-scale 45 Hz (bass shelf territory)
    x[2 * n + i] = 2 * r() - 1;                                       // full-scale white noise
    x[3 * n + i] = Math.sin(2 * Math.PI * 100 * i / fs) >= 0 ? 1 : -1; // full-scale square wave
    x[4 * n + i] = (i % 2 ? 1 : -1) * (i % 480 < 4 ? 1 : 0.05);       // spikes at Nyquist
  }
  return x;
}
const TORTURE = torture(FS);
function sweep(label) {
  return once('sweep:' + label, () => {
    const dyn = { startup: STARTUP, fast: FAST }[label];
    const rows = {};
    for (const name of NAMES.all) {
      const params = P(name);
      const m = measurePreset(bridge, params, dyn, FS, SWEEP, { only: ['explosion', 'rumble'], lite: true });
      const [L, R] = S.stereo(TORTURE);
      const t = renderChain(bridge, params, dyn, L, R, { sampleRate: FS, taps: true });
      m.torture = { sample: M.samplePeak(t.L, t.R), truePeak: M.truePeak(t.L, t.R), overUnity: t.graph.ceilingTap.over1,
                    finite: t.L.every(Number.isFinite) && t.R.every(Number.isFinite) };
      rows[name] = m;
    }
    return rows;
  });
}

// Drive one worklet processor directly, 128 frames at a time. `inputs` is a list of [L, R] buffers.
function runProcessor(proc, inputs, n) {
  const out = [new Float32Array(n), new Float32Array(n)];
  const oL = new Float32Array(128), oR = new Float32Array(128);
  for (let i = 0; i < n; i += 128) {
    const ins = inputs.map(([L, R]) => [L.subarray(i, i + 128), R.subarray(i, i + 128)]);
    proc.process(ins, [[oL, oR]], {});
    out[0].set(oL.subarray(0, Math.min(128, n - i)), i);
    out[1].set(oR.subarray(0, Math.min(128, n - i)), i);
  }
  return out;
}
const sine = (n, fs, hz, amp, phase = 0) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / fs + phase));
const toneDb = (x, fs, hz, from, to) => { // amplitude of one frequency (single-bin DFT over whole cycles), in dB
  let re = 0, im = 0;
  for (let i = from; i < to; i++) { const w = 2 * Math.PI * hz * i / fs; re += x[i] * Math.cos(w); im += x[i] * Math.sin(w); }
  return M.dbv(2 * Math.hypot(re, im) / (to - from));
};

// ------------------------------------------------------------------ harness, meters, test signals

test('the real bridge graph and all three worklets load and render', () => {
  const reg = loadWorklets(FS);
  for (const name of ['band-leveler', 'loudness-match', 'lookahead-limiter']) assert.equal(typeof reg[name], 'function', name + ' not registered');
  const [L, R] = S.stereo(SCEN.dialogue.x.subarray(SCEN.dialogue.seg.speech[0], SCEN.dialogue.seg.speech[0] + 8192));
  const r = renderChain(bridge, { ...P('max-max-0'), autoBalance: true }, { leveler: 'bass', match: true, limiter: 'lookahead', ceiling: 'warm' }, L, R, { sampleRate: FS });
  assert.equal(r.graph.bandLevelerNode.processor.constructor.name, 'BandLeveler');
  assert.equal(r.graph.matchNode.processor.constructor.name, 'LoudnessMatch');
  assert.equal(r.graph.lookaheadNode.processor.constructor.name, 'LookaheadLimiter');
  assert.ok(r.L.every(Number.isFinite) && M.samplePeak(r.L, r.R) > 0, 'rendered audio');
});

test('renders are deterministic: the same input gives bit-identical output', () => {
  const [L, R] = S.stereo(SCEN.explosion.x);
  const a = renderChain(bridge, P(bridge.STARTUP_PRESET_NAME), STARTUP, L, R, { sampleRate: FS });
  const b = renderChain(bridge, P(bridge.STARTUP_PRESET_NAME), STARTUP, L, R, { sampleRate: FS });
  assert.equal(M.hashFloat32(a.L, a.R), M.hashFloat32(b.L, b.R));
  assert.equal(M.hashFloat32(Float32Array.from(S.scenarios(FS, { seconds: 0.5 }).rumble.x)), M.hashFloat32(Float32Array.from(SCEN.rumble.x)));
});

test('meters are standard: BS.1770 K-weighting and loudness, 4x true peak, EBU loudness range', () => {
  const [sh, hp] = M.kWeightingCoefs(48000);
  const pub = [[1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585], [1, -2, 1, -1.99004745483398, 0.99007225036621]];
  [[sh.b0, sh.b1, sh.b2, sh.a1, sh.a2], [hp.b0, hp.b1, hp.b2, hp.a1, hp.a2]].forEach((c, i) => c.forEach((v, j) => near(v, pub[i][j], 1e-9, 'K-weighting coefficient')));
  const n = 3 * FS, one = sine(n, FS, 997, 1);
  near(M.loudness(one, new Float32Array(n), FS).integrated, -3.01, 0.01, '0 dBFS 997 Hz sine in one channel (LUFS)');
  const q = sine(4800, FS, FS / 4, 1, Math.PI / 4); // samples land at +/-0.707: 3 dB under the true peak
  near(M.dbv(M.samplePeak(q, q)), -3.01, 0.01, 'fs/4 sine sample peak');
  near(M.dbv(M.truePeak(q, q)), 0, 0.1, 'fs/4 sine true peak (dBTP)');
  // EBU Tech 3342 case 1: 20 s at -20 then 20 s at -30 LUFS gives LRA 10 LU
  const seg = (lufs) => sine(20 * FS, FS, 1000, Math.SQRT2 * Math.pow(10, (lufs - 0.691 + 0.691 - 3.0103) / 20));
  const a = seg(-20), b = seg(-30), x = new Float32Array(a.length + b.length);
  x.set(a); x.set(b, a.length);
  near(M.loudness(x, x, FS).lra, 10, 1, 'EBU 3342 loudness range (LU)');
});

test('test signals meet their specs: whisper -34 dBFS in 300-3400 Hz, dialogue -20, explosion +20 dB to 0 dBFS, rumble 40-100 Hz', () => {
  const w = SCEN.whisper, d = SCEN.dialogue, e = SCEN.explosion, r = SCEN.rumble, q = LONG.recovery;
  near(S.dbfs(S.rms(w.x, ...w.seg.speech)), -34, 0.01, 'whisper RMS (dBFS)');
  near(S.dbfs(S.rms(d.x, ...d.seg.speech)), -20, 0.01, 'dialogue RMS (dBFS)');
  const share = (x, seg, lo, hi) => { const [L, R] = S.stereo(x); const p = M.powerSpectrum(L, R, FS, { from: seg[0], to: seg[1] }); return M.bandDb(p, lo, hi) - M.bandDb(p, 1, FS / 2); };
  atLeast(share(w.x, w.seg.speech, 300, 3400), -0.05, 'whisper energy inside 300-3400 Hz (dB of total)');
  atLeast(share(r.parts.rumble, r.seg.mix, 40, 100), -0.1, 'rumble energy inside 40-100 Hz (dB of total)');
  atLeast(share(r.parts.speech, r.seg.mix, 1000, 3000), -0.05, 'masked speech energy inside 1-3 kHz (dB of total)');
  const boomPeak = S.dbfs(S.peakAbs(e.x.subarray(...e.seg.boom))), dlg = S.dbfs(S.rms(e.x, ...e.seg.before));
  near(boomPeak, 0, 0.01, 'explosion sample peak (dBFS)');
  assert.ok(boomPeak - dlg >= 18 && boomPeak - dlg <= 24, `explosion jump over the dialogue: ${fmt(boomPeak - dlg)} dB, want 18..24`);
  near(S.dbfs(S.peakAbs(q.x.subarray(...q.seg.loud))), -1, 0.01, 'recovery action peak (dBFS)');
  near(S.dbfs(S.rms(q.x, ...q.seg.before)), -20, 0.01, 'recovery dialogue RMS (dBFS)');
});

// ------------------------------------------------------------------ the Chrome nodes as the bridge uses them

test('Chrome reads the HPF Q in dB: the bridge\'s "0.707" HPF has a +1.7 dB bump just above its corner', () => {
  const spec = bridge.DSP_SPEC;
  for (const fs of [48000, 96000]) {
    const c = biquadCoefficients('highpass', 20, spec.hpf.Q, 0, fs);
    let best = [-99, 0];
    for (let f = 10; f <= 100; f += 0.25) { const g = biquadResponseDb(c, f, fs); if (g > best[0]) best = [g, f]; }
    near(best[0], 1.74, 0.1, `HPF bump at ${fs} Hz (dB)`);
    assert.ok(best[1] >= 24 && best[1] <= 29, `HPF bump frequency ${best[1]} Hz`);
    const butter = biquadCoefficients('highpass', 20, -3.0103, 0, fs); // what a flat (Butterworth) 20 Hz HPF would need
    let maxB = -99;
    for (let f = 10; f <= 100; f += 0.25) maxB = Math.max(maxB, biquadResponseDb(butter, f, fs));
    atMost(maxB, 0.01, 'Butterworth (Q = -3.01 dB) response peak');
  }
  note(`HPF: DSP_SPEC.hpf.Q = ${spec.hpf.Q} is read by Chrome as dB (linear Q 1.085): +1.74 dB at 26.5 Hz for a 20 Hz HPF.`);
});

test('shelves and the mid peak land where the preset numbers say', () => {
  const spec = bridge.DSP_SPEC;
  for (const fs of [48000, 96000]) {
    const low = biquadCoefficients('lowshelf', spec.bass.frequency, 1, 13, fs);
    near(biquadResponseDb(low, spec.bass.frequency, fs), 6.5, 0.01, 'low shelf at its corner (half the gain)');
    near(biquadResponseDb(low, 20, fs), 13, 0.5, 'low shelf at 20 Hz');
    const mid = biquadCoefficients('peaking', spec.mid.frequency, spec.mid.Q, 6, fs);
    near(biquadResponseDb(mid, spec.mid.frequency, fs), 6, 0.01, 'mid peak at 1 kHz');
    const high = biquadCoefficients('highshelf', spec.high.frequency, 1, -4, fs);
    near(biquadResponseDb(high, spec.high.frequency, fs), -2, 0.01, 'high shelf at its corner');
  }
});

test('compressor model follows Blink: AUTO adds +2.86 dB makeup, the fast limiter +0.18 dB', () => {
  const k = new CompressorKernel(FS), a = bridge.DSP_SPEC.autoBalance, l = bridge.DSP_SPEC.limiter;
  const makeupAuto = M.dbv(k.makeupGain(a.threshold, a.knee, a.ratio));
  const makeupFast = M.dbv(new CompressorKernel(FS).makeupGain(l.threshold, l.knee, l.ratio));
  near(makeupAuto, 2.86, 0.05, 'AUTO compressor makeup (dB)');
  near(makeupFast, 0.18, 0.03, 'fast limiter makeup (dB)');
  // so the fast limiter's static curve passes 0 dBFS for inputs above about +2 dBFS
  const crossing = l.threshold + (0 - makeupFast - l.threshold) * l.ratio;
  near(crossing, 2.1, 0.3, 'input level where the fast limiter output reaches 0 dBFS (dBFS)');
  note(`Compressor makeup: AUTO +${makeupAuto.toFixed(2)} dB (lifts quiet passages), fast limiter +${makeupFast.toFixed(2)} dB.`);
});

// ------------------------------------------------------------------ calibration against the real measurement

test('calibration: the EQ matches the Mother of Flies measurement band by band (96 kHz, its own settings)', () => {
  const rate = 96000;
  const x = S.concat(S.silence(rate / 2), S.scaleRms(S.pink(8 * rate, 7), -28));
  const [L, R] = S.stereo(x);
  const r = renderChain(bridge, MEAS.params, MEAS.dynamics, L, R, { sampleRate: rate });
  atMost(Math.max(0, ...r.trace.map((t) => t.lookahead)), 0.01, 'limiter idle, so this is the EQ alone (dB)');
  const opt = { from: rate, to: x.length };
  const pin = M.powerSpectrum(L, R, rate, opt), pout = M.powerSpectrum(r.L, r.R, rate, opt);
  const tol = { sub: 1.5, bass: 1.5, lowMid: 2.5, mid: 1.5, presence: 1.5, air: 1.5 };
  const got = {};
  for (const [name, lo, hi] of bridge.LEVEL_BANDS) {
    got[name] = M.bandDb(pout, lo, hi) - M.bandDb(pin, lo, hi);
    near(got[name], MEAS.bandChange[name], tol[name], `${name} band change vs measured (dB)`);
  }
  assert.ok(got.sub > got.bass && got.bass > got.lowMid && got.air < 0.5, 'band order sub > bass > lowMid, air flat');
  near(M.bandDb(pout, 20, 120) - M.bandDb(pin, 20, 120), MEAS.lowBoostMedian, 1.5, 'low boost 20-120 Hz vs measured median (dB)');
  note('Calibration (model vs measured dB): ' + bridge.LEVEL_BANDS.map(([n]) => `${n} ${got[n].toFixed(1)}/${MEAS.bandChange[n]}`).join(', '));
});

test('calibration: output ceiling -0.63 dBFS (measured -0.6), no clipped samples, and the logged AUTO-off "leveler" was the unrouted compressor', () => {
  const rate = 96000, n = 4 * rate;
  const mix = S.add(S.voiced(n, rate, 61, -26), S.scaleRms(S.bandpass(S.pink(n + 4096, 62), rate, 60, 12000).subarray(4096), -30),
                    S.scaleRms(S.bandNoise(n, rate, 25, 120, 64), -27));
  const hot = S.scalePeak(S.concat(S.silence(rate / 2), mix), -1); // hotter than the film, so the limiter has to work
  const [L, R] = S.stereo(hot);
  const r = renderChain(bridge, MEAS.params, MEAS.dynamics, L, R, { sampleRate: rate });
  atLeast(Math.max(...r.trace.map((t) => t.lookahead)), 3, 'limiter engaged (dB)');
  const peak = M.dbv(M.samplePeak(r.L, r.R));
  near(peak, M.dbv(LA_CEILING), 0.02, 'output sample peak (dBFS)');
  near(peak, MEAS.outPeakMax, 0.1, 'output sample peak vs measured outPeakMax (dBFS)');
  assert.equal(r.L.filter((v) => Math.abs(v) >= 0.999).length + r.R.filter((v) => Math.abs(v) >= 0.999).length, MEAS.clippedSamples, 'clipped samples');
  // At the film's own input peak (-11 dBFS) the compressor that AUTO-off routes around still reports work, like the log's
  // "leveler" column did (median 0.7, p95 2.9 dB); the corrected meter reads 0.
  const [fL, fR] = S.stereo(S.scalePeak(S.concat(S.silence(rate / 2), mix), MEAS.inPeakMax));
  const phantom = [], shown = [];
  renderChain(bridge, MEAS.params, MEAS.dynamics, fL, fR, { sampleRate: rate, prune: false, onBlock: (b, g, m) => {
    if ((b + 1) % 16 === 0 && b * 128 > rate) {
      phantom.push(Math.max(0, -g.autoBalanceComp.reduction));
      shown.push(bridge.appliedReductions(g, MEAS.params, MEAS.dynamics, m).leveler);
    }
  } });
  const med = M.percentile(phantom, 50), p95 = M.percentile(phantom, 95);
  // same order as the log (the synthetic mix is not the film, so only the size of the reading is compared)
  assert.ok(med >= 0.2 && med <= 2.5, `unrouted compressor median ${fmt(med)} dB, want 0.2..2.5 (log: ${MEAS.leveler.median})`);
  assert.ok(p95 >= 1.0 && p95 <= 4.5, `unrouted compressor p95 ${fmt(p95)} dB, want 1.0..4.5 (log: ${MEAS.leveler.p95})`);
  assert.equal(Math.max(...shown), 0, 'the corrected leveler meter with AUTO off');
  note(`Phantom leveler: model median ${med.toFixed(1)} / p95 ${p95.toFixed(1)} dB vs logged ${MEAS.leveler.median} / ${MEAS.leveler.p95} dB with AUTO off.`);
});

// ------------------------------------------------------------------ every preset

test(`every preset with the startup dynamics: finite, sample peak <= -0.63 dBFS, true peak <= 0 dBTP, nothing flattened`, () => {
  const rows = sweep('startup');
  assert.ok(Object.keys(rows).length >= 20, 'presets found: ' + Object.keys(rows).length);
  let worstTp = -99, worstName = '';
  for (const [name, m] of Object.entries(rows)) {
    assert.ok(m.allFinite && m.torture.finite, name + ': non-finite output');
    if (name === 'Flat (Bypass)') continue; // pass-through: checked on its own below
    atMost(m.worstSamplePeak, LA_CEILING * (1 + 2e-3), name + ' sample peak');
    atMost(m.torture.sample, LA_CEILING * (1 + 2e-3), name + ' torture sample peak');
    atMost(M.dbv(m.worstTruePeak), 0, name + ' true peak on the film scenarios (dBTP)');
    assert.equal(m.explosionOverUnity + m.torture.overUnity, 0, name + ': samples over 1.0 reached the ceiling');
    if (m.worstTruePeak > worstTp) { worstTp = m.worstTruePeak; worstName = name; }
  }
  note(`Startup dynamics: worst true peak ${M.dbv(worstTp).toFixed(2)} dBTP (${worstName}); every sample <= -0.63 dBFS.`);
});

test('every preset with the fast limiter: never above the clean ceiling (0.966); counts what the ceiling had to flatten', () => {
  const rows = sweep('fast');
  const flattened = [];
  for (const [name, m] of Object.entries(rows)) {
    assert.ok(m.allFinite && m.torture.finite, name + ': non-finite output');
    if (name === 'Flat (Bypass)') continue;
    atMost(m.worstSamplePeak, bridge.CEILING_MAX + 1e-6, name + ' sample peak');
    atMost(m.torture.sample, bridge.CEILING_MAX + 1e-6, name + ' torture sample peak');
    const over = m.explosionOverUnity + m.torture.overUnity;
    if (over) flattened.push(`${name} ${over}`);
  }
  note(`Fast limiter: the clean ceiling flattened samples over 1.0 for ${flattened.length}/${Object.keys(rows).length - 1} presets (hard clipping; the look-ahead startup default flattens none).`);
});

test('the warm ceiling stays under 0.966 too', () => {
  const warm = { ...FAST, ceiling: 'warm' };
  for (const name of [bridge.STARTUP_PRESET_NAME, 'maxBass4', 'Club / Festival Bangers'].filter((n) => NAMES.all.includes(n))) {
    const [L, R] = S.stereo(TORTURE);
    const r = renderChain(bridge, P(name), warm, L, R, { sampleRate: FS });
    atMost(M.samplePeak(r.L, r.R), bridge.CEILING_MAX + 1e-6, name + ' warm-ceiling peak');
  }
});

test('Flat (Bypass) passes the audio through bit for bit', () => {
  for (const key of ['explosion', 'rumble']) {
    const [L, R] = S.stereo(SCEN[key].x);
    const r = renderChain(bridge, P('Flat (Bypass)'), STARTUP, L, R, { sampleRate: FS });
    let diff = 0;
    for (let i = 0; i < L.length; i++) diff = Math.max(diff, Math.abs(r.L[i] - L[i]), Math.abs(r.R[i] - R[i]));
    assert.equal(diff, 0, key + ': bypass changed the audio');
  }
});

test('speech-to-rumble follows the EQ for every preset (within 1.5 dB): the dynamics never fix masking', () => {
  const rows = sweep('startup');
  for (const [name, m] of Object.entries(rows)) near(m.srrChange, m.srrChangeEq, 1.5, name + ' speech-to-rumble change vs EQ prediction (dB)');
  const best = Object.entries(rows).sort((a, b) => b[1].srrChange - a[1].srrChange)[0];
  const worst = Object.entries(rows).sort((a, b) => a[1].srrChange - b[1].srrChange)[0];
  note(`Speech-to-rumble change: best ${best[0]} ${best[1].srrChange.toFixed(1)} dB, worst ${worst[0]} ${worst[1].srrChange.toFixed(1)} dB.`);
});

test('the startup preset measures the same at 96 kHz (the live context rate) as at 48 kHz', () => {
  const params = P(bridge.STARTUP_PRESET_NAME);
  const hi = S.scenarios(96000, { seconds: 0.3, only: ['dialogue', 'rumble'] });
  const a = measurePreset(bridge, params, STARTUP, FS, S.scenarios(FS, { seconds: 0.3, only: ['dialogue', 'rumble'] }), { only: ['dialogue', 'rumble'], lite: true });
  const b = measurePreset(bridge, params, STARTUP, 96000, hi, { only: ['dialogue', 'rumble'], lite: true });
  near(b.dialogueBoost, a.dialogueBoost, 0.3, 'dialogue boost 96k vs 48k (dB)');
  near(b.srrChange, a.srrChange, 0.3, 'speech-to-rumble change 96k vs 48k (dB)');
  atMost(b.worstSamplePeak, LA_CEILING * (1 + 2e-3), '96k sample peak');
});

// ------------------------------------------------------------------ the worklets on their own

test('band-leveler worklet: the 150 Hz crossover sums flat, only the bass is turned down, it never adds gain', () => {
  for (const fs of [48000, 96000]) {
    const reg = loadWorklets(fs), n = 128 * Math.ceil(fs / 128), from = n / 2;
    for (const hz of [40, 100, 150, 220, 1000, 5000]) {
      const x = sine(n, fs, hz, 0.01);
      const [y] = runProcessor(new reg['band-leveler'](), [[x, x]], n);
      near(toneDb(y, fs, hz, from, n) - toneDb(x, fs, hz, from, n), 0, 0.05, `${fs} Hz: quiet ${hz} Hz through the crossover (dB)`);
    }
    // loud 50 Hz plus quiet 1 kHz: the bass comes down, the 1 kHz stays where it was
    const n2 = 2 * n, mix = Float32Array.from({ length: n2 }, (_, i) => 0.7 * Math.sin(2 * Math.PI * 50 * i / fs) + 0.01 * Math.sin(2 * Math.PI * 1000 * i / fs));
    const [y2] = runProcessor(new reg['band-leveler'](), [[mix, mix]], n2);
    atMost(toneDb(y2, fs, 50, n, n2) - toneDb(mix, fs, 50, n, n2), -3, '50 Hz turned down (dB)');
    near(toneDb(y2, fs, 1000, n, n2) - toneDb(mix, fs, 1000, n, n2), 0, 0.1, '1 kHz untouched (dB)');
    for (const amp of [0.001, 0.03, 0.3, 1]) {
      const x = sine(n, fs, 60, amp);
      const [y] = runProcessor(new reg['band-leveler'](), [[x, x]], n);
      atMost(M.dbv(S.rms(y, from, n)) - M.dbv(S.rms(x, from, n)), 0.05, `60 Hz at ${amp}: gain (dB)`);
    }
  }
});

test('loudness-match worklet: trim converges to the loudness gap, clamps to -14..+6 dB, holds in silence; its K-weighting is within 0.5 dB of BS.1770', () => {
  const fs = 48000, reg = loadWorklets(fs), n = 128 * Math.ceil(12 * fs / 128);
  const ref = Float32Array.from(S.scaleRms(S.pink(n, 5), -24));
  const trimFor = (gainDb, extra = 0) => {
    const proc = new reg['loudness-match']();
    let trim = null;
    proc.port.postMessage = (d) => { trim = d.trim; };
    const g = Math.pow(10, gainDb / 20), p = ref.map((v) => v * g);
    runProcessor(proc, [[p, p], [ref, ref]], n);
    const before = trim;
    if (extra) { const z = new Float32Array(extra); runProcessor(proc, [[z, z], [z, z]], extra); }
    return [before, trim];
  };
  near(trimFor(-3)[0], 3, 0.1, 'processed 3 dB quiet: trim (dB)');
  near(trimFor(4)[0], -4, 0.1, 'processed 4 dB loud: trim (dB)');
  near(trimFor(-12)[0], 6, 0.05, 'processed 12 dB quiet: trim clamps at (dB)');
  near(trimFor(20)[0], -14, 0.05, 'processed 20 dB loud: trim clamps at (dB)');
  const [settled, afterSilence] = trimFor(-3, 128 * 750);
  near(afterSilence, settled, 0.01, 'trim after 2 s of silence (dB)');
  // its K-weighting: RBJ cookbook formulas with libebur128's analogue numbers, which moves the shelf up about 12%
  const proc = new reg['loudness-match']();
  const [ws, wh] = [proc.kProc[0][0].c, proc.kProc[0][1].c], [ks, kh] = M.kWeightingCoefs(fs);
  let worst = [0, 0];
  for (let f = 20; f <= 20000; f *= 1.02) {
    const d = biquadResponseDb(ws, f, fs) + biquadResponseDb(wh, f, fs) - biquadResponseDb(ks, f, fs) - biquadResponseDb(kh, f, fs);
    if (Math.abs(d) > Math.abs(worst[0])) worst = [d, f];
  }
  atMost(Math.abs(worst[0]), 0.55, 'worklet K-weighting vs BS.1770 (dB)');
  note(`Loudness match: K-weighting differs from BS.1770 by up to ${worst[0].toFixed(2)} dB near ${Math.round(worst[1])} Hz (both sides use it, so the trim error is smaller).`);
});

test('lookahead-limiter worklet: transparent below 0.93, never above it on adversarial input, a 5 ms ramp, survives 2^31 samples', () => {
  for (const fs of [44100, 48000, 96000]) {
    const reg = loadWorklets(fs), N = Math.round(0.005 * fs) + 1, n = 128 * Math.ceil(fs / 128);
    // transparent: a -10 dBFS sine comes out N samples later, untouched
    const quiet = sine(n, fs, 440, 0.316);
    const [q] = runProcessor(new reg['lookahead-limiter'](), [[quiet, quiet]], n);
    for (let i = N; i < n; i++) assert.equal(q[i], quiet[i - N], `${fs}: sample ${i} changed below the ceiling`);
    // adversarial: spikes to +40 dB, a +12 dB square, a DC step to 3, white noise at +20 dB, Nyquist bursts
    const r = S.rng(3), adv = new Float32Array(4 * n);
    for (let i = 0; i < 4 * n; i++) {
      const seg = Math.floor(i / n);
      adv[i] = seg === 0 ? (i % 997 === 0 ? 100 : 0.2 * Math.sin(i / 7))
        : seg === 1 ? (Math.sin(2 * Math.PI * 50 * i / fs) >= 0 ? 4 : -4)
        : seg === 2 ? (i % n < n / 2 ? 0.5 : 3)
        : (i % 2 ? 1 : -1) * (i % 300 < 30 ? 30 : 10 * r());
    }
    const [y] = runProcessor(new reg['lookahead-limiter'](), [[adv, adv]], 4 * n);
    let peak = 0;
    for (const v of y) peak = Math.max(peak, Math.abs(v));
    atMost(M.dbv(peak) - M.dbv(LA_CEILING), 0.01, `${fs}: overshoot over the ceiling (dB)`);
    // the ramp: a step from 0.5 to 3 is approached over 5 ms and reached exactly when the step comes out
    const stepAt = n / 2, outAt = stepAt + N, dc = Float32Array.from({ length: n }, (_, i) => (i < stepAt ? 0.5 : 3));
    const [d] = runProcessor(new reg['lookahead-limiter'](), [[dc, dc]], n);
    let start = outAt;
    while (start > N && d[start - 1] / dc[start - 1 - N] < 0.9999) start--;
    near((outAt - start) / fs * 1000, 5, 0.2, `${fs}: ramp length (ms)`);
    near(d[outAt] / dc[outAt - N], LA_CEILING / 3, 1e-4, `${fs}: gain on the step's first sample`);
    // long sessions: indices past 2^31 (6.2 h at 96 kHz) keep working
    const late = new reg['lookahead-limiter']();
    late.n = 2 ** 31 - 3 * 128;
    const burst = Float32Array.from({ length: 8 * 128 }, (_, i) => 2 * Math.sin(i / 5));
    const [z] = runProcessor(late, [[burst, burst]], 8 * 128);
    atMost(Math.max(...z.map(Math.abs)), LA_CEILING * 1.0012, `${fs}: peak after 2^31 samples`);
  }
});

// ------------------------------------------------------------------ gain-reduction meters

test('meters read the stage the audio is routed through, for every routing and fallback', () => {
  const combos = [];
  for (const autoBalance of [true, false]) for (const leveler of ['full', 'slow', 'bass']) for (const limiter of ['fast', 'lookahead'])
    for (const missing of [[], ['band-leveler'], ['lookahead-limiter']]) combos.push({ autoBalance, leveler, limiter, missing });
  const empty = new Float32Array(0);
  for (const c of combos) {
    const params = { ...P('max-max-0'), autoBalance: c.autoBalance }, dyn = { ...STARTUP, leveler: c.leveler, limiter: c.limiter };
    const { graph } = renderChain(bridge, params, dyn, empty, empty, { sampleRate: FS, missing: c.missing });
    graph.autoBalanceComp.reduction = -3; graph.masterLimiter.reduction = -2;
    const meters = { band: 4, lookahead: 5 };
    const routedLeveler = graph.autoBalanceWetGain.gain.value === 1 ? 3 : graph.bandLevelerGain.gain.value === 1 ? 4 : 0;
    const routedLimiter = graph.lookaheadGain.gain.value === 1 ? 5 : graph.limiterFastGain.gain.value === 1 ? 2 : NaN;
    assert.deepEqual({ ...bridge.appliedReductions(graph, params, dyn, meters) }, { leveler: routedLeveler, limiter: routedLimiter }, JSON.stringify(c));
  }
  const g = { autoBalanceComp: { reduction: -3 }, masterLimiter: { reduction: -2 }, bandLevelerNode: {}, lookaheadNode: {} };
  assert.deepEqual({ ...bridge.appliedReductions(g, { autoBalance: true, bypass: true }, STARTUP, { band: 4, lookahead: 5 }) }, { leveler: 0, limiter: 0 }, 'bypass');
});

test('meters: with AUTO off the leveler reads 0 while the unrouted compressor still reports work (phantom-reading regression)', () => {
  const params = { ...P('max-max-0'), autoBalance: false }, auto = { ...params, autoBalance: true };
  const [L, R] = S.stereo(SCEN.rumble.x);
  let compMax = 0, levMax = 0;
  renderChain(bridge, params, STARTUP, L, R, { sampleRate: FS, prune: false, onBlock: (b, g, m) => {
    compMax = Math.max(compMax, -g.autoBalanceComp.reduction);
    levMax = Math.max(levMax, bridge.appliedReductions(g, params, STARTUP, m).leveler);
  } });
  atLeast(compMax, 0.5, 'unrouted compressor reduction (what the old meter showed, dB)');
  assert.equal(levMax, 0, 'leveler meter with AUTO off');
  let mismatch = 0, seen = 0;
  renderChain(bridge, auto, STARTUP, L, R, { sampleRate: FS, onBlock: (b, g, m) => {
    const red = bridge.appliedReductions(g, auto, STARTUP, m);
    if (red.leveler !== Math.max(0, -g.autoBalanceComp.reduction)) mismatch++;
    seen = Math.max(seen, red.leveler);
  } });
  assert.equal(mismatch, 0, 'AUTO on: the meter is the compressor reading');
  atLeast(seen, 0.5, 'AUTO on: leveler reduction (dB)');
  // a missing look-ahead worklet: the audio takes the fast limiter, and so does the meter
  const hot = S.stereo(S.scalePeak(SCEN.explosion.x, 0));
  let fastSeen = 0;
  const r = renderChain(bridge, params, STARTUP, hot[0], hot[1], { sampleRate: FS, missing: ['lookahead-limiter'], onBlock: (b, g, m) => {
    fastSeen = Math.max(fastSeen, bridge.appliedReductions(g, params, STARTUP, m).limiter);
  } });
  assert.equal(r.graph.lookaheadNode, null);
  atLeast(fastSeen, 1, 'fallback limiter reading (dB)');
  atMost(M.samplePeak(r.L, r.R), bridge.CEILING_MAX + 1e-6, 'fallback output peak');
});

// ------------------------------------------------------------------ attack, release and the dialogue baseline

test('attack and release from a +24 dB tone step: look-ahead is down before the step arrives, no overshoot, releases in ~130 ms', () => {
  const params = { ...MEAS.params };
  const la = stepResponse(bridge, params, STARTUP, FS);
  const fast = stepResponse(bridge, params, FAST, FS);
  const auto = stepResponse(bridge, { ...params, autoBalance: true }, STARTUP, FS);
  const slow = stepResponse(bridge, { ...params, autoBalance: true }, { ...STARTUP, leveler: 'slow' }, FS);
  atMost(la.attackMs, 0.5, 'look-ahead attack (ms)');
  atMost(la.overshootDb, 0.01, 'look-ahead overshoot (dB)');
  near(la.peakDb, M.dbv(LA_CEILING), 0.01, 'look-ahead output peak (dBFS)');
  near(la.releaseMs, 130, 30, 'look-ahead release (ms)');
  near(la.reductionDb, 6.6, 0.3, 'look-ahead reduction on the step (dB)');
  atMost(fast.peakDb, M.dbv(bridge.CEILING_MAX) + 0.01, 'fast limiter output peak (dBFS)');
  atLeast(auto.reductionDb, la.reductionDb + 2, 'AUTO adds the compressor to the limiter (dB)');
  atLeast(slow.releaseMs, auto.releaseMs * 1.5, 'Slow leveler releases more slowly than Full (ms)');
  note(`Step +24 dB: look-ahead attack ${la.attackMs.toFixed(0)} ms, release ${la.releaseMs.toFixed(0)} ms; fast limiter pre-ceiling ${fast.preCeilingDb.toFixed(2)} dBFS with ${fast.overUnity} samples flattened; AUTO release ${auto.releaseMs.toFixed(0)} ms, Slow ${slow.releaseMs.toFixed(0)} ms.`);
});

// Dialogue numbers of three reference settings (48 kHz, the suite's scenarios). If a DSP change moves them on purpose,
// re-measure and update BASELINE in the same commit.
const BASELINE = {
  'measured settings (max-max-0, AUTO off)': { params: () => ({ ...MEAS.params, autoBalance: false }),
    want: { dialogueBoost: 3.14, whisperLift: 3.18, srrChange: -7.95, rumbleDucking: -1.15, pumping: 3.9, explosionReductionMax: 10.89, lraOut: 5.66 } },
  'same with AUTO on (max-max-0-auto)': { params: () => ({ ...MEAS.params, autoBalance: true }),
    want: { dialogueBoost: 4.54, whisperLift: 6.03, srrChange: -7.67, rumbleDucking: -3.55, pumping: 3.12, explosionReductionMax: 13.61, lraOut: 3.79 } },
  'Late Night Movies & Dialogue': { params: () => P('Late Night Movies & Dialogue'),
    want: { dialogueBoost: 3.38, whisperLift: 4.39, srrChange: -2.53, rumbleDucking: -0.95, pumping: 1.04, explosionReductionMax: 7.67, lraOut: 4.82 } }
};
const TOL = { dialogueBoost: 0.4, whisperLift: 0.4, srrChange: 0.5, rumbleDucking: 0.5, pumping: 0.75, explosionReductionMax: 1.0, lraOut: 0.5 };

for (const [label, { params, want }] of Object.entries(BASELINE)) {
  test(`dialogue baseline holds: ${label}`, () => {
    const m = measurePreset(bridge, params(), STARTUP, FS, { ...SCEN, recovery: LONG.recovery });
    for (const [k, v] of Object.entries(want)) near(m[k], v, TOL[k], `${label}: ${k}`);
    atMost(m.worstSamplePeak, LA_CEILING * (1 + 2e-3), label + ' sample peak');
    near(m.lraIn, 5.85, 0.3, 'input loudness range of the recovery scenario (LU)');
    if (label.includes('AUTO on')) atMost(m.lraOut, m.lraIn - 1.5, 'AUTO narrows the loudness range (LU)');
  });
}

// ------------------------------------------------------------------ run

const t0 = Date.now();
let failures = 0;
for (const [name, fn] of cases) {
  try {
    const t = Date.now();
    await fn();
    console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  } catch (err) {
    failures += 1;
    console.error('FAIL ' + name + '\n' + (err && err.stack ? err.stack : err));
  }
}
for (const line of notes) console.log('NOTE ' + line);
console.log(`${cases.length - failures}/${cases.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)} s; offline renders of the real bridge graph and worklets; no browser or audio device opened`);
if (failures) process.exit(1);
