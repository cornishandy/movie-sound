#!/usr/bin/env node
// Non-iFi output tests for both the bridge page (bridge/bridge.js) and the launcher CLI (bin/movie-audio).
// Uses mock devices, a fake SwitchAudioSource, an ephemeral localhost port, and MOVIE_AUDIO_CHROME=0.
// Never touches real audio hardware, real Chrome tabs, or live Application Support files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as bridge from '../bridge/bridge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'bridge/bridge.js'), 'utf8').replace(/^export /gm, '');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function makeFakePage({ search = '', devices = [] } = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', checked: false, disabled: false, textContent: '', dataset: {}, children: [], listeners: {},
      appendChild(child) {
        this.children.push(child);
        if (['input-device', 'output-device'].includes(id) && (this.children.length === 1 || child.selected)) this.value = child.value;
      },
      addEventListener(type, fn) { this.listeners[type] = fn; }
    });
    return elements.get(id);
  };
  for (const id of ['input-device', 'output-device']) {
    const select = element(id);
    Object.defineProperty(select, 'textContent', {
      get: () => '',
      set() { select.children = []; select.value = ''; }
    });
  }
  element('movie-mode').checked = true;
  let currentDevices = devices;
  const deviceListeners = {};
  const sinks = [];
  const node = () => ({
    gain: { value: 0 }, frequency: { value: 0 }, Q: { value: 0 },
    threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 },
    attack: { value: 0 }, release: { value: 0 }, connect() {}, disconnect() {},
    port: {}, parameters: new Map([['semitones', { value: 0 }]])
  });
  class FakeContext {
    constructor() {
      this.state = 'running'; this.sampleRate = 96000; this.currentTime = 1; this.destination = node();
      this.audioWorklet = { async addModule() {} };
    }
    async setSinkId(id) { sinks.push(id); }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource() { return node(); }
    createGain() { return node(); }
    createBiquadFilter() { return node(); }
    createDynamicsCompressor() { return node(); }
    createWaveShaper() { return node(); }
    createAnalyser() { return node(); }
  }
  const win = {
    location: { origin: 'http://127.0.0.1:8791', search },
    addEventListener() {},
    postMessage() {}
  };
  const sandbox = {
    console, Float32Array, Uint8Array, Math, JSON, Object, Number, Array, Promise,
    setTimeout: () => 1, clearTimeout() {},
    AudioContext: FakeContext,
    AudioWorkletNode: class { constructor() { return node(); } },
    window: win,
    document: {
      getElementById: element,
      createElement: () => ({ value: '', textContent: '', label: '', selected: false, children: [], appendChild(c) { this.children.push(c); } })
    },
    navigator: {
      mediaDevices: {
        async enumerateDevices() { return currentDevices; },
        async getUserMedia() { return { getTracks: () => [{ stop() {} }] }; },
        addEventListener(type, fn) { deviceListeners[type] = fn; }
      }
    },
    requestAnimationFrame() {}
  };
  vm.createContext(sandbox);
  const last = SRC.lastIndexOf('}');
  vm.runInContext(SRC.slice(0, last) + 'globalThis.audit = { state };\n' + SRC.slice(last), sandbox);
  return {
    element, sinks,
    state: () => sandbox.audit.state,
    setDevices(next) { currentDevices = next; },
    async deviceChange() { await deviceListeners.devicechange(); },
    async start() {
      element('start').listeners.click();
      for (let i = 0; i < 40 && !sandbox.audit.state.running; i++) await tick();
    },
    pick(id, value) {
      element(id).value = value;
      element(id).listeners.change?.();
    }
  };
}

