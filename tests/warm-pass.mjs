#!/usr/bin/env node
// Focused Warm Pass regression suite:
//   - worklet byte parity & no static imports in bridge/bridge.js
//   - truePeak, bassShape, hpfSlope, BassGuard, 16384 FFT at 96 kHz, sim.mjs disconnect/params
//   - B1 parking (warmShaper lazy connect/disconnect, scheduleWorkletActive 250 ms park tail,
//     3 ms BassGuard / 6 ms Lookahead / 15 ms Warm pre-primes, inactive meter zeroing, LoudnessMatch unparked)
//   - phantom meters.trim zeroing, URL.revokeObjectURL, devicechange try/catch & race guard
//   - idle rAF stop, visibility pause/resume, typed-array reuse, audioJobs bounding, index.html a11y
// Node/VM offline mocks only: no browser, no audio device, writes nothing.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { loadBridge, loadWorklets, renderChain } from '../tools/dsp/sim.mjs';
import { eqResponse, eqBandGain } from '../tools/dsp/measure.mjs';
import * as S from '../tools/dsp/signals.mjs';
import * as M from '../tools/dsp/metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_DIR = path.join(ROOT, 'bridge');
const SRC = fs.readFileSync(path.join(BRIDGE_DIR, 'bridge.js'), 'utf8');
const VM_SRC = SRC.replace(/^export /gm, '');
const TIDAL = process.env.TIDAL_EXTENSION_DIR || path.join(os.homedir(), 'Documents/ChatGPT/tidal-miniplayer-extension');
const ORIGIN = 'http://127.0.0.1:8791';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cases = [];
const test = (name, fn) => cases.push([name, fn]);

