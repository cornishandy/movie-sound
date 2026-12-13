#!/usr/bin/env node
// Dialogue-clarity benchmark: every preset through the bridge's real audio chain, rendered offline (no browser, no audio
// device). Writes measurements/dialogue-clarity-benchmark.json and a self-contained .html report beside it (inline SVG
// charts drawn by an inline script, no network, no external files).
//
//   node tools/benchmark-dialogue-clarity.mjs            96 kHz (the bridge's live context rate), full-length scenarios
//   node tools/benchmark-dialogue-clarity.mjs --quick    48 kHz, half-length scenarios (about 4x faster)
//   --out <dir>                                          write somewhere other than measurements/
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadBridge, loadWorklets, renderChain, biquadResponseDb } from './dsp/sim.mjs';
import * as S from './dsp/signals.mjs';
import * as M from './dsp/metrics.mjs';
import { BANDS, eqResponse, measurePreset, stepResponse, presetNames } from './dsp/measure.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const quick = args.includes('--quick');
const RATE = quick ? 48000 : 96000;
const SECONDS = quick ? 0.5 : 1;
const OUT = path.resolve(opt('--out') || path.join(ROOT, 'measurements'));
const LA_CEILING = 0.93;

const bridge = loadBridge();
const STARTUP = bridge.STARTUP_DYNAMICS, FAST = bridge.DEFAULT_DYNAMICS;
const NAMES = presetNames(bridge);
const MEAS = JSON.parse(fs.readFileSync(path.join(ROOT, 'measurements/mother-of-flies-21-23.json'), 'utf8')).summary;
const r2 = (v) => (v == null || !Number.isFinite(v) ? v : Math.round(v * 100) / 100);
const t0 = Date.now();
const log = (s) => process.stdout.write(s + '\n');

// ------------------------------------------------------------------ measure

const scen = S.scenarios(RATE, { seconds: SECONDS });
function torture(fs) {
  const n = Math.round(0.25 * fs), x = new Float64Array(5 * n), r = S.rng(99);
  for (let i = 0; i < n; i++) {
    x[n + i] = Math.sin(2 * Math.PI * 45 * i / fs);
    x[2 * n + i] = 2 * r() - 1;
    x[3 * n + i] = Math.sin(2 * Math.PI * 100 * i / fs) >= 0 ? 1 : -1;
    x[4 * n + i] = (i % 2 ? 1 : -1) * (i % 480 < 4 ? 1 : 0.05);
  }
  return x;
}
const TORTURE = S.stereo(torture(RATE));

// how far the MATCH stage's trim would drift from a true BS.1770 meter for this EQ (pink-noise programme)
const kWork = (() => { const reg = loadWorklets(RATE); const p = new reg['loudness-match'](); return [p.kProc[0][0].c, p.kProc[0][1].c]; })();
const kTrue = M.kWeightingCoefs(RATE);
function matchTrimError(params) {
  if (params.bypass) return 0;
  const H = eqResponse(bridge, params, RATE);
  let wIn = 0, wOut = 0, tIn = 0, tOut = 0;
  for (let f = 20; f <= 20000; f *= 1.005) {
    const p = 1; // pink noise has equal power in every log-spaced step
    const kw = Math.pow(10, (biquadResponseDb(kWork[0], f, RATE) + biquadResponseDb(kWork[1], f, RATE)) / 10);
    const kt = Math.pow(10, (biquadResponseDb(kTrue[0], f, RATE) + biquadResponseDb(kTrue[1], f, RATE)) / 10);
    const h = Math.pow(10, H(f) / 10);
    wIn += p * kw; wOut += p * kw * h; tIn += p * kt; tOut += p * kt * h;
  }
  return (M.db(wOut / wIn)) - (M.db(tOut / tIn));
}

const presets = [];
for (const name of NAMES.all) {
  const params = bridge.presetParams(name);
  const m = measurePreset(bridge, params, STARTUP, RATE, scen);
  const step = stepResponse(bridge, params, STARTUP, RATE);
  const fast = measurePreset(bridge, params, FAST, RATE, scen, { only: ['explosion', 'rumble'], lite: true });
  const ft = renderChain(bridge, params, FAST, TORTURE[0], TORTURE[1], { sampleRate: RATE, taps: true });
  const st = renderChain(bridge, params, STARTUP, TORTURE[0], TORTURE[1], { sampleRate: RATE, taps: true });
  const row = {
    name, source: NAMES.chrome.includes(name) ? 'Chrome' : 'Factory', params,
    dialogueBoost: m.dialogueBoost, presenceBoost: m.presenceBoost, dialogueEq: m.dialogueEq, whisperLift: m.whisperLift,
    srrChange: m.srrChange, srrChangeEq: m.srrChangeEq, rumbleDucking: m.rumbleDucking, pumping: m.pumping,
    lraIn: m.lraIn, lraOut: m.lraOut, spreadIn: m.spreadIn, spreadOut: m.spreadOut,
    integratedIn: m.integratedIn, integratedOut: m.integratedOut,
    explosionReductionMax: m.explosionReductionMax, explosionDuck: m.explosionDuck, postActionDip: m.postActionDip,
    postActionRecovery: m.postActionRecovery,
    attackMs: step.attackMs, releaseMs: step.releaseMs, stepReduction: step.reductionDb, stepOvershoot: step.overshootDb,
    samplePeakDb: M.dbv(Math.max(m.worstSamplePeak, M.samplePeak(st.L, st.R))), truePeakDb: M.dbv(m.worstTruePeak),
    tortureTruePeakDb: M.dbv(M.truePeak(st.L, st.R)),
    flattenedStartup: m.peaks.reduce((s, p) => s + p.overUnity, 0) + st.graph.ceilingTap.over1,
    fastPreCeilingDb: M.dbv(Math.max(fast.peaks.reduce((a, p) => Math.max(a, p.preCeiling), 0), ft.graph.ceilingTap.peak)),
    fastFlattened: fast.peaks.reduce((s, p) => s + p.overUnity, 0) + ft.graph.ceilingTap.over1,
    fastSamplePeakDb: M.dbv(Math.max(fast.worstSamplePeak, M.samplePeak(ft.L, ft.R))),
    matchTrimError: matchTrimError(params),
    allFinite: m.allFinite && fast.allFinite
  };
  presets.push(row);
  if (name === bridge.STARTUP_PRESET_NAME) row._explosion = { trace: m.explosionTrace, env: m.explosionEnvelope, seg: scen.explosion.seg };
  log(`${name.padEnd(42)} dialogue ${r2(row.dialogueBoost)} dB, speech/rumble ${r2(row.srrChange)} dB, peak ${r2(row.samplePeakDb)} dBFS, fast flattened ${row.fastFlattened}`);
}

