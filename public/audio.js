// Joint Speaker — audio engine.
//
// How phones stay in sync:
//  1. Clock: every device measures its offset to the server clock with
//     NTP-style pings, rejects high-RTT outliers, and detects sleep/wake steps.
//  2. Scheduler & PlaybackProcessor: every piece of audio carries the server
//     time it should be *heard*. Each device converts that to its own
//     AudioContext time (accounting for its speaker latency) and renders it
//     through a continuous AudioWorklet ring buffer (with AudioBufferSourceNode
//     fallback).
//  3. Drift: device audio clocks run a hair fast or slow. Playout measures how
//     far its queue has drifted from the ideal timeline and nudges speed by up
//     to ±0.3% (inaudible) to pull back in line.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const PHONE_SCHEDULE_LEAD_MS = 8;
const WORKLET_SCHEDULE_LEAD_MS = 5;
const SINGLE_GUEST_QUEUE_MIN = 0.028;
const SINGLE_GUEST_QUEUE_MAX = 0.072;
// The main-thread Safari player can receive TCP batches over 100 ms apart.
const SINGLE_WS_OPUS_QUEUE_MAX = 0.160;
export const OPUS_QUEUE_MIN = 0.024;
const FALLBACK_OPUS_QUEUE_MIN = 0.024;
const OPUS_FRAME_SECONDS = 0.010;
const OPUS_FRAME_MS = 10;
const MAX_SAFE_BUFFER_SR = 96_000;

export const LIVE_HEADER_BYTES = 24;
export const OPUS_V2_HEADER_BYTES = 16;

function freeOpusDecoder(decoder) {
  if (!decoder) return;
  try {
    if (typeof decoder.free === 'function') decoder.free();
    else if (typeof decoder.destroy === 'function') decoder.destroy();
    else if (typeof decoder[Symbol.dispose] === 'function') decoder[Symbol.dispose]();
  } catch {}
}

// ------------------------------------------------------------------- Clock

export class Clock {
  constructor() {
    this.reset();
  }

  reset() {
    this.samples = [];
    this.offset = null; // server ms − local performance.now() ms
    this.rtt = null;
    this._anchor = null;
    this._offsetRtt = Infinity;
    this._lastAt = null;
    this._stepSynced = false;
  }

  get synced() {
    return this.offset !== null && (this.samples.length >= 3 || (this._stepSynced && this.samples.length >= 1));
  }

  now() {
    return performance.now() + (this.offset ?? 0);
  }

  toLocal(serverMs) {
    return serverMs - (this.offset ?? 0);
  }

  addSample(t0, serverTs, t1 = performance.now()) {
    if (!Number.isFinite(t0) || !Number.isFinite(serverTs) || !Number.isFinite(t1)) return;
    const rtt = t1 - t0;
    if (!(rtt >= 0 && rtt < 5000)) return;
    const off = serverTs - (t0 + t1) / 2;
    const sample = { rtt, off, at: t1 };

    // Causality check: without a clock step, true offset must lie within each
    // sample's [off − rtt/2, off + rtt/2] interval (plus crystal skew margin).
    // If disjoint, the phone slept/woke or the server clock restarted — flush stale samples.
    if (this._anchor) {
      const dt = t1 - this._anchor.at;
      const causalBound = rtt / 2 + this._anchor.rtt / 2 + 15 + Math.max(0, dt) * 0.00025;
      if (dt < 0 || Math.abs(off - this._anchor.off) > causalBound) {
        if (this.synced) this._stepSynced = true;
        this.samples = [sample];
        this._anchor = sample;
        this.offset = off;
        this.rtt = rtt;
        this._offsetRtt = rtt;
        this._lastAt = t1;
        return;
      }
    }

    const cutoff = t1 - 40000;
    this.samples.push(sample);
    this.samples = this.samples.filter((s) => s.at >= cutoff).slice(-40);
    if (this.samples.length >= 3) this._stepSynced = false;

    // The lowest-RTT pings had the least queuing delay, so their midpoint
    // estimate is the most accurate. Reject high-RTT outliers from the best quarter.
    const sorted = this.samples.toSorted((a, b) => a.rtt - b.rtt);
    const minRtt = sorted[0].rtt;
    this._anchor = sorted[0];
    this.rtt = minRtt;

    const rttCap = Math.max(minRtt * 2.5, minRtt + 8);
    const quarter = Math.max(1, Math.ceil(sorted.length / 4));
    const best = sorted.slice(0, quarter).filter((s) => s.rtt <= rttCap);
    let weightSum = 0;
    let weightedOff = 0;
    let weightedRtt = 0;
    for (const s of best) {
      const w = 1 / (s.rtt + 2);
      weightSum += w;
      weightedOff += s.off * w;
      weightedRtt += s.rtt * w;
    }
    const est = weightedOff / weightSum;
    const bestRtt = weightedRtt / weightSum;

    const dtSec = this._lastAt !== null ? Math.max(0, (t1 - this._lastAt) / 1000) : 0;
    this._lastAt = t1;

    if (this.offset === null) {
      this.offset = est;
      this._offsetRtt = bestRtt;
    } else {
      const agedRtt = this._offsetRtt + dtSec * 0.5;
      if (bestRtt < agedRtt * 0.6) {
        const w = agedRtt / (agedRtt + Math.max(1, bestRtt));
        this.offset += (est - this.offset) * w;
        this._offsetRtt = bestRtt;
      } else {
        const quality = clamp(agedRtt / Math.max(1, bestRtt), 0.08, 1);
        const baseAlpha = this.samples.length <= 5 ? 0.5 : 0.3;
        const alpha = baseAlpha * quality;
        this.offset += (est - this.offset) * alpha;
        this._offsetRtt = agedRtt * (1 - alpha) + bestRtt * alpha;
      }
    }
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
    this.fadeNext = false;
    this.lastPhoneBuffer = null;
    this.errEma = 0;
    this.active = new Set();
    this._meta = new WeakMap();
    this._onStop = new Set();
    this.stats = { resyncs: 0, drops: 0, err: 0 };
    this._mapTimer = setInterval(() => this.updateMap(), 100);
    this._mapTimer.unref?.();
  }

