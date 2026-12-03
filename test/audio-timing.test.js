import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDecoder, createEncoder } from 'libopus-wasm';
import {
  Clock,
  decodeAudio,
  FilePlayer,
  LiveReceiver,
  OPUS_QUEUE_MIN,
  OPUS_V2_HEADER_BYTES,
  packLive,
  packOpusV2,
  parseOpusPacket,
  releaseAudio,
  resumeAudio,
  Scheduler,
  unlockAudio,
} from '../public/audio.js';
import { CaptureProcessor } from '../public/capture-worklet.js';
import { PlaybackProcessor } from '../public/playback-worklet.js';
import { RealtimeGuest } from '../public/realtime-audio.js';

function playback(t) {
  const starts = [];
  const stops = [];
  const ramps = [];
  const disconnected = [];
  const ctx = {
    state: 'running',
    currentTime: 0,
    createBuffer: (numberOfChannels, frames, sampleRate) => {
      const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(frames));
      return {
        numberOfChannels,
        length: frames,
        sampleRate,
        duration: frames / sampleRate,
        getChannelData: (c) => channels[c],
      };
    },
    createBufferSource: () => {
      const node = {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect: (target) => target,
        start(when, offset = 0) {
          starts.push({ when, offset, buffer: this.buffer, rate: this.playbackRate.value, node });
        },
        stop(when) {
          stops.push({ when, node });
        },
        disconnect() {
          disconnected.push(node);
        },
      };
      return node;
    },
    createGain: () => {
      const gainNode = {
        connect: () => {},
        disconnect: () => { disconnected.push(gainNode); },
        gain: {
          setValueAtTime: () => {},
          linearRampToValueAtTime: (value, when) => ramps.push({ value, when }),
          exponentialRampToValueAtTime: () => {},
        },
      };
      return gainNode;
    },
    createOscillator: () => {
      const osc = {
        type: 'sine',
        frequency: { value: 440 },
        onended: null,
        connect: (target) => target,
        start(when) { starts.push({ when, osc }); },
        stop(when) { stops.push({ when, osc }); },
        disconnect() { disconnected.push(osc); },
      };
      return osc;
    },
  };
  const scheduler = new Scheduler(ctx, { toLocal: (time) => time }, {});
  t.after(() => scheduler.destroy());
  scheduler.map = 0;
  const live = new LiveReceiver(scheduler);
  live.delay = 180;
  live.phone = true;
  const packet = (seq, time) => packLive({
    seq, t: time, sampleRate: 48_000, channels: 1, pcm: new Int16Array(480).fill(8000),
  });
  return { ctx, live, packet, starts, stops, ramps, disconnected, scheduler };
}

function opusFrame(seq, current = [0xf8, 0xff, 0xfe], previous = []) {
  const payload = new Uint8Array(6 + previous.length + current.length);
  const data = new DataView(payload.buffer);
  data.setUint32(0, seq >>> 0);
  data.setUint16(4, previous.length);
  payload.set(previous, 6);
  payload.set(current, 6 + previous.length);
  return payload.buffer;
}

// ------------------------------------------------ Existing baseline behavior

test('suspended speakers discard live PCM and resume with fresh audio', (t) => {
  const { ctx, live, packet, starts } = playback(t);
  ctx.state = 'suspended';
  live.handle(packet(0, 1000));
  assert.equal(starts.length, 0);
  assert.equal(live.lastSeq, null);
  ctx.state = 'running';
  live.handle(packet(1, 1010));
  assert.equal(starts.length, 1);
  assert.equal(live.lastSeq, 1);
});

test('iPhone playback trims a late packet to its remaining audio', (t) => {
  const { ctx, live, packet, starts, ramps } = playback(t);
  ctx.currentTime = 1.174;
  live.handle(packet(0, 1000));
  assert.equal(starts.length, 1);
  assert.ok(starts[0].offset > 0 && starts[0].offset < 0.01);
  assert.ok(starts[0].when >= 1.182);
  assert.equal(ramps.length, 1);
});

test('a missing packet and a backwards clock correction cannot overlap queued audio', (t) => {
  const { live, packet, starts, scheduler } = playback(t);
  live.handle(packet(0, 1000));
  const firstEnd = scheduler.nextTime;
  live.handle(packet(2, 950));
  live.handle(packet(3, 1020));
  assert.equal(starts.length, 3);
  const { when, buffer } = starts[1];
  assert.equal(when, firstEnd);
  assert.equal(buffer.getChannelData(0)[0], 8000 / 32768);
  assert.equal(buffer.getChannelData(0).at(-1), 0);
  assert.ok(starts[2].when >= when + buffer.duration);
});

test('iPhone playback resumes with the first usable packet after a full miss', (t) => {
  const { ctx, live, packet, starts } = playback(t);
  live.handle(packet(0, 1000));
  ctx.currentTime = 1.205;
  live.handle(packet(1, 1010));
  live.handle(packet(2, 1020));
  live.handle(packet(3, 1030));
  assert.equal(starts.length, 2);
  assert.ok(starts[1].offset > 0 && starts[1].offset < 0.01);
});

test('a shared delay ramp changes playout without cutting or overlapping packets', (t) => {
  const { live, packet, starts, scheduler } = playback(t);
  live.delay = 60;
  live.ramp = { from: 80, at: 1000, duration: 2000 };
  live.handle(packet(0, 1000));
  live.handle(packet(1, 1010));
  assert.equal(starts.length, 2);
  assert.ok(Math.abs(starts[0].when - 1.08) < 0.00001);
  assert.ok(Math.abs(starts[1].when - 1.0899) < 0.00001);
  assert.ok(Math.abs(scheduler.nextTime - 1.0998) < 0.00001);
});

test('guest feedback measures required lead and ignores an isolated spike', (t) => {
  const { ctx, live, packet } = playback(t);
  for (let i = 0; i < 20; i++) {
    const capture = 1000 + i * 10;
    ctx.currentTime = (capture + (i === 0 ? 100 : 26)) / 1000;
    live.handle(packet(i, capture));
  }
  assert.equal(live.requiredLead(), 34);
});

test('one guest uses a short local queue even when the room or host clock is far behind', (t) => {
  const { ctx, live, packet, starts } = playback(t);
  live.single = true;
  live.delay = 180;
  ctx.currentTime = 1.15;
  live.handle(packet(0, 1000));
  assert.equal(starts.length, 1);
  assert.ok(Math.abs(starts[0].when - 1.178) < 0.001);

  ctx.currentTime = 1.16;
  live.handle(packet(1, 1010));
  assert.equal(starts.length, 2);
  assert.ok(Math.abs(starts[1].when - 1.188) < 0.001);
  assert.equal(live.requiredLead(), null);
});

test('one guest skips the stale part of a Wi-Fi burst and resumes at the live edge', (t) => {
  const { ctx, live, packet, starts } = playback(t);
  live.single = true;
  ctx.currentTime = 1.03;
  live.handle(packet(0, 1000));
  ctx.currentTime = 1.13;
  for (let i = 1; i <= 10; i++) live.handle(packet(i, 1000 + i * 10));
  assert.ok(starts.length < 6);
  assert.ok(starts.at(-1).when < ctx.currentTime + 0.030);
});

