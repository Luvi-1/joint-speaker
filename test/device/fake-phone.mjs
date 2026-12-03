// A stand-in for the iPhone, to try test/device/session.mjs out: a real party
// server with a streaming source, a "Host iPhone" and a "Friend", plus the
// app's diagnostics routes on port 3999.
import http from 'node:http';
import { WebSocket } from 'ws';
import { startServer } from '../rig/launch.js';
import { packLive } from '../../public/audio.js';

const PORT = 3465;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = await startServer(PORT);
process.on('exit', () => server.proc.kill());
async function connect(hello, onMsg = () => {}) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  await new Promise((res) => ws.once('open', res));
  let welcome;
  const got = new Promise((res) => (welcome = res));
  ws.on('message', (d, bin) => { if (bin) return; const m = JSON.parse(d.toString()); if (m.type === 'welcome') welcome(m); onMsg(m, ws); });
  ws.send(JSON.stringify({ type: 'hello', ...hello }));
  return { ws, welcome: await got, say: (m) => ws.send(JSON.stringify(m)) };
}
const host = await connect({ role: 'host', name: 'Host page' });
const room = host.welcome.room;
let syncRunning = false, sync = null, speakerOn = false, vol = 0.0625, bypass = false, muted = false;
const members = [];
const onCal = (name) => (m, ws) => {
  if (m.type !== 'cal') return;
  if (m.op === 'run') {
    syncRunning = true;
    if (m.listen) setTimeout(() => ws.send(JSON.stringify({ type: 'cal', op: 'result', id: m.id, round: m.round, ref: 'listener',
      rows: m.listen.order.map((o) => ({ sid: o.sid, delta: o.sid === m.listen.ref ? 0 : m.round === 0 ? 41.2 : 0.3, snr: 80 })) })), Math.max(0, m.end - Date.now()) + 300);
  }
  if (m.op === 'done' && name === 'Host iPhone') {
    syncRunning = false;
    sync = { at: Date.now(), error: m.error, ear: 'Host iPhone', ref: m.ref, rows: (m.rows || []).map((r) => ({ ...r })), rounds: [] };
  }
};
const iphone = await connect({ role: 'listener', room, name: 'Host iPhone', clientId: 'ios-speaker' }, onCal('Host iPhone'));
const friend = await connect({ role: 'listener', room, name: 'Friend', clientId: 'friend' }, onCal('Friend'));
members.push({ c: host, role: 'host', name: 'Host page', plays: () => false }, { c: iphone, role: 'listener', name: 'Host iPhone', plays: () => speakerOn }, { c: friend, role: 'listener', name: 'Friend', plays: () => true });
setInterval(() => {
  iphone.say({ type: 'status', plays: speakerOn, canHear: false, ear: speakerOn, nudge: 0, need: 61 });
  friend.say({ type: 'status', plays: true, canHear: false, nudge: 41.2, need: 143 });
}, 1000);
const source = await connect({ role: 'source', room, hostKey: host.welcome.hostKey });
source.say({ type: 'live', on: true });
let seq = 0; const t0 = performance.timeOrigin + performance.now();
setInterval(() => {
  const now = performance.timeOrigin + performance.now();
  while (t0 + (seq + 1) * 512 / 44.1 < now - 15) {
    const pcm = new Int16Array(1024);
    for (let i = 0; i < 1024; i++) pcm[i] = (Math.random() - 0.5) * 20000;
    source.ws.send(packLive({ seq, t: t0 + seq * 512 / 44.1, sampleRate: 44100, channels: 2, pcm }), { binary: true });
    seq++;
  }
}, 5);
setTimeout(() => (speakerOn = true), 3000);
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
  if (url.pathname === '/healthz') return res.end('ok');
  if (url.pathname === '/debug') return send({
    hub: [{ code: room, live: { on: true, by: 'source' }, delay: 180, syncRunning, sync: sync && { ...sync, ageMs: Date.now() - sync.at },
      capture: { rawPeak: vol === 0 ? 0 : 0.61, gain: 1.2, minMs: -12, maxMs: 21, ageMs: 100 },
      members: members.map((m) => ({ role: m.role, name: m.name, sid: m.c.welcome.you, nudge: m.name === 'Friend' ? 41.2 : 0, plays: m.plays(), synced: !!sync, need: 61, play: { outMs: 24 } })) }],
    app: { speaker: { inPeak: vol === 0 ? 0 : 0.5, partyDelayMs: 180, volume: { now: 0.8, quietened: true, alwaysBypass: bypass, feedbackCheck: 'clear' }, session: { engineRunning: speakerOn, bypassed: bypass } }, log: ['line one', 'line two'] } });
  if (url.pathname === '/debug/scan') return setTimeout(() => send({ raw: url.searchParams.get('raw') === '1', partyDelayMs: 180, timingMs: 0, micPeak: 0.4, micRms: 0.05, musicPeak: 0.9, musicRms: 0.2,
    copies: [{ lagMs: 181.2, level: 1, snr: 40, gain: 0.21 }, { lagMs: 14, level: 0.02, snr: 9, gain: 0.004 }], repeats: [], volume: { now: 0.8 }, session: {} }), 800);
  if (url.pathname === '/debug/volume') { if (url.searchParams.has('ordinary')) vol = Number(url.searchParams.get('ordinary')); return send({ ordinaryVolumeBefore: 0.0625, ordinaryVolumeAfter: vol, taken: true }); }
  if (url.pathname === '/debug/speaker') { speakerOn = url.searchParams.get('on') !== '0'; if (url.searchParams.has('bypass')) bypass = url.searchParams.get('bypass') !== '0'; return send({ asked: speakerOn ? 'on' : 'off' }); }
  if (url.pathname === '/debug/mute') { muted = url.searchParams.get('on') !== '0'; return send({ muted }); }
  if (url.pathname === '/debug/sync') { iphone.say({ type: 'cal', op: 'start' }); return send({ asked: 'sync' }); }
  res.statusCode = 404; res.end('{}');
}).listen(3999, () => console.log('fake phone on 3999, party', room));