  /** Tracks the relationship between the audio clock and the page clock. */
  updateMap() {
    const ctx = this.ctx;
    if (this.map !== null && ctx.state && ctx.state !== 'running') return;
    const baseLat = Number.isFinite(ctx.baseLatency) && ctx.baseLatency > 0 ? ctx.baseLatency : 0;
    const outLat = Number.isFinite(ctx.outputLatency) && ctx.outputLatency > 0 ? ctx.outputLatency : 0;
    const lat = outLat + baseLat;
    const nowMs = performance.now();
    const fallback = ctx.currentTime - nowMs / 1000 - lat;
    let sample = fallback;
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0 && Math.abs(nowMs - ts.performanceTime) < 500) {
        const s = ts.contextTime - ts.performanceTime / 1000;
        const maxDiff = outLat > 0 ? 0.25 : 0.6;
        if (Number.isFinite(s) && Math.abs(s - fallback) < maxDiff) sample = s;
      }
    }
    if (!Number.isFinite(sample)) return;
    if (this.map === null || Math.abs(sample - this.map) > 0.08) this.map = sample;
    else this.map += (sample - this.map) * 0.05;
  }

  /** AudioContext time at which a sample must be scheduled to be heard at serverMs. */
  serverToCtx(serverMs) {
    if (this.map === null) this.updateMap();
    return (this.clock.toLocal(serverMs) - this.nudgeMs) / 1000 + this.map;
  }

  /** Server time at which a sample scheduled at ctxTime will be heard. */
  ctxToServer(ctxTime) {
    if (this.map === null) this.updateMap();
    return (ctxTime - this.map) * 1000 + this.nudgeMs - this.clock.toLocal(0);
  }

  _trimActiveFrom(cutAt) {
    const now = this.ctx.currentTime;
    const at = Math.max(cutAt, now);
    for (const src of [...this.active]) {
      const meta = this._meta.get(src);
      if (!meta) continue;
      if (meta.start >= at - 0.0005) {
        try { src.stop?.(now); } catch {}
        try { src.disconnect?.(); } catch {}
        try { meta.gain?.disconnect?.(); } catch {}
        this.active.delete(src);
      } else if (meta.end > at + 0.0005) {
        try { src.stop?.(at); } catch {}
        meta.end = at;
      }
    }
  }

  /**
   * Queue an AudioBuffer whose first sample should be heard at serverMs.
   * Returns false if it arrived too late to play.
   */
  push(buffer, serverMs, { phone = false, gap = false, timelineRate = 1, contextDeadline, catchUp = false } = {}) {
    if (!buffer || !(buffer.duration > 0)) return false;
    const ctx = this.ctx;
    const ideal = contextDeadline ?? this.serverToCtx(serverMs);
    if (!Number.isFinite(ideal)) return false;
    const safeTimelineRate = Number.isFinite(timelineRate) && timelineRate > 0
      ? clamp(timelineRate, 0.5, 2)
      : 1;
    const tail = this.nextTime;
    const err = (tail ?? ideal) - ideal;
    const earliest = ctx.currentTime + (phone ? PHONE_SCHEDULE_LEAD_MS / 1000 : 0.02);
    // When a solo guest sheds extra buffering, the next packet may still fit
    // in full after the queued audio. Shorten the queue by playing it faster.
    const canCatchUp = catchUp && !gap && !this.fadeNext && ideal >= earliest && err > 0 && err < 0.050;
    const clockJump = !canCatchUp && Math.abs(err) > (contextDeadline === undefined ? 0.04 : 0.014);
    const resync = gap || (phone && this.fadeNext) || clockJump;
    const when = resync ? ideal : (tail ?? ideal);
    if (tail === null || resync) {
      this.errEma = 0;
      if (clockJump && !gap) this.stats.resyncs++;
    }
    this.errEma += ((resync ? 0 : err) - this.errEma) * 0.12;
    this.stats.err = this.errEma * 1000;
    // Permit up to 1% catch-up for a shrinking solo Opus queue.
    const rate = safeTimelineRate * (1 + clamp(this.errEma * 0.5, -0.003, canCatchUp ? 0.010 : 0.003));
    // Preserve the group's timestamp when recovering. Trim any samples that
    // would overlap queued audio or miss the next rendering deadline.
    const start = phone ? Math.max(when, tail ?? when, earliest) : Math.max(when, earliest);
    const offset = (start - when) * rate;
    if (offset >= buffer.duration) {
      if (!phone && (tail === null || tail <= earliest)) this.nextTime = null;
      this.fadeNext = true;
      this.stats.drops++;
      return false;
    }
    if (!phone && resync && tail !== null && start < tail) {
      // Prevent backwards clock/nudge jumps from overlapping already-scheduled buffers.
      this._trimActiveFrom(start);
    }
    const duration = (buffer.duration - offset) / rate;

    if (phone && this.lastPhoneBuffer && tail >= earliest && start - tail > 0.001) {
      this.fadeOutGap(this.lastPhoneBuffer, tail, start);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const needFade = phone
      ? (tail === null || start - tail > 0.001 || offset > 0 || resync || this.fadeNext)
      : (offset > 0 || (resync && tail !== null) || this.fadeNext);
    let gain = null;
    if (needFade && typeof ctx.createGain === 'function') {
      gain = ctx.createGain();
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(1, start + Math.min(0.003, duration / 2));
      src.connect(gain).connect(this.dest);
    } else {
      src.connect(this.dest);
    }
    src.start(start, offset);
    const end = start + duration;
    this._meta.set(src, { start, end, gain });
    src.onended = () => {
      this.active.delete(src);
      gain?.disconnect?.();
    };
    this.active.add(src);
    this.nextTime = end;
    this.lastPhoneBuffer = phone ? buffer : null;
    this.fadeNext = false;
    return true;
  }

  fadeOutGap(buffer, tail, nextStart) {
    const frames = Math.floor(Math.min(0.003, nextStart - tail) * buffer.sampleRate);
    if (frames < 2) return;
    const fade = this.ctx.createBuffer(buffer.numberOfChannels, frames, buffer.sampleRate);
    for (let c = 0; c < fade.numberOfChannels; c++) {
      const last = buffer.getChannelData(c).at(-1);
      const samples = fade.getChannelData(c);
      for (let i = 0; i < frames; i++) samples[i] = last * (1 - i / (frames - 1));
    }
    const src = this.ctx.createBufferSource();
    src.buffer = fade;
    src.connect(this.dest);
    src.start(tail);
    this._meta.set(src, { start: tail, end: tail + fade.duration, gain: null });
    src.onended = () => this.active.delete(src);
    this.active.add(src);
  }

  /** Stop everything queued, at ctx time `when` (0 = right now). */
  stopAll(when = 0) {
    const now = this.ctx.currentTime;
    const immediate = !when || !Number.isFinite(when) || when <= now;
    const at = immediate ? now : when;
    for (const src of [...this.active]) {
      const meta = this._meta.get(src);
      if (immediate || (meta && meta.start >= at)) {
        try { src.stop?.(now); } catch {}
        try { src.disconnect?.(); } catch {}
        try { meta?.gain?.disconnect?.(); } catch {}
        this.active.delete(src);
      } else {
        try { src.stop?.(at); } catch {}
        if (meta && meta.end > at) meta.end = at;
      }
    }
    if (immediate) {
      this.active.clear();
      for (const cb of this._onStop) {
        try { cb(); } catch {}
      }
    }
    this.nextTime = null;
    this.fadeNext = false;
    this.lastPhoneBuffer = null;
    this.errEma = 0;
  }

  destroy() {
    clearInterval(this._mapTimer);
    this._mapTimer = null;
    this.stopAll();
  }

  /** Short clicks on every phone at the same moments — for checking sync by ear. */
  beeps(atServerMs, count, interval) {
    const ctx = this.ctx;
    if (ctx.state !== 'running' || !(count > 0) || !(interval > 0)) return;
    for (let i = 0; i < count; i++) {
      const when = this.serverToCtx(atServerMs + i * interval);
      if (!Number.isFinite(when) || when < ctx.currentTime + 0.01) continue;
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
      this._meta.set(osc, { start: when, end: when + 0.1, gain: g });
      this.active.add(osc);
      osc.onended = () => {
        this.active.delete(osc);
        g.disconnect?.();
      };
    }
  }
}

