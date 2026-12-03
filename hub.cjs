// Joint Speaker — the party hub: everything a party server decides.
//
// Rooms, who is in them, the shared clock's answers, what is playing, the
// live-sound relay, and Auto-sync's turn-taking. It knows nothing about how
// connections are made, so the same file runs in two places:
//
//   server.js          Node, on a computer or online (http + ws)
//   the iPhone app     inside JavaScriptCore, with the app's own tiny web
//                      server carrying the connections (ios/Shared/PartyServer.swift)
//
// A connection is any object with send(data, {binary}), close(code),
// terminate(), ping(), readyState (1 = open) and bufferedAmount. The hub adds
// `info` and `isAlive` to it.
//
// Three kinds of connection:
//   host     — runs the party (a laptop browser, or the iPhone app's page)
//   listener — a phone that plays along
//   source   — the iPhone app's screen-broadcast extension, which sends the
//              sound of whatever app is playing (Spotify, YouTube…). It proves
//              it belongs to the party with the host key.
//
// This is a CommonJS file on purpose: JavaScriptCore has no module loader.

'use strict';

/**
 * @param {object} env
 * @param {() => number} env.now               the shared clock, in ms
 * @param {(n: number) => number} env.randomInt   0 <= x < n
 * @param {(bytes: number) => string} env.randomHex
 * @param {() => string} env.uuid
 * @param {(...a: any[]) => void} [env.log]
 * @param {boolean} [env.timingLog]
 * @param {{create: (o: object) => {start(): void, stop(): void}}|null} [env.spotify]
 * @param {object} [env.limits]
 */
