// Silent, synthetic checks. No browser permissions, speakers or microphone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateDelayMs, startDelayMeter } from '../bridge/delay-meter.js';
import { loadBridge, renderChain } from '../tools/dsp/sim.mjs';
import { pink, voiced, whisper } from '../tools/dsp/signals.mjs';

const bridge = loadBridge();
const inputRate = 48000;
const outputRate = 96000;
const noise = pink(19200, 7);

test('the same wall-clock delay survives faster source playback, resampling and the real DSP graph', () => {
  for (const speed of [1, 1.5, 2]) {
    const speech = voiced(19200 * speed, inputRate, 29);
    const input = Float32Array.from(noise, (v, i) => speech[Math.floor(i * speed)] + 0.04 * v);
    const up = Float32Array.from({ length: input.length * 2 }, (_, i) =>
      (input[i >> 1] + input[Math.min((i + 1) >> 1, input.length - 1)]) / 2);
    for (const [bypass, autoBalance, limiter, dspMs] of [
      [false, false, 'lookahead', 5], [false, true, 'lookahead', 11],
      [false, true, 'fast', 12], [true, false, 'lookahead', 0]
    ]) {
      const params = { ...bridge.presetParams(bridge.STARTUP_PRESET_NAME), bypass, autoBalance };
      const { L } = renderChain(bridge, params, { ...bridge.STARTUP_DYNAMICS, limiter }, up, up, { sampleRate: outputRate });
      for (const queueMs of [8, 37]) {
        const offset = (220 - queueMs) * outputRate / 1000;
        const out = L.subarray(offset, offset + outputRate * 0.16);
        const actual = estimateDelayMs(input, inputRate, 5000, out, outputRate, 5000 + 220 + 16);
        assert.equal(actual, queueMs + dspMs + 16, JSON.stringify({ speed, queueMs, dspMs }));
      }
    }
  }
});

test('quiet audio matches at 44.1 kHz despite a gain change', () => {
  const x = whisper(17640, 44100, 17);
  const y = x.slice(4410, 11466).map(v => v * 3);
  assert.equal(estimateDelayMs(x, 44100, 0, y, 44100, 138.3), 38);
});

test('silence, repeating tones, unrelated signals and impossible timestamps give no number', () => {
  const tone = noise.map((_, i) => Math.sin(2 * Math.PI * i / 48));
  const excerpt = x => x.subarray(4800, 12480);
  const match = (x, y, ms = 120) => estimateDelayMs(x, inputRate, 0, excerpt(y), inputRate, ms);
  assert.equal(match(noise, new Float32Array(19200)), null);
  assert.equal(match(tone, tone), null);
  assert.equal(match(noise, pink(19200, 33)), null);
  for (const ms of [0, NaN, 9000]) assert.equal(match(noise, noise, ms), null);
});

test('a passive stereo tap measures across both clocks, expires and releases every frame', async t => {
  let now = 1000, sample, closed = 0, cancelled = 0, next = 0;
  const backlog = 16;
  const track = { readyState: 'live', muted: false };
  const connections = new Set();
  const node = () => ({
    connect(tap) { assert.equal(tap, analyser); connections.add(this); },
    disconnect(tap) { assert.equal(tap, analyser); connections.delete(this); }
  });
  const analyser = {
    getFloatTimeDomainData(buffer) {
      // Only the right channel contains sound. The analyser downmixes it to mono.
      buffer.set(noise.subarray(0, 19200 - 17 * 48).map(x => x / 2), buffer.length - (19200 - 17 * 48));
    }
  };
  const ctx = {
    sampleRate: inputRate, state: 'running', currentTime: 7,
    createAnalyser: () => analyser,
    getOutputTimestamp: () => ({ contextTime: 6.976, performanceTime: now })
  };
  const reader = {
    async read() {
      // A full queue of old frames from the previous burst can be discarded.
      if (closed < backlog) return { value: { timestamp: 0, close() { closed++; } } };
      const start = next;
      next += 480;
      now += 10;
      return { value: {
        timestamp: (now - 10) * 1000, sampleRate: inputRate, numberOfFrames: 480, numberOfChannels: 2,
        copyTo(dest, { planeIndex }) {
          if (planeIndex === 1) dest.set(noise.subarray(start, start + 480));
        },
        close() { closed++; }
      } };
    },
    async cancel() { cancelled++; }
  };
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', callback => { sample = callback; return 23; });
  t.mock.method(globalThis, 'clearInterval', id => assert.equal(id, 23));
  globalThis.MediaStreamTrackProcessor = class {
    constructor(options) {
      assert.equal(options.track, track);
      this.readable = { getReader: () => reader };
    }
  };
  t.after(() => { delete globalThis.MediaStreamTrackProcessor; });
  const meter = startDelayMeter(ctx, track, { outputSum: node(), directPassThroughGain: node() });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connections.size, 2);
  assert.equal(closed, backlog + 40);
  assert.equal(meter.ms, 17 + 24);
  track.muted = true;
  assert.equal(meter.ms, null);
  track.muted = false;
  now += 4000;
  assert.equal(meter.ms, null);
  const pending = sample();
  meter.stop();
  meter.stop();
  await pending;
  assert.equal(closed, backlog + 41);
  assert.equal(cancelled, 1);
  assert.equal(connections.size, 0);
  assert.equal(meter.ms, null);
});

test('incompatible capture clocks disable only the meter and close every skipped frame', async t => {
  let now = 5000, age, reads, closed, cancelled, cleared;
  const ctx = { state: 'running', createAnalyser: () => ({}) };
  const node = { connect() {}, disconnect() {} };
  const track = { readyState: 'live', muted: false };
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => 23);
  t.mock.method(globalThis, 'clearInterval', () => { cleared++; });
  globalThis.MediaStreamTrackProcessor = class {
    readable = { getReader: () => ({
      async read() {
        now += 10;
        reads++;
        return { value: { timestamp: (now - age) * 1000, close() { closed++; } } };
      },
      async cancel() { cancelled++; }
    }) };
  };
  t.after(() => { delete globalThis.MediaStreamTrackProcessor; });
  for (const [clockAge, expectedReads] of [[5000, 33], [-5000, 1]]) {
    age = clockAge;
    reads = closed = cancelled = cleared = 0;
    const meter = startDelayMeter(ctx, track, { outputSum: node, directPassThroughGain: node });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(meter.unavailable, true);
    assert.equal(meter.ms, null);
    assert.equal(reads, expectedReads);
    assert.equal(closed, reads);
    assert.equal(cancelled, 1);
    assert.equal(cleared, 1);
    assert.equal(track.readyState, 'live');
  }
});
