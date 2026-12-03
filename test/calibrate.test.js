// Tests for the Auto-sync maths (public/calibrate.js): can it find a probe in
// a recording, and does it turn measurements into the right corrections?
// Run with: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProbe, locateProbe, locateRound, solveRound, PROBE_MS } from '../public/calibrate.js';

const SR = 48000;

/** Repeatable random numbers, so a failing test fails the same way every time. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function gaussian(rand) {
  return Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
}
function noise(n, level, rand) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = gaussian(rand) * level;
  return out;
}
function rms(x) {
  let s = 0;
  for (const v of x) s += v * v;
  return Math.sqrt(s / x.length);
}
/** Adds `sound` into `rec` starting at a fractional sample position. */
function addAt(rec, sound, at, gain = 1) {
  const i0 = Math.floor(at);
  const f = at - i0;
  for (let i = 0; i < sound.length; i++) {
    if (i0 + i >= 0 && i0 + i < rec.length) rec[i0 + i] += sound[i] * gain * (1 - f);
    if (i0 + i + 1 >= 0 && i0 + i + 1 < rec.length) rec[i0 + i + 1] += sound[i] * gain * f;
  }
}
const ms = (v) => (v / 1000) * SR;

test('finds a clean probe to a fraction of a millisecond', () => {
  const probe = makeProbe(SR);
  for (const lateMs of [-250, -40.3, 0, 12.75, 180.2, 430]) {
    const rec = new Float32Array(SR * 2);
    const expectAt = ms(600);
    addAt(rec, probe.samples, expectAt + ms(lateMs), 0.5);
    const hit = locateProbe(rec, probe, expectAt, 300, 450);
    assert.ok(hit.heard, `heard at ${lateMs} ms`);
    assert.ok(Math.abs(hit.ms - lateMs) < 0.05, `wanted ${lateMs}, got ${hit.ms}`);
  }
});

test('finds a probe quieter than the room noise', () => {
  const probe = makeProbe(SR);
  const rand = rng(7);
  for (let trial = 0; trial < 10; trial++) {
    const lateMs = -200 + rand() * 600;
    const rec = noise(SR * 2, 0.3, rand);
    const expectAt = ms(600);
    // Probe at one third of the noise's loudness (about -10 dB).
    addAt(rec, probe.samples, expectAt + ms(lateMs), 0.1 / rms(probe.samples));
    const hit = locateProbe(rec, probe, expectAt, 300, 450);
    assert.ok(hit.heard, `trial ${trial}: heard (snr ${hit.snr.toFixed(1)})`);
    assert.ok(Math.abs(hit.ms - lateMs) < 0.25, `trial ${trial}: wanted ${lateMs}, got ${hit.ms}`);
  }
});

test('reports nothing heard when there is only noise', () => {
  const probe = makeProbe(SR);
  const rand = rng(99);
  for (let trial = 0; trial < 25; trial++) {
    const rec = noise(SR * 2, 0.3, rand);
    const hit = locateProbe(rec, probe, ms(600), 300, 450);
    assert.equal(hit.heard, false, `trial ${trial}: snr ${hit.snr.toFixed(1)}`);
  }
});

test('picks the direct sound, not a louder echo', () => {
  const probe = makeProbe(SR);
  const rand = rng(3);
  const rec = noise(SR * 2, 0.01, rand);
  const expectAt = ms(600);
  addAt(rec, probe.samples, expectAt + ms(35), 0.3); // direct
  addAt(rec, probe.samples, expectAt + ms(35 + 5.5), 0.42); // off a table, louder
  addAt(rec, probe.samples, expectAt + ms(35 + 19), 0.2); // off a wall
  const hit = locateProbe(rec, probe, expectAt, 300, 450);
  assert.ok(hit.heard);
  assert.ok(Math.abs(hit.ms - 35) < 0.2, `got ${hit.ms}`);
});

