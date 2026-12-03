// A measuring instrument for a real party: this Mac listens with its own
// microphone, from outside the phones.
//
// The app's own Auto-sync says "in sync" from what the host iPhone hears of
// itself. This checks that claim independently. The Mac joins the party as a
// silent listener and can do two things:
//
//   probeRound()  asks the party for one Auto-sync round with the Mac as the
//                 listening device, finds each phone's probe in the Mac's
//                 recording, and then cancels the round, so nothing is
//                 changed on any phone. The difference between two phones'
//                 arrival times is how far apart they really play.
//   musicScan()   records a few seconds of the music and finds every copy of
//                 it in the room: Spotify's own, too-early sound from the
//                 host iPhone, and each phone's party sound.
//
// The Mac is never part of the party's sound. It only measures.

import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { locateProbe, makeProbe, matchEnvelope } from '../../public/calibrate.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** This Mac's clock, Unix ms, with fractions. */
export const unixNow = () => performance.timeOrigin + performance.now();

/**
 * Records with the real microphone (test/device/mic-record.swift, compiled to
 * `bin`). Returns a function that starts one recording of at most `seconds`.
 * The recording file is deleted as soon as it has been read.
 */
export function micRecorder(bin, dir) {
  return (seconds) => {
    const file = path.join(dir, `room-${process.pid}-${Date.now()}.f32`);
    const proc = spawn(bin, [String(seconds), file], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    let last = null;
    let began;
    let failed;
    const started = new Promise((resolve, reject) => {
      began = resolve;
      failed = reject;
    });
    started.catch(() => {});
    proc.stdout.on('data', (d) => {
      out += d;
      let end;
      while ((end = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, end);
        out = out.slice(end + 1);
        try {
          last = JSON.parse(line);
        } catch {
          continue;
        }
        if (last.error) failed(new Error(last.error));
        else if (last.started) began();
      }
    });
    const closed = new Promise((resolve) => proc.on('close', resolve));
    proc.on('error', (e) => failed(e));
    closed.then(() => failed(new Error('the recorder stopped before any sound arrived')));
    return {
      started,
      async stop() {
        try {
          proc.stdin.end();
        } catch {}
        await closed;
        try {
          if (!last || last.error || !last.frames) throw new Error((last && last.error) || 'nothing was recorded');
          const bytes = await readFile(file);
          const samples = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4)).slice();
          return { samples, rate: last.rate, startUnixMs: last.startUnixMs, peak: last.peak };
        } finally {
          await rm(file, { force: true });
        }
      },
    };
  };
}

/**
 * Finds every copy of `ref` (the music as it was captured) in `mic` (what a
 * microphone heard). Both carry the time of their first sample, in ms on the
 * same clock. Returns the copies, loudest first: lagMs is how long after its
 * capture time the copy was heard, gain how loud it is against the music
 * itself. The same method as SyncEar.echoScan in the iPhone app.
 */
export function echoScan({ mic, micRate, micStartMs, ref, refRate, refStartMs, minLagMs = -150, maxLagMs = 900, windowMs = 1500 }) {
  if (!(micRate > 0 && refRate > 0) || mic.length < 100 || ref.length < 100) return [];
  const micEndMs = micStartMs + (mic.length / micRate) * 1000;
  const refEndMs = refStartMs + (ref.length / refRate) * 1000;
  // The stretch of music to look for: as long as both recordings allow.
  const from = Math.max(refStartMs, micStartMs - minLagMs) + 5;
  const length = Math.min(windowMs, refEndMs - from - 5, micEndMs - maxLagMs - from - 5);
  if (!(length > 300)) return [];

  // Differences instead of raw samples: the crisp parts of music mark time
  // far better than bass does.
  const n = Math.floor((length / 1000) * micRate);
  const template = new Float32Array(n);
  let previous = 0;
  for (let i = 0; i < n; i++) {
    const at = ((from - refStartMs) / 1000) * refRate + (i * refRate) / micRate;
    const whole = Math.floor(at);
    if (whole < 0 || whole + 1 >= ref.length) continue;
    const value = ref[whole] + (ref[whole + 1] - ref[whole]) * (at - whole);
    template[i] = value - previous;
    previous = value;
  }
  const first = Math.round(((from + minLagMs - micStartMs) / 1000) * micRate);
  const count = n + Math.floor(((maxLagMs - minLagMs) / 1000) * micRate);
  if (first < 1 || first + count > mic.length) return [];
  const signal = new Float32Array(count);
  for (let i = 0; i < count; i++) signal[i] = mic[first + i] - mic[first + i - 1];

  let energy = 0;
  for (const v of template) energy += v * v;
  if (!(energy > 0)) return [];
  const env = matchEnvelope(signal, template);
  let top = 0;
  for (const v of env) if (v > top) top = v;
  if (!(top > 0)) return [];
  const spread = [];
  for (let i = 0; i < env.length; i += Math.max(1, Math.floor(env.length / 4096))) spread.push(env[i]);
  spread.sort((a, b) => a - b);
  const floor = Math.max(1e-12, spread[spread.length >> 1]);
  const apart = Math.floor(0.002 * micRate); // copies closer than 2 ms count as one
  const copies = [];
  while (copies.length < 8) {
    let p = 0;
    for (let i = 1; i < env.length; i++) if (env[i] > env[p]) p = i;
    const peak = env[p];
    if (!(peak >= 0.03 * top && peak / floor >= 6)) break;
    // Between samples: a parabola through the peak and its neighbours.
    let at = p;
    if (p > 0 && p < env.length - 1) {
      const d = env[p - 1] - 2 * env[p] + env[p + 1];
      if (d < 0) at = p + (0.5 * (env[p - 1] - env[p + 1])) / d;
    }
    copies.push({ lagMs: minLagMs + (at / micRate) * 1000, level: peak / top, snr: peak / floor, gain: peak / energy });
    for (let i = Math.max(0, p - apart); i <= Math.min(env.length - 1, p + apart); i++) env[i] = 0;
  }
  return copies;
}

