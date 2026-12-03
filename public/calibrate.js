// Joint Speaker — Auto-sync: measuring by ear.
//
// The shared clock tells every phone *when* to play, but not how long its own
// speaker takes to turn a sample into sound. That delay differs per device
// (and is large over Bluetooth), and the browser often doesn't know it.
//
// So one device listens. Each phone in turn plays a short probe — three quick
// sweeps — at a moment set on the shared clock. The listener finds each probe
// in its microphone recording and sees how early or late it really arrived.
// The listener's own probe goes through the same microphone, so the unknown
// microphone delay cancels out: what's left is how far each phone is from the
// listener's own speaker. Each phone then shifts itself by that amount.
//
// Everything in the first half of this file is plain maths with no browser
// APIs, so the tests can run it in Node.

// ------------------------------------------------------------------- Probe

/**
 * The probe: three quick sweeps, up-down-up or down-up-down. The uneven gaps
 * make its position unambiguous. Phones that play one after another use the
 * two different patterns, so a very late phone (a slow Bluetooth speaker) is
 * never mistaken for the next phone in line.
 */
export const PROBE = {
  lowHz: 1500, // phone speakers and microphones are both strong in this band
  highHz: 6000,
  sweepMs: 50,
  startsMs: [0, 120, 250],
  rising: [
    [true, false, true],
    [false, true, false],
  ],
};
export const PROBE_MS = PROBE.startsMs.at(-1) + PROBE.sweepMs;

/** One sweep between two pitches, faded in and out so it never clicks. */
function sweep(sampleRate, rising) {
  const n = Math.round((PROBE.sweepMs / 1000) * sampleRate);
  const out = new Float32Array(n);
  const T = n / sampleRate;
  const f0 = rising ? PROBE.lowHz : PROBE.highHz;
  const f1 = rising ? PROBE.highHz : PROBE.lowHz;
  const fade = Math.round(0.2 * n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * T));
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    else if (i >= n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
    out[i] = Math.sin(phase) * w;
  }
  return out;
}

/**
 * The probe as samples at `sampleRate`, peaking at `gain`.
 * `variant` (0 or 1) picks the pattern. The parts are kept too, for checking
 * that a match really contains all three sweeps.
 */
export function makeProbe(sampleRate, gain = 1, variant = 0) {
  const samples = new Float32Array(Math.round((PROBE_MS / 1000) * sampleRate) + 1);
  const parts = PROBE.startsMs.map((ms, k) => {
    const s = sweep(sampleRate, PROBE.rising[variant & 1][k]);
    const at = Math.round((ms / 1000) * sampleRate);
    for (let i = 0; i < s.length && at + i < samples.length; i++) samples[at + i] += s[i] * gain;
    return { at, samples: s };
  });
  return { samples, parts, variant: variant & 1, sampleRate };
}

// --------------------------------------------------------------------- FFT

/** In-place radix-2 FFT. `re` and `im` must have a power-of-two length. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * How strongly `template` matches `signal` at every position: entry k is the
 * match with the template starting at signal[k]. It's the envelope of the
 * cross-correlation, so it has one smooth peak per arrival instead of a peak
 * per wave cycle.
 */
export function matchEnvelope(signal, template) {
  const lags = signal.length - template.length + 1;
  if (lags <= 0) return new Float32Array(0);
  let n = 1;
  while (n < signal.length + template.length) n <<= 1;
  const sr = new Float64Array(n);
  const si = new Float64Array(n);
  const tr = new Float64Array(n);
  const ti = new Float64Array(n);
  sr.set(signal);
  tr.set(template);
  fft(sr, si);
  fft(tr, ti);
  // signal × conj(template), keeping only positive frequencies (analytic signal).
  const half = n >> 1;
  for (let i = 0; i < n; i++) {
    const keep = i === 0 || i === half ? 1 : i < half ? 2 : 0;
    const re = (sr[i] * tr[i] + si[i] * ti[i]) * keep;
    const im = (si[i] * tr[i] - sr[i] * ti[i]) * keep;
    sr[i] = re;
    si[i] = im;
  }
  fft(sr, si, true);
  const out = new Float32Array(lags);
  for (let k = 0; k < lags; k++) out[k] = Math.hypot(sr[k], si[k]);
  return out;
}

