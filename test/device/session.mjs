// One measuring session on a real iPhone, run from a Mac.
//
// The party itself needs no Mac: the iPhone hosts it. This script is how the
// app is checked during development. It reads the app's diagnostics page
// (debug builds only) and listens with the Mac's own microphone, so the
// numbers come from outside the app.
//
// It needs a person to start a party on the iPhone, start streaming, and play
// music; a second phone that has joined is what makes the sync numbers
// meaningful. Everything else it does by itself, and writes to the log file.
//
//   swiftc -O test/device/mic-record.swift -o /tmp/mic-record
//   node test/device/session.mjs session.log 40 --mic=/tmp/mic-record
//
// What it answers, in this order:
//   1. Does the host iPhone's own speaker start? What did the volume trick do?
//   2. Is Spotify's own, too-early sound gone from the room?
//   3. How far apart do the host iPhone and the other phone really play,
//      after the app lined them up by itself? (The Mac's microphone decides.)
//   4. Does lining them up again change that?
//   5. The same with the call path's voice processing bypassed all the time.
//   6. Does the stream survive an ordinary volume of zero?
//
// Without --mic it skips the Mac's microphone and reports only what the app
// itself measures.
//
// With --watch it changes nothing on the phones: it only writes down what the
// app does while someone tests by ear, and stops when the stream stops.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MacEar, micRecorder, unixNow } from './ear.mjs';

const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')).map(([k, v]) => [k, v ?? '1']));
const [file, minutes] = args.filter((a) => !a.startsWith('--'));
if (!file) {
  console.error('usage: node test/device/session.mjs <log file> [minutes] [--mic=<mic-record binary>] [--watch]');
  process.exit(1);
}
const maxMs = Number(minutes || 40) * 60000;
// Where the app's own server may answer: the iPhone's name on Wi-Fi, and its name over the cable.
const names = (process.env.PHONE_HOSTS || 'Udit-Mishras-iPhone.local,Udit-Mishras-iPhone.coredevice.local').split(',');
const t0 = Date.now();
const left = () => maxMs - (Date.now() - t0);
const note = (s) => fs.appendFileSync(file, `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (v) => JSON.stringify(v, (k, x) => (typeof x === 'number' ? Math.round(x * 10000) / 10000 : x));
const ms1 = (x) => (Math.round(x * 100) / 100).toFixed(2);
const dB = (ratio) => (ratio > 0 ? `${(20 * Math.log10(ratio)).toFixed(1)} dB` : '-inf dB');
let base = null;

async function get(path, ms = 6000) {
  const r = await fetch(base + path, { signal: AbortSignal.timeout(ms) });
  return r.json();
}
const act = async (path, ms = 20000) => {
  try {
    return short(await get(path, ms));
  } catch (e) {
    return `FAILED (${e.name}: ${e.message})`;
  }
};

async function findPhone() {
  if (process.env.PHONE_BASE) return process.env.PHONE_BASE; // a stand-in, for trying this script out
  for (const name of names) {
    for (const port of [3000, 3001, 3002]) {
      try {
        const r = await fetch(`http://${name}:${port}/healthz`, { signal: AbortSignal.timeout(2500) });
        if (r.ok) return `http://${name}:${port}`;
      } catch {}
    }
  }
  return null;
}

async function look() {
  const d = await get('/debug');
  const room = d.hub.find((r) => r.live.on) || d.hub[0] || null;
  const mine = room ? room.members.find((m) => m.name === 'Host iPhone') : null;
  return {
    d,
    room,
    sp: d.app.speaker || null,
    live: !!(room && room.live.on && room.live.by === 'source'),
    engine: !!(mine && mine.plays),
    others: room ? room.members.filter((m) => m.role === 'listener' && m.plays && m.name !== 'Host iPhone') : [],
  };
}