function makeRecordingHarness({
  devices = [
    { kind: 'audioinput', deviceId: 'bh2', label: 'BlackHole 2ch' },
    { kind: 'audiooutput', deviceId: 'ifi-1', label: 'iFi Pro iDSD' }
  ],
  follow = true,
  sampleRate = 96000,
  enumerateImpl = null,
  getUserMediaImpl = null
} = {}) {
  let seq = 1;
  const timers = [];
  const timerApi = {
    setTimeout(fn, ms = 0) { const id = seq++; timers.push({ id, fn, ms }); return id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    list: () => timers.slice(),
    fire(predicate = () => true) {
      const due = timers.filter(predicate);
      for (const t of due) {
        const i = timers.findIndex((x) => x.id === t.id);
        if (i >= 0) timers.splice(i, 1);
        t.fn();
      }
    }
  };

  let rafSeq = 1;
  const rafQueue = new Map();
  let rafCalls = 0;
  let cancelRafCalls = 0;
  const requestAnimationFrame = (fn) => {
    rafCalls += 1;
    const id = rafSeq++;
    rafQueue.set(id, fn);
    return id;
  };
  const cancelAnimationFrame = (id) => {
    cancelRafCalls += 1;
    rafQueue.delete(id);
  };
  const stepRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of entries) fn();
    return entries.length;
  };

  const elements = new Map();
  const bodyChildren = [];
  const element = (id) => {
    if (!elements.has(id)) {
      const el = {
        id, value: '', checked: false, disabled: false, textContent: '', dataset: {},
        children: [], listeners: {}, width: 840, height: 160,
        appendChild(child) {
          this.children.push(child);
          if (['input-device', 'output-device'].includes(id) && (this.children.length === 1 || child.selected)) this.value = child.value;
        },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        getContext() {
          return {
            clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}
          };
        }
      };
      elements.set(id, el);
    }
    return elements.get(id);
  };
  for (const id of ['input-device', 'output-device']) {
    const sel = element(id);
    Object.defineProperty(sel, 'textContent', {
      get: () => '',
      set() { sel.children = []; sel.value = ''; }
    });
  }
  element('input-device').value = 'bh2';
  element('output-device').value = 'ifi-1';
  element('movie-mode').checked = true;
  element('follow-chrome').checked = follow;
  element('follow-status');
  element('spectrum');
  element('meter-leveler');
  element('meter-match');
  element('meter-limiter');
  element('meter-ceiling');

  const docListeners = {};
  const createdAnchors = [];
  const doc = {
    title: '',
    visibilityState: 'visible',
    body: { appendChild(c) { bodyChildren.push(c); } },
    getElementById: element,
    createElement(tag) {
      const node = {
        tagName: String(tag || '').toUpperCase(),
        value: '', textContent: '', label: '', selected: false, href: '', download: '',
        children: [], clicked: false, removed: false,
        appendChild(c) { this.children.push(c); },
        click() { this.clicked = true; },
        remove() { this.removed = true; }
      };
      if (String(tag).toLowerCase() === 'a') createdAnchors.push(node);
      return node;
    },
    addEventListener(type, fn) { docListeners[type] = fn; }
  };

  class RecordingParam {
    constructor(v = 0) { this.value = v; this.events = []; }
    cancelScheduledValues(t) { this.events.push({ op: 'cancel', t }); }
    setValueAtTime(v, t) { this.value = v; this.events.push({ op: 'set', v, t }); }
    setTargetAtTime(v, t, tau) { this.value = v; this.events.push({ op: 'target', v, t, tau }); }
    clearEvents() { this.events.length = 0; }
  }
  const freqBufsSeen = [];
  const byteBufsSeen = [];
  const timeBufsSeen = [];
  class MockNode {
    constructor(kind, name = null, options = null) {
      this.kind = kind;
      this.name = name;
      this.options = options;
      this.gain = new RecordingParam(1);
      this.frequency = new RecordingParam(0);
      this.Q = new RecordingParam(0);
      this.threshold = { value: 0 };
      this.knee = { value: 0 };
      this.ratio = { value: 0 };
      this.attack = { value: 0 };
      this.release = { value: 0 };
      this.reduction = 0;
      this.fftSize = 2048;
      this.smoothingTimeConstant = 0.8;
      this.connections = [];
      this.port = { onmessage: null, postMessage() {} };
      const pmap = new Map();
      if (name === 'pitch-shifter') pmap.set('semitones', new RecordingParam(0));
      if (['band-leveler', 'lookahead-limiter'].includes(name)) pmap.set('active', new RecordingParam(1));
      if (['voice-leveler', 'bass-guard'].includes(name)) pmap.set('active', new RecordingParam(0));
      this.parameters = {
        get: (k) => pmap.get(k),
        has: (k) => pmap.has(k)
      };
    }
    get frequencyBinCount() { return this.fftSize / 2; }
    connect(dest) { this.connections.push({ op: 'connect', dest }); return dest; }
    disconnect(dest) { this.connections.push({ op: 'disconnect', dest }); }
    getByteFrequencyData(arr) { byteBufsSeen.push(arr); arr.fill(64); }
    getFloatFrequencyData(arr) { freqBufsSeen.push(arr); arr.fill(-40); }
    getFloatTimeDomainData(arr) { timeBufsSeen.push(arr); arr.fill(0.1); }
  }

  const contexts = [];
  class FakeContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = sampleRate;
      this.currentTime = 10;
      this.baseLatency = 0.01;
      this.outputLatency = 0.02;
      this.destination = new MockNode('destination');
      this.audioWorklet = { async addModule() {} };
      this.closed = false;
      contexts.push(this);
    }
    async setSinkId(id) { this.sinkId = id; }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; this.closed = true; }
    createMediaStreamSource() { return new MockNode('source'); }
    createGain() { return new MockNode('gain'); }
    createBiquadFilter() { return new MockNode('biquad'); }
    createDynamicsCompressor() { return new MockNode('compressor'); }
    createWaveShaper() { return new MockNode('shaper'); }
    createAnalyser() { return new MockNode('analyser'); }
  }

  let currentDevices = devices;
  const deviceListeners = {};
  const createdUrls = [];
  const revokedUrls = [];
  const FakeURL = {
    createObjectURL() {
      const u = 'blob:http://127.0.0.1:8791/' + (createdUrls.length + 1);
      createdUrls.push(u);
      return u;
    },
    revokeObjectURL(u) { revokedUrls.push(u); }
  };
  const winListeners = {};
  const win = {
    location: { origin: ORIGIN, search: '' },
    addEventListener(type, fn) { winListeners[type] = fn; },
    postMessage() {}
  };
  const streams = [];
  const sandbox = {
    console, Math, JSON, Object, Number, Array, String, Boolean, Promise, Map, Set,
    Float32Array, Float64Array, Uint8Array, Blob,
    URL: FakeURL,
    setTimeout: timerApi.setTimeout,
    clearTimeout: timerApi.clearTimeout,
    requestAnimationFrame,
    cancelAnimationFrame,
    AudioContext: FakeContext,
    AudioWorkletNode: class {
      constructor(ctx, name, options) { return new MockNode('worklet', name, options); }
    },
    window: win,
    document: doc,
    navigator: {
      mediaDevices: {
        async enumerateDevices() {
          return enumerateImpl ? enumerateImpl() : currentDevices;
        },
        async getUserMedia(constraints) {
          if (getUserMediaImpl) return getUserMediaImpl(constraints);
          const track = { stopped: false, stop() { this.stopped = true; } };
          const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
          streams.push(track);
          return stream;
        },
        addEventListener(type, fn) { deviceListeners[type] = fn; }
      }
    }
  };
  vm.createContext(sandbox);
  const lastBrace = VM_SRC.lastIndexOf('}');
  vm.runInContext(
    VM_SRC.slice(0, lastBrace)
      + '\nglobalThis.audit = { state, start, stop, audioJobs, levelSnapshot, appliedReductions, appliedTrim };\n'
      + VM_SRC.slice(lastBrace),
    sandbox
  );

  return {
    audit: sandbox.audit,
    element,
    doc,
    timerApi,
    contexts,
    streams,
    createdUrls,
    revokedUrls,
    createdAnchors,
    byteBufsSeen,
    freqBufsSeen,
    timeBufsSeen,
    rafStats: () => ({ rafCalls, cancelRafCalls, pending: rafQueue.size }),
    stepRaf,
    setDevices(next) { currentDevices = next; },
    setVisibility(vis) {
      doc.visibilityState = vis;
      docListeners.visibilitychange?.();
    },
    deviceChange() { return deviceListeners.devicechange(); },
    deliver(data) {
      winListeners.message?.({ source: win, origin: ORIGIN, data: JSON.parse(JSON.stringify(data)) });
    },
    async start() {
      await sandbox.audit.start();
    }
  };
}