test('survives a small speaker: clipped, thin, and on a slightly fast clock', () => {
  // The phone's own audio clock runs 200 parts per million fast, its speaker
  // distorts, and it has no bass.
  const fast = makeProbe(SR * 1.0002).samples;
  const played = new Float32Array(fast.length);
  let prev = 0;
  for (let i = 0; i < fast.length; i++) {
    const clipped = Math.tanh(fast[i] * 3) / Math.tanh(3);
    played[i] = clipped - 0.9 * prev; // crude treble tilt
    prev = clipped;
  }
  const rand = rng(11);
  const rec = noise(SR * 2, 0.02, rand);
  const expectAt = ms(600);
  addAt(rec, played, expectAt + ms(-90.5), 0.2);
  const hit = locateProbe(rec, makeProbe(SR), expectAt, 300, 450);
  assert.ok(hit.heard);
  assert.ok(Math.abs(hit.ms - -90.5) < 0.3, `got ${hit.ms}`);
});

test('a probe outside the search window is never mistaken for one inside', () => {
  const probe = makeProbe(SR);
  // One sweep of a far-too-late probe can line up inside the window. Sweep the
  // lateness across every such alignment and make sure none is accepted.
  for (let lateMs = 460; lateMs <= 1000; lateMs += 10) {
    const rec = new Float32Array(SR * 3);
    const expectAt = ms(1000);
    addAt(rec, probe.samples, expectAt + ms(lateMs), 0.5);
    const hit = locateProbe(rec, probe, expectAt, 300, 450);
    assert.equal(hit.heard, false, `late by ${lateMs} ms was accepted at ${hit.ms.toFixed(1)} ms`);
  }
});

test('a slow Bluetooth speaker is found even while the next phone plays', () => {
  const slotMs = 850;
  const rand = rng(5);
  const rec = noise(SR * 4, 0.02, rand);
  const a = makeProbe(SR, 1, 0);
  const b = makeProbe(SR, 1, 1);
  const startA = ms(500);
  const startB = startA + ms(slotMs);
  addAt(rec, a.samples, startA + ms(905.5), 0.3); // lands on top of the next phone's turn
  addAt(rec, b.samples, startB + ms(18), 0.3);
  const hitA = locateProbe(rec, a, startA, 300, 1100);
  const hitB = locateProbe(rec, b, startB, 300, 1100);
  assert.ok(hitA.heard && Math.abs(hitA.ms - 905.5) < 0.3, `A: ${JSON.stringify(hitA)}`);
  assert.ok(hitB.heard && Math.abs(hitB.ms - 18) < 0.3, `B: ${JSON.stringify(hitB)}`);
});

// As measured on a real iPhone: the listener's own probe overloads its
// microphone and falls inside the window in which the other phone is looked
// for. The other phone is a hundred times quieter.
test("a quiet phone is heard next to the listener's own overloading probe", () => {
  const rand = rng(77);
  const probes = [makeProbe(SR, 1, 0), makeProbe(SR, 1, 1)];
  const ms = (x) => (x / 1000) * SR;
  const order = ['me', 'friend', 'me'];
  const late = { me: 75, friend: 131.5 };
  const starts = order.map((_, k) => ms(500 + k * 850));
  const room = (friendPlays) => {
    const rec = noise(Math.round(ms(500 + 3 * 850 + 1600)), 0.002, rand);
    order.forEach((sid, k) => {
      if (sid === 'friend' && !friendPlays) return;
      for (const [echoMs, gain] of [[0, 1], [6.1, 0.4], [19, 0.2]]) {
        addAt(rec, probes[k % 2].samples, starts[k] + ms(late[sid] + echoMs), gain * (sid === 'me' ? 6 : 0.03));
      }
    });
    return rec.map((v) => Math.max(-1, Math.min(1, v))); // the microphone can't go past full scale
  };
  const turns = order.map((sid, k) => ({ sid, expectAt: starts[k], variant: k % 2 }));

  const slots = locateRound(room(true), probes, turns, 'me', 300, 1100);
  assert.ok(slots.every((x) => x.heard), 'every phone is heard');
  const friend = solveRound(slots, 'me').rows.find((r) => r.sid === 'friend');
  assert.ok(Math.abs(friend.delta - 56.5) < 0.3, `the quiet phone is ${friend.delta.toFixed(2)} ms late (truth 56.50)`);

  // The same room with the friend's phone silent: the listener's own probe must not be taken for it.
  const silent = locateRound(room(false), probes, turns, 'me', 300, 1100);
  assert.deepEqual(silent.map((x) => x.heard), [true, false, true]);
});