let lastLine = '';
let unreachable = 0;
let lastAppLine = null;
let wantRecording = false; // the iPhone has just listened to a round of Auto-sync
let recordings = 0;
/** Keeps what the iPhone's microphone heard in the last Auto-sync round, to look at later. */
async function saveRecording() {
  wantRecording = false;
  try {
    const r = await get('/debug/recording', 20000);
    if (r.error) return note(`RECORDING: ${r.error}`);
    const dir = path.join(path.dirname(file), 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `round-${++recordings}.json`);
    fs.writeFileSync(out, JSON.stringify(r));
    note(`RECORDING ${recordings}: round ${r.round + 1}, ${((r.pcm16.length * 0.75) / 2 / r.rate).toFixed(1)} s, kept in ${out}`);
  } catch (e) {
    note(`RECORDING failed: ${e.message}`);
  }
}
/** Writes down the app's own log lines as they appear. */
function tailAppLog(d) {
  const lines = (d.app && d.app.log) || [];
  if (!lines.length) return;
  const from = lastAppLine == null ? -1 : lines.lastIndexOf(lastAppLine);
  for (const line of lines.slice(from + 1)) {
    note(`   app: ${line}`);
    if (/sync: round \d+ heard/.test(line)) wantRecording = true;
  }
  lastAppLine = lines[lines.length - 1];
}
function logState(s) {
  let line = 'no party yet';
  if (s.room) {
    const members = s.room.members
      .map((m) => `${m.name}(${m.role}${m.plays ? ',plays' : ''}${m.synced ? ',synced' : ''}) timing ${Math.round(m.nudge * 10) / 10} out ${m.play ? m.play.outMs : '-'}ms`)
      .join(' | ');
    line = `party ${s.room.code} live=${s.room.live.on ? s.room.live.by : 'off'} | host speaker ${s.engine ? 'ON' : 'off'} | ${members}`;
  }
  if (line === lastLine) return;
  lastLine = line;
  const r = s.room;
  note(`${line}${r ? ` | delay ${r.delay} needs ${r.members.map((m) => m.need).join(',')}` : ''}`);
}

async function waitFor(label, ms, cond) {
  const until = Date.now() + Math.min(ms, Math.max(0, left()));
  while (Date.now() < until) {
    let s;
    try {
      s = await look();
      unreachable = 0;
    } catch (e) {
      if (unreachable++ % 15 === 0) note(`can't reach the iPhone (${e.name})`);
      await sleep(2000);
      continue;
    }
    logState(s);
    tailAppLog(s.d);
    if (wantRecording) await saveRecording();
    if (await cond(s)) return s;
    await sleep(1500);
  }
  note(`gave up waiting for: ${label}`);
  return null;
}

/** What the broadcast hands over, sampled for two seconds: loudest raw sample and the leveller's gain. */
async function capture(label) {
  let raw = 0;
  let gain = null;
  let inPeak = 0;
  let age = null;
  let vol = null;
  for (let i = 0; i < 5; i++) {
    try {
      const s = await look();
      const c = s.room && s.room.capture;
      if (c && c.ageMs < 1500) {
        raw = Math.max(raw, c.rawPeak || 0);
        gain = c.gain;
        age = `${Math.round(c.minMs)}..${Math.round(c.maxMs)}ms`;
      }
      if (s.sp) {
        inPeak = Math.max(inPeak, s.sp.inPeak || 0);
        vol = s.sp.volume;
      }
    } catch {}
    await sleep(450);
  }
  note(`CAPTURE ${label}: raw peak ${raw.toFixed(4)}, leveller gain ${gain == null ? '-' : gain.toFixed(2)}, arrives at this iPhone's speaker with peak ${inPeak.toFixed(4)}, chunk age ${age}, volume ${short(vol)}`);
  return { raw, inPeak };
}