// ------------------------------------------------------------------ 1. Worklet byte parity & static invariants

test('worklets are byte copies of Tidal 1.5.16, register all 5 processors, and bridge.js has no static imports', () => {
  assert.equal(/^\s*import\s+/m.test(SRC), false, 'bridge/bridge.js must not contain static imports (breaks vm loader)');
  const reg = loadWorklets(96000);
  for (const name of ['band-leveler', 'loudness-match', 'lookahead-limiter', 'voice-leveler', 'bass-guard']) {
    assert.equal(typeof reg[name], 'function', `processor ${name} registered`);
  }
  assert.equal(reg['loudness-match'].parameterDescriptors, undefined, 'LoudnessMatch must never expose an active park param');
  if (fs.existsSync(TIDAL)) {
    for (const file of ['dynamics.worklet.js', 'pitch-shifter.worklet.js']) {
      assert.equal(sha256(path.join(BRIDGE_DIR, file)), sha256(path.join(TIDAL, file)), `${file} byte parity`);
    }
  }
});

// ------------------------------------------------------------------ 2. DSP parity: truePeak, bassShape, hpfSlope, BassGuard, 16384 FFT

test('truePeak: Look-ahead limiter in bridge wireGraph keeps a +2.1 dBTP quarter-rate sine <= -0.3 dBTP', () => {
  const bridge = loadBridge();
  for (const fsRate of [48000, 96000]) {
    const n = fsRate;
    const q = [0.9, 0.9, -0.9, -0.9];
    const L = Float32Array.from({ length: n }, (_, i) => q[i % 4]);
    const R = Float32Array.from({ length: n }, (_, i) => q[(i + 1) % 4]);
    const params = { bass: 0, hpf: 20, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: false, bypass: false };
    const dyn = { leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'clean' };
    const res = renderChain(bridge, params, dyn, L, R, { sampleRate: fsRate });
    assert.equal(res.graph.lookaheadNode.processor.truePeak, true, `${fsRate}: truePeak processorOption wired`);
    assert.equal(res.graph.inputAnalyser.fftSize, fsRate > 48000 ? 16384 : 8192, `${fsRate}: input analyser fftSize`);
    assert.equal(res.graph.outputAnalyser.fftSize, fsRate > 48000 ? 16384 : 8192, `${fsRate}: output analyser fftSize`);
    const steadyL = res.L.subarray(fsRate / 2, fsRate / 2 + 4096);
    const steadyR = res.R.subarray(fsRate / 2, fsRate / 2 + 4096);
    const tpDb = M.dbv(M.truePeak(steadyL, steadyR));
    assert.ok(tpDb <= -0.3, `${fsRate}: true peak ${tpDb.toFixed(2)} dBTP should be <= -0.3 dBTP`);
  }
});

