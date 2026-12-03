// Receive Opus through the browser's native RTP jitter buffer. The WebSocket
// player stays available until we observe media arriving on the new track.
export class LiveMediaTrack {
  constructor(startedAt, ctx, destination, signal, resetPlayback, live, packetsOnly = false) {
    this.startedAt = startedAt;
    this.ctx = ctx;
    this.lastContextTime = ctx.currentTime;
    this.destination = destination;
    this.signal = signal;
    this.resetPlayback = resetPlayback;
    this.live = live;
    // Skip the RTP track: packets go straight to the shared-deadline player.
    this.packetsOnly = packetsOnly && !!live;
    this.active = false;
    this.packetMode = false;
    this.closed = false;
    this.timeout = setTimeout(() => this.close(), 6500);
    signal({ type: 'audio-track-request', startedAt, packets: !!live });
  }

  async offer(message) {
    if (this.closed || this.peer || message.startedAt !== this.startedAt) return;
    this.session = message.session;
    const peer = new RTCPeerConnection({ iceServers: [] });
    this.peer = peer;
    if (this.live && message.sdp.includes('\nm=application ')) {
      this.channel = peer.createDataChannel('opus', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
      this.channel.binaryType = 'arraybuffer';
      this.channel.onmessage = ({data}) => this.receivePacket(data);
      this.channel.onclose = () => { if (this.packetRequestedAt != null) this.close(); };
      if (this.packetsOnly) this.channel.onopen = () => this.requestPackets().catch(() => this.close());
    }
    peer.onconnectionstatechange = () => {
      if (['failed', 'closed', 'disconnected'].includes(peer.connectionState)) this.close();
    };
    peer.ontrack = event => {
      if (this.closed || this.receiver || event.track.kind !== 'audio') return;
      this.receiver = event.receiver;
      if ('jitterBufferTarget' in this.receiver) {
        try { this.receiver.jitterBufferTarget = 0; } catch {}
      }
      this.source = this.ctx.createMediaStreamSource(new MediaStream([event.track]));
      this.gate = this.ctx.createGain();
      this.gate.gain.value = 0;
      this.source.connect(this.gate).connect(this.destination);
      this.poll = setInterval(() => this.checkReception().catch(() => this.close()), 250);
    };
    await peer.setRemoteDescription({ type: 'offer', sdp: message.sdp });
    if (this.closed) return;
    await peer.setLocalDescription(await peer.createAnswer());
    if (this.closed) return;
    // Trickle candidates after the answer, including ones gathered while
    // setLocalDescription ran, without waiting on a slow network interface.
    const answerSdp = peer.localDescription.sdp;
    this.send('answer', { sdp: answerSdp });
    peer.onicecandidate = ({ candidate }) => {
      if (candidate && !answerSdp.includes(candidate.candidate)) {
        this.send('candidate', { candidate: candidate.candidate, mid: candidate.sdpMid });
      }
    };
  }

  captureToTrackMs(clock) {
    if (this.packetMode || !this.active || !this.anchor || !clock.synced) return null;
    let source;
    try { source = this.receiver?.getSynchronizationSources?.()[0]; } catch { return null; }
    if (!Number.isFinite(source?.rtpTimestamp)) return null;
    const deltaSamples = (source.rtpTimestamp - this.anchor.rtp) | 0;
    if (Math.abs(deltaSamples) > 48000 * 5) return null;
    const local = source.timestamp > 1e12 ? source.timestamp - performance.timeOrigin : source.timestamp;
    if (Math.abs(performance.now() - local) > 2000) return null;
    const age = local - clock.toLocal(this.anchor.captureMs + deltaSamples / 48);
    return Number.isFinite(age) && age >= 0 && age < 2000 ? Math.round(age) : null;
  }

  send(action, extra = {}) {
    this.signal({ type: 'audio-track-' + action, startedAt: this.startedAt, session: this.session, ...extra });
  }

  async requestPackets() {
    if (this.closed || this.packetRequestedAt != null) return;
    if (this.channel?.readyState !== 'open') return this.close();
    this.packetRequestedAt = performance.now();
    this.decoder = await this.live.prepareWsOpus();
    if (this.closed) return;
    if (!this.decoder) return this.close();
    this.send('packets');
  }

  receivePacket(data) {
    if (this.closed || !this.decoder || this.ctx.state !== 'running' || !(data instanceof ArrayBuffer)) return;
    if (this.packetRequestedAt == null) return;
    const previous = this.live.lastPlayout;
    this.live.handleOpus(data, this.decoder);
    const playout = this.live.lastPlayout;
    if (playout === previous || !playout) return;
    this.lastMedia = performance.now();
    if (!this.packetMode) {
      // Keep the RTP track audible until the first decoded packet reaches the output.
      if (this.active) {
        const start = Math.max(this.ctx.currentTime, playout.start);
        this.gate.gain.setValueAtTime(1, Math.max(this.ctx.currentTime, start - 0.003));
        this.gate.gain.linearRampToValueAtTime(0, start);
      }
      this.active = true;
      this.packetMode = true;
      clearTimeout(this.timeout);
      this.send('packets-active');
    }
  }

  async checkReception() {
    if (this.checking || this.closed) return;
    if (this.packetMode) {
      if (performance.now() - this.lastMedia > 1000) this.close();
      return;
    }
    if (this.packetRequestedAt != null && performance.now() - this.packetRequestedAt > 1500) return this.close();
    if (this.packetsOnly) return;
    this.checking = true;
    try {
      const stats = await this.receiver.getStats();
      if (this.closed) return;
      const inbound = Array.from(stats.values()).find(item => item.type === 'inbound-rtp');
      const count = inbound?.packetsReceived ?? 0;
      const emittedCount = inbound?.jitterBufferEmittedCount;
      const decoded = !Number.isFinite(emittedCount) || emittedCount > (this.lastStats?.jitterBufferEmittedCount ?? 0);
      if (inbound && this.lastStats) {
        const emitted = inbound.jitterBufferEmittedCount - this.lastStats.jitterBufferEmittedCount;
        if (emitted > 0) {
          this.bufferMs = Math.round(1000 * (inbound.jitterBufferDelay - this.lastStats.jitterBufferDelay) / emitted);
          if (this.active && this.bufferMs > 90) {
            this.highBufferSince ??= performance.now();
            if (performance.now() - this.highBufferSince >= 1500) await this.requestPackets();
            if (this.closed) return;
          } else this.highBufferSince = null;
        }
      }
      if (inbound) this.lastStats = inbound;
      const rendering = this.ctx.state === 'running' && this.ctx.currentTime > this.lastContextTime;
      this.lastContextTime = this.ctx.currentTime;
      if (count > (this.packets ?? 0)) {
        this.packets = count;
        this.lastMedia = performance.now();
        if (!decoded && rendering) {
          this.noPlayoutSince ??= this.lastMedia;
          if (this.lastMedia - this.noPlayoutSince >= 1500) await this.requestPackets();
          if (this.closed) return;
        } else this.noPlayoutSince = null;
        if (!this.active && decoded && !this.receiver.track.muted && rendering) {
          this.resetPlayback();
          this.gate.gain.value = 1;
          this.active = true;
          clearTimeout(this.timeout);
          this.send('active');
        }
      } else if (this.active && performance.now() - this.lastMedia > 1000) {
        this.close();
      }
    } finally {
      this.checking = false;
    }
  }

  close(notify = true) {
    if (this.closed) return;
    this.closed = true;
    const wasActive = this.active;
    this.active = false;
    this.packetMode = false;
    clearTimeout(this.timeout);
    clearInterval(this.poll);
    if (this.channel) {
      this.channel.onclose = this.channel.onmessage = null;
      this.channel.close();
    }
    this.source?.disconnect();
    this.gate?.disconnect();
    if (this.peer) {
      this.peer.onconnectionstatechange = this.peer.ontrack = this.peer.onicecandidate = null;
      this.peer.close();
    }
    if (wasActive) this.resetPlayback();
    if (notify && this.session) this.send('stop');
  }
}
