import {
  Clock,
  Scheduler,
  LiveReceiver,
  FilePlayer,
  Loudness,
  packLive,
  unlockAudio,
  setSessionType,
  decodeAudio,
} from './audio.js';
import { canListen, Ear, makeProbe, locateRound, solveRound } from './calibrate.js';
import { GlyphField } from './glyphs.js';

// ------------------------------------------------------------------ Helpers

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function storage(area) {
  return {
    get(k, d) {
      try {
        const v = window[area].getItem(k);
        return v === null ? d : JSON.parse(v);
      } catch {
        return d;
      }
    },
    set(k, v) {
      try {
        if (v === undefined || v === null) window[area].removeItem(k);
        else window[area].setItem(k, JSON.stringify(v));
      } catch {}
    },
  };
}
const local = storage('localStorage');
const session = storage('sessionStorage');

function randomId() {
  if (window.crypto && crypto.randomUUID) {
    try {
      return crypto.randomUUID();
    } catch {}
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function defaultName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'PC' : 'Phone';
  return `${kind} ${Math.floor(10 + Math.random() * 90)}`;
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function hashHue(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % 360;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Only Chromium browsers (Chrome, Edge, Brave, Arc…) on a computer can share a
// tab *with its sound*. Safari and Firefox share the picture but no audio.
const isMobile = /Android|iPhone|iPad/.test(navigator.userAgent);
const isChromium = /Chrome\/|Chromium\/|Edg\//.test(navigator.userAgent);
const canShareTab = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && !isMobile && isChromium;
// Inside the Joint Speaker iPhone app, the page can ask the app to stream the
// phone's own sound (Spotify, YouTube, anything) with an iOS screen broadcast.
const nativeBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.jointSpeaker;
const inIosApp = !!(window.JointSpeakerNative && nativeBridge);
const canStream = canShareTab || inIosApp;
// Newer builds of the iPhone app can also play the party's sound on the
// streaming iPhone itself (experimental; see ios/JointSpeaker/HostSpeaker.swift).
const canHostSpeak = inIosApp && Number(window.JointSpeakerNative.version) >= 2;
// Newer still: while it plays along, the app can do Auto-sync's listening itself.
const canNativeEar = inIosApp && Number(window.JointSpeakerNative.version) >= 3;
// The party server is this iPhone app itself (no computer, no internet).
const hostedHere = inIosApp && ['localhost', '127.0.0.1'].includes(location.hostname);
let streamHint = $('#stream-hint').textContent; // under the Stream buttons
function postNative(msg) {
  if (!inIosApp) return;
  try {
    nativeBridge.postMessage(msg);
  } catch {}
}
// "Same Wi-Fi" only matters when the server is a computer on this network.
const onLan = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(location.hostname) ||
  location.hostname.endsWith('.local');

// ------------------------------------------------------------------- Island

const island = $('#island');
const islandDot = island.querySelector('.island-dot');
const islandText = island.querySelector('.island-text');
let islandStatus = null;
let toastMsg = null;
let toastTimer = null;

function paintIsland() {
  const s = toastMsg ? { cls: 'info', text: toastMsg } : islandStatus;
  island.classList.toggle('show', !!s);
  island.classList.toggle('expanded', !!toastMsg);
  if (!s) return;
  islandDot.className = `island-dot ${s.cls || ''}`;
  if (islandText.textContent !== s.text) islandText.textContent = s.text;
}

function setIslandStatus(s) {
  if (s && islandStatus && s.cls === islandStatus.cls && s.text === islandStatus.text) return;
  islandStatus = s;
  paintIsland();
}

function toast(msg, ms = 4200) {
  toastMsg = msg;
  $('#announcer').textContent = msg;
  paintIsland();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg = null;
    paintIsland();
  }, ms);
}

// -------------------------------------------------------------------- State

const S = {
  role: null,
  room: null,
  hostKey: null,
  clientId: local.get('js.clientId') || randomId(),
  name: local.get('js.name', ''),
  ws: null,
  leaving: false,
  connected: false,

  ctx: null,
  out: null,
  analyser: null,
  clock: new Clock(),
  scheduler: null,
  live: null,
  file: null,

  state: null,
  members: [],
  loadingId: null,
  loadPct: 0,
  loadError: null,

  tab: canStream ? 'live' : 'file',
  playLocal: true,
  capture: null,
  workletReady: false,
  upload: null,
  seeking: false,
  stopSentFor: null,

  pingTimer: null,
  inviteLink: null,
  wakeLock: null,

  // The "Play on this iPhone too" switch: on unless turned off. (Saved under a new
  // name: an old fault could save it as off without anyone touching it.)
  hostSpeak: local.get('js.hostSpeak2', true),
  hostSpeakSent: false, // what the app was last told
  hostSpeakStatus: 'off', // what the app answered: off, starting, on, mic-denied, failed
  hostSpeakDetail: '',

  sid: null, // this connection's name during Auto-sync
  ear: null, // the microphone, while this device listens
  sync: { phase: 'idle', round: 0, rounds: 2, result: null, centerMs: 0 },
};
local.set('js.clientId', S.clientId);
window.__jointSpeaker = S; // handy for debugging from the console

// ---------------------------------------------------- Living mesh gradient

// Palettes rotate every 20 s. On phones the clock is the shared server clock,
// so every screen shows the same colours, moving the same way, at the same time.
// Vivid "photo" palettes: [blob 1, blob 2, blob 3, base].
const NAMED_PALETTES = {
  electric: ['#0A3BFF', '#5BE3FF', '#8A3FFC', '#1238E8'],
  ember: ['#FF1F5A', '#FFB03D', '#8E1FB8', '#E8174F'],
  violet: ['#7B2FF7', '#FF5FD2', '#1B4BFF', '#5A2BE0'],
  bloom: ['#FF2E88', '#6FA0FF', '#FFC2E0', '#E0367F'],
};
const PALETTES = [NAMED_PALETTES.electric, NAMED_PALETTES.ember, NAMED_PALETTES.violet, NAMED_PALETTES.bloom];
const PALETTE_SECONDS = 20;
let paletteIdx = -1;

// Glyph colours for each palette above: [sparkle, core, coastline, strays].
// Neon pink leads wherever the artwork is blue or violet; where the artwork is
// itself pink or red, white and cyan lead so the glyphs never vanish into it.
const GLYPH_COLORS = [
  ['#FFFFFF', '#FF4FB8', '#C77DFF', '#5CF2FF'], // electric
  ['#FFFFFF', '#FFF1F8', '#5CF2FF', '#FFE45C'], // ember
  ['#FFFFFF', '#FF9BE6', '#5CF2FF', '#FFE45C'], // violet
  ['#FFFFFF', '#FFFFFF', '#5CF2FF', '#B6FF5C'], // bloom
].map((set) => set.map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))));

/** Glyph colours at shared time t, cross-fading over the same 3 s as the artwork. */
function glyphColorsAt(t) {
  const idx = Math.floor(t / PALETTE_SECONDS) % PALETTES.length;
  const prev = (idx + PALETTES.length - 1) % PALETTES.length;
  const since = t - Math.floor(t / PALETTE_SECONDS) * PALETTE_SECONDS;
  const k = smoothstep(Math.min(1, since / 3));
  return GLYPH_COLORS[idx].map((to, band) => {
    const from = GLYPH_COLORS[prev][band];
    return `rgb(${from.map((v, i) => Math.round(v + (to[i] - v) * k)).join(',')})`;
  });
}
const smoothstep = (x) => x * x * (3 - 2 * x);

const BLOB_HTML = '<span class="blob b1"></span><span class="blob b2"></span><span class="blob b3"></span><span class="blob b4"></span><span class="grain"></span>';
const meshes = $$('[data-mesh]').map((el) => {
  el.innerHTML = BLOB_HTML;
  const named = NAMED_PALETTES[el.dataset.palette];
  if (named) named.forEach((c, i) => el.style.setProperty(`--c${i + 1}`, c));
  return {
    el,
    blobs: [...el.querySelectorAll('.blob')],
    still: el.dataset.mesh === 'static',
    phase: Number(el.dataset.phase) || 0,
    ambient: el.parentElement.classList.contains('ambient'),
    glyphs: new GlyphField(el), // neon characters drawn over the artwork
  };
});

// Give still meshes one fixed, pleasing arrangement.
for (const m of meshes) if (m.still) placeBlobs(m, 7 + m.phase, 0, 1);

function placeBlobs(m, t, energy, speed) {
  m.blobs.forEach((b, i) => {
    const k = i + 1;
    const x = 32 * Math.sin(t * 0.21 * speed * k + i * 1.7);
    const y = 28 * Math.cos(t * 0.17 * speed * (k + 0.3) + i * 2.3);
    const s = 1 + 0.18 * Math.sin(t * 0.29 + i * 1.1) + energy * 0.12;
    b.style.transform = `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${s.toFixed(3)})`;
  });
}