/** The Mac as a silent member of the party that can listen. */
export class MacEar {
  /**
   * @param {object} o
   * @param {string} o.base    the party server, e.g. http://Udit-Mishras-iPhone.local:3000
   * @param {string} o.room    the party's 4-letter code
   * @param {(seconds: number) => {started: Promise<void>, stop: () => Promise<object>}} o.record
   */
  constructor({ base, room, record }) {
    this.base = base;
    this.room = room;
    this.record = record;
    this.ws = null;
    this.sid = null;
    this.state = null;
    this.pings = [];
    this.offset = null; // server ms - this Mac's Unix ms
    this.rtt = null;
    this.live = null; // the music as the party sends it
    this.waiters = new Set();
    this.timers = [];
  }

  /** Joins the party. Resolves once the shared clock is known. */
  async join() {
    const ws = new WebSocket(this.base.replace(/^http/, 'ws') + '/ws');
    this.ws = ws;
    ws.on('message', (data, isBinary) => (isBinary ? this.onPacket(data) : this.onText(data.toString())));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('error', () => {});
    this.send({ type: 'hello', role: 'listener', room: this.room, name: 'Mac (measuring)', clientId: 'mac-ear' });
    const welcome = await this.waitFor((m) => m.type === 'welcome' || m.type === 'error', 5000);
    if (!welcome || welcome.type === 'error') throw new Error(welcome ? welcome.message || welcome.code : 'the party did not answer');
    const ping = () => this.send({ type: 'ping', t0: unixNow() });
    // It makes no sound and reports no playback needs: it must not change the party.
    const status = () => this.send({ type: 'status', plays: false, canHear: true, nudge: 0, rtt: this.rtt });
    for (let i = 0; i < 10; i++) {
      ping();
      await sleep(120);
    }
    status();
    this.timers.push(setInterval(ping, 500), setInterval(status, 1000));
    if (this.offset === null) throw new Error('the party did not answer the clock pings');
  }