// ------------------------------------------------ Live (PCM v1 & Opus v1/v2)

export function packLive({ seq, t, sampleRate, channels, pcm }) {
  const ch = Math.max(1, channels | 0);
  const frames = Math.floor(pcm.length / ch);
  const sampleCount = frames * ch;
  const buf = new ArrayBuffer(LIVE_HEADER_BYTES + sampleCount * 2);
  const dv = new DataView(buf);
  dv.setUint8(0, 1);
  dv.setUint8(1, ch);
  dv.setUint32(4, sampleRate >>> 0, true);
  dv.setUint32(8, seq >>> 0, true);
  dv.setUint32(12, frames >>> 0, true);
  dv.setFloat64(16, t, true);
  const slice = pcm.length === sampleCount
    ? pcm
    : (typeof pcm.subarray === 'function' ? pcm.subarray(0, sampleCount) : pcm.slice(0, sampleCount));
  new Int16Array(buf, LIVE_HEADER_BYTES, sampleCount).set(slice);
  return buf;
}

export function packOpusV2({ seq, serverTs = null, primary, redundant = null }) {
  const red = redundant ? (redundant instanceof Uint8Array ? redundant : new Uint8Array(redundant)) : new Uint8Array(0);
  const pri = primary instanceof Uint8Array ? primary : new Uint8Array(primary);
  const hasServerTs = serverTs !== null && serverTs !== undefined && Number.isFinite(serverTs);
  const buf = new ArrayBuffer(OPUS_V2_HEADER_BYTES + red.byteLength + pri.byteLength);
  const dv = new DataView(buf);
  dv.setUint8(0, 2);
  dv.setUint8(1, hasServerTs ? 1 : 0);
  dv.setUint16(2, red.byteLength, false);
  dv.setUint32(4, seq >>> 0, false);
  dv.setFloat64(8, hasServerTs ? serverTs : 0, false);
  const out = new Uint8Array(buf);
  if (red.byteLength) out.set(red, OPUS_V2_HEADER_BYTES);
  out.set(pri, OPUS_V2_HEADER_BYTES + red.byteLength);
  return buf;
}

function asDataView(packet) {
  if (packet instanceof ArrayBuffer) return new DataView(packet);
  if (ArrayBuffer.isView(packet)) return new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  return null;
}

export function parseOpusPacket(packet) {
  const dv = asDataView(packet);
  if (!dv || dv.byteLength < 7) return null;
  const b0 = dv.getUint8(0);
  const b1 = dv.getUint8(1);
  if (
    b0 === 2 &&
    (b1 === 0 || b1 === 1) &&
    dv.byteLength >= 17 &&
    OPUS_V2_HEADER_BYTES + dv.getUint16(2, false) < dv.byteLength &&
    (b1 === 0 || Number.isFinite(dv.getFloat64(8, false)))
  ) {
    const redundantLength = dv.getUint16(2, false);
    const seq = dv.getUint32(4, false);
    const serverTs = (b1 & 1) !== 0 ? dv.getFloat64(8, false) : null;
    const curOffset = OPUS_V2_HEADER_BYTES + redundantLength;
    return {
      version: 2,
      seq,
      serverTs,
      redBytes: redundantLength
        ? new Uint8Array(dv.buffer, dv.byteOffset + OPUS_V2_HEADER_BYTES, redundantLength)
        : null,
      curBytes: new Uint8Array(dv.buffer, dv.byteOffset + curOffset, dv.byteLength - curOffset),
    };
  }
  const seq = dv.getUint32(0, false);
  const redundantLength = dv.getUint16(4, false);
  const curOffset = 6 + redundantLength;
  if (curOffset >= dv.byteLength) return null;
  return {
    version: 1,
    seq,
    serverTs: null,
    redBytes: redundantLength ? new Uint8Array(dv.buffer, dv.byteOffset + 6, redundantLength) : null,
    curBytes: new Uint8Array(dv.buffer, dv.byteOffset + curOffset, dv.byteLength - curOffset),
  };
}

