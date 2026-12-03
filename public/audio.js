// Joint Speaker — audio engine.
//
// How phones stay in sync:
//  1. Clock: every device measures its offset to the server clock with
//     NTP-style pings and keeps the fastest (most trustworthy) samples.
//  2. Scheduler: every piece of audio carries the server time it should be
//     *heard*. Each device converts that to its own AudioContext time
//     (accounting for its speaker latency) and schedules it there.
//  3. Drift: device audio clocks run a hair fast or slow. The scheduler
//     measures how far its queue has drifted from the ideal timeline and
//     nudges playback speed by up to ±0.3% (inaudible) to pull back in line.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const LIVE_HEADER_BYTES = 24;
/** Sound must be queued at least this far ahead (seconds) or it's dropped. */
const SCHEDULE_MARGIN = 0.02;

/**
 * The party's delay at server time T, from the shared plan (see planDelay in
 * hub.cjs): { v: delay in ms, slope: how fast it is changing, ms per ms }.
 */
export function planAt(plan, T, fallback) {
  const points = plan && plan.points;
  if (!points || !points.length) return { v: fallback, slope: 0 };
  if (T <= points[0].at) return { v: points[0].v, slope: 0 };
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (T <= b.at) {
      if (b.at <= a.at) return { v: b.v, slope: 0 };
      const slope = (b.v - a.v) / (b.at - a.at);
      return { v: a.v + slope * (T - a.at), slope };
    }
  }
  return { v: points[points.length - 1].v, slope: 0 };
}

// ------------------------------------------------------------------- Clock

export class Clock {
  constructor() {
    this.samples = [];
    this.offset = null; // server ms − local performance.now() ms
    this.rtt = null;
  }

  get synced() {
    return this.offset !== null && this.samples.length >= 3;
  }

  now() {
    return performance.now() + (this.offset ?? 0);
  }

  toLocal(serverMs) {
    return serverMs - (this.offset ?? 0);
  }

  addSample(t0, serverTs) {
    const t1 = performance.now();
    const rtt = t1 - t0;
    if (!(rtt >= 0 && rtt < 5000)) return;
    this.samples.push({ rtt, off: serverTs - (t0 + t1) / 2, at: t1 });
    const cutoff = t1 - 40000;
    this.samples = this.samples.filter((s) => s.at >= cutoff).slice(-80);

    // The lowest-RTT pings had the least queuing delay, so their midpoint
    // estimate is the most accurate. Average the best quarter.
    const sorted = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const best = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 4)));
    const est = best.reduce((s, x) => s + x.off, 0) / best.length;
    this.rtt = sorted[0].rtt;
    if (this.offset === null || Math.abs(est - this.offset) > 100) this.offset = est;
    else this.offset += (est - this.offset) * 0.3;
  }
}

// --------------------------------------------------------------- Scheduler

export class Scheduler {
  constructor(ctx, clock, destination) {
    this.ctx = ctx;
    this.clock = clock;
    this.dest = destination;
    this.nudgeMs = 0; // + means this device's speaker is late, so play earlier
    this.map = null; // AudioContext seconds − local perf seconds, at the speaker
    this.nextTime = null;
    this.errEma = 0;
    this.active = new Set();
    this.stats = { resyncs: 0, drops: 0, err: 0, played: 0 };
    this._mapTimer = setInterval(() => this.updateMap(), 100);
  }