/** The app's own microphone scan (the host iPhone listening to the room). */
async function scan(label, raws = [1, 0]) {
  for (const raw of raws) {
    try {
      const r = await get(`/debug/scan?raw=${raw}&seconds=3`, 30000);
      if (r.error) {
        note(`IPHONE SCAN ${label} raw=${raw}: ERROR ${r.error}`);
        continue;
      }
      note(`IPHONE SCAN ${label} raw=${raw}: delay ${Math.round(r.partyDelayMs)} timing ${Math.round(r.timingMs * 10) / 10} | mic peak ${r.micPeak.toFixed(3)} rms ${r.micRms.toFixed(4)} | music peak ${r.musicPeak.toFixed(3)} rms ${r.musicRms.toFixed(4)} | call volume ${r.volume.now} | copies ${short(r.copies)} | repeats-in-stream ${short(r.repeats)}`);
    } catch (e) {
      note(`IPHONE SCAN ${label} raw=${raw} failed: ${e.message}`);
    }
    await sleep(1200);
  }
}

function logSync(label, y) {
  note(`AUTO-SYNC ${label}: error ${y.error}, listened: ${y.ear}, rows ${short(y.rows.map((r) => ({ name: r.name, moved: r.moved, left: r.left, ok: r.ok })))}`);
  for (const round of y.rounds || []) note(`   round ${round.round + 1}: order ${round.order.join(' > ')} | ${short(round.rows.map((r) => ({ name: r.name, delta: r.delta, snr: r.snr })))}`);
}

async function syncResult(label, sinceAt, ms) {
  const s = await waitFor(`${label} to finish`, ms, (x) => x.room && x.room.sync && x.room.sync.at !== sinceAt && !x.room.syncRunning);
  if (!s) return null;
  logSync(label, s.room.sync);
  return s.room.sync;
}

/** Auto-sync with the host iPhone listening, started from here. */
async function syncByCommand(label) {
  const before = (await look()).room.sync;
  note(`starting Auto-sync (${label}) -> ` + (await act('/debug/sync')));
  const y = await syncResult(label, before ? before.at : null, 45000);
  await sleep(2500); // every phone slides onto its new timing
  return y;
}

// ------------------------------------------------- The Mac's own microphone

let ear = null;
const micBin = flags.mic && flags.mic !== '1' ? flags.mic : null;
if (flags.mic && !(micBin && fs.existsSync(micBin))) {
  console.error(`--mic needs the path of the built recorder (test/device/mic-record.swift); there is no file at "${flags.mic}"`);
  process.exit(1);
}

/** A stand-in microphone that hears only a quiet room, for trying this script out. */
function silentMicrophone() {
  return () => {
    const startUnixMs = unixNow();
    return {
      started: Promise.resolve(),
      async stop() {
        const samples = new Float32Array(Math.floor(((unixNow() - startUnixMs) / 1000) * 48000));
        for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() - 0.5) * 0.001;
        return { samples, rate: 48000, startUnixMs, peak: 0.0005 };
      },
    };
  };
}

async function joinEar(room) {
  if (!micBin && !process.env.MIC_FAKE) return note('MAC MICROPHONE: not used in this run (no --mic)');
  const record = process.env.MIC_FAKE ? silentMicrophone() : micRecorder(micBin, os.tmpdir());
  const mac = new MacEar({ base: process.env.PHONE_WS || base, room, record });
  try {
    await mac.join();
  } catch (e) {
    return note(`MAC MICROPHONE: could not join the party (${e.message})`);
  }
  // One short recording first: it shows whether macOS lets this Mac listen.
  const take = record(3);
  try {
    await take.started;
    await sleep(700);
    const audio = await take.stop();
    note(`MAC MICROPHONE: listening at ${audio.rate} Hz, room level ${audio.peak.toFixed(4)}; clock round trip to the iPhone ${mac.rtt.toFixed(1)} ms`);
    ear = mac;
  } catch (e) {
    note(`MAC MICROPHONE: NOT AVAILABLE (${e.message}). The steps that need it are skipped.`);
    await take.stop().catch(() => {});
    mac.leave();
  }
}

/**
 * How far apart the phones really play: one round of probes heard by the Mac.
 * Nothing is changed on any phone. Returns the gaps against the host iPhone.
 */