function sharedSeconds() {
  return (S.clock.synced ? S.clock.now() : Date.now()) / 1000;
}

function setPalette(t) {
  const idx = Math.floor(t / PALETTE_SECONDS) % PALETTES.length;
  if (idx === paletteIdx) return;
  paletteIdx = idx;
  const root = document.documentElement.style;
  PALETTES[idx].forEach((c, i) => root.setProperty(`--c${i + 1}`, c));
}

function moveMeshes(t, energy) {
  const speed = 0.35 + energy * 0.25;
  // Read visibility for every mesh first, then write, so the browser never
  // has to recalculate styles in the middle of the loop.
  const visible = meshes.filter((m) => !m.still && (m.ambient || m.el.offsetParent));
  for (const m of visible) placeBlobs(m, t + m.phase, energy, speed);
}

// The glyph field over each artwork. Hidden screens are skipped, and the
// full-page background only gets glyphs on phones, where it becomes the light
// show; elsewhere it's washed out behind the main artwork anyway.
function drawGlyphs(t, energy) {
  const listening = document.body.dataset.screen === 'listen';
  const visible = meshes.filter((m) => (m.ambient ? listening : m.el.offsetParent));
  // With reduced motion, draw one still frame instead of animating.
  const at = reducedMotion ? 0 : t;
  const colors = glyphColorsAt(t);
  for (const m of visible) m.glyphs.update(at + m.phase * 7, reducedMotion ? 0 : energy, colors);
}

// --------------------------------------------------------------------- Audio

/** Call synchronously inside a click/tap handler. */
function setupAudio(role = S.role) {
  if (S.ctx) {
    if (!hostQuiet()) S.ctx.resume?.();
    return;
  }
  // Hosting from the iPhone app: mix with Spotify instead of interrupting it.
  const ctx = unlockAudio({ mix: inIosApp && role === 'host' });
  const out = ctx.createGain();
  const loudness = new Loudness(ctx);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.5;
  // Music passes through calGain, which Auto-sync closes while the phones
  // play their probes; the probes themselves go straight to the speaker.
  const calGain = ctx.createGain();
  out.connect(loudness.input);
  loudness.output.connect(analyser);
  analyser.connect(calGain);
  calGain.connect(ctx.destination);
  S.ctx = ctx;
  S.out = out;
  S.loudness = loudness;
  S.analyser = analyser;
  S.calGain = calGain;
  S.scheduler = new Scheduler(ctx, S.clock, out);
  S.scheduler.nudgeMs = local.get('js.nudge', 0);
  S.live = new LiveReceiver(S.scheduler);
  S.file = new FilePlayer(S.scheduler, S.clock);
}

async function keepAwake() {
  if (!('wakeLock' in navigator) || S.wakeLock) return;
  try {
    S.wakeLock = await navigator.wakeLock.request('screen');
    S.wakeLock.addEventListener('release', () => (S.wakeLock = null));
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.role) keepAwake();
  // Back from Settings: Wi-Fi or the hotspot may have changed this device's
  // address, and the invite code must lead to the new one.
  if (document.visibilityState === 'visible' && S.role === 'host' && servedHere && S.inviteLink) setupInvite();
});

// ------------------------------------------------------------------- Network

function send(msg) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(msg));
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  S.ws = ws;

  ws.onopen = () => {
    send({
      type: 'hello',
      role: S.role,
      room: S.room,
      hostKey: S.hostKey,
      name: S.name,
      clientId: S.clientId,
    });
    startPings();
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      if (S.live && S.state && S.state.live.on && (S.role === 'listener' || spotifyLive())) S.live.handle(e.data);
      return;
    }
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    onMessage(m);
  };
  ws.onclose = (e) => {
    if (S.ws !== ws) return;
    stopPings();
    setConnected(false);
    if (syncBusy()) finishCal({ error: 'left' });
    if (S.leaving || e.code === 4000) return;
    setTimeout(() => {
      if (S.ws === ws && !S.leaving) connect();
    }, 1500);
  };
}

function startPings() {
  stopPings();
  const ping = () => send({ type: 'ping', t0: performance.now() });
  let n = 0;
  ping();
  // A quick burst to lock on, then a steady trickle to track drift.
  S.pingTimer = setInterval(() => {
    ping();
    if (++n === 10) {
      clearInterval(S.pingTimer);
      // Often: on a busy network only a few round trips are fast enough to
      // trust, so the more there are, the sooner the clock is exact.
      S.pingTimer = setInterval(ping, 500);
    }
  }, 120);
}

function stopPings() {
  clearInterval(S.pingTimer);
  S.pingTimer = null;
}

function sendStatus() {
  if (!S.role) return;
  send({
    type: 'status',
    rtt: S.clock.rtt,
    ready: S.file ? S.file.trackId : null,
    nudge: S.scheduler ? S.scheduler.nudgeMs : 0,
    // For Auto-sync: does this device make sound, and can it listen?
    plays: playsHere(),
    canHear: canHearHere(),
    // While an iPhone streams, the party's delay is set from these answers.
    need: S.live && S.state && S.state.live.on && (S.role === 'listener' || spotifyLive()) ? S.live.need : null,
    // How playback is going here, for the server's timing report.
    play: S.scheduler
      ? {
          ctx: S.ctx.state,
          played: S.scheduler.stats.played,
          drops: S.scheduler.stats.drops,
          resyncs: S.scheduler.stats.resyncs,
          outMs: Math.round(((S.ctx.outputLatency || 0) + (S.ctx.baseLatency || 0)) * 1000),
          gain: S.out ? S.out.gain.value : null,
        }
      : null,
  });
}
setInterval(sendStatus, 1000);

function onMessage(m) {
  switch (m.type) {
    case 'pong':
      S.clock.addSample(m.t0, m.ts);
      break;
    case 'welcome':
      S.role = m.role;
      S.room = m.room;
      S.sid = m.you || null;
      if (m.role === 'host') {
        S.hostKey = m.hostKey;
        session.set('js.host', { room: m.room, hostKey: m.hostKey });
        postNative({ type: 'host', room: m.room, hostKey: m.hostKey, server: location.origin });
        history.replaceState(null, '', '/');
      } else {
        history.replaceState(null, '', `/?r=${m.room}`);
      }
      setConnected(true);
      showScreen(m.role === 'host' ? 'host' : 'listen');
      if (m.role === 'host') setupInvite();
      applyState(m.state);
      sendStatus();
      keepAwake();
      break;
    case 'state':
      applyState(m.state);
      break;
    case 'members':
      S.members = m.members || [];
      renderMembers();
      renderHost();
      renderSync();
      break;
    case 'beeps':
      if (S.scheduler && (S.role !== 'host' || S.playLocal)) S.scheduler.beeps(m.at, m.count, m.interval);
      if (S.role === 'listener') toast('Sync test');
      break;
    case 'cal':
      if (m.op === 'run') onCalRun(m);
      else if (m.op === 'apply') onCalApply(m);
      else if (m.op === 'done') finishCal(m);
      break;
    case 'level':
      // Loudness of the iPhone's broadcast, ~4 times a second.
      S.srcLevel = m.v;
      S.srcVol = typeof m.vol === 'number' ? m.vol : null;
      if (m.v > 0.01) S.srcHeardAt = performance.now();
      break;
    case 'error':
      if (m.code === 'no-room' || m.code === 'full' || m.code === 'busy') {
        leave();
        if (m.code === 'no-room') {
          codeInput.value = '';
          paintOtp();
        }
      }
      toast(m.message || 'Something went wrong.');
      break;
  }
}

function samePlayback(a, b) {
  return a && b && a.playing === b.playing && a.startAt === b.startAt && a.offset === b.offset && a.pauseAt === b.pauseAt;
}

/** The party is a Spotify speaker: every phone plays it, the host's too. */
function spotifyLive(st = S.state) {
  return !!(st && st.live.on && st.live.by === 'spotify');
}

/** The iPhone app's own page stays silent while its phone streams Spotify. */
function hostQuiet() {
  const st = S.state;
  return inIosApp && S.role === 'host' && !!(st && st.live.on && st.live.by === 'source');
}

/** The iPhone sound rules this page wants right now (see setSessionType). */
function wantedSessionType(st = S.state) {
  if (S.ear) return 'play-and-record'; // the microphone is listening
  if (!(inIosApp && S.role === 'host')) return 'playback';
  // A song plays here too, even in silent mode, in step with every phone.
  // Otherwise play politely alongside other apps so Spotify keeps going.
  return st && ((st.track && !st.live.on) || spotifyLive(st)) ? 'playback' : 'ambient';
}

