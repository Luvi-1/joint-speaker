import { createDecipheriv, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { performance } from 'node:perf_hooks';
import {
  RTCPeerConnection, Message, classes, methods, isStunMessage, parseMessage,
} from 'werift';

const UDP_TIMEOUT_MS = 3500;
const MAX_CHANNEL_BUFFERED_BYTES = 4096;
const MAX_UDP_DATAGRAM_BYTES = 1472;
const MAX_PENDING_AUDIO_MS = 80;

// ws invokes the send callback once a write leaves its local queue. Track
// media duration because two equally long Opus frames can differ greatly in size.
export function sendLiveAudio(socket, packet, durationMs, targetDelayMs) {
  const limit = Math.min(MAX_PENDING_AUDIO_MS, targetDelayMs ?? MAX_PENDING_AUDIO_MS);
  if (socket.bufferedAmount >= 16 * 1024) return;
  const pending = socket.info.pendingAudioMs ?? 0;
  // Always allow one frame, including large legacy PCM chunks.
  if (pending > 0 && pending + durationMs > limit) return;
  socket.info.pendingAudioMs = pending + durationMs;
  socket.send(packet, { binary: true }, () => {
    socket.info.pendingAudioMs = Math.max(0, socket.info.pendingAudioMs - durationMs);
    if (socket.info.pendingAudioMs < 0.000001) socket.info.pendingAudioMs = 0;
  });
}
const REPLAY_WINDOW = 64;

export const OPUS_V2_MAGIC = 0x02;
export const OPUS_V2_HEADER_BYTES = 16;

const defaultNow = () => performance.timeOrigin + performance.now();

function isRoomCodeBytes(buf, offset = 0) {
  return buf.length >= offset + 4 &&
    buf[offset] >= 0x41 && buf[offset] <= 0x5a &&
    buf[offset + 1] >= 0x41 && buf[offset + 1] <= 0x5a &&
    buf[offset + 2] >= 0x41 && buf[offset + 2] <= 0x5a &&
    buf[offset + 3] >= 0x41 && buf[offset + 3] <= 0x5a;
}

// Binary Opus v2: [0x02, flags(0|1), redundantLen(u16be), seq(u32be), serverTs(f64be), red..., primary(>=1B)]
export function isValidOpusV2(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < OPUS_V2_HEADER_BYTES + 1) return false;
  if (buf[0] !== OPUS_V2_MAGIC) return false;
  const flags = buf[1];
  if (flags !== 0 && flags !== 1) return false;
  const redundantLen = buf.readUInt16BE(2);
  if (OPUS_V2_HEADER_BYTES + redundantLen >= buf.length) return false;
  if ((flags & 1) !== 0 && !Number.isFinite(buf.readDoubleBE(8))) return false;
  return true;
}

// Legacy Opus v1: [seq(u32be), redundantLen(u16be), red..., primary(>=1B)]
export function isValidOpusV1(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 7) return false;
  const redundantLength = buf.readUInt16BE(4);
  return 6 + redundantLength < buf.length;
}

export function isValidOpusPayload(payload) {
  if (payload.length === 0) return true;
  if (isValidOpusV2(payload)) return true;
  if (payload[0] === OPUS_V2_MAGIC && (payload[1] === 0 || payload[1] === 1)) return false;
  return isValidOpusV1(payload);
}

export function wrapOpusV1ToV2(v1, serverTs) {
  const seq = v1.readUInt32BE(0);
  const redundantLen = v1.readUInt16BE(4);
  const out = Buffer.allocUnsafe(OPUS_V2_HEADER_BYTES + v1.length - 6);
  out[0] = OPUS_V2_MAGIC;
  out[1] = 1;
  out.writeUInt16BE(redundantLen, 2);
  out.writeUInt32BE(seq, 4);
  out.writeDoubleBE(serverTs, 8);
  v1.copy(out, OPUS_V2_HEADER_BYTES, 6);
  return out;
}

export function ensureOpusV2Timestamp(v2, serverTs) {
  if ((v2[1] & 1) !== 0) return v2;
  const out = Buffer.from(v2);
  out[1] = v2[1] | 1;
  out.writeDoubleBE(serverTs, 8);
  return out;
}