async function macProbe(label) {
  if (!ear) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const round = await ear.probeRound();
    if (round.error) {
      note(`MAC PROBES ${label}: ${round.error}${attempt < 3 ? ' (trying again)' : ''}`);
      await sleep(5000);
      continue;
    }
    let who = new Map();
    try {
      who = new Map((await look()).room.members.map((m) => [m.sid, m.name]));
    } catch {}
    const slots = round.slots.map((s) => ({ ...s, name: who.get(s.sid) || s.sid }));
    const host = slots.find((s) => s.name === 'Host iPhone');
    const lines = slots.map((s) => `${s.name}: ${s.heard ? `arrived ${ms1(s.ms)} ms` : 'NOT HEARD'} (snr ${Math.round(s.snr)})`);
    const gaps = [];
    for (const s of slots) {
      if (s === host || !host || !host.heard || !s.heard) continue;
      gaps.push({ name: s.name, ms: s.ms - host.ms });
    }
    note(`MAC PROBES ${label}: ${lines.join(' | ')} | room level ${round.micPeak.toFixed(3)}`);
    for (const g of gaps) {
      note(`   => ${g.name} plays ${ms1(Math.abs(g.ms))} ms ${g.ms >= 0 ? 'AFTER' : 'BEFORE'} the host iPhone (as heard at the Mac)`);
    }
    await sleep(1500); // the phones come back from the round
    return gaps;
  }
  return null;
}

/** Every copy of the music in the room, heard by the Mac. */
async function macScan(label, partyDelayMs) {
  if (!ear) return null;
  const r = await ear.musicScan(4);
  if (r.error) return note(`MAC SCAN ${label}: ${r.error}`);
  if (!r.copies.length) return note(`MAC SCAN ${label}: no copy of the music found (room level ${r.micPeak.toFixed(3)})`);
  const top = Math.max(...r.copies.map((c) => c.gain));
  const lines = r.copies
    .slice()
    .sort((a, b) => a.lagMs - b.lagMs)
    .map((c) => `${ms1(c.lagMs)} ms after capture at ${dB(c.gain / top)} (snr ${Math.round(c.snr)})`);
  note(`MAC SCAN ${label}: party delay ${Math.round(partyDelayMs)} ms | room level ${r.micPeak.toFixed(3)} | copies: ${lines.join(' ; ')}`);
  // Spotify's own sound comes straight out of the host iPhone: long before the party's delay.
  const early = r.copies.filter((c) => c.lagMs < partyDelayMs - 45);
  const party = r.copies.filter((c) => c.lagMs >= partyDelayMs - 45);
  if (early.length && party.length) {
    const e = Math.max(...early.map((c) => c.gain));
    const p = Math.max(...party.map((c) => c.gain));
    note(`   => the too-early sound (Spotify's own) is ${dB(e / p)} against the party's sound`);
  } else if (!early.length) {
    note('   => no too-early sound found: Spotify\'s own sound is below what this scan can hear');
  }
  return r.copies;
}

async function partyDelay() {
  try {
    const s = await look();
    return (s.sp && s.sp.partyDelayMs) || (s.room && s.room.delay) || 0;
  } catch {
    return 0;
  }
}

async function dump(why) {
  note(`ENDING: ${why}`);
  try {
    const d = await get('/debug');
    note('APP LOG:\n' + d.app.log.join('\n'));
    note('FINAL: ' + JSON.stringify(d.hub));
  } catch (e) {
    note('final read failed: ' + e.message);
  }
  if (ear) ear.leave();
  note('done');
  process.exit(0);
}

/** One step of the session; a failure in it is logged and the session goes on. */
async function step(label, run) {
  try {
    await run();
  } catch (e) {
    note(`STEP FAILED (${label}): ${e.stack || e.message}`);
  }
}

// ---------------------------------------------------------------- The session