test('bassShape (tight/deep) and hpfSlope (24 dB/oct) shape the real bridge graph and validate cleanly', () => {
  const bridge = loadBridge();
  const fsRate = 48000;
  const n = fsRate;
  const tone = (hz, amp = 0.05) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / fsRate));
  const rmsDb = (x) => {
    let s = 0;
    const from = n / 2;
    for (let i = from; i < n; i++) s += x[i] * x[i];
    return 10 * Math.log10(s / (n - from) + 1e-20);
  };
  const dyn = { leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'clean' };

  // 24 dB/oct HPF attenuates 40 Hz far more than 12 dB/oct at 80 Hz cutoff.
  const sub = tone(40);
  const p12 = { bass: 0, hpf: 80, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: false, bypass: false };
  const p24 = { ...p12, hpfSlope: 24 };
  const r12 = renderChain(bridge, p12, dyn, sub, sub, { sampleRate: fsRate });
  const r24 = renderChain(bridge, p24, dyn, sub, sub, { sampleRate: fsRate });
  assert.ok(rmsDb(r24.L) < rmsDb(r12.L) - 8, `24 dB/oct HPF (${rmsDb(r24.L).toFixed(1)} dB) must cut 40 Hz > 8 dB deeper than 12 dB/oct (${rmsDb(r12.L).toFixed(1)} dB)`);

  // Tight bass splits gain across two 100 Hz shelves; Deep moves shelf to 80 Hz; Classic stays at 120 Hz.
  const pTight = { bass: 10, hpf: 20, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: false, bypass: false, bassShape: 'tight' };
  const pDeep = { ...pTight, bassShape: 'deep' };
  const rTight = renderChain(bridge, pTight, dyn, sub, sub, { sampleRate: fsRate });
  const rDeep = renderChain(bridge, pDeep, dyn, sub, sub, { sampleRate: fsRate });
  assert.equal(rTight.graph.bassNode.frequency.value, 100);
  assert.equal(rTight.graph.bassNode.gain.value, 5);
  assert.equal(rTight.graph.filters.second.gain.value, 5);
  assert.equal(rDeep.graph.bassNode.frequency.value, 80);
  assert.equal(rDeep.graph.bassNode.gain.value, 10);
  assert.equal(rDeep.graph.filters.second.gain.value, 0);

  // Validation & chromeEffectiveParams parity.
  const base = { bass: 6, hpf: 45, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true };
  assert.equal(bridge.validChromeParams({ ...base, bassShape: 'tight', hpfSlope: 24 }), true);
  assert.equal(bridge.validChromeParams({ ...base, bassShape: 'deep', hpfSlope: 12 }), true);
  assert.equal(bridge.validChromeParams({ ...base, bassShape: 'mega' }), false);
  assert.equal(bridge.validChromeParams({ ...base, hpfSlope: 18 }), false);
  assert.equal(bridge.validChromeDynamics({ leveler: 'full', bassGuard: true }), true);
  assert.equal(bridge.validChromeDynamics({ leveler: 'full', bassGuard: 'yes' }), false);
  assert.deepEqual({ ...bridge.chromeEffectiveParams({ ...base, bassShape: 'tight', hpfSlope: 24 }) }, {
    bass: 6, hpf: 45, mid: 1, high: 0, gain: 1, semitones: 0, autoBalance: true, bypass: false, hpfSlope: 24, bassShape: 'tight'
  });
  // Stage bypass strips the corresponding mode cleanly.
  const bypassed = bridge.chromeEffectiveParams({ ...base, bassShape: 'tight', hpfSlope: 24, stageBypass: { hpf: true, bass: true } });
  assert.equal('hpfSlope' in bypassed, false);
  assert.equal('bassShape' in bypassed, false);
  // Clap target (graph.hpf) sits ahead of the 12/24 dB/oct HPF split so lip-sync clap stays audible in steep mode.
  assert.notEqual(r24.graph.hpf, r24.graph.hpfNode);
  assert.equal(r24.graph.filters.steep.gain.value, 1);
  assert.equal(r24.graph.filters.normal.gain.value, 0);
});

test('BassGuard simulates cleanly in sim.mjs, controls opposite-polarity bass, and reports meters.guard', () => {
  const bridge = loadBridge();
  for (const fsRate of [48000, 96000]) {
    const n = Math.round(0.4 * fsRate);
    const L = Float32Array.from({ length: n }, (_, i) => -0.8 * Math.sin(2 * Math.PI * 55 * i / fsRate) + 0.15 * Math.sin(2 * Math.PI * 1000 * i / fsRate));
    const R = Float32Array.from({ length: n }, (_, i) => 1.6 * Math.sin(2 * Math.PI * 55 * i / fsRate) + 0.15 * Math.sin(2 * Math.PI * 1000 * i / fsRate));
    const params = { bass: 6, hpf: 20, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: true, bypass: false };
    const dyn = { bassGuard: true, leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'clean' };
    const res = renderChain(bridge, params, dyn, L, R, { sampleRate: fsRate });
    assert.equal(res.graph.guard.ready, true);
    assert.equal(res.graph.guard.voice.parameters.get('active').value, 1);
    assert.equal(res.graph.guard.bass.parameters.get('active').value, 1);
    assert.equal(res.graph.guard.wet.gain.value, 1);
    assert.equal(res.graph.guard.dry.gain.value, 0);
    assert.equal(res.graph.autoBalanceWetGain.gain.value, 0);
    assert.ok(res.L.every(Number.isFinite) && res.R.every(Number.isFinite), `${fsRate}: finite output`);
    assert.ok(Math.max(...res.trace.map((t) => t.guard)) > 3, `${fsRate}: BassGuard reduction metered`);
    assert.equal(bridge.appliedReductions(res.graph, params, dyn, { guard: 7.2, band: 3, lookahead: 1.5 }).leveler, 7.2);
    // Clean disconnect() in sim.mjs does not throw.
    assert.doesNotThrow(() => res.graph.warmPreGain.disconnect(res.graph.warmShaper));
  }

  // Live un-bypass / cold BassGuard wake in sim.mjs exercises scheduled active + 3 ms pre-prime cleanly.
  const fsRate = 48000;
  const n = Math.round(0.2 * fsRate);
  const L = Float32Array.from({ length: n }, (_, i) => 1.2 * Math.sin(2 * Math.PI * 55 * i / fsRate) + 0.2 * Math.sin(2 * Math.PI * 1000 * i / fsRate));
  const R = Float32Array.from({ length: n }, (_, i) => 1.2 * Math.sin(2 * Math.PI * 55 * i / fsRate) + 0.2 * Math.cos(2 * Math.PI * 1000 * i / fsRate));
  const baseP = { bass: 0, hpf: 20, mid: 0, high: 0, gain: 1, semitones: 0, autoBalance: true, bypass: false };
  const liveRes = renderChain(bridge, baseP, { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' }, L, R, {
    sampleRate: fsRate,
    onBlock: (b, g) => {
      if (b === 5) {
        g.live = true;
        bridge.applyDynamicsToGraph(g, { bassGuard: true, leveler: 'full', match: false, limiter: 'lookahead', ceiling: 'warm' }, baseP);
      }
    }
  });
  assert.equal(liveRes.graph.guardActive, true);
  assert.equal(liveRes.graph.lookaheadActive, true);
  assert.equal(liveRes.graph.warmConnected, true);
  assert.ok(liveRes.L.every(Number.isFinite) && liveRes.R.every(Number.isFinite));
  assert.ok(M.samplePeak(liveRes.L.subarray(n / 2), liveRes.R.subarray(n / 2)) > 0.1, 'audio stays live after cold wake');
});