function median(values) {
  const v = Float64Array.from(values).sort();
  if (!v.length) return 0;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** A probe counts as heard when its peak stands this far above the background. */
export const HEARD_SNR = 8;

/**
 * Finds where the probe arrives in a match envelope.
 * Returns the position (fractional samples), and how clearly it stood out.
 * In a room the sound also arrives by reflection, sometimes louder than the
 * direct path, so this takes the earliest strong peak, not simply the tallest.
 */
export function findArrival(env, sampleRate, open = null) {
  if (env.length < 3) return { index: 0, snr: 0, heard: false };
  // Positions where `open` is 0 are left out, of the search and of the
  // background level alike (see locateProbe).
  const ok = (i) => !open || open[i] === 1;
  let p = -1;
  for (let i = 0; i < env.length; i++) if (ok(i) && (p < 0 || env[i] > env[p])) p = i;
  if (p < 0) return { index: 0, snr: 0, heard: false };
  const peak = env[p];
  // Background level: the median of a spread of positions.
  const step = Math.max(1, Math.floor(env.length / 4096));
  const sample = [];
  for (let i = 0; i < env.length; i += step) if (ok(i)) sample.push(env[i]);
  if (!sample.length) return { index: p, snr: 0, heard: false };
  const floor = median(sample) || 1e-12;
  const snr = peak / floor;

  const back = Math.round(0.012 * sampleRate); // reflections arrive within a few metres' worth
  let first = p;
  for (let i = Math.max(1, p - back); i < p; i++) {
    if (ok(i) && env[i] >= 0.6 * peak && env[i] >= env[i - 1] && env[i] >= env[i + 1]) {
      first = i;
      break;
    }
  }
  // Refine between samples with a parabola through the peak and its neighbours.
  let index = first;
  if (first > 0 && first < env.length - 1) {
    const a = env[first - 1];
    const b = env[first];
    const c = env[first + 1];
    const d = a - 2 * b + c;
    if (d < 0) index = first + (0.5 * (a - c)) / d;
  }
  return { index, snr, heard: snr >= HEARD_SNR };
}

/**
 * Looks for one probe in a recording.
 * @param {Float32Array} rec      the recording
 * @param {object} probe          from makeProbe, at the recording's sample rate
 * @param {number} expectAt       sample position in `rec` where the probe would
 *                                start if the phone were perfectly on time
 * @param {number} beforeMs       how early the phone may be
 * @param {number} afterMs        how late it may be
 * @param {Array<[number, number]>} avoid  stretches of `rec` (from, to, in
 *                                samples) that hold a far louder sound, such as
 *                                the listening device's own probe. A probe that
 *                                would overlap one can't be told from it, so
 *                                those positions are left out.
 * @returns {{ms: number, snr: number, heard: boolean}} ms > 0 means it arrived late
 */
export function locateProbe(rec, probe, expectAt, beforeMs, afterMs, avoid = []) {
  const sampleRate = probe.sampleRate;
  const tmpl = probe.samples;
  const from = Math.max(0, Math.floor(expectAt - (beforeMs / 1000) * sampleRate));
  const to = Math.min(rec.length, Math.ceil(expectAt + (afterMs / 1000) * sampleRate) + tmpl.length);
  if (to - from <= tmpl.length) return { ms: 0, snr: 0, heard: false };
  const env = matchEnvelope(rec.subarray(from, to), tmpl);
  const open = new Uint8Array(env.length).fill(1);
  const close = (lo, hi) => open.fill(0, Math.max(0, lo), Math.max(0, Math.min(env.length, hi)));
  for (const [a, b] of avoid) close(a - tmpl.length - from, b - from);

  let first = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const found = findArrival(env, sampleRate, open);
    const at = from + found.index;
    const hit = { ms: ((at - expectAt) / sampleRate) * 1000, snr: found.snr, heard: found.heard && hasAllSweeps(rec, probe, at) };
    if (hit.heard) return hit;
    if (!first) first = hit;
    if (!found.heard) break; // nothing strong is left
    // Something strong that is not this probe (another phone's, much louder
    // than this one): look past it.
    close(Math.floor(found.index) - tmpl.length, Math.floor(found.index) + tmpl.length);
  }
  return first || { ms: 0, snr: 0, heard: false };
}

/**
 * One whole round: every turn located in the recording.
 *
 * The listening device's own probes are found first. Its speaker is right next
 * to its microphone, so they are far louder than any other phone's (on an
 * iPhone they overload the microphone), and a search that includes one finds
 * nothing else. Those stretches are left out when the other phones are looked
 * for.
 * @param {Array<{sid: string, expectAt: number, variant: number}>} turns
 * @param {string|null} ref  the listening device, if it plays too
 * @returns {Array<{sid: string, ms: number, snr: number, heard: boolean}>}
 */
export function locateRound(rec, probes, turns, ref, beforeMs, afterMs) {
  const hits = new Array(turns.length).fill(null);
  const loud = [];
  turns.forEach((turn, k) => {
    if (ref == null || turn.sid !== ref) return;
    const probe = probes[turn.variant & 1];
    const hit = locateProbe(rec, probe, turn.expectAt, beforeMs, afterMs);
    hits[k] = hit;
    // Where it is in the recording, with room for its echoes in the room.
    const at = Math.round(turn.expectAt + ((hit.heard ? hit.ms : 0) / 1000) * probe.sampleRate);
    loud.push([at - Math.round(0.005 * probe.sampleRate), at + probe.samples.length + Math.round(0.08 * probe.sampleRate)]);
  });
  turns.forEach((turn, k) => {
    if (!hits[k]) hits[k] = locateProbe(rec, probes[turn.variant & 1], turn.expectAt, beforeMs, afterMs, loud);
  });
  return turns.map((turn, k) => ({ sid: turn.sid, ...hits[k] }));
}

