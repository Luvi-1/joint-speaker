// A virtual room for testing sync without real phones.
//
// Every "phone" is the real app in its own frame, connected to the real
// server. Whatever a phone sends to its speaker is tapped, delayed by a hidden
// amount (the stand-in for that phone's unknown speaker delay) and mixed into
// one room signal. That room signal is what the listening device's
// "microphone" hears. The rig also records every phone separately, on one
// shared timeline, so it can measure how far apart they really are — without
// trusting any of the app's own numbers.

import { matchEnvelope } from '/calibrate.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeoutMs = 20000) {
  const t0 = performance.now();
  for (;;) {
    const v = check();
    if (v) return v;
    if (performance.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

const RECORDER = `
class RigRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.chunks = [];
    this.port.onmessage = (e) => {
      if (e.data === 'start') { this.chunks = []; this.on = true; }
      if (e.data === 'stop') { this.on = false; this.port.postMessage(this.chunks); this.chunks = []; }
    };
  }
  process(inputs) {
    if (this.on) this.chunks.push(inputs[0].map((ch) => ch.slice()));
    return true;
  }
}
registerProcessor('rig-recorder', RigRecorder);
`;

const rig = (window.rig = { phones: [], sleep, until });

/**
 * Builds the room. `lags[i]` is phone i's hidden speaker delay in ms; phone 0
 * hosts the party. `noise` adds steady room noise (0..1).
 */
rig.setup = async ({ lags, noise = 0, hostQuery = '' }) => {
  localStorage.clear();
  sessionStorage.clear();
  const room = new AudioContext();
  await room.resume();
  rig.room = room;
  rig.lags = lags;

  const bus = room.createGain();
  const mic = room.createMediaStreamDestination();
  bus.connect(mic);
  rig.micStream = mic.stream;
  rig.bus = bus;

  if (noise > 0) {
    const buf = room.createBuffer(1, room.sampleRate * 2, room.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * noise;
    const src = room.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(bus);
    src.start();
  }

  await room.audioWorklet.addModule(URL.createObjectURL(new Blob([RECORDER], { type: 'text/javascript' })));
  const merger = room.createChannelMerger(lags.length);
  const recorder = new AudioWorkletNode(room, 'rig-recorder', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: lags.length,
    channelCountMode: 'explicit',
    channelInterpretation: 'discrete',
  });
  const quiet = room.createGain();
  quiet.gain.value = 0;
  merger.connect(recorder);
  recorder.connect(quiet);
  quiet.connect(room.destination);
  rig.recorder = recorder;
  rig.merger = merger;

  for (let i = 0; i < lags.length; i++) await addPhone(i, i === 0 ? hostQuery : '');

  // Phone 0 starts the party; the rest join it.
  const host = rig.phones[0];
  host.doc.querySelector('#host-btn').click();
  await until(() => host.S.room && host.S.connected, 'the host to connect');
  rig.code = host.S.room;
  for (const p of rig.phones.slice(1)) {
    p.doc.querySelector('#code-input').value = rig.code;
    p.doc.querySelector('#join-form').requestSubmit();
    p.S.name = `Phone ${p.i}`; // sent when the connection opens, a moment later
  }
  await until(() => rig.phones.every((p) => p.S.connected && p.S.clock.synced), 'every phone to sync its clock');
  await until(() => rig.phones.every((p) => p.S.ctx && p.S.ctx.state === 'running' && p.tapped), 'sound on every phone');
  await sleep(2500); // let the clocks finish their first burst of pings
  return { code: rig.code, sampleRate: room.sampleRate };
};

async function addPhone(i, query) {
  const frame = document.createElement('iframe');
  frame.width = 320;
  frame.height = 560;
  frame.src = `/${query}`;
  document.querySelector('#frames').append(frame);
  await new Promise((r) => frame.addEventListener('load', r, { once: true }));
  const w = frame.contentWindow;
  const phone = { i, frame, w, doc: w.document, S: w.__jointSpeaker, tapped: false };
  rig.phones.push(phone);

  // Each frame shares this page's storage; give every phone its own identity.
  phone.S.clientId = `rig-phone-${i}`;

  // Tap everything the phone sends to its speaker.
  const connect = w.AudioNode.prototype.connect;
  w.AudioNode.prototype.connect = function (dest, ...rest) {
    if (dest instanceof w.AudioDestinationNode) {
      const ctx = this.context;
      if (!ctx.__tap) {
        ctx.__tap = ctx.createMediaStreamDestination();
        hearPhone(phone, ctx.__tap.stream);
      }
      connect.call(this, ctx.__tap);
    }
    return connect.call(this, dest, ...rest);
  };

  // Its microphone hears the room.
  if (w.navigator.mediaDevices) w.navigator.mediaDevices.getUserMedia = async () => rig.micStream.clone();
}

function hearPhone(phone, stream) {
  const room = rig.room;
  const src = room.createMediaStreamSource(stream);
  const delay = room.createDelay(2);
  delay.delayTime.value = rig.lags[phone.i] / 1000;
  src.connect(delay);
  delay.connect(rig.bus);
  delay.connect(rig.merger, 0, phone.i);
  phone.delay = delay;
  phone.tapped = true;
}

/** Records every phone for `ms`. Returns one Float32Array per phone. */
rig.record = async (ms) => {
  const done = new Promise((resolve) => {
    rig.recorder.port.onmessage = (e) => resolve(e.data);
  });
  rig.recorder.port.postMessage('start');
  await sleep(ms);
  rig.recorder.port.postMessage('stop');
  const chunks = await done;
  const n = rig.lags.length;
  const frames = chunks.length * 128;
  const out = Array.from({ length: n }, () => new Float32Array(frames));
  chunks.forEach((chunk, k) => {
    for (let c = 0; c < n; c++) if (chunk[c]) out[c].set(chunk[c], k * 128);
  });
  return out;
};

function rms(x) {
  let s = 0;
  for (const v of x) s += v * v;
  return Math.sqrt(s / Math.max(1, x.length));
}

/**
 * How many ms each phone's sound trails phone `ref`'s (negative: ahead).
 * Null for a phone that made no sound.
 */
rig.lagsBetween = (channels, ref = 0, maxLagMs = 600) => {
  const sr = rig.room.sampleRate;
  const L = Math.round((maxLagMs / 1000) * sr);
  const a = channels[ref];
  if (a.length < 4 * L || rms(a) < 1e-4) return channels.map(() => null);
  const template = a.subarray(L, a.length - L);
  return channels.map((ch, i) => {
    if (i === ref) return 0;
    if (rms(ch) < 1e-4) return null;
    const env = matchEnvelope(ch, template);
    let p = 0;
    for (let k = 1; k < env.length; k++) if (env[k] > env[p]) p = k;
    let idx = p;
    if (p > 0 && p < env.length - 1) {
      const d = env[p - 1] - 2 * env[p] + env[p + 1];
      if (d < 0) idx = p + (0.5 * (env[p - 1] - env[p + 1])) / d;
    }
    return ((idx - L) / sr) * 1000;
  });
};

/** Uploads a few seconds of noise as the party's song and waits until every phone has it. */
rig.loadSong = async (seconds = 20) => {
  const sr = 44100;
  const n = sr * seconds;
  const wav = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(wav);
  const text = (o, s) => [...s].forEach((ch, k) => dv.setUint8(o + k, ch.charCodeAt(0)));
  text(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  text(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  text(36, 'data');
  dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, (Math.random() * 2 - 1) * 12000, true);
  const host = rig.phones[0];
  const res = await fetch(`/api/upload?room=${rig.code}&name=rig-noise`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav', 'X-Host-Key': host.S.hostKey },
    body: wav,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  await until(() => rig.phones.every((p) => p.S.file && p.S.file.buffer), 'every phone to load the song');
};

/** Plays the song from the start and measures how far apart the phones are. */
rig.measureSong = async (settleMs = 2500, listenMs = 3000) => {
  const host = rig.phones[0];
  host.S.ws.send(JSON.stringify({ type: 'play', offset: 0 }));
  await sleep(settleMs);
  const lags = rig.lagsBetween(await rig.record(listenMs));
  host.S.ws.send(JSON.stringify({ type: 'pause' }));
  await sleep(600);
  return lags;
};

/** Presses the host's Test button and measures the clicks. */
rig.measureClicks = async () => {
  const host = rig.phones[0];
  host.S.ws.send(JSON.stringify({ type: 'beeps' }));
  await sleep(700);
  const lags = rig.lagsBetween(await rig.record(5200), 0, 240);
  await sleep(1500);
  return lags;
};

/** What each phone reports about itself. */
rig.report = () =>
  rig.phones.map((p) => ({
    i: p.i,
    role: p.S.role,
    nudge: p.S.scheduler ? p.S.scheduler.nudgeMs : null,
    rtt: p.S.clock.rtt,
    stats: p.S.scheduler ? { ...p.S.scheduler.stats } : null,
    outMs: p.S.ctx ? ((p.S.ctx.outputLatency || 0) + (p.S.ctx.baseLatency || 0)) * 1000 : null,
  }));

/** Turns one phone's speaker off (or back on) in the room. */
rig.setVolume = (i, volume) => {
  const p = rig.phones[i];
  if (!p.vol) {
    p.vol = rig.room.createGain();
    p.delay.disconnect();
    p.delay.connect(p.vol);
    p.vol.connect(rig.bus);
    p.vol.connect(rig.merger, 0, i);
  }
  p.vol.gain.value = volume;
};

/** Opens the Sync sheet on phone i, presses Auto-sync and waits for the outcome. */
rig.autoSync = async (i = 0) => {
  const p = rig.phones[i];
  p.doc.querySelector(p.S.role === 'host' ? '#sync-btn' : '#timing-btn').click();
  const btn = p.doc.querySelector('#autosync-btn');
  if (btn.hidden) throw new Error(`Phone ${i} has no Auto-sync button: ${p.doc.querySelector('#sync-note').textContent}`);
  btn.click();
  await until(() => p.S.sync.phase === 'done', 'Auto-sync to finish', 90000);
  const out = {
    result: p.S.sync.result,
    note: p.doc.querySelector('#sync-note').textContent,
    list: [...p.doc.querySelectorAll('#sync-list li')].map((li) => [...li.children].map((c) => c.textContent).join(': ')),
  };
  p.doc.querySelector('#sync-close').click();
  await sleep(800); // music fades back in
  return out;
};

/** Measures the phones while the song is already playing (no restart). */
rig.measurePlaying = async (listenMs = 3000, ref = 0, maxLagMs = 600) =>
  rig.lagsBetween(await rig.record(listenMs), ref, maxLagMs);

/**
 * Streams noise from the host page as a live stream (like a laptop sharing a
 * tab), with the same packets an iPhone's broadcast sends.
 */
rig.streamFromHost = async (on) => {
  const host = rig.phones[0];
  clearInterval(rig.streamTimer);
  if (!on) {
    host.S.ws.send(JSON.stringify({ type: 'live', on: false }));
    return;
  }
  host.S.ws.send(JSON.stringify({ type: 'live', on: true }));
  await until(() => host.S.state && host.S.state.live.on, 'the stream to start');
  const rate = 44100;
  const frames = 512;
  const packetMs = (frames / rate) * 1000;
  let seq = 0;
  let next = host.S.clock.now();
  rig.streamTimer = setInterval(() => {
    const now = host.S.clock.now();
    while (next <= now) {
      const buf = new ArrayBuffer(24 + frames * 4);
      const dv = new DataView(buf);
      dv.setUint8(0, 1);
      dv.setUint8(1, 2);
      dv.setUint32(4, rate, true);
      dv.setUint32(8, seq++, true);
      dv.setUint32(12, frames, true);
      dv.setFloat64(16, next - packetMs, true);
      const pcm = new Int16Array(buf, 24);
      for (let i = 0; i < frames; i++) pcm[2 * i] = pcm[2 * i + 1] = (Math.random() * 2 - 1) * 9000;
      host.S.ws.send(buf);
      next += packetMs;
    }
  }, 4);
};