/** Tells the iPhone app whether this iPhone should play the party's sound too. */
function syncNativeSpeaker() {
  if (!canHostSpeak) return;
  const st = S.state;
  const want = !!(S.hostSpeak && S.role === 'host' && st && st.live.on && st.live.by === 'source');
  if (want === S.hostSpeakSent) return;
  S.hostSpeakSent = want;
  if (want) S.hostSpeakStatus = 'starting';
  postNative({ type: 'speaker', on: want, room: S.room, server: location.origin });
}
if (canHostSpeak) {
  window.JointSpeakerNative.onSpeaker = (info) => {
    S.hostSpeakStatus = String((info && info.status) || 'off');
    S.hostSpeakDetail = String((info && info.detail) || '');
    if (S.hostSpeakStatus === 'mic-denied' || S.hostSpeakStatus === 'failed') {
      // It couldn't start: flip the switch back and say why. Only for now:
      // the switch is on again the next time the app opens, so one bad start
      // doesn't leave this iPhone playing ahead of the others for good.
      S.hostSpeak = false;
      S.hostSpeakSent = false;
    } else if (S.hostSpeakStatus === 'off') {
      S.hostSpeakSent = false;
    }
    render();
  };
}

function applyState(st) {
  const prev = S.state;
  S.state = st;
  syncNativeSpeaker();
  if (!prev && S.role === 'host' && st.track && !st.live.on) S.tab = 'file';
  if (!S.scheduler) return render();

  // Let go of the audio entirely while this iPhone broadcasts, so coming back
  // to the app can never pause the music it's streaming.
  if (inIosApp && S.role === 'host' && S.ctx) {
    setSessionType(wantedSessionType(st));
    if (hostQuiet()) {
      if (S.ctx.state === 'running') S.ctx.suspend?.();
      if (!(prev && prev.live.on && prev.live.by === 'source')) S.srcHeardAt = performance.now();
    } else if (S.ctx.state === 'suspended') {
      S.ctx.resume?.();
    }
  }

  S.loudness.setEnabled(!!st.loud);
  S.live.delay = st.delay;
  S.live.plan = st.delayPlan || null;
  const liveOn = st.live.on;
  const wasLive = !!(prev && prev.live.on);

  if (liveOn && !wasLive) {
    S.file.stop();
    S.scheduler.stopAll();
    S.live.reset();
  } else if (!liveOn && wasLive) {
    S.scheduler.stopAll();
    S.live.reset();
  } else if (liveOn && prev && (st.delayPlan
    ? prev.delayPlan && st.delayPlan.jumpAt !== prev.delayPlan.jumpAt
    : Math.abs(prev.delay - st.delay) > 40)) {
    // The delay jumped: start again at the new timing. Smaller changes follow
    // the shared plan, playing a touch faster or slower, together with every phone.
    S.scheduler.stopAll();
    S.live.reset();
  }

  const track = st.track;
  if (!track) {
    if (S.file.trackId) S.file.clear();
    S.loadingId = null;
    S.loadError = null;
  } else if (track.id !== S.file.trackId && track.id !== S.loadingId) {
    loadTrack(track);
  }

  if (!liveOn && track && S.file.trackId === track.id) {
    const changed = !prev || wasLive || !samePlayback(prev.playback, st.playback) ||
      !prev.track || prev.track.id !== track.id;
    if (changed) S.file.apply(st.playback);
  } else if (!liveOn) {
    S.file.playback = st.playback;
  }
  render();
}

async function loadTrack(track) {
  S.loadingId = track.id;
  S.loadPct = 0;
  S.loadError = null;
  S.file.clear();
  render();
  sendStatus();
  try {
    const res = await fetch(track.url);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const total = Number(res.headers.get('Content-Length')) || 0;
    let bytes;
    if (res.body && res.body.getReader && total) {
      const reader = res.body.getReader();
      const parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        S.loadPct = got / total;
        if (S.loadingId !== track.id) return;
        render();
      }
      bytes = new Uint8Array(got);
      let o = 0;
      for (const p of parts) {
        bytes.set(p, o);
        o += p.length;
      }
      bytes = bytes.buffer;
    } else {
      bytes = await res.arrayBuffer();
    }
    if (S.loadingId !== track.id) return;
    S.loadPct = 1;
    render();
    const buf = await decodeAudio(S.ctx, bytes);
    if (S.loadingId !== track.id) return;
    S.loadingId = null;
    S.file.setBuffer(track.id, buf);
    const st = S.state;
    if (st && !st.live.on && st.track && st.track.id === track.id) S.file.apply(st.playback);
  } catch (err) {
    if (S.loadingId === track.id) {
      S.loadingId = null;
      S.loadError = 'Can’t play this file. Try MP3.';
    }
  }
  render();
  sendStatus();
}

// ----------------------------------------------------------------- Screens

function showScreen(name) {
  for (const id of ['home', 'host', 'listen']) $(`#${id}`).hidden = id !== name;
  document.body.dataset.screen = name;
  document.body.classList.remove('on-air');
  if (name !== 'listen') setIslandStatus(null);
  window.scrollTo(0, 0);
}

function setConnected(on) {
  S.connected = on;
  for (const el of $$('[data-conn]')) {
    el.querySelector('span').textContent = on ? 'Connected' : 'Reconnecting…';
    el.title = on ? 'Connected' : 'Reconnecting…';
    el.classList.toggle('off', !on);
  }
}

function render() {
  if (S.role === 'host') renderHost();
  else if (S.role === 'listener') renderListener();
  renderSync();
}

function readyCount() {
  const st = S.state;
  if (!st || !st.track) return { ready: 0, total: 0 };
  const total = S.members.length || st.speakers || 1;
  const ready = S.members.filter((m) => m.ready === st.track.id).length;
  return { ready, total };
}

