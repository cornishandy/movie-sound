// pitch-shifter.worklet.js - Pitch shift without a change of speed (key shift), for the offscreen DSP graph.
//
// Method: WSOLA time-stretching (the SoundTouch approach) followed by resampling, in one streaming processor.
// To raise the pitch by a ratio r, the audio is first stretched to r times its length by overlapping and
// adding whole segments of the waveform at the best-matching offset (segments are joined where their
// waveforms line up, never cut mid-cycle), then read out r times faster. Drum hits survive because every
// segment is copied intact; the cost is a slight warble on long steady notes that grows with the shift,
// and about 0.14 s of delay while the stage is in use. The graph routes around this node at 0 st.
//
// Parameter `semitones` (k-rate, -12 .. +12). Exactly 0 parks the processor (1.5.2): it outputs silence, does no work and
// forgets its history, because the graph routes around it then. A full WSOLA search costs up to ~2 ms at 96 kHz, more
// than one 1.33 ms block, and running it ten times a second while unused pushed the engine to the edge of real time
// (dropouts heard as clicks). Leaving 0 it starts afresh; it posts { primed: true } once it is producing audio and
// { primed: false } when it parks or runs dry, and the graph opens its path only while it is primed.
//
// 1.5.13: the join search is worked out ahead, a slice per block, in the blocks between segments (the next search's
// input is in hand as soon as a segment is made), so no block carries a whole search; the arithmetic and its order are
// unchanged, so the joins and the sound are the same as 1.5.1 bit for bit (tests/unit/clicks.test.mjs). And a shift up
// far enough for the read-out to fold the top of the spectrum back below 20 kHz (above +7.9 st at 96 kHz, +2.7 st at
// 48 kHz, +1.5 st at 44.1 kHz) first low-passes the input (8th-order Butterworth at 90 % of the new Nyquist); smaller
// shifts fold only into the inaudible band and stay unfiltered.

const OVERLAP_MS = 8;        // crossfade between segments
const SEQ_MIN_MS = 50;       // segment length at tempo 2 (pitch down an octave) ...
const SEQ_MAX_MS = 125;      // ... and at tempo 0.5 (pitch up an octave); 100 ms near 0 st
const SEEK_MIN_MS = 15;      // search window for the best join, likewise 15 .. 25 ms
const SEEK_MAX_MS = 25;
const CUSHION = 1024;        // stretched samples kept in hand so the reader never runs dry while the shift moves
// Butterworth order 8 as four biquads: the pole-pair Qs, 1 / (2 cos(pi (2k - 1) / 16)).
const AA_Q = [0.5097955791041592, 0.6013448869350453, 0.8999762231364156, 2.5629154477415055];

class PitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'semitones', defaultValue: 0, minValue: -12, maxValue: 12, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    const fs = sampleRate;
    this.channels = 2;
    this.overlap = Math.round(OVERLAP_MS * fs / 1000);
    this.maxSeq = Math.round(SEQ_MAX_MS * fs / 1000);
    this.maxSeek = Math.round(SEEK_MAX_MS * fs / 1000);
    this.inCap = 8 * (this.maxSeq + this.maxSeek);
    this.stCap = Math.max(8 * this.maxSeq, 32768);
    this.inBuf = []; this.stBuf = []; this.mid = [];
    for (let c = 0; c < this.channels; c++) {
      this.inBuf.push(new Float32Array(this.inCap));
      this.stBuf.push(new Float32Array(this.stCap));
      this.mid.push(new Float32Array(this.overlap));
    }
    this.midMix = new Float32Array(this.overlap);
    this.mix = new Float32Array(this.maxSeek + this.overlap);
    this.vals = new Float64Array(this.maxSeek); // the search's score for each candidate offset
    this.srchBase = -1;                         // input index the search in hand belongs to (-1: none)
    this.srchMix = 0; this.srchDone = 0; this.srchNorm = 0;
    this.aaOn = false; this.aaFresh = false; this.aaRatio = 0;
    this.aaC = new Float64Array(5 * AA_Q.length);
    this.aaS = [];
    for (let c = 0; c < this.channels; c++) this.aaS.push(new Float64Array(4 * AA_Q.length));
    this.inStart = 0; this.inEnd = 0;   // unread input: [inStart, inEnd) (inStart may run ahead: input still to skip)
    this.stEnd = 0;                     // stretched audio: [0, stEnd)
    this.rsPos = 1;                     // fractional read position in the stretched audio (>= 1 for the cubic reader)
    this.skipFract = 0;
    this.primed = false;
    this.parked = false;
  }

  // Back to the state of a new processor (the buffers' old contents are never read again, except the crossfade tail).
  reset() {
    this.inStart = 0; this.inEnd = 0; this.stEnd = 0; this.rsPos = 1; this.skipFract = 0;
    for (let c = 0; c < this.channels; c++) this.mid[c].fill(0);
    this.midMix.fill(0);
    this.srchBase = -1;
    this.aaOn = false;
    this.setPrimed(false);
  }

  setPrimed(on) {
    if (this.primed === on) return;
    this.primed = on;
    this.port.postMessage({ primed: on });
  }

  // Segment lengths follow the stretch factor, as SoundTouch's automatic setting does.
  lengths(tempo) {
    const fs = sampleRate;
    const t = Math.min(2, Math.max(0.5, tempo));
    const seqMs = SEQ_MAX_MS + (SEQ_MIN_MS - SEQ_MAX_MS) * (t - 0.5) / 1.5;
    const seekMs = SEEK_MAX_MS + (SEEK_MIN_MS - SEEK_MAX_MS) * (t - 0.5) / 1.5;
    return { seq: Math.round(seqMs * fs / 1000), seek: Math.round(seekMs * fs / 1000) };
  }

  appendInput(input, n) {
    if (this.inEnd + n > this.inCap) this.compactInput();
    for (let c = 0; c < this.channels; c++) {
      const src = input[c] || input[0];
      const dst = this.inBuf[c];
      if (src && this.aaOn) this.lowpass(c, src, n, dst, this.inEnd);
      else if (src) dst.set(src.subarray(0, n), this.inEnd);
      else dst.fill(0, this.inEnd, this.inEnd + n);
    }
    this.aaFresh = false;
    this.inEnd += n;
  }

  compactInput() {
    const before = this.inStart;
    const pending = this.inStart - this.inEnd;
    if (pending >= 0) { this.inEnd = 0; this.inStart = pending; }
    else {
      for (let c = 0; c < this.channels; c++) this.inBuf[c].copyWithin(0, this.inStart, this.inEnd);
      this.inEnd -= this.inStart;
      this.inStart = 0;
    }
    if (this.srchBase >= 0) this.srchBase += this.inStart - before; // the search in hand moves with its input
  }

  // Anti-alias pre-filter for shifts up. Reading out `ratio` times faster folds input at f above fs / (2 ratio) down to
  // fs - ratio f, which reaches the audible band (< 20 kHz) only when ratio > 2 - 40000 / fs. Then the input is
  // low-passed at 90 % of fs / (2 ratio) first; otherwise it is left exactly as it was.
  setAntiAlias(ratio) {
    const fs = sampleRate;
    if (!(ratio > 1 && ratio > 2 - 40000 / fs)) { this.aaOn = false; return; }
    if (ratio !== this.aaRatio) {
      const w0 = 2 * Math.PI * Math.min(0.45 * fs / ratio, 0.45 * fs) / fs;
      const cosw = Math.cos(w0), sinw = Math.sin(w0);
      for (let k = 0; k < AA_Q.length; k++) {
        const alpha = sinw / (2 * AA_Q[k]), a0 = 1 + alpha;
        const c = this.aaC, o = 5 * k;
        c[o] = (1 - cosw) / 2 / a0; c[o + 1] = (1 - cosw) / a0; c[o + 2] = (1 - cosw) / 2 / a0;
        c[o + 3] = -2 * cosw / a0; c[o + 4] = (1 - alpha) / a0;
      }
      this.aaRatio = ratio;
    }
    if (!this.aaOn) { this.aaOn = true; this.aaFresh = true; }
  }

  // The cascade over one channel's block. A filter that has just come on starts from the block's first sample held
  // steady, so switching it in adds no step.
  lowpass(ch, src, n, dst, at) {
    const c = this.aaC, st = this.aaS[ch], sections = AA_Q.length;
    if (this.aaFresh) st.fill(src[0]);
    for (let i = 0; i < n; i++) {
      let x = src[i];
      for (let k = 0; k < sections; k++) {
        const o = 5 * k, s = 4 * k;
        const y = c[o] * x + c[o + 1] * st[s] + c[o + 2] * st[s + 1] - c[o + 3] * st[s + 2] - c[o + 4] * st[s + 3];
        st[s + 1] = st[s]; st[s] = x; st[s + 3] = st[s + 2]; st[s + 2] = y;
        x = y;
      }
      dst[at + i] = x;
    }
  }

  compactStretched() {
    const keepFrom = Math.floor(this.rsPos) - 1;
    if (keepFrom <= 0) return;
    for (let c = 0; c < this.channels; c++) this.stBuf[c].copyWithin(0, keepFrom, this.stEnd);
    this.stEnd -= keepFrom;
    this.rsPos -= keepFrom;
  }

  // Where, within the search window, does the input best continue the previous segment's tail?
  // Normalised cross-correlation on the mono mix; the same offset is used for both channels.
  // The scores were mostly worked out ahead (searchAhead); whatever is still missing is done now, the same way.
  bestOffset(seek) {
    if (this.srchBase !== this.inStart) this.beginSearch();
    // Bound remaining catch-up work per block so sudden pitch automation glides cannot overrun the audio budget;
    // steady playback finishes ahead of time via searchAhead and stays bit-identical.
    this.searchSome(seek, Math.max(32, Math.floor(this.maxSeek / 20)));
    const scanned = Math.min(seek, this.srchDone);
    const vals = this.vals;
    let best = 0, bestVal = -Infinity;
    for (let i = 0; i < scanned; i++) {
      const val = vals[i];
      if (val > bestVal) { bestVal = val; best = i; }
    }
    return best;
  }

  beginSearch() {
    this.srchBase = this.inStart; this.srchMix = 0; this.srchDone = 0; this.srchNorm = 0;
  }

  // Score candidate offsets in order, at most `limit` of them and none past `upTo`, as far as the input in hand allows.
  // Candidate i needs mix[0 .. i + ovl]. Same terms in the same order as one whole search: identical scores.
  searchSome(upTo, limit) {
    const ovl = this.overlap, mix = this.mix, midMix = this.midMix, vals = this.vals, base = this.srchBase;
    const have = Math.min(this.maxSeek + ovl, this.inEnd - base);
    if (have > this.srchMix) {
      const L = this.inBuf[0], R = this.inBuf[1];
      for (let k = this.srchMix; k < have; k++) mix[k] = 0.5 * (L[base + k] + R[base + k]);
      if (this.srchMix < ovl && have >= ovl) {
        let norm = 0;
        for (let j = 0; j < ovl; j++) norm += mix[j] * mix[j];
        this.srchNorm = norm;
      }
      this.srchMix = have;
    }
    if (this.srchMix < ovl) return;
    let i = this.srchDone, norm = this.srchNorm;
    const end = Math.min(upTo, i + limit, this.srchMix - ovl);
    for (; i < end; i++) {
      let corr = 0;
      for (let j = 0; j < ovl; j++) corr += mix[i + j] * midMix[j];
      vals[i] = norm > 1e-9 ? corr / Math.sqrt(norm) : 0;
      norm += mix[i + ovl] * mix[i + ovl] - mix[i] * mix[i];
    }
    this.srchDone = i; this.srchNorm = norm;
  }

  // One slice of the next search, so the block that makes the segment has (almost) nothing left to do. `blocksLeft`:
  // this block and the ones still to come before that segment is due; the rest of the search is shared out evenly.
  searchAhead(blocksLeft) {
    if (this.srchBase !== this.inStart) this.beginSearch();
    const rest = this.maxSeek - this.srchDone;
    if (rest > 0) this.searchSome(this.maxSeek, Math.ceil(rest / Math.max(1, blocksLeft)));
  }

  // One segment: crossfade in from the previous tail, copy the body, remember the new tail,
  // then move on through the input by tempo * (segment - overlap) samples.
  stretchOnce(seq, tempo) {
    const ovl = this.overlap;
    const seek = Math.max(1, Math.min(this.maxSeek, this.inEnd - this.inStart - seq));
    const base = this.inStart + this.bestOffset(seek);
    for (let c = 0; c < this.channels; c++) {
      const ib = this.inBuf[c], mb = this.mid[c], ob = this.stBuf[c];
      let o = this.stEnd;
      for (let j = 0; j < ovl; j++) { const f = j / ovl; ob[o++] = mb[j] + (ib[base + j] - mb[j]) * f; }
      ob.set(ib.subarray(base + ovl, base + seq - ovl), o);
      mb.set(ib.subarray(base + seq - ovl, base + seq));
    }
    for (let j = 0; j < ovl; j++) this.midMix[j] = 0.5 * (this.mid[0][j] + this.mid[1][j]);
    this.srchBase = -1; // the tail changed: the next search starts afresh
    this.stEnd += seq - ovl;
    this.skipFract += tempo * (seq - ovl);
    const skip = Math.floor(this.skipFract);
    this.skipFract -= skip;
    this.inStart += skip;
  }

  process(inputs, outputs, parameters) {
    const output = outputs[0];
    const n = output[0].length;
    if (parameters.semitones[0] === 0) {
      if (!this.parked) { this.reset(); this.parked = true; }
      for (let c = 0; c < output.length; c++) output[c].fill(0);
      return true;
    }
    this.parked = false;
    const ratio = Math.pow(2, parameters.semitones[0] / 12);
    const tempo = 1 / ratio;
    const { seq, seek } = this.lengths(tempo);
    const ovl = this.overlap;

    this.setAntiAlias(ratio);
    this.appendInput(inputs[0] || [], n);
    if (Math.floor(this.rsPos) > this.stCap / 2) this.compactStretched();

    // Keep `target` stretched samples in hand. Full segments whenever the input allows; starved of input
    // right after a change of shift, a shorter segment with a smaller step keeps the output alive while
    // the input backlog rebuilds; a large backlog is worked off with larger steps. Either is a brief,
    // tiny wobble of the time base, never a gap.
    const target = CUSHION + Math.ceil(n * ratio) + 4;
    const emergency = 2 * Math.ceil(n * ratio) + 4;
    const minSeq = 4 * ovl;
    for (let guard = 0; guard < 6; guard++) {
      const occupancy = this.stEnd - this.rsPos;
      const available = this.inEnd - this.inStart;
      let seqUse = 0, step = 1;
      if (available >= seq + seek) {
        if (occupancy < target || !this.primed) seqUse = seq;
        else if (available >= seq + seek + (seq - ovl)) { seqUse = seq; step = 1.5; }
        else break;
      } else if (this.primed && occupancy < emergency && available >= minSeq + seek) {
        seqUse = Math.min(seq, available - seek); step = 0.5;
      } else break;
      if (this.stEnd + seqUse > this.stCap) this.compactStretched();
      if (this.stEnd + seqUse > this.stCap) break;
      this.stretchOnce(seqUse, tempo * step);
      if (!this.primed) break; // one segment per block before the first read, so the input lead builds up
    }
    // The next segment is due once the reader has used up what is in hand above `target` (before the first read: once
    // the input for a full segment is in).
    this.searchAhead(this.primed ? Math.floor((this.stEnd - this.rsPos - target) / (n * ratio)) + 1
      : Math.ceil((seq + seek - (this.inEnd - this.inStart)) / n));

    // Start reading once enough is in hand and the input will be ready for the next full segment in time.
    if (!this.primed) {
      const occupancy = this.stEnd - this.rsPos;
      const available = this.inEnd - this.inStart;
      if (occupancy >= target && available >= seq + seek - (occupancy - target) * tempo) this.setPrimed(true);
      else { for (let c = 0; c < output.length; c++) output[c].fill(0); return true; }
    }

    // Read the stretched audio out at the pitch ratio (4-point cubic interpolation).
    for (let k = 0; k < n; k++) {
      const i = Math.floor(this.rsPos);
      if (i + 2 >= this.stEnd) { // ran dry: silence for the rest of this block, then start again
        for (let c = 0; c < output.length; c++) output[c].fill(0, k);
        this.setPrimed(false); // the graph switches to the unshifted path until it is primed again
        break;
      }
      const f = this.rsPos - i;
      for (let c = 0; c < output.length; c++) {
        const b = this.stBuf[Math.min(c, this.channels - 1)];
        const y0 = b[i - 1], y1 = b[i], y2 = b[i + 1], y3 = b[i + 2];
        const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        output[c][k] = ((c3 * f + c2) * f + c1) * f + y1;
      }
      this.rsPos += ratio;
    }
    return true;
  }
}

registerProcessor('pitch-shifter', PitchShifterProcessor);