test('one guest recovers when the connection permanently becomes slower', (t) => {
  const { ctx, live, packet, starts } = playback(t);
  live.single = true;
  ctx.currentTime = 1.03;
  live.handle(packet(0, 1000));
  for (let i = 1; i <= 12; i++) {
    ctx.currentTime = 1.13 + i * 0.01;
    live.handle(packet(i, 1000 + i * 10));
  }
  assert.ok(starts.length > 2);
  assert.ok(Math.abs(starts.at(-1).when - ctx.currentTime - 0.028) < 0.002);
});

test('one guest absorbs recurring batches without retaining a long delay', (t) => {
  const { ctx, live, packet, scheduler } = playback(t);
  live.single = true;
  let settledDrops;
  for (let i = 0; i < 80; i++) {
    ctx.currentTime = (1060 + i * 40) / 1000;
    for (let j = 0; j < 4; j++) live.handle(packet(i * 4 + j, 1000 + i * 40 + j * 10));
    if (i === 30) settledDrops = scheduler.stats.drops;
    if (i >= 30) {
      assert.ok(scheduler.nextTime - ctx.currentTime > 0.048);
      assert.equal(scheduler.stats.drops, settledDrops);
    }
    assert.ok(scheduler.nextTime - ctx.currentTime < 0.065);
  }
});

test('single-guest HTTP Opus playback absorbs recurring short TCP stalls without clipping packets', (t) => {
  const { ctx, live, scheduler, starts } = playback(t);
  live.single = true;
  const decoder = {
    channels: 1,
    decodeFloat: () => new Float32Array(480).fill(0.25),
  };
  let lastArrivalMs = 0;
  let settledDrops;
  let settledStarts;
  for (let seq = 0; seq < 360; seq++) {
    const captureMs = 1000 + seq * 10;
    // Once every 120 ms, TCP holds a packet and delivers it alongside its successors.
    const arrivalMs = Math.max(lastArrivalMs, captureMs + (seq % 12 === 4 ? 30 : 0));
    lastArrivalMs = arrivalMs;
    ctx.currentTime = arrivalMs / 1000;
    live.handleOpus(packOpusV2({ seq, serverTs: captureMs, primary: [1] }), decoder);
    if (seq === 119) {
      settledDrops = scheduler.stats.drops;
      settledStarts = starts.length;
    }
  }
  assert.equal(scheduler.stats.drops, settledDrops);
  assert.equal(starts.length - settledStarts, 240);
  assert.ok(starts.slice(settledStarts).every(({ offset }) => offset < 0.001));
  assert.ok(live.singleLead <= 0.044);
});

test('Opus conceals a lost frame and ignores the original if it subsequently arrives', (t) => {
  const { ctx, live, starts } = playback(t);
  live.single = true;
  let decodes = 0;
  let concealed = 0;
  const decoder = {
    decodeFloat() {
      decodes++;
      return new Float32Array(960).fill(0.3);
    },
    decodePacketLossFloat() {
      concealed++;
      return new Float32Array(960).fill(0.15);
    },
  };
  function frame(seq, previous = []) {
    const payload = new Uint8Array(7 + previous.length);
    const data = new DataView(payload.buffer);
    data.setUint32(0, seq);
    data.setUint16(4, previous.length);
    payload.set(previous, 6);
    return payload.buffer;
  }
  ctx.currentTime = 1.05;
  live.handleOpus(frame(5), decoder);
  ctx.currentTime = 1.07;
  live.handleOpus(frame(7), decoder);
  live.handleOpus(frame(6), decoder);
  assert.equal(decodes, 2);
  assert.equal(concealed, 1);
  assert.equal(starts.length, 3);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(Math.abs(starts[i].when - starts[i - 1].when - 0.01) < 0.001);
  }
  ctx.currentTime = 1.09;
  live.handleOpus(frame(9, [1]), decoder);
  assert.equal(decodes, 4);
  assert.equal(concealed, 1);
  assert.equal(starts.length, 5);
});

// -------------------------------------------------------------- Clock sync

test('Clock converges quickly after an asymmetric cold-start spike and rejects high-RTT outliers', () => {
  const clock = new Clock();
  const trueOffset = 5000;

  // Ping 1: Wi-Fi wake-up adds 110 ms uplink stall + 4 ms downlink (RTT = 114 ms, midpoint error = +53 ms).
  clock.addSample(100, 100 + 110 + trueOffset, 214);
  assert.equal(clock.synced, false);
  assert.ok(Math.abs(clock.offset - (trueOffset + 53)) < 1);

  // Pings 2 & 3: clean 6 ms RTT pings arrive; clock must shed the cold spike before synced flips true.
  clock.addSample(220, 223 + trueOffset, 226);
  assert.equal(clock.synced, false);
  clock.addSample(340, 343 + trueOffset, 346);
  assert.equal(clock.synced, true);
  assert.ok(Math.abs(clock.offset - trueOffset) < 2.5, `expected <2.5ms error, got ${clock.offset - trueOffset}`);

  // Inject multiple massive asymmetric congestion spikes (RTT = 400 ms, +195 ms midpoint bias).
  for (let i = 0; i < 6; i++) {
    const t0 = 500 + i * 100;
    clock.addSample(t0, t0 + 398 + trueOffset, t0 + 400);
  }
  assert.ok(Math.abs(clock.offset - trueOffset) < 2.5, 'high-RTT spikes must not pollute best-quarter estimate');

  // Invalid/NaN/negative samples are ignored safely.
  clock.addSample(NaN, 1000, 1010);
  clock.addSample(1000, NaN, 1010);
  clock.addSample(1020, 6000, 1010); // negative RTT
  clock.addSample(1000, 9000, 7000); // >= 5000 ms RTT
  assert.ok(Number.isFinite(clock.offset));
  assert.ok(Math.abs(clock.offset - trueOffset) < 2.5);
});

test('Clock detects sleep/wake clock steps immediately without losing synced status', () => {
  const clock = new Clock();
  for (let i = 0; i < 15; i++) {
    const t0 = 1000 + i * 120;
    clock.addSample(t0, t0 + 3 + 2000, t0 + 6);
  }
  assert.equal(clock.synced, true);
  assert.ok(Math.abs(clock.offset - 2000) < 0.5);

  // Phone sleeps for 4.5 seconds while performance.now() pauses -> true offset jumps to 6500.
  // Even though 15 old 6ms samples are still within the 40s window, causality violation flushes them.
  clock.addSample(3000, 3004 + 6500, 3008);
  assert.equal(clock.synced, true);
  assert.equal(clock.samples.length, 1);
  assert.ok(Math.abs(clock.offset - 6500) < 1);
});

// -------------------------------------------- Scheduler & FilePlayer sync