export class LiveReceiver {
  constructor(scheduler, options = {}) {
    this.scheduler = scheduler;
    this.delay = 140;
    this.phone = false;
    this.single = false;
    this.ramp = null;
    this.leadSamples = [];
    this.level = 0;
    this.silent = true;
    this.onFeedback = options.onFeedback ?? null;
    this._loadOpus = options.loadOpus ?? (() => import('/vendor/opus/index.js').catch(() => import('libopus-wasm')));
    this.worklet = null;
    this._workletPool = [];
    this._wsDecoder = null;
    this._wsDecoderPromise = null;
    this._wsPending = [];
    this._wsGen = 0;
    this.scheduler._onStop?.add(() => {
      this.worklet?.port?.postMessage?.({ type: 'reset' });
    });
    this.reset();
  }

  attachWorklet(workletNode) {
    if (this.worklet === workletNode) return;
    if (this.worklet?.port) {
      this.worklet.port.onmessage = null;
    }
    this.worklet = workletNode || null;
    this._workletPool.length = 0;
    if (this.worklet?.port) {
      this.worklet.port.onmessage = (e) => {
        const msg = e && e.data;
        if (!msg) return;
        if (msg.type === 'recycle' && msg.buffer instanceof ArrayBuffer && this._workletPool.length < 16) {
          this._workletPool.push(msg.buffer);
        } else if (msg.type === 'stats') {
          this.scheduler.stats.err = msg.err;
          this.scheduler.stats.resyncs = msg.resyncs;
          this.scheduler.stats.drops = msg.drops;
        }
      };
    }
  }

  _leadMs() {
    return this.worklet ? WORKLET_SCHEDULE_LEAD_MS : PHONE_SCHEDULE_LEAD_MS;
  }

  _opusQueueMin() {
    return this.worklet ? OPUS_QUEUE_MIN : FALLBACK_OPUS_QUEUE_MIN;
  }

  reset() {
    this.lastSeq = null;
    this.lastPlayout = null;
    this._mode = null;
    this._opusWrap16 = false;
    this._opusCaptureMs = null;
    this.leadSamples.length = 0;
    this.lastPacketAt = -Infinity;
    this.singleFloor = null;
    this.singleArrival = null;
    this.singleCapture = null;
    this.singleMiss = null;
    this.singleJitter = [];
    this.singleJitterBudget = 0;
    this.singleLead = SINGLE_GUEST_QUEUE_MIN;
    this.singleAdjustAt = 0;
    this.singleRecoveryUntil = 0;
    this.singleDrops = 0;
    this.level = 0;
    this.silent = true;
    this._wsPending?.splice(0);
    this.worklet?.port?.postMessage?.({ type: 'reset' });
  }

  destroy() {
    this._wsGen++;
    this._wsPending.length = 0;
    const decoder = this._wsDecoder;
    this._wsDecoder = null;
    this._wsDecoderPromise = null;
    freeOpusDecoder(decoder);
    if (this.worklet) {
      const node = this.worklet;
      this.worklet = null;
      try {
        if (node.port) {
          node.port.onmessage = null;
          node.port.postMessage({ type: 'stop' });
        }
      } catch {}
      try { node.disconnect?.(); } catch {}
    }
    this._workletPool.length = 0;
  }

  _acquireFloatBuffer(sampleCount) {
    const byteLen = sampleCount * 4;
    for (let i = this._workletPool.length - 1; i >= 0; i--) {
      if (this._workletPool[i].byteLength === byteLen) {
        const [buf] = this._workletPool.splice(i, 1);
        return new Float32Array(buf);
      }
    }
    return new Float32Array(sampleCount);
  }

  _pushWorkletFloat(pcm, channels, sampleRate, targetCtxTime, { gap = false, timelineRate = 1, tight = false } = {}) {
    if (!this.worklet?.port || !pcm || !pcm.length) return;
    const copy = this._acquireFloatBuffer(pcm.length);
    copy.set(pcm);
    const ab = copy.buffer;
    this.worklet.port.postMessage({
      type: 'push',
      pcm: ab,
      channels,
      sampleRate,
      targetCtxTime,
      timelineRate,
      gap,
      tight,
    }, [ab]);
  }

  _pushWorkletInt16(pcm, channels, sampleRate, targetCtxTime, { gap = false, timelineRate = 1, tight = false } = {}) {
    if (!this.worklet?.port || !pcm || !pcm.length) return;
    const out = this._acquireFloatBuffer(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    const ab = out.buffer;
    this.worklet.port.postMessage({
      type: 'push',
      pcm: ab,
      channels,
      sampleRate,
      targetCtxTime,
      timelineRate,
      gap,
      tight,
    }, [ab]);
  }

  _meterFloat(pcm) {
    const n = pcm.length;
    if (!n) return;
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm[i];
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
    }
    const rms = clamp(Math.sqrt(sum / n), 0, 1);
    this.level = rms > this.level ? rms : this.level * 0.85;
    this.silent = peak < 0.001 && this.level < 0.002;
  }

  _meterInt16(pcm) {
    const n = pcm.length;
    if (!n) return;
    let sum = 0;
    let peak = 0;
    const step = n > 1024 ? 2 : 1;
    let count = 0;
    for (let i = 0; i < n; i += step) {
      const v = pcm[i] / 32768;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
      count++;
    }
    const rms = clamp(Math.sqrt(sum / count), 0, 1);
    this.level = rms > this.level ? rms : this.level * 0.85;
    this.silent = peak < 0.001 && this.level < 0.002;
  }

  delayAt(captureMs) {
    if (!this.ramp || !(this.ramp.duration > 0)) return this.delay;
    const { from, at, duration } = this.ramp;
    const progress = clamp((captureMs - at) / duration, 0, 1);
    return from + (this.delay - from) * progress;
  }