// ------------------------------------------------------------------ 3. B1 parking & pre-primes

test('B1 parking: warmShaper lazy connect/disconnect, 250 ms k-rate park tail, 3/6/15 ms pre-primes, zeroed meters, LoudnessMatch unparked', async () => {
  const h = makeRecordingHarness();
  const baseParams = { bass: 5, hpf: 30, mid: 1, high: 1, gain: 1, semitones: 0, autoBalance: true, bypass: false };
  h.deliver({
    source: 'tidal-eq-link', version: 1, type: 'chrome-eq-settings',
    presets: { test: baseParams }, currentPreset: 'test', currentParams: baseParams,
    dynamics: { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' }
  });
  await h.start();
  const g = h.audit.state.graph;

  // Cold clean/fast startup: warmShaper NOT connected, idle worklets parked, LoudnessMatch never parked.
  assert.equal(g.warmConnected, false, 'warmShaper stays disconnected in Clean ceiling');
  assert.equal(g.warmPreGain.connections.some((c) => c.op === 'connect' && c.dest === g.warmShaper), false);
  assert.equal(g.bandLevelerNode.parameters.get('active').value, 0, 'band-leveler parked when idle');
  assert.equal(g.lookaheadNode.parameters.get('active').value, 0, 'lookahead-limiter parked when Fast active');
  assert.equal(g.guard.voice.parameters.get('active').value, 0, 'voice-leveler parked when idle');
  assert.equal(g.guard.bass.parameters.get('active').value, 0, 'bass-guard parked when idle');
  assert.equal(g.matchNode.parameters.has('active'), false, 'LoudnessMatch has no active park param');

  // Switch live to BassGuard + Lookahead + Warm + Match at t = 15.0: wake immediately & pre-prime 3/6/15 ms.
  g.ctx.currentTime = 15.0;
  for (const p of [
    g.guard.voice.parameters.get('active'), g.guard.bass.parameters.get('active'),
    g.lookaheadNode.parameters.get('active'),
    g.guard.wet.gain, g.guard.dry.gain,
    g.lookaheadGain.gain, g.limiterFastGain.gain,
    g.ceilingWarmGain.gain, g.ceilingCleanGain.gain
  ]) p.clearEvents();
  g.warmPreGain.connections.length = 0;

  h.deliver({
    source: 'tidal-eq-link', version: 1, type: 'chrome-eq-settings',
    presets: { test: baseParams }, currentPreset: 'test', currentParams: baseParams,
    dynamics: { bassGuard: true, leveler: 'full', match: true, limiter: 'lookahead', ceiling: 'warm' }
  });

  assert.equal(g.warmConnected, true, 'warmShaper connected when Warm ceiling turned on');
  assert.ok(g.warmPreGain.connections.some((c) => c.op === 'connect' && c.dest === g.warmShaper));
  assert.ok(g.guard.voice.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 1 && e.t === 15.0));
  assert.ok(g.guard.bass.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 1 && e.t === 15.0));
  assert.ok(g.lookaheadNode.parameters.get('active').events.some((e) => e.op === 'set' && e.v === 1 && e.t === 15.0));
  assert.ok(g.guard.wet.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 15.003) < 1e-6), 'BassGuard pre-primes 3 ms');
  assert.ok(g.guard.dry.gain.events.some((e) => e.op === 'target' && e.v === 0 && Math.abs(e.t - 15.003) < 1e-6), 'BassGuard dry holds 3 ms');
  assert.ok(g.lookaheadGain.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 15.006) < 1e-6), 'Lookahead pre-primes 6 ms');
  assert.ok(g.ceilingWarmGain.gain.events.some((e) => e.op === 'target' && e.v === 1 && Math.abs(e.t - 15.015) < 1e-6), 'Warm ceiling pre-primes 15 ms');

  // Populate live meters, then enter Bypass at t = 20.0.
  g.guard.bass.port.onmessage({ data: { red: 6.4 } });
  g.lookaheadNode.port.onmessage({ data: { red: 2.3 } });
  g.matchNode.port.onmessage({ data: { trim: -3.7 } });
  assert.equal(h.audit.state.meters.guard, 6.4);
  assert.equal(h.audit.state.meters.lookahead, 2.3);
  assert.equal(h.audit.state.meters.trim, -3.7);

  for (const p of [g.guard.voice.parameters.get('active'), g.guard.bass.parameters.get('active'), g.lookaheadNode.parameters.get('active')]) p.clearEvents();
  g.warmPreGain.connections.length = 0;
  g.ctx.currentTime = 20.0;
  h.deliver({
    source: 'tidal-eq-link', version: 1, type: 'chrome-eq-settings',
    presets: { test: baseParams }, currentPreset: 'test', currentParams: { ...baseParams, bypass: true },
    dynamics: { bassGuard: true, leveler: 'full', match: true, limiter: 'lookahead', ceiling: 'warm' }
  });

  // All inactive meters immediately zeroed AND late fade-tail posts ignored.
  assert.equal(h.audit.state.meters.guard, 0);
  assert.equal(h.audit.state.meters.lookahead, 0);
  assert.equal(h.audit.state.meters.trim, 0);
  g.guard.bass.port.onmessage({ data: { red: 5.0 } });
  g.lookaheadNode.port.onmessage({ data: { red: 1.9 } });
  g.matchNode.port.onmessage({ data: { trim: -3.5 } });
  assert.equal(h.audit.state.meters.guard, 0, 'late fade-tail guard meter ignored');
  assert.equal(h.audit.state.meters.lookahead, 0, 'late fade-tail lookahead meter ignored');
  assert.equal(h.audit.state.meters.trim, 0, 'phantom trim ignored in bypass');

  // 250 ms k-rate park tail via setValueAtTime (never setTargetAtTime).
  for (const [label, node] of [['guard.voice', g.guard.voice], ['guard.bass', g.guard.bass], ['lookahead', g.lookaheadNode]]) {
    const evs = node.parameters.get('active').events;
    assert.ok(evs.some((e) => e.op === 'set' && e.v === 0 && Math.abs(e.t - 20.25) < 1e-6), `${label} scheduled park at now + 0.25`);
    assert.equal(evs.some((e) => e.op === 'target'), false, `${label} active must not use setTargetAtTime`);
  }

  // 250 ms timer disconnects warmShaper.
  assert.equal(h.timerApi.list().some((t) => t.ms === 250), true, '250 ms warm disconnect timer armed');
  h.timerApi.fire((t) => t.ms === 250);
  assert.equal(g.warmConnected, false, 'warmShaper disconnected after 250 ms');
  assert.ok(g.warmPreGain.connections.some((c) => c.op === 'disconnect' && c.dest === g.warmShaper));
});

