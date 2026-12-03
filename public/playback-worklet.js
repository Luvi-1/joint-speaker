// Joint Speaker — low-latency AudioWorklet ring-buffer player.
//
// Renders live 10 ms Opus and PCM frames directly on the real-time audio thread
// from a pre-allocated stereo ring buffer, with sample-accurate context-time
// alignment, 3 ms click-free gap/jump crossfades, and smooth ±0.3% fractional
// resampling for clock-drift correction.

const BaseProcessor = typeof AudioWorkletProcessor !== 'undefined'
  ? AudioWorkletProcessor
  : class {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
  };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class PlaybackProcessor extends BaseProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.sr = (typeof sampleRate === 'number' && sampleRate > 0) ? sampleRate : (opts.sampleRate || 48_000);

    let cap = 1;
    const minCap = Math.ceil(this.sr * 4.5);
    while (cap < minCap) cap <<= 1;
    this.capacity = cap;
    this.mask = cap - 1;
    this.left = new Float32Array(cap);
    this.right = new Float32Array(cap);
    this.fadeFrames = Math.max(8, Math.round(this.sr * 0.003));

    this.stats = { resyncs: 0, drops: 0, err: 0 };
    this._blocksSinceStats = 0;
    this.stopped = false;
    this.nextBlockTime = null;
    this.lastOutL = 0;
    this.lastOutR = 0;
    this.fadeOutLeft = 0;
    this.fadeOutStartL = 0;
    this.fadeOutStartR = 0;
    this._scratchL = new Float32Array(2048);
    this._scratchR = new Float32Array(2048);
    this._resetState(false);

    if (this.port) {
      this.port.onmessage = (e) => this._onMessage(e && e.data);
    }
  }

  _resetState(smoothFadeOut = true) {
    if (smoothFadeOut && (Math.abs(this.lastOutL) > 1e-4 || Math.abs(this.lastOutR) > 1e-4)) {
      this.fadeOutLeft = this.fadeFrames;
      this.fadeOutStartL = this.lastOutL;
      this.fadeOutStartR = this.lastOutR;
    }
    this.started = false;
    this.readPos = 0;
    this.writePos = 0;
    this.lastWriteL = 0;
    this.lastWriteR = 0;
    this.rate = 1;
    this.errEma = 0;
    this.fadeInNext = true;
  }

  _refCtxTime() {
    if (Number.isFinite(this.currentTime)) return this.currentTime;
    const globalNow = typeof currentTime === 'number' ? currentTime : 0;
    if (this.nextBlockTime !== null && Math.abs(this.nextBlockTime - globalNow) < 0.05) {
      return Math.max(globalNow, this.nextBlockTime);
    }
    return globalNow;
  }

  _ensureScratch(frames) {
    if (this._scratchL.length < frames) {
      this._scratchL = new Float32Array(frames);
      this._scratchR = new Float32Array(frames);
    }
  }

  _decodeFrames(pcm, channels, srcRate) {
    const data = pcm instanceof Float32Array ? pcm : new Float32Array(pcm);
    const ch = channels === 1 ? 1 : 2;
    const rawFrames = Math.floor(data.length / ch);
    if (rawFrames <= 0) return 0;

    if (!srcRate || Math.abs(srcRate - this.sr) < 1) {
      this._ensureScratch(rawFrames);
      const sL = this._scratchL;
      const sR = this._scratchR;
      if (ch === 1) {
        for (let i = 0; i < rawFrames; i++) {
          const v = data[i];
          const clean = v === v ? v : 0;
          sL[i] = clean;
          sR[i] = clean;
        }
      } else {
        for (let i = 0; i < rawFrames; i++) {
          const l = data[i * 2];
          const r = data[i * 2 + 1];
          sL[i] = l === l ? l : 0;
          sR[i] = r === r ? r : 0;
        }
      }
      return rawFrames;
    }

    const outFrames = Math.max(1, Math.round((rawFrames * this.sr) / srcRate));
    this._ensureScratch(outFrames);
    const sL = this._scratchL;
    const sR = this._scratchR;
    const step = srcRate / this.sr;
    const last = rawFrames - 1;
    for (let i = 0; i < outFrames; i++) {
      const pos = i * step;
      const i0 = pos < last ? pos | 0 : last;
      const i1 = i0 < last ? i0 + 1 : last;
      const frac = pos - i0;
      if (ch === 1) {
        const a = data[i0] || 0;
        const b = data[i1] || 0;
        const v = a + (b - a) * frac;
        sL[i] = v;
        sR[i] = v;
      } else {
        const l0 = data[i0 * 2] || 0;
        const l1 = data[i1 * 2] || 0;
        const r0 = data[i0 * 2 + 1] || 0;
        const r1 = data[i1 * 2 + 1] || 0;
        sL[i] = l0 + (l1 - l0) * frac;
        sR[i] = r0 + (r1 - r0) * frac;
      }
    }
    return outFrames;
  }

  _zeroRange(startPos, count) {
    const left = this.left;
    const right = this.right;
    const mask = this.mask;
    for (let i = 0; i < count; i++) {
      const idx = (startPos + i) & mask;
      left[idx] = 0;
      right[idx] = 0;
    }
  }

  _writeSamples(destPos, srcStart, count, fadeInCount = 0, fromL = 0, fromR = 0) {
    const left = this.left;
    const right = this.right;
    const sL = this._scratchL;
    const sR = this._scratchR;
    const mask = this.mask;
    const fade = Math.min(fadeInCount, count);
    for (let i = 0; i < fade; i++) {
      const w = (i + 1) / (fade + 1);
      const idx = (destPos + i) & mask;
      left[idx] = fromL * (1 - w) + sL[srcStart + i] * w;
      right[idx] = fromR * (1 - w) + sR[srcStart + i] * w;
    }
    for (let i = fade; i < count; i++) {
      const idx = (destPos + i) & mask;
      left[idx] = sL[srcStart + i];
      right[idx] = sR[srcStart + i];
    }
    if (count > 0) {
      const lastIdx = (destPos + count - 1) & mask;
      this.lastWriteL = left[lastIdx];
      this.lastWriteR = right[lastIdx];
    }
  }

  _onMessage(msg) {
    if (!msg) return;
    if (msg === 'stop' || msg.type === 'stop') {
      this.stopped = true;
      this._resetState(false);
      return;
    }
    if (msg === 'reset' || msg.type === 'reset') {
      this._resetState(true);
      return;
    }
    if (msg.type === 'push' && msg.pcm) {
      this._pushChunk(msg);
      const raw = msg.pcm instanceof ArrayBuffer ? msg.pcm : (ArrayBuffer.isView(msg.pcm) ? msg.pcm.buffer : null);
      if (raw && raw.byteLength > 0) {
        this.port?.postMessage?.({ type: 'recycle', buffer: raw }, [raw]);
      }
    }
  }

  _pushChunk(msg) {
    if (this.stopped || !Number.isFinite(msg.targetCtxTime)) return;
    const inFrames = this._decodeFrames(msg.pcm, msg.channels || 2, msg.sampleRate || this.sr);
    if (inFrames <= 0) return;

    const baseRate = Number.isFinite(msg.timelineRate) && msg.timelineRate > 0
      ? clamp(msg.timelineRate, 0.5, 2)
      : 1;
    const refTime = this._refCtxTime();
    const maxLead = this.capacity - inFrames - 512;

    if (!this.started) {
      const leadFrames = Math.round((msg.targetCtxTime - refTime) * this.sr);
      if (leadFrames <= -inFrames) {
        this.stats.drops++;
        this.fadeInNext = true;
        return;
      }
      this.readPos = 0;
      let srcStart = 0;
      let fromL = 0;
      let fromR = 0;
      if (leadFrames < 0) {
        srcStart = Math.min(inFrames - 1, -leadFrames);
        this.writePos = 0;
        if (this.fadeOutLeft > 0) {
          const g = this.fadeOutLeft / (this.fadeFrames + 1);
          fromL = this.fadeOutStartL * g;
          fromR = this.fadeOutStartR * g;
          this.fadeOutLeft = 0;
        }
      } else {
        const safeLead = Math.min(leadFrames, maxLead);
        this._zeroRange(0, safeLead);
        this.writePos = safeLead;
      }
      const writeCount = inFrames - srcStart;
      this._writeSamples(this.writePos, srcStart, writeCount, this.fadeFrames, fromL, fromR);
      this.writePos += writeCount;
      this.started = true;
      this.errEma = 0;
      this.stats.err = 0;
      this.rate = baseRate;
      this.fadeInNext = false;
      return;
    }

    const queued = this.writePos - this.readPos;
    const expectedTime = refTime + queued / (this.sr * this.rate);
    const err = expectedTime - msg.targetCtxTime;
    const jumpLimit = msg.tight ? 0.014 : 0.040;
    const overflow = queued + inFrames > this.capacity - 256;
    const clockJump = Math.abs(err) > jumpLimit || overflow;
    const resync = !!msg.gap || this.fadeInNext || clockJump;

    if (!resync) {
      this.errEma += (err - this.errEma) * 0.12;
      this.stats.err = this.errEma * 1000;
      this.rate = baseRate * (1 + clamp(this.errEma * 0.5, -0.003, 0.003));
      this._writeSamples(this.writePos, 0, inFrames, 0);
      this.writePos += inFrames;
      return;
    }

    this.errEma = 0;
    this.stats.err = 0;
    this.rate = baseRate;
    if (clockJump && !msg.gap) this.stats.resyncs++;

    const idealOffset = Math.min(maxLead, Math.round((msg.targetCtxTime - refTime) * this.sr * baseRate));
    if (idealOffset <= -inFrames) {
      this.stats.drops++;
      this.fadeInNext = true;
      return;
    }

    const readCeil = Math.ceil(this.readPos);
    const availFromCeil = this.writePos - readCeil;

    if (idealOffset > availFromCeil) {
      // Forward gap: ramp previous tail smoothly to 0, zero-fill silence, then fade in new chunk.
      const gapLen = (readCeil + idealOffset) - this.writePos;
      const tailFade = Math.min(this.fadeFrames, gapLen);
      for (let i = 0; i < tailFade; i++) {
        const g = 1 - (i + 1) / (tailFade + 1);
        const idx = (this.writePos + i) & this.mask;
        this.left[idx] = this.lastWriteL * g;
        this.right[idx] = this.lastWriteR * g;
      }
      if (gapLen > tailFade) this._zeroRange(this.writePos + tailFade, gapLen - tailFade);
      this.writePos = readCeil + idealOffset;
      this._writeSamples(this.writePos, 0, inFrames, this.fadeFrames, 0, 0);
      this.writePos += inFrames;
      this.fadeInNext = false;
      return;
    }

    // Backward jump / overlap splice: crossfade existing queued audio into the incoming chunk.
    let srcStart = 0;
    let splicePos = readCeil + idealOffset;
    if (idealOffset < 0) {
      srcStart = Math.min(inFrames - 1, -idealOffset);
      splicePos = readCeil;
    }
    const writeCount = inFrames - srcStart;
    const overlap = Math.max(0, this.writePos - splicePos);
    const xfade = Math.min(this.fadeFrames, writeCount, overlap);
    const sL = this._scratchL;
    const sR = this._scratchR;
    const mask = this.mask;

    if (xfade > 0) {
      for (let i = 0; i < xfade; i++) {
        const w = (i + 1) / (xfade + 1);
        const idx = (splicePos + i) & mask;
        this.left[idx] = this.left[idx] * (1 - w) + sL[srcStart + i] * w;
        this.right[idx] = this.right[idx] * (1 - w) + sR[srcStart + i] * w;
      }
      this._writeSamples(splicePos + xfade, srcStart + xfade, writeCount - xfade, 0);
    } else {
      this._writeSamples(splicePos, srcStart, writeCount, this.fadeFrames, this.lastOutL, this.lastOutR);
    }
    this.writePos = splicePos + writeCount;
    this.fadeInNext = false;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const out = outputs && outputs[0];
    if (!out || !out.length) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const frames = outL.length;

    const globalNow = typeof currentTime === 'number' ? currentTime : null;
    const now = Number.isFinite(this.currentTime) ? this.currentTime : (globalNow ?? (this.nextBlockTime ?? 0));
    this.nextBlockTime = now + frames / this.sr;
    if (Number.isFinite(this.currentTime)) this.currentTime = this.nextBlockTime;

    const left = this.left;
    const right = this.right;
    const mask = this.mask;
    const rate = this.rate;

    for (let i = 0; i < frames; i++) {
      let sL = 0;
      let sR = 0;

      if (this.started && this.readPos < this.writePos) {
        const idx0 = Math.floor(this.readPos);
        const frac = this.readPos - idx0;
        const p0 = idx0 & mask;
        const p1 = (idx0 + 1 < this.writePos ? idx0 + 1 : idx0) & mask;
        sL = left[p0] + (left[p1] - left[p0]) * frac;
        sR = right[p0] + (right[p1] - right[p0]) * frac;
        this.readPos += rate;
        if (this.readPos >= this.writePos) {
          this.started = false;
          this.fadeInNext = true;
          if (Math.abs(sL) > 1e-4 || Math.abs(sR) > 1e-4) {
            this.fadeOutLeft = this.fadeFrames;
            this.fadeOutStartL = sL;
            this.fadeOutStartR = sR;
          }
        }
      } else if (this.fadeOutLeft > 0) {
        const g = this.fadeOutLeft / (this.fadeFrames + 1);
        sL = this.fadeOutStartL * g;
        sR = this.fadeOutStartR * g;
        this.fadeOutLeft--;
      }

      this.lastOutL = sL;
      this.lastOutR = sR;
      outL[i] = sL;
      if (outR) outR[i] = sR;
    }

    if (++this._blocksSinceStats >= 94) {
      this._blocksSinceStats = 0;
      this.port?.postMessage?.({
        type: 'stats',
        err: this.stats.err,
        resyncs: this.stats.resyncs,
        drops: this.stats.drops,
      });
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('playback-processor', PlaybackProcessor);
}
