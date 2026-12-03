// Joint Speaker — sync server.
// Serves the web app, keeps a shared clock, relays live audio from the host
// to every phone in the room, and stores uploaded songs for file playback.

import http from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { liveMedia, sendLiveAudio, OPUS_V2_MAGIC } from './realtime-media.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const PUBLIC_REAL = realpathSync(PUBLIC_DIR);
const OPUS_MODULE = new URL(import.meta.resolve('libopus-wasm'));
const OPUS_FILES = new Map([
  ['/vendor/opus/index.js', OPUS_MODULE],
  ['/vendor/opus/generated/libopus.generated.mjs', new URL('./generated/libopus.generated.mjs', OPUS_MODULE)],
]);

const rawPort = process.env.PORT;
const parsedPort = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : 3000;
const PORT = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3000;
let boundPort = PORT;

const MAX_ROOMS = 1000;
const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const LIVE_HEADER_BYTES = 24;
const MAX_LIVE_FRAMES = 192000;
const DEFAULT_ROOM_DELAY_MS = 140;
const MIN_ROOM_DELAY_MS = 40;
const MAX_ROOM_DELAY_MS = 5000;
const PLAY_LEAD_MS = 380; // how far in the future a "play" starts, so every phone can schedule it
const SEEK_LEAD_MS = 220;
const PAUSE_LEAD_MS = 100;
const BEEPS_LEAD_MS = 300;
const IPHONE_START_DELAY_MS = 45;
const IPHONE_MIN_DELAY_MS = 25;
const IPHONE_MAX_DELAY_MS = 240;
const MAX_TRACK_OFFSET_SEC = 24 * 3600;

/** Server clock: milliseconds, sub-ms precision. Every device syncs to this. */
const now = () => performance.timeOrigin + performance.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

function normalizeAddress(address) {
  if (!address) return null;
  const stripped = address.replace(/^::ffff:/i, '');
  return stripped === '::1' ? '127.0.0.1' : stripped;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function validHostKey(room, candidate) {
  if (!room || typeof candidate !== 'string' || candidate.length !== room.hostKey.length) return false;
  return crypto.timingSafeEqual(Buffer.from(room.hostKey, 'utf8'), Buffer.from(candidate, 'utf8'));
}

function isValidLivePacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < LIVE_HEADER_BYTES) return false;
  if (buf[0] !== 1) return false;
  const ch = buf[1];
  if (ch < 1 || ch > 2) return false;
  const sr = buf.readUInt32LE(4);
  if (sr < 8000 || sr > 384000) return false;
  const frames = buf.readUInt32LE(12);
  if (!frames || frames > MAX_LIVE_FRAMES) return false;
  if (!Number.isFinite(buf.readDoubleLE(16))) return false;
  return buf.length === LIVE_HEADER_BYTES + frames * ch * 2;
}

/** @type {Map<string, Room>} */
const rooms = new Map();
const media = liveMedia({
  getRoom: code => rooms.get(code),
  isGuestAddress: address => {
    const target = normalizeAddress(address);
    return !!target && [...wss.clients].some(ws =>
      ws.info.role === 'listener' && ws.info.room && ws.info.address === target);
  },
  send,
  publish: broadcastState,
  now,
});

function destroyRoom(room) {
  rooms.delete(room.code);
  if (room.membersTimer) {
    clearTimeout(room.membersTimer);
    room.membersTimer = null;
  }
  media.end(room);
  room.track = null;
}

function pruneIdleRooms(cutoff) {
  for (const [, room] of rooms) {
    if (room.emptySince !== null && room.emptySince <= cutoff) destroyRoom(room);
  }
}

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function createRoom() {
  if (rooms.size >= MAX_ROOMS) {
    // Reclaim the oldest empty room if at capacity.
    let oldest = null;
    for (const room of rooms.values()) {
      if (room.emptySince !== null && (!oldest || room.emptySince < oldest.emptySince)) oldest = room;
    }
    if (oldest) destroyRoom(oldest);
    if (rooms.size >= MAX_ROOMS) return null;
  }
  const room = {
    code: makeCode(),
    hostKey: crypto.randomBytes(16).toString('hex'),
    host: null,
    clients: new Set(),
    delay: DEFAULT_ROOM_DELAY_MS,
    live: { on: false },
    track: null, // { id, name, type, data }
    playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
    emptySince: null,
    membersTimer: null,
  };
  rooms.set(room.code, room);
  return room;
}

