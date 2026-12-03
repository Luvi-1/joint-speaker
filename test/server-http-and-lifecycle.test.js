import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    assert.ok(!res.raw.includes('MAX_ROOMS'), `path traversal leaked server.js on ${target}`);
  }
});

test('clock sync precision, socket replacement, and host/status NaN sanitization', { timeout: 8000 }, async (t) => {
  const { join } = await startServer(t);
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

  // Attempt to send non-finite / out-of-bounds numbers in set and status
  // Note: JSON.stringify turns NaN/Infinity into null, while huge numbers like 1e309 parse as Infinity!
  assert.equal(newHost.reply.state.delay, 140);
  newHost.socket.send('{"type":"set","delay":1e309}');
  const setMinClamped = message(g2.socket, m => m.type === 'state' && m.state.delay === 40);
  newHost.socket.send(JSON.stringify({ type: 'set', delay: 5 }));
  assert.equal((await setMinClamped).state.delay, 40);

  const setClamped = message(g2.socket, m => m.type === 'state' && m.state.delay === 5000);
  newHost.socket.send(JSON.stringify({ type: 'set', delay: 999999 }));
  assert.equal((await setClamped).state.delay, 5000);

  // Measure fresh server ts and verify the low-latency beeps lead (300ms)
  const refPong = message(newHost.socket, m => m.type === 'pong' && m.t0 === 99);
  newHost.socket.send(JSON.stringify({ type: 'ping', t0: 99 }));
  const serverRef = (await refPong).ts;

  const beepsMsg = message(g2.socket, m => m.type === 'beeps');
  newHost.socket.send(JSON.stringify({ type: 'beeps' }));
  const beeps = await beepsMsg;
  assert.ok(beeps.at - serverRef >= 280 && beeps.at - serverRef <= 600);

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