test('Scheduler prevents overlapping playback on backwards resync and cleans up future nodes on scheduled pause', (t) => {
  const { ctx, starts, stops, disconnected, scheduler } = playback(t);
  const makeChunk = () => ctx.createBuffer(2, 4800, 48_000); // 100ms

  // Schedule 4 contiguous 100ms file chunks: [1.0, 1.1], [1.1, 1.2], [1.2, 1.3], [1.3, 1.4].
  for (let i = 0; i < 4; i++) {
    assert.equal(scheduler.push(makeChunk(), 1000 + i * 100), true);
  }
  assert.equal(starts.length, 4);
  assert.equal(scheduler.active.size, 4);

  // A stale chunk completely behind earliest (ctx.currentTime = 0, earliest = 0.02) is dropped
  // WITHOUT wiping out the healthy future queue at 1.4s.
  ctx.currentTime = 0.5;
  assert.equal(scheduler.push(makeChunk(), 100), false);
  assert.ok(Math.abs(scheduler.nextTime - 1.4) < 0.001);
  assert.equal(scheduler.active.size, 4);

  // Now simulate a backwards clock/nudge jump of 180ms: next chunk wants to play at 1.22s (< tail 1.40s).
  // Chunks starting >= 1.22s ([1.3, 1.4]) must be cancelled & disconnected, and [1.2, 1.3] stopped at 1.22s.
  assert.equal(scheduler.push(makeChunk(), 1220), true);
  assert.ok(disconnected.includes(starts[3].node), 'future chunk after cut point should be disconnected');
  assert.ok(stops.some((s) => s.node === starts[2].node && Math.abs(s.when - 1.22) < 0.001));

  // Scheduled pause at 1.25s cancels anything starting >= 1.25s and stops active audio at 1.25s.
  scheduler.stopAll(1.25);
  assert.ok(stops.some((s) => Math.abs(s.when - 1.25) < 0.001));

  // Immediate stopAll disconnects remaining sources and clears active set.
  scheduler.stopAll();
  assert.equal(scheduler.active.size, 0);
});

test('Scheduler freezes clock map while suspended/interrupted and honors iOS Bluetooth getOutputTimestamp', (t) => {
  const { ctx, scheduler } = playback(t);
  ctx.outputLatency = undefined; // iOS Safari omits outputLatency
  ctx.baseLatency = 0.005;
  const nowPerf = performance.now();
  ctx.currentTime = 10;
  ctx.getOutputTimestamp = () => ({ contextTime: 9.68, performanceTime: nowPerf }); // ~320ms AirPods latency
  scheduler.map = null;
  scheduler.updateMap();
  const runningMap = scheduler.map;
  assert.ok(Math.abs(runningMap - (9.68 - nowPerf / 1000)) < 0.05);

  // Round-trip serverToCtx <-> ctxToServer with non-zero nudge.
  scheduler.nudgeMs = 175;
  const targetCtx = scheduler.serverToCtx(5432.1);
  assert.ok(Math.abs(scheduler.ctxToServer(targetCtx) - 5432.1) < 0.01);

  // Transitioning to iOS 'interrupted' must freeze scheduler.map rather than drifting.
  ctx.state = 'interrupted';
  ctx.currentTime = 10; // frozen hardware clock
  scheduler.updateMap();
  assert.equal(scheduler.map, runningMap);
});

test('FilePlayer plays cleanly with high Bluetooth outputLatency and +280ms timing nudge without dropping', (t) => {
  const { ctx, starts, scheduler } = playback(t);
  const clock = new Clock();
  clock.addSample(0, 5002, 4);
  clock.addSample(10, 5012, 14);
  clock.addSample(20, 5022, 24);
  scheduler.clock = clock;

  // Simulate 250ms Bluetooth speaker latency + +280ms user timing nudge (530ms total lead needed!).
  ctx.currentTime = 20;
  ctx.outputLatency = 0.25;
  scheduler.nudgeMs = 280;
  scheduler.map = null;
  scheduler.updateMap();

  const song = ctx.createBuffer(2, 48_000 * 10, 48_000); // 10-second song
  const player = new FilePlayer(scheduler, clock);
  t.after(() => player.stop());
  player.setBuffer('track-1', song);

  // Guest joins 2 seconds into an already-playing song.
  const nowServer = clock.now();
  player.apply({ playing: true, startAt: nowServer - 2000, offset: 0, pauseAt: 0 });

  assert.ok(starts.length >= 15, `expected ~2.0s of lookahead chunks queued, got ${starts.length}`);
  assert.equal(scheduler.stats.drops, 0, 'must not drop chunks in an infinite loop under high latency/nudge');
  assert.ok(starts[0].when >= ctx.currentTime + 0.02);

  // Simulate a 1.5-second background tab timer stall: 2.0s lookahead keeps audio continuous,
  // and simulated 4-second sleep recovers immediately in a single tick().
  ctx.currentTime += 1.5;
  player.tick();
  assert.equal(scheduler.stats.drops, 0);

  ctx.currentTime += 4.0;
  player.tick();
  assert.ok(scheduler.nextTime > ctx.currentTime + 1.5, 'should immediately refill lookahead after wake');
});

// ------------------------------------ Opus wrap-around & real libopus RED

test('Opus handles 16-bit (65535 -> 0) and 32-bit (0xFFFFFFFF -> 0) sequence wrap-around seamlessly', (t) => {
  const { ctx, live, starts } = playback(t);
  live.single = true;
  let decodes = 0;
  let concealed = 0;
  const decoder = {
    channels: 2,
    sampleRate: 48_000,
    decodeFloat() {
      decodes++;
      return new Float32Array(960).fill(0.25);
    },
    decodePacketLossFloat() {
      concealed++;
      return new Float32Array(960).fill(0.1);
    },
  };

  // 1) 16-bit sequence wrap-around: 65534 -> 65535 -> (0 lost, recovered via RED on 1!) -> delayed 65535 ignored.
  ctx.currentTime = 2.0;
  live.handleOpus(opusFrame(65534), decoder);
  ctx.currentTime = 2.01;
  live.handleOpus(opusFrame(65535), decoder);
  ctx.currentTime = 2.03;
  live.handleOpus(opusFrame(1, [0xf8, 0xff, 0xfe], [0xf8, 0xff, 0xfe]), decoder); // recovers seq 0 from RED
  live.handleOpus(opusFrame(65535), decoder); // late pre-wrap packet must be ignored!
  ctx.currentTime = 2.04;
  live.handleOpus(opusFrame(2), decoder);

  assert.equal(decodes, 5);
  assert.equal(concealed, 0);
  assert.equal(starts.length, 5);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(Math.abs(starts[i].when - starts[i - 1].when - 0.01) < 0.0015);
  }

  // 2) 32-bit sequence wrap-around: 0xFFFFFFFE -> 0xFFFFFFFF -> 0 -> 1, late 0xFFFFFFFF ignored.
  live.reset();
  starts.length = 0;
  decodes = 0;
  ctx.currentTime = 5.0;
  live.handleOpus(opusFrame(0xFFFFFFFE), decoder);
  ctx.currentTime = 5.01;
  live.handleOpus(opusFrame(0xFFFFFFFF), decoder);
  ctx.currentTime = 5.02;
  live.handleOpus(opusFrame(0), decoder);
  live.handleOpus(opusFrame(0xFFFFFFFF), decoder); // late pre-wrap packet ignored
  ctx.currentTime = 5.03;
  live.handleOpus(opusFrame(1), decoder);

  assert.equal(decodes, 4);
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) {
    assert.ok(Math.abs(starts[i].when - starts[i - 1].when - 0.01) < 0.0015);
  }
});