// ------------------------------------------------------------------ 4. meters.trim zeroing, URL.revokeObjectURL, devicechange race, a11y

test('phantom meters.trim stays 0.0 dB when MATCH or bypass is off, and URL.revokeObjectURL frees downloads', async () => {
  const h = makeRecordingHarness({ follow: false });
  await h.start();
  const g = h.audit.state.graph;

  // MATCH is off by default: incoming LoudnessMatch post must not show phantom trim on #meter-match.
  g.matchNode.port.onmessage({ data: { trim: -5.2 } });
  h.stepRaf();
  assert.equal(h.audit.state.meters.trim, 0);
  assert.equal(h.element('meter-match').textContent, '0.0 dB');

  // Even if state.meters.trim were somehow stale, appliedTrim returns 0 when MATCH or bypass is off.
  assert.equal(h.audit.appliedTrim(g, { bypass: false }, { match: false }, { trim: -5.2 }), 0);
  assert.equal(h.audit.appliedTrim(g, { bypass: true }, { match: true }, { trim: -5.2 }), 0);
  assert.equal(h.audit.appliedTrim(g, { bypass: false }, { match: true }, { trim: -5.2 }), -5.2);

  // Turn MATCH on -> meter reports live trim.
  h.element('dyn-match').checked = true;
  h.element('dyn-match').listeners.change({ target: h.element('dyn-match') });
  g.matchNode.port.onmessage({ data: { trim: -4.1 } });
  h.stepRaf();
  assert.equal(h.element('meter-match').textContent, '-4.1 dB');

  // Save levels revokes its created object URL.
  h.element('save-levels').listeners.click();
  assert.equal(h.createdUrls.length, 1);
  assert.equal(h.createdAnchors[0].clicked, true);
  assert.equal(h.createdAnchors[0].removed, true);
  h.timerApi.fire((t) => t.ms === 1000);
  assert.deepEqual(h.revokedUrls, h.createdUrls, 'URL.revokeObjectURL called with exact blob URL');
});