  requiredLead() {
    if (this.single || this.scheduler.ctx.state !== 'running' || this.leadSamples.length < 12 ||
      performance.now() - this.lastPacketAt > 1500) return null;
    const sorted = this.leadSamples.toSorted((a, b) => a - b);
    return Math.max(0, Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]));
  }

  singleDeadline(captureMs, duration, minLead = SINGLE_GUEST_QUEUE_MIN) {
    const now = this.scheduler.ctx.currentTime;
    const capture = captureMs / 1000;
    const observed = now - capture;
    const elapsed = this.singleArrival == null ? Infinity : now - this.singleArrival;
    if (this.singleFloor == null || elapsed > 0.5 ||
      capture < this.singleCapture || capture - this.singleCapture > 0.2) {
      this.singleLead = minLead;
      this.singleAdjustAt = now;
      this.singlePeakUntil = now;
      this.singleRecoveryUntil = 0;
      this.singleDrops = this.scheduler.stats?.drops ?? 0;
      this.singleFloor = observed;
      this.singleMiss = null;
      this.singleJitter.length = 0;
      this.singleJitterBudget = 0;
    } else {
      // Use the fastest arrivals as the reference. A burst must not build a queue.
      this.singleFloor = Math.min(observed, this.singleFloor + elapsed * 0.004);
    }
    // A missed render deadline is direct evidence the reduced buffer was too small.
    const drops = this.scheduler.stats?.drops ?? 0;
    if (drops > this.singleDrops && this.singleLead < minLead) {
      this.singleLead = minLead;
      this.singleAdjustAt = now;
      this.singleRecoveryUntil = now + 2;
    }
    this.singleDrops = drops;
    this.singleArrival = now;
    this.singleCapture = capture;

    const httpOpus = this.phone && this.single && this._mode === 'opus' && !this.worklet;
    const maxLead = httpOpus ? SINGLE_WS_OPUS_QUEUE_MAX : SINGLE_GUEST_QUEUE_MAX;
    const jitterNow = observed - this.singleFloor;
    // Ordered WebSocket delivery can hold several packets behind one late one.
    // Protect that packet immediately, and keep its margin across quiet intervals
    // longer than the percentile window. Skip obsolete bursts beyond our cap.
    if (httpOpus &&
        jitterNow + this._leadMs() / 1000 >= this.singleLead - 0.005 &&
        jitterNow <= maxLead) {
      this.singleLead = Math.max(this.singleLead, Math.min(jitterNow + 0.012, maxLead));
      this.singleJitterBudget = Math.max(this.singleJitterBudget, jitterNow);
      this.singlePeakUntil = now + 1.5;
    }
    this.singleJitter.push(jitterNow);
    if (this.singleJitter.length > 72) this.singleJitter.shift();
    if (this.singleJitter.length >= 24 && now >= this.singleAdjustAt) {
      const sorted = this.singleJitter.toSorted((a, b) => a - b);
      // Preserve headroom for recurring late packets, even if most arrive on time.
      // Use the full history before responding to the tail so one stalled burst
      // during startup does not inflate the queue.
      const percentile = sorted.length === 72 ? 0.95 : 0.85;
      const jitter = sorted[Math.floor(sorted.length * percentile)];
      this.singleJitterBudget = now < this.singlePeakUntil ? Math.max(this.singleJitterBudget, jitter) : jitter;
      // Start conservatively. Once a full window is available, automatically
      // reclaim unused buffering on a stable solo phone stream. A nonzero
      // manual calibration keeps its original reference and behavior.
      const automatic = this.phone && this.single && !this.scheduler.nudgeMs && sorted.length === 72 && now >= this.singleRecoveryUntil;
      const floor = automatic ? Math.min(minLead, 0.012) : minLead;
      const target = clamp(jitter + 0.012, floor, maxLead);
      if (target > this.singleLead + 0.004) {
        this.singleLead = target;
        this.singleAdjustAt = now + 0.25;
      } else if (this.singleJitter.length === 72 && now >= this.singlePeakUntil && target < this.singleLead) {
        this.singleLead = Math.max(target, this.singleLead - 0.001);
        this.singleAdjustAt = now + (automatic ? 0.1 : 0.5);
      }
    }

    // Calibration can use spare lead, while reserving the observed jitter and render margin.
    const headroom = Math.max(0, this.singleLead - this.singleJitterBudget - 0.012);
    const nudge = this.phone && this.single ? Math.min((this.scheduler.nudgeMs ?? 0) / 1000, headroom) : 0;
    const deadline = capture + this.singleFloor + this.singleLead - nudge;
    if (deadline + duration <= now + this._leadMs() / 1000) {
      this.singleMiss ??= now;
      if (now - this.singleMiss >= 0.055) {
        this.singleFloor = observed;
        this.singleMiss = null;
        this.singleJitter.length = 0;
        this.singleJitterBudget = 0;
        return now + this.singleLead - Math.min(0, nudge);
      }
    } else {
      this.singleMiss = null;
    }
    return deadline;
  }

  _recordLeadSample(serverCaptureMs) {
    if (!this.phone || this.single) return false;
    const receivedAt = performance.now();
    if (receivedAt - this.lastPacketAt > 1500) this.leadSamples.length = 0;
    this.lastPacketAt = receivedAt;
    const age = (this.scheduler.ctx.currentTime - this.scheduler.serverToCtx(serverCaptureMs)) * 1000;
    this.leadSamples.push(age + this._leadMs());
    if (this.leadSamples.length > 100) this.leadSamples.shift();
    return this.leadSamples.length === 12;
  }

  _frameDeadlineForServerTs(captureMs) {
    const delay = this.delayAt(captureMs);
    const span = OPUS_FRAME_MS + this.delayAt(captureMs + OPUS_FRAME_MS) - delay;
    const timelineRate = span > 0 ? clamp(OPUS_FRAME_MS / span, 0.5, 2) : 1;
    const serverHearMs = captureMs + delay;
    return {
      serverHearMs,
      ctxDeadline: this.scheduler.serverToCtx(serverHearMs),
      timelineRate,
    };
  }

  prepareWsOpus() {
    const gen = this._wsGen;
    this._wsDecoderPromise ??= (async () => {
      const mod = await this._loadOpus();
      const decoder = await mod.createDecoder({ sampleRate: 48_000, channels: 2 });
      if (this._wsGen !== gen) {
        freeOpusDecoder(decoder);
        return null;
      }
      this._wsDecoder = decoder;
      return decoder;
    })().catch((err) => {
      if (this._wsGen === gen) this._wsDecoderPromise = null;
      throw err;
    });
    return this._wsDecoderPromise;
  }

  handleWsOpus(packet) {
    if (this.scheduler.ctx.state !== 'running') return false;
    if (this._wsDecoder) {
      return this.handleOpus(packet, this._wsDecoder);
    }
    const dv = asDataView(packet);
    if (!dv || dv.byteLength < 7) return false;
    const copy = dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength);
    this._wsPending.push(copy);
    if (this._wsPending.length > 8) this._wsPending.shift();

    const gen = this._wsGen;
    return this.prepareWsOpus().then((decoder) => {
      if (!decoder || this._wsGen !== gen || this.scheduler.ctx.state !== 'running') return false;
      const queued = this._wsPending.splice(0);
      let anyFeedback = false;
      for (const pkt of queued) {
        if (this.handleOpus(pkt, decoder)) anyFeedback = true;
      }
      return anyFeedback;
    }).catch(() => false);
  }

  handleOpus(packet, decoder) {
    const ctx = this.scheduler.ctx;
    if (!decoder || ctx.state !== 'running') return false;
    const parsed = parseOpusPacket(packet);
    if (!parsed) return false;

    const multiShared = !this.single && parsed.serverTs !== null;
    if (multiShared && this.scheduler.clock?.synced === false) return false;

    if (this._mode && this._mode !== 'opus') this.reset();
    this._mode = 'opus';

    const { seq, serverTs, redBytes, curBytes } = parsed;

    let advance = 1;
    if (this.lastSeq !== null) {
      if (this._opusWrap16 && seq <= 0xFFFF && this.lastSeq <= 0xFFFF) {
        const delta16 = ((seq - this.lastSeq) << 16) >> 16;
        if (delta16 <= 0) return false;
        advance = delta16;
      } else {
        const delta32 = (seq - this.lastSeq) >>> 0;
        if (delta32 === 0) return false;
        if (delta32 >= 0x80000000) {
          // Support 16-bit sequence number wrap-around (65535 -> 0) without breaking 32-bit counters.
          const delta16 = (seq - this.lastSeq) & 0xFFFF;
          if (this.lastSeq <= 0xFFFF && seq < 0x0400 && delta16 > 0 && delta16 < 0x0400) {
            this._opusWrap16 = true;
            advance = delta16;
          } else {
            return false;
          }
        } else {
          if (seq > 0xFFFF) this._opusWrap16 = false;
          advance = delta32;
        }
      }
    }
    this.lastSeq = seq;

    const missing = advance - 1;
    const leadSec = this._leadMs() / 1000;
    let firstFeedback = false;
    let primaryWhen;
    let primaryServerHearMs = 0;
    let primaryRate = 1;
    let newGap = false;

    if (multiShared) {
      firstFeedback = this._recordLeadSample(serverTs);
      const plan = this._frameDeadlineForServerTs(serverTs);
      primaryWhen = plan.ctxDeadline;
      primaryServerHearMs = plan.serverHearMs;
      primaryRate = plan.timelineRate;
    } else {
      const previousLead = this.singleLead;
      this._opusCaptureMs = this._opusCaptureMs === null ? 0 : this._opusCaptureMs + advance * OPUS_FRAME_MS;
      primaryWhen = this.singleDeadline(this._opusCaptureMs, OPUS_FRAME_SECONDS, this._opusQueueMin());
      newGap = this.singleLead > previousLead;
    }

    const queueDecodedFrame = (pcm, offsetFrames, gapFlag) => {
      if (multiShared) {
        const frameTs = serverTs - offsetFrames * OPUS_FRAME_MS;
        const plan = offsetFrames === 0
          ? { serverHearMs: primaryServerHearMs, ctxDeadline: primaryWhen, timelineRate: primaryRate }
          : this._frameDeadlineForServerTs(frameTs);
        this.queueOpus(pcm, plan.ctxDeadline, gapFlag, decoder, {
          serverHearMs: plan.serverHearMs,
          timelineRate: plan.timelineRate,
          sharedClock: true,
        });
      } else {
        const when = primaryWhen - offsetFrames * OPUS_FRAME_SECONDS;
        const start = this.queueOpus(pcm, when, gapFlag, decoder);
        if (offsetFrames === 0 && Number.isFinite(start) && Number.isFinite(serverTs)) {
          this.lastPlayout = { start, captureMs: serverTs };
        }
      }
    };

    let recoveredPrev = false;
    if (missing > 0 && missing <= 3) {
      for (let i = missing; i > 0; i--) {
        let pcm = null;
        if (i === 1 && redBytes) {
          try {
            pcm = decoder.decodeFloat(redBytes);
          } catch {
            pcm = null;
          }
        }
        if (!pcm) {
          try {
            pcm = decoder.decodePacketLossFloat(480);
          } catch {
            pcm = null;
          }
        }
        if (pcm) queueDecodedFrame(pcm, i, newGap && i === missing);
      }
    } else if (missing > 3 && redBytes) {
      // Decode RED (frame N-1) even on larger burst losses to prime Opus predictor state
      // and recover frame N-1 whenever it is still ahead of the scheduling lead.
      try {
        const redPcm = decoder.decodeFloat(redBytes);
        const redWhen = primaryWhen - OPUS_FRAME_SECONDS;
        if (redPcm && redWhen + OPUS_FRAME_SECONDS > ctx.currentTime + leadSec) {
          queueDecodedFrame(redPcm, 1, true);
          recoveredPrev = true;
        }
      } catch {}
    }

    let decoded = null;
    try {
      decoded = decoder.decodeFloat(curBytes);
    } catch {
      try {
        decoded = decoder.decodePacketLossFloat(480);
      } catch {}
    }
    if (decoded) {
      this._meterFloat(decoded);
      queueDecodedFrame(
        decoded,
        0,
        (missing > 3 && !recoveredPrev) || (missing === 0 && newGap),
      );
    }
    if (firstFeedback) this.onFeedback?.();
    return firstFeedback;
  }

  queueOpus(pcm, when, gap, decoder, { serverHearMs = 0, timelineRate = 1, sharedClock = false } = {}) {
    const channels = decoder?.channels || 2;
    const sampleRate = decoder?.sampleRate || 48_000;
    if (!pcm || pcm.length < channels || pcm.length % channels !== 0) return;

    if (this.worklet) {
      this._pushWorkletFloat(pcm, channels, sampleRate, when, {
        gap,
        timelineRate,
        tight: !sharedClock,
      });
      return when;
    }

    const frames = pcm.length / channels;
    const buffer = this.scheduler.ctx.createBuffer(channels, frames, sampleRate);
    for (let channel = 0; channel < channels; channel++) {
      const out = buffer.getChannelData(channel);
      for (let i = 0; i < frames; i++) out[i] = pcm[i * channels + channel];
    }
    if (sharedClock) {
      this.scheduler.push(buffer, serverHearMs, { phone: true, gap, timelineRate });
    } else {
      if (this.scheduler.push(buffer, 0, { phone: true, contextDeadline: when, gap, timelineRate, catchUp: this.single })) {
        // The media timestamp of the first sample, including a trimmed prefix.
        return this.scheduler.nextTime - buffer.duration;
      }
    }
  }

  _createPcmBuffer(ctx, ch, frames, sr, pcm) {
    try {
      const buf = ctx.createBuffer(ch, frames, sr);
      for (let c = 0; c < ch; c++) {
        const out = buf.getChannelData(c);
        for (let i = 0, j = c; i < frames; i++, j += ch) out[i] = pcm[j] / 32768;
      }
      return buf;
    } catch {
      // Safari/WebKit rejects sample rates > 96 kHz; downsample cleanly to fit hardware limits.
      const factor = Math.max(2, Math.ceil(sr / MAX_SAFE_BUFFER_SR));
      const outSr = Math.max(8000, Math.round(sr / factor));
      const outFrames = Math.max(1, Math.floor(frames / factor));
      const buf = ctx.createBuffer(ch, outFrames, outSr);
      for (let c = 0; c < ch; c++) {
        const out = buf.getChannelData(c);
        for (let i = 0; i < outFrames; i++) {
          let acc = 0;
          const base = i * factor * ch + c;
          for (let k = 0; k < factor; k++) acc += pcm[base + k * ch];
          out[i] = acc / (factor * 32768);
        }
      }
      return buf;
    }
  }

  handle(packet) {
    const ctx = this.scheduler.ctx;
    if (ctx.state !== 'running') return false;
    const dv = asDataView(packet);
    if (!dv || dv.byteLength < LIVE_HEADER_BYTES) return false;
    if (dv.getUint8(0) !== 1) return false;
    const ch = dv.getUint8(1);
    const sr = dv.getUint32(4, true);
    const seq = dv.getUint32(8, true);
    const frames = dv.getUint32(12, true);
    const t = dv.getFloat64(16, true);
    if (ch < 1 || ch > 2 || sr < 8000 || sr > 384000 || !frames ||
      !Number.isFinite(t) || dv.byteLength !== LIVE_HEADER_BYTES + frames * ch * 2) return false;

    if (this._mode && this._mode !== 'pcm') this.reset();
    this._mode = 'pcm';

    let pcm;
    if ((dv.byteOffset + LIVE_HEADER_BYTES) % 2 === 0) {
      pcm = new Int16Array(dv.buffer, dv.byteOffset + LIVE_HEADER_BYTES, frames * ch);
    } else {
      const aligned = dv.buffer.slice(dv.byteOffset + LIVE_HEADER_BYTES, dv.byteOffset + dv.byteLength);
      pcm = new Int16Array(aligned);
    }
    this._meterInt16(pcm);

    const expectedNext = this.lastSeq === null ? seq : (this.lastSeq + 1) >>> 0;
    const wrapped16 = this.lastSeq === 0xFFFF && seq === 0;
    const gap = this.lastSeq !== null && seq !== expectedNext && !wrapped16;
    if (gap && !this.phone) this.scheduler.nextTime = null;
    this.lastSeq = seq;

    const firstFeedback = this._recordLeadSample(t);
    const packetMs = frames * 1000 / sr;
    const delay = this.delayAt(t);
    const span = packetMs + this.delayAt(t + packetMs) - delay;
    const previousLead = this.singleLead;
    const durationSec = frames / sr;
    const contextDeadline = this.single ? this.singleDeadline(t, durationSec) : undefined;
    const timelineRate = this.single ? 1 : (span > 0 ? clamp(packetMs / span, 0.5, 2) : 1);
    const gapFlag = this.phone ? (gap || this.singleLead > previousLead) : gap;

    if (this.worklet) {
      const targetCtxTime = contextDeadline ?? this.scheduler.serverToCtx(t + delay);
      this._pushWorkletInt16(pcm, ch, sr, targetCtxTime, {
        gap: gapFlag,
        timelineRate,
        tight: this.single,
      });
    } else {
      const buf = this._createPcmBuffer(ctx, ch, frames, sr, pcm);
      this.scheduler.push(buf, t + delay, {
        phone: this.phone,
        gap: this.phone && gapFlag,
        contextDeadline,
        timelineRate,
      });
    }
    if (firstFeedback) this.onFeedback?.();
    return firstFeedback;
  }
}

