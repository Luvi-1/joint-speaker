// A partially reliable data channel avoids retransmitting old audio. The
// decoder supplies replacement samples for brief losses in the short queue.
export class RealtimeGuest {
  constructor(live, signal, startedAt, options = {}) {
    const opts = typeof options === 'function' ? { onFeedback: options } : (options || {});
    this.live = live;
    this.signal = signal;
    this.startedAt = startedAt;
    this.onFeedback = opts.onFeedback ?? null;
    this._loadOpus = opts.loadOpus ?? (() => import('/vendor/opus/index.js'));
    const Peer = opts.RTCPeerConnection ?? RTCPeerConnection;
    const loc = opts.location ?? (typeof location !== 'undefined' ? location : null);
    const iceServers = [];
    if (loc?.hostname) {
      const host = loc.hostname.includes(':') && !loc.hostname.startsWith('[')
        ? `[${loc.hostname}]`
        : loc.hostname;
      const port = loc.port || (loc.protocol === 'https:' ? '443' : '80');
      iceServers.push({ urls: `stun:${host}:${port}` });
    }
    try {
      this.peer = new Peer({ iceServers });
    } catch {
      this.peer = new Peer({ iceServers: [] });
    }
    this.channel = this.peer.createDataChannel('audio', {
      negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
    });
    this.channel.binaryType = 'arraybuffer';
    this.active = false;
    this.closed = false;
    this.decoder = null;
    this.lastPacketAt = 0;
    this._lastRxAt = 0;
    this._offering = false;
    this._cancelGather = null;

    this.channel.onopen = () => {
      if (this.closed) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    };
    this.channel.onclose = () => this.close();
    this.channel.onerror = () => this.close();
    this.channel.onmessage = ({ data }) => {
      if (this.closed || !this.active || !this.decoder) return;
      if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
      try {
        const fb = this.live.handleOpus(data, this.decoder);
        const now = performance.now();
        this.lastPacketAt = now;
        this._lastRxAt = now;
        if (fb && this.onFeedback && this.onFeedback !== this.live?.onFeedback) {
          this.onFeedback();
        }
      } catch {
        this.close();
      }
    };
    this.peer.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(this.peer.connectionState)) this.close();
    };
    this.peer.oniceconnectionstatechange = () => {
      if (['failed', 'closed'].includes(this.peer.iceConnectionState)) this.close();
    };
    this.connectTimer = setTimeout(() => this.close(), opts.connectTimeoutMs ?? 7000);
    this.connectTimer.unref?.();
    const watchdogMs = opts.watchdogIntervalMs ?? 1500;
    const packetTimeoutMs = opts.packetTimeoutMs ?? 4500;
    this.watchdog = setInterval(() => {
      if (this.active && performance.now() - this.lastPacketAt > packetTimeoutMs) this.close();
    }, watchdogMs);
    this.watchdog.unref?.();
  }

  get receiving() {
    return this.active && !this.closed && this._lastRxAt > 0 && performance.now() - this._lastRxAt < 1500;
  }

  async offer() {
    if (this.closed || this._offering) return;
    this._offering = true;
    const { createDecoder } = await this._loadOpus();
    const decoder = await createDecoder({ sampleRate: 48_000, channels: 2 });
    if (this.closed || this.decoder) {
      this._freeDecoder(decoder);
      return;
    }
    this.decoder = decoder;
    try {
      const offer = await this.peer.createOffer();
      if (this.closed) return;
      await this.peer.setLocalDescription(offer);
      if (this.closed) return;
      if (this.peer.iceGatheringState !== 'complete' && typeof this.peer.addEventListener === 'function') {
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this._cancelGather = null;
            this.peer.removeEventListener('icegatheringstatechange', changed);
            resolve();
          };
          const changed = () => {
            if (this.peer.iceGatheringState === 'complete') done();
          };
          const timer = setTimeout(done, 1000);
          timer.unref?.();
          this._cancelGather = done;
          this.peer.addEventListener('icegatheringstatechange', changed);
          if (this.peer.iceGatheringState === 'complete' || this.closed) done();
        });
      }
      const sdp = this.peer.localDescription?.sdp;
      if (!this.closed && sdp) {
        this.signal({
          type: 'rtc-offer', startedAt: this.startedAt, sdp,
        });
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async answer(message) {
    if (this.closed || !message || message.startedAt !== this.startedAt || typeof message.sdp !== 'string') return;
    if (this.peer.signalingState && this.peer.signalingState !== 'have-local-offer') return;
    await this.peer.setRemoteDescription({ type: 'answer', sdp: message.sdp });
  }

  setActive(active) {
    const next = !!active;
    if (this.active === next || this.closed) return;
    this.active = next;
    if (!next) this._lastRxAt = 0;
    this.lastPacketAt = performance.now();
  }

  _freeDecoder(decoder) {
    if (!decoder) return;
    try {
      if (typeof decoder.free === 'function') decoder.free();
      else if (typeof decoder.destroy === 'function') decoder.destroy();
      else if (typeof decoder[Symbol.dispose] === 'function') decoder[Symbol.dispose]();
    } catch {}
  }

  close(notify = true) {
    if (this.closed) return;
    this.closed = true;
    this.active = false;
    this._lastRxAt = 0;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearInterval(this.watchdog);
    this.watchdog = null;
    this._cancelGather?.();
    const decoder = this.decoder;
    this.decoder = null;
    this._freeDecoder(decoder);
    this.channel.onopen = null;
    this.channel.onclose = null;
    this.channel.onerror = null;
    this.channel.onmessage = null;
    this.peer.onconnectionstatechange = null;
    this.peer.oniceconnectionstatechange = null;
    try { this.channel.close(); } catch {}
    try { this.peer.close(); } catch {}
    if (notify) this.signal({ type: 'rtc-stop', startedAt: this.startedAt });
  }
}