test('Real libopus-wasm recovers RED frames on single and burst loss and survives corrupt payloads', async (t) => {
  const { ctx, live, starts } = playback(t);
  live.single = true;
  const encoder = await createEncoder({ sampleRate: 48_000, channels: 2, frameSize: 480, bitrate: 96_000 });
  const decoder = await createDecoder({ sampleRate: 48_000, channels: 2 });
  t.after(() => {
    encoder.free();
    decoder.free();
  });

  const encodeTone = (seq) => {
    const pcm = new Float32Array(960);
    for (let i = 0; i < 480; i++) {
      const sample = Math.sin((seq * 480 + i) * 0.12) * 0.5;
      pcm[i * 2] = sample;
      pcm[i * 2 + 1] = sample;
    }
    return encoder.encodeFloat(pcm, { frameSize: 480 });
  };

  const f0 = encodeTone(0);
  const f1 = encodeTone(1);
  const f2 = encodeTone(2);
  const f6 = encodeTone(6);
  const f7 = encodeTone(7);

  // Frame 0 arrives normally.
  ctx.currentTime = 1.0;
  live.handleOpus(opusFrame(0, f0), decoder);
  assert.equal(starts.length, 1);
  assert.equal(live.silent, false);
  assert.ok(live.level > 0.1);

  // Frame 1 is lost; Frame 2 arrives carrying Frame 1 as RED -> both play without PLC!
  ctx.currentTime = 1.02;
  live.handleOpus(opusFrame(2, f2, f1), decoder);
  assert.equal(starts.length, 3);

  // Burst loss (frames 3, 4, 5, 6 lost -> missing = 4 > 3); Frame 7 carries Frame 6 as RED.
  ctx.currentTime = 1.07;
  live.handleOpus(opusFrame(7, f7, f6), decoder);
  assert.equal(starts.length, 5, 'should recover both RED frame 6 and primary frame 7 after burst loss');

  // Corrupt RED + corrupt primary bytes must fall back to PLC instead of throwing OpusError.
  ctx.currentTime = 1.09;
  assert.doesNotThrow(() => {
    live.handleOpus(opusFrame(9, new Uint8Array([0x04]), new Uint8Array([0x04])), decoder);
  });
  assert.ok(starts.length >= 6);
});

test('LiveReceiver downsamples >96kHz PCM for Safari compatibility and accepts unaligned Uint8Array views', (t) => {
  const { ctx, live, starts } = playback(t);
  live.phone = false;
  live.delay = 200;

  // Simulate Safari/WebKit throwing NotSupportedError for 192 kHz AudioBuffers.
  const origCreateBuffer = ctx.createBuffer;
  ctx.createBuffer = (ch, frames, sr) => {
    if (sr > 96_000) throw new Error('NotSupportedError: sampleRate > 96000');
    return origCreateBuffer(ch, frames, sr);
  };

  const raw = packLive({
    seq: 0,
    t: 100,
    sampleRate: 192_000,
    channels: 2,
    pcm: new Int16Array(1920 * 2).fill(16384), // 10ms at 192kHz stereo
  });
  // Wrap at an odd byte offset (byteOffset = 1) to verify unaligned DataView/Int16Array handling.
  const unaligned = new Uint8Array(raw.byteLength + 1);
  unaligned.set(new Uint8Array(raw), 1);
  const view = unaligned.subarray(1);

  live.handle(view);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].buffer.sampleRate, 96_000);
  assert.ok(Math.abs(starts[0].buffer.duration - 0.01) < 0.0001);
  assert.ok(Math.abs(starts[0].buffer.getChannelData(0)[0] - 0.5) < 0.01);
});

// ------------------------------------------------- RealtimeGuest lifecycle

test('RealtimeGuest handles signaling races, duplicate answers, corrupt packets, and frees WASM decoder', async (t) => {
  const { ctx, live, starts } = playback(t);
  live.single = true;
  ctx.currentTime = 1.0;

  let freed = 0;
  let fakePeerInstance = null;
  class FakePeer {
    constructor(config) {
      this.config = config;
      this.iceGatheringState = 'gathering';
      this.signalingState = 'stable';
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.remoteDescriptions = [];
      this._listeners = new Set();
      fakePeerInstance = this;
    }
    createDataChannel(name, opts) {
      this.dc = { name, opts, binaryType: 'blob', closed: false, close() { this.closed = true; } };
      return this.dc;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = 'have-local-offer';
    }
    async setRemoteDescription(desc) {
      if (this.signalingState !== 'have-local-offer') throw new Error('InvalidStateError');
      this.remoteDescriptions.push(desc);
      this.signalingState = 'stable';
    }
    addEventListener(type, fn) { if (type === 'icegatheringstatechange') this._listeners.add(fn); }
    removeEventListener(type, fn) { if (type === 'icegatheringstatechange') this._listeners.delete(fn); }
    finishIce() {
      this.iceGatheringState = 'complete';
      for (const fn of [...this._listeners]) fn();
    }
    close() { this.connectionState = 'closed'; }
  }

  const signals = [];
  const loadOpus = async () => ({
    createDecoder: async () => ({
      channels: 2,
      sampleRate: 48_000,
      decodeFloat(bytes) {
        if (bytes[0] === 0x00) throw new Error('OpusError: InvalidPacket');
        return new Float32Array(960).fill(0.2);
      },
      decodePacketLossFloat() {
        return new Float32Array(960).fill(0.05);
      },
      free() { freed++; },
    }),
  });

  // 1) Normal signaling + duplicate answer + corrupt packet survival + clean close.
  const guest = new RealtimeGuest(live, (msg) => signals.push(msg), 12345, {
    RTCPeerConnection: FakePeer,
    location: { hostname: '::1', port: '3000', protocol: 'http:' },
    loadOpus,
  });
  assert.equal(fakePeerInstance.config.iceServers[0].urls, 'stun:[::1]:3000');

  const offerPromise = guest.offer();
  await new Promise((r) => setTimeout(r, 10));
  fakePeerInstance.finishIce();
  await offerPromise;
  assert.equal(signals.length, 1);
  assert.equal(signals[0].type, 'rtc-offer');

  await guest.answer({ type: 'rtc-answer', startedAt: 12345, sdp: 'v=0-answer' });
  // Duplicate rtc-answer after signalingState is 'stable' must not throw or tear down connection.
  await assert.doesNotReject(() => guest.answer({ type: 'rtc-answer', startedAt: 12345, sdp: 'v=0-answer-dup' }));
  assert.equal(guest.closed, false);

  fakePeerInstance.dc.onopen();
  guest.setActive(true);
  fakePeerInstance.dc.onmessage({ data: opusFrame(1, [0x00]) }); // corrupt Opus payload -> PLC, stays open!
  assert.equal(guest.closed, false);
  assert.equal(starts.length, 1);

  guest.close();
  assert.equal(freed, 1);
  assert.equal(signals.at(-1).type, 'rtc-stop');

  // 2) Race condition: closing while createDecoder() is still pending immediately frees WASM memory on resolve.
  let resolveDecoder;
  const raceGuest = new RealtimeGuest(live, () => {}, 99999, {
    RTCPeerConnection: FakePeer,
    loadOpus: async () => ({
      createDecoder: () => new Promise((res) => { resolveDecoder = res; }),
    }),
  });
  const pendingOffer = raceGuest.offer();
  await new Promise((r) => setTimeout(r, 5));
  raceGuest.close(false);
  resolveDecoder({ free() { freed++; } });
  await pendingOffer;
  assert.equal(freed, 2, 'decoder resolved after close() must be freed immediately');
});