function currentPos(room, at = now()) {
  const pb = room.playback;
  if (!pb.playing) return pb.offset;
  return pb.offset + Math.max(0, at - pb.startAt) / 1000;
}

function publicState(room) {
  return {
    room: room.code,
    delay: room.live.delay ?? room.delay,
    live: room.live,
    track: room.track
      ? { id: room.track.id, name: room.track.name, url: `/track/${room.code}/${room.track.id}` }
      : null,
    playback: room.playback,
    hostOnline: !!room.host,
    speakers: room.clients.size + (room.host ? 1 : 0),
  };
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function everyone(room) {
  const list = [...room.clients];
  if (room.host) list.push(room.host);
  return list;
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const ws of everyone(room)) if (ws.readyState === 1) ws.send(data);
}

function broadcastState(room) {
  broadcast(room, { type: 'state', state: publicState(room) });
  queueMembers(room);
}

function updatePhoneDelay(room, ws, message) {
  const live = room.live;
  const adaptive = live.on && (live.source === 'iphone' || live.transport === 'opus' || live.transport === 'ws-opus');
  if (!adaptive || room.clients.size < 2 || !room.clients.has(ws) || message.phoneStart !== live.startedAt) return;
  const currentDelay = live.delay ?? room.delay;
  const t = now();
  ws.info.phoneTiming = Number.isFinite(message.phoneLead)
    ? { startedAt: live.startedAt, lead: clamp(message.phoneLead, 0, IPHONE_MAX_DELAY_MS), at: t }
    : null;

  const listeners = [...room.clients].filter(guest => !['paused', 'muted'].includes(guest.info.audio));
  const reports = listeners.map((guest) => guest.info.phoneTiming)
    .filter((report) => report?.startedAt === live.startedAt && t - report.at < 3000);
  if (!reports.length) return;
  const lead = Math.max(...reports.map((report) => report.lead));
  const target = clamp(Math.ceil((lead + 10) / 5) * 5, IPHONE_MIN_DELAY_MS, IPHONE_MAX_DELAY_MS);
  if (target < currentDelay && reports.length < listeners.length) return;
  const active = live.ramp && t < live.ramp.at + live.ramp.duration + IPHONE_MAX_DELAY_MS;
  let from = currentDelay;
  if (active) {
    if (live.ramp.from <= currentDelay || target <= currentDelay) return;
    const progress = clamp((t - live.ramp.at) / live.ramp.duration, 0, 1);
    from = live.ramp.from + (currentDelay - live.ramp.from) * progress;
    // A higher requirement can also slow a descent before we cross it.
  }
  const change = target - from;
  if (!active && change < 5 && change > -10) return;

  // Every guest transitions at the same capture timestamp. Slew the change
  // across multiple packets to keep their samples contiguous.
  live.ramp = {
    from,
    at: active ? t : t + 100,
    duration: Math.max(800, Math.abs(change) * (change > 0 ? 30 : 100)),
  };
  live.delay = target;
  broadcastState(room);
}

function queueMembers(room) {
  if (room.membersTimer) return;
  room.membersTimer = setTimeout(() => {
    room.membersTimer = null;
    if (!room.host || rooms.get(room.code) !== room) return;
    const members = everyone(room).map((ws) => ({
      id: ws.info.id,
      name: ws.info.name,
      host: ws === room.host,
      audio: ws.info.audio,
      rtt: ws.info.rtt,
      ready: ws.info.ready,
      nudge: ws.info.nudge,
    }));
    send(room.host, { type: 'members', members });
  }, 300);
  room.membersTimer.unref?.();
}

function leaveRoom(ws) {
  const code = ws.info.room;
  if (!code) return;
  ws.info.room = null;
  ws.info.udpSpeaker = null;
  ws.info.directUdp = false;
  const room = rooms.get(code);
  if (!room) return;
  if (room.host === ws) {
    media.end(room);
    room.host = null;
    room.live = { on: false };
  }
  room.clients.delete(ws);
  media.dropPeer(room, ws, false);
  media.sync(room);
  if (!room.host && room.clients.size === 0) room.emptySince = Date.now();
  broadcastState(room);
}

// ---------------------------------------------------------------- WebSocket