/** Fill-bar sliders: paint the fill from the input's value. */
function paintBar(wrapper) {
  const input = wrapper.querySelector('input');
  const min = Number(input.min);
  const max = Number(input.max);
  const p = ((Number(input.value) - min) / (max - min)) * 100;
  if (wrapper.classList.contains('bipolar')) {
    wrapper.style.setProperty('--from', `${Math.min(p, 50)}%`);
    wrapper.style.setProperty('--w', `${Math.abs(p - 50)}%`);
    wrapper.classList.toggle('neg', p < 50);
    wrapper.classList.toggle('pos', p > 50);
  } else {
    wrapper.style.setProperty('--from', '0%');
    wrapper.style.setProperty('--w', `${p}%`);
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtDelay = (ms) => `${(ms / 1000).toFixed(1)} s`;
const fmtGap = (ms) => `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)} s`;

function renderHost() {
  const st = S.state;
  if (!st) return;
  $('#host-code').textContent = st.room;
  $('#host-code').setAttribute('aria-label', `Party code ${st.room.split('').join(' ')}`);
  $('#host-sub').textContent = plural(st.speakers, 'speaker');

  // Stream / Song
  for (const b of $$('.seg [data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === S.tab));
  $('#tab-live').hidden = S.tab !== 'live';
  $('#tab-file').hidden = S.tab !== 'file';
  const playingFile = st.track && st.playback.playing && !st.live.on;

  // Stream
  const sp = st.spotify || {};
  const spotifyOn = spotifyLive(st);
  const sharing = spotifyOn || (inIosApp ? st.live.on && st.live.by === 'source' : !!S.capture);
  $('#live-idle').hidden = sharing;
  $('#live-on').hidden = !sharing;
  // The Spotify speaker, when this server has one, is the better way: every
  // phone, this one too, plays the same copy at the same moment.
  $('#spotify-start').hidden = !sp.available;
  $('#live-start').classList.toggle('pill-white', !sp.available);
  $('#live-start').classList.toggle('pill-dark', !!sp.available);
  $('#live-start').hidden = !canStream;
  $('#stream-actions').hidden = !canStream && !sp.available;
  const hint = sp.available ? 'Spotify speaker: every phone, this one too, plays in sync. Needs Spotify Premium.' : streamHint;
  if ($('#stream-hint').textContent !== hint) $('#stream-hint').textContent = hint;
  $('#stream-hint').hidden = !canStream && !sp.available;
  $('#live-unsupported').hidden = canStream || !!sp.available;
  $('#live-tip').hidden = !inIosApp || spotifyOn;
  // Experimental: this iPhone as a speaker while it streams.
  const streamingHere = inIosApp && st.live.on && st.live.by === 'source';
  $('#host-speak-row').hidden = !(canHostSpeak && streamingHere);
  $('#host-speak').checked = S.hostSpeak;
  const speakNote = $('#host-speak-note');
  speakNote.hidden = !(canHostSpeak && streamingHere);
  const speakText = {
    starting: 'Starting…',
    on: 'This iPhone now plays along with the others. Spotify’s own, too-early sound is turned right down; the volume buttons set how loud the party is here. Your normal volume comes back when you stop.',
    'mic-denied': 'iOS only allows this with the microphone switched on: Settings → Joint Speaker → Microphone. Nothing is recorded.',
    failed: `Couldn’t start on this iPhone. ${S.hostSpeakDetail}`.trim(),
  }[S.hostSpeak || S.hostSpeakStatus !== 'on' ? S.hostSpeakStatus : 'off']
    || 'Off: this iPhone plays Spotify directly, ahead of the others. Turn its volume down, or switch this on.';
  if (speakNote.textContent !== speakText) speakNote.textContent = speakText;

  // Song file
  $('#upload-box').hidden = !S.upload;
  if (S.upload) {
    $('#upload-name').textContent = S.upload.name;
    $('#upload-meter').style.width = `${Math.round(S.upload.pct * 100)}%`;
  }
  const hasTrack = !!st.track && !S.upload;
  $('#track-box').hidden = !hasTrack;
  $('#file-empty').hidden = !!st.track || !!S.upload;
  if (hasTrack) {
    $('#track-name').textContent = st.track.name;
    const { ready, total } = readyCount();
    let readyText = `Ready on ${ready} of ${total}`;
    if (S.loadingId) readyText = `Loading… ${Math.round(S.loadPct * 100)}%`;
    if (S.loadError) readyText = S.loadError;
    if (st.live.on) readyText = 'Paused while streaming';
    $('#track-ready').textContent = readyText;
    const pb = $('#play-btn');
    pb.classList.toggle('playing', !!playingFile);
    pb.setAttribute('aria-label', playingFile ? 'Pause' : 'Play');
    pb.disabled = !S.file.buffer;
    $('#restart-btn').disabled = !S.file.buffer;
    $('#t-dur').textContent = fmtTime(S.file.duration);
    $('#seek').disabled = !S.file.buffer;
  }

  // Settings
  // An iPhone's stream sets its own delay, as small as the network allows.
  $('#delay-field').hidden = inIosApp || spotifyLive(st) || (S.tab !== 'live' && !st.live.on);
  if (document.activeElement !== $('#delay')) {
    $('#delay').value = st.delay;
    $('#delay-val').textContent = fmtDelay(st.delay);
    paintBar($('#delay').closest('[data-bar]'));
  }
  $('#local-toggle').checked = S.playLocal;
  $('#loud-toggle').checked = !!st.loud;
}

// Speakers shown as a small stack of coloured dots next to the count.
function renderMembers() {
  const dots = $('#speaker-dots');
  const list = [...S.members].sort((a, b) => (b.host ? 1 : 0) - (a.host ? 1 : 0)).slice(0, 6);
  dots.textContent = '';
  for (const m of list) {
    const i = document.createElement('i');
    i.style.setProperty('--h', 210 + (hashHue(m.name || m.id) % 130));
    dots.append(i);
  }
  const st = S.state;
  if (st && st.track && !st.live.on) {
    const { ready, total } = readyCount();
    if (S.file && S.file.buffer) $('#track-ready').textContent = `Ready on ${ready} of ${total}`;
  }
}

// The listener's card: tiny label on top, one big thin thing in the middle.
function renderListener() {
  const st = S.state;
  if (!st) return;
  let top = `Party ${st.room}`;
  let big = st.room;
  let foot = 'Waiting for music';
  let right = plural(st.speakers, 'speaker');
  const hasSong = st.track && !st.live.on;
  if (st.live.on) {
    big = 'Live';
    foot = 'Streaming from host';
  } else if (hasSong) {
    foot = st.track.name;
    right = '';
    if (S.loadingId) {
      big = `${Math.round(S.loadPct * 100)}%`;
      top = 'Loading song';
    } else if (S.loadError) {
      big = '!';
      foot = S.loadError;
    } else if (!S.file || !S.file.buffer) {
      big = '0:00';
    }
  }
  if (!st.hostOnline && !st.live.on && !(st.playback.playing && st.track)) {
    big = '—';
    foot = 'Host left';
    right = '';
  }
  $('#card-top').textContent = top;
  // While a song is loaded, the elapsed time is written every 250 ms instead.
  if (!(hasSong && S.file && S.file.buffer && !S.loadingId && st.hostOnline)) $('#card-big').textContent = big;
  $('#now-title').textContent = foot;
  if (!(hasSong && S.file && S.file.buffer)) {
    $('#np-dur').textContent = right;
    $('#np-fill').style.width = st.live.on ? '100%' : '0%';
  }
}

function syncStatus() {
  const c = S.clock;
  if (!S.connected) return { cls: 'bad', text: 'Reconnecting…' };
  if (!c.synced) return { cls: '', text: 'Syncing…' };
  const ms = Math.round(c.rtt);
  if (c.rtt > 250) return { cls: 'bad', text: `${onLan ? 'Weak Wi-Fi' : 'Slow connection'} · ${ms} ms` };
  if (c.rtt > 80) return { cls: 'meh', text: `In sync · ${ms} ms` };
  return { cls: 'good', text: `In sync · ${ms} ms` };
}

// ------------------------------------------------------------ Frame loop

const card3d = $('#card3d');
let airBlend = 0; // 0 = resting pose, 1 = swaying with the music
const timeData = new Uint8Array(1024);
const freqData = new Uint8Array(128);
let level = 0;
let srcShown = 0;
let lastSlow = 0;
const liveBars = [];
const liveSilent = $('#live-silent');
const liveTip = $('#live-tip');
for (let i = 0; i < 32; i++) {
  const s = document.createElement('span');
  $('#live-bars').append(s);
  liveBars.push(s);
}

function isOnAir() {
  const st = S.state;
  return !!(st && (st.live.on || (st.playback.playing && S.file && S.file.buffer)));
}

function frame(ts) {
  requestAnimationFrame(frame);

  // Output loudness drives the listener's folder fan.
  let rms = 0;
  if (S.analyser && S.role) {
    S.analyser.getByteTimeDomainData(timeData);
    let sum = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = (timeData[i] - 128) / 128;
      sum += v * v;
    }
    rms = Math.sqrt(sum / timeData.length);
  }
  level = rms > level ? rms : level * 0.9;
  const l = Math.min(1, level * 2.6);

  const t = sharedSeconds();
  setPalette(t);
  if (!reducedMotion) moveMeshes(t, S.role === 'listener' ? l : 0);
  drawGlyphs(t, S.role === 'listener' ? l : 0);

  if (S.role === 'listener') {
    const onAir = isOnAir() && S.clock.synced;
    if (onAir !== document.body.classList.contains('on-air')) document.body.classList.toggle('on-air', onAir);
    // The card rests at an angle; while music plays it sways on the shared
    // clock, so every phone's card moves together. Set on the card only.
    airBlend += ((onAir ? 1 : 0) - airBlend) * 0.06;
    const b = reducedMotion ? 0 : airBlend;
    const ry = -18 * (1 - b) + b * (Math.sin(t * 0.55) * 14 + l * 6);
    const rx = 6 * (1 - b) + b * (Math.cos(t * 0.42) * 5);
    const sc = 0.92 + b * (0.08 + l * 0.03);
    card3d.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
    card3d.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
    card3d.style.setProperty('--sc', sc.toFixed(4));
  }

  if (S.role === 'host' && inIosApp && hostQuiet()) {
    // No audio reaches this page; draw the iPhone's reported level instead.
    srcShown += ((S.srcLevel || 0) - srcShown) * 0.25;
    const silent = performance.now() - (S.srcHeardAt || 0) > 3500;
    if (silent === liveSilent.hidden) liveSilent.hidden = !silent;
    const silentText = S.srcVol != null && S.srcVol <= 0.02
      ? 'No sound yet. Press play in Spotify, or turn the volume up one step.'
      : 'Press play in Spotify';
    if (silent && liveSilent.textContent !== silentText) liveSilent.textContent = silentText;
    // Spotify plays here first; the other phones follow as closely as the
    // network allows. Say how close, honestly.
    const gap = S.state.delay;
    const tip = S.hostSpeak && S.hostSpeakStatus === 'on'
      ? 'This iPhone plays in step with the others'
      : S.members.length > 1
        ? `Other phones play ${fmtGap(gap)} after this one`
        : 'Other phones join in a split second after this one';
    if (liveTip.textContent !== tip) liveTip.textContent = tip;
    liveTip.classList.toggle('warn', gap > 300 && !(S.hostSpeak && S.hostSpeakStatus === 'on'));
    const t = ts / 1000;
    for (let i = 0; i < liveBars.length; i++) {
      const wave = 0.55 + 0.45 * Math.sin(t * 6.5 + i * 0.55) ** 2;
      const v = Math.min(1, srcShown * 1.6 * wave);
      liveBars[i].style.transform = `scaleY(${Math.max(0.04, v).toFixed(3)})`;
    }
  }

  if (S.role === 'host' && spotifyLive() && S.analyser) {
    S.analyser.getByteFrequencyData(freqData);
    const playing = !!(S.state.spotify && S.state.spotify.playing);
    if (liveSilent.hidden !== playing) liveSilent.hidden = playing;
    const pick = `In Spotify, tap the speaker icon and pick “${S.state.spotify.name}”`;
    if (!playing && liveSilent.textContent !== pick) liveSilent.textContent = pick;
    drawSpectrum();
  }

  if (S.role === 'host' && S.capture && S.capture.analyser) {
    S.capture.analyser.getByteFrequencyData(freqData);
    // Nudge the host if the shared tab stays silent (Spotify not playing yet).
    let peak = 0;
    for (let i = 0; i < freqData.length; i++) if (freqData[i] > peak) peak = freqData[i];
    const cap = S.capture;
    if (peak > 12) cap.silentSince = null;
    else if (cap.silentSince == null) cap.silentSince = ts;
    const silent = cap.silentSince != null && ts - cap.silentSince > 3500;
    if (silent === liveSilent.hidden) liveSilent.hidden = !silent;
    const silentText = 'Press play in Spotify';
    if (silent && liveSilent.textContent !== silentText) liveSilent.textContent = silentText;
    drawSpectrum();
  }

  if (ts - lastSlow > 250) {
    lastSlow = ts;
    slowUpdate();
  }
}
requestAnimationFrame(frame);

/** The host's live bars, from freqData. Low frequencies get more bars, like a real spectrum display. */
function drawSpectrum() {
  for (let i = 0; i < liveBars.length; i++) {
    const a = Math.floor(Math.pow(i / liveBars.length, 1.6) * 90);
    const b = Math.max(a + 1, Math.floor(Math.pow((i + 1) / liveBars.length, 1.6) * 90));
    let v = 0;
    for (let j = a; j < b; j++) v = Math.max(v, freqData[j]);
    liveBars[i].style.transform = `scaleY(${Math.max(0.04, v / 255).toFixed(3)})`;
  }
}

function slowUpdate() {
  const st = S.state;
  if (S.role === 'listener') setIslandStatus(syncStatus());
  if (S.scheduler) {
    for (const el of $$('.diag')) {
      const st2 = S.scheduler.stats;
      el.textContent = `drift ${(Math.abs(st2.err) < 0.05 ? 0 : st2.err).toFixed(1)} ms · resyncs ${st2.resyncs} · drops ${st2.drops} · ping ${S.clock.rtt == null ? '–' : Math.round(S.clock.rtt)} ms`;
    }
  }
  // Song position (host)
  if (S.role === 'host' && st && st.track && S.file && S.file.buffer) {
    const pos = S.file.positionAt(S.clock.now());
    const dur = S.file.duration;
    if (!S.seeking) {
      $('#t-pos').textContent = fmtTime(Math.min(pos, dur));
      $('#seek').value = dur ? Math.round((Math.min(pos, dur) / dur) * 1000) : 0;
      paintBar($('#seek').closest('[data-bar]'));
    }
    const key = st.playback.startAt;
    if (st.playback.playing && !st.live.on && pos >= dur + 0.3 && S.stopSentFor !== key) {
      S.stopSentFor = key;
      send({ type: 'stop' });
    }
  }
  // Song position (listener): big thin elapsed time on the card
  if (S.role === 'listener' && st && st.track && !st.live.on && S.file && S.file.buffer && !S.loadingId) {
    const dur = S.file.duration;
    const pos = Math.min(S.file.positionAt(S.clock.now()), dur);
    $('#np-fill').style.width = `${dur ? (pos / dur) * 100 : 0}%`;
    $('#card-big').textContent = fmtTime(pos);
    $('#np-dur').textContent = `-${fmtTime(dur - pos)}`;
  }
  // iOS/Android can suspend audio (calls, locking the screen). Offer a tap to resume.
  const suspended = !!(S.role && S.ctx && S.ctx.state !== 'running');
  $('#resume').hidden = !(suspended && S.role === 'listener');
  if (S.role === 'host') {
    const tapText = isMobile ? 'Tap anywhere for sound' : 'Click anywhere for sound';
    setIslandStatus(suspended && S.playLocal && !hostQuiet() ? { cls: 'meh', text: tapText } : null);
  }
}

// ---------------------------------------------------------------- Auto-sync
//
// One device listens while each phone plays a short probe in turn, then every
// phone shifts its timing by what the listener measured (see calibrate.js).

const micHere = canListen();
const probeBuffers = [];

/** Will this device make sound right now? */
function playsHere() {
  if (!S.ctx || S.ctx.state !== 'running') return false;
  return S.role === 'listener' || (S.role === 'host' && S.playLocal && !hostQuiet());
}

/** Can this device be the one that listens? */
function canHearHere() {
  return micHere && !!S.role && !hostQuiet();
}

/**
 * While the iPhone app streams and plays along, the app itself listens (its
 * microphone is on anyway), not this page.
 */
function nativeEar() {
  return canNativeEar && S.hostSpeak && S.hostSpeakStatus === 'on' && hostQuiet();
}

/** The host's device listens when it can; otherwise any phone with a microphone may. */
function mayAutoSync() {
  if (nativeEar()) return S.connected;
  if (!canHearHere() || !S.connected) return false;
  return S.role === 'host' || !(S.state && S.state.hostCanHear);
}

const syncBusy = () => S.sync.phase === 'mic' || S.sync.phase === 'run';

function setSync(patch) {
  Object.assign(S.sync, patch);
  renderSync();
}

async function startAutoSync() {
  if (S.ear || syncBusy() || !mayAutoSync()) return;
  if (nativeEar()) {
    // The app starts the run and does the measuring; this page just watches.
    setSync({ phase: 'mic', result: null });
    postNative({ type: 'sync' });
    clearTimeout(S.sync.watchdog);
    S.sync.watchdog = setTimeout(() => {
      if (S.sync.phase === 'mic') finishCal({ error: 'timeout' });
    }, 8000);
    return;
  }
  setupAudio();
  S.ctx.resume?.();
  setSync({ phase: 'mic', result: null });
  const ear = new Ear(S.ctx);
  S.ear = ear;
  try {
    setSessionType('play-and-record');
    await ear.open();
  } catch (err) {
    if (S.ear === ear) {
      closeEar();
      setSync({ phase: 'done', result: { error: err && err.name === 'NotAllowedError' ? 'mic-denied' : 'mic-failed' } });
    }
    return;
  }
  if (S.ear !== ear) return ear.close(); // left the party meanwhile
  await S.ctx.resume?.();
  await sleep(600); // let the sound path settle after the microphone turns on
  if (S.ear !== ear) return;
  send({ type: 'cal', op: 'start' });
  clearTimeout(S.sync.watchdog);
  S.sync.watchdog = setTimeout(() => {
    if (S.sync.phase === 'mic') finishCal({ error: 'timeout' });
  }, 6000);
}

function closeEar() {
  if (!S.ear) return;
  S.ear.close();
  S.ear = null;
  setSessionType(wantedSessionType());
}

/** Fades the music out for the probes, or back in. */
function muteMusic(on) {
  if (!S.calGain) return;
  const g = S.calGain.gain;
  const t = S.ctx.currentTime;
  g.cancelScheduledValues(t);
  g.setValueAtTime(g.value, t);
  g.linearRampToValueAtTime(on ? 0 : 1, t + (on ? 0.08 : 0.25));
}

function playProbe(atMs, variant) {
  const ctx = S.ctx;
  let buf = probeBuffers[variant];
  if (!buf) {
    const probe = makeProbe(ctx.sampleRate, 0.9, variant);
    buf = ctx.createBuffer(1, probe.samples.length, ctx.sampleRate);
    buf.getChannelData(0).set(probe.samples);
    probeBuffers[variant] = buf;
  }
  S.scheduler.playAt(buf, atMs, ctx.destination);
}

/** A round begins: go quiet, play this device's probe on its turn, and listen if we're the ear. */
function onCalRun(m) {
  if (!S.scheduler) return;
  clearTimeout(S.sync.watchdog);
  muteMusic(true);
  if (playsHere()) for (const turn of m.turns || []) playProbe(turn.at, turn.variant);
  setSync({ phase: 'run', round: m.round, rounds: m.rounds || 2, result: null });
  const untilEnd = S.clock.toLocal(m.end) - performance.now();
  if (m.listen && S.ear) {
    S.ear.start();
    clearTimeout(S.sync.timer);
    S.sync.timer = setTimeout(() => hearRound(m), Math.max(0, untilEnd + 300));
  }
  // Never stay quiet if the closing message gets lost.
  clearTimeout(S.sync.unmute);
  S.sync.unmute = setTimeout(() => finishCal({ error: 'timeout' }), Math.max(0, untilEnd) + 14000);
}

/** The ear's part: find each phone's probe in the recording and report how late it was. */
async function hearRound(m) {
  const ear = S.ear;
  if (!ear) return;
  const { startFrame, samples } = ear.take();
  const rate = S.ctx.sampleRate;
  const probes = [makeProbe(rate, 1, 0), makeProbe(rate, 1, 1)];
  // The microphone adds its own delay to everything it hears. The first round
  // searches wide enough not to care; the second, narrow one is centred on
  // where the first round found the reference.
  const centre = m.round === 0 ? 0 : S.sync.centerMs;
  const turns = m.listen.order.map((turn) => ({
    sid: turn.sid,
    variant: turn.variant,
    expectAt: S.scheduler.serverToCtx(turn.at + centre) * rate - startFrame,
  }));
  await sleep(0); // let the screen update before the heavy step
  const slots = locateRound(samples, probes, turns, m.listen.ref, m.listen.beforeMs, m.listen.afterMs).map((hit) => ({
    sid: hit.sid,
    ms: hit.ms + centre,
    snr: hit.snr,
    heard: hit.heard,
  }));
  if (S.ear !== ear) return;
  const solved = solveRound(slots, m.listen.ref);
  if (m.round === 0) {
    const refs = slots.filter((x) => x.heard && (solved.ref === 'middle' || x.sid === m.listen.ref)).map((x) => x.ms);
    refs.sort((a, b) => a - b);
    S.sync.centerMs = refs.length ? refs[refs.length >> 1] : 0;
  }
  S.sync.heard = slots; // handy for debugging from the console
  send({
    type: 'cal',
    op: 'result',
    id: m.id,
    round: m.round,
    ref: solved.ref,
    drift: solved.drift,
    rows: solved.rows.map((r) => ({ sid: r.sid, delta: r.delta, snr: Math.round(r.snr) })),
  });
}

/** The listener measured this device: shift its timing by `delta` ms (+ means play earlier). */
function onCalApply(m) {
  if (!S.scheduler || typeof m.delta !== 'number') return;
  setNudge(S.scheduler.nudgeMs + m.delta);
  retime();
}

function setNudge(v) {
  v = clamp(Math.round(v * 10) / 10, -1500, 1500);
  if (S.scheduler) S.scheduler.nudgeMs = v;
  local.set('js.nudge', v);
  paintNudge(v);
  sendStatus();
}

/** Start the queued sound afresh, at this device's new timing. */
function retime() {
  if (!S.scheduler) return;
  S.scheduler.stopAll();
  S.live.reset();
  S.file.retime();
}

function finishCal(result) {
  clearTimeout(S.sync.timer);
  clearTimeout(S.sync.unmute);
  clearTimeout(S.sync.watchdog);
  const wasEar = !!S.ear;
  const wasBusy = syncBusy();
  closeEar();
  muteMusic(false);
  if (!wasBusy && !(result && result.rows && result.rows.length)) return;
  const shown = { error: result.error || null, rows: result.rows || [], ref: result.ref || 'listener' };
  setSync({ phase: 'done', result: shown });
  if (wasEar || !$('#sync').hidden) return;
  // A phone that only took part: say how it went for this phone.
  const mine = shown.rows.find((r) => r.sid === S.sid);
  if (shown.error) return;
  if (mine && mine.ok) toast('In sync');
  else if (mine) toast('Couldn’t hear this phone. Turn it up, move closer, and sync again.', 6500);
}

const SYNC_ERRORS = {
  'mic-denied': 'Auto-sync needs the microphone. Allow it for this page, then try again.',
  'mic-failed': 'Couldn’t use the microphone on this device.',
  alone: 'No other phone is playing yet. Invite some, then try again.',
  unheard: 'Couldn’t hear any phone. Turn them up, bring them closer, and try again.',
  busy: 'Auto-sync is already running.',
  'host-only': 'The host’s device does the listening. Ask the host to tap Sync.',
  left: 'The connection dropped. Try again.',
  cancelled: 'Stopped.',
  timeout: 'That took too long. Try again.',
};

function syncSummary(r) {
  if (r.error) return { text: SYNC_ERRORS[r.error] || 'Something went wrong. Try again.', good: false };
  const ok = r.rows.filter((x) => x.ok);
  const miss = r.rows.filter((x) => !x.ok);
  const n = r.rows.length;
  if (miss.length) {
    const names = miss.map((x) => x.name).join(', ');
    return {
      text: `${ok.length} of ${n} speakers in sync. Couldn’t hear ${names}: turn ${miss.length > 1 ? 'them' : 'it'} up, move closer, and try again.`,
      good: false,
    };
  }
  const worst = Math.max(0, ...ok.map((x) => Math.abs(x.left || 0)));
  return { text: `All ${n} speakers in sync, within ${Math.max(1, Math.ceil(worst))} ms of each other.`, good: true };
}

function syncRowText(x, ref) {
  if (!x.ok) return 'not heard';
  if (x.ear && ref === 'listener') return 'reference';
  const ms = Math.round(x.moved);
  if (Math.abs(ms) < 2) return 'already close';
  return ms > 0 ? `${ms} ms earlier` : `${-ms} ms later`;
}

function renderSync() {
  const sy = S.sync;
  const host = S.role === 'host';
  const busy = syncBusy();
  const may = mayAutoSync();

  // A dot on the host's Sync button while some speaker hasn't been lined up.
  const speakers = S.members.filter((m) => m.plays);
  const unsynced = speakers.filter((m) => !m.synced && !(m.host && sy.result && !sy.result.error));
  $('#sync-flag').hidden = !(host && may && speakers.length > 1 && unsynced.some((m) => !m.host) && !busy);

  if ($('#sync').hidden) return;
  const btn = $('#autosync-btn');
  btn.hidden = !may && !busy;
  btn.disabled = busy;
  btn.textContent = busy
    ? sy.phase === 'mic' ? 'Getting ready…' : `Listening… ${sy.round + 1} of ${sy.rounds}`
    : sy.result && !sy.result.error ? 'Auto-sync again' : 'Auto-sync';

  const note = $('#sync-note');
  const list = $('#sync-list');
  let text;
  let good = false;
  let rows = [];
  if (busy) {
    text = 'Each speaker plays a short sound in turn. Keep them close to this device and the room fairly quiet.';
  } else if (sy.result) {
    ({ text, good } = syncSummary(sy.result));
    rows = sy.result.error ? [] : sy.result.rows;
  } else if (may) {
    const n = Math.max(2, S.state ? S.state.speakers : 2);
    text = `Put every phone next to this ${inIosApp ? 'iPhone' : 'device'}, volume up. Each plays a short sound; this ${inIosApp ? 'iPhone' : 'device'} listens and lines them all up. About ${Math.round(5 + 1.4 * n)} seconds.`;
  } else if (canHearHere()) {
    // A phone with a microphone, while the host's device has one too.
    text = 'The host’s device lines up every phone automatically: ask the host to tap Sync.';
  } else if (S.role === 'host' && hostQuiet() && canNativeEar && (hostedHere || !window.isSecureContext)) {
    // Friends' phones are on a plain Wi-Fi page and can't listen; this iPhone can, once it plays along.
    text = 'Turn on “Play on this iPhone too” first. Then this iPhone can listen and line up every phone.';
  } else if (!window.isSecureContext) {
    text = S.role === 'host'
      ? 'Auto-sync listens with a microphone, which phones only allow on a secure (https) page. Open this party on the computer that runs Joint Speaker, at localhost, and tap Sync there. Or set each phone by hand below.'
      : 'On this network only the host’s device can listen: ask the host to tap Sync. Or set this phone by hand below.';
  } else if (S.role === 'host') {
    text = hostQuiet()
      ? 'While this iPhone streams, another phone does the listening: tap Sync on any other phone.'
      : 'This device has no microphone to listen with. Tap Sync on any other phone, or set the timing by hand below.';
  } else if (S.state && S.state.hostCanHear) {
    text = 'The host’s device lines up every phone automatically: ask the host to tap Sync.';
  } else {
    text = 'This device has no microphone to listen with. Tap Sync on another phone, or set the timing by hand below.';
  }
  if (note.textContent !== text) note.textContent = text;
  note.classList.toggle('good', good);
  list.hidden = !rows.length;
  list.textContent = '';
  for (const x of rows) {
    const li = document.createElement('li');
    li.classList.toggle('miss', !x.ok);
    const name = document.createElement('span');
    name.textContent = x.sid === S.sid ? `${x.name} (this device)` : x.name;
    const what = document.createElement('span');
    what.textContent = syncRowText(x, sy.result.ref);
    li.append(name, what);
    list.append(li);
  }
}

// ------------------------------------------------------------- Live capture

async function startLive() {
  if (!canShareTab) {
    toast('Needs Chrome on a computer');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        suppressLocalAudioPlayback: true,
      },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      preferCurrentTab: false,
    });
  } catch (err) {
    if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
      toast('Couldn’t share. Try again.');
    }
    return;
  }
  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) {
    stream.getTracks().forEach((t) => t.stop());
    toast('No sound shared. Pick a tab and keep audio on.', 6000);
    return;
  }
  try {
    if (!S.workletReady) {
      await S.ctx.audioWorklet.addModule('/capture-worklet.js');
      S.workletReady = true;
    }
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    toast('Open this page at localhost to stream', 6000);
    return;
  }
  S.ctx.resume?.();

  const src = S.ctx.createMediaStreamSource(new MediaStream([audioTrack]));
  const node = new AudioWorkletNode(S.ctx, 'capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { chunk: 2048, channels: 2 },
  });
  const sink = S.ctx.createGain();
  sink.gain.value = 0;
  const analyser = S.ctx.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.7;
  src.connect(node);
  src.connect(analyser);
  node.connect(sink);
  sink.connect(S.ctx.destination);

  const videoTrack = stream.getVideoTracks()[0];
  const surface = videoTrack && videoTrack.getSettings ? videoTrack.getSettings().displaySurface : 'browser';
  const cap = {
    stream,
    src,
    node,
    sink,
    analyser,
    seq: 0,
    t: null,
    silentSince: null,
    label: surface === 'monitor' ? 'your screen' : surface === 'window' ? 'a window' : 'a browser tab',
  };
  node.port.onmessage = (e) => onCaptured(cap, e.data);
  for (const t of stream.getTracks()) {
    t.addEventListener('ended', () => {
      if (S.capture === cap) stopLive();
    });
  }
  S.capture = cap;

  if (surface !== 'browser' && S.playLocal) {
    // Whole-screen audio still plays from this computer's speakers, so playing
    // it here a second time would echo.
    setPlayLocal(false);
    toast('Sound here turned off to avoid echo', 5000);
  }
  send({ type: 'live', on: true });
  render();
}