  /** Tracks the relationship between the audio clock and the page clock. */
  updateMap() {
    const ctx = this.ctx;
    const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    const fallback = ctx.currentTime - performance.now() / 1000 - lat;
    let sample = fallback;
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const s = ts.contextTime - ts.performanceTime / 1000;
        if (Math.abs(s - fallback) < 0.25) sample = s;
      }
    }
    if (this.map === null || Math.abs(sample - this.map) > 0.08) this.map = sample;
    else this.map += (sample - this.map) * 0.05;
  }

  /** AudioContext time at which a sample must be scheduled to be heard at serverMs. */
  serverToCtx(serverMs) {
    if (this.map === null) this.updateMap();
    return (this.clock.toLocal(serverMs) - this.nudgeMs) / 1000 + this.map;
  }

  /**
   * The earliest server time this device can still make heard, leaving
   * `lead` seconds to queue it. A phone that plays early to make up for a slow
   * speaker (a large timing offset) needs more warning than "now".
   */
  earliestServerMs(lead = 0.15) {
    const now = this.clock.now();
    return now + (this.ctx.currentTime + lead - this.serverToCtx(now)) * 1000;
  }

  /**
   * Queue an AudioBuffer whose first sample should be heard at serverMs.
   * `slope` is how fast the party's delay is changing right now (ms per ms):
   * the sound plays that much slower or faster, exactly as every other phone
   * does. Returns false if it arrived too late to play.
   */
  push(buffer, serverMs, slope = 0) {
    const ctx = this.ctx;
    const ideal = this.serverToCtx(serverMs);
    if (this.nextTime === null) {
      this.nextTime = ideal;
      this.errEma = 0;
    }
    let err = this.nextTime - ideal; // > 0: we're running late
    if (Math.abs(err) > 0.04) {
      this.nextTime = ideal;
      err = 0;
      this.errEma = 0;
      this.stats.resyncs++;
    }
    if (this.nextTime < ctx.currentTime + SCHEDULE_MARGIN) {
      this.nextTime = null;
      this.stats.drops++;
      return false;
    }
    this.errEma += (err - this.errEma) * 0.12;
    this.stats.err = this.errEma * 1000;
    // Follow the shared delay plan exactly, and correct roughly half of any
    // other error per second, never more than ±0.3% speed.
    const rate = (1 - slope) * (1 + clamp(this.errEma * 0.5, -0.003, 0.003));

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    src.connect(this.dest);
    src.start(this.nextTime);
    this.stats.played++;
    src.onended = () => this.active.delete(src);
    this.active.add(src);
    this.nextTime += buffer.duration / rate;
    return true;
  }

  /** Stop everything queued, at ctx time `when` (0 = right now). */
  stopAll(when = 0) {
    const at = Math.max(when, this.ctx.currentTime);
    for (const src of this.active) {
      try {
        src.stop(at);
      } catch {}
    }
    if (!when) this.active.clear();
    this.nextTime = null;
    this.errEma = 0;
  }

  /**
   * Plays one buffer so it's heard at serverMs, straight to `dest`.
   * Returns false if that moment has already passed.
   */
  playAt(buffer, serverMs, dest) {
    const when = this.serverToCtx(serverMs);
    if (when < this.ctx.currentTime + 0.01) return false;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(dest);
    src.start(when);
    return true;
  }

  /** Short clicks on every phone at the same moments — for checking sync by ear. */
  beeps(atServerMs, count, interval) {
    const ctx = this.ctx;
    for (let i = 0; i < count; i++) {
      const when = this.serverToCtx(atServerMs + i * interval);
      if (when < ctx.currentTime + 0.01) continue;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = i % 4 === 0 ? 1568 : 1046;
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(0.9, when + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.09);
      osc.connect(g).connect(this.dest);
      osc.start(when);
      osc.stop(when + 0.1);
    }
  }
}

// ------------------------------------------------------------- Loud mode
//
// A phone speaker can't get louder than its own maximum, so this doesn't
// raise the ceiling — it fills more of the room that's already there:
//   1. Cut the deep bass a small speaker can't reproduce anyway (it just
//      buzzes the case and eats headroom the rest of the mix could use).
//   2. Lift the midrange a touch, where small speakers are clearest.
//   3. Compressor: brings quiet passages up so the song sits closer to
//      the loud parts instead of swinging between the two.
//   4. A soft clipper as a safety net, so the extra gain above can never
//      turn into a harsh digital crackle.
// Dry and processed signals cross-fade over ~150ms when toggled, so
// switching Loud mode on or off mid-song never pops or clicks.

const dbToGain = (db) => 10 ** (db / 20);

/** A gentle tanh-style soft-clip curve: rounds off peaks instead of chopping them. */
function softClipCurve(amount = 1.6, steps = 1024) {
  const curve = new Float32Array(steps);
  const norm = Math.tanh(amount);
  for (let i = 0; i < steps; i++) {
    const x = (i / (steps - 1)) * 2 - 1;
    curve[i] = Math.tanh(amount * x) / norm;
  }
  return curve;
}

export class Loudness {
  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.enabled = false;

    // Dry path: plain passthrough, used whenever Loud mode is off.
    this.dry = ctx.createGain();
    this.dry.gain.value = 1;
    this.input.connect(this.dry);
    this.dry.connect(this.output);

    // Processed path.
    this.wet = ctx.createGain();
    this.wet.gain.value = 0;

    // Two cascaded highpass stages (~24 dB/octave together) so the cut is
    // real and survives the make-up gain below, instead of being gained
    // right back up. Measured: about -9 dB on a sustained 80 Hz tone.
    const highpass1 = ctx.createBiquadFilter();
    highpass1.type = 'highpass';
    highpass1.frequency.value = 180; // below this, a phone speaker mostly just rattles
    highpass1.Q.value = 0.8;
    const highpass2 = ctx.createBiquadFilter();
    highpass2.type = 'highpass';
    highpass2.frequency.value = 180;
    highpass2.Q.value = 0.8;

    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2800; // where small speakers (and ears) are most sensitive
    presence.Q.value = 0.9;
    presence.gain.value = 3;

