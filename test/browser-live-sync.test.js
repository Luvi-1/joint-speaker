import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveReceiver, packOpusV2 } from '../public/audio.js';

function createGuest(nudgeMs = 0, loadOpus) {
  const ctx = { state: 'running', currentTime: 1 };
  const guest = new LiveReceiver({ ctx, nudgeMs }, { loadOpus });
  guest.phone = true;
  guest.single = true;
  const deadlines = [];
  guest.queueOpus = (_, deadline) => deadlines.push(deadline);
  return { ctx, guest, deadlines };
}

function frame(seq) {
  return packOpusV2({ seq, serverTs: 1_000 + 10 * seq, primary: [1] });
}

const decoder = { decodeFloat: () => new Float32Array(960) };

test('single-guest Opus calibration can delay playback and can advance it within available headroom', () => {
  const start = (nudgeMs) => {
    const { guest, deadlines } = createGuest(nudgeMs);
    guest.handleOpus(frame(0), decoder);
    return deadlines[0];
  };
  for (const [nudge, expected] of [[0, 1.024], [-30, 1.054], [5, 1.019], [200, 1.012]]) {
    assert.ok(Math.abs(start(nudge) - expected) < 1e-6);
  }
});

test('a positive Opus nudge preserves adaptive headroom during recurring TCP stalls', async () => {
  const { ctx, guest, deadlines } = createGuest(25, async () => ({ createDecoder: () => decoder }));
  await guest.prepareWsOpus();
  let arrival = 0;
  for (let seq = 0; seq < 360; seq++) {
    const capture = 1 + seq * 0.01;
    arrival = Math.max(arrival, capture + (seq % 12 === 4 ? 0.030 : 0));
    ctx.currentTime = arrival;
    guest.handleWsOpus(frame(seq));
    if (seq >= 120) {
      assert.equal(deadlines.length, seq + 1);
      assert.ok(deadlines.at(-1) >= arrival + 0.008 - 1e-6);
    }
  }
});

test('preparing the WebSocket Opus decoder allows the first packet to schedule synchronously', async () => {
  let loads = 0;
  const { guest, deadlines } = createGuest(0, async () => {
    loads++;
    return { createDecoder: () => decoder };
  });
  await Promise.all([guest.prepareWsOpus(), guest.prepareWsOpus()]);
  guest.handleWsOpus(frame(0));
  assert.equal(loads, 1);
  assert.deepEqual(deadlines, [1.024]);
});

test('automatic timing trims a stable solo queue, restores stall headroom and resets after a pause', () => {
  const { ctx, guest, deadlines } = createGuest();
  let arrival = 1;
  for (let seq = 0; seq < 720; seq++) {
    const capture = 1 + seq * 0.01;
    arrival = Math.max(arrival, capture + (seq >= 300 && seq % 12 === 4 ? 0.030 : 0));
    ctx.currentTime = arrival;
    guest.handleOpus(frame(seq), decoder);
    if (seq === 260) {
      assert.ok(deadlines.at(-1) - capture < 0.014);
      guest.scheduler.stats = { drops: 1 };
    }
    if (seq === 261) assert.ok(deadlines.at(-1) - capture >= 0.024 - 1e-6);
    if (seq > 450) assert.ok(deadlines.at(-1) - arrival >= 0.008 - 1e-6);
  }
  ctx.currentTime += 3;
  guest.handleOpus(frame(720), decoder);
  assert.ok(Math.abs(deadlines.at(-1) - ctx.currentTime - 0.024) < 1e-6);
});