// ------------------------------------------------ CaptureProcessor worklet

test('CaptureProcessor stamps the first sample of each chunk across render quanta', () => {
  const proc = new CaptureProcessor({ processorOptions: { chunk: 480, channels: 2 } });
  const chunks = [];
  proc.port.postMessage = (data, transfers) => chunks.push({ ...data, transfers });
  const input = [[new Float32Array(128)]];
  for (let q = 0; q < 12; q++) proc.process(q === 4 ? [] : input);
  assert.deepEqual(chunks.map(({ firstFrame }) => firstFrame), [0, 480, 960]);
  for (const { buffer, transfers } of chunks) {
    assert.equal(buffer.byteLength, 480 * 2 * 2);
    assert.deepEqual(transfers, [buffer]);
  }
});

test('CaptureProcessor handles mono, stereo, 5.1 downmix, silence, clipping/NaN, and clean stop', () => {
  // 1) Mono stream (input[1] is undefined!) duplicated cleanly to stereo L & R.
  const stereoOut = [];
  const proc = new CaptureProcessor({ processorOptions: { chunk: 4, channels: 2 } });
  proc.port.postMessage = ({ buffer: ab }) => stereoOut.push(new Int16Array(ab));

  const monoIn = new Float32Array([0.5, -1.5, 2.0, NaN]);
  assert.equal(proc.process([[monoIn]]), true);
  assert.equal(stereoOut.length, 1);
  assert.deepEqual([...stereoOut[0]], [
    16384, 16384,
    -32768, -32768,
    32767, 32767,
    0, 0,
  ]);

  // 2) 5.1 surround input preserves Center channel dialogue in both L and R.
  const fl = new Float32Array([0, 0, 0, 0]);
  const fr = new Float32Array([0, 0, 0, 0]);
  const fc = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  proc.process([[fl, fr, fc]]);
  assert.equal(stereoOut.length, 2);
  const expectedCenter = Math.round(0.5 * Math.SQRT1_2 * 0x7fff);
  assert.equal(stereoOut[1][0], expectedCenter);
  assert.equal(stereoOut[1][1], expectedCenter);

  // 3) Stereo-to-mono downmix averages L and R instead of dropping R.
  const monoChunks = [];
  const monoProc = new CaptureProcessor({ processorOptions: { chunk: 2, channels: 1 } });
  monoProc.port.postMessage = ({ buffer: ab }) => monoChunks.push(new Int16Array(ab));
  monoProc.process([[new Float32Array([0, 1]), new Float32Array([1, 1])]]);
  assert.equal(monoChunks.length, 1);
  assert.equal(monoChunks[0][0], 16384);
  assert.equal(monoChunks[0][1], 32767);

  // 4) Disconnected / empty inputs emit zero-filled chunks without throwing, and 'stop' terminates worklet.
  const silentChunks = [];
  const idleProc = new CaptureProcessor({ processorOptions: { chunk: 128, channels: 2 } });
  idleProc.port.postMessage = ({ buffer: ab }) => silentChunks.push(new Int16Array(ab));
  assert.equal(idleProc.process([]), true);
  assert.equal(idleProc.process([[new Float32Array(0)]]), true);
  assert.equal(silentChunks.length, 2);
  assert.ok(silentChunks[0].every((v) => v === 0));

  idleProc.port.onmessage({ data: 'stop' });
  assert.equal(idleProc.process([]), false);
});

// ------------------------------------------- Audio unlock & decode helpers

test('resumeAudio, releaseAudio, and decodeAudio handle interrupted state and Promise-only decoders', async () => {
  let resumed = 0;
  let suspended = 0;
  const listeners = new Map();
  const fakeCtx = {
    state: 'interrupted',
    destination: {},
    createBuffer: () => ({}),
    createBufferSource: () => ({ connect() {}, start() {} }),
    resume() { resumed++; this.state = 'running'; return Promise.resolve(); },
    suspend() { suspended++; this.state = 'suspended'; return Promise.resolve(); },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    decodeAudioData: (ab) => Promise.resolve({ length: ab.byteLength, duration: 1 }),
  };

  const prevAC = globalThis.AudioContext;
  globalThis.AudioContext = function MockAC() { return fakeCtx; };
  try {
    const unlocked = unlockAudio();
    assert.equal(unlocked, fakeCtx);
    assert.equal(fakeCtx.state, 'running');
    assert.equal(resumed, 1);

    // Unexpected iOS interruption while wanted triggers automatic recovery on statechange.
    fakeCtx.state = 'interrupted';
    listeners.get('statechange')?.();
    assert.equal(fakeCtx.state, 'running');
    assert.equal(resumed, 2);

    // Explicit releaseAudio marks context unwanted so statechange does not fight suspend().
    releaseAudio(fakeCtx);
    assert.equal(suspended, 1);
    listeners.get('statechange')?.();
    assert.equal(fakeCtx.state, 'suspended');
  } finally {
    globalThis.AudioContext = prevAC;
  }

  // decodeAudio works with Promise-only decodeAudioData and rejects empty buffers.
  const decoded = await decodeAudio(fakeCtx, new ArrayBuffer(16));
  assert.equal(decoded.length, 16);
  await assert.rejects(() => decodeAudio(fakeCtx, new ArrayBuffer(0)));
});

