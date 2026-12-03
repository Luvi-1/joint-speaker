// Checks the measuring instrument itself (test/device/ear.mjs): the Mac that
// listens to a real party from outside. A real party server runs here, with
// stand-in phones and a made-up microphone recording in which every phone's
// true timing is known. The instrument must report exactly those timings,
// and must leave the party as it found it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer } from './rig/launch.js';
import { MacEar, unixNow } from './device/ear.mjs';
import { makeProbe } from '../public/calibrate.js';
import { packLive } from '../public/audio.js';

const PORT = 3463;
const MIC_RATE = 48000;
const MIC_DELAY_MS = 9.2; // the microphone's own delay: unknown to the instrument
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Repeatable noise, -0.5...0.5, that never repeats itself within a test. */
function noise(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), a | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
}

/** A connection to the party that keeps every message it gets. */
async function connect(hello) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const inbox = [];
  const handlers = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const m = JSON.parse(data.toString());
    inbox.push(m);
    for (const h of handlers) h(m);
  });
  const until = async (test, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const found = inbox.find(test);
      if (found) return found;
      await sleep(20);
    }
    throw new Error('the party never sent the expected message');
  };
  ws.send(JSON.stringify({ type: 'hello', ...hello }));
  const welcome = await until((m) => m.type === 'welcome');
  return { ws, inbox, welcome, until, on: (h) => handlers.push(h), say: (m) => ws.send(JSON.stringify(m)) };
}

/**
 * A made-up microphone. `sounds` is filled in by the test while "recording":
 * each entry is { atUnixMs, samples } (a sound that reaches the microphone
 * then). `music`, if set, returns the room's sound at a clock time.
 */
function fakeMicrophone(room) {
  return () => {
    const startUnixMs = unixNow();
    return {
      started: Promise.resolve(),
      async stop() {
        const frames = Math.floor(((unixNow() - startUnixMs) / 1000) * MIC_RATE);
        const samples = new Float32Array(frames);
        const hiss = noise(7);
        for (let i = 0; i < frames; i++) samples[i] = hiss() * 0.02; // room noise
        for (const sound of room.sounds) {
          const at = Math.round(((sound.atUnixMs + MIC_DELAY_MS - startUnixMs) / 1000) * MIC_RATE);
          for (let i = 0; i < sound.samples.length; i++) {
            if (at + i >= 0 && at + i < frames) samples[at + i] += sound.samples[i];
          }
        }
        if (room.music) {
          for (let i = 0; i < frames; i++) samples[i] += room.music(startUnixMs + (i / MIC_RATE) * 1000 - MIC_DELAY_MS);
        }
        let peak = 0;
        for (const v of samples) peak = Math.max(peak, Math.abs(v));
        return { samples, rate: MIC_RATE, startUnixMs, peak };
      },
    };
  };
}

test('the Mac hears how far apart two phones really play, and changes nothing', async (t) => {
  const server = await startServer(PORT);
  t.after(() => server.proc.kill());
  const host = await connect({ role: 'host', name: 'Host page' });
  const code = host.welcome.room;
  t.after(() => host.ws.close());

  const room = { sounds: [], music: null };
  const ear = new MacEar({ base: `http://localhost:${PORT}`, room: code, record: fakeMicrophone(room) });
  await ear.join();
  t.after(() => ear.leave());

  // Two phones that make sound, each late by an amount only this test knows.
  const late = { 'Host iPhone': 6.4, Friend: 18.9 };
  const applied = [];
  const phones = [];
  for (const name of Object.keys(late)) {
    const phone = await connect({ role: 'listener', room: code, name, clientId: name });
    t.after(() => phone.ws.close());
    phone.say({ type: 'status', plays: true, canHear: false, nudge: 0 });
    phone.on((m) => {
      if (m.type !== 'cal') return;
      if (m.op === 'apply') applied.push(name);
      if (m.op !== 'run') return;
      for (const turn of m.turns) {
        room.sounds.push({
          atUnixMs: ear.serverToUnix(turn.at) + late[name],
          samples: makeProbe(MIC_RATE, 0.3, turn.variant).samples,
        });
      }
    });
    phones.push(phone);
  }
  await sleep(300);

  const round = await ear.probeRound();
  assert.equal(round.error, undefined, `the round ran (${round.error})`);
  assert.equal(round.slots.length, 2);
  const bySid = new Map(phones.map((p, k) => [p.welcome.you, Object.keys(late)[k]]));
  const heard = Object.fromEntries(round.slots.map((s) => [bySid.get(s.sid), s]));
  assert.ok(heard['Host iPhone'].heard && heard.Friend.heard, 'both phones were heard');
  const gap = heard.Friend.ms - heard['Host iPhone'].ms;
  t.diagnostic(`true gap 12.50 ms, measured ${gap.toFixed(2)} ms; host heard ${heard['Host iPhone'].ms.toFixed(2)} ms late (truth 6.4 + microphone 9.2)`);
  assert.ok(Math.abs(gap - 12.5) < 0.1, `gap between the phones: ${gap.toFixed(3)} ms`);
  assert.ok(Math.abs(heard['Host iPhone'].ms - (6.4 + MIC_DELAY_MS)) < 0.5, 'each arrival includes only the microphone delay');

  // The round was cancelled: every phone is told it is over, and none is moved.
  await phones[0].until((m) => m.type === 'cal' && m.op === 'done');
  assert.deepEqual(applied, [], 'no phone was told to change its timing');
});