  leave() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    try {
      this.ws.close();
    } catch {}
  }

  send(msg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  /** The next message that passes `test`, or null after `ms`. */
  waitFor(test, ms) {
    return new Promise((resolve) => {
      const waiter = (m) => {
        if (!test(m)) return;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve(m);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(null);
      }, ms);
      this.waiters.add(waiter);
    });
  }

  onText(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.type === 'pong') {
      const t1 = unixNow();
      const rtt = t1 - m.t0;
      if (!(rtt >= 0 && rtt < 2000)) return;
      this.pings.push({ rtt, off: m.ts - (m.t0 + t1) / 2, at: t1 });
      this.pings = this.pings.filter((p) => p.at > t1 - 30000).slice(-60);
      // The fastest round trip waited least in queues: its midpoint is the truest.
      const best = this.pings.reduce((a, b) => (b.rtt < a.rtt ? b : a));
      this.offset = best.off;
      this.rtt = best.rtt;
      return;
    }
    if (m.type === 'welcome') this.sid = m.you;
    if ((m.type === 'welcome' || m.type === 'state') && m.state) this.state = m.state;
    for (const waiter of [...this.waiters]) waiter(m);
  }

  serverToUnix(serverMs) {
    return serverMs - this.offset;
  }

  /** One live packet (the layout is in ios/Broadcast/Packetizer.swift). */
  onPacket(buf) {
    if (buf.length < 24 || buf[0] !== 1) return;
    const channels = buf[1];
    const rate = buf.readUInt32LE(4);
    const seq = buf.readUInt32LE(8);
    const frames = buf.readUInt32LE(12);
    const t = buf.readDoubleLE(16);
    if (!(channels >= 1 && channels <= 2 && rate >= 8000 && frames > 0 && buf.length >= 24 + frames * channels * 2)) return;
    let live = this.live;
    const expected = live ? live.anchorMs + (live.written / live.rate) * 1000 : 0;
    // A gap, a new rate or a jump in time: a fresh timeline.
    if (!live || rate !== live.rate || seq !== ((live.seq + 1) >>> 0) || Math.abs(t - expected) > 40) {
      live = this.live = { rate, written: 0, anchorMs: t, seq, chunks: [], first: 0 };
    }
    live.seq = seq;
    live.anchorMs = t - (live.written / rate) * 1000;
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      const l = buf.readInt16LE(24 + i * channels * 2);
      const r = channels === 2 ? buf.readInt16LE(24 + i * channels * 2 + 2) : l;
      mono[i] = (l + r) / 65536;
    }
    live.chunks.push(mono);
    live.written += frames;
    // Keep about 15 seconds.
    while (live.chunks.length > 1 && live.written - live.first - live.chunks[0].length > rate * 15) {
      live.first += live.chunks.shift().length;
    }
  }

  /** The music received lately: samples, rate and the server time of the first sample. */
  music() {
    const live = this.live;
    if (!live || !live.chunks.length) return null;
    const samples = new Float32Array(live.written - live.first);
    let at = 0;
    for (const c of live.chunks) {
      samples.set(c, at);
      at += c.length;
    }
    return { samples, rate: live.rate, startMs: live.anchorMs + (live.first / live.rate) * 1000 };
  }

  /**
   * One Auto-sync round heard by the Mac, then cancelled: nothing is applied.
   * Returns { slots: [{ sid, ms, snr, heard }] } in playing order, where ms is
   * how late that phone's probe arrived (all share one unknown constant: the
   * Mac microphone's own delay), or { error }.
   */
  async probeRound() {
    const take = this.record(25);
    try {
      await take.started;
    } catch (e) {
      return { error: `microphone: ${e.message}` };
    }
    await sleep(300);
    this.send({ type: 'cal', op: 'start' });
    const m = await this.waitFor((x) => x.type === 'cal' && (x.op === 'run' || x.op === 'done'), 6000);
    if (!m || m.op !== 'run' || !m.listen) {
      await take.stop().catch(() => {});
      return { error: !m ? 'the party did not answer' : m.op === 'done' ? `the party said: ${m.error}` : 'another device is listening right now' };
    }
    await sleep(Math.max(0, this.serverToUnix(m.end) - unixNow()) + 400);
    let audio;
    try {
      audio = await take.stop();
    } catch (e) {
      this.send({ type: 'cal', op: 'cancel' });
      return { error: `microphone: ${e.message}` };
    }
    // Measuring only: end the round without a result, so no phone is moved.
    this.send({ type: 'cal', op: 'cancel' });
    const probes = [makeProbe(audio.rate, 1, 0), makeProbe(audio.rate, 1, 1)];
    const slots = m.listen.order.map((turn) => {
      const expectAt = ((this.serverToUnix(turn.at) - audio.startUnixMs) / 1000) * audio.rate;
      const hit = locateProbe(audio.samples, probes[turn.variant & 1], expectAt, m.listen.beforeMs, m.listen.afterMs);
      return { sid: turn.sid, ms: hit.ms, snr: hit.snr, heard: hit.heard };
    });
    return { slots, micPeak: audio.peak, rate: audio.rate };
  }

  /**
   * Records `seconds` of the room while music plays and finds every copy of
   * the music in it. Returns { copies, micPeak } or { error }.
   */
  async musicScan(seconds = 4) {
    const take = this.record(seconds + 5);
    try {
      await take.started;
    } catch (e) {
      return { error: `microphone: ${e.message}` };
    }
    await sleep(seconds * 1000);
    let audio;
    try {
      audio = await take.stop();
    } catch (e) {
      return { error: `microphone: ${e.message}` };
    }
    const music = this.music();
    if (!music) return { error: 'no music is arriving from the party' };
    const copies = echoScan({
      mic: audio.samples,
      micRate: audio.rate,
      micStartMs: audio.startUnixMs + this.offset,
      ref: music.samples,
      refRate: music.rate,
      refStartMs: music.startMs,
    });
    return { copies, micPeak: audio.peak };
  }
}