test('devicechange catches enumerateDevices rejections and ignores stale results after Stop or restart', async () => {
  let rejectNext = false;
  let holdResolve = null;
  const bh2 = { kind: 'audioinput', deviceId: 'bh2', label: 'BlackHole 2ch' };
  const ifi = { kind: 'audiooutput', deviceId: 'ifi-1', label: 'iFi Pro iDSD' };
  const spk = { kind: 'audiooutput', deviceId: 'spk', label: 'Speakers' };

  const h = makeRecordingHarness({
    follow: false,
    enumerateImpl: () => {
      if (rejectNext) { rejectNext = false; return Promise.reject(new Error('device bus busy')); }
      if (holdResolve === 'hold') return new Promise((resolve) => { holdResolve = resolve; });
      return Promise.resolve([bh2, ifi, spk]);
    }
  });
  await h.start();
  assert.equal(h.audit.state.running, true);

  // 1. Rejection inside devicechange is caught cleanly without unhandled rejection or crashing playback.
  rejectNext = true;
  await assert.doesNotReject(() => h.deviceChange());
  assert.equal(h.audit.state.running, true, 'transient enumerateDevices failure keeps capture running');

  // 2. Stop while devicechange await is pending: late missing-sink list must not overwrite Stopped status.
  holdResolve = 'hold';
  const pendingChange = h.deviceChange();
  assert.equal(typeof holdResolve, 'function');
  h.audit.stop('Stopped.');
  assert.equal(h.element('status').textContent, 'Stopped.');
  holdResolve([bh2]); // missing pinned sink!
  await pendingChange;
  assert.equal(h.element('status').textContent, 'Stopped.', 'post-await devicechange must not clobber Stopped status');

  // 3. Restart on a new sink while an older devicechange await is pending: stale list must not stop newer run.
  holdResolve = null;
  await h.start();
  assert.equal(h.audit.state.running, true);
  holdResolve = 'hold';
  const staleChange = h.deviceChange();
  const releaseStale = holdResolve;
  holdResolve = null;
  h.element('output-device').value = 'spk';
  await h.start();
  assert.equal(h.audit.state.outputDeviceId, 'spk');
  assert.equal(h.audit.state.running, true);
  releaseStale([bh2]); // stale list missing both sinks
  await staleChange;
  assert.equal(h.audit.state.running, true, 'stale devicechange must not stop newer capture generation');
});

test('index.html has additive a11y attributes and :focus-visible without altering resting copy', () => {
  const html = fs.readFileSync(path.join(BRIDGE_DIR, 'index.html'), 'utf8');
  assert.match(html, /id="status"[^>]*aria-live="polite"/, '#status has aria-live="polite"');
  assert.match(html, /id="follow-status"[^>]*aria-live="polite"/, '#follow-status has aria-live="polite"');
  assert.match(html, /<canvas[^>]*id="spectrum"[^>]*aria-label="[^"]+"/, '#spectrum canvas has aria-label');
  assert.match(html, /:focus-visible\s*\{/, 'stylesheet defines :focus-visible ring');
});

// ------------------------------------------------------------------ 5. Idle rAF stop, typed array reuse, audioJobs bounding

test('idle rAF loop stays stopped when idle/stopped/hidden, and paint + levelSnapshot reuse typed arrays', async () => {
  const h = makeRecordingHarness({ follow: false });

  // Stopped at boot: zero rAF scheduled.
  assert.equal(h.rafStats().rafCalls, 0, 'no rAF loop before Start');
  assert.equal(h.rafStats().pending, 0);

  await h.start();
  assert.equal(h.rafStats().rafCalls, 1, 'Start kicks off paint rAF');
  assert.equal(h.rafStats().pending, 1);

  // Multiple paint frames reuse the exact same input & output Uint8Array buffers.
  h.stepRaf();
  h.stepRaf();
  h.stepRaf();
  assert.equal(h.byteBufsSeen.length, 6, '3 frames x 2 analysers');
  assert.equal(h.byteBufsSeen[0], h.byteBufsSeen[2], 'input Uint8Array reused across frames');
  assert.equal(h.byteBufsSeen[2], h.byteBufsSeen[4], 'input Uint8Array reused across frames');
  assert.equal(h.byteBufsSeen[1], h.byteBufsSeen[3], 'output Uint8Array reused across frames');
  assert.equal(h.byteBufsSeen[3], h.byteBufsSeen[5], 'output Uint8Array reused across frames');

  // levelSnapshot reuses Float32Array scratch buffers across repeated snapshots.
  const g = h.audit.state.graph;
  h.audit.levelSnapshot(g, 96000, { leveler: 0, limiter: 0 });
  h.audit.levelSnapshot(g, 96000, { leveler: 0, limiter: 0 });
  assert.equal(h.freqBufsSeen.length, 4);
  assert.equal(h.freqBufsSeen[0], h.freqBufsSeen[2], 'bandLevels Float32Array reused');
  assert.equal(h.timeBufsSeen.length, 4);
  assert.equal(h.timeBufsSeen[0], h.timeBufsSeen[2], 'waveLevels Float32Array reused');

  // Hidden tab pauses rAF; visible tab resumes rAF.
  h.setVisibility('hidden');
  assert.equal(h.rafStats().pending, 0, 'hidden tab cancels pending rAF');
  const callsWhileHidden = h.rafStats().rafCalls;
  assert.equal(h.stepRaf(), 0);
  assert.equal(h.rafStats().rafCalls, callsWhileHidden);
  h.setVisibility('visible');
  assert.equal(h.rafStats().pending, 1, 'visible tab resumes rAF while running');

  // Stop cancels rAF and keeps it stopped.
  h.audit.stop('Stopped.');
  assert.equal(h.rafStats().pending, 0, 'Stop cancels pending rAF');
  const callsAtStop = h.rafStats().rafCalls;
  assert.equal(h.stepRaf(), 0);
  assert.equal(h.rafStats().rafCalls, callsAtStop, 'no new rAF after Stop');
});

test('audioJobs stays bounded (<= 1 active, 0 settled) under rapid repeated start triggers', async () => {
  const resolvers = [];
  const h = makeRecordingHarness({
    follow: false,
    getUserMediaImpl: () => new Promise((resolve) => {
      resolvers.push(() => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        h.streams.push(track);
        resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
      });
    })
  });

  const starts = [];
  let maxLen = 0;
  for (let i = 0; i < 20; i++) {
    starts.push(h.start());
    maxLen = Math.max(maxLen, h.audit.audioJobs.length);
  }
  assert.ok(maxLen <= 1, `audioJobs grew to ${maxLen} under rapid triggers (must stay <= 1)`);
  await tick();
  while (resolvers.length) {
    resolvers.shift()();
    await tick();
  }
  await Promise.all(starts);
  assert.equal(h.audit.audioJobs.length, 0, 'audioJobs empties once settled');
  assert.equal(h.audit.state.running, true, 'latest start stays running');
  const liveContexts = h.contexts.filter((c) => !c.closed).length;
  const liveTracks = h.streams.filter((t) => !t.stopped).length;
  assert.equal(liveContexts, 1, `expected 1 live AudioContext, got ${liveContexts}`);
  assert.equal(liveTracks, 1, `expected 1 live track, got ${liveTracks}`);
  h.audit.stop('Stopped.');
  assert.equal(h.audit.audioJobs.length, 0);
  assert.equal(h.contexts.filter((c) => !c.closed).length, 0);
  assert.equal(h.streams.filter((t) => !t.stopped).length, 0);
});