    const preGain = ctx.createGain();
    preGain.gain.value = dbToGain(3); // gives the compressor something to squeeze

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -22;
    compressor.knee.value = 10;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.2;

    const makeup = ctx.createGain();
    makeup.gain.value = dbToGain(2);

    const limiter = ctx.createWaveShaper();
    limiter.curve = softClipCurve();
    limiter.oversample = '4x';

    this.input.connect(highpass1);
    highpass1.connect(highpass2);
    highpass2.connect(presence);
    presence.connect(preGain);
    preGain.connect(compressor);
    compressor.connect(makeup);
    makeup.connect(limiter);
    limiter.connect(this.wet);
    this.wet.connect(this.output);

    this.compressor = compressor; // exposed for a "how hard is it working" meter, if ever wanted
  }

  setEnabled(on) {
    if (on === this.enabled) return;
    this.enabled = on;
    const t = this.ctx.currentTime;
    const rampEnd = t + 0.15;
    for (const [node, target] of [
      [this.dry.gain, on ? 0 : 1],
      [this.wet.gain, on ? 1 : 0],
    ]) {
      node.cancelScheduledValues(t);
      node.setValueAtTime(node.value, t);
      node.linearRampToValueAtTime(target, rampEnd);
    }
  }
}

// -------------------------------------------------------- Live (tab audio)

export function packLive({ seq, t, sampleRate, channels, pcm }) {
  const frames = pcm.length / channels;
  const buf = new ArrayBuffer(LIVE_HEADER_BYTES + pcm.byteLength);
  const dv = new DataView(buf);
  dv.setUint8(0, 1);
  dv.setUint8(1, channels);
  dv.setUint32(4, sampleRate, true);
  dv.setUint32(8, seq >>> 0, true);
  dv.setUint32(12, frames, true);
  dv.setFloat64(16, t, true);
  new Int16Array(buf, LIVE_HEADER_BYTES).set(pcm);
  return buf;
}

export class LiveReceiver {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.delay = 1000;
    this.plan = null; // the party's shared delay plan
    this.lastSeq = null;
    this.level = 0;
    this.needs = []; // { at, ms }: per-second worst case of how much delay packets needed
  }

  reset() {
    this.lastSeq = null;
  }

  /**
   * The smallest delay (ms) that would have played every packet of the last
   * few seconds in time on this phone, or null if nothing arrived lately.
   * The server sets the party's delay from every phone's answer.
   */
  get need() {
    const now = performance.now();
    this.needs = this.needs.filter((n) => now - n.at < 6000);
    const last = this.needs.at(-1);
    if (!last || now - last.at > 2500) return null;
    return Math.max(...this.needs.map((n) => n.ms));
  }

  noteNeed(t) {
    const s = this.scheduler;
    if (s.ctx.state !== 'running' || !s.clock.synced) return;
    const ms = (s.ctx.currentTime + SCHEDULE_MARGIN - s.serverToCtx(t)) * 1000;
    const now = performance.now();
    const last = this.needs.at(-1);
    if (last && now - last.at < 1000) last.ms = Math.max(last.ms, ms);
    else this.needs.push({ at: now, ms });
  }

  handle(packet) {
    const dv = new DataView(packet);
    if (dv.getUint8(0) !== 1) return;
    const ch = dv.getUint8(1);
    const sr = dv.getUint32(4, true);
    const seq = dv.getUint32(8, true);
    const frames = dv.getUint32(12, true);
    const t = dv.getFloat64(16, true);
    const pcm = new Int16Array(packet, LIVE_HEADER_BYTES, frames * ch);

    if (this.lastSeq !== null && seq !== ((this.lastSeq + 1) >>> 0)) this.scheduler.nextTime = null;
    this.lastSeq = seq;
    this.noteNeed(t);

    const ctx = this.scheduler.ctx;
    const buf = ctx.createBuffer(ch, frames, sr);
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      for (let i = 0, j = c; i < frames; i++, j += ch) out[i] = pcm[j] / 32768;
    }
    // When is this heard? The delay itself depends on when, so ask twice.
    const first = planAt(this.plan, t + this.delay, this.delay);
    const at = planAt(this.plan, t + first.v, this.delay);
    this.scheduler.push(buf, t + at.v, at.slope);
  }
}