test('the Mac finds every copy of the music in the room', async (t) => {
  const server = await startServer(PORT);
  t.after(() => server.proc.kill());
  const host = await connect({ role: 'host', name: 'Host page' });
  t.after(() => host.ws.close());
  const room = { sounds: [], music: null };
  const ear = new MacEar({ base: `http://localhost:${PORT}`, room: host.welcome.room, record: fakeMicrophone(room) });
  await ear.join();
  t.after(() => ear.leave());

  // The host streams "music" (noise marks time best): a packet every 11.6 ms.
  const RATE = 44100;
  const FRAMES = 512;
  const packetMs = (FRAMES / RATE) * 1000;
  host.say({ type: 'live', on: true });
  const song = new Float32Array(RATE * 12);
  const next = noise(99);
  for (let i = 0; i < song.length; i++) song[i] = next() * 0.8;
  const songStart = unixNow() + ear.offset; // server time of the song's first sample
  let seq = 0;
  const pump = setInterval(() => {
    while (songStart + (seq + 1) * packetMs < unixNow() + ear.offset - 15 && (seq + 1) * FRAMES <= song.length) {
      const pcm = new Int16Array(FRAMES * 2);
      for (let i = 0; i < FRAMES; i++) pcm[2 * i] = pcm[2 * i + 1] = Math.round(song[seq * FRAMES + i] * 32767);
      host.ws.send(packLive({ seq, t: songStart + seq * packetMs, sampleRate: RATE, channels: 2, pcm }), { binary: true });
      seq++;
    }
  }, 5);
  t.after(() => clearInterval(pump));

  // What the room sounds like: Spotify's own sound from the host iPhone, quiet
  // and almost at once, and two phones playing the party's sound 3.5 ms apart.
  const copies = [
    { lagMs: 14, gain: 0.03 },
    { lagMs: 190, gain: 0.5 },
    { lagMs: 193.5, gain: 0.4 },
  ];
  room.music = (unixMs) => {
    let v = 0;
    for (const c of copies) {
      const at = ((unixMs + ear.offset - c.lagMs - songStart) / 1000) * RATE;
      const whole = Math.floor(at);
      if (whole >= 0 && whole + 1 < song.length) v += c.gain * (song[whole] + (song[whole + 1] - song[whole]) * (at - whole));
    }
    return v;
  };

  await sleep(1500);
  const scan = await ear.musicScan(4);
  assert.equal(scan.error, undefined, `the scan ran (${scan.error})`);
  const found = scan.copies.map((c) => ({ lag: c.lagMs - MIC_DELAY_MS, gain: c.gain }));
  t.diagnostic(`copies found: ${found.map((c) => `${c.lag.toFixed(2)} ms at ${c.gain.toFixed(3)}`).join(', ')}`);
  for (const want of copies) {
    const got = found.find((c) => Math.abs(c.lag - want.lagMs) < 0.3);
    assert.ok(got, `the copy ${want.lagMs} ms after capture was found`);
    assert.ok(Math.abs(got.gain / want.gain - 1) < 0.25, `...at its true loudness (${got.gain.toFixed(3)} for ${want.gain})`);
  }
  assert.equal(found.length, 3, 'and nothing that is not there');
});