test('planCapture works without iFi and prefers external outputs (LG TV) over built-in speakers', () => {
  const bh2 = { kind: 'audioinput', deviceId: 'bh2', label: 'BlackHole 2ch' };
  const bhOut = { kind: 'audiooutput', deviceId: 'bh-out', label: 'BlackHole 2ch' };
  const def = { kind: 'audiooutput', deviceId: 'default', label: 'Default - LG TV SSCR2' };
  const mbp = { kind: 'audiooutput', deviceId: 'mbp', label: 'MacBook Pro Speakers (Built-in)' };
  const lg = { kind: 'audiooutput', deviceId: 'lg-1', label: 'LG TV SSCR2 (HDMI)' };
  const ifi = { kind: 'audiooutput', deviceId: 'ifi-1', label: 'iFi Pro iDSD  (20b1:3008)' };

  const noIfi = bridge.planCapture([bh2, def, bhOut, mbp, lg], {});
  assert.equal(noIfi.ok, true);
  assert.equal(noIfi.outputDeviceId, 'lg-1', 'should pick LG TV over MacBook Pro Speakers when iFi is off');

  const onlyBuiltIn = bridge.planCapture([bh2, bhOut, mbp], {});
  assert.equal(onlyBuiltIn.ok, true);
  assert.equal(onlyBuiltIn.outputDeviceId, 'mbp', 'should fall back to built-in speakers when no external output exists');

  const onlyBlackHole = bridge.planCapture([bh2, bhOut, { kind: 'audiooutput', deviceId: 'default', label: 'Default - BlackHole 2ch' }], {});
  assert.equal(onlyBlackHole.ok, false);
  assert.equal(onlyBlackHole.needsOutput, true);

  const preferLgOverIfi = bridge.planCapture([bh2, ifi, mbp, lg], { preferredOutputLabel: 'LG TV SSCR2' });
  assert.equal(preferLgOverIfi.ok, true);
  assert.equal(preferLgOverIfi.outputDeviceId, 'lg-1', 'explicit preferred output should beat iFi');

  const preferIfiTrailingSpace = bridge.planCapture([bh2, lg, ifi], { preferredOutputLabel: 'iFi Pro iDSD ' });
  assert.equal(preferIfiTrailingSpace.ok, true);
  assert.equal(preferIfiTrailingSpace.outputDeviceId, 'ifi-1', 'trailing space in CoreAudio name should match Chrome label');

  const ignoreBlackHolePref = bridge.planCapture([bh2, bhOut, mbp, lg], { preferredOutputLabel: 'BlackHole 2ch' });
  assert.equal(ignoreBlackHolePref.ok, true);
  assert.equal(ignoreBlackHolePref.outputDeviceId, 'lg-1', 'preferred BlackHole must be ignored');

  const aliasToLg = bridge.planCapture([bh2, def, lg], { outputDeviceId: 'default' });
  assert.equal(aliasToLg.ok, true);
  assert.equal(aliasToLg.outputDeviceId, 'lg-1', 'default alias resolves to concrete LG TV device');

  assert.equal(bridge.preferredOutputFromSearch('?output=LG%20TV%20SSCR2'), 'LG TV SSCR2');
  assert.equal(bridge.preferredOutputFromSearch('?x=1&output=iFi%20Pro%20iDSD%20'), 'iFi Pro iDSD');
  assert.equal(bridge.preferredOutputFromSearch('?output=%E0%A4%A'), '');
  assert.equal(bridge.captureMustStop([bh2, mbp], 'bh2', false, 'lg-1').stop, true);
});

test('bridge page starts on LG TV from ?output=, switches output live, and refreshes on disconnect', async () => {
  const bh2 = { kind: 'audioinput', deviceId: 'bh2', label: 'BlackHole 2ch' };
  const mbp = { kind: 'audiooutput', deviceId: 'mbp', label: 'MacBook Pro Speakers (Built-in)' };
  const lg = { kind: 'audiooutput', deviceId: 'lg-1', label: 'LG TV SSCR2 (HDMI)' };

  // Start immediately before initial refreshDevices resolves: planCapture still pins LG TV from ?output=.
  const page = makeFakePage({ search: '?output=LG%20TV%20SSCR2', devices: [bh2, mbp, lg] });
  await page.start();
  assert.equal(page.state().running, true);
  assert.equal(page.state().outputDeviceId, 'lg-1');
  assert.deepEqual(page.sinks, ['lg-1']);
  assert.equal(page.element('output-device').value, 'lg-1');

  // Switching the Output dropdown while running switches the live sink immediately.
  page.pick('output-device', 'mbp');
  for (let i = 0; i < 40 && page.sinks.length < 2; i++) await tick();
  assert.deepEqual(page.sinks, ['lg-1', 'mbp']);
  assert.equal(page.state().outputDeviceId, 'mbp');

  // If the pinned sink disappears, capture stops and the dropdown refreshes without wiping the stop reason.
  page.setDevices([bh2, lg]);
  await page.deviceChange();
  await tick();
  assert.equal(page.state().running, false);
  assert.match(page.element('status').textContent, /Pinned output sink disappeared/);
  assert.equal(page.element('output-device').value, 'lg-1');
});