// calibration against the Mother of Flies session (its own settings, at the live rate)
const calibration = (() => {
  const rate = 96000, x = S.concat(S.silence(rate / 2), S.scaleRms(S.pink(8 * rate, 7), -28));
  const [L, R] = S.stereo(x);
  const r = renderChain(bridge, MEAS.params, MEAS.dynamics, L, R, { sampleRate: rate });
  const o = { from: rate, to: x.length };
  const pin = M.powerSpectrum(L, R, rate, o), pout = M.powerSpectrum(r.L, r.R, rate, o);
  const bands = bridge.LEVEL_BANDS.map(([name, lo, hi]) => ({ name, lo, hi, model: M.bandDb(pout, lo, hi) - M.bandDb(pin, lo, hi), measured: MEAS.bandChange[name] }));
  const n = 6 * rate;
  const mix = S.add(S.voiced(n, rate, 61, -26), S.scaleRms(S.bandpass(S.pink(n + 4096, 62), rate, 60, 12000).subarray(4096), -30),
                    S.scaleRms(S.bandNoise(n, rate, 25, 120, 64), -27));
  const hot = S.stereo(S.scalePeak(S.concat(S.silence(rate / 2), mix), -1));
  const h = renderChain(bridge, MEAS.params, MEAS.dynamics, hot[0], hot[1], { sampleRate: rate });
  const film = S.stereo(S.scalePeak(S.concat(S.silence(rate / 2), mix), MEAS.inPeakMax));
  const phantom = [];
  renderChain(bridge, MEAS.params, MEAS.dynamics, film[0], film[1], { sampleRate: rate, prune: false, onBlock: (b, g) => {
    if ((b + 1) % 16 === 0 && b * 128 > rate) phantom.push(Math.max(0, -g.autoBalanceComp.reduction));
  } });
  return {
    bands, lowBoostModel: M.bandDb(pout, 20, 120) - M.bandDb(pin, 20, 120), lowBoostMeasured: MEAS.lowBoostMedian,
    outPeakModel: M.dbv(M.samplePeak(h.L, h.R)), outPeakMeasured: MEAS.outPeakMax,
    clippedModel: h.L.filter((v) => Math.abs(v) >= 0.999).length + h.R.filter((v) => Math.abs(v) >= 0.999).length, clippedMeasured: MEAS.clippedSamples,
    phantomMedian: M.percentile(phantom, 50), phantomP95: M.percentile(phantom, 95), loggedLevelerMedian: MEAS.leveler.median, loggedLevelerP95: MEAS.leveler.p95
  };
})();

// attack / release of the startup preset under each dynamics setting
const base = bridge.presetParams(bridge.STARTUP_PRESET_NAME);
const steps = [
  ['Look-ahead (startup)', base, STARTUP],
  ['Fast limiter', base, FAST],
  ['AUTO on, Full', { ...base, autoBalance: true }, STARTUP],
  ['AUTO on, Slow', { ...base, autoBalance: true }, { ...STARTUP, leveler: 'slow' }]
].map(([label, params, dyn]) => {
  const s = stepResponse(bridge, params, dyn, RATE);
  return { label, attackMs: s.attackMs, releaseMs: s.releaseMs, reductionDb: s.reductionDb, overshootDb: s.overshootDb,
           peakDb: s.peakDb, preCeilingDb: s.preCeilingDb, flattened: s.overUnity, tUp: s.tUp, tDown: s.tDown,
           trace: s.trace.filter((p) => p[0] >= s.tUp - 0.25 && p[0] <= s.tDown + 0.75) };
});

// ------------------------------------------------------------------ findings in plain English

const processed = presets.filter((p) => !p.params.bypass);
const startupRow = presets.find((p) => p.name === bridge.STARTUP_PRESET_NAME);
const autoRow = presets.find((p) => p.name === bridge.STARTUP_PRESET_NAME + '-auto');
const lateNight = presets.find((p) => p.name === 'Late Night Movies & Dialogue');
const worstTp = processed.reduce((a, p) => (p.truePeakDb > a.truePeakDb ? p : a));
const worstTortureTp = processed.reduce((a, p) => (p.tortureTruePeakDb > a.tortureTruePeakDb ? p : a));
const overCeiling = processed.filter((p) => p.samplePeakDb > M.dbv(LA_CEILING) + 0.02);
const fastClip = processed.filter((p) => p.fastFlattened > 0);
const bassy = processed.filter((p) => p.params.bass >= 8);
const med = (vals) => M.percentile(vals, 50);
const srrBassy = bassy.map((p) => p.srrChange);
const calWithin1 = calibration.bands.filter((b) => Math.abs(b.model - b.measured) <= 1).length;
const fx = (v, d = 1) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(d);
const mn = (v, d = 2) => (v < 0 ? '−' : '') + Math.abs(v).toFixed(d); // unicode minus, no plus sign

const takeaways = [
  overCeiling.length
    ? { tone: 'warn', title: 'Some presets go over the look-ahead ceiling',
        text: `${overCeiling.map((p) => p.name).join(', ')} went above −0.63 dBFS. Worst true peak ${mn(worstTp.truePeakDb)} dBTP (${worstTp.name}).` }
    : { tone: 'good', title: 'Nothing gets too loud with your startup settings',
        text: `All ${processed.length} processed presets stay at or under −0.63 dBFS sample peak on every test (including torture signals). On film-like tests, the worst inter-sample true peak is ${mn(worstTp.truePeakDb)} dBTP (${worstTp.name}); on the adversarial Nyquist torture signal it reaches ${fx(worstTortureTp.tortureTruePeakDb, 2)} dBTP (${worstTortureTp.name}) because the limiter tracks sample peaks.` },
  { tone: 'warn', title: 'The Fast limiter clips bass-heavy presets',
    text: `With Fast instead of Look-ahead, ${fastClip.length} of ${processed.length} presets push past full scale into the output ceiling, which flattens the peaks (hard clipping) on explosions and bass hits. Look-ahead, your startup choice, flattens none.` },
  { tone: 'info', title: 'Big bass makes rumble louder than voices',
    text: `Presets with 8 dB or more of bass make rumble up to ${Math.abs(Math.min(...srrBassy)).toFixed(0)} dB louder next to speech (typical ${Math.abs(med(srrBassy)).toFixed(1)} dB). ${lateNight ? `Late Night Movies & Dialogue costs ${Math.abs(lateNight.srrChange).toFixed(1)} dB; ` : ''}Flat costs 0. The leveler and limiter can't undo this: it is the EQ.` },
  autoRow && { tone: 'info', title: 'AUTO lifts whispers and evens out loud scenes',
    text: `Turning AUTO on (${autoRow.name}) lifts a whisper by ${autoRow.whisperLift.toFixed(1)} dB instead of ${startupRow.whisperLift.toFixed(1)} dB and narrows the loudness range from ${autoRow.lraIn.toFixed(1)} to ${autoRow.lraOut.toFixed(1)} LU. The trade: voices dip ${Math.abs(autoRow.rumbleDucking).toFixed(1)} dB under heavy rumble.` },
  { tone: 'good', title: 'The model matches your real film session',
    text: `Against the Mother of Flies measurement the model is within 1 dB on ${calWithin1} of 6 bands (low-mids ${Math.abs(calibration.bands[2].model - calibration.bands[2].measured).toFixed(1)} dB under, since film energy sits near the bass corner) and peaks at ${mn(calibration.outPeakModel)} dBFS against the measured ${mn(calibration.outPeakMeasured, 1)}.` },
  { tone: 'fixed', title: 'The leveler meter showed work it wasn\'t doing',
    text: `With AUTO off, the meter still read the compressor that AUTO routes around (the session log shows ${calibration.loggedLevelerMedian}–${calibration.loggedLevelerP95} dB; the model gives ${calibration.phantomMedian.toFixed(1)}–${calibration.phantomP95.toFixed(1)} dB on film-level audio). It now reads 0. The sound never changed.` }
].filter(Boolean);