function onCaptured(cap, ab) {
  if (S.capture !== cap) return;
  const ch = 2;
  const pcm = new Int16Array(ab);
  const frames = pcm.length / ch;
  const sr = S.ctx.sampleRate;
  const durMs = (frames / sr) * 1000;

  // Timestamp = server time this chunk started, kept on a smooth sample-count
  // timeline and gently steered toward the wall clock.
  const est = S.clock.now() - durMs;
  if (cap.t === null) cap.t = est;
  else {
    const diff = est - cap.t;
    if (Math.abs(diff) > 250) cap.t = est;
    else cap.t += diff * 0.01;
  }
  const packet = packLive({ seq: cap.seq++, t: cap.t, sampleRate: sr, channels: ch, pcm });
  cap.t += durMs;

  if (S.ws && S.ws.readyState === 1) S.ws.send(packet);
  if (S.state && S.state.live.on) S.live.handle(packet);
}

function stopLive({ notify = true } = {}) {
  const cap = S.capture;
  if (!cap) return;
  S.capture = null;
  cap.node.port.onmessage = null;
  cap.stream.getTracks().forEach((t) => t.stop());
  try {
    cap.src.disconnect();
    cap.node.disconnect();
    cap.sink.disconnect();
  } catch {}
  for (const b of liveBars) b.style.transform = 'scaleY(0.04)';
  liveSilent.hidden = true;
  if (notify) send({ type: 'live', on: false });
  render();
}

