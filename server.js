// Joint Speaker — sync server for a computer or an online host.
// Serves the web app and carries the connections; the party logic itself
// (rooms, the shared clock, the live relay, Auto-sync) is hub.cjs, which the
// iPhone app runs too.
//
// A party can also be a Spotify speaker (spotify.js), when this computer has
// librespot: Spotify plays into the server and every phone plays it together.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import hubModule from './hub.cjs';
import { SpotifySpeaker, findLibrespot } from './spotify.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const MB = 1024 * 1024;
const LIBRESPOT = findLibrespot();
const SPOTIFY_CACHE = path.join(os.homedir(), '.joint-speaker', 'spotify'); // the Spotify sign-in
// Behind a hosting provider's proxy (Render, Railway, Fly…) the visitor's
// address arrives in X-Forwarded-For instead of on the socket.
const TRUST_PROXY = !!(process.env.TRUST_PROXY || process.env.RENDER || process.env.FLY_APP_NAME || process.env.RAILWAY_ENVIRONMENT);

// Limits that keep one busy party (or one bad actor) from sinking a shared
// server; only the ones set in the environment override the hub's defaults.
const limits = {};
for (const [key, name, scale] of [
  ['maxUploadBytes', 'MAX_UPLOAD_MB', MB],
  ['maxTotalUploadBytes', 'MAX_TOTAL_UPLOAD_MB', MB],
  ['maxRooms', 'MAX_ROOMS', 1],
  ['maxRoomSpeakers', 'MAX_ROOM_SPEAKERS', 1],
  ['roomsPerIpPerHour', 'ROOMS_PER_IP_PER_HOUR', 1],
  ['maxSpotifySpeakers', 'MAX_SPOTIFY_SPEAKERS', 1],
]) {
  if (Number(process.env[name])) limits[key] = Number(process.env[name]) * scale;
}

const hub = hubModule.createHub({
  /** Server clock: milliseconds, sub-ms precision. Every device syncs to this. */
  now: () => performance.timeOrigin + performance.now(),
  randomInt: (n) => crypto.randomInt(n),
  randomHex: (bytes) => crypto.randomBytes(bytes).toString('hex'),
  uuid: () => crypto.randomUUID(),
  log: (...args) => console.log(...args),
  timingLog: !!process.env.TIMING_LOG,
  spotify: LIBRESPOT
    ? { create: (o) => new SpotifySpeaker({ bin: LIBRESPOT, cacheDir: SPOTIFY_CACHE, ...o }) }
    : null,
  limits,
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

// --------------------------------------------------------------------- HTTP

function lanUrls() {
  const urls = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${PORT}`);
    }
  }
  return urls;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handleUpload(req, res, url) {
  const code = url.searchParams.get('room');
  const declared = Number(req.headers['content-length']) || 0;
  const check = hub.uploadBudget(code, req.headers['x-host-key'], declared);
  if (check.status !== 200) {
    req.resume();
    return json(res, check.status, { error: check.error });
  }
  const chunks = [];
  let size = 0;
  let over = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > check.budget) {
      over = true;
      break;
    }
    chunks.push(chunk);
  }
  if (over && size > hub.limits.maxUploadBytes) return json(res, check.tooBig.status, { error: check.tooBig.error });
  if (over) return json(res, check.busy.status, { error: check.busy.error });
  if (!size) return json(res, 400, { error: 'That file is empty' });

  const id = hub.setTrack(code, {
    name: url.searchParams.get('name'),
    type: req.headers['content-type'],
    data: Buffer.concat(chunks),
  });
  json(res, 200, { id });
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end();
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  try {
    if (req.method === 'POST' && p === '/api/upload') return await handleUpload(req, res, url);
    if (p === '/api/info') return json(res, 200, { lan: lanUrls(), port: PORT });
    if (p === '/healthz') return json(res, 200, { ok: true, rooms: hub.rooms.size });
    // What every party is doing, for finding sync problems. Off unless asked for.
    if (p === '/debug' && process.env.DEBUG_PAGE) return json(res, 200, { hub: hub.debug() });
    if (p === '/qr.svg') {
      const text = String(url.searchParams.get('text') || '').slice(0, 300);
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0E0B2B', light: '#00000000' },
      });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }
    const trackMatch = p.match(/^\/track\/([A-Z]{4})\/([a-f0-9]+)$/);
    if (trackMatch) {
      const room = hub.rooms.get(trackMatch[1]);
      const track = room && room.track;
      if (!track || track.id !== trackMatch[2]) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': track.type,
        'Content-Length': track.data.length,
        'Cache-Control': 'private, max-age=3600',
      });
      return res.end(track.data);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(res, p);
    res.writeHead(405);
    res.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// A live packet is ~8 KB (2048 stereo frames); nothing legitimate is bigger than this.
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });

wss.on('connection', (ws, req) => {
  hub.connect(ws, clientIp(req));
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data, isBinary) => hub.message(ws, data, isBinary));
  ws.on('close', () => hub.disconnect(ws));
  ws.on('error', () => {});
});

// Drop dead sockets and forget rooms nobody has used for a while.
setInterval(() => hub.sweep(), 15000);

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

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Joint Speaker is running.\n');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  On phones (Wi-Fi):  ${u}`);
  console.log('\n  Phones must be on the same Wi-Fi as this computer.\n');
  if (LIBRESPOT) console.log('  Spotify speaker: on (librespot found)\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    hub.shutdown();
    process.exit(0);
  });
}