test('Scheduler nudges playbackRate within ±0.3% to correct gentle clock drift and cleans up beeps', (t) => {
  const { ctx, starts, disconnected, scheduler } = playback(t);
  const chunk = () => ctx.createBuffer(1, 4800, 48_000); // 100ms

  // Queue runs ~15ms late relative to ideal -> playbackRate should speed up (> 1, <= 1.003) to catch up.
  scheduler.push(chunk(), 1000);
  for (let i = 1; i <= 8; i++) {
    scheduler.push(chunk(), 1000 + i * 100 - 15);
  }
  const fastRate = starts.at(-1).rate;
  assert.ok(fastRate > 1.001 && fastRate <= 1.003, `expected rate in (1.001, 1.003], got ${fastRate}`);

  // Sound-check beeps skip past timestamps, accent beat 0 at 1568 Hz, and clean up gain on end.
  starts.length = 0;
  ctx.currentTime = 2.0;
  scheduler.beeps(1900, 3, 500); // 1.9s (skipped), 2.4s, 2.9s
  assert.equal(starts.length, 2);
  assert.equal(starts[0].osc.frequency.value, 1046);
  const prevDisconnected = disconnected.length;
  starts[0].osc.onended();
  assert.ok(disconnected.length > prevDisconnected);
});

test('RealtimeGuest watchdog tears down stalled active stream and ICE gather cancels immediately on close', async () => {
  class GatherPeer {
    constructor() {
      this.iceGatheringState = 'gathering';
      this.signalingState = 'stable';
      this.localDescription = { type: 'offer', sdp: 'v=0' };
      this._listeners = new Set();
    }
    createDataChannel() { return { close() {} }; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() { this.signalingState = 'have-local-offer'; }
    addEventListener(_, fn) { this._listeners.add(fn); }
    removeEventListener(_, fn) { this._listeners.delete(fn); }
    close() {}
  }

  let freed = 0;
  const signals = [];
  const loadOpus = async () => ({ createDecoder: async () => ({ free() { freed++; } }) });

  // 1) Closing during 1000ms ICE gather resolves offer() immediately (<100ms) and sends no rtc-offer.
  const g1 = new RealtimeGuest({}, (m) => signals.push(m), 777, {
    RTCPeerConnection: GatherPeer,
    loadOpus,
  });
  const t0 = performance.now();
  const offerDone = g1.offer();
  await new Promise((r) => setTimeout(r, 10));
  g1.close(false);
  await offerDone;
  assert.ok(performance.now() - t0 < 250, 'close() must cancel ICE gather wait immediately');
  assert.equal(signals.length, 0);
  assert.equal(freed, 1);

  // 2) Active stream stalling past packetTimeoutMs triggers watchdog teardown + rtc-stop.
  const g2 = new RealtimeGuest({}, (m) => signals.push(m), 888, {
    RTCPeerConnection: class extends GatherPeer {
      constructor() { super(); this.iceGatheringState = 'complete'; }
    },
    loadOpus,
    watchdogIntervalMs: 15,
    packetTimeoutMs: 25,
  });
  await g2.offer();
  g2.setActive(true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(g2.closed, true);
  assert.equal(freed, 2);
  assert.equal(signals.at(-1).type, 'rtc-stop');
  assert.equal(signals.at(-1).startedAt, 888);
});

test('CaptureProcessor recycles transferred buffers across 128-frame quanta and packLive aligns odd lengths', () => {
  const proc = new CaptureProcessor({ processorOptions: { chunk: 2048, channels: 2 } });
  const emitted = [];
  proc.port.postMessage = ({ buffer: ab }) => {
    emitted.push(ab.byteLength);
    // Recycle buffer back into the worklet pool.
    proc.port.onmessage({ data: ab });
  };
  const l = new Float32Array(128).fill(0.25);
  const r = new Float32Array(128).fill(-0.25);
  for (let q = 0; q < 32; q++) proc.process([[l, r]]); // 32 * 128 = 4096 frames = 2 chunks
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0], 2048 * 2 * 2);
  assert.ok(proc.pool.length >= 3);

  // packLive trims trailing incomplete stereo sample so frame byte length stays valid.
  const odd = packLive({ seq: 9, t: 500, sampleRate: 48_000, channels: 2, pcm: new Int16Array([100, 200, 300]) });
  const dv = new DataView(odd);
  assert.equal(dv.getUint32(12, true), 1);
  assert.equal(odd.byteLength, 24 + 4);
});

// ------------------------------ Phase 2: Opus v2, WS Opus & Worklet Player

test('parseOpusPacket decodes 16-byte Opus v2 with/without serverTs and preserves 6-byte Opus v1', () => {
  assert.equal(OPUS_V2_HEADER_BYTES, 16);
  assert.equal(OPUS_QUEUE_MIN, 0.024);

  const red = new Uint8Array([0xaa, 0xbb]);
  const pri = new Uint8Array([0xcc, 0xdd, 0xee]);
  const v2Ts = packOpusV2({ seq: 42, serverTs: 123456.75, primary: pri, redundant: red });
  assert.equal(v2Ts.byteLength, 16 + 2 + 3);

  const parsedTs = parseOpusPacket(v2Ts);
  assert.equal(parsedTs.version, 2);
  assert.equal(parsedTs.seq, 42);
  assert.equal(parsedTs.serverTs, 123456.75);
  assert.deepEqual([...parsedTs.redBytes], [0xaa, 0xbb]);
  assert.deepEqual([...parsedTs.curBytes], [0xcc, 0xdd, 0xee]);

  const v2NoTs = packOpusV2({ seq: 43, serverTs: null, primary: pri });
  const parsedNoTs = parseOpusPacket(v2NoTs);
  assert.equal(parsedNoTs.version, 2);
  assert.equal(parsedNoTs.seq, 43);
  assert.equal(parsedNoTs.serverTs, null);
  assert.equal(parsedNoTs.redBytes, null);
  assert.deepEqual([...parsedNoTs.curBytes], [0xcc, 0xdd, 0xee]);

  // Legacy 6-byte Opus v1 continues to parse cleanly, including short frames starting with 0x02.
  const v1 = opusFrame(0x02000005, [0x11, 0x22], [0x33]);
  const parsedV1 = parseOpusPacket(v1);
  assert.equal(parsedV1.version, 1);
  assert.equal(parsedV1.seq, 0x02000005);
  assert.equal(parsedV1.serverTs, null);
  assert.deepEqual([...parsedV1.redBytes], [0x33]);
  assert.deepEqual([...parsedV1.curBytes], [0x11, 0x22]);

  assert.equal(parseOpusPacket(new ArrayBuffer(5)), null);
});