function createHub(env) {
  const now = env.now;
  env.log = env.log || (() => {});
  const MB = 1024 * 1024;
  const limits = Object.assign(
    {
      maxUploadBytes: 80 * MB, // one song
      maxTotalUploadBytes: 300 * MB, // all songs in memory
      maxRooms: 300,
      maxRoomSpeakers: 40,
      roomsPerIpPerHour: 20,
      maxSpotifySpeakers: 3,
    },
    env.limits,
  );
  const MAX_UPLOAD_BYTES = limits.maxUploadBytes;
  const MAX_TOTAL_UPLOAD_BYTES = limits.maxTotalUploadBytes;
  const MAX_ROOMS = limits.maxRooms;
  const MAX_ROOM_SPEAKERS = limits.maxRoomSpeakers;
  const ROOMS_PER_IP_PER_HOUR = limits.roomsPerIpPerHour;
  const MAX_SPOTIFY_SPEAKERS = limits.maxSpotifySpeakers;
  const MAX_MESSAGES_PER_SECOND = 60; // text messages; audio packets are checked separately
  const PLAY_LEAD_MS = 1000; // how far in the future a "play" starts, so every phone can schedule it
  const SEEK_LEAD_MS = 700;
  const PAUSE_LEAD_MS = 250;
  const MAX_CLIENT_BACKLOG = 1 << 20; // skip live packets for phones that can't keep up
  // While an iPhone streams, Spotify already plays on that iPhone, so the other
  // phones play as soon after it as the network allows. Each phone reports the
  // smallest delay that would have played its recent sound in time; the party
  // uses the largest of those plus a little headroom.
  const FAST_START_MS = 350; // until the phones have reported
  const FAST_HEADROOM_MS = 25;
  const FAST_MIN_MS = 40;
  const FAST_SETTLE_MS = 8000; // jump straight to the measured delay this soon after going live
  // The party's delay changes as one shared plan: a list of points (server
  // time when the sound is heard, delay in ms), straight lines between them.
  // Every phone follows the same plan, so they all move together, even while
  // the delay changes. Small changes slide in at 0.3% speed (inaudible); big
  // ones, or a phone cutting out, jump at once.
  const RAMP_SPEED = 0.003;
  const RAMP_MAX_MS = 60;
  const RAMP_LEAD_MS = 300; // after the sound already queued on every phone
  // Auto-sync: one device listens while each phone in turn plays a short probe.
  // Two rounds: the first finds every phone however far off it is (a Bluetooth
  // speaker can be most of a second late), the second fine-tunes and checks.
  const CAL_ROUNDS = [
    { slotMs: 850, beforeMs: 300, afterMs: 1100, tailMs: 700 },
    { slotMs: 500, beforeMs: 80, afterMs: 80, tailMs: 150 },
  ];
  // Warning every phone gets before the first probe: enough for the message to
  // arrive, plus however early the earliest phone plays (its timing offset).
  const CAL_LEAD_MIN_MS = 1300;
  const CAL_LEAD_SPARE_MS = 700;
  const CAL_CLOSE_MS = 2; // after round 1, phones this close need no second round
  const CAL_MAX_PHONES = 30; // per run; ~40 s at most
  // Auto-sync that starts by itself, when a device says it can listen at any
  // moment (the iPhone app, while it plays along).
  const AUTO_SYNC_WAIT_MS = 3500; // a phone that just started playing settles first
  const AUTO_SYNC_GAP_MS = 6000; // between one run and the next
  const AUTO_SYNC_TRIES = 2; // per phone; after that it waits for someone to tap Sync

  /** @type {Map<string, Room>} */
  const rooms = new Map();

  function makeCode() {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code;
    do {
      code = Array.from({ length: 4 }, () => letters[env.randomInt(letters.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  function createRoom() {
    const room = {
      code: makeCode(),
      hostKey: env.randomHex(16),
      host: null,
      clients: new Set(),
      source: null, // the iPhone app's broadcast extension, when it's connected
      spotify: null, // a SpotifySpeaker while the party is a Spotify speaker
      spotifyPlaying: false,
      delay: 1000, // the host's choice, for a laptop sharing a tab
      delayPlan: { points: [{ at: 0, v: 1000 }], jumpAt: 0 }, // how the delay moves; see planDelay
      delayJump: false, // the next change must jump (a phone is cutting out)
      fastDelay: FAST_START_MS, // set automatically while an iPhone streams
      fastSince: 0,
      fastChangedAt: 0,
      loud: false, // Loud mode: every phone runs a loudness boost on the audio
      live: { on: false, by: null }, // by: 'host' (tab share) or 'source' (iPhone)
      track: null, // { id, name, type, data }
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      cal: null, // an Auto-sync run in progress
      emptySince: null,
      membersTimer: null,
    };
    rooms.set(room.code, room);
    return room;
  }

  function currentPos(room, at = now()) {
    const pb = room.playback;
    if (!pb.playing) return pb.offset;
    return pb.offset + Math.max(0, at - pb.startAt) / 1000;
  }

  function publicState(room) {
    return {
      room: room.code,
      delay: liveDelay(room),
      delayPlan: planDelay(room),
      loud: room.loud,
      live: room.live,
      source: !!room.source,
      spotify: {
        available: !!env.spotify,
        on: !!room.spotify,
        name: spotifyName(room),
        playing: room.spotifyPlaying,
      },
      track: room.track
        ? { id: room.track.id, name: room.track.name, url: `/track/${room.code}/${room.track.id}` }
        : null,
      playback: room.playback,
      hostOnline: !!room.host,
      // Whether the host's device has a microphone it can use for Auto-sync.
      // If not, any phone that has one may listen instead.
      hostCanHear: !!(room.host && room.host.info.canHear),
      speakers: room.clients.size + (room.host ? 1 : 0),
    };
  }

  function send(ws, msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  function everyone(room) {
    const list = [...room.clients];
    if (room.host) list.push(room.host);
    return list;
  }

  function broadcast(room, msg) {
    const data = JSON.stringify(msg);
    for (const ws of everyone(room)) if (ws.readyState === 1) ws.send(data);
  }

  function broadcastState(room) {
    broadcast(room, { type: 'state', state: publicState(room) });
    queueMembers(room);
  }

  function queueMembers(room) {
    if (room.membersTimer) return;
    room.membersTimer = setTimeout(() => {
      room.membersTimer = null;
      if (!room.host) return;
      const members = everyone(room).map((ws) => ({
        id: ws.info.id,
        sid: ws.info.sid,
        name: ws.info.name,
        host: ws === room.host,
        rtt: ws.info.rtt,
        ready: ws.info.ready,
        nudge: ws.info.nudge,
        plays: !!ws.info.plays,
        synced: !!ws.info.synced,
      }));
      send(room.host, { type: 'members', members });
    }, 300);
  }

  function isEmpty(room) {
    return !room.host && !room.source && room.clients.size === 0;
  }

  function leaveRoom(ws) {
    const room = rooms.get(ws.info.room);
    if (!room) return;
    if (room.host === ws) room.host = null;
    if (room.source === ws) {
      room.source = null;
      if (room.live.by === 'source') room.live = { on: false, by: null };
    }
    room.clients.delete(ws);
    if (room.cal && room.cal.ear === ws) endCal(room, { error: 'left' });
    if (isEmpty(room)) room.emptySince = Date.now();
    broadcastState(room);
  }

  /**
   * Live sound that nobody hears first — the iPhone's broadcast (Spotify already
   * plays there) or the Spotify speaker (everyone plays the same copy) — plays
   * as soon after capture as the phones allow.
   */
  const isFast = (by) => by === 'source' || by === 'spotify';

  /** How long after capture every phone plays live sound. */
  function liveDelay(room) {
    return room.live.on && isFast(room.live.by) ? room.fastDelay : room.delay;
  }

  /** The delay a plan gives at server time T. The phones use the same formula (public/audio.js planAt). */
  function planValue(points, T) {
    if (T <= points[0].at) return points[0].v;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (T <= b.at) return b.at > a.at ? a.v + ((b.v - a.v) * (T - a.at)) / (b.at - a.at) : b.v;
    }
    return points[points.length - 1].v;
  }

  /** Keeps the room's delay plan heading for liveDelay(room); returns the plan. */
  function planDelay(room, t = now()) {
    const target = liveDelay(room);
    const plan = room.delayPlan;
    const jump = room.delayJump;
    room.delayJump = false;
    if (plan.points[plan.points.length - 1].v === target && !jump) return plan;
    // Start after everything the phones have already queued.
    const start = t + planValue(plan.points, t) + RAMP_LEAD_MS;
    const from = planValue(plan.points, start);
    if (jump || Math.abs(target - from) > RAMP_MAX_MS || !room.live.on) {
      room.delayPlan = { points: [{ at: t, v: target }], jumpAt: t };
      return room.delayPlan;
    }
    const before = plan.points.filter((p) => p.at < start);
    const anchor = before.filter((p) => p.at < t - 10000).at(-1); // older points only need one
    const recent = before.filter((p) => p.at >= t - 10000);
    room.delayPlan = {
      points: [
        ...(anchor ? [anchor] : []),
        ...recent,
        { at: start, v: from },
        { at: start + Math.abs(target - from) / RAMP_SPEED, v: target },
      ],
      jumpAt: plan.jumpAt,
    };
    return room.delayPlan;
  }

  const spotifyName = (room) => `Joint Speaker ${room.code}`;

  /** Make the party a Spotify speaker: it appears in Spotify's list of speakers. */
  function startSpotify(room) {
    if (room.spotify) return true;
    if (!env.spotify) return false;
    let running = 0;
    for (const r of rooms.values()) if (r.spotify) running++;
    if (running >= MAX_SPOTIFY_SPEAKERS) return false;
    const speaker = env.spotify.create({
      name: spotifyName(room),
      now,
      onPacket: (packet) => {
        if (!(room.live.on && room.live.by === 'spotify')) return;
        // Every phone plays it — the host's too, since nobody hears Spotify directly.
        for (const c of everyone(room)) {
          if (c.readyState === 1 && c.bufferedAmount < MAX_CLIENT_BACKLOG) c.send(packet, { binary: true });
        }
      },
      onPlaying: (playing) => {
        room.spotifyPlaying = playing;
        broadcastState(room);
      },
      onExit: () => {
        if (room.spotify !== speaker) return;
        room.spotify = null;
        room.spotifyPlaying = false;
        if (room.live.by === 'spotify') room.live = { on: false, by: null };
        broadcastState(room);
      },
    });
    room.spotify = speaker;
    speaker.start();
    setLive(room, true, 'spotify');
    return true;
  }

  function stopSpotify(room) {
    const speaker = room.spotify;
    if (!speaker) return;
    room.spotify = null;
    room.spotifyPlaying = false;
    speaker.stop();
  }

  function deleteRoom(code, room) {
    stopSpotify(room);
    clearTimeout(room.autoTimer);
    room.autoTimer = null;
    rooms.delete(code);
  }

  /** Turn live streaming on or off. Turning it off tells the iPhone to end its broadcast. */
  function setLive(room, on, by, t = now()) {
    const wasSource = room.live.on && room.live.by === 'source';
    const wasBy = room.live.on ? room.live.by : null;
    if (on && isFast(by) && wasBy !== by) {
      room.fastDelay = FAST_START_MS;
      room.fastSince = t;
      room.fastChangedAt = t;
      for (const c of everyone(room)) c.info.need = null;
    }
    if (wasBy === 'spotify' && !(on && by === 'spotify')) stopSpotify(room);
    room.live = on ? { on: true, by } : { on: false, by: null };
    if (on && room.playback.playing) {
      room.playback = { playing: false, startAt: 0, offset: currentPos(room, t), pauseAt: t };
    }
    if (wasSource && !(on && by === 'source')) send(room.source, { type: 'stop' });
  }

  /**
   * Timing report while an iPhone streams (TIMING_LOG=1): how late iPhone hands
   * over its sound, what each phone needs, and the party's delay. For tuning.
   */
  function noteCapture(room, cap) {
    room.capLast = { ...cap, at: now() };
    const w = (room.capWindow ??= { min: Infinity, max: 0, gap: 0, frames: 0, rate: 0, since: now() });
    w.min = Math.min(w.min, Number(cap.minMs) || 0);
    w.max = Math.max(w.max, Number(cap.maxMs) || 0);
    w.gap = Math.max(w.gap, Number(cap.gapMs) || 0);
    w.frames = Number(cap.frames) || 0;
    w.rate = Number(cap.rate) || 0;
    if (!env.timingLog || now() - w.since < 2000) return;
    const needs = [...room.clients].map((c) => {
      const p = c.info.play || {};
      const need = c.info.need != null && now() - c.info.needAt < 4000 ? Math.round(c.info.need) : '–';
      return `${c.info.name || 'phone'} ${need} (audio ${p.ctx}, played ${p.played}, dropped ${p.drops}, skips ${p.resyncs}, speaker ${p.outMs} ms, gain ${p.gain})`;
    });
    env.log(
      `  [${room.code}] iPhone hands over ${w.frames}-frame chunks (${w.rate} Hz) ` +
        `${w.min.toFixed(0)}–${w.max.toFixed(0)} ms after they play, longest pause ${w.gap.toFixed(0)} ms` +
        ` · phones need ${needs.join(', ') || '–'} ms · delay ${liveDelay(room)} ms`,
    );
    room.capWindow = null;
  }

  /** While an iPhone streams: keep the delay as small as every phone can manage. */
  function tuneFastDelay(room) {
    if (!(room.live.on && isFast(room.live.by))) return;
    const t = now();
    // The host plays the Spotify speaker too, so it counts; an iPhone's broadcast it doesn't.
    const players = room.live.by === 'spotify' ? everyone(room) : [...room.clients];
    const needs = players
      .filter((c) => c.info.need != null && t - c.info.needAt < 4000)
      .map((c) => c.info.need);
    if (!needs.length) return;
    const target = clamp(Math.round(Math.max(...needs) + FAST_HEADROOM_MS), FAST_MIN_MS, 3000);
    const d = room.fastDelay;
    let next = d;
    if (t - room.fastSince < FAST_SETTLE_MS) {
      next = target; // just went live: go straight to what the phones need
    } else if (target > d) {
      next = target + 15; // a phone was cutting out: give it room right away
    } else if (d - target > 20 && t - room.fastChangedAt > 3000) {
      // Creep closer, slowly: Wi-Fi delays come in bursts, and a delay that
      // dives after a calm spell cuts out at the next burst. Small steps also
      // glide in on every phone without a skip.
      next = d - 10;
    }
    if (next === d) return;
    room.fastDelay = next;
    room.fastChangedAt = t;
    broadcastState(room);
  }

  // ---------------------------------------------------------------- Auto-sync
  //
  // The listening device (the "ear") asks to start. The server gives every
  // phone that makes sound a turn, tells each phone when its turn is, and tells
  // the ear the whole order. The ear measures how late each probe arrived and
  // sends back a correction per phone, which the server passes on.

  /** Every device that would make sound right now. */
  function calSpeakers(room) {
    return everyone(room).filter((c) => c.readyState === 1 && c.info.plays);
  }

  /**
   * Lines up phones without anyone asking. A phone counts as new until a run
   * has lined it up; each gets a couple of tries (it may be in another room,
   * or muted) and is then left for someone to tap Sync. This is remembered
   * per device for the whole party, so a phone that reconnects (its screen
   * was locked, say) doesn't set the beeps off again.
   */
  function queueAutoSync(room) {
    if (room.autoTimer || !autoSyncPlan(room)) return;
    room.autoTimer = setTimeout(() => {
      room.autoTimer = null;
      if (rooms.get(room.code) !== room) return;
      const plan = autoSyncPlan(room);
      if (!plan) return;
      for (const c of plan.waiting) autoSeen(room, c).tries++;
      startCal(room, plan.ear);
    }, AUTO_SYNC_WAIT_MS);
    if (room.autoTimer && room.autoTimer.unref) room.autoTimer.unref();
  }

  /** What the automatic runs have done for this device so far in this party. */
  function autoSeen(room, c) {
    const seen = (room.autoSeen ??= new Map());
    if (!seen.has(c.info.id)) seen.set(c.info.id, { tries: 0, synced: false });
    return seen.get(c.info.id);
  }

  /** The listening device and the phones still to line up, or null when there is nothing to do. */
  function autoSyncPlan(room) {
    if (room.cal || !room.live.on) return null;
    if (room.calLast && now() - room.calLast.at < AUTO_SYNC_GAP_MS) return null;
    const speakers = calSpeakers(room);
    const ear = speakers.find((c) => c.info.autoEar);
    if (!ear) return null;
    const waiting = speakers.filter((c) => {
      if (c === ear || c.info.synced) return false;
      const seen = autoSeen(room, c);
      return !seen.synced && seen.tries < AUTO_SYNC_TRIES;
    });
    return waiting.length ? { ear, waiting } : null;
  }

  function startCal(room, ear) {
    if (room.cal) return send(ear, { type: 'cal', op: 'done', error: 'busy' });
    // The host listens when it can; otherwise any phone with a microphone may.
    if (ear !== room.host && room.host && room.host.info.canHear) {
      return send(ear, { type: 'cal', op: 'done', error: 'host-only' });
    }
    room.cal = {
      id: env.randomHex(4),
      ear,
      round: 0,
      order: [],
      found: new Map(), // socket -> { first, second }: what each round measured (ms), or null
      ref: null,
      timer: null,
    };
    runCalRound(room);
  }

  function runCalRound(room) {
    const cal = room.cal;
    if (!cal) return;
    const { ear } = cal;
    const spec = CAL_ROUNDS[cal.round];
    const speakers = calSpeakers(room);
    // The second round only re-checks the phones the first one heard.
    const others = speakers
      .filter((c) => c !== ear && (cal.round === 0 || cal.found.get(c)?.first != null))
      .slice(0, CAL_MAX_PHONES);
    if (!others.length) return endCal(room, { error: cal.round === 0 ? 'alone' : 'unheard' });
    // If the ear plays too, it goes first and last: its own speaker is the
    // reference the other phones are lined up with.
    const earPlays = speakers.includes(ear);
    const order = earPlays ? [ear, ...others, ear] : others;
    const earliest = Math.max(0, ...order.map((c) => Number(c.info.nudge) || 0));
    const at = now() + clamp(earliest + CAL_LEAD_SPARE_MS, CAL_LEAD_MIN_MS, 2500);
    const end = at + order.length * spec.slotMs + spec.tailMs;
    const turnAt = (k) => at + k * spec.slotMs;
    cal.order = order;
    for (const c of everyone(room)) {
      const turns = [];
      order.forEach((o, k) => {
        if (o === c) turns.push({ at: turnAt(k), variant: k % 2 });
      });
      const msg = { type: 'cal', op: 'run', id: cal.id, round: cal.round, rounds: CAL_ROUNDS.length, at, end, turns };
      if (c === ear) {
        msg.listen = {
          order: order.map((o, k) => ({ sid: o.info.sid, at: turnAt(k), variant: k % 2 })),
          ref: earPlays ? ear.info.sid : null,
          beforeMs: spec.beforeMs,
          afterMs: spec.afterMs,
        };
      }
      send(c, msg);
    }
    clearTimeout(cal.timer);
    cal.timer = setTimeout(() => endCal(room, { error: 'timeout' }), end - now() + 10000);
  }

  /** The ear's measurements for one round: pass each phone its correction. */
  function onCalResult(room, ws, m) {
    const cal = room.cal;
    if (!cal || ws !== cal.ear || m.id !== cal.id || m.round !== cal.round) return;
    const bySid = new Map(cal.order.map((c) => [c.info.sid, c]));
    const key = cal.round === 0 ? 'first' : 'second';
    (cal.log ||= []).push({
      round: cal.round,
      ref: m.ref,
      drift: m.drift,
      order: cal.order.map((c) => c.info.name),
      rows: (Array.isArray(m.rows) ? m.rows.slice(0, 80) : []).map((r) => ({ ...r, name: bySid.get(String(r && r.sid))?.info.name })),
    });
    let heard = 0;
    for (const row of Array.isArray(m.rows) ? m.rows.slice(0, 80) : []) {
      const c = row && bySid.get(String(row.sid));
      if (!c) continue;
      const entry = cal.found.get(c) || { first: null, second: null };
      cal.found.set(c, entry);
      if (typeof row.delta !== 'number' || !Number.isFinite(row.delta)) continue;
      const delta = clamp(row.delta, -1500, 1500);
      entry[key] = delta;
      if (c !== cal.ear) heard++;
      if (delta !== 0) send(c, { type: 'cal', op: 'apply', id: cal.id, delta });
    }
    cal.ref = m.ref === 'middle' ? 'middle' : 'listener';
    if (cal.round === 0 && !heard) return endCal(room, { error: 'unheard' });
    // Everyone was already within a hair (a repeat run, say): round 1 was the check.
    const allClose = [...cal.found].every(([c, e]) => c === cal.ear || e.first == null || Math.abs(e.first) < CAL_CLOSE_MS);
    if (cal.round === 0 && allClose) {
      for (const entry of cal.found.values()) if (entry.first != null) entry.second = 0;
      return endCal(room, {});
    }
    if (cal.round + 1 < CAL_ROUNDS.length) {
      cal.round++;
      clearTimeout(cal.timer);
      // A moment for every phone to move to its new timing before the check.
      cal.timer = setTimeout(() => runCalRound(room), 300);
      return;
    }
    endCal(room, {});
  }

  function endCal(room, { error = null }) {
    const cal = room.cal;
    if (!cal) return;
    clearTimeout(cal.timer);
    room.cal = null;
    const rows = [];
    if (!error) {
      for (const [c, entry] of cal.found) {
        // In sync: heard in both rounds, and the check found it where it should be.
        const ok = entry.first != null && entry.second != null;
        if (ok) {
          c.info.synced = true;
          autoSeen(room, c).synced = true;
        }
        rows.push({
          sid: c.info.sid,
          name: c.info.name,
          host: c === room.host,
          ear: c === cal.ear,
          moved: entry.first == null ? null : entry.first + (entry.second || 0),
          left: entry.second,
          ok,
        });
      }
    }
    room.calLast = { at: now(), error, rows, ref: cal.ref, ear: cal.ear.info.name, rounds: cal.log || [] };
    broadcast(room, { type: 'cal', op: 'done', id: cal.id, error, rows, ref: cal.ref });
    queueMembers(room);
  }

  // ------------------------------------------------------------- Abuse limits

  const roomsMadeBy = new Map(); // ip -> timestamps of rooms created in the last hour

  function canCreateRoom(ip) {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = (roomsMadeBy.get(ip) || []).filter((t) => t > hourAgo);
    roomsMadeBy.set(ip, recent);
    if (recent.length >= ROOMS_PER_IP_PER_HOUR) return false;
    if (rooms.size >= MAX_ROOMS) {
      // Make space by forgetting parties nobody is in any more.
      for (const [code, r] of rooms) if (isEmpty(r)) deleteRoom(code, r);
      if (rooms.size >= MAX_ROOMS) return false;
    }
    recent.push(Date.now());
    return true;
  }

  function storedSongBytes() {
    let total = 0;
    for (const r of rooms.values()) if (r.track) total += r.track.data.length;
    return total;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // ---------------------------------------------------------------- WebSocket

  function handleHello(ws, m) {
    ws.info.name = String(m.name || 'Phone').slice(0, 24);
    ws.info.id = String(m.clientId || env.uuid()).slice(0, 64);

    let room;
    if (m.role === 'source') {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room || room.hostKey !== m.hostKey) {
        send(ws, { type: 'error', code: 'no-room', message: 'That party has ended' });
        return;
      }
      if (room.source && room.source !== ws) {
        const old = room.source;
        old.info.room = null;
        try { old.close(4000, 'replaced'); } catch {}
      }
      room.source = ws;
      ws.info.role = 'source';
    } else if (m.role === 'host') {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room || room.hostKey !== m.hostKey) {
        if (!canCreateRoom(ws.info.ip)) {
          send(ws, { type: 'error', code: 'busy', message: 'Too many parties right now. Try again soon.' });
          return;
        }
        room = createRoom();
      }
      if (room.host && room.host !== ws) {
        // Same host reconnecting from a new socket: retire the old one.
        const old = room.host;
        old.info.room = null;
        try { old.close(4000, 'replaced'); } catch {}
      }
      room.host = ws;
      ws.info.role = 'host';
    } else {
      room = m.room && rooms.get(String(m.room).toUpperCase());
      if (!room) {
        send(ws, { type: 'error', code: 'no-room', message: 'No party with that code' });
        return;
      }
      // Drop a stale socket for the same device, if it's still around.
      for (const other of room.clients) {
        if (other.info.id === ws.info.id && other !== ws) {
          room.clients.delete(other);
          other.info.room = null;
          try { other.close(4000, 'replaced'); } catch {}
        }
      }
      const speakers = room.clients.size + (room.host ? 1 : 0);
      if (speakers >= MAX_ROOM_SPEAKERS) {
        send(ws, { type: 'error', code: 'full', message: 'This party is full' });
        return;
      }
      room.clients.add(ws);
      ws.info.role = 'listener';
    }
    room.emptySince = null;
    ws.info.room = room.code;
    send(ws, {
      type: 'welcome',
      role: ws.info.role,
      room: room.code,
      hostKey: ws.info.role === 'host' ? room.hostKey : undefined,
      you: ws.info.sid,
      state: publicState(room),
    });
    broadcastState(room);
  }

  function handleHostCommand(room, m) {
    const t = now();
    switch (m.type) {
      case 'set':
        if (typeof m.delay === 'number') room.delay = clamp(Math.round(m.delay), 200, 5000);
        if (typeof m.loud === 'boolean') room.loud = m.loud;
        break;
      case 'live':
        // The iPhone app's page asks for 'source' (its broadcast extension);
        // a laptop sharing a tab streams itself.
        setLive(room, !!m.on, m.by === 'source' && room.source ? 'source' : 'host', t);
        break;
      case 'spotify':
        if (!m.on) {
          if (room.live.by === 'spotify') setLive(room, false, null, t);
          else stopSpotify(room);
        } else if (!startSpotify(room)) {
          send(room.host, env.spotify
            ? { type: 'error', code: 'spotify-busy', message: 'Too many Spotify speakers on right now. Try again later.' }
            : { type: 'error', code: 'no-spotify', message: 'This server can’t be a Spotify speaker.' });
          return;
        }
        break;
      case 'play': {
        if (!room.track) return;
        setLive(room, false, null, t);
        const offset = typeof m.offset === 'number' ? m.offset : currentPos(room, t);
        room.playback = { playing: true, startAt: t + PLAY_LEAD_MS, offset: Math.max(0, offset), pauseAt: 0 };
        break;
      }
      case 'pause': {
        const at = t + PAUSE_LEAD_MS;
        room.playback = { playing: false, startAt: 0, offset: currentPos(room, at), pauseAt: at };
        break;
      }
      case 'seek': {
        const offset = Math.max(0, Number(m.offset) || 0);
        room.playback = room.playback.playing
          ? { playing: true, startAt: t + SEEK_LEAD_MS, offset, pauseAt: 0 }
          : { playing: false, startAt: 0, offset, pauseAt: 0 };
        break;
      }
      case 'stop':
        room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
        break;
      case 'beeps':
        broadcast(room, { type: 'beeps', at: t + 900, count: 12, interval: 500 });
        return;
      default:
        return;
    }
    broadcastState(room);
  }

  function onMessage(ws, data, isBinary) {
    const room = rooms.get(ws.info.room);

    if (isBinary) {
      // Live audio packet: fan it out untouched, but only from whoever is streaming.
      if (!room || !room.live.on) return;
      const streamer = room.live.by === 'source' ? room.source : room.host;
      if (ws !== streamer) return;
      for (const c of room.clients) {
        if (c.readyState === 1 && c.bufferedAmount < MAX_CLIENT_BACKLOG) c.send(data, { binary: true });
      }
      return;
    }

    // A device sends a few messages a second; ignore anything far beyond that.
    const sec = Math.floor(Date.now() / 1000);
    if (ws.info.rateSec !== sec) {
      ws.info.rateSec = sec;
      ws.info.rateCount = 0;
    }
    if (++ws.info.rateCount > MAX_MESSAGES_PER_SECOND) return;

    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (m.type === 'ping') {
      // Answer immediately — the round-trip time is what the clock sync measures.
      send(ws, { type: 'pong', t0: m.t0, ts: now() });
      return;
    }
    if (m.type === 'hello') return handleHello(ws, m);
    if (!room) return;

    if (ws.info.role === 'source') {
      if (ws !== room.source) return;
      if (m.type === 'live') {
        // The iPhone started (or stopped) sending sound.
        if (m.on) setLive(room, true, 'source');
        else if (room.live.by === 'source') room.live = { on: false, by: null };
        broadcastState(room);
      } else if (m.type === 'level') {
        // How loud the iPhone's sound is, for the host's meter.
        const vol = typeof m.vol === 'number' ? clamp(m.vol, 0, 1) : null;
        send(room.host, { type: 'level', v: clamp(Number(m.v) || 0, 0, 1), vol });
        if (m.cap && typeof m.cap === 'object') noteCapture(room, m.cap);
      }
      return;
    }

    if (m.type === 'status') {
      ws.info.rtt = typeof m.rtt === 'number' ? Math.round(m.rtt) : null;
      ws.info.ready = m.ready ? String(m.ready) : null;
      ws.info.nudge = typeof m.nudge === 'number' ? m.nudge : 0;
      ws.info.play = m.play && typeof m.play === 'object' ? m.play : null;
      ws.info.plays = !!m.plays;
      // "Ask me to listen whenever a phone needs lining up" (see queueAutoSync).
      ws.info.autoEar = !!m.ear;
      const canHear = !!m.canHear;
      if (canHear !== ws.info.canHear) {
        ws.info.canHear = canHear;
        if (ws === room.host) broadcastState(room);
      }
      if (typeof m.need === 'number' && Number.isFinite(m.need)) {
        ws.info.need = clamp(m.need, -1000, 5000);
        ws.info.needAt = now();
        tuneFastDelay(room);
      }
      queueMembers(room);
      queueAutoSync(room);
      return;
    }
    if (m.type === 'cal') {
      if (m.op === 'start') startCal(room, ws);
      else if (m.op === 'result') onCalResult(room, ws, m);
      else if (m.op === 'cancel' && room.cal && (ws === room.cal.ear || ws === room.host)) endCal(room, { error: 'cancelled' });
      return;
    }
    if (ws === room.host) handleHostCommand(room, m);
  }

  // ------------------------------------------------------- Connections

  const sockets = new Set();

  /** A new connection. `ip` is only used to limit how many parties one address starts. */
  function connect(ws, ip) {
    ws.info = {
      id: env.uuid(),
      sid: env.randomHex(6), // names this connection during Auto-sync
      name: 'Phone',
      role: null,
      room: null,
      rtt: null,
      ready: null,
      nudge: 0,
      plays: false, // makes sound right now
      canHear: false, // has a microphone the page can use
      autoEar: false, // listens for Auto-sync whenever the server asks
      synced: false, // lined up by Auto-sync since it joined
      ip: ip || 'unknown',
    };
    ws.isAlive = true;
    sockets.add(ws);
  }

  function disconnect(ws) {
    sockets.delete(ws);
    leaveRoom(ws);
  }

  /** Every 15 s or so: drop dead connections and forget rooms nobody has used for a while. */
  function sweep() {
    for (const ws of sockets) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [code, room] of rooms) {
      if (room.emptySince && room.emptySince < cutoff) deleteRoom(code, room);
    }
    const hourAgo = Date.now() - 60 * 60 * 1000;
    for (const [ip, times] of roomsMadeBy) {
      if (!times.some((t) => t > hourAgo)) roomsMadeBy.delete(ip);
    }
  }

  /** Spotify speakers are separate programs: stop them with the server. */
  function shutdown() {
    for (const room of rooms.values()) stopSpotify(room);
  }

  // ------------------------------------------------------------- Songs
  //
  // The hub decides who may add a song and how big it may be; whoever runs
  // the hub receives the bytes and keeps them (`track.data`, which only needs
  // a `length` here).

  /** May this upload start? Returns { budget } in bytes, or { status, error }. */
  function uploadBudget(code, hostKey, declaredBytes) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || room.hostKey !== hostKey) return { status: 403, error: 'Only the host can add songs' };
    const maxMb = Math.round(MAX_UPLOAD_BYTES / MB);
    const tooBig = { status: 413, error: `File too big (max ${maxMb} MB)` };
    if (declaredBytes > MAX_UPLOAD_BYTES) return tooBig;
    // Songs live in memory; the room's previous song is replaced by this one.
    const had = room.track ? room.track.data.length : 0;
    const budget = Math.min(MAX_UPLOAD_BYTES, MAX_TOTAL_UPLOAD_BYTES - (storedSongBytes() - had));
    return { status: 200, budget, tooBig, busy: { status: 503, error: 'Server is busy. Try a smaller file.' } };
  }

  /** The upload arrived: make it the party's song. Returns its id. */
  function setTrack(code, { name, type, data }) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return null;
    room.track = {
      id: env.randomHex(6),
      name: String(name || 'Untitled').slice(0, 120),
      type: type || 'application/octet-stream',
      data,
    };
    setLive(room, false, null);
    room.playback = { playing: false, startAt: 0, offset: 0, pauseAt: 0 };
    broadcastState(room);
    return room.track.id;
  }

  /** Everything about every party, for the diagnostics page. No host keys. */
  function debug() {
    const t = now();
    return [...rooms.values()].map((room) => ({
      code: room.code,
      now: t,
      live: room.live,
      source: !!room.source,
      delay: liveDelay(room),
      fastDelay: room.fastDelay,
      plan: room.delayPlan,
      capture: room.capLast ? { ...room.capLast, ageMs: Math.round(t - room.capLast.at) } : null,
      sync: room.calLast ? { ...room.calLast, ageMs: Math.round(t - room.calLast.at) } : null,
      syncRunning: !!room.cal,
      members: everyone(room).map((c) => ({
        role: c.info.role,
        name: c.info.name,
        sid: c.info.sid,
        rtt: c.info.rtt,
        nudge: c.info.nudge,
        plays: c.info.plays,
        canHear: c.info.canHear,
        autoEar: c.info.autoEar,
        autoTries: room.autoSeen?.get(c.info.id)?.tries ?? 0,
        synced: c.info.synced,
        need: c.info.need == null ? null : Math.round(c.info.need),
        needAgeMs: c.info.needAt ? Math.round(t - c.info.needAt) : null,
        play: c.info.play,
      })),
    }));
  }

  return { rooms, connect, message: onMessage, disconnect, sweep, shutdown, uploadBudget, setTrack, limits, debug };
}