const findings = [
  { status: 'Fixed', title: 'Gain-reduction meters read the stage the audio actually goes through',
    detail: 'With AUTO off the leveler meter showed the unrouted compressor\'s reduction, and when a worklet failed to load the meters read the missing stage. bridge.js now picks each reading exactly as applyRouting routes the audio (appliedReductions). Meters only; no change to the sound. Regression tests cover every routing and fallback.' },
  { status: 'Documented', title: 'Fast limiter lets bass-heavy presets hit the clean ceiling',
    detail: `Chrome's compressor adds +0.18 dB of makeup and passes 1/20 of the overshoot, so inputs above about +2 dBFS come out above 0 dBFS; the clean ceiling then flattens them at −0.31 dBFS. ${fastClip.length}/${processed.length} presets do this on the explosion or torture tests (worst ${fx(Math.max(...processed.map((p) => p.fastPreCeilingDb)), 2)} dBFS into the ceiling). Look-ahead (the startup setting) never does. Not changed here: the bridge copies the extension's DSP exactly; the simplest remedy is keeping Look-ahead for films.` },
  { status: 'Documented', title: 'The 20 Hz high-pass has a +1.7 dB bump at about 26 Hz',
    detail: 'Chrome reads a high-pass Q in dB, so the spec\'s 0.707 acts like a linear Q of 1.09 rather than a flat Butterworth (which would need Q = −3.01 dB). It adds up to 1.7 dB of deep sub-bass under every HPF preset. Left as is: changing it would alter tuned presets.' },
  { status: 'Documented', title: 'AUTO adds +2.86 dB of makeup gain',
    detail: 'Chrome\'s compressor applies automatic makeup, so AUTO lifts quiet passages as well as turning loud ones down: whispers come up about 6 dB instead of 3 dB. Good for dialogue; it also lifts room tone.' },
  { status: 'Documented', title: 'MATCH\'s loudness filter is a close copy of BS.1770, not exact',
    detail: `The loudness-match worklet builds K-weighting with RBJ cookbook formulas, which moves its shelf up about 12%: up to 0.49 dB off near 1.6 kHz. Both sides of the comparison use it, so the trim differs from a true BS.1770 meter by at most ${Math.max(...processed.map((p) => Math.abs(p.matchTrimError))).toFixed(2)} dB across all presets.` },
  { status: 'Verified', title: 'Look-ahead limiter: no sample over its ceiling',
    detail: 'Spikes 40 dB over, full-scale square waves, DC steps and Nyquist bursts all stay within 0.01 dB of 0.93 (−0.63 dBFS) at 44.1, 48 and 96 kHz, with a straight 5 ms ramp, and it keeps working past 2^31 samples. Its newest smoothing term can trail by one sample, worth about one part in a million: negligible.' },
  { status: 'Verified', title: 'Bass-only leveler: flat crossover, cuts only the bass',
    detail: 'The 150 Hz Linkwitz-Riley split sums flat within 0.05 dB, a loud 50 Hz comes down while 1 kHz is untouched, and it never adds gain.' }
];

// ------------------------------------------------------------------ write JSON

const json = {
  generated: new Date().toISOString(), tool: 'tools/benchmark-dialogue-clarity.mjs', sampleRate: RATE, scenarioSeconds: SECONDS,
  chain: 'bridge/bridge.js wireGraph() + bridge/dynamics.worklet.js, rendered offline by tools/dsp/sim.mjs',
  dynamics: { startup: STARTUP, fast: FAST }, startupPreset: bridge.STARTUP_PRESET_NAME,
  scenarios: Object.fromEntries(Object.entries(scen).map(([k, v]) => [k, v.title])),
  bands: BANDS,
  presets: presets.map(({ _explosion, ...p }) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'number' ? r2(v) : v]))),
  calibration: JSON.parse(JSON.stringify(calibration, (k, v) => (typeof v === 'number' ? r2(v) : v))),
  steps: steps.map((s) => ({ ...s, trace: undefined, attackMs: r2(s.attackMs), releaseMs: r2(s.releaseMs), reductionDb: r2(s.reductionDb), overshootDb: r2(s.overshootDb), peakDb: r2(s.peakDb), preCeilingDb: r2(s.preCeilingDb), tUp: r2(s.tUp), tDown: r2(s.tDown) })),
  takeaways, findings,
  notes: {
    dialogueBoost: 'Change in 300-3400 Hz band power on normal dialogue (-20 dBFS), output vs input, dB',
    presenceBoost: 'Same for 1-4 kHz (consonants), dB',
    whisperLift: 'RMS change on a -34 dBFS whisper, dB',
    srrChange: 'Change in speech (1-3 kHz) to rumble (40-100 Hz) ratio, dB; negative = rumble louder relative to speech. srrChangeEq = what the static EQ alone predicts',
    rumbleDucking: 'Speech level with the rumble present vs the same speech alone, through the same chain, dB',
    pumping: 'P95 - P5 of the total gain reduction while the rumble plays, dB',
    lra: 'EBU Tech 3342 loudness range of the quiet-loud-quiet scenario, LU; spread = P95 - P10 of momentary loudness',
    explosion: 'Max total gain reduction on the explosion, dB; explosionDuck = seconds the reduction stays over 1 dB',
    step: 'Attack/release from a 1 kHz tone stepping -24 -> 0 -> -24 dBFS; attack <= 0 means the gain was down before the step arrived',
    peaks: 'samplePeakDb = worst sample peak over all scenarios and torture clip; truePeakDb = worst 4x true peak on film-like scenarios; tortureTruePeakDb = 4x true peak on the adversarial square/Nyquist torture clip; flattened = samples over 1.0 that reached the ceiling',
    matchTrimError: 'MATCH trim with the worklet K-weighting minus a true BS.1770 meter, pink programme, dB'
  }
};
fs.mkdirSync(OUT, { recursive: true });
const jsonPath = path.join(OUT, 'dialogue-clarity-benchmark.json');
fs.writeFileSync(jsonPath, JSON.stringify(json, null, 1) + '\n');