test('Multi-guest Opus v2 aligns different phones to the shared serverTs deadline and reports requiredLead', (t) => {
  const decoder = {
    channels: 2,
    sampleRate: 48_000,
    decodeFloat: () => new Float32Array(960).fill(0.25),
    decodePacketLossFloat: () => new Float32Array(960).fill(0.1),
  };

  function makeGuest(clockOffsetMs, outputLatencySec) {
    const g = playback(t);
    const clock = new Clock();
    clock.addSample(0, 2 + clockOffsetMs, 4);
    clock.addSample(10, 12 + clockOffsetMs, 14);
    clock.addSample(20, 22 + clockOffsetMs, 24);
    g.scheduler.clock = clock;
    g.ctx.outputLatency = outputLatencySec;
    g.ctx.currentTime = 5.0;
    // Anchor map deterministically: ctxTime = (localMs / 1000) - outputLatencySec
    g.scheduler.map = -outputLatencySec;
    g.live.single = false;
    g.live.phone = true;
    g.live.delay = 60;
    g.live.ramp = { from: 80, at: 5000, duration: 2000 };
    return g;
  }

  const phoneA = makeGuest(500, 0.020);
  const phoneB = makeGuest(-300, 0.045);
  let feedbackCount = 0;
  phoneA.live.onFeedback = () => { feedbackCount++; };

  for (let i = 0; i < 15; i++) {
    const captureServerMs = 5000 + i * 10;
    // Simulate packet arriving 24ms after capture on both phones in real world time.
    phoneA.ctx.currentTime = (phoneA.scheduler.clock.toLocal(captureServerMs + 24)) / 1000 - 0.020;
    phoneB.ctx.currentTime = (phoneB.scheduler.clock.toLocal(captureServerMs + 24)) / 1000 - 0.045;

    // Drop seq = 4 on Phone B, then recover seq = 4 via RED attached to seq = 5!
    if (i === 4) {
      const pkt4 = packOpusV2({ seq: 4, serverTs: captureServerMs, primary: [1, 2] });
      const fbA = phoneA.live.handleOpus(pkt4, decoder);
      assert.equal(fbA, false);
      continue;
    }
    const pkt = packOpusV2({
      seq: i,
      serverTs: captureServerMs,
      primary: [1, 2],
      redundant: i === 5 ? [9, 9] : null,
    });
    const fbA = phoneA.live.handleOpus(pkt, decoder);
    phoneB.live.handleOpus(pkt, decoder);
    assert.equal(fbA, i === 11);
  }

  assert.equal(feedbackCount, 1);
  assert.equal(phoneA.starts.length, 15);
  assert.equal(phoneB.starts.length, 15, 'Phone B recovered lost frame 4 via RED');
  assert.equal(phoneA.live.requiredLead(), 32); // 24ms arrival age + 8ms fallback lead

  // Verify every frame emerges from both speakers at the exact same server millisecond!
  for (let i = 0; i < 15; i++) {
    const hearServerA = phoneA.scheduler.ctxToServer(phoneA.starts[i].when);
    const hearServerB = phoneB.scheduler.ctxToServer(phoneB.starts[i].when);
    assert.ok(Math.abs(hearServerA - hearServerB) < 0.05, `frame ${i} desynced: ${hearServerA} vs ${hearServerB}`);
  }
});

test('LiveReceiver.handleWsOpus lazily initializes WASM Opus decoder, drains initial burst, and cleans up on destroy', async (t) => {
  const { ctx, live, starts } = playback(t);
  live.single = true;
  ctx.currentTime = 1.0;

  const encoder = await createEncoder({ sampleRate: 48_000, channels: 2, frameSize: 480, bitrate: 96_000 });
  t.after(() => encoder.free());
  const tone = new Float32Array(960).fill(0.2);
  const encoded0 = encoder.encodeFloat(tone, { frameSize: 480 });
  const encoded1 = encoder.encodeFloat(tone, { frameSize: 480 });
  const encoded2 = encoder.encodeFloat(tone, { frameSize: 480 });

  let created = 0;
  let freed = 0;
  live._loadOpus = async () => {
    const mod = await import('libopus-wasm');
    return {
      createDecoder: async (opts) => {
        created++;
        const real = await mod.createDecoder(opts);
        const origFree = real.free.bind(real);
        real.free = () => { freed++; origFree(); };
        return real;
      },
    };
  };

  // First two packets arrive before WASM decoder finishes initializing -> buffered & drained in order!
  const p0 = live.handleWsOpus(packOpusV2({ seq: 0, serverTs: 1000, primary: encoded0 }));
  const p1 = live.handleWsOpus(packOpusV2({ seq: 1, serverTs: 1010, primary: encoded1 }));
  assert.ok(typeof p0.then === 'function');
  await Promise.all([p0, p1]);
  assert.equal(created, 1);
  assert.equal(starts.length, 2);

  // Subsequent packets run synchronously without allocating promises!
  ctx.currentTime = 1.02;
  const syncResult = live.handleWsOpus(packOpusV2({ seq: 2, serverTs: 1020, primary: encoded2 }));
  assert.equal(typeof syncResult, 'boolean');
  assert.equal(starts.length, 3);

  // destroy() frees the WASM decoder and leaves LiveReceiver reusable for the next party session.
  live.destroy();
  live.reset();
  assert.equal(freed, 1);

  ctx.currentTime = 2.0;
  await live.handleWsOpus(packOpusV2({ seq: 10, serverTs: 2000, primary: encoded0 }));
  assert.equal(created, 2);
  assert.equal(starts.length, 4);
  live.destroy();
  assert.equal(freed, 2);
});