function handleHello(ws, m) {
  ws.info.name = (typeof m.name === 'string' && m.name.trim() ? m.name.trim() : 'Phone').slice(0, 24);
  if (typeof m.clientId === 'string' && m.clientId.trim()) {
    ws.info.id = m.clientId.trim().slice(0, 64);
  }

  let room;
  if (m.role === 'host') {
    const requested = typeof m.room === 'string' ? rooms.get(m.room.toUpperCase()) : null;
    room = validHostKey(requested, m.hostKey) ? requested : createRoom();
    if (!room) {
      send(ws, { type: 'error', code: 'server-busy', message: 'Too many active parties right now' });
      return;
    }
    if (room.host && room.host !== ws) {
      // Same host reconnecting from a new socket: retire the old one.
      const old = room.host;
      media.end(room);
      room.live = { on: false };
      old.info.room = null;
      try { old.close(4000, 'replaced'); } catch {}
    }
    room.host = ws;
    ws.info.role = 'host';
  } else {
    room = typeof m.room === 'string' ? rooms.get(m.room.trim().toUpperCase()) : null;
    if (!room) {
      send(ws, { type: 'error', code: 'no-room', message: 'No party with that code' });
      return;
    }
    // Drop a stale socket for the same device, if it's still around.
    for (const other of room.clients) {
      if (other.info.id === ws.info.id && other !== ws) {
        room.clients.delete(other);
        other.info.udpSpeaker = null;
        other.info.directUdp = false;
        media.dropPeer(room, other, false);
        other.info.room = null;
        try { other.close(4000, 'replaced'); } catch {}
      }
    }
    room.clients.add(ws);
    ws.info.role = 'listener';
  }
  room.emptySince = null;
  ws.info.room = room.code;
  media.sync(room);
  const activeUdpPort = media.udpPort();
  send(ws, {
    type: 'welcome',
    role: ws.info.role,
    room: room.code,
    hostKey: ws.info.role === 'host' ? room.hostKey : undefined,
    udpToken: ws.info.role === 'listener' ? ws.info.udpToken : undefined,
    udpPort: ws.info.role === 'listener' && activeUdpPort ? activeUdpPort : undefined,
    state: publicState(room),
  });
  broadcastState(room);
}

function handleHostCommand(room, m) {
  const t = now();
  switch (m.type) {
    case 'end': {
      const sockets = everyone(room);
      destroyRoom(room);
      for (const socket of sockets) {
        socket.info.room = null;
        socket.info.udpSpeaker = null;
        socket.info.directUdp = false;
        send(socket, { type: 'ended' });
        try { socket.close(4001, 'party ended'); } catch {}
      }
      return;
    }
    case 'set':
      if (!Number.isFinite(m.delay)) return;
      room.delay = clamp(Math.round(m.delay), MIN_ROOM_DELAY_MS, MAX_ROOM_DELAY_MS);
      break;
    case 'live':
      for (const guest of room.clients) guest.info.phoneTiming = null;
      if (m.on) {
        room.live = m.source === 'iphone'
          ? { on: true, source: 'iphone', startedAt: t, delay: IPHONE_START_DELAY_MS }
          : { on: true, startedAt: t };
      } else {
        room.live = { on: false };
      }
      if (room.live.source === 'iphone') media.start(room, m.mediaKey);
      else media.end(room);
      if (room.live.on && room.playback.playing) {
        room.playback = { playing: false, startAt: 0, offset: currentPos(room, t), pauseAt: t };
      }
      break;
    case 'media-disable':
      if (!room.media) return;
      media.end(room);
      delete room.live.rtc;
      delete room.live.transport;
      break;
    case 'play': {
      if (!room.track) return;
      media.end(room);
      room.live = { on: false };
      const rawOffset = Number.isFinite(m.offset) ? m.offset : currentPos(room, t);
      const offset = clamp(rawOffset, 0, MAX_TRACK_OFFSET_SEC);
      room.playback = { playing: true, startAt: t + PLAY_LEAD_MS, offset, pauseAt: 0 };
      break;
    }
    case 'pause': {
      if (!room.playback.playing) return;
      if (t < room.playback.startAt) {
        room.playback = { playing: false, startAt: 0, offset: room.playback.offset, pauseAt: 0 };
      } else {
        const at = t + PAUSE_LEAD_MS;
        room.playback = { playing: false, startAt: 0, offset: currentPos(room, at), pauseAt: at };
      }
      break;
    }
    case 'seek': {
      if (!room.track) return;
      const rawOffset = Number(m.offset);
      const offset = Number.isFinite(rawOffset) ? clamp(rawOffset, 0, MAX_TRACK_OFFSET_SEC) : 0;
      room.playback = room.playback.playing
        ? { playing: true, startAt: t + SEEK_LEAD_MS, offset, pauseAt: 0 }
        : { playing: false, startAt: 0, offset, pauseAt: 0 };
      break;
    }
    case 'stop':
      room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
      break;
    case 'beeps':
      broadcast(room, { type: 'beeps', at: t + BEEPS_LEAD_MS, count: 12, interval: 500 });
      return;
    default:
      return;
  }
  broadcastState(room);
}