test('corrections are measured against the listening device', () => {
  const slots = [
    { sid: 'ear', ms: 21.0, heard: true, snr: 50 },
    { sid: 'a', ms: 58.0, heard: true, snr: 40 }, // 37 late
    { sid: 'b', ms: -9.0, heard: true, snr: 40 }, // 30 early
    { sid: 'c', ms: 0, heard: false, snr: 2 },
    { sid: 'ear', ms: 21.0, heard: true, snr: 50 },
  ];
  const { rows, ref, drift } = solveRound(slots, 'ear');
  const by = Object.fromEntries(rows.map((r) => [r.sid, r]));
  assert.equal(ref, 'listener');
  assert.equal(drift, 0);
  assert.ok(Math.abs(by.a.delta - 37) < 1e-9);
  assert.ok(Math.abs(by.b.delta - -30) < 1e-9);
  assert.equal(by.c.delta, null);
  assert.equal(by.ear.delta, 0);
});

test('follows the listening device as it drifts over the round', () => {
  const slots = [
    { sid: 'ear', ms: 10, heard: true, snr: 50 },
    { sid: 'a', ms: 11, heard: true, snr: 40 },
    { sid: 'b', ms: 12, heard: true, snr: 40 },
    { sid: 'c', ms: 13, heard: true, snr: 40 },
    { sid: 'ear', ms: 14, heard: true, snr: 50 },
  ];
  const { rows, drift } = solveRound(slots, 'ear');
  assert.equal(drift, 4);
  for (const r of rows) assert.ok(Math.abs(r.delta) < 1e-9, `${r.sid}: ${r.delta}`);
});

test('with a silent listener, phones line up on the middle phone', () => {
  const slots = [
    { sid: 'a', ms: 100, heard: true, snr: 40 },
    { sid: 'b', ms: 130, heard: true, snr: 40 },
    { sid: 'c', ms: 90, heard: true, snr: 40 },
  ];
  const { rows, ref } = solveRound(slots, null);
  const by = Object.fromEntries(rows.map((r) => [r.sid, r.delta]));
  assert.equal(ref, 'middle');
  assert.deepEqual(by, { a: 0, b: 30, c: -10 });
});

test('a whole round in a noisy, echoing room recovers every phone', () => {
  const probes = [makeProbe(SR, 1, 0), makeProbe(SR, 1, 1)];
  const rand = rng(2024);
  const slotMs = 850;
  const micDelayMs = 31.4; // unknown to the app; must cancel out
  const phones = [
    { sid: 'ear', lateMs: 4 },
    { sid: 'iphone', lateMs: 26.5 },
    { sid: 'android', lateMs: 113.2 },
    { sid: 'bluetooth', lateMs: 268 },
    { sid: 'eager', lateMs: -62.7 },
    { sid: 'soundbar', lateMs: 740 },
  ];
  const order = ['ear', 'iphone', 'android', 'bluetooth', 'eager', 'soundbar', 'ear'];
  const total = ms(500 + order.length * slotMs + 1600);
  const rec = noise(Math.ceil(total), 0.05, rand);
  const starts = order.map((_, k) => ms(500 + k * slotMs));
  order.forEach((sid, k) => {
    const phone = phones.find((p) => p.sid === sid);
    const at = starts[k] + ms(phone.lateMs + micDelayMs);
    addAt(rec, probes[k % 2].samples, at, 0.25);
    addAt(rec, probes[k % 2].samples, at + ms(7.3), 0.12); // echo
    addAt(rec, probes[k % 2].samples, at + ms(23), 0.06);
  });
  const slots = order.map((sid, k) => ({ sid, ...locateProbe(rec, probes[k % 2], starts[k], 300, 1100) }));
  for (const s of slots) assert.ok(s.heard, `${s.sid} heard (snr ${s.snr.toFixed(1)})`);
  const { rows } = solveRound(slots, 'ear');
  for (const row of rows) {
    const want = phones.find((p) => p.sid === row.sid).lateMs - 4;
    assert.ok(Math.abs(row.delta - want) < 0.3, `${row.sid}: wanted ${want}, got ${row.delta}`);
  }
  assert.ok(PROBE_MS < 400);
});