function setPlayLocal(on) {
  S.playLocal = on;
  if (S.out) S.out.gain.value = on ? 1 : 0;
  render();
}

// --------------------------------------------------------------- File upload

function uploadFile(f) {
  if (f.size > 80 * 1024 * 1024) {
    toast('File too big (max 80 MB)');
    return;
  }
  if (S.capture) stopLive();
  const name = f.name.replace(/\.[^.]+$/, '') || 'Untitled';
  S.upload = { name, pct: 0 };
  render();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/upload?room=${encodeURIComponent(S.room)}&name=${encodeURIComponent(name)}`);
  xhr.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
  xhr.setRequestHeader('X-Host-Key', S.hostKey);
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable && S.upload) {
      S.upload.pct = e.loaded / e.total;
      render();
    }
  };
  xhr.onload = () => {
    S.upload = null;
    if (xhr.status !== 200) {
      let msg = 'Upload failed. Try again.';
      try {
        msg = JSON.parse(xhr.responseText).error || msg;
      } catch {}
      toast(msg);
    }
    render();
  };
  xhr.onerror = () => {
    S.upload = null;
    toast('Upload failed. Try again.');
    render();
  };
  xhr.send(f);
}

// -------------------------------------------------------------- Invite link

// True when the party's server runs on this very device (the iPhone app, or a
// computer's own browser): the invite must then carry this device's address.
const servedHere = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

async function setupInvite() {
  let base = location.origin;
  if (servedHere) {
    let reachable = false;
    try {
      const info = await (await fetch('/api/info')).json();
      if (info.lan && info.lan.length) {
        base = info.lan[0];
        reachable = true;
      }
    } catch {}
    // The party runs on this device; with no network, nobody else can reach it.
    S.unreachable = !reachable;
  }
  S.inviteLink = `${base}/?r=${S.room}`;
  const qrSrc = `/qr.svg?text=${encodeURIComponent(S.inviteLink)}`;
  $('#qr').src = qrSrc;
  $('#bigqr-img').src = qrSrc;
  $('#bigqr-link').textContent = S.unreachable
    ? `No network yet. ${inIosApp ? 'Join Wi-Fi, or turn on Personal Hotspot and let friends join it.' : 'Connect this computer to Wi-Fi.'} Then open Invite again.`
    : `or go to ${base.replace(/^https?:\/\//, '')} and enter`;
  $('#bigqr-code').textContent = S.room;
  $('#copy-link-text').textContent = canShare() ? 'Share link' : 'Copy link';
}

function canShare() {
  return typeof navigator.share === 'function' && /Android|iPhone|iPad/.test(navigator.userAgent);
}

// Full-screen QR code to point at the room.
let bigQrReturnFocus = null;
function openBigQr() {
  if (!S.inviteLink) return;
  if (servedHere) setupInvite(); // this device's address may have changed (Wi-Fi to hotspot)
  bigQrReturnFocus = document.activeElement;
  $('#bigqr').hidden = false;
  $('#bigqr-close').focus();
}
function closeBigQr() {
  if ($('#bigqr').hidden) return;
  $('#bigqr').hidden = true;
  if (bigQrReturnFocus && bigQrReturnFocus.focus) bigQrReturnFocus.focus();
}

// ------------------------------------------------------------- Join / leave

function startSession(role, room, hostKey) {
  setupAudio(role);
  S.role = role;
  S.room = room;
  S.hostKey = hostKey || null;
  S.leaving = false;
  S.state = null;
  S.members = [];
  if (role === 'host') S.tab = canStream ? 'live' : 'file';
  S.out.gain.value = role === 'host' && !S.playLocal ? 0 : 1;
  if (role === 'listener') setIslandStatus({ cls: '', text: 'Joining…' });
  connect();
}

function leave() {
  S.leaving = true;
  if (syncBusy()) {
    send({ type: 'cal', op: 'cancel' });
    finishCal({ error: 'cancelled' });
  }
  S.sync = { phase: 'idle', round: 0, rounds: 2, result: null, centerMs: 0 };
  closeSync();
  stopLive({ notify: false });
  if (S.ws) {
    try {
      S.ws.close();
    } catch {}
  }
  S.ws = null;
  stopPings();
  if (S.scheduler) S.scheduler.stopAll();
  if (S.file) S.file.clear();
  if (S.role === 'host') {
    session.set('js.host', null);
    postNative({ type: 'host', room: null });
  }
  S.role = null;
  S.state = null;
  syncNativeSpeaker(); // the party is over here: this iPhone's own speaker stops too
  S.loadingId = null;
  S.loadError = null;
  if (S.wakeLock) S.wakeLock.release().catch(() => {});
  history.replaceState(null, '', '/');
  airBlend = 0;
  closeSheet();
  showScreen('home');
  renderHome();
}

function renderHome() {
  const saved = session.get('js.host', null);
  const btn = $('#resume-host-btn');
  btn.hidden = !saved;
  if (saved) btn.querySelector('b').textContent = saved.room;
}

// ------------------------------------------------------------------ Wiring

const codeInput = $('#code-input');
const otpCells = $$('[data-otp] .otp-cell');
// Phones get an automatic name (e.g. "iPhone 42"), remembered between visits.
const deviceName = local.get('js.name', '') || defaultName();
local.set('js.name', deviceName);

function paintOtp() {
  const v = codeInput.value;
  const focused = document.activeElement === codeInput;
  otpCells.forEach((c, i) => {
    c.textContent = v[i] || '';
    c.classList.toggle('filled', !!v[i]);
    c.classList.toggle('active', focused && i === v.length);
  });
}

const params = new URLSearchParams(location.search);
if (params.get('r')) {
  codeInput.value = params.get('r').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  $('#home .panel-title').textContent = 'Join the party';
}
paintOtp();

codeInput.addEventListener('input', () => {
  codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  paintOtp();
});
for (const ev of ['focus', 'blur', 'keyup', 'click']) codeInput.addEventListener(ev, paintOtp);

$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = codeInput.value.trim().toUpperCase();
  if (code.length !== 4) {
    toast('Enter the 4-letter code');
    codeInput.focus();
    return;
  }
  S.name = deviceName;
  startSession('listener', code);
});