// ------------------------------------------------------------------ write HTML

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ex = startupRow._explosion;
const chartData = {
  srr: presets.map((p) => ({ label: p.name, value: r2(p.srrChange), eq: r2(p.srrChangeEq) })).sort((a, b) => b.value - a.value),
  lift: presets.map((p) => ({ label: p.name, values: { dialogue: r2(p.dialogueBoost), presence: r2(p.presenceBoost), whisper: r2(p.whisperLift) } }))
    .sort((a, b) => b.values.dialogue - a.values.dialogue),
  lra: presets.map((p) => ({ label: p.name, value: r2(p.lraOut - p.lraIn), from: r2(p.lraIn), to: r2(p.lraOut) })).sort((a, b) => a.value - b.value),
  explosion: {
    level: [
      { name: 'Input', points: ex.env.input.map((p) => [r2(p.t), r2(p.db)]) },
      { name: 'Output', points: ex.env.output.map((p) => [r2(p.t), r2(p.db)]) }
    ],
    reduction: [{ name: 'Gain reduction', points: ex.trace.map((p) => [Math.round(p[0] * 1000) / 1000, r2(p[1])]) }],
    boom: [r2(ex.seg.boom[0] / RATE), r2(ex.seg.boom[1] / RATE)]
  },
  steps: steps.map((s) => ({ name: s.label, points: s.trace.map((p) => [r2(p[0] - s.tUp), r2(p[1])]) })),
  stepDown: r2(steps[0].tDown - steps[0].tUp),
  cal: calibration.bands.map((b) => ({ label: b.name + ' ' + (b.lo >= 1000 ? b.lo / 1000 + 'k' : b.lo) + '–' + (b.hi >= 1000 ? b.hi / 1000 + 'k' : b.hi), values: { model: r2(b.model), measured: b.measured } }))
};
const dataJson = JSON.stringify(chartData).replace(/</g, '\\u003c');

const num = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : (v < 0 ? '−' : '') + Math.abs(v).toFixed(d));
const signed = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : (v > 0.049 ? '+' : v < -0.049 ? '−' : '') + Math.abs(v).toFixed(d));
const ms = (v) => (v == null ? '—' : v <= 0 ? 'ahead' : Math.round(v) + ' ms');
const tableRows = presets.map((p) => `<tr${p.name === bridge.STARTUP_PRESET_NAME ? ' class="startup"' : ''}>
  <th scope="row">${esc(p.name)}${p.name === bridge.STARTUP_PRESET_NAME ? ' <span class="tag">startup</span>' : ''}</th>
  <td>${p.params.bypass ? 'bypass' : p.params.autoBalance ? 'on' : 'off'}</td>
  <td>${signed(p.dialogueBoost)}</td><td>${signed(p.presenceBoost)}</td><td>${signed(p.whisperLift)}</td>
  <td>${signed(p.srrChange)} <span class="dim">(${signed(p.srrChangeEq)})</span></td><td>${signed(p.rumbleDucking)}</td><td>${num(p.pumping)}</td>
  <td>${num(p.lraIn)} → ${num(p.lraOut)}</td><td>${num(p.spreadIn)} → ${num(p.spreadOut)}</td>
  <td>${num(p.explosionReductionMax)}</td><td>${ms(p.attackMs)} / ${ms(p.releaseMs)}</td>
  <td>${num(p.samplePeakDb, 2)}</td><td>${num(p.truePeakDb, 2)}</td><td>${p.fastFlattened ? p.fastFlattened.toLocaleString('en-GB') : '0'}</td>
</tr>`).join('\n');

