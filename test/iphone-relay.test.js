import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { classes, Message, methods, parseMessage, RTCPeerConnection } from 'werift';
import { WebSocket } from 'ws';
import { packLive } from '../public/audio.js';
import { OPUS_V2_HEADER_BYTES, OPUS_V2_MAGIC, sendLiveAudio } from '../realtime-media.js';

function message(socket, matches) {
  return new Promise((resolve) => {
    function receive(data, binary) {
      const value = binary ? Buffer.from(data) : JSON.parse(data);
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

async function startRelay(t) {
  const relay = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (relay.exitCode === null) {
      relay.kill('SIGTERM');
      await Promise.race([once(relay, 'exit'), wait(1500)]);
      if (relay.exitCode === null) relay.kill('SIGKILL');
    }
  });
  const port = await waitForBannerPort(relay.stdout);
  relay.stdout.resume();

  async function join(role, room, hostKey, extra = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const firstRoomMsg = message(socket, (m, bin) => !bin && (m.type === 'welcome' || m.type === 'state' || m.type === 'error'));
    socket.send(JSON.stringify({ type: 'hello', role, room, hostKey, ...extra }));
    const welcome = await firstRoomMsg;
    assert.equal(welcome.type, 'welcome', `expected welcome first, got ${welcome.type}`);
    return { socket, welcome };
  }

  return { port, join };
}

function makeEncryptedSender(udp, port, room, defaultKey) {
  function datagram(counter, plaintext, secret = defaultKey) {
    const nonce = Buffer.alloc(12);
    nonce.write(room);
    nonce.writeUInt32BE(counter >>> 0, 4);
    const cipher = createCipheriv('aes-128-gcm', secret, nonce);
    return Buffer.concat([nonce.subarray(0, 8), cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }
  function sendDatagram(packet) {
    udp.send(packet, port, '127.0.0.1');
  }
  return { datagram, sendDatagram };
}

function buildOpusV2({ seq, serverTs = null, redundant = Buffer.alloc(0), primary }) {
  const hasTs = serverTs !== null;
  const packet = Buffer.alloc(OPUS_V2_HEADER_BYTES + redundant.length + primary.length);
  packet[0] = OPUS_V2_MAGIC;
  packet[1] = hasTs ? 1 : 0;
  packet.writeUInt16BE(redundant.length, 2);
  packet.writeUInt32BE(seq >>> 0, 4);
  packet.writeDoubleBE(hasTs ? serverTs : 0, 8);
  redundant.copy(packet, OPUS_V2_HEADER_BYTES);
  primary.copy(packet, OPUS_V2_HEADER_BYTES + redundant.length);
  return packet;
}

async function connectWebRtcGuest(t, socket, startedAt, onFrame) {
  const peer = new RTCPeerConnection({ iceServers: [], iceAdditionalHostAddresses: ['127.0.0.1'] });
  t.after(() => peer.close().catch(() => {}));
  const channel = peer.createDataChannel('audio', {
    negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
  });
  const opened = new Promise(resolve => {
    if (channel.readyState === 'open') return resolve();
    channel.stateChanged.subscribe(st => { if (st === 'open') resolve(); });
  });
  channel.onMessage.subscribe(onFrame);
  await peer.setLocalDescription(await peer.createOffer());
  const answer = message(socket, (m, bin) => !bin && m.type === 'rtc-answer');
  socket.send(JSON.stringify({ type: 'rtc-offer', startedAt, sdp: peer.localDescription.sdp }));
  await peer.setRemoteDescription({ type: 'answer', sdp: (await answer).sdp });
  await opened;
  return { peer, channel };
}

test('a host can reclaim a disconnected party and explicitly end it for every guest', { timeout: 5000 }, async (t) => {
  const { join, port } = await startRelay(t);
  const host = await join('host');
  const { room, hostKey } = host.welcome;
  const guest = await join('listener', room);
  assert.match(guest.welcome.udpToken, /^[0-9a-f]{8}$/);
  assert.equal(guest.welcome.udpPort, port);

  const roster = message(host.socket, m => m.type === 'members' && m.members.some(s => s.name === 'Kitchen' && s.audio === 'paused'));
  guest.socket.send(JSON.stringify({ type: 'status', name: 'Kitchen', audio: 'paused' }));
  await roster;

  const started = message(guest.socket, m => m.type === 'state' && m.state.live.on);
  host.socket.send(JSON.stringify({ type: 'live', on: true }));
  await started;
  const offline = message(guest.socket, m => m.type === 'state' && !m.state.hostOnline);
  host.socket.terminate();
  assert.equal((await offline).state.live.on, false);
  const resumed = await join('host', room, hostKey);
  assert.equal(resumed.welcome.room, room);
  assert.equal(resumed.welcome.state.speakers, 2);

  const ended = message(guest.socket, m => m.type === 'ended');
  resumed.socket.send(JSON.stringify({ type: 'end' }));
  await ended;
  const late = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => late.terminate());
  await once(late, 'open');
  const denied = message(late, m => m.type === 'error');
  late.send(JSON.stringify({ type: 'hello', role: 'listener', room }));
  assert.equal((await denied).code, 'no-room');
});

test('iPhone rooms use a 45 ms start buffer, adapt down to 25 ms or up on multi-guest lead, relay audio, and stop on disconnect', { timeout: 5000 }, async (t) => {
  const { join } = await startRelay(t);
  const host = await join('host');
  const room = host.welcome.room;
  assert.equal(host.welcome.state.delay, 140);
  const guests = await Promise.all([join('listener', room), join('listener', room)]);
  const started = guests.map(({ socket }) => message(socket, (m) => m.type === 'state' && m.state.live.on));
  host.socket.send(JSON.stringify({ type: 'live', on: true, source: 'iphone' }));
  const starts = await Promise.all(started);
  for (const { state } of starts) {
    assert.equal(state.live.source, 'iphone');
    assert.equal(state.delay, 45);
  }
  const pausedGuest = await join('listener', room);
  assert.equal(pausedGuest.welcome.state.delay, 45);
  pausedGuest.socket.send(JSON.stringify({ type: 'status', audio: 'paused' }));

  // Fast Wi-Fi feedback can lower delay down to IPHONE_MIN_DELAY_MS = 25 ms
  const feedback = { type: 'status', phoneStart: starts[0].state.live.startedAt };
  const lowered = guests.map(({ socket }) => message(socket, (m) => m.type === 'state' && !!m.state.live.ramp));
  guests[0].socket.send(JSON.stringify({ ...feedback, phoneLead: 10 }));
  guests[1].socket.send(JSON.stringify({ ...feedback, phoneLead: 12 }));
  const lowPlans = await Promise.all(lowered);
  assert.equal(lowPlans[0].state.delay, 25);
  assert.equal(lowPlans[0].state.live.ramp.from, 45);
  assert.deepEqual(lowPlans[0].state.live.ramp, lowPlans[1].state.live.ramp);

  // A newly measured slow path must supersede a falling ramp immediately.
  const raised = message(guests[0].socket, m => m.type === 'state' && m.state.delay === 120);
  guests[1].socket.send(JSON.stringify({ ...feedback, phoneLead: 110 }));
  const interruptedDelay = (await raised).state.live.ramp.from;
  assert.ok(interruptedDelay >= 25 && interruptedDelay <= 45);

  const packet = packLive({
    seq: 0, t: Date.now(), sampleRate: 48000, channels: 2, pcm: new Int16Array(960),
  });
  const received = guests.map(({ socket }) => message(socket, (_, binary) => binary));
  host.socket.send(packet);
  for (const data of await Promise.all(received)) assert.deepEqual(data, Buffer.from(packet));

  const stopped = message(guests[0].socket, (m) => m.type === 'state' && !m.state.hostOnline);
  host.socket.close();
  const { state } = await stopped;
  assert.equal(state.live.on, false);
  assert.equal(state.delay, 140);
});

test('multi-guest WebRTC Opus v2 fans out to 2+ WebRTC guests + hybrid WS fallback without transport flapping, and falls back on UDP stall', { timeout: 15000 }, async (t) => {
  const { port, join } = await startRelay(t);
  const host = await join('host');
  const room = host.welcome.room;
  const guest1 = await join('listener', room);
  const key = randomBytes(16);
  const started = message(guest1.socket, m => m.state?.live.rtc === true);
  host.socket.send(JSON.stringify({ type: 'live', on: true, source: 'iphone', mediaKey: key.toString('hex') }));
  const { startedAt } = (await started).state.live;

  const g1Frames = [];
  let onG1Frame = null;
  const waitG1Count = (n) => new Promise(resolve => {
    if (g1Frames.length >= n) return resolve();
    onG1Frame = () => { if (g1Frames.length >= n) resolve(); };
  });
  await connectWebRtcGuest(t, guest1.socket, startedAt, packet => {
    g1Frames.push(Buffer.from(packet));
    onG1Frame?.();
  });

  const udp = createSocket('udp4');
  t.after(() => udp.close());
  const { datagram, sendDatagram } = makeEncryptedSender(udp, port, room, key);

  const binding = new Message(methods.BINDING, classes.REQUEST);
  const response = once(udp, 'message');
  sendDatagram(binding.bytes);
  const [reply] = await response;
  const mapping = parseMessage(reply);
  assert.equal(mapping.messageClass, classes.RESPONSE);
  assert.deepEqual(mapping.transactionId, binding.transactionId);
  assert.deepEqual(mapping.getAttributeValue('XOR-MAPPED-ADDRESS'), ['127.0.0.1', udp.address().port]);

  const ready = message(host.socket, m => m.type === 'media-mode' && m.transport === 'opus');
  let counter = 0;
  const timer = setInterval(() => sendDatagram(datagram(counter++, Buffer.alloc(0))), 30);
  t.after(() => clearInterval(timer));
  await ready;
  clearInterval(timer);

  // Legacy Opus v1 still works for single WebRTC guest
  function legacyAudio(seq, value) {
    const packet = Buffer.alloc(9);
    packet.writeUInt32BE(seq, 0);
    packet.set([0xf4, 0xff, value], 6);
    return packet;
  }
  sendDatagram(datagram(counter, legacyAudio(20, 0xde), randomBytes(16))); // wrong key
  const dupCounter = counter++;
  sendDatagram(datagram(dupCounter, legacyAudio(20, 0xfe)));
  sendDatagram(datagram(dupCounter, legacyAudio(20, 0xfe))); // duplicate counter
  sendDatagram(datagram(counter++, legacyAudio(22, 0xfd)));
  await waitG1Count(2);
  assert.deepEqual(g1Frames, [legacyAudio(20, 0xfe), legacyAudio(22, 0xfd)]);

  // Second guest joins: transport stays 'opus' (no flap to PCM!), and before Guest 2 opens WebRTC
  // it receives hybrid Opus v2 fallback over WebSocket while Guest 1 receives over WebRTC!
  const guest2 = await join('listener', room);
  assert.equal(guest2.welcome.state.live.transport, 'opus');

  const v2Frame1 = buildOpusV2({
    seq: 30,
    serverTs: 1700000000123.5,
    redundant: Buffer.from([0xaa, 0xbb]),
    primary: Buffer.from([0xf8, 0x01, 0x02]),
  });
  const g2HybridWs = message(guest2.socket, (_, isBinary) => isBinary);
  sendDatagram(datagram(counter++, v2Frame1));
  await waitG1Count(3);
  assert.deepEqual(g1Frames[2], v2Frame1);
  assert.deepEqual(await g2HybridWs, v2Frame1);

  // Now Guest 2 ALSO opens WebRTC DataChannel -> BOTH Guest 1 and Guest 2 receive Opus v2 via WebRTC!
  const g2RtcFrames = [];
  let onG2Frame = null;
  const waitG2Count = (n) => new Promise(resolve => {
    if (g2RtcFrames.length >= n) return resolve();
    onG2Frame = () => { if (g2RtcFrames.length >= n) resolve(); };
  });
  let g2GotDuplicateWs = false;
  guest2.socket.on('message', (_, isBinary) => {
    if (isBinary) g2GotDuplicateWs = true;
  });
  await connectWebRtcGuest(t, guest2.socket, startedAt, packet => {
    g2RtcFrames.push(Buffer.from(packet));
    onG2Frame?.();
  });

  const v2Frame2 = buildOpusV2({
    seq: 31,
    serverTs: 1700000000133.5,
    primary: Buffer.from([0xf8, 0x77, 0x88]),
  });
  sendDatagram(datagram(counter++, v2Frame2));
  await Promise.all([waitG1Count(4), waitG2Count(1)]);
  assert.deepEqual(g1Frames[3], v2Frame2);
  assert.deepEqual(g2RtcFrames[0], v2Frame2);
  assert.equal(g2GotDuplicateWs, false, 'WebRTC guest must not receive duplicate WS binary audio');

  // Legacy v1 UDP sent with 2+ guests is automatically wrapped into 16-byte Opus v2 with finite serverTs!
  sendDatagram(datagram(counter++, legacyAudio(32, 0xcc)));
  await Promise.all([waitG1Count(5), waitG2Count(2)]);
  const wrapped = g2RtcFrames[1];
  assert.equal(wrapped[0], OPUS_V2_MAGIC);
  assert.equal(wrapped[1], 1);
  assert.equal(wrapped.readUInt16BE(2), 0);
  assert.equal(wrapped.readUInt32BE(4), 32);
  assert.ok(Number.isFinite(wrapped.readDoubleBE(8)));
  assert.deepEqual(wrapped.subarray(16), Buffer.from([0xf4, 0xff, 0xcc]));

  // Automatic watchdog fallback when host UDP stalls for 3500 ms, then immediate recovery
  const timedOut = message(host.socket, m => m.type === 'media-mode' && m.transport === 'pcm');
  await timedOut;
  const recovered = message(host.socket, m => m.type === 'media-mode' && m.transport === 'opus');
  sendDatagram(datagram(counter++, Buffer.alloc(0)));
  await recovered;
});

test('Native Direct UDP Speaker protocol (JSUB/JACK/JMED) and host WebSocket Opus v2 fanout', { timeout: 8000 }, async (t) => {
  const { port, join } = await startRelay(t);
  const host = await join('host');
  const room = host.welcome.room;
  const nativeGuest = await join('listener', room);
  const wsGuest = await join('listener', room);

  assert.equal(nativeGuest.welcome.udpPort, port);
  const tokenBytes = Buffer.from(nativeGuest.welcome.udpToken, 'hex');
  assert.equal(tokenBytes.length, 4);

  const key = randomBytes(16);
  const liveReady = message(nativeGuest.socket, m => m.type === 'state' && m.state.live.on);
  host.socket.send(JSON.stringify({ type: 'live', on: true, source: 'iphone', mediaKey: key.toString('hex') }));
  const liveState = (await liveReady).state.live;

  // Track binary WS frames on both guests
  const nativeWsBins = [];
  nativeGuest.socket.on('message', (d, bin) => { if (bin) nativeWsBins.push(Buffer.from(d)); });

  const speakerUdp = createSocket('udp4');
  t.after(() => speakerUdp.close());

  // Invalid JSUB token is ignored
  const badSub = Buffer.concat([Buffer.from('JSUB'), Buffer.from(room), Buffer.from([0, 0, 0, 0])]);
  speakerUdp.send(badSub, port, '127.0.0.1');
  await wait(40);

  // Valid 12-byte JSUB -> 8-byte JACK + roomCode
  const jsub = Buffer.concat([Buffer.from('JSUB'), Buffer.from(room), tokenBytes]);
  const jackReply = once(speakerUdp, 'message');
  speakerUdp.send(jsub, port, '127.0.0.1');
  const [jack] = await jackReply;
  assert.equal(jack.length, 8);
  assert.equal(jack.toString('ascii', 0, 4), 'JACK');
  assert.equal(jack.toString('ascii', 4, 8), room);

  nativeGuest.socket.send(JSON.stringify({ type: 'status', directUdp: true }));

  // Host sends encrypted UDP Opus v2 -> nativeSpeaker gets JMED over UDP, wsGuest gets WS Opus v2!
  const hostUdp = createSocket('udp4');
  t.after(() => hostUdp.close());
  const { datagram, sendDatagram } = makeEncryptedSender(hostUdp, port, room, key);

  const modeOpus = message(host.socket, m => m.type === 'media-mode' && m.transport === 'opus');
  sendDatagram(datagram(0, Buffer.alloc(0)));
  await modeOpus;

  const opusPayload = buildOpusV2({
    seq: 77,
    serverTs: 1700000005000.25,
    redundant: Buffer.from([0x01, 0x02]),
    primary: Buffer.from([0xfc, 0xaa, 0xbb, 0xcc]),
  });
  const jmedMsg = once(speakerUdp, 'message');
  const wsBinMsg = message(wsGuest.socket, (_, bin) => bin);
  sendDatagram(datagram(1, opusPayload));

  const [[jmed], wsReceived] = await Promise.all([jmedMsg, wsBinMsg]);
  assert.equal(jmed.toString('ascii', 0, 4), 'JMED');
  assert.equal(jmed.toString('ascii', 4, 8), room);
  assert.deepEqual(jmed.subarray(8), opusPayload);
  assert.deepEqual(wsReceived, opusPayload);
  assert.equal(nativeWsBins.length, 0, 'native directUdp speaker must not get duplicate WS packets');

  // Now test Host sending Binary Opus v2 directly over WebSocket (flags=0 -> server stamps serverTs!)
  host.socket.send(JSON.stringify({ type: 'live', on: true }));
  await message(wsGuest.socket, m => m.type === 'state' && m.state.live.on && !m.state.live.source);

  const wsOpusNoTs = buildOpusV2({
    seq: 1,
    serverTs: null,
    primary: Buffer.from([0xf8, 0x42]),
  });
  const jmedFromWs = once(speakerUdp, 'message');
  const wsGuestFromWs = message(wsGuest.socket, (_, bin) => bin);
  const wsTransportState = message(wsGuest.socket, m => !Buffer.isBuffer(m) && m.type === 'state' && m.state.live.transport === 'ws-opus');
  host.socket.send(wsOpusNoTs, { binary: true });

  const [[jmed2], wsOut2, stWsOpus] = await Promise.all([jmedFromWs, wsGuestFromWs, wsTransportState]);
  assert.equal(stWsOpus.state.live.transport, 'ws-opus');
  assert.equal(jmed2.toString('ascii', 0, 8), `JMED${room}`);
  assert.equal(wsOut2[0], OPUS_V2_MAGIC);
  assert.equal(wsOut2[1], 1); // server stamped hasServerTs
  assert.ok(Number.isFinite(wsOut2.readDoubleBE(8)) && wsOut2.readDoubleBE(8) > 1_700_000_000_000);
  assert.deepEqual(jmed2.subarray(8), wsOut2);

  // Multi-guest phoneLead reports also adapt delay for ws-opus rooms!
  const rampMsg = message(wsGuest.socket, m => !Buffer.isBuffer(m) && m.type === 'state' && !!m.state.live.ramp);
  nativeGuest.socket.send(JSON.stringify({ type: 'status', phoneStart: stWsOpus.state.live.startedAt, phoneLead: 130 }));
  wsGuest.socket.send(JSON.stringify({ type: 'status', phoneStart: stWsOpus.state.live.startedAt, phoneLead: 172 }));
  const ramped = (await rampMsg).state;
  assert.equal(ramped.delay, 185);
  assert.equal(ramped.live.ramp.from, 140);
  assert.ok(liveState.startedAt > 0);
});

test('UDP relay validates Opus v1 & v2 RED bounds, replay window, uint32 wrap-around, rtc-stop, and media-disable', { timeout: 10000 }, async (t) => {
  const { port, join } = await startRelay(t);
  const host = await join('host');
  const room = host.welcome.room;
  const { socket } = await join('listener', room);
  const key = randomBytes(16);
  const started = message(socket, m => m.state?.live.rtc === true);
  host.socket.send(JSON.stringify({ type: 'live', on: true, source: 'iphone', mediaKey: key.toString('hex') }));
  const { startedAt } = (await started).state.live;

  const received = [];
  let notifyCount = null;
  const waitForCount = (n) => new Promise(resolve => {
    if (received.length >= n) return resolve();
    notifyCount = () => { if (received.length >= n) resolve(); };
  });

  await connectWebRtcGuest(t, socket, startedAt, packet => {
    received.push(Buffer.from(packet));
    notifyCount?.();
  });

  const udp = createSocket('udp4');
  t.after(() => udp.close());
  const { datagram, sendDatagram } = makeEncryptedSender(udp, port, room, key);

  const opusReady = message(host.socket, m => m.type === 'media-mode' && m.transport === 'opus');
  const probe = setInterval(() => sendDatagram(datagram(0, Buffer.alloc(0))), 25);
  t.after(() => clearInterval(probe));
  await opusReady;
  clearInterval(probe);

  // 1) Malformed v1 RED packet where 6 + redundantLength == payload.length
  const noPrimary = Buffer.alloc(10);
  noPrimary.writeUInt32BE(100, 0);
  noPrimary.writeUInt16BE(4, 4);
  sendDatagram(datagram(1, noPrimary));

  // 2) Malformed v1 RED packet where 6 + redundantLength > payload.length
  const overflowRed = Buffer.alloc(9);
  overflowRed.writeUInt32BE(101, 0);
  overflowRed.writeUInt16BE(200, 4);
  sendDatagram(datagram(2, overflowRed));

  // 3) Malformed Opus v2 packets (overflowing redundantLen or NaN serverTs) must NOT fall through to v1!
  const corruptV2Len = Buffer.alloc(20);
  corruptV2Len[0] = OPUS_V2_MAGIC;
  corruptV2Len[1] = 1;
  corruptV2Len.writeUInt16BE(10, 2); // 16 + 10 >= 20 -> invalid!
  sendDatagram(datagram(3, corruptV2Len));

  const corruptV2Nan = Buffer.alloc(18);
  corruptV2Nan[0] = OPUS_V2_MAGIC;
  corruptV2Nan[1] = 1;
  corruptV2Nan.writeDoubleBE(Number.NaN, 8);
  corruptV2Nan.set([0xf8, 0x01], 16);
  sendDatagram(datagram(4, corruptV2Nan));

  // 4) Truncated plaintext (< 7 bytes, non-empty)
  sendDatagram(datagram(5, Buffer.from([1, 2, 3, 4, 5, 6])));

  // 5) Valid uint32 wrap-around packets + out-of-order counter within 64-packet window
  function opusFrame(seq, byte) {
    const p = Buffer.alloc(8);
    p.writeUInt32BE(seq >>> 0, 0);
    p.writeUInt16BE(0, 4);
    p.set([0xf8, byte], 6);
    return p;
  }
  const wrapBefore = opusFrame(0xffffffff, 0x01);
  const wrapAfter = opusFrame(0x00000000, 0x02);
  const outOfOrderInWindow = opusFrame(0x00000001, 0x03);

  sendDatagram(datagram(80, wrapBefore));
  sendDatagram(datagram(81, wrapAfter));
  sendDatagram(datagram(10, opusFrame(5, 0x99))); // <= 81 - 64 -> dropped
  sendDatagram(datagram(75, outOfOrderInWindow));
  sendDatagram(datagram(75, outOfOrderInWindow)); // replay -> dropped

  await waitForCount(3);
  assert.deepEqual(received, [wrapBefore, wrapAfter, outOfOrderInWindow]);

  // 6) Mismatched startedAt on rtc-stop is ignored; matching startedAt drops peer -> PCM.
  socket.send(JSON.stringify({ type: 'rtc-stop', startedAt: startedAt - 1 }));
  await wait(40);
  const backToPcm = message(host.socket, m => m.type === 'media-mode' && m.transport === 'pcm');
  socket.send(JSON.stringify({ type: 'rtc-stop', startedAt }));
  await backToPcm;

  // 7) Host media-disable clears live.rtc and live.transport cleanly.
  const disabled = message(socket, m => m.type === 'state' && m.state.live.rtc === undefined);
  host.socket.send(JSON.stringify({ type: 'media-disable' }));
  const st = (await disabled).state;
  assert.equal(st.live.on, true);
  assert.equal(st.live.rtc, undefined);
  assert.equal(st.live.transport, undefined);
});

test('binary WebSocket relay rejects malformed PCM v1 / Opus v2 frames and forwards valid ones', { timeout: 5000 }, async (t) => {
  const { join } = await startRelay(t);
  const host = await join('host');
  const room = host.welcome.room;
  const guest1 = await join('listener', room);
  const guest2 = await join('listener', room);

  const liveOn = message(guest1.socket, m => m.type === 'state' && m.state.live.on);
  host.socket.send(JSON.stringify({ type: 'live', on: true }));
  await liveOn;

  const validPacket = Buffer.from(packLive({
    seq: 7, t: Date.now(), sampleRate: 48000, channels: 2, pcm: new Int16Array(960),
  }));
  guest2.socket.send(validPacket, { binary: true });
  host.socket.send(Buffer.alloc(12), { binary: true });

  // Wrong version (byte 0 = 3)
  const badVer = Buffer.from(validPacket);
  badVer[0] = 3;
  host.socket.send(badVer, { binary: true });

  // Malformed Opus v2 over WS (byte 0 = 2, truncated < 17B or invalid flags)
  host.socket.send(Buffer.from([2, 0, 0, 0, 1, 2, 3]), { binary: true });
  const badOpusFlags = Buffer.alloc(18);
  badOpusFlags[0] = 2;
  badOpusFlags[1] = 7;
  host.socket.send(badOpusFlags, { binary: true });

  const badCh = Buffer.from(validPacket);
  badCh[1] = 0;
  host.socket.send(badCh, { binary: true });

  const badSr = Buffer.from(validPacket);
  badSr.writeUInt32LE(100, 4);
  host.socket.send(badSr, { binary: true });

  const badTs = Buffer.from(validPacket);
  badTs.writeDoubleLE(Number.NaN, 16);
  host.socket.send(badTs, { binary: true });

  const badLen = Buffer.concat([validPacket, Buffer.alloc(2)]);
  host.socket.send(badLen, { binary: true });

  const expected = Buffer.from(packLive({
    seq: 99, t: Date.now(), sampleRate: 48000, channels: 2, pcm: new Int16Array(960),
  }));
  const gotBinary = message(guest1.socket, (_, isBinary) => isBinary);
  host.socket.send(expected, { binary: true });
  const actual = await gotBinary;
  assert.deepEqual(actual, expected);
});

test('a congested guest skips excess live audio and resumes with the current frame', () => {
  const sent = [];
  const pending = [];
  const guest = {
    info: {}, bufferedAmount: 0,
    send(packet, options, done) { sent.push(packet); pending.push(done); },
  };
  for (let seq = 0; seq < 10; seq++) sendLiveAudio(guest, seq, 10, 45);
  assert.deepEqual(sent, [0, 1, 2, 3]);
  pending.shift()();
  sendLiveAudio(guest, 10, 10, 45);
  assert.equal(sent.at(-1), 10);
  for (const done of pending) done();
  assert.equal(guest.info.pendingAudioMs, 0);
  sendLiveAudio(guest, 11, 100, 45);
  assert.equal(sent.at(-1), 11);
});