$('#host-btn').addEventListener('click', () => {
  S.name = 'Host';
  startSession('host', null);
});

$('#resume-host-btn').addEventListener('click', () => {
  const saved = session.get('js.host', null);
  if (!saved) return;
  S.name = 'Host';
  startSession('host', saved.room, saved.hostKey);
});

// Settings sheet (host)
let sheetReturnFocus = null;
function openSheet() {
  sheetReturnFocus = document.activeElement;
  $('#delay-field').hidden = inIosApp || spotifyLive() || (S.tab !== 'live' && !(S.state && S.state.live.on));
  $('#settings').hidden = false;
  $('#settings-close').focus();
}
function closeSheet() {
  if ($('#settings').hidden) return;
  $('#settings').hidden = true;
  if (sheetReturnFocus && sheetReturnFocus.focus) sheetReturnFocus.focus();
}
$('#settings-btn').addEventListener('click', openSheet);
$('#settings-close').addEventListener('click', closeSheet);
$('#settings').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeSheet();
});

// Sync sheet (host and phones): Auto-sync, test clicks, timing by hand.
let syncReturnFocus = null;
function openSync() {
  syncReturnFocus = document.activeElement;
  for (const el of $$('#sync .host-only')) el.hidden = S.role !== 'host';
  $('#sync').hidden = false;
  renderSync();
  $('#sync-close').focus();
}
function closeSync() {
  if ($('#sync').hidden) return;
  $('#sync').hidden = true;
  if (syncReturnFocus && syncReturnFocus.focus) syncReturnFocus.focus();
}
$('#sync-btn').addEventListener('click', openSync);
$('#timing-btn').addEventListener('click', openSync);
$('#sync-close').addEventListener('click', closeSync);
$('#sync').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeSync();
});
$('#autosync-btn').addEventListener('click', startAutoSync);

