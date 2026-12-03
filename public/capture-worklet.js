// Runs on the audio thread of the host's browser. Collects the shared tab's
// audio into fixed-size chunks of 16-bit PCM and hands them to the page.
const BaseProcessor = typeof AudioWorkletProcessor !== 'undefined'
  ? AudioWorkletProcessor
  : class {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
  };

const INV_SQRT2 = 0.7071067811865476;

function floatToInt16(s) {
  if (!(s === s)) return 0;
  if (s <= -1) return -0x8000;
  if (s >= 1) return 0x7fff;
  return Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
}

export class CaptureProcessor extends BaseProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.chunk = Math.max(1, opts.chunk | 0 || 480);
    this.channels = Math.max(1, opts.channels | 0 || 2);
    const len = this.chunk * this.channels;
    this.buf = new Int16Array(len);
    this.pool = [new Int16Array(len), new Int16Array(len), new Int16Array(len)];
    this.n = 0;
    this.frame = 0;
    this.stopped = false;
    if (this.port) {
      this.port.onmessage = (e) => {
        const d = e && e.data;
        if (d === 'stop' || (d && d.type === 'stop')) {
          this.stopped = true;
          this.pool.length = 0;
        } else if (d instanceof ArrayBuffer && d.byteLength === len * 2 && this.pool.length < 8) {
          this.pool.push(new Int16Array(d));
        }
      };
    }
  }

  _emit(firstFrame) {
    const out = this.buf.buffer;
    this.port.postMessage({ buffer: out, firstFrame }, [out]);
    const len = this.chunk * this.channels;
    this.buf = this.pool.length ? this.pool.pop() : new Int16Array(len);
    this.n = 0;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const input = inputs && inputs[0];
    const inCh = input ? input.length : 0;
    let frames = 0;
    for (let c = 0; c < inCh; c++) {
      if (input[c] && input[c].length > frames) {
        frames = input[c].length;
        break;
      }
    }

    const chunk = this.chunk;
    const ch = this.channels;
    const blockStart = typeof currentFrame === 'number' ? currentFrame : this.frame;
    const blockFrames = frames || outputs?.[0]?.[0]?.length || 128;
    this.frame = blockStart + blockFrames;

    // Disconnected or silent render quantum: zero-fill in contiguous slices without inner loops.
    if (!frames) {
      let rem = blockFrames;
      while (rem > 0) {
        const take = Math.min(rem, chunk - this.n);
        this.buf.fill(0, this.n * ch, (this.n + take) * ch);
        this.n += take;
        rem -= take;
        if (this.n === chunk) this._emit(blockStart + blockFrames - rem - chunk);
      }
      return true;
    }

    const c0 = input[0];
    const c1 = inCh > 1 && input[1] ? input[1] : c0;
    let pos = 0;

    while (pos < frames) {
      const take = Math.min(frames - pos, chunk - this.n);
      const buf = this.buf;
      let dst = this.n * ch;

      if (ch === 2) {
        if (inCh >= 3) {
          // Downmix 3+ / 5.1 surround (FL, FR, FC, LFE, SL, SR) to stereo without losing center vocals.
          const fc = input[2];
          const sl = inCh > 4 ? input[4] : null;
          const sr = inCh > 5 ? input[5] : null;
          for (let i = pos, end = pos + take; i < end; i++) {
            const center = fc ? fc[i] * INV_SQRT2 : 0;
            const l = (c0 ? c0[i] : 0) + center + (sl ? sl[i] * INV_SQRT2 : 0);
            const r = (c1 ? c1[i] : 0) + center + (sr ? sr[i] * INV_SQRT2 : 0);
            buf[dst++] = floatToInt16(l);
            buf[dst++] = floatToInt16(r);
          }
        } else if (c0 === c1) {
          // Mono source (input[1] undefined): duplicate cleanly to both L and R.
          for (let i = pos, end = pos + take; i < end; i++) {
            const s = floatToInt16(c0 ? c0[i] : 0);
            buf[dst++] = s;
            buf[dst++] = s;
          }
        } else {
          for (let i = pos, end = pos + take; i < end; i++) {
            buf[dst++] = floatToInt16(c0 ? c0[i] : 0);
            buf[dst++] = floatToInt16(c1[i]);
          }
        }
      } else if (ch === 1) {
        if (inCh >= 2 && input[1]) {
          // Stereo-to-mono downmix: average L and R rather than dropping R.
          for (let i = pos, end = pos + take; i < end; i++) {
            const m = 0.5 * ((c0 ? c0[i] : 0) + input[1][i]);
            buf[dst++] = floatToInt16(m);
          }
        } else {
          for (let i = pos, end = pos + take; i < end; i++) {
            buf[dst++] = floatToInt16(c0 ? c0[i] : 0);
          }
        }
      } else {
        for (let i = pos, end = pos + take; i < end; i++) {
          for (let c = 0; c < ch; c++) {
            const data = input[c] || c0;
            buf[dst++] = floatToInt16(data ? data[i] : 0);
          }
        }
      }

      pos += take;
      this.n += take;
      if (this.n === chunk) this._emit(blockStart + pos - chunk);
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('capture-processor', CaptureProcessor);
}