// ------------------------------------------------------------ File playback

const FILE_CHUNK_SECONDS = 0.1;
const FILE_LOOKAHEAD_SECONDS = 2.0;

export class FilePlayer {
  constructor(scheduler, clock) {
    this.scheduler = scheduler;
    this.clock = clock;
    this.buffer = null;
    this.trackId = null;
    this.playback = null;
    this.pos = null; // next sample index to queue
    this.timer = null;
    this._lastNudge = 0;
    this._pendingNudge = 0;
    this._nudgeDirtyAt = 0;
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
    const base = Number.isFinite(pb.offset) ? Math.max(0, pb.offset) : 0;
    if (!pb.playing || !Number.isFinite(serverMs) || !Number.isFinite(pb.startAt)) return base;
    return base + Math.max(0, serverMs - pb.startAt) / 1000;
  }

  apply(playback) {
    this.playback = playback;
    if (playback && playback.playing && this.buffer) {
      this.scheduler.stopAll();
      this.pos = null;
      this._nudgeDirtyAt = 0;
      if (!this.timer) {
        this.timer = setInterval(() => this.tick(), 100);
        this.timer.unref?.();
      }
      this.tick();
    } else {
      const rawWhen = playback && playback.pauseAt && this.clock.synced
        ? this.scheduler.serverToCtx(playback.pauseAt)
        : 0;
      const when = rawWhen > this.scheduler.ctx.currentTime + 2 ? 0 : rawWhen;
      this.stop(when);
    }
  }