for (const b of $$('[data-leave]')) {
  b.addEventListener('click', () => {
    if (S.role === 'host' && !confirm('End the party? Phones will stop getting music from this device.')) return;
    leave();
  });
}

for (const b of $$('.seg [data-tab]')) {
  b.addEventListener('click', () => {
    S.tab = b.dataset.tab;
    renderHost();
  });
}

$('#live-start').addEventListener('click', () => {
  if (!inIosApp) return startLive();
  // The app shows iOS's "Start Broadcast" sheet; its extension then joins
  // this party with the host key and starts sending the phone's sound.
  postNative({ type: 'broadcast', room: S.room, hostKey: S.hostKey, server: location.origin });
});
$('#spotify-start').addEventListener('click', () => {
  // This page plays the Spotify speaker too, so its sound must be unlocked by this tap.
  setupAudio();
  S.ctx.resume?.();
  if (S.capture) stopLive();
  send({ type: 'spotify', on: true });
});
$('#live-stop').addEventListener('click', () => {
  if (spotifyLive()) send({ type: 'spotify', on: false });
  else if (inIosApp) send({ type: 'live', on: false }); // the server tells the iPhone to stop
  else stopLive();
});

for (const input of $$('.file-input')) {
  input.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) uploadFile(f);
  });
}

$('#restart-btn').addEventListener('click', () => {
  if (!S.state || !S.state.track) return;
  S.ctx.resume?.();
  if (S.capture) stopLive();
  send({ type: 'play', offset: 0 });
});

$('#play-btn').addEventListener('click', () => {
  const st = S.state;
  if (!st || !st.track) return;
  S.ctx.resume?.();
  if (st.playback.playing && !st.live.on) {
    send({ type: 'pause' });
  } else {
    if (S.capture) stopLive();
    const atEnd = S.file.duration && st.playback.offset >= S.file.duration - 0.25;
    send({ type: 'play', offset: atEnd ? 0 : undefined });
  }
});

const seek = $('#seek');
seek.addEventListener('input', () => {
  S.seeking = true;
  $('#t-pos').textContent = fmtTime((seek.value / 1000) * S.file.duration);
  paintBar(seek.closest('[data-bar]'));
});
seek.addEventListener('change', () => {
  S.seeking = false;
  send({ type: 'seek', offset: (seek.value / 1000) * S.file.duration });
});

const delay = $('#delay');
delay.addEventListener('input', () => {
  $('#delay-val').textContent = fmtDelay(Number(delay.value));
  paintBar(delay.closest('[data-bar]'));
});
delay.addEventListener('change', () => send({ type: 'set', delay: Number(delay.value) }));

$('#beeps-btn').addEventListener('click', () => {
  S.ctx.resume?.();
  send({ type: 'beeps' });
});

$('#local-toggle').addEventListener('change', (e) => setPlayLocal(e.target.checked));
$('#host-speak').addEventListener('change', (e) => {
  S.hostSpeak = e.target.checked;
  local.set('js.hostSpeak2', S.hostSpeak);
  if (!S.hostSpeak) S.hostSpeakStatus = 'off';
  syncNativeSpeaker();
  renderHost();
});
$('#loud-toggle').addEventListener('change', (e) => send({ type: 'set', loud: e.target.checked }));

// Timing by hand: the same slider on the host and on phones.
const nudgeUis = [];
function paintNudge(v) {
  for (const ui of nudgeUis) {
    ui.input.value = v;
    ui.val.textContent = `${v > 0 ? '+' : ''}${Math.round(v)} ms`;
    paintBar(ui.bar);
  }
}
const tpl = $('#nudge-tpl');
for (const slot of $$('[data-nudge]')) {
  slot.append(tpl.content.cloneNode(true));
  const ui = { input: slot.querySelector('.nudge'), val: slot.querySelector('.nudge-val'), bar: slot.querySelector('[data-bar]') };
  nudgeUis.push(ui);
  ui.input.addEventListener('input', () => {
    const v = Number(ui.input.value);
    if (S.scheduler) S.scheduler.nudgeMs = v;
    local.set('js.nudge', v);
    paintNudge(v);
  });
  ui.input.addEventListener('change', () => {
    retime();
    sendStatus();
  });
}
paintNudge(local.get('js.nudge', 0));
for (const bar of $$('[data-bar]')) paintBar(bar);

$('#resume-btn').addEventListener('click', () => {
  if (!S.ctx) return;
  setupAudio();
  S.ctx.resume?.().then(() => ($('#resume').hidden = true));
});

$('#copy-link').addEventListener('click', async () => {
  if (!S.inviteLink) return;
  if (canShare()) {
    try {
      await navigator.share({ title: 'Join my Joint Speaker party', text: `Party code ${S.room}`, url: S.inviteLink });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(S.inviteLink);
    toast('Link copied');
  } catch {
    toast(S.inviteLink, 8000);
  }
});

$('#qr-open').addEventListener('click', openBigQr);
$('#show-room').addEventListener('click', openBigQr);
$('#bigqr-close').addEventListener('click', closeBigQr);
$('#bigqr').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeBigQr();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeBigQr();
    closeSheet();
    closeSync();
  }
});

// A party started without a click (from the launcher) has its sound off until
// the first click anywhere — browsers require that.
document.addEventListener('pointerdown', () => {
  if (S.ctx && S.ctx.state !== 'running' && !hostQuiet()) setupAudio();
}, true);

if (inIosApp) {
  $('#live-start').textContent = 'Start streaming';
  streamHint = 'Then play music in Spotify. Every other phone plays it right after this one.';
}
$('#wifi-hint').hidden = !onLan;
renderHome();

// Opened by "Start Joint Speaker" on the Mac: go straight into a new party.
if (params.has('host')) {
  S.name = 'Host';
  startSession('host', null);
}