function onMessage(ws, data, isBinary) {
  const room = ws.info.room ? rooms.get(ws.info.room) : undefined;

  if (isBinary) {
    if (!room || room.host !== ws || !room.live.on || !room.clients.size) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!buf.length) return;
    if (buf[0] === OPUS_V2_MAGIC) {
      media.relayWsOpus(room, buf);
      return;
    }
    // Live PCM v1 packet from the host: validate framing, then fan it out untouched.
    if (room.live.transport === 'opus' || !isValidLivePacket(buf)) return;
    const durationMs = 1000 * buf.readUInt32LE(12) / buf.readUInt32LE(4);
    for (const c of room.clients) {
      if (!c.info.directUdp && c.readyState === 1) {
        sendLiveAudio(c, buf, durationMs, room.live.delay ?? room.delay);
      }
    }
    return;
  }

  const rxTs = now();
  let m;
  try {
    m = JSON.parse(data.toString());
  } catch {
    return;
  }
  if (!m || typeof m !== 'object') return;

  if (m.type === 'ping') {
    if (!Number.isFinite(m.t0)) return;
    // Answer immediately with the server receive/send midpoint for NTP clock sync.
    send(ws, { type: 'pong', t0: m.t0, ts: (rxTs + now()) / 2 });
    if (room?.host === ws) media.refresh(room);
    return;
  }
  if (m.type === 'hello') {
    if (!room) handleHello(ws, m);
    return;
  }
  if (!room) return;

  if (m.type === 'rtc-offer') return void media.offer(room, ws, m);
  if (m.type === 'rtc-stop' && room.live.startedAt === m.startedAt) return media.dropPeer(room, ws);

  if (m.type === 'status') {
    if (typeof m.name === 'string' && m.name.trim()) ws.info.name = m.name.trim().slice(0, 24);
    if (['ready', 'paused', 'muted'].includes(m.audio)) ws.info.audio = m.audio;
    ws.info.rtt = Number.isFinite(m.rtt) && m.rtt >= 0 ? Math.round(m.rtt) : null;
    ws.info.ready = typeof m.ready === 'string' && m.ready ? m.ready.slice(0, 64) : null;
    ws.info.nudge = Number.isFinite(m.nudge) ? clamp(Math.round(m.nudge), -1000, 1000) : 0;
    if (typeof m.directUdp === 'boolean') {
      const wasDirect = ws.info.directUdp;
      ws.info.directUdp = m.directUdp;
      if (wasDirect && !m.directUdp) {
        ws.info.udpSpeaker = null;
        media.refresh(room);
      }
    }
    updatePhoneDelay(room, ws, m);
    queueMembers(room);
    return;
  }
  if (ws === room.host) handleHostCommand(room, m);
}

// --------------------------------------------------------------------- HTTP

function lanRank(ip) {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return 0;
  const m = ip.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return 0;
  if (ip.startsWith('169.254.')) return 2;
  return 1;
}

function lanUrls(port = boundPort) {
  const addrsList = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) addrsList.push(a.address);
    }
  }
  addrsList.sort((a, b) => lanRank(a) - lanRank(b));
  return addrsList.map(ip => `http://${ip}:${port}`);
}

function json(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': payload.length,
    ...extraHeaders,
  });
  res.end(payload);
}

function methodNotAllowed(res, allow) {
  res.writeHead(405, { 'Allow': allow, 'Content-Length': 0 });
  res.end();
}

function sniffAudioMime(buf, name) {
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'audio/mpeg';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (buf.length >= 12 &&
      buf.subarray(0, 4).equals(Buffer.from('RIFF')) &&
      buf.subarray(8, 12).equals(Buffer.from('WAVE'))) return 'audio/wav';
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from('fLaC'))) return 'audio/flac';
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from('OggS'))) return 'audio/ogg';
  if (buf.length >= 8 && buf.subarray(4, 8).equals(Buffer.from('ftyp'))) return 'audio/mp4';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'audio/webm';
  const ext = path.extname(name).toLowerCase();
  return MIME[ext]?.startsWith('audio/') ? MIME[ext] : 'application/octet-stream';
}