// ------------------------------------------------------------ File playback

const FILE_CHUNK_SECONDS = 0.1;
const FILE_LOOKAHEAD_SECONDS = 1.2;

export class FilePlayer {
  constructor(scheduler, clock) {
    this.scheduler = scheduler;
    this.clock = clock;
    this.buffer = null;
    this.trackId = null;
    this.playback = null;
    this.pos = null; // next sample index to queue
    this.timer = null;
  }

  get duration() {
    return this.buffer ? this.buffer.duration : 0;
  }

  setBuffer(id, audioBuffer) {
    this.stop();
    this.trackId = id;
    this.buffer = audioBuffer;
  }

  clear() {
    this.stop();
    this.trackId = null;
    this.buffer = null;
  }

  /** Position (seconds) in the song at a given server time. */
  positionAt(serverMs) {
    const pb = this.playback;
    if (!pb) return 0;
    if (!pb.playing) return pb.offset;
    return pb.offset + Math.max(0, serverMs - pb.startAt) / 1000;
  }

  apply(playback) {
    this.playback = playback;
    if (playback && playback.playing && this.buffer) {
      this.scheduler.stopAll();
      this.pos = null;
      if (!this.timer) this.timer = setInterval(() => this.tick(), 100);
      this.tick();
    } else {
      const when = playback && playback.pauseAt ? this.scheduler.serverToCtx(playback.pauseAt) : 0;
      this.stop(when);
    }
  }

  stop(when = 0) {
    clearInterval(this.timer);
    this.timer = null;
    this.pos = null;
    this.scheduler.stopAll(when);
  }

  /** Drop what's queued and aim again — after this device's timing changed. */
  retime() {
    this.scheduler.stopAll();
    this.pos = null;
    if (this.timer) this.tick();
  }

  tick() {
    const pb = this.playback;
    const b = this.buffer;
    const sch = this.scheduler;
    if (!pb || !pb.playing || !b || !this.clock.synced) return;
    const sr = b.sampleRate;
    if (this.pos === null) {
      const t = Math.max(pb.offset, this.positionAt(sch.earliestServerMs()));
      this.pos = Math.round(t * sr);
    }
    const chunk = Math.round(FILE_CHUNK_SECONDS * sr);
    let guard = 0;
    while (
      (sch.nextTime === null || sch.nextTime < sch.ctx.currentTime + FILE_LOOKAHEAD_SECONDS) &&
      guard++ < 30
    ) {
      if (this.pos >= b.length) break;
      const len = Math.min(chunk, b.length - this.pos);
      const piece = sch.ctx.createBuffer(b.numberOfChannels, len, sr);
      for (let c = 0; c < b.numberOfChannels; c++) {
        piece.getChannelData(c).set(b.getChannelData(c).subarray(this.pos, this.pos + len));
      }
      const serverMs = pb.startAt + (this.pos / sr - pb.offset) * 1000;
      if (!sch.push(piece, serverMs)) {
        this.pos = null; // fell behind (tab was asleep?) — re-aim at "now" next tick
        break;
      }
      this.pos += len;
    }
  }
}

// ------------------------------------------------------------ Audio unlock

let silentEl = null;

function silentWavUrl() {
  const n = 4000;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const w = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true);
  dv.setUint32(28, 16000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * iPhone sound rules for this page: 'playback' plays even in silent mode and
 * pauses other apps; 'ambient' plays quietly alongside them (Spotify);
 * 'play-and-record' also lets the microphone listen (Auto-sync).
 */
export function setSessionType(type) {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type;
  } catch {}
}

/**
 * Must be called synchronously inside a tap/click handler.
 * Creates the AudioContext and makes iPhones play even with the silent switch on.
 * With `mix`, it instead plays politely alongside other apps — used when this
 * iPhone is streaming Spotify, so the page never interrupts the music.
 */
export function unlockAudio({ mix = false } = {}) {
  setSessionType(mix ? 'ambient' : 'playback');
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  ctx.resume?.();
  const b = ctx.createBuffer(1, 1, 22050);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start(0);
  if (mix) return ctx;
  try {
    if (!silentEl) {
      silentEl = new Audio(silentWavUrl());
      silentEl.loop = true;
      silentEl.setAttribute('playsinline', '');
    }
    silentEl.play().catch(() => {});
  } catch {}
  return ctx;
}

export function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(arrayBuffer, resolve, (e) =>
      reject(e || new Error('This device cannot play that file format.'))
    );
    if (p && typeof p.catch === 'function') p.catch(() => {});
  });
}