note('looking for the iPhone on the network');
while (!base && left() > 0) {
  base = await findPhone();
  if (!base) await sleep(3000);
}
if (!base) {
  note('the iPhone was never reachable on the network');
  process.exit(0);
}
note(`found the app at ${base}`);

// 1. A streaming party, with this iPhone's own speaker on.
let s = await waitFor('a party that is streaming', maxMs, (x) => x.live);
if (!s) await dump('no streaming party');

// Watching only: write down what the app does by itself, and change nothing.
if (flags.watch) {
  note('WATCHING ONLY from here: nothing on the phones is changed');
  const liveSince = Date.now();
  let saidSpeaker = false;
  let lastSync = null;
  let nextFacts = 0;
  let quietSince = null;
  let ended = false;
  await waitFor('more to watch (the time is up)', maxMs, (x) => {
    if (!saidSpeaker && x.engine) {
      saidSpeaker = true;
      note(`THE HOST SPEAKER STARTED BY ITSELF, ${((Date.now() - liveSince) / 1000).toFixed(0)} s after the stream was first seen`);
    } else if (!saidSpeaker && Date.now() - liveSince > 30000) {
      saidSpeaker = true;
      note('THE HOST SPEAKER HAS NOT STARTED BY ITSELF in 30 s (it is left alone)');
    }
    const y = x.room && x.room.sync;
    if (y && y.at !== lastSync && !x.room.syncRunning) {
      lastSync = y.at;
      logSync(`seen (${Math.round(y.ageMs / 1000)} s ago)`, y);
    }
    if (x.room && Date.now() >= nextFacts) {
      nextFacts = Date.now() + 30000;
      const c = x.room.capture;
      const plays = x.room.members.filter((m) => m.play).map((m) => `${m.name}: drops ${m.play.drops ?? "-"} resyncs ${m.play.resyncs ?? "-"} need ${m.need == null ? '-' : Math.round(m.need)}`);
      note(`STREAM: ${c ? `capture raw peak ${(c.rawPeak || 0).toFixed(4)} gain ${c.gain == null ? '-' : c.gain.toFixed(2)}` : 'no capture facts'} | party delay ${Math.round(x.room.delay)} | ${plays.join(' | ')}`);
      if (x.sp) note(`SPEAKER FACTS: ${short(x.sp)}`);
    }
    quietSince = x.live ? null : quietSince || Date.now();
    ended = quietSince != null && Date.now() - quietSince > 20000;
    return ended;
  });
  await dump(ended ? 'the stream stopped' : 'the watch time is up');
}
s = await waitFor('the host speaker to start by itself', 30000, (x) => x.live && x.engine);
if (!s) {
  note('the host speaker did not start by itself. Switching it on remotely -> ' + (await act('/debug/speaker?on=1')));
  s = await waitFor('the host speaker', 25000, (x) => x.engine);
}
if (!s) await dump('the host speaker never started');
note(`SPEAKER FACTS: ${short(s.sp)}`);

// 2. Music.
let loud = 0;
s = await waitFor('music (press play in Spotify)', 6 * 60000, (x) => x.engine && x.sp && (loud = x.sp.inPeak >= 0.02 ? loud + 1 : 0) >= 3);
if (!s) await dump('no music was played');
note(`music is playing. Other phones that play: ${s.others.map((m) => m.name).join(', ') || 'none'}`);
const code = s.room.code;
await step('capture', () => capture('as shipped'));
await step('mac microphone', () => joinEar(code));

// 3. Auto-sync should start by itself when another phone plays.
const two = s.others.length > 0;
await step('auto-sync by itself', async () => {
  if (!two) return note('no second phone is playing: the steps that compare two phones are skipped');
  const y = s.room.sync && s.room.sync.ageMs < 60000 && !s.room.sync.error ? s.room.sync : null;
  if (y && !s.room.syncRunning) {
    note(`AUTO-SYNC already ran by itself ${Math.round(y.ageMs / 1000)} s ago`);
    logSync('by itself', y);
  } else {
    await syncResult('by itself', s.room.sync ? s.room.sync.at : null, 30000);
  }
  await sleep(3000);
});