function resolveTrackMime(headerType, name, buf) {
  const clean = String(headerType || '').split(';')[0].trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream' &&
      /^(audio\/[a-z0-9.+-]+|video\/(mp4|webm|ogg)|application\/ogg)$/.test(clean)) {
    return clean;
  }
  return sniffAudioMime(buf, name);
}

async function handleUpload(req, res, url) {
  const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
  if (!validHostKey(room, req.headers['x-host-key'])) {
    req.resume();
    return json(res, 403, { error: 'Only the host can add songs' }, { 'Connection': 'close' });
  }
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_UPLOAD_BYTES) {
    req.resume();
    return json(res, 413, { error: 'File too big (max 80 MB)' }, { 'Connection': 'close' });
  }

  const chunks = [];
  let size = 0;
  let tooBig = false;
  let aborted = false;
  const onAbort = () => { aborted = true; };
  req.on('aborted', onAbort);

  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) {
        tooBig = true;
        break;
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (aborted || req.destroyed || err?.code === 'ECONNRESET' || err?.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    throw err;
  } finally {
    req.off('aborted', onAbort);
  }

  if (tooBig) {
    req.resume();
    return json(res, 413, { error: 'File too big (max 80 MB)' }, { 'Connection': 'close' });
  }
  if (aborted || !req.complete || res.writableEnded) return;
  if (rooms.get(room.code) !== room) return json(res, 404, { error: 'Party ended' });
  if (!size) return json(res, 400, { error: 'That file is empty' });

  const rawName = String(url.searchParams.get('name') || 'Untitled').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const data = Buffer.concat(chunks, size);
  room.track = {
    id: crypto.randomBytes(6).toString('hex'),
    name: (rawName || 'Untitled').slice(0, 120),
    type: resolveTrackMime(req.headers['content-type'], rawName, data),
    data,
  };
  media.end(room);
  room.live = { on: false };
  room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
  broadcastState(room);
  json(res, 200, { id: room.track.id });
}

function parseByteRange(rangeHeader, total) {
  if (!rangeHeader) return { kind: 'full' };
  if (!/^bytes=/i.test(rangeHeader)) return { kind: 'full' };
  const spec = rangeHeader.slice(6).trim();
  if (!spec || spec.includes(',')) return { kind: 'unsatisfiable' };
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return { kind: 'unsatisfiable' };

  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', start: Math.max(0, total - suffix), end: total - 1 };
  }

  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= total) return { kind: 'unsatisfiable' };
  if (!match[2]) return { kind: 'partial', start, end: total - 1 };

  const rawEnd = Number(match[2]);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(rawEnd, total - 1) };
}

async function sendBuffer(req, res, status, headers, buf) {
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    ...headers,
    'Content-Length': buf.length,
  });
  if (req.method === 'HEAD' || buf.length === 0) {
    res.end();
    return;
  }
  if (buf.length <= STREAM_CHUNK_BYTES) {
    res.end(buf);
    return;
  }
  for (let offset = 0; offset < buf.length; offset += STREAM_CHUNK_BYTES) {
    if (res.destroyed || res.writableEnded) return;
    const end = Math.min(offset + STREAM_CHUNK_BYTES, buf.length);
    const chunk = buf.subarray(offset, end);
    if (end === buf.length) {
      res.end(chunk);
      return;
    }
    if (!res.write(chunk)) {
      await new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          res.off('error', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
        res.on('error', done);
      });
    }
  }
}

