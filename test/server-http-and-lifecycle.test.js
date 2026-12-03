import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function message(socket, matches) {
  return new Promise((resolve) => {
    function receive(data, binary) {
      const value = binary ? data : JSON.parse(data);
      if (!matches(value, binary)) return;
      socket.off('message', receive);
      resolve(value);
    }
    socket.on('message', receive);
  });
}

async function waitForBannerPort(stream) {
  let out = '';
  for await (const chunk of stream) {
    out += chunk.toString('utf8');
    const match = out.match(/http:\/\/localhost:(\d+)/);
    if (match) return Number(match[1]);
  }
  throw new Error(`Server exited before printing banner: ${out}`);
}

async function startServer(t) {
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([once(proc, 'exit'), wait(1500)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
  });
  const port = await waitForBannerPort(proc.stdout);
  proc.stdout.resume();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function join(role, room, hostKey, extra = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const reply = message(socket, (m, bin) => !bin && (m.type === 'welcome' || m.type === 'error'));
    socket.send(JSON.stringify({ type: 'hello', role, room, hostKey, ...extra }));
    return { socket, reply: await reply };
  }

  return { port, baseUrl, join };
}

function rawHttpGet(port, rawTarget, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const hdrLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      sock.write(`GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${hdrLines}\r\n`);
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', reject);
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const statusMatch = raw.match(/^HTTP\/1\.1 (\d{3})/);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, raw });
    });
  });
}