/**
 * For hosts that aren't JavaScript (the iPhone app): connections are plain
 * numbers on the native side, and `native` carries out what the hub asks.
 *
 * @param {object} native  send(id, text), sendBinary(id), close(id, code),
 *                         buffered(id) -> bytes waiting, ping(id)
 */
function createBridge(hub, native) {
  const conns = new Map();
  return {
    open(id, ip) {
      const conn = {
        readyState: 1,
        get bufferedAmount() {
          return native.buffered(id);
        },
        send(data, opts) {
          // Binary is the live packet the native side is handing over right
          // now; it never crosses into JavaScript, so there is nothing to pass.
          if (opts && opts.binary) native.sendBinary(id);
          else native.send(id, String(data));
        },
        close(code) {
          native.close(id, code || 1000);
        },
        terminate() {
          native.close(id, 0);
        },
        ping() {
          native.ping(id);
        },
      };
      conns.set(id, conn);
      hub.connect(conn, ip);
    },
    text(id, text) {
      const conn = conns.get(id);
      if (conn) hub.message(conn, text, false);
    },
    /** A live packet arrived from `id`; the hub answers with sendBinary calls. */
    binary(id) {
      const conn = conns.get(id);
      if (conn) hub.message(conn, null, true);
    },
    pong(id) {
      const conn = conns.get(id);
      if (conn) conn.isAlive = true;
    },
    closed(id) {
      const conn = conns.get(id);
      if (!conn) return;
      conns.delete(id);
      conn.readyState = 3;
      hub.disconnect(conn);
    },
    sweep() {
      hub.sweep();
    },
    uploadBudget(code, hostKey, declaredBytes) {
      return JSON.stringify(hub.uploadBudget(code, hostKey, declaredBytes));
    },
    setTrack(code, name, type, length) {
      return hub.setTrack(code, { name, type, data: { length } });
    },
    /** The id and type of the party's song, if `id` is still the current one. */
    track(code, id) {
      const room = hub.rooms.get(String(code || '').toUpperCase());
      return room && room.track && room.track.id === id ? room.track.type : null;
    },
    debug() {
      return JSON.stringify(hub.debug());
    },
    /** Ids of every song still held, so the native side can drop the rest. */
    trackIds() {
      return [...hub.rooms.values()].filter((r) => r.track).map((r) => r.track.id);
    },
  };
}

module.exports = { createHub, createBridge };
