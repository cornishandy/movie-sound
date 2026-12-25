// Compare BlackHole capture timestamps with the output device's clock. Two
// analysers inside the graph would miss Chrome's capture queue entirely.
const RATE = 8000;
const WINDOW_MS = 400;
const PERIOD_MS = 2000;
const QUEUE_FRAMES = 16;

// Average into 1/8 ms bins at either sample rate, then take first differences
// so a loud bass note doesn't mask the more distinctive parts of the signal.
function features(samples, rate) {
  const step = rate / RATE;
  const result = new Float32Array(Math.floor(samples.length / step) - 1);
  let previous = 0;
  for (let i = 0, start = 0; i <= result.length; i++) {
    const end = Math.round((i + 1) * step);
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    const mean = sum / (end - start);
    if (i) result[i - 1] = mean - previous;
    previous = mean;
    start = end;
  }
  return result;
}

// Find where the shorter output excerpt occurs in the unprocessed capture.
// Normalizing both energies tolerates volume changes. A second comparable
// peak (e.g. a repeating tone) means that the delay is ambiguous.
export function estimateDelayMs(input, inputRate, inputMs, output, outputRate, outputMs) {
  if (inputRate < RATE || outputRate < RATE || input.length < 2 * inputRate / RATE ||
      output.length < 2 * outputRate / RATE) return null;
  const x = features(input, inputRate);
  const y = features(output, outputRate);
  const n = y.length;
  if (x.length < n || n < 1) return null;
  let xx = 0, yy = 0;
  for (let j = 0; j < n; j++) {
    xx += x[j] * x[j];
    yy += y[j] * y[j];
  }
  const floor = n * 1e-10;
  if (!(yy > floor)) return null;
  const scores = new Float64Array(x.length - n + 1);
  let best = 0;
  for (let i = 0; i < scores.length; i++) {
    if (i) xx += x[i + n - 1] ** 2 - x[i - 1] ** 2;
    if (xx <= floor) continue;
    let xy = 0;
    for (let j = 0; j < n; j++) xy += x[i + j] * y[j];
    scores[i] = xy / Math.sqrt(xx * yy);
    if (scores[i] > scores[best]) best = i;
  }
  if (!(scores[best] >= 0.55)) return null;
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - best) > RATE * 0.002 && scores[i] > scores[best] * 0.94) return null;
  }
  const ms = outputMs - (inputMs + best * 1000 / RATE);
  return ms >= 0 && ms <= 500 ? Math.round(ms) : null;
}

function measureOutput(ctx, analyser, input, rate, startMs) {
  const samples = new Float32Array(analyser.fftSize);
  const end = ctx.currentTime;
  analyser.getFloatTimeDomainData(samples);
  // Discard a read that straddles two render blocks.
  if (ctx.currentTime !== end) return null;
  const stamp = ctx.getOutputTimestamp();
  if (!(stamp.contextTime > 0 && stamp.performanceTime > 0) ||
      Math.abs(performance.now() - stamp.performanceTime) > 250) return null;
  // Leave 20 ms for scheduling jitter at the end of the capture window.
  const from = Math.max(0, samples.length - Math.round(ctx.sampleRate * 0.18));
  const to = samples.length - Math.round(ctx.sampleRate * 0.02);
  const first = end - (samples.length - from) / ctx.sampleRate;
  const outputMs = stamp.performanceTime + (first - stamp.contextTime) * 1000;
  return estimateDelayMs(input, rate, startMs, samples.subarray(from, to), ctx.sampleRate, outputMs);
}

// The reader observes the same track as createMediaStreamSource. It never
// supplies samples to playback. Only short windows live in JS memory.
export function startDelayMeter(ctx, track, graph) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 32768;
  const outputs = [graph.outputSum, graph.directPassThroughGain];
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: QUEUE_FRAMES }).readable.getReader();
  let stopped = false, busy = false, timer, lastMs = null, updated = 0;
  let staleFrames = 0;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    reader.cancel().catch(() => {});
    for (const node of outputs) {
      try { node.disconnect(analyser); } catch { /* already disconnected */ }
    }
  }

  async function sample() {
    if (busy || stopped || ctx.state !== 'running' || track.muted) return;
    busy = true;
    const began = performance.now();
    let input, right, rate, startMs, count = 0;
    try {
      while (!stopped && performance.now() - began < 1000) {
        const { done, value: frame } = await reader.read();
        if (done) return stop();
        try {
          if (stopped) return;
          const ms = frame.timestamp / 1000;
          // Skip queued frames between bursts. Refuse clocks that aren't
          // relative to this page, and restart on gaps or format changes.
          const age = performance.now() - ms;
          if (!Number.isFinite(ms) || age < -100) return stop();
          if (age > 100) {
            // Allow a backlog to drain. If even fresh frames look old, the
            // capture clock cannot be compared with the page's clock.
            if (++staleFrames > 2 * QUEUE_FRAMES) return stop();
            continue;
          }
          staleFrames = 0;
          if (!input || rate !== frame.sampleRate || Math.abs(ms - startMs - count * 1000 / rate) > 1) {
            startMs = ms;
            rate = frame.sampleRate;
            count = 0;
            input = new Float32Array(Math.ceil(rate * WINDOW_MS / 1000));
          }
          const frameCount = Math.min(frame.numberOfFrames, input.length - count);
          frame.copyTo(input.subarray(count), { planeIndex: 0, format: 'f32-planar', frameCount });
          if (frame.numberOfChannels > 1) {
            if (!right || right.length < frameCount) right = new Float32Array(frameCount);
            frame.copyTo(right, { planeIndex: 1, format: 'f32-planar', frameCount });
            for (let i = 0; i < frameCount; i++) {
              input[count + i] = (input[count + i] + right[i]) * 0.5;
            }
          }
          count += frameCount;
        } finally {
          frame.close();
        }
        if (count === input.length) {
          lastMs = measureOutput(ctx, analyser, input, rate, startMs);
          updated = performance.now();
          return;
        }
      }
      lastMs = null;
    } catch {
      stop();
    } finally {
      busy = false;
    }
  }

  try {
    for (const node of outputs) node.connect(analyser);
    timer = setInterval(sample, PERIOD_MS);
    sample();
  } catch (error) {
    stop();
    throw error;
  }
  return {
    stop,
    get unavailable() { return stopped; },
    get ms() {
      return stopped || track.muted || track.readyState === 'ended' || ctx.state !== 'running' ||
        performance.now() - updated > PERIOD_MS * 1.5 ? null : lastMs;
    }
  };
}