// 4. As shipped: how far apart, really? And is Spotify's own sound gone?
if (two) {
  await step('mac probes as shipped', async () => {
    await macProbe('as shipped, after Auto-sync by itself');
    await macProbe('as shipped, once more');
  });
}
await step('mac scan as shipped', async () => {
  await macScan('as shipped', await partyDelay());
  note('host iPhone\'s party sound muted -> ' + (await act('/debug/mute?on=1')));
  await sleep(1200);
  await macScan('host iPhone muted (Spotify\'s own sound and the other phones only)', await partyDelay());
  note('host iPhone\'s party sound back -> ' + (await act('/debug/mute?on=0')));
  await sleep(1200);
});
await step('iphone scan as shipped', () => scan('as shipped'));

// 5. Lining up again by command: does it land in the same place?
if (two) {
  await step('auto-sync by command', async () => {
    for (const label of ['by command 1', 'by command 2']) {
      await syncByCommand(label);
      await macProbe(`after Auto-sync ${label}`);
    }
  });
}

// 6. Voice processing bypassed all the time: the music and the host's own
// probe then take the same way out.
await step('always bypass', async () => {
  note('ALWAYS BYPASS: off -> ' + (await act('/debug/speaker?on=0')));
  await sleep(2000);
  note('ALWAYS BYPASS: on -> ' + (await act('/debug/speaker?on=1&trick=1&mode=voiceChat&bypass=1')));
  const on = await waitFor('the host speaker with bypass', 25000, (x) => x.engine);
  if (!on) return;
  await sleep(6000);
  note(`SPEAKER FACTS (always bypass): ${short((await look()).sp)}`);
  await capture('always bypass');
  if (two) {
    await syncByCommand('always bypass');
    await macProbe('always bypass, after Auto-sync');
    await macProbe('always bypass, once more');
  }
  await macScan('always bypass', await partyDelay());
  await scan('always bypass', [1]);
  await sleep(8000); // time for the app's own feedback check to run
  note(`FEEDBACK CHECK (always bypass): ${short(((await look()).sp || {}).volume)}`);
});

// 7. The two volumes: are they apart, and does the stream survive zero?
await step('volumes', async () => {
  note('back to the shipped call path: off -> ' + (await act('/debug/speaker?on=0')));
  await sleep(2000);
  note('on -> ' + (await act('/debug/speaker?on=1&trick=1&mode=voiceChat&bypass=0')));
  if (!(await waitFor('the host speaker', 25000, (x) => x.engine))) return;
  await sleep(5000);
  note('LOOK at both volumes -> ' + (await act('/debug/volume?look=1')));
  await sleep(3500);
  note("ORDINARY VOLUME to one half (Spotify's own sound only turned down by iOS) -> " + (await act('/debug/volume?ordinary=0.5')));
  await sleep(3500);
  await capture('ordinary volume 0.5');
  await macScan('ordinary volume 0.5', await partyDelay());
  note('ORDINARY VOLUME to zero -> ' + (await act('/debug/volume?ordinary=0')));
  await sleep(1500);
  const zero = await capture('ordinary volume 0');
  if (zero.inPeak < 0.003) note('=> AT ZERO VOLUME THE STREAM IS SILENT');
  else await macScan('ordinary volume 0', await partyDelay());
  // (If the app's own watchdog reacted to the silence, let it try the volume trick again.)
  note('volume trick allowed again -> ' + (await act('/debug/speaker?on=1&trick=1')));
  note('ORDINARY VOLUME back to one step -> ' + (await act('/debug/volume?ordinary=0.0625')));
  await sleep(3500);
  await capture('ordinary volume one step');
});

// 8. Leave the phones lined up, and say where they ended.
if (two) {
  await step('final', async () => {
    await syncByCommand('final');
    await macProbe('final');
  });
}

await dump('all steps done');