test('PlaybackProcessor ring buffer + LiveReceiver.attachWorklet render 10ms Opus at 24ms queue with drift & gap crossfades', (t) => {
  const { ctx, live, starts, scheduler } = playback(t);
  live.single = true;
  ctx.currentTime = 1.0;

  const proc = new PlaybackProcessor({ processorOptions: { sampleRate: 48_000 } });
  proc.currentTime = 1.0;

  // Connect a realistic two-way MessagePort bridge between LiveReceiver (main) and PlaybackProcessor (audio thread).
  const mainPort = {
    onmessage: null,
    postMessage(msg) {
      proc.port.onmessage?.({ data: msg });
    },
  };
  proc.port = {
    onmessage: proc.port.onmessage,
    postMessage(msg) {
      mainPort.onmessage?.({ data: msg });
    },
  };
  let workletDisconnected = false;
  live.attachWorklet({
    port: mainPort,
    disconnect() { workletDisconnected = true; },
  });

  const decoder = {
    channels: 2,
    sampleRate: 48_000,
    decodeFloat: () => new Float32Array(960).fill(0.5),
    decodePacketLossFloat: () => new Float32Array(960).fill(0.2),
  };

  // Push 4 contiguous 10ms Opus v2 frames.
  for (let i = 0; i < 4; i++) {
    ctx.currentTime = 1.0 + i * 0.01;
    proc.currentTime = ctx.currentTime;
    live.handleOpus(packOpusV2({ seq: i, serverTs: 1000 + i * 10, primary: [1, 2] }), decoder);
  }
  assert.equal(starts.length, 0, 'worklet path must bypass AudioBufferSourceNode allocations');
  assert.equal(live.singleLead, OPUS_QUEUE_MIN, 'worklet path uses 24ms Opus minimum queue');
  assert.ok(live._workletPool.length > 0, 'transferred PCM buffers are recycled back to pool');

  // Render 24ms (1152 frames = 9 quanta of 128) + 18ms of audio on the worklet thread.
  proc.currentTime = 1.0;
  const renderedL = [];
  for (let q = 0; q < 16; q++) {
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    assert.equal(proc.process([], [[outL, outR]]), true);
    renderedL.push(...outL);
  }
  // At 1.030s on packet #3, queued audio starts seamlessly with 3ms fade-in and reaches steady 0.5 amplitude.
  assert.ok(renderedL.some((v) => Math.abs(v - 0.5) < 0.01), 'expected steady 0.5 sample output from ring buffer');

  // Test drift nudge (slightly late queue -> rate > 1) and backward clock-jump splice without click (> 0.5 spike).
  proc._onMessage({
    type: 'push',
    pcm: new Float32Array(960).fill(0.4).buffer,
    channels: 2,
    sampleRate: 48_000,
    targetCtxTime: proc.currentTime + (proc.writePos - proc.readPos) / 48_000 - 0.008,
    timelineRate: 1,
    gap: false,
    tight: false,
  });
  assert.ok(proc.rate > 1 && proc.rate <= 1.003);

  // Backward jump > 40ms triggers smooth crossfade resync and reports telemetry after 94 blocks.
  proc._onMessage({
    type: 'push',
    pcm: new Float32Array(960).fill(-0.4).buffer,
    channels: 2,
    sampleRate: 48_000,
    targetCtxTime: proc.currentTime + 0.005,
    timelineRate: 1,
    gap: false,
    tight: false,
  });
  for (let q = 0; q < 95; q++) {
    proc.process([], [[new Float32Array(128), new Float32Array(128)]]);
  }
  assert.ok(scheduler.stats.resyncs >= 1, 'worklet stats telemetry updates scheduler.stats');

  // 44.1 kHz output device resamples 48 kHz Opus cleanly, and destroy() stops & disconnects worklet.
  const proc44 = new PlaybackProcessor({ processorOptions: { sampleRate: 44_100 } });
  proc44.currentTime = 0;
  proc44._onMessage({
    type: 'push',
    pcm: new Float32Array(960).fill(0.6).buffer,
    channels: 2,
    sampleRate: 48_000,
    targetCtxTime: 0,
    timelineRate: 1,
    gap: false,
    tight: true,
  });
  assert.equal(proc44.writePos, 441);

  live.destroy();
  assert.equal(workletDisconnected, true);
  assert.equal(proc.process([], [[new Float32Array(128), new Float32Array(128)]]), false);
});

test('CaptureProcessor defaults to 480-frame (10ms) chunks and RealtimeGuest tracks receiving state', async (t) => {
  const proc = new CaptureProcessor();
  assert.equal(proc.chunk, 480);
  const emitted = [];
  proc.port.postMessage = ({ buffer: ab }) => emitted.push(ab.byteLength);
  const qL = new Float32Array(128).fill(0.1);
  const qR = new Float32Array(128).fill(0.1);
  for (let i = 0; i < 4; i++) proc.process([[qL, qR]]); // 512 frames >= 480 -> 1 chunk emitted, 32 buffered
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0], 480 * 2 * 2);
  assert.equal(proc.n, 32);

  const { ctx, live } = playback(t);
  live.single = true;
  ctx.currentTime = 1.0;
  let dcRef;
  class MiniPeer {
    constructor() { this.iceGatheringState = 'complete'; this.signalingState = 'stable'; this.localDescription = { sdp: 'v=0' }; }
    createDataChannel() { dcRef = { close() {} }; return dcRef; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() { this.signalingState = 'have-local-offer'; }
    close() {}
  }
  const guest = new RealtimeGuest(live, () => {}, 321, {
    RTCPeerConnection: MiniPeer,
    loadOpus: async () => ({
      createDecoder: async () => ({
        channels: 2,
        sampleRate: 48_000,
        decodeFloat: () => new Float32Array(960).fill(0.1),
        decodePacketLossFloat: () => new Float32Array(960),
        free() {},
      }),
    }),
  });
  await guest.offer();
  guest.setActive(true);
  assert.equal(guest.receiving, false);
  dcRef.onmessage({ data: packOpusV2({ seq: 1, serverTs: 1000, primary: [1, 2] }) });
  assert.equal(guest.receiving, true);
  guest.setActive(false);
  assert.equal(guest.receiving, false);
  guest.close(false);
});



test('Safari keeps rare Wi-Fi stalls in its buffer budget and releases it after recovery', t => {
  const { ctx, live, scheduler, starts } = playback(t);
  live.single = true;
  const decoder = { channels: 1, decodeFloat: () => new Float32Array(480).fill(0.25) };
  let previousArrival = 0;
  let warmDrops;
  for (let seq = 0; seq < 1800; seq++) {
    const capture = 1000 + seq * 10;
    previousArrival = Math.max(previousArrival, capture + (seq < 900 && seq % 100 === 50 ? 50 : 0));
    ctx.currentTime = previousArrival / 1000;
    live.handleOpus(packOpusV2({ seq, serverTs: capture, primary: [1] }), decoder);
    if (seq === 200) warmDrops = scheduler.stats.drops;
    if (seq > 200 && seq < 900) {
      assert.equal(scheduler.stats.drops, warmDrops);
      assert.ok(starts.at(-1).offset < 0.001);
    }
  }
  assert.ok(live.singleLead < 0.025);
});

test('solo Safari covers repeated 110 ms delivery gaps without keeping that delay on a recovered link', t => {
  const { ctx, live, scheduler, starts } = playback(t);
  live.single = true;
  const decoder = { channels: 1, decodeFloat: () => new Float32Array(480).fill(0.25) };
  let arrival = 0;
  let warmDrops;
  for (let seq = 0; seq < 2600; seq++) {
    const capture = 1000 + seq * 10;
    arrival = Math.max(arrival, capture + (seq < 900 && seq % 40 === 5 ? 105 : 5));
    ctx.currentTime = arrival / 1000;
    live.handleOpus(packOpusV2({ seq, serverTs: capture, primary: [1] }), decoder);
    if (seq === 200) warmDrops = scheduler.stats.drops;
    if (seq > 200 && seq < 900) {
      assert.equal(scheduler.stats.drops, warmDrops);
      assert.ok(starts.at(-1).offset < 0.001);
      assert.ok(starts.at(-1).when - capture / 1000 < 0.125);
    }
  }
  assert.ok(live.singleLead < 0.025);
});

test('solo Safari closes a smaller post-stall timing error without cutting a playable Opus frame', t => {
  const { ctx, live, starts, scheduler } = playback(t);
  live.single = true;
  const pcm = new Float32Array(960);
  ctx.currentTime = 1;
  live.queueOpus(pcm, 1.140, false);
  for (let seq = 1; seq < 350; seq++) {
    ctx.currentTime = 1 + seq * 0.010;
    live.queueOpus(pcm, ctx.currentTime + 0.120, false);
  }
  assert.equal(scheduler.stats.drops, 0);
  assert.equal(starts.length, 350);
  assert.ok(starts.every(x => x.offset === 0));
  assert.ok(starts.at(-1).when - ctx.currentTime < 0.130);
});