test('bin/movie-audio works end-to-end without iFi (LG TV, already on BlackHole, iFi disconnect, trailing space)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-audio-test-'));
  const port = await freePort();
  const stateDir = path.join(tmp, 'state');
  const devicesFile = path.join(tmp, 'devices.txt');
  const currentFile = path.join(tmp, 'current.txt');
  const fakeSas = path.join(tmp, 'fake-sas');

  // Fake SwitchAudioSource that preserves exact trailing spaces in device names.
  fs.writeFileSync(fakeSas, `#!/bin/bash
set -eu
mode=""
target=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -a) mode="all" ;;
    -c) mode="current" ;;
    -s) mode="set"; shift; target="$1" ;;
    -t) shift ;;
  esac
  shift
done
if [ "$mode" = "all" ]; then
  cat "${devicesFile}"
elif [ "$mode" = "current" ]; then
  cat "${currentFile}"
elif [ "$mode" = "set" ]; then
  found=0
  while IFS= read -r line; do
    if [ "$line" = "$target" ]; then found=1; break; fi
  done < "${devicesFile}"
  if [ "$found" = 1 ]; then
    printf '%s\\n' "$target" > "${currentFile}"
    exit 0
  else
    echo "Could not find an audio device named \\"$target\\" of type output.  Nothing was changed." >&2
    exit 1
  fi
fi
`, { mode: 0o755 });

  const setMockAudio = (devices, current) => {
    fs.writeFileSync(devicesFile, devices.join('\n') + '\n');
    fs.writeFileSync(currentFile, current + '\n');
  };
  const currentAudio = () => fs.readFileSync(currentFile, 'utf8').replace(/\n$/, '');
  const run = (arg) => spawnSync('/bin/bash', [path.join(ROOT, 'bin/movie-audio'), arg], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MOVIE_AUDIO_PORT: String(port),
      MOVIE_AUDIO_SAS: fakeSas,
      MOVIE_AUDIO_CHROME: '0',
      MOVIE_AUDIO_FOCUS: '0',
      MOVIE_AUDIO_PHONE_PAGE: path.join(tmp, 'no-phone-page'),
      MOVIE_AUDIO_BRIDGE_DIR: path.join(ROOT, 'bridge'),
      MOVIE_AUDIO_STATE_DIR: stateDir
    }
  });

  try {
    // Syntax check on bin/movie-audio
    const syntax = spawnSync('/bin/bash', ['-n', path.join(ROOT, 'bin/movie-audio')], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    // Scenario A: iFi is off, Mac starts on LG TV SSCR2 -> on -> off restores LG TV SSCR2.
    setMockAudio(['LG TV SSCR2', 'BlackHole 2ch', 'MacBook Pro Speakers'], 'LG TV SSCR2');
    assert.equal(run('is-on').stdout.trim(), 'no');
    let res = run('on');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /targeting LG TV SSCR2/);
    assert.equal(currentAudio(), 'BlackHole 2ch');
    assert.equal(run('is-on').stdout.trim(), 'yes');
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /goes straight to LG TV SSCR2/);
    assert.equal(currentAudio(), 'LG TV SSCR2');
    assert.equal(run('is-on').stdout.trim(), 'no');

    // Scenario B: Mac is ALREADY on BlackHole 2ch while bridge is stopped (no saved LG TV yet).
    fs.rmSync(stateDir, { recursive: true, force: true });
    setMockAudio(['MacBook Pro Speakers', 'BlackHole 2ch', 'LG TV SSCR2'], 'BlackHole 2ch');
    assert.equal(run('is-on').stdout.trim(), 'no', 'BlackHole without a running bridge must not report is-on=yes');
    res = run('on');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /targeting LG TV SSCR2/, 'should prefer external LG TV over MacBook Pro Speakers');
    assert.equal(currentAudio(), 'BlackHole 2ch');
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), 'LG TV SSCR2');

    // Scenario C: iFi was on when turning ON (with trailing space!), then iFi turned off before OFF.
    setMockAudio(['iFi Pro iDSD ', 'LG TV SSCR2', 'BlackHole 2ch', 'MacBook Pro Speakers'], 'iFi Pro iDSD ');
    res = run('on');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(fs.readFileSync(path.join(stateDir, 'previous-output'), 'utf8'), 'iFi Pro iDSD \n', 'trailing space must be preserved');
    setMockAudio(['LG TV SSCR2', 'BlackHole 2ch', 'MacBook Pro Speakers'], 'BlackHole 2ch');
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), 'LG TV SSCR2', 'should fall back cleanly to LG TV when iFi disappeared');

    // Scenario D: iFi stays on -> off restores exact "iFi Pro iDSD " with trailing space.
    setMockAudio(['iFi Pro iDSD ', 'LG TV SSCR2', 'BlackHole 2ch', 'MacBook Pro Speakers'], 'iFi Pro iDSD ');
    assert.equal(run('on').status, 0);
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), 'iFi Pro iDSD ');

    // Scenario E: Only MacBook Pro Speakers + BlackHole exist.
    fs.rmSync(stateDir, { recursive: true, force: true });
    setMockAudio(['BlackHole 2ch', 'MacBook Pro Speakers'], 'MacBook Pro Speakers');
    assert.equal(run('on').status, 0);
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), 'MacBook Pro Speakers');

    // Scenario E2: UTF-8 device name (curly apostrophe like AirPods) encodes and restores cleanly.
    const airpods = 'Andy\u2019s AirPods Pro';
    setMockAudio(['BlackHole 2ch', airpods, 'MacBook Pro Speakers'], airpods);
    res = run('on');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp(`targeting ${airpods}`));
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), airpods);

    // Scenario F: User manually switched back to LG TV before calling off -> keeps LG TV and stops server.
    setMockAudio(['iFi Pro iDSD ', 'LG TV SSCR2', 'BlackHole 2ch'], 'iFi Pro iDSD ');
    assert.equal(run('on').status, 0);
    fs.writeFileSync(currentFile, 'LG TV SSCR2\n');
    res = run('off');
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(currentAudio(), 'LG TV SSCR2');

    // Scenario G: Only BlackHole exists -> off still stops server before exiting 1.
    setMockAudio(['BlackHole 2ch', 'LG TV SSCR2'], 'LG TV SSCR2');
    assert.equal(run('on').status, 0);
    setMockAudio(['BlackHole 2ch'], 'BlackHole 2ch');
    res = run('off');
    assert.equal(res.status, 1);
    assert.equal(run('is-on').stdout.trim(), 'no', 'server must be stopped even if no restore output exists');
  } finally {
    // Safety cleanup in case any assertion threw while server was up.
    spawnSync('/bin/bash', ['-c', `pids="$(lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null || true)"; [ -n "$pids" ] && kill $pids 2>/dev/null || true`]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('app/Movie Sound.applescript compiles cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-sound-scpt-'));
  try {
    const out = path.join(tmp, 'test.scpt');
    const res = spawnSync('/usr/bin/osacompile', ['-o', out, path.join(ROOT, 'app/Movie Sound.applescript')], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

let failures = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    console.log('PASS ' + name);
  } catch (err) {
    failures += 1;
    console.error('FAIL ' + name + '\n' + (err && err.stack ? err.stack : err));
  }
}
console.log(`${cases.length - failures}/${cases.length} passed; mock devices only`);
if (failures) process.exit(1);