async function handleTrack(req, res, roomCode, trackId) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
  const room = rooms.get(roomCode);
  const track = room && room.track;
  if (!track || track.id !== trackId) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Not found');
  }

  const total = track.data.length;
  const baseHeaders = {
    'Content-Type': track.type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  const parsed = parseByteRange(req.headers.range, total);
  if (parsed.kind === 'unsatisfiable') {
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${total}`,
      'Content-Length': 0,
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end();
  }
  if (parsed.kind === 'partial') {
    const slice = track.data.subarray(parsed.start, parsed.end + 1);
    return sendBuffer(req, res, 206, {
      ...baseHeaders,
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
    }, slice);
  }
  return sendBuffer(req, res, 200, baseHeaders, track.data);
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Bad request');
  }
  if (decoded.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Bad request');
  }
  if (decoded.includes('\\')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Forbidden');
  }

  const rel = decoded === '/' ? '/index.html' : decoded;
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Forbidden');
  }
  const relSegments = path.relative(PUBLIC_DIR, file).split(path.sep);
  if (relSegments.some(seg => seg.startsWith('.'))) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : 'Not found');
  }

  try {
    const st = await stat(file);
    if (!st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      return res.end(req.method === 'HEAD' ? undefined : 'Not found');
    }
    const resolved = await realpath(file);
    if (!resolved.startsWith(PUBLIC_REAL + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      return res.end(req.method === 'HEAD' ? undefined : 'Forbidden');
    }
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'Content-Length': st.size, 'X-Content-Type-Options': 'nosniff' });
      return res.end();
    }
    const body = await readFile(resolved);
    await sendBuffer(req, res, 200, headers, body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://local');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end('Bad request');
  }
  const p = url.pathname;
  const isRead = req.method === 'GET' || req.method === 'HEAD';

  try {
    if (p === '/api/upload') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      return await handleUpload(req, res, url);
    }
    if (p === '/api/info') {
      if (!isRead) return methodNotAllowed(res, 'GET, HEAD');
      const payload = Buffer.from(JSON.stringify({ lan: lanUrls(), port: boundPort }));
      return await sendBuffer(req, res, 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }, payload);
    }
    if (OPUS_FILES.has(p)) {
      if (!isRead) return methodNotAllowed(res, 'GET, HEAD');
      const body = await readFile(OPUS_FILES.get(p));
      return await sendBuffer(req, res, 200, {
        'Content-Type': MIME['.js'],
        'Cache-Control': 'no-cache',
      }, body);
    }
    if (p === '/qr.svg') {
      if (!isRead) return methodNotAllowed(res, 'GET, HEAD');
      const text = String(url.searchParams.get('text') || '').trim().slice(0, 300);
      if (!text) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end(req.method === 'HEAD' ? undefined : 'Missing text parameter');
      }
      const svg = Buffer.from(await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0E0B2B', light: '#00000000' },
      }));
      return await sendBuffer(req, res, 200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'no-store',
      }, svg);
    }
    const trackMatch = p.match(/^\/track\/([A-Z]{4})\/([a-f0-9]+)$/);
    if (trackMatch) return await handleTrack(req, res, trackMatch[1], trackMatch[2]);
    if (isRead) return await serveStatic(req, res, p);
    return methodNotAllowed(res, 'GET, HEAD');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end();
  }
});

server.on('connection', (socket) => {
  socket.setNoDelay(true);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const udpTokenBytes = crypto.randomBytes(4);
  ws.info = {
    id: crypto.randomUUID(),
    name: 'Phone',
    role: null,
    room: null,
    rtt: null,
    ready: null,
    nudge: 0,
    directUdp: false,
    udpTokenBytes,
    udpToken: udpTokenBytes.toString('hex'),
    udpSpeaker: null,
    address: normalizeAddress(req.socket.remoteAddress),
  };
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data, isBinary) => onMessage(ws, data, isBinary));
  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => {});
});

// Drop dead sockets and forget rooms nobody has used for a while.
const sweepTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
  pruneIdleRooms(Date.now() - 15 * 60 * 1000);
}, 15000);
sweepTimer.unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use — Joint Speaker (or another app) is probably already running.`);
    console.error(`  Open http://localhost:${PORT}, or stop the other one first.`);
    console.error(`  To use a different port:  PORT=3001 npm start\n`);
    process.exit(1);
  }
  throw err;
});
wss.on('error', () => {}); // listen errors are reported once, above

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(sweepTimer);
  for (const room of [...rooms.values()]) destroyRoom(room);
  media.close();
  for (const ws of wss.clients) {
    try { ws.terminate(); } catch {}
  }
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

server.listen(PORT, '0.0.0.0', async () => {
  const addr = server.address();
  boundPort = typeof addr === 'object' && addr ? addr.port : PORT;
  await media.bind(boundPort);
  console.log('\n  Joint Speaker is running.\n');
  console.log(`  On this computer:   http://localhost:${boundPort}`);
  for (const u of lanUrls(boundPort)) console.log(`  On phones (Wi-Fi):  ${u}`);
  console.log('\n  Phones must be on the same Wi-Fi as this computer.\n');
});