  stop(when = 0) {
    clearInterval(this.timer);
    this.timer = null;
    this.pos = null;
    this._nudgeDirtyAt = 0;
    this.scheduler.stopAll(when);
  }

  tick() {
    const pb = this.playback;
    const b = this.buffer;
    const sch = this.scheduler;
    if (!pb || !pb.playing || !b || !this.clock.synced || sch.ctx.state !== 'running') return;

    // Re-anchor cleanly once user finishes adjusting the Timing slider.
    if (this.pos !== null && sch.nudgeMs !== this._lastNudge) {
      if (this._nudgeDirtyAt === 0 || this._pendingNudge !== sch.nudgeMs) {
        this._pendingNudge = sch.nudgeMs;
        this._nudgeDirtyAt = performance.now();
      } else if (performance.now() - this._nudgeDirtyAt >= 120) {
        this._lastNudge = sch.nudgeMs;
        this._nudgeDirtyAt = 0;
        sch.stopAll();
        this.pos = null;
      }
    }

    const sr = b.sampleRate;
    const aimAtLiveEdge = () => {
      this._lastNudge = sch.nudgeMs;
      this._nudgeDirtyAt = 0;
      const earliestServerMs = sch.ctxToServer(sch.ctx.currentTime + 0.08);
      const t = Math.max(0, pb.offset || 0, this.positionAt(earliestServerMs));
      this.pos = Math.max(0, Math.round(t * sr));
    };

    if (this.pos === null) aimAtLiveEdge();

    const chunk = Math.max(1, Math.round(FILE_CHUNK_SECONDS * sr));
    let guard = 0;
    let retried = false;
    while (
      (sch.nextTime === null || sch.nextTime < sch.ctx.currentTime + FILE_LOOKAHEAD_SECONDS) &&
      guard++ < 40
    ) {
      if (this.pos >= b.length) break;
      const len = Math.min(chunk, b.length - this.pos);
      const piece = sch.ctx.createBuffer(b.numberOfChannels, len, sr);
      for (let c = 0; c < b.numberOfChannels; c++) {
        piece.getChannelData(c).set(b.getChannelData(c).subarray(this.pos, this.pos + len));
      }
      const serverMs = pb.startAt + (this.pos / sr - pb.offset) * 1000;
      if (!sch.push(piece, serverMs)) {
        if (!retried) {
          retried = true;
          aimAtLiveEdge();
          continue;
        }
        this.pos = null;
        break;
      }
      this.pos += len;
    }
  }
}