/**
 * A real probe contains all three sweeps. A probe that lies mostly outside the
 * search window, or another phone's pattern, can still line up one sweep and
 * make a smaller peak; this tells the two apart.
 */
function hasAllSweeps(rec, probe, at) {
  const pad = Math.round(0.0015 * probe.sampleRate);
  let lo = Infinity;
  let hi = 0;
  for (const part of probe.parts) {
    const from = Math.round(at) + part.at - pad;
    const to = from + part.samples.length + 2 * pad;
    if (from < 0 || to > rec.length) return false;
    const env = matchEnvelope(rec.subarray(from, to), part.samples);
    let peak = 0;
    for (const v of env) if (v > peak) peak = v;
    lo = Math.min(lo, peak);
    hi = Math.max(hi, peak);
  }
  return hi > 0 && lo >= 0.3 * hi;
}

/**
 * Turns one round of measurements into a correction for each phone.
 * @param {{sid: string, ms: number, heard: boolean, snr: number}[]} slots
 *        one entry per turn, in the order the phones played
 * @param {string|null} refSid  the listening device, if it played too (first and last turn)
 * @returns {{rows: {sid, delta, heard, snr}[], ref: string, drift: number|null}}
 *        delta > 0: that phone sounds late and must play that many ms earlier
 */
export function solveRound(slots, refSid) {
  const refTurns = slots.map((s, k) => ({ ...s, k })).filter((s) => s.sid === refSid && s.heard);
  let refAt = null; // the reference's lateness at turn k
  let drift = null;
  if (refTurns.length >= 2) {
    const a = refTurns[0];
    const b = refTurns.at(-1);
    drift = b.ms - a.ms;
    // The microphone and speaker of the listening device can drift apart by a
    // hair over the round; follow that drift in a straight line.
    refAt = (k) => a.ms + ((b.ms - a.ms) * (k - a.k)) / (b.k - a.k);
  } else if (refTurns.length === 1) {
    refAt = () => refTurns[0].ms;
  }
  const others = slots.filter((s) => s.sid !== refSid);
  let ref = 'listener';
  if (!refAt) {
    // The listener stayed silent (or couldn't hear itself): line everyone up
    // on the middle phone instead.
    const mid = median(others.filter((s) => s.heard).map((s) => s.ms));
    refAt = () => mid;
    ref = 'middle';
  }
  const rows = [];
  slots.forEach((s, k) => {
    if (s.sid === refSid) return;
    rows.push({ sid: s.sid, delta: s.heard ? s.ms - refAt(k) : null, heard: s.heard, snr: s.snr });
  });
  if (refSid != null && slots.some((s) => s.sid === refSid)) {
    rows.push({ sid: refSid, delta: ref === 'listener' ? 0 : null, heard: ref === 'listener', snr: refTurns[0]?.snr ?? 0 });
  }
  return { rows, ref, drift };
}

// ----------------------------------------------------------- The microphone

/** Can this page listen? Needs a microphone, a secure page and audio worklets. */
export function canListen() {
  return !!(
    typeof navigator !== 'undefined' &&
    navigator.mediaDevices &&
    navigator.mediaDevices.getUserMedia &&
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof AudioWorkletNode !== 'undefined'
  );
}

/**
 * Records the microphone on the same sample timeline as the page's playback,
 * so a moment in the recording can be compared with a moment on the schedule.
 */
export class Ear {
  constructor(ctx) {
    this.ctx = ctx;
    this.stream = null;
    this.node = null;
    this.chunks = [];
    this.recording = false;
  }

  /** Asks for the microphone. Rejects if the person says no. */
  async open() {
    // Plain, unprocessed sound: echo cancelling would erase this device's own probe.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      video: false,
    });
    if (!Ear.ready.has(this.ctx)) {
      await this.ctx.audioWorklet.addModule('/ear-worklet.js');
      Ear.ready.add(this.ctx);
    }
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'ear-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.node.port.onmessage = (e) => {
      if (this.recording) this.chunks.push(e.data);
    };
    this.src.connect(this.node);
    this.node.connect(this.sink);
    this.sink.connect(this.ctx.destination);
  }

  start() {
    this.chunks = [];
    this.recording = true;
  }

  /** Stops and returns the recording: samples, plus the audio frame of the first one. */
  take() {
    this.recording = false;
    const chunks = this.chunks;
    this.chunks = [];
    if (!chunks.length) return { startFrame: 0, samples: new Float32Array(0) };
    const startFrame = chunks[0].frame;
    const last = chunks.at(-1);
    const samples = new Float32Array(last.frame + last.samples.length - startFrame);
    for (const c of chunks) samples.set(c.samples, c.frame - startFrame);
    return { startFrame, samples };
  }

  close() {
    this.recording = false;
    try {
      this.node.port.onmessage = null;
      this.src.disconnect();
      this.node.disconnect();
      this.sink.disconnect();
    } catch {}
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }
}
Ear.ready = new WeakSet();
