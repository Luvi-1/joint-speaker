import {
  Clock,
  Scheduler,
  LiveReceiver,
  FilePlayer,
  packLive,
  unlockAudio,
  resumeAudio,
  releaseAudio,
  decodeAudio,
} from './audio.js';
import { GlyphField } from './glyphs.js';
import { LiveMediaTrack } from './live-media-track.js';
import { RealtimeGuest } from './realtime-audio.js';

// ------------------------------------------------------------------ Pure helpers

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function clampNudge(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  // Whole ms: auto-tune sets exact values, the slider itself still steps by 5.
  return Math.max(-300, Math.min(300, Math.round(n) || 0));
}

export function roomFromSearch(search) {
  const params = new URLSearchParams(search || '');
  const raw = params.get('r') || params.get('room') || params.get('code') || '';
  return raw.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
}

export function normalizeRoomCode(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text) || /[?&](?:r|room|code)=/i.test(text)) {
    try {
      const u = new URL(text, 'http://local');
      const fromQuery = roomFromSearch(u.search);
      if (fromQuery) return fromQuery;
    } catch {}
  }
  return text.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
}

export function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

export function pickInviteBase(origin, hostname, lanUrls = []) {
  if (!isLocalHostname(hostname)) return { base: origin, isLocalFallback: false };
  const valid = (Array.isArray(lanUrls) ? lanUrls : []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  const nonLinkLocal = valid.filter((u) => !/:\/\/169\.254\./.test(u));
  const pool = nonLinkLocal.length ? nonLinkLocal : valid;
  const preferred =
    pool.find((u) => /:\/\/192\.168\./.test(u)) ||
    pool.find((u) => /:\/\/10\./.test(u)) ||
    pool.find((u) => /:\/\/172\.(1[6-9]|2\d|3[01])\./.test(u)) ||
    pool[0];
  if (preferred) return { base: preferred.replace(/\/+$/, ''), isLocalFallback: false };
  return { base: origin, isLocalFallback: true };
}

function hashHue(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % 360;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function fmtDelay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '0 ms';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2).replace(/\.?0+$/, '')} s`;
}

function fmtDelayAria(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '0 milliseconds';
  if (n < 1000) return `${Math.round(n)} milliseconds`;
  return `${(n / 1000).toFixed(2).replace(/\.?0+$/, '')} seconds`;
}

// ------------------------------------------------------------------ Browser app

if (typeof document !== 'undefined') {
  initApp();
}

export function initApp() {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const appEvents = new AbortController();
  const appSig = { signal: appEvents.signal };

  function storage(area) {
    const fallback = new Map();
    return {
      get(k, d) {
        try {
          const store = window[area];
          if (store) {
            const v = store.getItem(k);
            if (v !== null) return JSON.parse(v);
          }
        } catch {}
        return fallback.has(k) ? fallback.get(k) : d;
      },
      set(k, v) {
        if (v === undefined || v === null) fallback.delete(k);
        else fallback.set(k, v);
        try {
          const store = window[area];
          if (!store) return;
          if (v === undefined || v === null) store.removeItem(k);
          else store.setItem(k, JSON.stringify(v));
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
    const ua = navigator.userAgent || '';
    const isIpad = /iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1);
    const kind = /iPhone/.test(ua) ? 'iPhone' : isIpad ? 'iPad' : /Android/.test(ua) ? 'Android'
      : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'PC' : 'Phone';
    return `${kind} ${Math.floor(10 + Math.random() * 90)}`;
  }

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = motionQuery.matches;

  // Only Chromium browsers (Chrome, Edge, Brave, Arc…) on a desktop computer in a
  // secure context can share a tab *with its sound*.
  const ua = navigator.userAgent || '';
  const isTouchTablet = /Mac/.test(ua) && navigator.maxTouchPoints > 1;
  const isMobile = /Android|iPhone|iPad/.test(ua) || isTouchTablet;
  const isChromium = /Chrome\/|Chromium\/|Edg\//.test(ua) && !/CriOS\/|EdgiOS\//.test(ua);
  const hasDisplayMedia = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  const canShareTab = hasDisplayMedia && !isMobile && isChromium;
  const needsLocalhostForTabShare = !hasDisplayMedia && !window.isSecureContext && !isMobile && isChromium;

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
    if (!s && !islandStatus) return;
    islandStatus = s;
    paintIsland();
  }

  function announce(msg) {
    const el = $('#announcer');
    if (!el) return;
    // Clear then set on next microtask if identical so screen readers re-announce repeated toasts.
    if (el.textContent === msg) el.textContent = '';
    queueMicrotask(() => {
      el.textContent = msg;
    });
  }

  function toast(msg, ms = 4200) {
    toastMsg = msg;
    announce(msg);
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
    everWelcomed: false,
    reconnectTimer: null,
    reconnectAttempts: 0,

    ctx: null,
    out: null,
    analyser: null,
    clock: new Clock(),
    scheduler: null,
    live: null,
    rtc: null,
    mediaTrack: null,
    file: null,

    state: null,
    members: [],
    loadingId: null,
    loadPct: 0,
    loadError: null,
    loadAbort: null,
    loadRetryTimer: null,

    tab: canShareTab ? 'live' : 'file',
    playLocal: true,
    startingLive: false,
    capture: null,
    workletReady: false,
    playbackWorkletReady: false,
    playbackWorkletLoading: false,
    playbackWorkletNode: null,
    upload: null,
    seeking: false,
    seekLockUntil: 0,
    stopSentFor: null,
    pendingCheck: null,
    checkUntil: 0,

    pingTimer: null,
    inviteLink: null,
    inviteLocalFallback: false,
    wakeLock: null,
    wakeLockPending: false,
  };
  local.set('js.clientId', S.clientId);
  window.__jointSpeaker = S; // handy for debugging from the console

  // ---------------------------------------------------- Living mesh gradient

  const NAMED_PALETTES = {
    electric: ['#0A3BFF', '#5BE3FF', '#8A3FFC', '#1238E8'],
    ember: ['#FF1F5A', '#FFB03D', '#8E1FB8', '#E8174F'],
    violet: ['#7B2FF7', '#FF5FD2', '#1B4BFF', '#5A2BE0'],
    bloom: ['#FF2E88', '#6FA0FF', '#FFC2E0', '#E0367F'],
  };
  const PALETTES = [NAMED_PALETTES.electric, NAMED_PALETTES.ember, NAMED_PALETTES.violet, NAMED_PALETTES.bloom];
  const PALETTE_SECONDS = 20;
  let paletteIdx = -1;
  let glyphTick = -1;
  const GLYPH_PALETTES = [
    ['#FFFFFF', '#FF4FB8', '#C77DFF', '#5CF2FF'],
    ['#FFFFFF', '#FFF1F8', '#5CF2FF', '#FFE45C'],
    ['#FFFFFF', '#FF9BE6', '#5CF2FF', '#FFE45C'],
    ['#FFFFFF', '#FFFFFF', '#5CF2FF', '#B6FF5C'],
  ].map((colors) => colors.map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))));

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
      glyphs: new GlyphField(el),
    };
  });

  function placeBlobs(m, t, energy, speed) {
    m.blobs.forEach((b, i) => {
      const k = i + 1;
      const x = 32 * Math.sin(t * 0.21 * speed * k + i * 1.7);
      const y = 28 * Math.cos(t * 0.17 * speed * (k + 0.3) + i * 2.3);
      const s = 1 + 0.18 * Math.sin(t * 0.29 + i * 1.1) + energy * 0.12;
      b.style.transform = `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${s.toFixed(3)})`;
    });
  }

  const card3d = $('#card3d');
  let airBlend = 0; // 0 = resting pose, 1 = swaying with the music

  function resetRestPose() {
    for (const m of meshes) placeBlobs(m, 7 + m.phase, 0, 1);
    card3d.style.setProperty('--ry', '-18deg');
    card3d.style.setProperty('--rx', '6deg');
    card3d.style.setProperty('--sc', '0.92');
  }
  resetRestPose();

  const onMotionChange = (e) => {
    reducedMotion = e.matches;
    paletteIdx = -1;
    glyphTick = -1;
    if (reducedMotion) {
      airBlend = 0;
      resetRestPose();
      setPalette(0);
      drawGlyphs(0, 0);
    }
  };
  motionQuery.addEventListener?.('change', onMotionChange);

  function sharedSeconds() {
    return (S.clock.synced ? S.clock.now() : Date.now()) / 1000;
  }

  function setPalette(t) {
    const safeT = Math.max(0, t);
    const idx = Math.floor(safeT / PALETTE_SECONDS) % PALETTES.length;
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

  function drawGlyphs(t, energy) {
    if (document.hidden) return;
    const effectiveT = reducedMotion ? 0 : Math.max(0, t);
    const tick = Math.floor(effectiveT * 12);
    const anyDirty = meshes.some((m) => m.glyphs.dirty);
    if (tick === glyphTick && !anyDirty) return;
    glyphTick = tick;
    const current = Math.floor(effectiveT / PALETTE_SECONDS) % GLYPH_PALETTES.length;
    const previous = (current + GLYPH_PALETTES.length - 1) % GLYPH_PALETTES.length;
    const blend = reducedMotion ? 1 : Math.min(1, (effectiveT % PALETTE_SECONDS) / 3);
    const colors = GLYPH_PALETTES[current].map((rgb, i) => {
      const color = rgb.map((value, channel) => {
        const prior = GLYPH_PALETTES[previous][i][channel];
        return Math.round(prior + blend * (value - prior));
      });
      return `rgb(${color.join(', ')})`;
    });
    const listening = S.role === 'listener';
    for (const m of meshes) {
      if (m.ambient ? listening : m.el.offsetParent) {
        m.glyphs.update(effectiveT + m.phase * 7, reducedMotion ? 0 : energy, colors);
      }
    }
  }

  // --------------------------------------------------------------------- Audio

  function schedulePendingCheck() {
    const check = S.pendingCheck;
    if (!check || !S.scheduler || !S.clock.synced || S.ctx?.state !== 'running') return;
    if (S.role === 'host' && !S.playLocal) {
      S.pendingCheck = null;
      return;
    }
    S.pendingCheck = null;
    const lastBeepAt = check.at + (check.count - 1) * check.interval;
    if (S.clock.now() <= lastBeepAt) {
      S.scheduler.beeps(check.at, check.count, check.interval);
    }
  }

  async function attachPlaybackWorklet(ctx, dest, live) {
    if (!ctx?.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function' || typeof AudioWorkletNode !== 'function') {
      return;
    }
    if (S.playbackWorkletNode || S.playbackWorkletLoading) return;
    S.playbackWorkletLoading = true;
    try {
      if (!S.playbackWorkletReady) {
        await ctx.audioWorklet.addModule('/playback-worklet.js');
        S.playbackWorkletReady = true;
      }
      if (destroyed || S.leaving || S.ctx !== ctx || S.live !== live || S.playbackWorkletNode) return;
      const node = new AudioWorkletNode(ctx, 'playback-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(dest);
      S.playbackWorkletNode = node;
      live.attachWorklet?.(node);
    } catch {
      // Non-fatal in mock/legacy browsers: LiveReceiver falls back to Scheduler nodes.
    } finally {
      S.playbackWorkletLoading = false;
    }
  }

  /** Call synchronously inside a click/tap handler whenever possible. */
  function setupAudio() {
    if (S.ctx) {
      resumeAudio(S.ctx).catch(() => {});
      if (S.live && !S.playbackWorkletNode) {
        attachPlaybackWorklet(S.ctx, S.out, S.live);
      }
      return;
    }
    let ctx;
    try {
      ctx = unlockAudio();
    } catch {
      return;
    }
    const out = ctx.createGain();
    out.gain.value = S.role === 'host' && !S.playLocal ? 0 : 1;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.5;
    out.connect(analyser);
    analyser.connect(ctx.destination);
    S.ctx = ctx;
    S.out = out;
    S.analyser = analyser;
    S.scheduler = new Scheduler(ctx, S.clock, out);
    S.scheduler.nudgeMs = clampNudge(local.get('js.nudge', 0));
    S.live = new LiveReceiver(S.scheduler);
    S.live.onFeedback = sendStatus;
    S.file = new FilePlayer(S.scheduler, S.clock);
    attachPlaybackWorklet(ctx, out, S.live);
    ctx.addEventListener('statechange', () => {
      if (!S.role) return;
      S.live.reset();
      S.file.stop();
      if (ctx.state === 'running') {
        S.scheduler.map = null;
        S.scheduler.updateMap();
        const st = S.state;
        if (st?.track && !st.live.on && S.file.trackId === st.track.id) S.file.apply(st.playback);
        schedulePendingCheck();
      }
      render();
      sendStatus();
    });
  }

  async function keepAwake() {
    if (!('wakeLock' in navigator) || S.wakeLock || S.wakeLockPending || document.visibilityState !== 'visible' || !S.role) return;
    S.wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!S.role || S.leaving || document.visibilityState !== 'visible') {
        lock.release().catch(() => {});
        return;
      }
      S.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (S.wakeLock === lock) S.wakeLock = null;
      });
    } catch {
      // Browser may decline wake lock on low battery or non-HTTPS LAN origins.
    } finally {
      S.wakeLockPending = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    glyphTick = -1;
    if (!S.role || S.leaving) return;
    keepAwake();
    if (S.ctx && S.ctx.state !== 'running') {
      resumeAudio(S.ctx).catch(() => {});
    }
    if (!S.ws || S.ws.readyState >= WebSocket.CLOSING) {
      reconnectNow();
    } else if (S.connected) {
      // Re-run a quick clock burst after wake in case the monotonic clock paused during sleep.
      startPings();
    }
  }, appSig);

  window.addEventListener('online', () => {
    if (S.role && !S.leaving && (!S.ws || S.ws.readyState >= WebSocket.CLOSING)) {
      reconnectNow();
    }
  }, appSig);

  // ------------------------------------------------------------------- Network

  function send(msg) {
    if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(msg));
  }

  function clearReconnectTimer() {
    clearTimeout(S.reconnectTimer);
    S.reconnectTimer = null;
  }

  function reconnectNow() {
    clearReconnectTimer();
    if (!S.role || S.leaving) return;
    if (S.ws) {
      const old = S.ws;
      S.ws = null;
      try {
        old.close();
      } catch {}
    }
    connect();
  }

  function connect() {
    clearReconnectTimer();
    if (!S.role || S.leaving) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    S.ws = ws;

    ws.onopen = () => {
      if (S.ws !== ws) return;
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
      if (S.ws !== ws) return;
      if (typeof e.data !== 'string') {
        const bytes = e.data instanceof ArrayBuffer
          ? new Uint8Array(e.data)
          : ArrayBuffer.isView(e.data)
            ? new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)
            : null;
        if (!bytes || !bytes.byteLength) return;
        const rtcReceiving = !!(S.rtc && !S.rtc.closed && (S.rtc.receiving ?? (S.rtc.active && S.rtc.channel?.readyState === 'open')));
        if (S.role === 'listener' && S.live && (S.live.single || S.clock.synced) &&
            S.state?.live.on && !rtcReceiving && !S.mediaTrack?.active) {
          if (bytes[0] === 2 && typeof S.live.handleWsOpus === 'function') {
            Promise.resolve(S.live.handleWsOpus(e.data)).then((fb) => {
              if (fb) sendStatus();
            }).catch(() => {});
          } else if (bytes[0] === 1) {
            if (S.live.handle(e.data)) sendStatus();
          }
        }
        return;
      }
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m && typeof m === 'object') onMessage(m);
    };
    ws.onclose = (e) => {
      if (S.ws !== ws) return;
      S.mediaTrack?.close(false);
      S.mediaTrack = null;
      S.rtc?.close(false);
      S.rtc = null;
      stopPings();
      setConnected(false);
      if (S.leaving) return;
      if (e.code === 4000 || e.code === 4001) {
        leave();
        toast(e.code === 4000 ? 'This speaker is open in another tab.' : 'The host ended the party.');
        return;
      }
      if (document.body.dataset.screen === 'home') {
        setJoinHelp('Can’t reach the relay. Check your Wi-Fi — retrying…');
      } else {
        render();
      }
      scheduleReconnect(ws);
    };
  }

  function scheduleReconnect(closedWs = S.ws) {
    clearReconnectTimer();
    const delayMs = Math.min(4000, Math.round(900 * Math.pow(1.45, S.reconnectAttempts++)));
    S.reconnectTimer = setTimeout(() => {
      S.reconnectTimer = null;
      if (S.ws === closedWs && !S.leaving && S.role) connect();
    }, delayMs);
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
        S.pingTimer = setInterval(ping, 1500);
      }
    }, 120);
  }

  function stopPings() {
    clearInterval(S.pingTimer);
    S.pingTimer = null;
  }

  function sendStatus() {
    if (!S.role || !S.connected) return;
    const playout = S.live?.lastPlayout;
    const packetAge = playout && S.clock.synced && Math.abs(S.ctx.currentTime - playout.start) < 0.5
      ? Math.round(S.scheduler.ctxToServer(playout.start) - playout.captureMs) : null;
    send({
      type: 'status',
      name: S.name,
      audio: S.role === 'host' && !S.playLocal ? 'muted' : S.ctx?.state === 'running' ? 'ready' : 'paused',
      rtt: S.clock.rtt,
      ready: S.file ? S.file.trackId : null,
      nudge: S.scheduler ? S.scheduler.nudgeMs : 0,
      phoneStart: S.state?.live.startedAt,
      phoneLead: S.live?.phone ? S.live.requiredLead() : null,
      ...(S.mediaTrack?.packetMode || (!S.mediaTrack?.active && S.live?.single && S.state?.live.on) ? {
        transport: S.mediaTrack?.packetMode ? 'rtc-packets' : 'ws-opus',
        receiveBufferMs: Math.round(S.live.singleLead * 1000),
        captureToScheduleMs: packetAge,
        renderDrops: S.scheduler.stats.drops,
      } : S.mediaTrack?.active ? {
        transport: 'rtp-opus',
        receiveBufferMs: S.mediaTrack.bufferMs,
        captureToTrackMs: S.mediaTrack.captureToTrackMs(S.clock),
        packetsLost: S.mediaTrack.lastStats?.packetsLost,
        concealedSamples: S.mediaTrack.lastStats?.concealedSamples,
      } : {}),
    });
  }
  const statusTimer = setInterval(sendStatus, 1000);

  function onMessage(m) {
    switch (m.type) {
      case 'pong':
        S.clock.addSample(m.t0, m.ts);
        schedulePendingCheck();
        break;
      case 'welcome': {
        const previousRoom = S.room;
        const wasWelcomed = S.everWelcomed;
        S.reconnectAttempts = 0;
        S.everWelcomed = true;
        S.role = m.role;
        S.room = m.room;
        if (m.role === 'host') {
          const roomReplaced = previousRoom && previousRoom !== m.room;
          if (roomReplaced) {
            abortUpload();
            S.members = [];
            renderMembers();
          }
          S.hostKey = m.hostKey;
          session.set('js.host', { room: m.room, hostKey: m.hostKey });
          history.replaceState(null, '', '/');
          if (roomReplaced) {
            toast(`Started new party ${m.room}`);
          }
        } else {
          history.replaceState(null, '', `/?r=${m.room}`);
        }
        setConnected(true);
        showScreen(m.role === 'host' ? 'host' : 'listen');
        updateTitle();
        if (m.role === 'host') setupInvite();
        applyState(m.state);
        if (m.role === 'host' && S.capture) {
          S.capture.t = null;
          if (!m.state.live.on) send({ type: 'live', on: true });
        } else if (!wasWelcomed && m.role === 'listener' && S.ctx && S.ctx.state !== 'running') {
          resumeAudio(S.ctx).catch(() => {});
        }
        sendStatus();
        keepAwake();
        break;
      }
      case 'state':
        S.seekLockUntil = 0;
        applyState(m.state);
        break;
      case 'audio-track-clock':
        if (S.mediaTrack?.session === m.session) S.mediaTrack.anchor = m;
        break;
      case 'audio-track-offer': {
        const track = S.mediaTrack;
        track?.offer(m).catch(() => track.close());
        break;
      }
      case 'rtc-answer':
        S.rtc?.answer(m).catch(() => {
          if (S.rtc?.startedAt === m.startedAt) S.rtc.close();
        });
        break;
      case 'members':
        S.members = m.members || [];
        renderMembers();
        renderHost();
        break;
      case 'nudge':
        // The host's auto-tune measured this phone's speaker and sent a new Timing.
        if (Number.isFinite(m.nudge)) {
          applyNudgeValue(m.nudge, true);
          toast(`Timing auto-tuned to ${m.nudge > 0 ? '+' : ''}${clampNudge(m.nudge)} ms`);
        }
        break;
      case 'beeps':
        S.checkUntil = performance.now() + (S.clock.synced ? Math.max(0, m.at - S.clock.now()) : 300)
          + (m.count - 1) * m.interval + 100;
        if (S.role === 'host' && !S.playLocal) {
          toast(S.state?.speakers > 1 ? 'Sound check · Playing on guest phones' : 'Turn on “Play here too” or invite a phone first');
          renderHost();
          break;
        }
        if (S.scheduler) {
          if (S.ctx && S.ctx.state !== 'running') {
            S.pendingCheck = m;
            resumeAudio(S.ctx).catch(() => {});
            toast('Tap Resume sound to hear the sound check');
            render();
            break;
          }
          if (S.clock.synced) S.scheduler.beeps(m.at, m.count, m.interval);
          else S.pendingCheck = m;
        }
        toast('Sound check · Listen for the clicks');
        render();
        break;
      case 'ended':
        leave();
        toast('The host ended the party.');
        break;
      case 'error':
        if (m.code === 'no-room') {
          const hadJoined = S.everWelcomed;
          const attemptedCode = S.room || codeInput.value;
          leave();
          if (attemptedCode && !codeInput.value) {
            codeInput.value = normalizeRoomCode(attemptedCode);
            paintOtp();
          }
          if (hadJoined) {
            toast('That party ended.');
          } else {
            showCodeError('No party with that code. Check the four letters with your host.');
          }
          return;
        }
        if (!S.everWelcomed) {
          leave({ forgetHost: false });
        }
        toast(m.message || 'Something went wrong.');
        break;
    }
  }

  function samePlayback(a, b) {
    return a && b && a.playing === b.playing && a.startAt === b.startAt && a.offset === b.offset && a.pauseAt === b.pauseAt;
  }

  function syncRealtimeGuest(st) {
    const eligible = S.role === 'listener' && !!st.live.rtc && !!st.live.on &&
      !!st.hostOnline && st.speakers >= 2 && typeof RTCPeerConnection !== 'undefined';
    if (S.rtc && (!eligible || S.rtc.startedAt !== st.live.startedAt)) {
      S.rtc.close();
      S.rtc = null;
    }
    if (eligible && !S.rtc) {
      try {
        const rtc = new RealtimeGuest(S.live, send, st.live.startedAt, {
          onFeedback: sendStatus,
          ...window.__jointSpeakerRtcOptions,
        });
        S.rtc = rtc;
        rtc.offer().catch(() => rtc.close());
      } catch {}
    }
    S.rtc?.setActive(st.live.transport === 'opus');
  }

  function abortTrackLoad() {
    clearTimeout(S.loadRetryTimer);
    S.loadRetryTimer = null;
    if (S.loadAbort) {
      S.loadAbort.abort();
      S.loadAbort = null;
    }
    S.loadingId = null;
    S.loadPct = 0;
  }

  function applyState(st) {
    const prev = S.state;
    S.state = st;
    if (!prev && S.role === 'host' && st.track && !st.live.on) S.tab = 'file';
    if (!S.scheduler) return render();

    S.live.delay = st.delay;
    S.live.phone = st.live.source === 'iphone';
    S.live.ramp = S.live.phone ? st.live.ramp : null;
    const single = S.live.phone && st.hostOnline && st.speakers === 2;
    const scheduleChanged = single !== S.live.single ||
      prev?.live.transport !== st.live.transport ||
      prev?.live.direct !== st.live.direct;
    S.live.single = single;
    const liveOn = st.live.on;
    const wasLive = !!(prev && prev.live.on);

    if (liveOn && (!wasLive || scheduleChanged || prev.live.startedAt !== st.live.startedAt)) {
      S.file.stop();
      S.scheduler.stopAll();
      S.live.reset();
    } else if (!liveOn && wasLive) {
      S.scheduler.stopAll();
      S.live.reset();
    } else if (liveOn && !S.live.phone && prev.delay !== st.delay) {
      S.scheduler.stopAll();
      S.live.reset();
    }
    if (S.role === 'listener' && liveOn && st.live.transport === 'ws-opus' && (!wasLive || scheduleChanged)) {
      S.live.prepareWsOpus().catch(() => {});
    }
    const useTrack = S.role === 'listener' && liveOn && single && st.live.audioTrack && !S.scheduler.nudgeMs &&
      typeof RTCPeerConnection !== 'undefined' && typeof S.ctx?.createMediaStreamSource === 'function';
    if (S.mediaTrack && (!useTrack || S.mediaTrack.startedAt !== st.live.startedAt)) {
      S.mediaTrack.close();
      S.mediaTrack = null;
    }
    if (useTrack && !S.mediaTrack) {
      S.mediaTrack = new LiveMediaTrack(st.live.startedAt, S.ctx, S.out, send, () => {
        S.scheduler.stopAll();
        S.live.reset();
      }, S.live);
    }
    syncRealtimeGuest(st);

    const track = st.track;
    if (!track) {
      abortTrackLoad();
      if (S.file.trackId) S.file.clear();
      S.loadError = null;
      S.seeking = false;
      S.seekLockUntil = 0;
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

  async function loadTrack(track, attempt = 0) {
    abortTrackLoad();
    const abort = new AbortController();
    S.loadAbort = abort;
    S.loadingId = track.id;
    S.loadPct = 0;
    S.loadError = null;
    S.seeking = false;
    S.seekLockUntil = 0;
    S.file.clear();
    render();
    sendStatus();
    let decodeStage = false;
    try {
      const res = await fetch(track.url, { signal: abort.signal });
      if (!res.ok) {
        const err = new Error(`Download failed (${res.status})`);
        if (res.status === 404) err.noRetry = true;
        throw err;
      }
      const total = Number(res.headers.get('Content-Length')) || 0;
      let bytes;
      if (res.body && res.body.getReader && total) {
        const reader = res.body.getReader();
        const parts = [];
        let got = 0;
        let lastPaint = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
          got += value.length;
          S.loadPct = Math.min(1, got / total);
          if (S.loadingId !== track.id || abort.signal.aborted) return;
          const nowTs = performance.now();
          if (nowTs - lastPaint > 50 || S.loadPct >= 1) {
            lastPaint = nowTs;
            render();
          }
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
      if (S.loadingId !== track.id || abort.signal.aborted) return;
      S.loadPct = 1;
      render();
      decodeStage = true;
      const buf = await decodeAudio(S.ctx, bytes);
      if (S.loadingId !== track.id || abort.signal.aborted) return;
      S.loadingId = null;
      S.loadAbort = null;
      S.file.setBuffer(track.id, buf);
      const st = S.state;
      if (st && !st.live.on && st.track && st.track.id === track.id) S.file.apply(st.playback);
    } catch (err) {
      if (abort.signal.aborted || err?.name === 'AbortError' || S.loadingId !== track.id) return;
      S.loadAbort = null;
      if (!decodeStage && !err?.noRetry && attempt < 1 && S.state?.track?.id === track.id && !S.leaving) {
        S.loadingId = null;
        S.loadError = 'Download interrupted — retrying…';
        render();
        S.loadRetryTimer = setTimeout(() => {
          S.loadRetryTimer = null;
          if (!S.leaving && S.state?.track?.id === track.id) loadTrack(track, attempt + 1);
        }, 1200);
        return;
      }
      S.loadingId = null;
      S.loadError = decodeStage
        ? 'Can’t decode this audio format. Try MP3 or M4A.'
        : 'Couldn’t download song. Check Wi-Fi.';
    }
    render();
    sendStatus();
  }

  // ----------------------------------------------------------------- Screens

  function updateTitle() {
    if (!S.role || !S.room) {
      document.title = 'Joint Speaker';
      return;
    }
    document.title = S.role === 'host'
      ? `Party ${S.room} · Host — Joint Speaker`
      : `Party ${S.room} — Joint Speaker`;
  }

  function showScreen(name) {
    for (const id of ['home', 'host', 'listen']) $(`#${id}`).hidden = id !== name;
    document.body.dataset.screen = name;
    document.body.classList.remove('on-air');
    glyphTick = -1;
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
    if (!wrapper) return;
    const input = wrapper.querySelector('input');
    const min = Number(input.min);
    const max = Number(input.max);
    const span = max - min || 1;
    const clamped = Math.min(max, Math.max(min, Number(input.value) || 0));
    const p = ((clamped - min) / span) * 100;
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

  function paintHostScrubber(pos, dur) {
    const clamped = Math.max(0, Math.min(pos, dur || 0));
    $('#t-pos').textContent = fmtTime(clamped);
    const seekEl = $('#seek');
    seekEl.value = dur ? Math.round((clamped / dur) * 1000) : 0;
    seekEl.setAttribute('aria-valuetext', dur ? `${fmtTime(clamped)} of ${fmtTime(dur)}` : '0:00');
    paintBar(seekEl.closest('[data-bar]'));
  }

  function renderHost() {
    const st = S.state;
    if (!st) return;
    $('#host-code').textContent = st.room;
    $('#host-code').setAttribute('aria-label', `Party code ${st.room.split('').join(' ')}`);

    const pausedGuests = S.members.filter((m) => !m.host && m.audio === 'paused').length;
    const subText = !S.connected
      ? 'Reconnecting…'
      : plural(st.speakers, 'speaker') + ' connected' + (pausedGuests ? ` · ${pausedGuests} paused` : '');
    $('#host-sub').textContent = subText;

    // Stream / Song
    for (const b of $$('.seg [data-tab]')) {
      const selected = b.dataset.tab === S.tab;
      b.setAttribute('aria-selected', String(selected));
      b.tabIndex = selected ? 0 : -1;
    }
    $('#tab-live').hidden = S.tab !== 'live';
    $('#tab-file').hidden = S.tab !== 'file';
    const playingFile = st.track && st.playback.playing && !st.live.on;

    // Stream
    const sharing = !!S.capture;
    $('#live-idle').hidden = sharing;
    $('#live-on').hidden = !sharing;
    $('#stream-actions').hidden = !canShareTab;
    $('#stream-hint').hidden = !canShareTab;
    const unsupportedEl = $('#live-unsupported');
    unsupportedEl.hidden = canShareTab;
    if (!canShareTab) {
      const portSuffix = location.port ? `:${location.port}` : '';
      unsupportedEl.textContent = needsLocalhostForTabShare
        ? `To share tab audio over HTTP, open http://localhost${portSuffix} in this browser.`
        : 'To share a tab, open this page in Chrome on a computer. You can play a song file here.';
    }
    const startBtn = $('#live-start');
    startBtn.disabled = S.startingLive;
    startBtn.textContent = S.startingLive ? 'Choose a tab…' : 'Share a tab';

    // Song file
    $('#upload-box').hidden = !S.upload;
    if (S.upload) {
      const pct = Math.round(S.upload.pct * 100);
      $('#upload-name').textContent = S.upload.name;
      $('#upload-meter').style.width = `${pct}%`;
      $('#upload-progress')?.setAttribute('aria-valuenow', String(pct));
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
      const readyEl = $('#track-ready');
      readyEl.textContent = readyText;
      readyEl.classList.toggle('error', !!S.loadError && !st.live.on);

      const pb = $('#play-btn');
      pb.classList.toggle('playing', !!playingFile);
      pb.setAttribute('aria-label', playingFile ? 'Pause' : 'Play');
      const readyToControl = !!(S.file && S.file.buffer);
      pb.disabled = !readyToControl;
      $('#restart-btn').disabled = !readyToControl;
      $('#t-dur').textContent = fmtTime(S.file ? S.file.duration : 0);
      $('#seek').disabled = !readyToControl;
      if (readyToControl && !S.seeking && performance.now() >= S.seekLockUntil) {
        paintHostScrubber(S.file.positionAt(S.clock.now()), S.file.duration);
      }
    }

    // Settings
    $('#delay-field').hidden = S.tab !== 'live' && !st.live.on;
    const delayEl = $('#delay');
    if (document.activeElement !== delayEl) {
      delayEl.value = st.delay;
      $('#delay-val').textContent = fmtDelay(st.delay);
      delayEl.setAttribute('aria-valuetext', fmtDelayAria(st.delay));
      paintBar(delayEl.closest('[data-bar]'));
    }
    $('#local-toggle').checked = S.playLocal;
    $('#host [data-leave]').textContent = S.connected ? 'End party' : 'Leave device';
  }

  // Speakers shown as a small stack of coloured dots next to the count.
  function renderMembers() {
    const dots = $('#speaker-dots');
    const list = [...S.members].sort((a, b) => Number(b.host) - Number(a.host));
    dots.textContent = '';
    for (const m of list.slice(0, 6)) {
      const i = document.createElement('i');
      i.style.setProperty('--h', 210 + (hashHue(m.name || m.id || '') % 130));
      dots.append(i);
    }
    const names = $('#speaker-names');
    const rows = list.map((m) => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = m.host ? 'This device (host)' : m.name || 'Phone';
      const status = document.createElement('small');
      const isPaused = m.audio === 'paused';
      status.classList.toggle('warn', isPaused);
      let label;
      if (isPaused) label = 'Sound paused';
      else if (m.audio === 'muted') label = 'Muted';
      else if (S.state?.track && !S.state.live.on) {
        label = m.ready === S.state.track.id ? 'Song ready' : 'Loading song';
      } else {
        label = 'Connected';
      }
      if (!isPaused && m.audio !== 'muted' && !m.host && typeof m.rtt === 'number') {
        label += ` · ${m.rtt} ms`;
      }
      status.textContent = label;
      row.append(name, status);
      return row;
    });
    names.replaceChildren(...rows);
  }

  function paintListenerSongProgress(st) {
    const dur = S.file.duration;
    const pos = Math.max(0, Math.min(S.file.positionAt(S.clock.now()), dur));
    $('#np-fill').style.width = `${dur ? (pos / dur) * 100 : 0}%`;
    $('#card-big').textContent = fmtTime(pos);
    $('#np-dur').textContent = `-${fmtTime(Math.max(0, dur - pos))}`;
  }

  // The listener's card: tiny label on top, one big thin thing in the middle.
  function renderListener() {
    const st = S.state;
    if (!st) return;
    let top = `Party ${st.room}`;
    let big = st.room;
    let foot = 'Waiting for music';
    let right = plural(st.speakers, 'speaker');
    const hasSong = !!(st.track && !st.live.on);
    const hostGoneIdle = !st.hostOnline && !st.live.on && !(st.playback.playing && st.track);

    if (!S.connected) {
      foot = 'Reconnecting…';
      right = '';
    } else if (hostGoneIdle) {
      big = '—';
      foot = 'Host left';
      right = '';
    } else if (st.live.on) {
      big = 'Live';
      const isOpus = st.live.transport === 'opus' || st.live.transport === 'ws-opus';
      if (st.live.direct) {
        foot = 'Direct from iPhone';
        if (isOpus) top += ' · Low-latency Opus';
      } else if (isOpus) {
        foot = 'Low-latency Opus';
        if (st.speakers > 2) top += ' · Multi-speaker sync';
      } else {
        foot = 'Streaming from host';
        if (st.speakers > 2) top += ' · Multi-speaker sync';
      }
    } else if (hasSong) {
      top += st.playback.playing ? ' · Playing' : ' · Paused';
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

    $('#card-top').textContent = top;
    $('#now-title').textContent = foot;

    const showSongClock = S.connected && hasSong && !hostGoneIdle && S.file && S.file.buffer && !S.loadingId && !S.loadError;
    if (showSongClock) {
      paintListenerSongProgress(st);
    } else {
      $('#card-big').textContent = big;
      $('#np-dur').textContent = right;
      $('#np-fill').style.width = S.connected && st.live.on && !hostGoneIdle ? '100%' : '0%';
    }
    const suspended = !!(S.role && S.ctx && S.ctx.state !== 'running');
    $('#resume').hidden = !(suspended && document.body.dataset.screen === 'listen');
  }

  function syncStatus() {
    const c = S.clock;
    if (!S.connected) return { cls: 'bad', text: 'Reconnecting…' };
    if (S.ctx && S.ctx.state !== 'running') return { cls: 'meh', text: 'Tap Resume sound' };
    if (!c.synced && !S.live?.single) return { cls: '', text: 'Syncing…' };
    if (c.rtt != null) {
      const ms = Math.round(c.rtt);
      if (c.rtt > 250) return { cls: 'bad', text: `Weak Wi-Fi · ${ms} ms` };
      if (c.rtt > 80) return { cls: 'meh', text: `High ping · ${ms} ms` };
    }
    return { cls: 'good', text: 'Clock synced' };
  }

  // ------------------------------------------------------------ Frame & timers

  const timeData = new Uint8Array(1024);
  const freqData = new Uint8Array(128);
  let level = 0;
  let lastFrameTs = 0;
  const liveBars = [];
  const liveSilent = $('#live-silent');
  for (let i = 0; i < 32; i++) {
    const s = document.createElement('span');
    $('#live-bars').append(s);
    liveBars.push(s);
  }

  function isOnAir() {
    const st = S.state;
    return !!(S.connected && st && (st.live.on || (st.playback.playing && S.file && S.file.buffer)));
  }

  let destroyed = false;
  let rafId = 0;

  function frame(ts) {
    if (destroyed) return;
    rafId = requestAnimationFrame(frame);
    if (document.hidden) {
      lastFrameTs = 0;
      return;
    }
    const dt = lastFrameTs ? Math.min(0.1, Math.max(0.001, (ts - lastFrameTs) / 1000)) : 1 / 60;
    lastFrameTs = ts;

    // Output loudness drives the listener's 3D card and glyph swell.
    let rms = 0;
    if (S.analyser && S.role && S.ctx?.state === 'running') {
      S.analyser.getByteTimeDomainData(timeData);
      let sum = 0;
      for (let i = 0; i < timeData.length; i++) {
        const v = (timeData[i] - 128) / 128;
        sum += v * v;
      }
      rms = Math.sqrt(sum / timeData.length);
    }
    const decay = Math.pow(0.9, dt * 60);
    level = rms > level ? rms : level * decay;
    const l = Math.min(1, level * 2.6);

    const t = sharedSeconds();
    setPalette(reducedMotion ? 0 : t);
    if (!reducedMotion) moveMeshes(t, S.role === 'listener' ? l : 0);
    drawGlyphs(t, S.role === 'listener' ? l : 0);

    if (S.role === 'listener') {
      const onAir = isOnAir() && (S.clock.synced || S.live?.single);
      if (onAir !== document.body.classList.contains('on-air')) document.body.classList.toggle('on-air', onAir);
      // The card rests at an angle; while music plays it sways on the shared
      // clock, so every phone's card moves together across 60Hz and 120Hz screens.
      const blendStep = 1 - Math.pow(1 - 0.06, dt * 60);
      airBlend += ((onAir ? 1 : 0) - airBlend) * blendStep;
      const b = reducedMotion ? 0 : airBlend;
      const ry = -18 * (1 - b) + b * (Math.sin(t * 0.55) * 14 + l * 6);
      const rx = 6 * (1 - b) + b * (Math.cos(t * 0.42) * 5);
      const sc = 0.92 + b * (0.08 + l * 0.03);
      card3d.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
      card3d.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
      card3d.style.setProperty('--sc', sc.toFixed(4));
    }

    if (S.role === 'host' && S.capture && S.capture.analyser) {
      S.capture.analyser.getByteFrequencyData(freqData);
      // Nudge the host if the shared tab stays silent (Spotify not playing yet).
      let peak = 0;
      for (let i = 0; i < freqData.length; i++) if (freqData[i] > peak) peak = freqData[i];
      const cap = S.capture;
      if (S.ctx?.state !== 'running' || peak > 12) cap.silentSince = null;
      else if (cap.silentSince == null) cap.silentSince = ts;
      const silent = cap.silentSince != null && ts - cap.silentSince > 3500;
      if (silent === liveSilent.hidden) liveSilent.hidden = !silent;
      for (let i = 0; i < liveBars.length; i++) {
        // Low frequencies get more bars, like a real spectrum display.
        const a = Math.floor(Math.pow(i / liveBars.length, 1.6) * 90);
        const b = Math.max(a + 1, Math.floor(Math.pow((i + 1) / liveBars.length, 1.6) * 90));
        let v = 0;
        for (let j = a; j < b; j++) v = Math.max(v, freqData[j]);
        liveBars[i].style.transform = `scaleY(${Math.max(0.04, v / 255).toFixed(3)})`;
      }
    }
  }
  rafId = requestAnimationFrame(frame);

  // Runs independently of requestAnimationFrame so end-of-song detection still
  // works reliably when the host tab is in the background.
  function slowUpdate() {
    const st = S.state;
    if (document.body.dataset.screen === 'listen') setIslandStatus(syncStatus());
    if (S.scheduler) {
      const st2 = S.scheduler.stats;
      let modeTag = '';
      if (st?.live.on) {
        if (S.mediaTrack?.packetMode) modeTag = ' · WebRTC packets';
        else if (S.mediaTrack?.active) modeTag = ' · WebRTC audio';
        else if (st.live.direct) modeTag = ' · direct opus';
        else if (st.live.transport === 'opus') modeTag = ' · opus';
        else if (st.live.transport === 'ws-opus') modeTag = ' · ws-opus';
        if (S.mediaTrack?.packetMode || (!S.mediaTrack?.active && S.live?.single && S.live.lastSeq != null)) modeTag += ` · buffer ${Math.round(S.live.singleLead * 1000)} ms`;
        else if (S.mediaTrack?.active && Number.isFinite(S.mediaTrack.bufferMs)) modeTag += ` · buffer ${S.mediaTrack.bufferMs} ms`;
        else if (Number.isFinite(st.delay)) modeTag += ` · ${fmtDelay(st.delay)}`;
      }
      const diagText = `drift ${(Math.abs(st2.err) < 0.05 ? 0 : st2.err).toFixed(1)} ms · resyncs ${st2.resyncs} · ping ${S.clock.rtt == null ? '–' : Math.round(S.clock.rtt)} ms${modeTag}`;
      for (const el of $$('.diag')) {
        if (el.textContent !== diagText) el.textContent = diagText;
      }
    }
    // Song position (host)
    if (S.role === 'host' && st && st.track && S.file && S.file.buffer) {
      const pos = S.file.positionAt(S.clock.now());
      const dur = S.file.duration;
      if (!S.seeking && performance.now() >= S.seekLockUntil) {
        paintHostScrubber(pos, dur);
      }
      const key = st.playback.startAt;
      if (st.playback.playing && !st.live.on && pos >= dur + 0.3 && S.stopSentFor !== key) {
        S.stopSentFor = key;
        send({ type: 'stop' });
      }
    }
    // Song position (listener): big thin elapsed time on the card
    if (S.role === 'listener' && st && st.track && (st.hostOnline || st.playback.playing) &&
        !st.live.on && S.file && S.file.buffer && !S.loadingId && !S.loadError) {
      paintListenerSongProgress(st);
    }
    // iOS/Android can suspend or interrupt audio (calls, locking the screen). Offer a tap to resume.
    const suspended = !!(S.role && S.ctx && S.ctx.state !== 'running');
    $('#resume').hidden = !(suspended && document.body.dataset.screen === 'listen');
    if (S.role === 'host' && document.body.dataset.screen === 'host') {
      const checking = performance.now() < S.checkUntil;
      $('#beeps-btn').disabled = !S.connected || checking;
      const checkLabel = checking ? 'Checking…' : 'Sound check';
      if ($('#beeps-btn').textContent !== checkLabel) $('#beeps-btn').textContent = checkLabel;
      setIslandStatus(!S.connected ? { cls: 'bad', text: 'Reconnecting…' } :
        suspended && S.playLocal ? { cls: 'meh', text: 'Click anywhere for sound' } : null);
    }
  }
  const slowTimer = setInterval(slowUpdate, 250);

  // ------------------------------------------------------------- Live capture

  async function startLive() {
    if (S.startingLive || S.capture) return;
    if (!canShareTab) {
      const portSuffix = location.port ? `:${location.port}` : '';
      toast(needsLocalhostForTabShare
        ? `Open http://localhost${portSuffix} to share tab audio`
        : 'Needs Chrome on a computer');
      return;
    }
    setupAudio();
    if (!S.ctx) {
      toast('Audio isn’t available in this browser.');
      return;
    }
    S.startingLive = true;
    renderHost();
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
      S.startingLive = false;
      renderHost();
      if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
        toast('Couldn’t share. Try again.');
      }
      return;
    }
    if (!S.role || S.role !== 'host' || S.leaving) {
      S.startingLive = false;
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) {
      S.startingLive = false;
      stream.getTracks().forEach((t) => t.stop());
      renderHost();
      toast('No sound shared. Pick a tab and turn on tab audio.', 6000);
      return;
    }
    try {
      if (!S.workletReady) {
        await S.ctx.audioWorklet.addModule('/capture-worklet.js');
        S.workletReady = true;
      }
    } catch {
      S.startingLive = false;
      stream.getTracks().forEach((t) => t.stop());
      renderHost();
      toast('Open this page at localhost to stream', 6000);
      return;
    }
    S.startingLive = false;
    if (!S.role || S.role !== 'host' || S.leaving) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    resumeAudio(S.ctx).catch(() => {});

    const src = S.ctx.createMediaStreamSource(new MediaStream([audioTrack]));
    const node = new AudioWorkletNode(S.ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { chunk: 480, channels: 2 },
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

  function onCaptured(cap, { buffer: ab, firstFrame }) {
    if (S.capture !== cap) return;
    const ch = 2;
    const pcm = new Int16Array(ab);
    const frames = pcm.length / ch;
    const sr = S.ctx.sampleRate;
    const durMs = (frames / sr) * 1000;

    // Use the capture frame from the audio thread so delayed callbacks cannot
    // make buffered audio appear fresh after the page stalls.
    const now = S.clock.now();
    const ageMs = (S.ctx.currentTime - firstFrame / sr) * 1000;
    const est = now - ageMs;
    if (cap.t === null) cap.t = est;
    else {
      const diff = est - cap.t;
      if (Math.abs(diff) > 250) cap.t = est;
      else cap.t += diff * 0.01;
    }
    const seq = cap.seq++;
    const t = cap.t;
    cap.t += durMs;
    const delay = S.state?.delay ?? S.live.delay;
    const stale = ageMs >= delay + durMs;
    const packet = stale ? null : packLive({ seq, t, sampleRate: sr, channels: ch, pcm });
    try {
      cap.node.port.postMessage(ab, [ab]);
    } catch {}
    if (!packet) return;

    // Keep a slow uplink from accumulating audio that will miss its play time.
    if (S.ws?.readyState === WebSocket.OPEN && S.ws.bufferedAmount < Math.max(16384, packet.byteLength * 8)) {
      S.ws.send(packet);
    }
    if (S.playLocal && S.state && S.state.live.on) S.live.handle(packet);
  }

  function stopLive({ notify = true } = {}) {
    const cap = S.capture;
    if (!cap) return;
    S.capture = null;
    cap.node.port.onmessage = null;
    try {
      cap.node.port.postMessage('stop');
    } catch {}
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
    S.playLocal = !!on;
    if (S.out) S.out.gain.value = S.playLocal ? 1 : 0;
    if (!S.playLocal && S.live && S.state?.live.on) {
      S.scheduler?.stopAll();
      S.live.reset();
    } else if (S.playLocal && S.live && S.state?.live.on) {
      S.live.reset();
    }
    render();
    sendStatus();
  }

  // --------------------------------------------------------------- File upload

  function abortUpload({ notify = false } = {}) {
    const up = S.upload;
    if (!up) return;
    S.upload = null;
    try {
      up.xhr.abort();
    } catch {}
    if (notify) toast('Upload cancelled');
    render();
  }

  function uploadFile(f) {
    if (!f.size) {
      toast('That file is empty.');
      return;
    }
    if (f.size > 80 * 1024 * 1024) {
      toast('File too big (max 80 MB)');
      return;
    }
    if (!S.connected || !S.room || !S.hostKey) {
      toast('Reconnecting — try uploading in a moment.');
      return;
    }
    abortUpload();
    if (S.capture) stopLive();
    const name = f.name.replace(/\.[^.]+$/, '').trim() || 'Untitled';
    const xhr = new XMLHttpRequest();
    const currentUpload = { name, pct: 0, xhr };
    S.upload = currentUpload;
    render();

    xhr.open('POST', `/api/upload?room=${encodeURIComponent(S.room)}&name=${encodeURIComponent(name)}`);
    xhr.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Host-Key', S.hostKey);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0 && S.upload === currentUpload) {
        currentUpload.pct = Math.min(1, e.loaded / e.total);
        render();
      }
    };
    xhr.onload = () => {
      if (S.upload !== currentUpload) return;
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
      if (S.upload !== currentUpload) return;
      S.upload = null;
      toast('Upload failed. Check your connection.');
      render();
    };
    xhr.ontimeout = () => {
      if (S.upload !== currentUpload) return;
      S.upload = null;
      toast('Upload timed out. Try again.');
      render();
    };
    xhr.onabort = () => {
      if (S.upload !== currentUpload) return;
      S.upload = null;
      render();
    };
    xhr.send(f);
  }

  // -------------------------------------------------------------- Invite link

  function applyInviteUrl(base, room, isLocalFallback) {
    S.inviteLink = `${base}/?r=${room}`;
    S.inviteLocalFallback = isLocalFallback;
    const qrSrc = `/qr.svg?text=${encodeURIComponent(S.inviteLink)}`;
    if ($('#qr').getAttribute('src') !== qrSrc) $('#qr').src = qrSrc;
    if ($('#bigqr-img').getAttribute('src') !== qrSrc) $('#bigqr-img').src = qrSrc;
    $('#manual-link').value = S.inviteLink;
    $('#manual-link').hidden = true;
    $('#bigqr-code').textContent = room;
    const hint = $('#bigqr-hint');
    if (isLocalFallback) {
      hint.textContent = 'Connect this computer to Wi-Fi so phones can join with this QR code.';
    } else {
      const hostLabel = new URL(base).host;
      hint.textContent = '';
      hint.append('On the same Wi-Fi, open ');
      const strong = document.createElement('strong');
      strong.id = 'bigqr-link';
      strong.textContent = hostLabel;
      hint.append(strong, ' and enter the party code.');
    }
    $('#copy-link-text').textContent = canShare() ? 'Share link' : 'Copy link';
  }

  async function setupInvite() {
    const room = S.room;
    if (!room || S.role !== 'host') return;
    const localOrigin = isLocalHostname(location.hostname);
    // Paint immediately so clicking Invite right away never fails on a slow fetch.
    if (!S.inviteLink || !S.inviteLink.endsWith(`/?r=${room}`)) {
      applyInviteUrl(location.origin, room, localOrigin);
    }
    if (!localOrigin) return;
    try {
      const res = await fetch('/api/info');
      if (!res.ok) return;
      const info = await res.json();
      if (S.room !== room || S.role !== 'host') return;
      const { base, isLocalFallback } = pickInviteBase(location.origin, location.hostname, info.lan);
      applyInviteUrl(base, room, isLocalFallback);
    } catch {}
  }

  function canShare() {
    const uaStr = navigator.userAgent || '';
    const touchApple = /Mac/.test(uaStr) && navigator.maxTouchPoints > 1;
    return typeof navigator.share === 'function' && (/Android|iPhone|iPad/.test(uaStr) || touchApple);
  }

  // Full-screen QR code to point at the room.
  let bigQrReturnFocus = null;
  function openBigQr() {
    if (!S.room || S.role !== 'host') return;
    closeSheet({ restoreFocus: false });
    if (!S.inviteLink || S.inviteLocalFallback) setupInvite();
    bigQrReturnFocus = document.activeElement;
    $('#host').inert = true;
    $('#bigqr').hidden = false;
    $('#bigqr-close').focus();
  }
  function closeBigQr({ restoreFocus = true } = {}) {
    if ($('#bigqr').hidden) return;
    $('#bigqr').hidden = true;
    $('#host').inert = false;
    if (restoreFocus && bigQrReturnFocus && typeof bigQrReturnFocus.focus === 'function') {
      bigQrReturnFocus.focus();
    }
    bigQrReturnFocus = null;
  }

  // ------------------------------------------------------------- Join / leave

  function startSession(role, room, hostKey) {
    if (S.role) return;
    S.leaving = false;
    S.role = role;
    S.room = room;
    S.hostKey = hostKey || null;
    setupAudio();
    S.everWelcomed = false;
    S.reconnectAttempts = 0;
    S.state = null;
    S.members = [];
    S.inviteLink = null;
    S.inviteLocalFallback = false;
    S.seeking = false;
    S.seekLockUntil = 0;
    S.stopSentFor = null;
    $('#speaker-list').open = false;
    renderMembers();
    clearCodeError();
    renderHome();
    if (role === 'host') S.tab = canShareTab ? 'live' : 'file';
    if (S.out) S.out.gain.value = role === 'host' && !S.playLocal ? 0 : 1;
    if (role === 'listener') setIslandStatus({ cls: '', text: 'Joining…' });
    connect();
  }

  function leave({ forgetHost = true } = {}) {
    S.leaving = true;
    S.startingLive = false;
    S.pendingCheck = null;
    S.checkUntil = 0;
    S.seeking = false;
    S.seekLockUntil = 0;
    S.stopSentFor = null;
    S.everWelcomed = false;
    S.reconnectAttempts = 0;
    clearReconnectTimer();
    abortUpload();
    abortTrackLoad();
    stopLive({ notify: false });
    S.mediaTrack?.close(false);
    S.mediaTrack = null;
    S.rtc?.close(false);
    S.rtc = null;
    if (S.ws) {
      const old = S.ws;
      S.ws = null;
      try {
        old.close();
      } catch {}
    }
    stopPings();
    if (S.scheduler) {
      S.scheduler.stopAll();
      S.scheduler.stats = { resyncs: 0, drops: 0, err: 0 };
    }
    if (S.live) {
      S.live.phone = false;
      S.live.single = false;
      S.live.ramp = null;
      S.live.destroy?.();
      S.live.reset();
    }
    if (S.playbackWorkletNode) {
      try {
        S.playbackWorkletNode.disconnect();
      } catch {}
      S.playbackWorkletNode = null;
    }
    if (S.file) S.file.clear();
    if (S.role === 'host' && forgetHost) session.set('js.host', null);
    S.role = null;
    S.playLocal = true;
    if (S.out) S.out.gain.value = 1;
    if (S.ctx) releaseAudio(S.ctx);
    S.room = null;
    S.hostKey = null;
    S.connected = false;
    S.inviteLink = null;
    S.inviteLocalFallback = false;
    S.members = [];
    $('#qr').removeAttribute('src');
    $('#bigqr-img').removeAttribute('src');
    $('#resume').hidden = true;
    S.state = null;
    S.loadError = null;
    if (S.wakeLock) {
      S.wakeLock.release().catch(() => {});
      S.wakeLock = null;
    }
    history.replaceState(null, '', '/');
    airBlend = 0;
    card3d.style.setProperty('--ry', '-18deg');
    card3d.style.setProperty('--rx', '6deg');
    card3d.style.setProperty('--sc', '0.92');
    closeBigQr({ restoreFocus: false });
    closeSheet({ restoreFocus: false });
    updateTitle();
    showScreen('home');
    renderHome();
    clearCodeError();
  }

  function renderHome() {
    const saved = session.get('js.host', null);
    const btn = $('#resume-host-btn');
    const validSaved = !!(saved && saved.room && saved.hostKey);
    btn.hidden = !validSaved;
    if (validSaved) btn.querySelector('b').textContent = saved.room;
    const pending = !!S.role;
    for (const el of [codeInput, $('#join-btn'), $('#host-btn'), btn]) el.disabled = pending;
    $('#cancel-connect').hidden = !pending;
    $('#join-btn').textContent = S.role === 'listener' ? 'Joining…' : 'Join party';
    $('#host-btn').textContent = S.role === 'host' && !S.hostKey ? 'Starting…' : 'Start a party';
    if (pending) setJoinHelp('Connecting to the relay…');
  }

  // ------------------------------------------------------------------ Wiring

  const codeInput = $('#code-input');
  const otpCells = $$('[data-otp] .otp-cell');
  // Phones get an automatic name (e.g. "iPhone 42"), remembered between visits.
  let deviceName = String(local.get('js.name', '') || '').trim().slice(0, 24) || defaultName();
  local.set('js.name', deviceName);

  function paintOtp() {
    const v = codeInput.value;
    const focused = document.activeElement === codeInput;
    const caretIdx = Math.min(codeInput.selectionStart ?? v.length, 3);
    otpCells.forEach((c, i) => {
      c.textContent = v[i] || '';
      c.classList.toggle('filled', !!v[i]);
      c.classList.toggle('active', focused && i === caretIdx);
    });
  }

  function setJoinHelp(text, isError = false) {
    const help = $('#join-help');
    help.classList.toggle('error', isError);
    if (help.textContent !== text) help.textContent = text;
  }

  const initialRoom = roomFromSearch(location.search);
  if (initialRoom) {
    codeInput.value = initialRoom;
  }
  paintOtp();

  function clearCodeError() {
    codeInput.removeAttribute('aria-invalid');
    if (!S.role) {
      setJoinHelp('Enter the four letters from your host.', false);
    }
  }
  function showCodeError(message) {
    codeInput.setAttribute('aria-invalid', 'true');
    setJoinHelp(message, true);
    codeInput.focus();
    if (codeInput.value.length === 4) codeInput.select();
    paintOtp();
  }
  clearCodeError();

  codeInput.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text');
    if (!pasted) return;
    e.preventDefault();
    codeInput.value = normalizeRoomCode(pasted);
    paintOtp();
    clearCodeError();
  });
  codeInput.addEventListener('input', () => {
    codeInput.value = normalizeRoomCode(codeInput.value);
    paintOtp();
    clearCodeError();
  });
  for (const ev of ['focus', 'blur', 'keyup', 'click']) codeInput.addEventListener(ev, paintOtp);
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === codeInput) paintOtp();
  }, appSig);

  $('#join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (S.role) return;
    const code = normalizeRoomCode(codeInput.value);
    codeInput.value = code;
    paintOtp();
    if (code.length !== 4) {
      showCodeError('Enter all four letters of the party code.');
      return;
    }
    S.name = deviceName;
    startSession('listener', code);
  });
  $('#cancel-connect').addEventListener('click', () => {
    leave({ forgetHost: false });
    codeInput.focus();
  });

  $('#host-btn').addEventListener('click', () => {
    S.name = 'Host';
    startSession('host', null);
  });

  $('#resume-host-btn').addEventListener('click', () => {
    const saved = session.get('js.host', null);
    if (!saved || !saved.room || !saved.hostKey) return;
    S.name = 'Host';
    startSession('host', saved.room, saved.hostKey);
  });

  // Settings sheet (host) / Speaker settings sheet (phones)
  let sheetReturnFocus = null;
  function openSheet() {
    if (!S.role) return;
    closeBigQr({ restoreFocus: false });
    sheetReturnFocus = document.activeElement;
    const host = S.role === 'host';
    for (const el of $$('#settings .host-only')) el.hidden = !host;
    if (host) $('#delay-field').hidden = S.tab !== 'live' && !(S.state && S.state.live.on);
    $('#settings-title').textContent = host ? 'Settings' : 'Speaker settings';
    $('#name-field').hidden = host;
    $('#speaker-name').value = deviceName;
    (host ? $('#host') : $('#listen')).inert = true;
    $('#settings').hidden = false;
    $('#settings-close').focus();
  }
  function closeSheet({ restoreFocus = true } = {}) {
    if ($('#settings').hidden) return;
    // Commit any unblurred speaker name edits before closing.
    if (S.role === 'listener') commitSpeakerName();
    $('#settings').hidden = true;
    $('#listen').inert = false;
    $('#host').inert = false;
    if (restoreFocus && sheetReturnFocus && typeof sheetReturnFocus.focus === 'function') {
      sheetReturnFocus.focus();
    }
    sheetReturnFocus = null;
  }

  function commitSpeakerName() {
    const input = $('#speaker-name');
    const cleaned = input.value.trim().slice(0, 24) || deviceName;
    input.value = cleaned;
    if (cleaned === deviceName && S.name === cleaned) return;
    deviceName = cleaned;
    local.set('js.name', deviceName);
    if (S.role === 'listener') {
      S.name = deviceName;
      sendStatus();
    }
  }

  $('#settings-btn').addEventListener('click', openSheet);
  $('#timing-btn').addEventListener('click', openSheet);
  $('#settings-close').addEventListener('click', () => closeSheet());
  $('#speaker-name').addEventListener('change', commitSpeakerName);
  $('#speaker-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      commitSpeakerName();
      $('#settings-close').focus();
    }
  });
  $('#settings').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSheet();
  });

  for (const b of $$('[data-leave]')) {
    b.addEventListener('click', () => {
      if (S.role === 'host') {
        if (!S.connected) {
          leave({ forgetHost: false });
          return;
        }
        if (!confirm('End this party for all speakers?')) return;
        send({ type: 'end' });
      }
      leave();
    });
  }

  for (const b of $$('.seg [data-tab]')) {
    b.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const tab = e.key === 'Home' ? 'live' : e.key === 'End' ? 'file' : S.tab === 'live' ? 'file' : 'live';
      const target = $(`#source-${tab}`);
      target.click();
      target.focus();
    });
    b.addEventListener('click', () => {
      S.tab = b.dataset.tab;
      renderHost();
    });
  }

  $('#live-start').addEventListener('click', () => startLive());
  $('#live-stop').addEventListener('click', () => stopLive());
  $('#upload-cancel').addEventListener('click', () => abortUpload({ notify: true }));

  for (const input of $$('.file-input')) {
    input.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) uploadFile(f);
    });
  }

  $('#restart-btn').addEventListener('click', () => {
    if (!S.state || !S.state.track || !S.file?.buffer) return;
    resumeAudio(S.ctx).catch(() => {});
    if (S.capture) stopLive();
    S.seekLockUntil = performance.now() + 600;
    paintHostScrubber(0, S.file.duration);
    send({ type: 'play', offset: 0 });
  });

  $('#play-btn').addEventListener('click', () => {
    const st = S.state;
    if (!st || !st.track || !S.file?.buffer) return;
    resumeAudio(S.ctx).catch(() => {});
    if (st.playback.playing && !st.live.on) {
      send({ type: 'pause' });
    } else {
      if (S.capture) stopLive();
      const pos = S.file.positionAt(S.clock.now());
      const atEnd = S.file.duration && Math.max(st.playback.offset, pos) >= S.file.duration - 0.25;
      send({ type: 'play', offset: atEnd ? 0 : undefined });
    }
  });

  const seek = $('#seek');
  seek.addEventListener('input', () => {
    if (!S.file?.buffer) return;
    S.seeking = true;
    const targetSec = (Number(seek.value) / 1000) * S.file.duration;
    $('#t-pos').textContent = fmtTime(targetSec);
    seek.setAttribute('aria-valuetext', `${fmtTime(targetSec)} of ${fmtTime(S.file.duration)}`);
    paintBar(seek.closest('[data-bar]'));
  });
  seek.addEventListener('change', () => {
    if (!S.file?.buffer) {
      S.seeking = false;
      return;
    }
    const targetSec = (Number(seek.value) / 1000) * S.file.duration;
    S.seeking = false;
    S.seekLockUntil = performance.now() + 600;
    send({ type: 'seek', offset: targetSec });
  });
  for (const ev of ['pointercancel', 'blur']) {
    seek.addEventListener(ev, () => {
      S.seeking = false;
    });
  }

  const delay = $('#delay');
  delay.addEventListener('input', () => {
    const ms = Number(delay.value);
    $('#delay-val').textContent = fmtDelay(ms);
    delay.setAttribute('aria-valuetext', fmtDelayAria(ms));
    paintBar(delay.closest('[data-bar]'));
  });
  delay.addEventListener('change', () => send({ type: 'set', delay: Number(delay.value) }));

  $('#beeps-btn').addEventListener('click', () => {
    if (S.ctx) resumeAudio(S.ctx).catch(() => {});
    send({ type: 'beeps' });
  });

  $('#local-toggle').addEventListener('change', (e) => setPlayLocal(e.target.checked));

  // Timing fine-tune slider, shared by host and listener screens.
  const tpl = $('#nudge-tpl');
  const nudgeControllers = [];
  function applyNudgeValue(raw, broadcast = false) {
    const v = clampNudge(raw);
    const wasAutomatic = !S.scheduler?.nudgeMs;
    if (S.scheduler) S.scheduler.nudgeMs = v;
    if (S.state?.live.audioTrack && S.scheduler && wasAutomatic !== (v === 0)) applyState(S.state);
    local.set('js.nudge', v);
    for (const ctrl of nudgeControllers) ctrl.sync(v);
    if (broadcast) sendStatus();
  }
  for (const slot of $$('[data-nudge]')) {
    slot.append(tpl.content.cloneNode(true));
    const input = slot.querySelector('.nudge');
    const val = slot.querySelector('.nudge-val');
    const bar = slot.querySelector('[data-bar]');
    const resetBtn = slot.querySelector('.nudge-reset');
    const sync = (v) => {
      input.value = String(v);
      const text = `${v > 0 ? '+' : ''}${v} ms`;
      val.textContent = text;
      input.setAttribute('aria-valuetext', `${v > 0 ? '+' : ''}${v} milliseconds`);
      if (resetBtn) resetBtn.hidden = v === 0;
      paintBar(bar);
    };
    nudgeControllers.push({ sync });
    input.addEventListener('input', () => applyNudgeValue(input.value, false));
    input.addEventListener('change', () => sendStatus());
    resetBtn?.addEventListener('click', () => {
      applyNudgeValue(0, true);
      input.focus();
    });
  }
  applyNudgeValue(local.get('js.nudge', 0), false);
  for (const bar of $$('[data-bar]')) paintBar(bar);

  $('#resume-btn').addEventListener('click', () => {
    if (!S.ctx) setupAudio();
    else resumeAudio(S.ctx).catch(() => toast('Tap Resume sound again to enable audio.'));
  });

  let copyFeedbackTimer = null;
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
      $('#copy-link-text').textContent = 'Copied!';
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => {
        $('#copy-link-text').textContent = canShare() ? 'Share link' : 'Copy link';
      }, 1800);
      toast('Link copied');
    } catch {
      const field = $('#manual-link');
      field.hidden = false;
      field.focus();
      field.select();
      toast('Copy the selected invitation link.');
    }
  });

  $('#qr-open').addEventListener('click', openBigQr);
  $('#show-room').addEventListener('click', openBigQr);
  $('#bigqr-close').addEventListener('click', () => closeBigQr());
  $('#bigqr').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeBigQr();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeBigQr();
      closeSheet();
    }
  }, appSig);

  // A party started without a click (from the launcher) or interrupted by iOS
  // unlocks sound on the first pointer/click/key activation anywhere.
  const unlockOnGesture = (e) => {
    if (e?.target?.closest?.('[data-leave], #cancel-connect')) return;
    if (S.role && (!S.ctx || S.ctx.state !== 'running')) setupAudio();
  };
  document.addEventListener('pointerdown', unlockOnGesture, { capture: true, signal: appEvents.signal });
  document.addEventListener('click', unlockOnGesture, { capture: true, signal: appEvents.signal });

  renderHome();

  // Opened by "Start Joint Speaker" on the Mac: go straight into a new party.
  const startupParams = new URLSearchParams(location.search);
  if (startupParams.has('host')) {
    S.name = 'Host';
    startSession('host', null);
  }

  S.destroy = () => {
    destroyed = true;
    appEvents.abort();
    motionQuery.removeEventListener?.('change', onMotionChange);
    leave({ forgetHost: false });
    clearInterval(statusTimer);
    clearInterval(slowTimer);
    clearTimeout(toastTimer);
    clearTimeout(copyFeedbackTimer);
    if (S.scheduler?.destroy) S.scheduler.destroy();
    else if (S.scheduler?._mapTimer) clearInterval(S.scheduler._mapTimer);
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    for (const m of meshes) m.glyphs.destroy();
  };
  return S;
}