test('measure.eqResponse models hpfSlope 24 and bassShape tight/deep accurately against simulated chain', () => {
  const bridge = loadBridge();
  const fsRate = 48000;
  const n = Math.floor(1.5 * fsRate);
  const opt = { from: Math.floor(0.5 * fsRate), to: n };
  const casesToCheck = [
    { name: 'steep24-classic', params: { bass: 6, hpf: 80, mid: 0, high: 0, gain: 1, hpfSlope: 24, autoBalance: false } },
    { name: 'tight-bass', params: { bass: 10, hpf: 30, mid: 0, high: 0, gain: 1, bassShape: 'tight', autoBalance: false } },
    { name: 'deep-bass', params: { bass: 10, hpf: 30, mid: 0, high: 0, gain: 1, bassShape: 'deep', autoBalance: false } },
    { name: 'steep24-deep', params: { bass: 8, hpf: 60, mid: 2, high: 1, gain: 1, hpfSlope: 24, bassShape: 'deep', autoBalance: false } }
  ];
  const offDyn = { leveler: 'full', match: false, limiter: 'fast', ceiling: 'clean' };
  // Measure at steady-state discrete tones across the low-end crossover and dialogue band (fast limiter adds +0.18 dB static makeup).
  for (const c of casesToCheck) {
    const H = eqResponse(bridge, c.params, fsRate);
    for (const freq of [50, 80, 100, 120, 1000]) {
      const tone = new Float32Array(n);
      for (let i = 0; i < n; i++) tone[i] = 0.01 * Math.sin((2 * Math.PI * freq * i) / fsRate);
      const [L, R] = S.stereo(tone, fsRate);
      const out = renderChain(bridge, c.params, offDyn, L, R, { sampleRate: fsRate });
      const simDb = M.dbv(S.rms(out.L, opt.from, opt.to)) - M.dbv(S.rms(L, opt.from, opt.to));
      const modelDb = H(freq) + 0.18;
      assert.ok(Math.abs(simDb - modelDb) < 0.25, `${c.name} @ ${freq} Hz: sim=${simDb.toFixed(2)} dB vs model+makeup=${modelDb.toFixed(2)} dB`);
    }
    const band = eqBandGain(H, 40, 100, { slope: -1 });
    assert.ok(Number.isFinite(band), `${c.name}: eqBandGain finite`);
  }
});

// ------------------------------------------------------------------ run

let failures = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log('PASS ' + name);
  } catch (err) {
    failures += 1;
    console.error('FAIL ' + name + '\n' + (err && err.stack ? err.stack : err));
  }
}
console.log(`${cases.length - failures}/${cases.length} passed; Node/VM offline mocks only; no browser or audio device opened`);
if (failures) process.exit(1);
