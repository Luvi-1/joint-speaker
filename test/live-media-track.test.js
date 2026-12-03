import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveMediaTrack } from '../public/live-media-track.js';

test('Safari changes players only after sustained high buffering and a scheduled replacement frame', async (t) => {
  const signals = [];
  const gainEvents = [];
  const ctx = { currentTime: 2, state: 'running' };
  const decoder = {};
  const live = { prepareWsOpus: async () => decoder, handleOpus() {} };
  const track = new LiveMediaTrack(100, ctx, null, msg => signals.push(msg.type), () => {}, live);
  t.after(() => track.close());
  track.session = 'one';
  track.channel = { readyState: 'open', close() {} };
  track.gate = {
    gain: {
      setValueAtTime(value, when) { gainEvents.push([value, when]); },
      linearRampToValueAtTime(value, when) { gainEvents.push([value, when]); },
    },
    disconnect() {},
  };
  let delay = 0;
  let count = 0;
  let buffer = 232;
  track.receiver = { track: { muted: false }, getStats: async () => {
    const report = { type: 'inbound-rtp', packetsReceived: ++count,
      jitterBufferDelay: delay += buffer / 1000, jitterBufferEmittedCount: count };
    return new Map([['audio', report]]);
  } };

  await track.checkReception();
  assert.equal(track.active, false);
  ctx.currentTime += 0.01;
  await track.checkReception();
  assert.equal(track.active, true);
  assert.equal(track.bufferMs, 232);
  assert.equal(signals.includes('audio-track-packets'), false);
  buffer = 20;
  await track.checkReception();
  assert.equal(track.highBufferSince, null);
  buffer = 232;
  await track.checkReception();
  track.highBufferSince -= 1600;
  await track.checkReception();
  assert.equal(signals.at(-1), 'audio-track-packets');
  track.receivePacket(new ArrayBuffer(24));
  assert.equal(track.packetMode, false);
  live.handleOpus = (_, received) => {
    assert.equal(received, decoder);
    live.lastPlayout = { start: 2.03, captureMs: 100 };
  };
  track.receivePacket(new ArrayBuffer(24));
  assert.equal(track.packetMode, true);
  assert.deepEqual(gainEvents.at(-1), [0, 2.03]);
  assert.equal(signals.at(-1), 'audio-track-packets-active');
  track.lastMedia -= 1500;
  await track.checkReception();
  assert.equal(track.active, false);
  assert.equal(track.packetMode, false);
  assert.equal(signals.at(-1), 'audio-track-stop');
});

test('capture to track telemetry handles the RTP timestamp wrapping across its clock anchor', (t) => {
  const track = new LiveMediaTrack(100, {}, null, () => {}, () => {});
  t.after(() => track.close());
  const now = performance.now();
  track.active = true;
  track.anchor = { rtp: 0xffffff00, captureMs: now - 70 };
  track.receiver = { getSynchronizationSources: () => [{ timestamp: now, rtpTimestamp: 224 }] };
  assert.equal(track.captureToTrackMs({ synced: true, toLocal: ms => ms }), 60);
});

test('a guest on the shared deadline asks for data-channel packets as soon as the channel opens', async (t) => {
  const signals = [];
  const ctx = { currentTime: 2, state: 'running' };
  const decoder = {};
  const live = { prepareWsOpus: async () => decoder, handleOpus() {} };
  const track = new LiveMediaTrack(100, ctx, null, msg => signals.push(msg.type), () => {}, live, true);
  t.after(() => track.close());
  track.session = 'one';
  track.channel = { readyState: 'open', close() {} };
  let polled = false;
  track.receiver = { track: { muted: false }, getStats: async () => { polled = true; return new Map(); } };

  await track.requestPackets();
  assert.equal(signals.at(-1), 'audio-track-packets');
  await track.checkReception();
  assert.equal(polled, false, 'the RTP track is never switched on');
  assert.equal(track.active, false);
  live.handleOpus = () => { live.lastPlayout = { start: 2.03, captureMs: 100 }; };
  track.receivePacket(new ArrayBuffer(24));
  assert.equal(track.packetMode, true);
  assert.equal(signals.at(-1), 'audio-track-packets-active');
});