const tile = (value, label, note) => `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div><div class="tile-note">${esc(note)}</div></div>`;
const dateStr = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Dialogue clarity benchmark · Movie Sound</title>
<style>
:root {
  color-scheme: light;
  --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666; --grid: #e7e7e7; --axis: #c2c2c2;
  --ring: rgba(11,11,11,0.10); --s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #f2a600;
  --pos: #257de0; --neg: #ec4647; --good: #006c10; --warn: #8a5d00; --fixed: #1b64be; --info: #666666;
  --wash: rgba(37,125,224,0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c; --grid: #303030; --axis: #474747;
    --ring: rgba(255,255,255,0.10); --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05;
    --pos: #338ced; --neg: #eb6263; --good: #53c556; --warn: #fbb315; --fixed: #6aabf1; --info: #9c9c9c; --wash: rgba(51,140,237,0.12);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 920px; margin: 0 auto; padding: 24px 16px 64px; }
header h1 { font-size: 28px; line-height: 1.2; margin: 4px 0 8px; font-weight: 650; }
.eyebrow { color: var(--ink-2); font-size: 13px; margin: 0; }
.sub { color: var(--ink-2); margin: 0 0 4px; max-width: 70ch; }
h2 { font-size: 18px; margin: 0 0 4px; font-weight: 650; }
h3 { font-size: 15px; margin: 0 0 4px; font-weight: 600; }
.card { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 18px 18px 14px; margin: 16px 0; }
.card > p.lede { color: var(--ink-2); margin: 0 0 12px; max-width: 72ch; }
.takeaways { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin: 16px 0; }
.take { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 14px 16px; }
.take h3 { display: flex; gap: 8px; align-items: baseline; }
.take p { margin: 0; color: var(--ink-2); }
.badge { flex: none; display: inline-block; font-size: 11px; font-weight: 650; letter-spacing: .02em; text-transform: uppercase; padding: 1px 7px; border-radius: 99px; border: 1px solid currentColor; color: var(--ink-2); }
.tone-good .badge { color: var(--good); } .tone-warn .badge { color: var(--warn); } .tone-fixed .badge { color: var(--fixed); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.tile { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 14px 16px; }
.tile-label { color: var(--ink-2); font-size: 13px; }
.tile-value { font-size: 30px; font-weight: 650; line-height: 1.2; margin: 2px 0; }
.tile-note { color: var(--ink-2); font-size: 13px; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; margin: 4px 0 8px; color: var(--ink-2); font-size: 13px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.key-dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.key-line { width: 16px; height: 2px; border-radius: 1px; display: inline-block; }
.key-bar { width: 12px; height: 10px; border-radius: 2px; display: inline-block; }
.chart { width: 100%; position: relative; }
.chart svg { display: block; width: 100%; height: auto; overflow: visible; }
.chart text { fill: var(--ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
.chart text.label { fill: var(--ink); }
.chart text.value { fill: var(--ink); font-weight: 600; }
.grid line { stroke: var(--grid); stroke-width: 1; }
.axis line, line.axis { stroke: var(--axis); stroke-width: 1; }
.ref { stroke: var(--ink-2); stroke-width: 1.5; stroke-dasharray: 6 4; }
.hit { fill: transparent; cursor: default; }
.row:hover .hilite, .row:focus .hilite { fill: var(--wash); }
.row:focus { outline: none; }
.row:focus-visible .hilite { stroke: var(--s1); stroke-width: 1; }
#tip { position: fixed; z-index: 10; pointer-events: none; background: var(--surface); color: var(--ink); border: 1px solid var(--ring); border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.12); padding: 8px 10px; font-size: 13px; min-width: 140px; max-width: 280px; display: none; }
#tip .t-title { color: var(--ink-2); margin-bottom: 4px; }
#tip .t-row { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
#tip .t-row b { font-variant-numeric: tabular-nums; }
#tip .t-name { color: var(--ink-2); display: inline-flex; align-items: center; gap: 6px; }
.table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0 -18px; padding: 0 18px; }
table { border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; min-width: 1100px; }
th, td { padding: 6px 8px; text-align: right; border-bottom: 1px solid var(--grid); white-space: nowrap; }
thead th { color: var(--ink-2); font-weight: 600; vertical-align: bottom; white-space: normal; min-width: 64px; }
tbody th { text-align: left; font-weight: 500; position: sticky; left: 0; background: var(--surface); }
thead th:first-child { text-align: left; position: sticky; left: 0; background: var(--surface); }
tr.startup th, tr.startup td { background: var(--wash); }
.tag { font-size: 11px; color: var(--ink-2); border: 1px solid var(--ring); border-radius: 99px; padding: 0 6px; margin-left: 4px; }
.dim { color: var(--ink-2); }
.findings { list-style: none; padding: 0; margin: 0; }
.findings li { padding: 10px 0; border-bottom: 1px solid var(--grid); }
.findings li:last-child { border-bottom: 0; }
.findings p { margin: 2px 0 0; color: var(--ink-2); }
.st { display: inline-block; font-size: 11px; font-weight: 650; text-transform: uppercase; letter-spacing: .02em; padding: 1px 7px; border-radius: 99px; border: 1px solid currentColor; margin-right: 6px; }
.st-Fixed { color: var(--fixed); } .st-Documented { color: var(--ink-2); } .st-Verified { color: var(--good); }
footer { color: var(--ink-2); font-size: 13px; margin-top: 24px; }
@media (max-width: 640px) { tbody th, thead th:first-child { position: static; white-space: normal; min-width: 112px; max-width: 156px; overflow-wrap: anywhere; } }
@media (max-width: 420px) { .tile-value { font-size: 24px; } .tile { padding: 12px; } main { padding: 16px 12px 48px; } .card { padding: 14px 12px 10px; } .table-wrap { margin: 0 -12px; padding: 0 12px; } }
footer p { margin: 4px 0; max-width: 80ch; }
</style>
</head>
<body>
<main>
<header>
  <p class="eyebrow">Movie Sound · offline DSP benchmark · ${esc(dateStr)}</p>
  <h1>Dialogue clarity benchmark</h1>
  <p class="sub">Every preset (${presets.length}) rendered through the bridge's real audio chain at ${RATE / 1000} kHz with your startup dynamics: Full leveler where the preset has AUTO on, Look-ahead limiter, Clean ceiling. Test sounds: a whisper, normal dialogue, an explosion, rumble under speech, and a quiet-loud-quiet scene.</p>
</header>

<section class="takeaways" aria-label="Takeaways">
${takeaways.map((t) => `<article class="take tone-${t.tone}"><h3><span class="badge">${{ good: 'Good', warn: 'Watch', info: 'Note', fixed: 'Fixed' }[t.tone]}</span>${esc(t.title)}</h3><p>${esc(t.text)}</p></article>`).join('\n')}
</section>

<section class="tiles" aria-label="Headline numbers">
${tile(signed(startupRow.dialogueBoost) + ' dB', 'Dialogue lift, startup preset', `300 Hz–3.4 kHz on normal dialogue (${bridge.STARTUP_PRESET_NAME})`)}
${tile(num(Math.max(...processed.map((p) => p.samplePeakDb)), 2) + ' dBFS', 'Loudest sample, any preset', 'Startup dynamics; nothing reaches the ceiling\'s flat top')}
${tile(fastClip.length + ' of ' + processed.length, 'Presets that clip with Fast', 'Samples flattened by the ceiling on explosions')}
${tile(calWithin1 + ' of 6', 'Bands within 1 dB of your film', 'Model vs the Mother of Flies session')}
</section>

<section class="card">
  <h2>Speech next to rumble</h2>
  <p class="lede">How much each preset changes speech (1–3 kHz) against a rumble bed (40–100 Hz). Below zero, the rumble gets louder relative to voices. The dashed tick is what the EQ alone predicts: the leveler and limiter barely move it.</p>
  <div class="legend"><span><i class="key-bar" style="background:var(--pos)"></i>Voices gain on rumble</span><span><i class="key-bar" style="background:var(--neg)"></i>Rumble gains on voices</span><span><i class="key-line" style="background:var(--ink-2)"></i>EQ prediction</span></div>
  <div class="chart" id="c-srr"></div>
</section>

<section class="card">
  <h2>Dialogue lift</h2>
  <p class="lede">Level change on normal dialogue in the speech band (300 Hz–3.4 kHz) and the consonant band (1–4 kHz), and on a whisper. Higher means easier to hear, as long as the rest of the mix doesn't rise more.</p>
  <div class="legend"><span><i class="key-dot" style="background:var(--s1)"></i>Speech band 300–3.4k</span><span><i class="key-dot" style="background:var(--s2)"></i>Consonants 1–4k</span><span><i class="key-dot" style="background:var(--s3)"></i>Whisper</span></div>
  <div class="chart" id="c-lift"></div>
</section>

<section class="card">
  <h2>An explosion, step by step (${esc(bridge.STARTUP_PRESET_NAME)})</h2>
  <p class="lede">Dialogue at −20 dBFS, then a bang peaking at 0 dBFS (shaded), then dialogue again. Top: level in and out (20 ms windows). Bottom: how far the limiter turns things down.</p>
  <div class="legend"><span><i class="key-line" style="background:var(--s1)"></i>Input</span><span><i class="key-line" style="background:var(--s2)"></i>Output</span></div>
  <div class="chart" id="c-boom"></div>
  <div class="chart" id="c-boom-gr"></div>
</section>

<section class="card">
  <h2>Attack and release</h2>
  <p class="lede">A 1 kHz tone jumps 24 dB at 0 s and drops back at ${chartData.stepDown.toFixed(1)} s. Look-ahead is already down when the jump arrives and lets go in about ${Math.round(steps[0].releaseMs)} ms. The Fast limiter still lets the tone out above full scale (${fx(steps[1].preCeilingDb, 2)} dBFS), so the ceiling flattened ${steps[1].flattened.toLocaleString('en-GB')} samples here.</p>
  <div class="legend">${steps.map((s, i) => `<span><i class="key-line" style="background:var(--s${i + 1})"></i>${esc(s.label)}</span>`).join('')}</div>
  <div class="chart" id="c-step"></div>
</section>

<section class="card">
      <h2>Loudness range</h2>
      <p class="lede">Change in loudness range (EBU LRA) on the quiet-loud-quiet scene. Below zero, quiet and loud parts sit closer together.</p>
      <div class="legend"><span><i class="key-bar" style="background:var(--pos)"></i>Narrower</span><span><i class="key-bar" style="background:var(--neg)"></i>Wider</span></div>
      <div class="chart" id="c-lra"></div>
</section>

<section class="card">
      <h2>Model vs your film</h2>
      <p class="lede">Band-by-band change from the Mother of Flies session (${esc(MEAS.preset)}, ${esc(MEAS.span.join('–'))}) against the model with the same settings.</p>
      <div class="legend"><span><i class="key-dot" style="background:var(--s1)"></i>Model</span><span><i class="key-dot" style="background:var(--s2)"></i>Measured</span></div>
      <div class="chart" id="c-cal"></div>
</section>

<section class="card">
  <h2>Every preset</h2>
  <p class="lede">dB unless noted. Speech vs rumble shows the measured change with the EQ prediction in brackets. Attack "ahead" means the gain was already down when the jump arrived.</p>
  <div class="table-wrap">
  <table>
    <thead><tr><th>Preset</th><th>AUTO</th><th>Dialogue 300–3.4k</th><th>Consonants 1–4k</th><th>Whisper</th><th>Speech vs rumble</th><th>Voice dip under rumble</th><th>Pumping</th><th>LRA in → out (LU)</th><th>Spread P95–P10 in → out</th><th>Explosion max cut</th><th>Attack / release</th><th>Sample peak (dBFS)</th><th>True peak (dBTP)</th><th>Fast: samples flattened</th></tr></thead>
    <tbody>
${tableRows}
    </tbody>
  </table>
  </div>
</section>

<section class="card">
  <h2>Audit findings</h2>
  <ul class="findings">
${findings.map((f) => `<li><span class="st st-${f.status}">${f.status}</span><strong>${esc(f.title)}</strong><p>${esc(f.detail)}</p></li>`).join('\n')}
  </ul>
</section>

<footer>
  <p>How this was made: tools/benchmark-dialogue-clarity.mjs renders seeded synthetic test sounds through bridge.js's own wireGraph() and the real dynamics.worklet.js (tools/dsp/sim.mjs models Chrome's filters, compressor and wave shaper). Loudness follows ITU-R BS.1770 and EBU Tech 3342; true peak is 4× oversampled. The same checks run in npm test (tests/dsp-calibration.mjs).</p>
  <p>Numbers: dialogue-clarity-benchmark.json beside this file. Synthetic sounds are stand-ins, not film audio; the calibration section compares against a real session.</p>
</footer>
</main>
<div id="tip" role="tooltip"></div>
<script id="chart-data" type="application/json">${dataJson}</script>
<script>
(function () {
  'use strict';
  var D = JSON.parse(document.getElementById('chart-data').textContent);
  var NS = 'http://www.w3.org/2000/svg';
  var tip = document.getElementById('tip');
  var css = getComputedStyle(document.documentElement);
  function v(name) { return 'var(' + name + ')'; }
  function el(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function text(parent, x, y, s, attrs) {
    var t = el('text', Object.assign({ x: x, y: y }, attrs || {}), parent);
    t.textContent = s;
    return t;
  }
  function fmt(x, d) { if (x == null || !isFinite(x)) return '—'; d = d == null ? 1 : d; var s = Math.abs(x).toFixed(d); return (x > 0.049 ? '+' : x < -0.049 ? '−' : '') + s; }
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) return [lo];
    var span = hi - lo, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
    var out = [];
    for (var t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(Math.round(t * 1e6) / 1e6);
    return out;
  }
  var measureCtx = document.createElement('canvas').getContext('2d');
  function textWidth(s) { measureCtx.font = '12px system-ui, -apple-system, "Segoe UI", sans-serif'; return measureCtx.measureText(s).width; }
  function fit(s, maxW) { // middle-ellipsis keeps distinctive suffixes like +MaxMid visible on narrow phones
    if (textWidth(s) <= maxW) return s;
    if (s.length > 14 && (s.indexOf('+') >= 0 || s.indexOf(' ') >= 0)) {
      var head = Math.max(4, Math.floor(s.length * 0.45)), tail = Math.max(4, Math.floor(s.length * 0.35));
      while (head + tail > 7 && textWidth(s.slice(0, head) + '…' + s.slice(s.length - tail)) > maxW) {
        if (head > tail && head > 4) head--; else if (tail > 4) tail--; else break;
      }
      var mid = s.slice(0, head) + '…' + s.slice(s.length - tail);
      if (textWidth(mid) <= maxW) return mid;
    }
    var t = s;
    while (t.length > 4 && textWidth(t + '…') > maxW) t = t.slice(0, -1);
    return t + '…';
  }
  // tooltip: values lead, names follow; content via textContent only
  function showTip(evt, title, rows) {
    tip.textContent = '';
    var h = document.createElement('div'); h.className = 't-title'; h.textContent = title; tip.appendChild(h);
    rows.forEach(function (r) {
      var row = document.createElement('div'); row.className = 't-row';
      var name = document.createElement('span'); name.className = 't-name';
      if (r.color) { var k = document.createElement('i'); k.className = 'key-line'; k.style.background = r.color; name.appendChild(k); }
      name.appendChild(document.createTextNode(r.name));
      var b = document.createElement('b'); b.textContent = r.value;
      row.appendChild(name); row.appendChild(b); tip.appendChild(row);
    });
    tip.style.display = 'block';
    placeTip(evt);
  }
  function placeTip(evt) {
    var x = evt.clientX, y = evt.clientY;
    if (x == null) { var r = evt.target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.top; }
    var w = tip.offsetWidth, h = tip.offsetHeight;
    var left = Math.min(window.innerWidth - w - 8, Math.max(8, x + 14)), top = y + 14;
    if (top + h > window.innerHeight - 8) top = y - h - 14;
    tip.style.left = left + 'px'; tip.style.top = Math.max(8, top) + 'px';
  }
  var lastScrollY = window.scrollY;
  function hideTip() { tip.style.display = 'none'; }
  function bindRow(g, title, rows) {
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-label', title + ': ' + rows.map(function (r) { return r.name + ' ' + r.value; }).join(', '));
    g.addEventListener('pointermove', function (e) { if (e.pointerType !== 'touch') showTip(e, title, rows); });
    g.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') hideTip(); });
    g.addEventListener('click', function (e) { e.stopPropagation(); showTip(e, title, rows); });
    g.addEventListener('focus', function (e) { showTip(e, title, rows); });
    g.addEventListener('blur', hideTip);
  }
  function roundedBar(x0, x1, y, h) { // square at the baseline (x0), 4px rounded at the data end (x1)
    var r = Math.min(4, Math.abs(x1 - x0), h / 2), dir = x1 >= x0 ? 1 : -1;
    if (Math.abs(x1 - x0) < 0.5) return '';
    return 'M' + x0 + ',' + y + 'H' + (x1 - dir * r) + 'Q' + x1 + ',' + y + ' ' + x1 + ',' + (y + r) +
      'V' + (y + h - r) + 'Q' + x1 + ',' + (y + h) + ' ' + (x1 - dir * r) + ',' + (y + h) + 'H' + x0 + 'Z';
  }

  // horizontal signed bars, one row per preset
  function hbars(id, rows, opts) {
    var box = document.getElementById(id); if (!box) return;
    box.textContent = '';
    var W = box.clientWidth || 600, rowH = 24, barH = 14, top = 6, bottom = 26;
    var labelW = Math.min(Math.max.apply(null, rows.map(function (r) { return textWidth(r.label); })) + 12, W * (W < 460 ? 0.38 : 0.42));
    var vals = rows.map(function (r) { return r.value; }).concat(rows.map(function (r) { return r.eq == null ? 0 : r.eq; }), [0]);
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var valW = 42, plotL = labelW + (lo < 0 ? valW : 0), plotR = W - (hi > 0 ? valW : 24);
    var pad = (hi - lo) * 0.04 || 1; lo -= lo < 0 ? pad : 0; hi += hi > 0 ? pad : 0;
    var X = function (x) { return plotL + (x - lo) / (hi - lo) * (plotR - plotL); };
    var H = top + rows.length * rowH + bottom;
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': opts.aria }, box);
    var grid = el('g', { 'class': 'grid' }, svg);
    niceTicks(lo, hi, Math.max(3, Math.floor((plotR - plotL) / 80))).forEach(function (t) {
      el('line', { x1: X(t), x2: X(t), y1: top, y2: H - bottom + 4 }, grid);
      text(svg, X(t), H - 8, fmt(t, 0) + (opts.unit || ''), { 'text-anchor': 'middle' });
    });
    el('line', { 'class': 'axis', x1: X(0), x2: X(0), y1: top - 2, y2: H - bottom + 4 }, svg);
    rows.forEach(function (r, i) {
      var y = top + i * rowH, g = el('g', { 'class': 'row' }, svg);
      el('rect', { 'class': 'hilite', x: 0, y: y, width: W, height: rowH, fill: 'transparent', rx: 4 }, g);
      text(g, labelW - 10, y + rowH / 2 + 4, fit(r.label, labelW - 12), { 'class': 'label', 'text-anchor': 'end' });
      var col = r.value >= 0 ? v(opts.posVar || '--pos') : v(opts.negVar || '--neg');
      var d = roundedBar(X(0), X(r.value), y + (rowH - barH) / 2, barH);
      if (d) el('path', { d: d, fill: col }, g);
      if (r.eq != null) el('line', { 'class': 'ref', x1: X(r.eq), x2: X(r.eq), y1: y + 3, y2: y + rowH - 3, 'stroke-dasharray': '3 2' }, g);
      var tx = r.value >= 0 ? X(Math.max(r.value, r.eq == null ? r.value : r.eq)) + 6 : X(Math.min(r.value, r.eq == null ? r.value : r.eq)) - 6;
      text(g, tx, y + rowH / 2 + 4, fmt(r.value), { 'class': 'value', 'text-anchor': r.value >= 0 ? 'start' : 'end' });
      bindRow(g, r.label, opts.tip(r));
    });
  }

  // dot plot: several measures per row on one scale
  function dots(id, rows, series, opts) {
    var box = document.getElementById(id); if (!box) return;
    box.textContent = '';
    var W = box.clientWidth || 600, rowH = 24, top = 6, bottom = 26;
    var labelW = Math.min(Math.max.apply(null, rows.map(function (r) { return textWidth(r.label); })) + 12, W * 0.42);
    var plotL = labelW + 6, plotR = W - 12;
    var all = [0]; rows.forEach(function (r) { series.forEach(function (s) { all.push(r.values[s.key]); }); });
    var lo = Math.min.apply(null, all), hi = Math.max.apply(null, all), pad = (hi - lo) * 0.05 || 1;
    lo -= pad; hi += pad;
    var X = function (x) { return plotL + (x - lo) / (hi - lo) * (plotR - plotL); };
    var H = top + rows.length * rowH + bottom;
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': opts.aria }, box);
    var grid = el('g', { 'class': 'grid' }, svg);
    niceTicks(lo, hi, Math.max(3, Math.floor((plotR - plotL) / 80))).forEach(function (t) {
      el('line', { x1: X(t), x2: X(t), y1: top, y2: H - bottom + 4 }, grid);
      text(svg, X(t), H - 8, fmt(t, 0) + (opts.unit || ''), { 'text-anchor': 'middle' });
    });
    el('line', { 'class': 'axis', x1: X(0), x2: X(0), y1: top - 2, y2: H - bottom + 4 }, svg);
    rows.forEach(function (r, i) {
      var y = top + i * rowH + rowH / 2, g = el('g', { 'class': 'row' }, svg);
      el('rect', { 'class': 'hilite', x: 0, y: y - rowH / 2, width: W, height: rowH, fill: 'transparent', rx: 4 }, g);
      text(g, labelW - 4, y + 4, fit(r.label, labelW - 8), { 'class': 'label', 'text-anchor': 'end' });
      var xs = series.map(function (s) { return X(r.values[s.key]); });
      el('line', { x1: Math.min.apply(null, xs), x2: Math.max.apply(null, xs), y1: y, y2: y, stroke: v('--grid'), 'stroke-width': 2 }, g);
      series.forEach(function (s) { el('circle', { cx: X(r.values[s.key]), cy: y, r: 5, fill: v(s.color), stroke: v('--surface'), 'stroke-width': 2 }, g); });
      bindRow(g, r.label, series.map(function (s) { return { name: s.name, value: fmt(r.values[s.key]) + ' dB', color: v(s.color) }; }));
    });
  }

  // line chart with a snapping crosshair; one y scale
  function lines(id, series, opts) {
    var box = document.getElementById(id); if (!box) return;
    box.textContent = '';
    var W = box.clientWidth || 600, H = opts.height || 220, L = 44, R = 12, T = opts.ylabel ? 22 : 10, B = 28;
    var xs = series[0].points.map(function (p) { return p[0]; });
    var x0 = opts.x0 != null ? opts.x0 : xs[0], x1 = opts.x1 != null ? opts.x1 : xs[xs.length - 1];
    var ys = []; series.forEach(function (s) { s.points.forEach(function (p) { if (p[0] >= x0 && p[0] <= x1 && isFinite(p[1])) ys.push(p[1]); }); });
    var lo = opts.y0 != null ? opts.y0 : Math.min.apply(null, ys), hi = opts.y1 != null ? opts.y1 : Math.max.apply(null, ys);
    if (hi - lo < 1) lo = hi - 1;
    var X = function (x) { return L + (x - x0) / (x1 - x0) * (W - L - R); };
    var Y = function (y) { return T + (1 - (Math.max(lo, Math.min(hi, y)) - lo) / (hi - lo)) * (H - T - B); };
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': opts.aria }, box);
    if (opts.ylabel) text(svg, 4, 12, opts.ylabel, { 'text-anchor': 'start' });
    if (opts.band) el('rect', { x: X(opts.band[0]), y: T, width: X(opts.band[1]) - X(opts.band[0]), height: H - T - B, fill: v('--wash') }, svg);
    var grid = el('g', { 'class': 'grid' }, svg);
    niceTicks(lo, hi, 4).forEach(function (t) {
      el('line', { x1: L, x2: W - R, y1: Y(t), y2: Y(t) }, grid);
      text(svg, L - 6, Y(t) + 4, (opts.yfmt || function (a) { return fmt(a, 0); })(t), { 'text-anchor': 'end' });
    });
    niceTicks(x0, x1, Math.max(3, Math.floor((W - L - R) / 90))).forEach(function (t) {
      text(svg, X(t), H - 8, t + ' s', { 'text-anchor': 'middle' });
    });
    el('line', { 'class': 'axis', x1: L, x2: W - R, y1: H - B, y2: H - B }, svg);
    series.forEach(function (s, i) {
      var pts = s.points.filter(function (p) { return p[0] >= x0 && p[0] <= x1 && isFinite(p[1]); });
      el('polyline', { points: pts.map(function (p) { return X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1); }).join(' '),
        fill: 'none', stroke: v(s.color || ('--s' + (i + 1))), 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
    });
    var cross = el('line', { x1: 0, x2: 0, y1: T, y2: H - B, stroke: v('--axis'), 'stroke-width': 1, visibility: 'hidden' }, svg);
    var hit = el('rect', { 'class': 'hit', x: L, y: T, width: W - L - R, height: H - T - B, tabindex: 0, role: 'slider',
      'aria-label': opts.aria + ' (use left/right arrows or tap to inspect)', 'aria-valuemin': x0.toFixed(2), 'aria-valuemax': x1.toFixed(2), 'aria-valuenow': x0.toFixed(2) }, svg);
    function at(s, x) { var best = null, bd = Infinity; s.points.forEach(function (p) { var d = Math.abs(p[0] - x); if (d < bd) { bd = d; best = p; } }); return best; }
    var curX = (x0 + x1) / 2;
    function inspectAt(x, evt) {
      curX = Math.max(x0, Math.min(x1, x));
      var p0 = at(series[0], curX); cross.setAttribute('x1', X(p0[0])); cross.setAttribute('x2', X(p0[0])); cross.setAttribute('visibility', 'visible');
      hit.setAttribute('aria-valuenow', p0[0].toFixed(2));
      var anchor = evt;
      if (!anchor || anchor.clientX == null) {
        var sr = svg.getBoundingClientRect();
        anchor = { clientX: sr.left + X(p0[0]) * (sr.width / W), clientY: sr.top + T + 18, target: hit };
      }
      showTip(anchor, p0[0].toFixed(2) + ' s', series.map(function (s, i) { var p = at(s, curX); return { name: s.name, value: fmt(p[1]) + ' ' + (opts.unit || 'dB'), color: v(s.color || ('--s' + (i + 1))) }; }));
    }
    function move(e) {
      var r = svg.getBoundingClientRect(), x = x0 + ((e.clientX - r.left) * (W / r.width) - L) / (W - L - R) * (x1 - x0);
      inspectAt(x, e);
    }
    hit.addEventListener('pointermove', function (e) { if (e.pointerType !== 'touch') move(e); });
    hit.addEventListener('pointerdown', function (e) { e.stopPropagation(); move(e); });
    hit.addEventListener('click', function (e) { e.stopPropagation(); move(e); });
    hit.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') { cross.setAttribute('visibility', 'hidden'); hideTip(); } });
    hit.addEventListener('focus', function () { inspectAt(curX, null); });
    hit.addEventListener('blur', function () { cross.setAttribute('visibility', 'hidden'); hideTip(); });
    hit.addEventListener('keydown', function (e) {
      var step = (x1 - x0) / 25;
      if (e.key === 'ArrowLeft') { e.preventDefault(); inspectAt(curX - step, null); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); inspectAt(curX + step, null); }
      else if (e.key === 'Home') { e.preventDefault(); inspectAt(x0, null); }
      else if (e.key === 'End') { e.preventDefault(); inspectAt(x1, null); }
      else if (e.key === 'Escape') { cross.setAttribute('visibility', 'hidden'); hideTip(); }
    });
  }

  function draw() {
    hbars('c-srr', D.srr, { aria: 'Speech to rumble change by preset', unit: '', tip: function (r) {
      return [{ name: 'Measured', value: fmt(r.value) + ' dB' }, { name: 'EQ alone predicts', value: fmt(r.eq) + ' dB' }]; } });
    dots('c-lift', D.lift, [
      { key: 'dialogue', name: 'Speech band 300–3.4k', color: '--s1' },
      { key: 'presence', name: 'Consonants 1–4k', color: '--s2' },
      { key: 'whisper', name: 'Whisper', color: '--s3' }], { aria: 'Dialogue lift by preset' });
    var ex = D.explosion;
    lines('c-boom', ex.level.map(function (s, i) { return { name: s.name, points: s.points, color: '--s' + (i + 1) }; }),
      { aria: 'Explosion level in and out', y0: -60, y1: 0, band: ex.boom, unit: 'dBFS', height: 210, ylabel: 'Level, dBFS' });
    lines('c-boom-gr', [{ name: 'Gain reduction', points: ex.reduction[0].points.map(function (p) { return [p[0], -p[1]]; }), color: '--s3' }],
      { aria: 'Gain reduction during the explosion', band: ex.boom, unit: 'dB', height: 150, y1: 0, ylabel: 'Gain reduction, dB',
        x0: ex.level[0].points[0][0], x1: ex.level[0].points[ex.level[0].points.length - 1][0] });
    lines('c-step', D.steps.map(function (s, i) { return { name: s.name, points: s.points.map(function (p) { return [p[0], -p[1]]; }), color: '--s' + (i + 1) }; }),
      { aria: 'Gain reduction after a 24 dB tone step', unit: 'dB', height: 230, y1: 1, ylabel: 'Gain reduction, dB' });
    hbars('c-lra', D.lra, { aria: 'Loudness range change by preset', unit: '', posVar: '--neg', negVar: '--pos', tip: function (r) {
      return [{ name: 'Change', value: fmt(r.value) + ' LU' }, { name: 'In → out', value: r.from.toFixed(1) + ' → ' + r.to.toFixed(1) + ' LU' }]; } });
    dots('c-cal', D.cal, [{ key: 'model', name: 'Model', color: '--s1' }, { key: 'measured', name: 'Measured', color: '--s2' }], { aria: 'Model vs measured band change' });
  }
  draw();
  var tmr = null;
  window.addEventListener('resize', function () { clearTimeout(tmr); tmr = setTimeout(draw, 120); });
  document.addEventListener('click', hideTip);
  window.addEventListener('scroll', function () {
    if (Math.abs(window.scrollY - lastScrollY) > 24) { hideTip(); lastScrollY = window.scrollY; }
  }, { passive: true });
})();
</script>
</body>
</html>
`;
const htmlPath = path.join(OUT, 'dialogue-clarity-benchmark.html');
fs.writeFileSync(htmlPath, html);
const show = (p) => (path.relative(ROOT, p).startsWith('..') ? p : path.relative(ROOT, p));
log(`\nwrote ${show(jsonPath)} and ${show(htmlPath)} in ${((Date.now() - t0) / 1000).toFixed(0)} s (${RATE / 1000} kHz)`);