// Each datagram carries a 10 ms Opus frame and may repeat the previous one.
// The room and per-capture counter are clear so the relay can find the AES key
// and recreate its 12-byte GCM nonce, then fan out over WebRTC, JMED UDP, or WS.
export function liveMedia({ port, getRoom, isGuestAddress, send, publish, now = defaultNow }) {
  const udp = createSocket('udp4');
  let udpReady = false;
  let udpClosed = false;
  let boundUdpPort = null;
  let bindPromise = null;

  function hasOpenRtc(guest) {
    return guest?.info?.rtc?.channel.readyState === 'open' &&
      guest.info.rtc.peer.connectionState === 'connected';
  }

  function hasActiveUdpSpeaker(guest, nowPerf = performance.now()) {
    const spk = guest?.info?.udpSpeaker;
    return !!spk && (nowPerf - spk.lastSeen < UDP_TIMEOUT_MS);
  }

  function clearWatchdog(media) {
    if (!media?.watchdog) return;
    clearTimeout(media.watchdog);
    media.watchdog = null;
  }

  function armWatchdog(room) {
    const media = room.media;
    if (!media || room.live.transport !== 'opus') {
      clearWatchdog(media);
      return;
    }
    if (media.watchdog) return;
    const nowPerf = performance.now();
    let nextCheckMs = UDP_TIMEOUT_MS - (nowPerf - media.lastSeen);
    for (const guest of room.clients) {
      const spk = guest.info.udpSpeaker;
      if (spk && nowPerf - spk.lastSeen < UDP_TIMEOUT_MS) {
        nextCheckMs = Math.min(nextCheckMs, UDP_TIMEOUT_MS - (nowPerf - spk.lastSeen));
      }
    }
    const waitMs = Math.max(15, Math.ceil(nextCheckMs) + 15);
    media.watchdog = setTimeout(() => {
      media.watchdog = null;
      if (room.media !== media) return;
      refresh(room);
    }, waitMs);
    media.watchdog.unref?.();
  }

  function updateTransport(room, notifyState) {
    if (!room.media) return;
    if (!room.host) {
      for (const guest of room.clients) {
        if (guest.info.rtc) dropPeer(room, guest, false);
      }
    }
    const nowPerf = performance.now();
    const anyDirectGuest = [...room.clients].some(
      guest => hasOpenRtc(guest) || hasActiveUdpSpeaker(guest, nowPerf),
    );
    const useOpus = udpReady && !!room.host && room.clients.size >= 1 &&
      anyDirectGuest && (nowPerf - room.media.lastSeen < UDP_TIMEOUT_MS);
    const transport = useOpus ? 'opus' : 'pcm';
    const changed = room.live.transport !== transport;
    room.live.transport = transport;
    if (transport === 'opus') armWatchdog(room);
    else clearWatchdog(room.media);
    if (!changed) return;
    if (notifyState) publish(room);
    send(room.host, { type: 'media-mode', transport });
  }

  function refresh(room) {
    updateTransport(room, true);
  }

  function sync(room) {
    updateTransport(room, false);
  }

  function fanoutRoomOpus(room, opusV2, singleRtcPayload) {
    const nowPerf = performance.now();
    let jmedPacket = null;
    const rtcPayload = room.clients.size === 1 ? singleRtcPayload : opusV2;
    for (const guest of room.clients) {
      if (udpReady && hasActiveUdpSpeaker(guest, nowPerf)) {
        if (!jmedPacket) {
          jmedPacket = Buffer.allocUnsafe(8 + opusV2.length);
          jmedPacket.write('JMED', 0, 'ascii');
          jmedPacket.write(room.code, 4, 'ascii');
          opusV2.copy(jmedPacket, 8);
        }
        const spk = guest.info.udpSpeaker;
        udp.send(jmedPacket, spk.port, spk.address, () => {});
      } else if (hasOpenRtc(guest)) {
        const channel = guest.info.rtc.channel;
        if (channel.bufferedAmount < MAX_CHANNEL_BUFFERED_BYTES) {
          try {
            channel.send(rtcPayload);
          } catch {
            dropPeer(room, guest);
          }
        }
      } else if (!guest.info.directUdp && guest.readyState === 1) {
        sendLiveAudio(guest, opusV2, 10, room.live.delay ?? room.delay);
      }
    }
  }

  function relayWsOpus(room, buf) {
    if (!isValidOpusV2(buf)) return false;
    const opusV2 = ensureOpusV2Timestamp(buf, now());
    if (!room.media && room.live.transport !== 'ws-opus') {
      room.live.transport = 'ws-opus';
      publish(room);
    }
    fanoutRoomOpus(room, opusV2, opusV2);
    return true;
  }

  udp.on('message', (datagram, remote) => {
    // Native iOS speaker direct UDP subscription: "JSUB" + room[4] + token[4] (12 bytes).
    if (datagram.length === 12 &&
        datagram[0] === 0x4a && datagram[1] === 0x53 && datagram[2] === 0x55 && datagram[3] === 0x42) {
      if (!isRoomCodeBytes(datagram, 4)) return;
      const code = datagram.toString('ascii', 4, 8);
      const room = getRoom(code);
      if (!room) return;
      const token = datagram.subarray(8, 12);
      let matched = null;
      for (const guest of room.clients) {
        const guestToken = guest.info.udpTokenBytes;
        if (guestToken?.length === 4 && timingSafeEqual(guestToken, token)) {
          matched = guest;
          break;
        }
      }
      if (!matched) return;
      matched.info.udpSpeaker = {
        address: remote.address,
        port: remote.port,
        lastSeen: performance.now(),
      };
      const ack = Buffer.allocUnsafe(8);
      ack.write('JACK', 0, 'ascii');
      ack.write(code, 4, 'ascii');
      udp.send(ack, remote.port, remote.address, () => {});
      refresh(room);
      return;
    }

    // Receive-only Safari may conceal host ICE candidates. A local STUN
    // response gives it a usable UDP candidate without Internet access.
    if (isStunMessage(datagram)) {
      if (datagram.length < 20 || datagram.length > 256 || !isGuestAddress(remote.address)) return;
      try {
        const binding = parseMessage(datagram);
        if (binding?.messageMethod !== methods.BINDING || binding.messageClass !== classes.REQUEST) return;
        const response = new Message(methods.BINDING, classes.RESPONSE, binding.transactionId);
        response.setAttribute('XOR-MAPPED-ADDRESS', [remote.address, remote.port]).addFingerprint();
        udp.send(response.bytes, remote.port, remote.address, () => {});
      } catch {}
      return;
    }

    if (datagram.length < 24 || datagram.length > MAX_UDP_DATAGRAM_BYTES || !isRoomCodeBytes(datagram)) return;
    const room = getRoom(datagram.toString('ascii', 0, 4));
    const media = room?.media;
    if (!media || !room.live?.on || room.live.source !== 'iphone') return;
    const counter = datagram.readUInt32BE(4);
    if (counter <= media.counter - REPLAY_WINDOW || media.seen.has(counter)) return;
    const nonce = Buffer.alloc(12);
    datagram.copy(nonce, 0, 0, 8);
    let payload;
    try {
      const decipher = createDecipheriv('aes-128-gcm', media.key, nonce);
      decipher.setAuthTag(datagram.subarray(-16));
      payload = Buffer.concat([decipher.update(datagram.subarray(8, -16)), decipher.final()]);
    } catch {
      return;
    }
    if (!isValidOpusPayload(payload)) return;

    media.seen.add(counter);
    if (counter > media.counter) {
      media.counter = counter;
      const floor = counter - REPLAY_WINDOW;
      for (const seen of media.seen) if (seen <= floor) media.seen.delete(seen);
    }
    media.lastSeen = performance.now();
    if (room.live.transport !== 'opus') refresh(room);
    if (!payload.length || room.live.transport !== 'opus') return;

    const v2 = isValidOpusV2(payload);
    const serverTs = now();
    const opusV2 = v2 ? ensureOpusV2Timestamp(payload, serverTs) : wrapOpusV1ToV2(payload, serverTs);
    const singleRtcPayload = v2 ? opusV2 : payload;
    fanoutRoomOpus(room, opusV2, singleRtcPayload);
  });

  udp.on('error', error => {
    udpReady = false;
    boundUdpPort = null;
    console.warn('Opus UDP unavailable. Using WebSocket audio.', error.message);
  });
  udp.unref();

  function bind(targetPort) {
    if (bindPromise) return bindPromise;
    bindPromise = new Promise(resolve => {
      if (udpClosed) return resolve(false);
      const onError = () => {
        udp.off('listening', onListening);
        udpReady = false;
        boundUdpPort = null;
        resolve(false);
      };
      const onListening = () => {
        udp.off('error', onError);
        udpReady = true;
        const addr = udp.address();
        boundUdpPort = typeof addr === 'object' && addr ? addr.port : targetPort;
        resolve(true);
      };
      udp.once('error', onError);
      udp.once('listening', onListening);
      try {
        udp.bind(targetPort, '0.0.0.0');
      } catch {
        udp.off('error', onError);
        udp.off('listening', onListening);
        udpReady = false;
        boundUdpPort = null;
        resolve(false);
      }
    });
    return bindPromise;
  }

  if (typeof port === 'number' && port > 0) void bind(port);

  function udpPort() {
    return udpReady && boundUdpPort ? boundUdpPort : undefined;
  }

  function dropPeer(room, socket, notify = true) {
    const rtc = socket?.info?.rtc;
    if (!rtc) return;
    socket.info.rtc = null;
    clearTimeout(rtc.timeout);
    for (const sub of rtc.subs) {
      try { sub.unSubscribe?.(); } catch {}
    }
    try { rtc.channel.close(); } catch {}
    try { rtc.peer.close().catch(() => {}); } catch {}
    if (notify) refresh(room);
    else sync(room);
  }

  function end(room) {
    clearWatchdog(room.media);
    room.media = null;
    for (const guest of room.clients) dropPeer(room, guest, false);
  }

  async function offer(room, socket, message) {
    if (!room.media || !room.host || room.live.startedAt !== message.startedAt ||
        !room.clients.has(socket) || typeof message.sdp !== 'string' || message.sdp.length > 16000) return;
    if (!/^m=application [^\r\n]*UDP\/DTLS\/SCTP /m.test(message.sdp) ||
        message.sdp.match(/^m=/gm)?.length !== 1) return;
    if (socket.info.rtc) dropPeer(room, socket, false);

    const peer = new RTCPeerConnection({
      iceServers: [], iceUseDefaultStunServer: false, iceLite: true,
      iceUseIpv6: false, iceUseTcp: false, iceAdditionalHostAddresses: ['127.0.0.1'],
    });
    peer.on?.('error', () => {});
    const channel = peer.createDataChannel('audio', {
      negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
    });
    channel.on?.('error', () => {});
    const subs = [];
    const timeout = setTimeout(() => dropPeer(room, socket), 7000);
    timeout.unref?.();
    const rtc = { peer, channel, timeout, subs };
    socket.info.rtc = rtc;
    subs.push(channel.stateChanged.subscribe(state => {
      if (socket.info.rtc !== rtc) return;
      if (state === 'open') clearTimeout(rtc.timeout);
      refresh(room);
    }));
    subs.push(peer.connectionStateChange.subscribe(state => {
      if (socket.info.rtc !== rtc) return;
      if (state === 'failed' || state === 'closed') {
        dropPeer(room, socket);
      } else {
        refresh(room);
      }
    }));

    try {
      await peer.setRemoteDescription({ type: 'offer', sdp: message.sdp });
      if (socket.info.rtc !== rtc) return;
      await peer.setLocalDescription(await peer.createAnswer());
      if (socket.info.rtc === rtc) {
        send(socket, { type: 'rtc-answer', startedAt: message.startedAt, sdp: peer.localDescription.sdp });
      }
    } catch {
      if (socket.info.rtc === rtc) dropPeer(room, socket);
    }
  }

  function start(room, key) {
    end(room);
    if (!udpReady || typeof key !== 'string' || !/^[a-f0-9]{32}$/i.test(key)) return;
    room.media = {
      key: Buffer.from(key, 'hex'),
      seen: new Set(),
      counter: -1,
      lastSeen: -Infinity,
      watchdog: null,
    };
    room.live.rtc = true;
    room.live.transport = 'pcm';
  }

  function close() {
    if (udpClosed) return;
    udpClosed = true;
    udpReady = false;
    boundUdpPort = null;
    try { udp.close(); } catch {}
  }

  return { bind, udpPort, start, end, refresh, sync, offer, dropPeer, relayWsOpus, close };
}
