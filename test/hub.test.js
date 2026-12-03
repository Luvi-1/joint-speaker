// The party server's own rules, tested without a network: fake connections
// talk to the hub (hub.cjs) directly, and the test moves the clock by hand.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createHub } = createRequire(import.meta.url)('../hub.cjs');

function makeParty(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1_000_000;
  let ids = 0;
  const hub = createHub({
    now: () => clock,
    randomInt: (n) => ids++ % n,
    randomHex: (bytes) => (ids++).toString(16).padStart(bytes * 2, '0'),
    uuid: () => `id-${ids++}`,
    log: () => {},
    timingLog: false,
    spotify: null,
    limits: {},
  });
  const wait = (ms) => {
    clock += ms;
    t.mock.timers.tick(ms);
  };
  const join = (hello) => {
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      sent: [],
      send(data) {
        if (typeof data === 'string') this.sent.push(JSON.parse(data));
      },
      close() {},
      say(m) {
        hub.message(ws, JSON.stringify(m), false);
      },
      /** The messages of one kind received since the last call. */
      take(type, op) {
        const got = this.sent.filter((m) => m.type === type && (!op || m.op === op));
        this.sent = this.sent.filter((m) => !got.includes(m));
        return got;
      },
    };
    hub.connect(ws, '10.0.0.1');
    ws.say({ type: 'hello', ...hello });
    ws.welcome = ws.take('welcome')[0];
    return ws;
  };

  const host = join({ role: 'host', name: 'Host page' });
  const { room, hostKey } = host.welcome;
  const source = join({ role: 'source', room, hostKey });
  source.say({ type: 'live', on: true });
  const phone = (name, status = {}) => {
    const ws = join({ role: 'listener', room, name, clientId: `device-${name}` });
    ws.status = () => ws.say({ type: 'status', plays: true, nudge: 0, ...status });
    ws.status();
    return ws;
  };
  return { hub, host, source, room, phone, wait };
}

/** Plays the listening device's part of one Auto-sync round. */
function answerRound(ear, deltas) {
  const run = ear.take('cal', 'run').at(-1);
  assert.ok(run && run.listen, 'the listening device is told the order');
  const rows = run.listen.order
    .filter((turn) => turn.sid !== ear.welcome.you)
    .map((turn) => ({ sid: turn.sid, delta: deltas[turn.sid] ?? null, snr: 50 }));
  rows.push({ sid: ear.welcome.you, delta: 0, snr: 50 });
  ear.say({ type: 'cal', op: 'result', id: run.id, round: run.round, ref: 'listener', rows });
  return run;
}

test('a new phone is lined up without anyone asking', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Friend');

  wait(3000);
  assert.equal(ear.take('cal', 'run').length, 0, 'it waits for the new phone to settle');
  ear.sent.length = 0;
  wait(600);
  const first = answerRound(ear, { [friend.welcome.you]: 42 });
  assert.deepEqual(first.listen.order.map((turn) => turn.sid), [ear.welcome.you, friend.welcome.you, ear.welcome.you]);
  assert.equal(friend.take('cal', 'apply')[0].delta, 42);

  wait(400); // the check round
  answerRound(ear, { [friend.welcome.you]: 0.4 });
  const done = friend.take('cal', 'done')[0];
  assert.equal(done.error, null);
  assert.ok(done.rows.find((row) => row.sid === friend.welcome.you).ok);

  // Lined up: no more beeps, however long the party runs.
  for (let i = 0; i < 30; i++) {
    ear.status();
    friend.status();
    wait(1000);
  }
  assert.equal(ear.take('cal', 'run').length, 0);
});

test('a phone that reconnects is not lined up again, a new phone is', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  let friend = phone('Friend');
  wait(3600);
  answerRound(ear, { [friend.welcome.you]: 1 }); // already within 2 ms: one round is enough
  assert.equal(friend.take('cal', 'done')[0].error, null);

  friend = phone('Friend'); // the same device again, on a new connection
  for (let i = 0; i < 12; i++) {
    ear.status();
    friend.status();
    wait(1000);
  }
  assert.equal(ear.take('cal', 'run').length, 0);

  const second = phone('Second friend');
  for (let i = 0; i < 12 && !ear.sent.some((m) => m.op === 'run'); i++) {
    ear.status();
    wait(1000);
  }
  const run = ear.take('cal', 'run').at(-1);
  assert.ok(run, 'the new phone sets off a run');
  assert.ok(run.listen.order.some((turn) => turn.sid === second.welcome.you));
});

test('a phone that is never heard gets two tries, then is left alone', (t) => {
  const { phone, wait } = makeParty(t);
  const ear = phone('Host iPhone', { ear: true });
  const friend = phone('Far away');
  let runs = 0;
  for (let i = 0; i < 60; i++) {
    ear.status();
    friend.status();
    wait(1000);
    if (ear.sent.some((m) => m.op === 'run')) {
      runs++;
      answerRound(ear, {}); // heard nobody
    }
  }
  assert.equal(runs, 2);
});

test('nothing starts by itself without a device that offers to listen', (t) => {
  const { phone, wait } = makeParty(t);
  const a = phone('One');
  const b = phone('Two');
  for (let i = 0; i < 10; i++) {
    a.status();
    b.status();
    wait(1000);
  }
  assert.equal(a.take('cal', 'run').length + b.take('cal', 'run').length, 0);
});