// ------------------------------------------------------------ Audio unlock

let silentEl = null;

function setPlaybackAudioSession() {
  try {
    if (typeof navigator !== 'undefined' && navigator.audioSession) {
      navigator.audioSession.type = 'playback';
    }
  } catch {}
}

export function resumeAudio(ctx) {
  if (!ctx || ctx.state === 'closed') return Promise.resolve();
  ctx._jsWanted = true;
  setPlaybackAudioSession();
  silentEl?.play?.().catch?.(() => {});
  try {
    return Promise.resolve(ctx.resume?.());
  } catch (err) {
    return Promise.reject(err);
  }
}

export function releaseAudio(ctx) {
  if (ctx) ctx._jsWanted = false;
  silentEl?.pause?.();
  if (ctx && ctx.state !== 'closed') {
    Promise.resolve(ctx.suspend?.()).catch(() => {});
  }
}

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

function attachRecoveryHandlers(ctx) {
  if (ctx._jsRecoveryAttached) return;
  ctx._jsRecoveryAttached = true;
  let lastAutoAttempt = -Infinity;

  const tryRecover = () => {
    if (!ctx._jsWanted || ctx.state === 'running' || ctx.state === 'closed') return;
    resumeAudio(ctx).catch(() => {});
  };

  if (typeof ctx.addEventListener === 'function') {
    ctx.addEventListener('statechange', () => {
      // Recover automatically on iOS Safari 'interrupted' / 'suspended' transitions when foregrounded.
      if (!ctx._jsWanted || (ctx.state !== 'interrupted' && ctx.state !== 'suspended')) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = performance.now();
      if (now - lastAutoAttempt < 1000) return;
      lastAutoAttempt = now;
      resumeAudio(ctx).catch(() => {});
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') tryRecover();
    });
    for (const ev of ['touchend', 'click', 'keydown']) {
      document.addEventListener(ev, tryRecover, { capture: true, passive: true });
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pageshow', tryRecover);
    window.addEventListener('focus', tryRecover);
  }
}

/**
 * Must be called synchronously inside a tap/click handler.
 * Creates the AudioContext and makes iPhones play even with the silent switch on.
 */
export function unlockAudio() {
  setPlaybackAudioSession();
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  let ctx;
  try {
    ctx = new AC({ latencyHint: 'interactive' });
  } catch {
    ctx = new AC();
  }
  ctx._jsWanted = true;
  try {
    const b = ctx.createBuffer(1, 1, 22050);
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.connect(ctx.destination);
    s.start(0);
    s.onended = () => s.disconnect?.();
  } catch {}
  try {
    if (!silentEl && typeof Audio !== 'undefined') {
      silentEl = new Audio(silentWavUrl());
      silentEl.loop = true;
      silentEl.setAttribute('playsinline', '');
    }
  } catch {}
  attachRecoveryHandlers(ctx);
  resumeAudio(ctx).catch(() => {});
  return ctx;
}

export function decodeAudio(ctx, arrayBuffer) {
  if (!arrayBuffer || !(arrayBuffer.byteLength > 0)) {
    return Promise.reject(new Error('This device cannot play that file format.'));
  }
  return new Promise((resolve, reject) => {
    const fail = (e) => reject(e || new Error('This device cannot play that file format.'));
    try {
      const p = ctx.decodeAudioData(arrayBuffer, resolve, fail);
      if (p && typeof p.then === 'function') p.then(resolve, fail);
    } catch (err) {
      fail(err);
    }
  });
}