test('ephemeral PORT=0, /api/info, /qr.svg, /vendor/opus, and static security', { timeout: 8000 }, async (t) => {
  const { port, baseUrl } = await startServer(t);
  assert.ok(port > 0 && port !== 3000 || process.env.PORT === '3000');

  // /api/info GET, HEAD, POST
  const infoRes = await fetch(`${baseUrl}/api/info`);
  assert.equal(infoRes.status, 200);
  assert.equal(infoRes.headers.get('x-content-type-options'), 'nosniff');
  const info = await infoRes.json();
  assert.equal(info.port, port);
  assert.ok(Array.isArray(info.lan));

  const headInfo = await fetch(`${baseUrl}/api/info`, { method: 'HEAD' });
  assert.equal(headInfo.status, 200);
  assert.equal((await headInfo.text()).length, 0);

  const postInfo = await fetch(`${baseUrl}/api/info`, { method: 'POST' });
  assert.equal(postInfo.status, 405);
  assert.equal(postInfo.headers.get('allow'), 'GET, HEAD');

  // /qr.svg valid and empty/missing query handling
  const qrOk = await fetch(`${baseUrl}/qr.svg?text=${encodeURIComponent('http://192.168.1.5:3000/?r=ABCD')}`);
  assert.equal(qrOk.status, 200);
  assert.match(qrOk.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.match(await qrOk.text(), /<svg/);

  const qrEmpty = await fetch(`${baseUrl}/qr.svg`);
  assert.equal(qrEmpty.status, 400);

  const qrBlank = await fetch(`${baseUrl}/qr.svg?text=%20%20`);
  assert.equal(qrBlank.status, 400);

  // /vendor/opus/* routes
  for (const opusPath of ['/vendor/opus/index.js', '/vendor/opus/generated/libopus.generated.mjs']) {
    const r = await fetch(`${baseUrl}${opusPath}`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /javascript/);
    assert.ok((await r.text()).length > 100);
  }

  // Static files: GET & HEAD
  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
  const html = await indexRes.text();
  assert.ok(html.length > 100);

  const headIndex = await fetch(`${baseUrl}/`, { method: 'HEAD' });
  assert.equal(headIndex.status, 200);
  assert.equal(Number(headIndex.headers.get('content-length')), Buffer.byteLength(html));
  assert.equal((await headIndex.text()).length, 0);

  // Path traversal & malformed URL attacks via raw TCP socket (bypasses client URL normalization)
  for (const [target, expectedStatuses] of [
    ['/../server.js', [403, 404]],
    ['/%2e%2e/server.js', [403, 404]],
    ['/%2e%2e%2frealtime-media.js', [403]],
    ['/%2e%2e%5cserver.js', [403]],
    ['/..%5cserver.js', [403]],
    ['/.DS_Store', [404]],
    ['/.git/HEAD', [404]],
    ['/%ZZinvalid', [400]],
    ['/index.html%00.png', [400]],
    ['http://[::1', [400]],
  ]) {
    const res = await rawHttpGet(port, target);
    assert.ok(
      expectedStatuses.includes(res.status),
      `target ${target}: expected one of ${expectedStatuses}, got ${res.status}`,
    );
    assert.ok(!res.raw.includes('MAX_UPLOAD_BYTES'), `path traversal leaked server.js on ${target}`);
  }
});

test('song upload validation, MIME sniffing/XSS protection, HTTP Range 206/416, backpressure, and client abort', { timeout: 10000 }, async (t) => {
  const { port, baseUrl, join } = await startServer(t);
  const host = await join('host');
  const { room, hostKey } = host.reply;
  const guest = await join('listener', room);

  // Wrong HTTP method on /api/upload -> 405
  const getUpload = await fetch(`${baseUrl}/api/upload?room=${room}`);
  assert.equal(getUpload.status, 405);
  assert.equal(getUpload.headers.get('allow'), 'POST');

  // Unauthorized upload -> 403
  const forbidden = await fetch(`${baseUrl}/api/upload?room=${room}&name=Test`, {
    method: 'POST',
    headers: { 'x-host-key': 'wrong-key' },
    body: Buffer.from('hello'),
  });
  assert.equal(forbidden.status, 403);

  // Empty upload -> 400
  const empty = await fetch(`${baseUrl}/api/upload?room=${room}&name=Empty`, {
    method: 'POST',
    headers: { 'x-host-key': hostKey },
    body: Buffer.alloc(0),
  });
  assert.equal(empty.status, 400);

  // Oversized Content-Length rejected immediately -> 413
  const oversizeRes = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/api/upload?room=${room}&name=Huge`, {
      method: 'POST',
      headers: {
        'x-host-key': hostKey,
        'content-length': String(85 * 1024 * 1024),
      },
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(1024));
    req.end();
  });
  assert.equal(oversizeRes.status, 413);

  // Upload MP3 bytes with dangerous Content-Type: text/html -> sanitized & sniffed to audio/mpeg!
  const totalBytes = 260 * 1024 + 37; // > 4 x 64 KB chunks to exercise chunked streaming & backpressure
  const mp3Data = Buffer.alloc(totalBytes);
  mp3Data.write('ID3', 0, 'ascii');
  for (let i = 3; i < totalBytes; i++) mp3Data[i] = (i * 73 + 19) & 0xff;

  const trackState = message(guest.socket, m => m.type === 'state' && !!m.state.track);
  const uploadRes = await fetch(`${baseUrl}/api/upload?room=${room}&name=${encodeURIComponent('My Song\u0000')}`, {
    method: 'POST',
    headers: {
      'x-host-key': hostKey,
      'content-type': 'text/html; charset=utf-8',
    },
    body: mp3Data,
  });
  assert.equal(uploadRes.status, 200);
  const { id: trackId } = await uploadRes.json();
  const broadcasted = (await trackState).state;
  assert.equal(broadcasted.track.id, trackId);
  assert.equal(broadcasted.track.name, 'My Song');

  const trackUrl = `${baseUrl}${broadcasted.track.url}`;

  // Full GET
  const fullRes = await fetch(trackUrl);
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get('content-type'), 'audio/mpeg');
  assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Number(fullRes.headers.get('content-length')), totalBytes);
  assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), mp3Data);

  // Partial Range 206: start-end, open-ended, clamped end, suffix, single-byte
  for (const [rangeHdr, expStart, expEnd] of [
    ['bytes=0-0', 0, 0],
    ['bytes=0-999', 0, 999],
    ['bytes=65530-131100', 65530, 131100], // crosses 64 KB chunk boundaries
    [`bytes=${totalBytes - 50}-`, totalBytes - 50, totalBytes - 1],
    [`bytes=${totalBytes - 20}-${totalBytes + 5000}`, totalBytes - 20, totalBytes - 1],
    ['bytes=-128', totalBytes - 128, totalBytes - 1],
    [`bytes=-${totalBytes + 999}`, 0, totalBytes - 1],
  ]) {
    const r = await fetch(trackUrl, { headers: { Range: rangeHdr } });
    assert.equal(r.status, 206, `Range ${rangeHdr} should return 206`);
    assert.equal(r.headers.get('content-range'), `bytes ${expStart}-${expEnd}/${totalBytes}`);
    assert.equal(Number(r.headers.get('content-length')), expEnd - expStart + 1);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), mp3Data.subarray(expStart, expEnd + 1));
  }

  // HEAD with Range returns 206 + exact headers + empty body
  const headRange = await fetch(trackUrl, { method: 'HEAD', headers: { Range: 'bytes=10-29' } });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers.get('content-range'), `bytes 10-29/${totalBytes}`);
  assert.equal(Number(headRange.headers.get('content-length')), 20);
  assert.equal((await headRange.arrayBuffer()).byteLength, 0);

  // Unsatisfiable / invalid Range headers -> 416 with Content-Range: bytes */total
  for (const badRange of [
    `bytes=${totalBytes}-${totalBytes + 10}`,
    `bytes=${totalBytes}-`,
    'bytes=500-100',
    'bytes=-0',
    'bytes=-',
    'bytes=abc-def',
    'bytes=0-10, 20-30',
  ]) {
    const r = await fetch(trackUrl, { headers: { Range: badRange } });
    assert.equal(r.status, 416, `Bad range "${badRange}" should return 416`);
    assert.equal(r.headers.get('content-range'), `bytes */${totalBytes}`);
  }

  // Unknown range unit ignored per RFC 9110 -> 200 OK
  const unknownUnit = await fetch(trackUrl, { headers: { Range: 'items=0-5' } });
  assert.equal(unknownUnit.status, 200);
  assert.equal((await unknownUnit.arrayBuffer()).byteLength, totalBytes);

  // Aborted mid-upload must NOT overwrite the existing room.track!
  await new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `POST /api/upload?room=${room}&name=Half HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `X-Host-Key: ${hostKey}\r\n` +
        `Content-Length: 500000\r\n\r\n`,
      );
      sock.write(Buffer.alloc(4096, 0x42), () => {
        sock.destroy();
        resolve();
      });
    });
  });
  await wait(80);

  // Existing track is still intact, and aborting mid-download under backpressure doesn't crash server
  await new Promise((resolve, reject) => {
    const req = http.get(trackUrl, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
  await wait(50);

  const checkStillAlive = await fetch(trackUrl, { headers: { Range: 'bytes=0-2' } });
  assert.equal(checkStillAlive.status, 206);
  assert.equal(Buffer.from(await checkStillAlive.arrayBuffer()).toString('ascii'), 'ID3');
});

test('clock sync precision, socket replacement, and host/status NaN sanitization', { timeout: 8000 }, async (t) => {
  const { baseUrl, join } = await startServer(t);
  const host = await join('host', null, null, { name: '   ' });
  const { room, hostKey } = host.reply;

  // Clock ping validation: invalid t0 ignored, valid t0 answered with sub-ms server ts
  host.socket.send(JSON.stringify({ type: 'ping', t0: 'not-a-number' }));
  host.socket.send(JSON.stringify({ type: 'ping', t0: null }));
  const pongPromise = message(host.socket, m => m.type === 'pong');
  host.socket.send(JSON.stringify({ type: 'ping', t0: 1234.5 }));
  const pong = await pongPromise;
  assert.equal(pong.t0, 1234.5);
  assert.ok(Number.isFinite(pong.ts) && pong.ts > 1_700_000_000_000);

  // Guest replacement with identical clientId retires old socket with code 4000
  const g1 = await join('listener', room, null, { clientId: 'same-phone-id', name: 'Living Room' });
  const g1Closed = once(g1.socket, 'close');
  const g2 = await join('listener', room, null, { clientId: 'same-phone-id', name: 'Living Room' });
  const [closeCode] = await g1Closed;
  assert.equal(closeCode, 4000);
  assert.equal(g2.reply.state.speakers, 2);

  // Host replacement while online retires old host socket with code 4000
  const oldHostClosed = once(host.socket, 'close');
  const newHost = await join('host', room, hostKey);
  const [hostCloseCode] = await oldHostClosed;
  assert.equal(hostCloseCode, 4000);
  assert.equal(newHost.reply.state.speakers, 2);

  // Upload a track so we can test play/pause/seek and NaN/Infinity guards
  const wav = Buffer.alloc(64);
  wav.write('RIFF', 0);
  wav.write('WAVE', 8);
  const uploaded = message(g2.socket, m => m.type === 'state' && !!m.state.track);
  const upRes = await fetch(`${baseUrl}/api/upload?room=${room}&name=TestWav`, {
    method: 'POST',
    headers: { 'x-host-key': hostKey },
    body: wav,
  });
  assert.equal(upRes.status, 200);
  await uploaded;

  // Attempt to send non-finite / out-of-bounds numbers in set, play, seek, status
  // Note: JSON.stringify turns NaN/Infinity into null, while huge numbers like 1e309 parse as Infinity!
  assert.equal(newHost.reply.state.delay, 140);
  newHost.socket.send('{"type":"set","delay":1e309}');
  const setMinClamped = message(g2.socket, m => m.type === 'state' && m.state.delay === 40);
  newHost.socket.send(JSON.stringify({ type: 'set', delay: 5 }));
  assert.equal((await setMinClamped).state.delay, 40);

  const setClamped = message(g2.socket, m => m.type === 'state' && m.state.delay === 5000);
  newHost.socket.send(JSON.stringify({ type: 'set', delay: 999999 }));
  assert.equal((await setClamped).state.delay, 5000);

  // Measure fresh server ts and verify low-latency leads: play (380ms), seek (220ms), beeps (300ms)
  const refPong = message(newHost.socket, m => m.type === 'pong' && m.t0 === 99);
  newHost.socket.send(JSON.stringify({ type: 'ping', t0: 99 }));
  const serverRef = (await refPong).ts;

  const beepsMsg = message(g2.socket, m => m.type === 'beeps');
  newHost.socket.send(JSON.stringify({ type: 'beeps' }));
  const beeps = await beepsMsg;
  assert.ok(beeps.at - serverRef >= 280 && beeps.at - serverRef <= 600);

  const playState = message(g2.socket, m => m.type === 'state' && m.state.playback.playing);
  newHost.socket.send('{"type":"play","offset":1e309}');
  const pb1 = (await playState).state.playback;
  assert.equal(pb1.playing, true);
  assert.equal(pb1.offset, 0); // non-finite offset ignored -> currentPos (0)
  assert.ok(pb1.startAt - serverRef >= 360 && pb1.startAt - serverRef <= 700);

  const seekRefPong = message(newHost.socket, m => m.type === 'pong' && m.t0 === 100);
  newHost.socket.send(JSON.stringify({ type: 'ping', t0: 100 }));
  const seekRef = (await seekRefPong).ts;

  const seekState = message(g2.socket, m => m.type === 'state' && m.state.playback.offset === 12.5);
  newHost.socket.send(JSON.stringify({ type: 'seek', offset: 12.5 }));
  const pbSeek = (await seekState).state.playback;
  assert.equal(pbSeek.playing, true);
  assert.ok(pbSeek.startAt - seekRef >= 200 && pbSeek.startAt - seekRef <= 500);
  assert.ok(pbSeek.startAt < pb1.startAt);

  // Pausing during SEEK_LEAD_MS (< startAt) immediately cancels without scheduling future pauseAt
  const pausedEarly = message(g2.socket, m => m.type === 'state' && !m.state.playback.playing);
  newHost.socket.send(JSON.stringify({ type: 'pause' }));
  const pb2 = (await pausedEarly).state.playback;
  assert.equal(pb2.playing, false);
  assert.equal(pb2.pauseAt, 0);

  // Status sanitization with extreme rtt/nudge values
  const membersMsg = message(newHost.socket, m => m.type === 'members' && m.members.some(x => x.id === 'same-phone-id' && x.nudge === -1000));
  g2.socket.send('{"type":"status","rtt":-50,"nudge":-999999,"audio":"ready"}');
  const { members } = await membersMsg;
  const member = members.find(x => x.id === 'same-phone-id');
  assert.equal(member.rtt, null);
  assert.equal(member.nudge, -1000);
});

test('Start Joint Speaker.command launches server, reuses running instance, and handles port conflicts', { timeout: 10000 }, async (t) => {
  const tmpBin = await mkdtemp(path.join(os.tmpdir(), 'js-launcher-'));
  t.after(() => rm(tmpBin, { recursive: true, force: true }));

  const openedLog = path.join(tmpBin, 'opened.log');
  const fakeOpen = path.join(tmpBin, 'open');
  await writeFile(fakeOpen, `#!/bin/sh\necho "$@" >> "${openedLog}"\n`, 'utf8');
  await chmod(fakeOpen, 0o755);

  // Fake caffeinate that exits promptly on signals and waits on the server PID
  const fakeCaffeinate = path.join(tmpBin, 'caffeinate');
  await writeFile(
    fakeCaffeinate,
    '#!/bin/sh\ntrap "exit 0" TERM INT HUP\nwhile [ $# -gt 0 ]; do pid="$1"; shift; done\nwhile kill -0 "$pid" 2>/dev/null; do sleep 0.05; done\n',
    'utf8',
  );
  await chmod(fakeCaffeinate, 0o755);

  // Find a free high port to pass as PORT
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const testPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const env = {
    ...process.env,
    PATH: `${tmpBin}:${process.env.PATH}`,
    PORT: String(testPort),
  };

  const launcher = spawn('/bin/bash', [path.join(ROOT_DIR, 'Start Joint Speaker.command')], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (launcher.exitCode === null) {
      launcher.kill('SIGTERM');
      await Promise.race([once(launcher, 'exit'), wait(2000)]);
    }
  });

  // Wait for launcher to print ready message
  let out = '';
  for await (const chunk of launcher.stdout) {
    out += chunk.toString('utf8');
    if (out.includes('Keep this window open')) break;
  }

  const openCalls1 = (await readFile(openedLog, 'utf8')).trim().split('\n');
  assert.equal(openCalls1.length, 1);
  assert.match(openCalls1[0], new RegExp(`http://localhost:${testPort}/\\?host$`));

  // Running the launcher a second time on the same port detects the running instance and exits 0
  const secondRun = spawn('/bin/bash', [path.join(ROOT_DIR, 'Start Joint Speaker.command')], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [code2] = await once(secondRun, 'exit');
  assert.equal(code2, 0);
  const openCalls2 = (await readFile(openedLog, 'utf8')).trim().split('\n');
  assert.equal(openCalls2.length, 2);

  // Occupying another explicit port with a non-Joint-Speaker TCP server exits 1 cleanly without opening browser
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const blockedPort = blocker.address().port;

  const thirdRun = spawn('/bin/bash', [path.join(ROOT_DIR, 'Start Joint Speaker.command')], {
    cwd: ROOT_DIR,
    env: { ...env, PORT: String(blockedPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [code3] = await once(thirdRun, 'exit');
  assert.equal(code3, 1);
  const openCalls3 = (await readFile(openedLog, 'utf8')).trim().split('\n');
  assert.equal(openCalls3.length, 2);
});
