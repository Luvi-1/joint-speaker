import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  clampNudge,
  fmtDelay,
  fmtTime,
  initApp,
  isLocalHostname,
  normalizeRoomCode,
  pickInviteBase,
  roomFromSearch,
} from '../public/app.js';
import { GlyphField } from '../public/glyphs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const indexHtml = readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const stylesCss = readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
const appJs = readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const manifestJson = JSON.parse(readFileSync(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8'));

// ------------------------------------------------------------------ 1. Pure helpers

test('roomFromSearch supports ?r=, ?room=, and ?code= with normalization', () => {
  assert.equal(roomFromSearch('?r=abcd'), 'ABCD');
  assert.equal(roomFromSearch('?room=wx-yz12'), 'WXYZ');
  assert.equal(roomFromSearch('?code=  klmn  '), 'KLMN');
  assert.equal(roomFromSearch('?other=123'), '');
  assert.equal(roomFromSearch(''), '');
});

test('normalizeRoomCode handles spaced codes, hyphens, and full invite URLs', () => {
  assert.equal(normalizeRoomCode('  ab-cd '), 'ABCD');
  assert.equal(normalizeRoomCode('12wxyz99'), 'WXYZ');
  assert.equal(normalizeRoomCode('http://192.168.1.24:3000/?r=pqrs'), 'PQRS');
  assert.equal(normalizeRoomCode('https://speaker.example.com/?room=mnop&foo=1'), 'MNOP');
  assert.equal(normalizeRoomCode(''), '');
});

test('clampNudge sanitizes invalid values and rounds to whole ms within [-300, 300]', () => {
  assert.equal(clampNudge(0), 0);
  assert.equal(clampNudge('23'), 23);
  assert.equal(clampNudge('-17.4'), -17);
  assert.equal(clampNudge(999), 300);
  assert.equal(clampNudge(-999), -300);
  assert.equal(clampNudge('not-a-number'), 0);
  assert.equal(clampNudge(NaN), 0);
});

test('pickInviteBase prefers private Wi-Fi LAN URLs over link-local and localhost', () => {
  assert.deepEqual(
    pickInviteBase('http://localhost:3000', 'localhost', [
      'http://169.254.10.5:3000',
      'http://192.168.1.42:3000/',
    ]),
    { base: 'http://192.168.1.42:3000', isLocalFallback: false },
  );
  assert.deepEqual(
    pickInviteBase('http://localhost:3000', 'localhost', []),
    { base: 'http://localhost:3000', isLocalFallback: true },
  );
  assert.deepEqual(
    pickInviteBase('https://party.example.com', 'party.example.com', ['http://192.168.1.42:3000']),
    { base: 'https://party.example.com', isLocalFallback: false },
  );
  assert.equal(isLocalHostname('localhost'), true);
  assert.equal(isLocalHostname('127.0.0.1'), true);
  assert.equal(isLocalHostname('[::1]'), true);
  assert.equal(isLocalHostname('192.168.1.10'), false);
});

test('fmtTime and fmtDelay format durations and low-latency delays cleanly', () => {
  assert.equal(fmtTime(0), '0:00');
  assert.equal(fmtTime(65.9), '1:05');
  assert.equal(fmtTime(-5), '0:00');
  assert.equal(fmtTime(NaN), '0:00');
  assert.equal(fmtTime(Infinity), '0:00');

  assert.equal(fmtDelay(40), '40 ms');
  assert.equal(fmtDelay(140), '140 ms');
  assert.equal(fmtDelay(980), '980 ms');
  assert.equal(fmtDelay(1000), '1 s');
  assert.equal(fmtDelay(1200), '1.2 s');
  assert.equal(fmtDelay(1250), '1.25 s');
  assert.equal(fmtDelay(2000), '2 s');
});

// ------------------------------------------------------------------ 2. Static HTML/CSS/Manifest checks

test('every static ID queried in public/app.js exists in public/index.html', () => {
  const htmlIds = new Set([...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const queriedIds = [...appJs.matchAll(/\$\(\s*['"]#([a-zA-Z0-9_-]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.ok(queriedIds.length > 25, 'expected static ID queries in app.js');
  for (const id of queriedIds) {
    assert.ok(htmlIds.has(id), `Expected #${id} in public/index.html`);
  }
});

test('HTML landmarks, headings, dialogs, and manifest theme colors are consistent', () => {
  assert.equal(manifestJson.theme_color, '#EDEDEF');
  assert.equal(manifestJson.background_color, '#EDEDEF');
  assert.match(indexHtml, /<meta name="theme-color" content="#EDEDEF">/);
  assert.match(stylesCss, /--bg:\s*#EDEDEF/);

  // Every screen <main> has an <h1>
  const mains = [...indexHtml.matchAll(/<main\b[\s\S]*?<\/main>/g)].map((m) => m[0]);
  assert.equal(mains.length, 3);
  for (const mainBlock of mains) {
    assert.match(mainBlock, /<h1\b/, 'Each <main> screen should contain an <h1> heading');
  }

  // Both modal dialogs use aria-labelledby pointing to an <h2>
  assert.match(indexHtml, /aria-labelledby="settings-title"[\s\S]*?<h2 id="settings-title"/);
  assert.match(indexHtml, /aria-labelledby="bigqr-title"[\s\S]*?<h2 id="bigqr-title"/);

  // Safari list semantics preserved on unstyled speaker list
  assert.match(indexHtml, /<ul id="speaker-names"[^>]*\brole="list"/);

  // Slider keyboard focus indicator present
  assert.match(stylesCss, /\.bar-range:has\(:focus-visible\)/);
});

// ------------------------------------------------------------------ 3. GlyphField tests

test('GlyphField draws deterministically, handles negative times and color updates, and cleans up', () => {
  const ops = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        className: '',
        width: 0,
        height: 0,
        setAttribute() {},
        getContext() {
          return {
            fillStyle: '',
            globalAlpha: 1,
            font: '',
            textAlign: '',
            textBaseline: '',
            setTransform() {},
            clearRect() { ops.push(['clear']); },
            fillText(ch, x, y) { ops.push([ch, Math.round(x), Math.round(y), this.fillStyle]); },
          };
        },
      };
    },
  };

  try {
    const host = {
      clientWidth: 320,
      clientHeight: 200,
      canvas: null,
      append(el) { this.canvas = el; },
    };
    const field = new GlyphField(host);
    field.update(12.34, 0.4, ['#fff', '#f0f', '#0ff', '#ff0']);
    const firstSnapshot = JSON.stringify(ops);
    assert.ok(ops.length > 5);
    const glyphDraws = ops.filter((op) => op[0] !== 'clear');
    assert.ok(glyphDraws.some(([, x, y]) => x !== y), 'GlyphField must draw across 2D (x !== y), not just diagonal');

    // Calling again in the same 12fps tick with identical colors does not redraw
    ops.length = 0;
    field.update(12.35, 0.4, ['#fff', '#f0f', '#0ff', '#ff0']);
    assert.equal(ops.length, 0);

    // Changing colors in the same tick DOES redraw (important for reduced-motion t=0)
    field.update(12.35, 0, ['#111', '#222', '#333', '#444']);
    assert.ok(ops.length > 5);

    // Another GlyphField at the exact same timestamp draws the exact same glyphs
    ops.length = 0;
    const field2 = new GlyphField(host);
    field2.update(12.34, 0.4, ['#fff', '#f0f', '#0ff', '#ff0']);
    assert.equal(JSON.stringify(ops), firstSnapshot);

    // Negative clock values do not throw or produce NaN
    ops.length = 0;
    field2.update(-45.6, 0.2);
    assert.ok(ops.length > 1);

    field.destroy();
    field2.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

// ------------------------------------------------------------------ 4. Minimal DOM harness for controller tests

class MiniClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromAttr(str) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name) { return this.set.has(name); }
}

class MiniStyle {
  constructor() { this.props = new Map(); }
  setProperty(k, v) { this.props.set(k, String(v)); }
  getPropertyValue(k) { return this.props.get(k) || ''; }
}

class MiniElement {
  constructor(tagName = 'div', ownerDocument = null) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.inert = false;
    this.value = '';
    this.title = '';
    this.tabIndex = 0;
    this.selectionStart = null;
    this.dataset = {};
    this.attributes = new Map();
    this.classList = new MiniClassList(this);
    this.style = new MiniStyle();
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this._text = '';
    this.clientWidth = 300;
    this.clientHeight = 200;
    this.files = null;
  }

  get className() { return [...this.classList.set].join(' '); }
  set className(v) { this.classList._syncFromAttr(v); }

  get src() { return this.attributes.get('src') || ''; }
  set src(v) { this.attributes.set('src', String(v)); }

  get min() { return this.attributes.get('min') || '0'; }
  set min(v) { this.attributes.set('min', String(v)); }
  get max() { return this.attributes.get('max') || '100'; }
  set max(v) { this.attributes.set('max', String(v)); }

  get offsetParent() {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (cur.hidden) return null;
    }
    return this.parentElement;
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return (this._text || '') + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }

  set innerHTML(html) {
    this.children = [];
    this._text = '';
    for (const m of String(html).matchAll(/<([a-z0-9-]+)([^>]*)><\/\1>/gi)) {
      const child = new MiniElement(m[1], this.ownerDocument);
      const cls = m[2].match(/\bclass="([^"]+)"/);
      if (cls) child.className = cls[1];
      this.append(child);
    }
  }

  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === 'id') this.id = val;
    else if (k === 'class') this.className = val;
    else if (k === 'hidden') this.hidden = true;
    else if (k === 'value') this.value = val;
    else if (k === 'checked') this.checked = true;
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = val;
    }
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === 'hidden') this.hidden = false;
  }

  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        const span = new MiniElement('#text', this.ownerDocument);
        span._text = n;
        span.parentElement = this;
        this.children.push(span);
      } else if (n && n.tagName === '#FRAGMENT') {
        this.append(...n.children);
      } else if (n) {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  cloneNode(deep = false) {
    const copy = new MiniElement(this.tagName, this.ownerDocument);
    copy.id = this.id;
    copy.hidden = this.hidden;
    copy.disabled = this.disabled;
    copy.checked = this.checked;
    copy.value = this.value;
    copy._text = this._text;
    copy.dataset = { ...this.dataset };
    copy.attributes = new Map(this.attributes);
    copy.className = this.className;
    if (deep) {
      for (const ch of this.children) copy.append(ch.cloneNode(true));
    }
    return copy;
  }

  focus() {
    if (this.ownerDocument && !this.disabled && !this.hidden) {
      this.ownerDocument.activeElement = this;
    }
    this.dispatchEvent({ type: 'focus' });
  }
  select() {}
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', target: this, currentTarget: this, preventDefault() {} });
  }

  addEventListener(type, fn, opts) {
    if (opts?.signal?.aborted) return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    opts?.signal?.addEventListener('abort', () => this.listeners.get(type)?.delete(fn), { once: true });
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    const e = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      target: this,
      currentTarget: this,
      ...ev,
    };
    for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e);
    return !e.defaultPrevented;
  }

  matches(sel) {
    if (sel.includes(',')) return sel.split(',').some((s) => this.matches(s));
    const parts = sel.trim().split(/\s+/);
    const last = parts.at(-1);
    if (!matchSimple(this, last)) return false;
    if (parts.length === 1) return true;
    const ancestorSel = parts.slice(0, -1).join(' ');
    for (let p = this.parentElement; p; p = p.parentElement) {
      if (p.matches && p.matches(ancestorSel)) return true;
    }
    return false;
  }

  closest(sel) {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (cur.matches && cur.matches(sel)) return cur;
    }
    return null;
  }

  querySelectorAll(sel) {
    const groups = sel.split(',').map((s) => s.trim());
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.tagName !== '#TEXT' && groups.some((g) => ch.matches(g))) out.push(ch);
        if (ch.tagName !== 'TEMPLATE') walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  getContext() { return null; }
}

function matchSimple(el, token) {
  let rem = token;
  if (rem.startsWith('#')) {
    const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
    if (!m || el.id !== m[1]) return false;
    rem = rem.slice(m[0].length);
  } else if (/^[a-zA-Z0-9]+/.test(rem)) {
    const m = rem.match(/^[a-zA-Z0-9]+/);
    if (el.tagName !== m[0].toUpperCase()) return false;
    rem = rem.slice(m[0].length);
  }
  for (const cls of rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!el.classList.contains(cls[1])) return false;
  }
  for (const attr of rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:=['"]?([^'"\]]+)['"]?)?\]/g)) {
    const [, name, expected] = attr;
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (!(camel in el.dataset)) return false;
      if (expected !== undefined && el.dataset[camel] !== expected) return false;
    } else {
      if (!el.attributes.has(name)) return false;
      if (expected !== undefined && el.attributes.get(name) !== expected) return false;
    }
  }
  return true;
}

function parseHtmlIntoBody(html, doc) {
  const bodyMatch = html.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const body = new MiniElement('body', doc);
  const screenAttr = bodyMatch[1].match(/data-screen="([^"]+)"/);
  if (screenAttr) body.dataset.screen = screenAttr[1];

  const voidTags = new Set(['input', 'img', 'meta', 'link', 'br', 'hr']);
  const stack = [body];
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)((?:\s+[a-zA-Z0-9_:-]+(?:="[^"]*")?)*)\s*\/?>/g;
  let lastIndex = 0;
  for (const m of bodyMatch[2].matchAll(tagRe)) {
    const textBetween = bodyMatch[2].slice(lastIndex, m.index).trim();
    if (textBetween && stack.at(-1)) {
      const top = stack.at(-1);
      if (top.children.length === 0) top._text += textBetween;
    }
    lastIndex = m.index + m[0].length;
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const tag = m[2].toLowerCase();
    if (tag === 'script') continue;
    const el = new MiniElement(tag, doc);
    const attrs = m[3] || '';
    for (const a of attrs.matchAll(/([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g)) {
      el.setAttribute(a[1], a[2] ?? '');
    }
    if (tag === 'template') {
      const frag = new MiniElement('#fragment', doc);
      el.content = frag;
      stack.at(-1).append(el);
      stack.push(frag);
      continue;
    }
    stack.at(-1).append(el);
    if (!voidTags.has(tag) && !m[0].endsWith('/>')) stack.push(el);
  }
  return body;
}

function mountTestDom(t, {
  search = '',
  throwStorage = false,
  withRtc = false,
  displayStream = null,
  ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
} = {}) {
  const sockets = [];
  const xhrs = [];
  const wakeLocks = [];
  const workletModules = [];
  const workletNodes = [];
  const rtcPeers = [];

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    serverOpen() {
      this.readyState = 1;
      this.onopen?.();
    }
    serverSend(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    serverSendBinary(buf) {
      this.onmessage?.({ data: buf });
    }
  }

  class FakeXHR {
    constructor() {
      this.upload = {};
      this.headers = {};
      this.aborted = false;
      this.status = 0;
      this.responseText = '';
      xhrs.push(this);
    }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) { this.body = body; }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name, options) {
      this.ctx = ctx;
      this.name = name;
      this.options = options;
      this.connectedTo = [];
      this.disconnected = false;
      this.posted = [];
      this.port = {
        onmessage: null,
        postMessage: (msg) => { this.posted.push(msg); },
      };
      workletNodes.push(this);
    }
    connect(dest) {
      this.connectedTo.push(dest);
      return dest;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  class FakeRTCPeerConnection {
    constructor(config) {
      this.config = config;
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'complete';
      this.signalingState = 'stable';
      this.localDescription = null;
      this.closed = false;
      rtcPeers.push(this);
    }
    createDataChannel(label, opts) {
      this.channel = {
        label,
        opts,
        readyState: 'connecting',
        binaryType: 'arraybuffer',
        close() { this.readyState = 'closed'; },
      };
      return this.channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = 'have-local-offer';
    }
    async setRemoteDescription() {
      this.signalingState = 'stable';
    }
    close() { this.closed = true; this.connectionState = 'closed'; }
  }

  let allowAudioResume = true;

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = { kind: 'destination' };
      this._listeners = new Set();
      this.audioWorklet = {
        async addModule(url) {
          workletModules.push(url);
        },
      };
    }
    createMediaStreamSource() {
      return { connect(n) { return n; }, disconnect() {} };
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect(n) { return n; },
        disconnect() {},
      };
    }
    createAnalyser() {
      return {
        fftSize: 1024,
        smoothingTimeConstant: 0.5,
        connect(n) { return n; },
        disconnect() {},
        getByteTimeDomainData(arr) { arr.fill(128); },
        getByteFrequencyData(arr) { arr.fill(0); },
      };
    }
    createBuffer(ch, len, sr) {
      const data = Array.from({ length: ch }, () => new Float32Array(len));
      return { numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr, getChannelData: (c) => data[c] };
    }
    createBufferSource() {
      return { playbackRate: { value: 1 }, connect(n) { return n; }, disconnect() {}, start() {}, stop() {} };
    }
    createOscillator() {
      return { frequency: { value: 440 }, connect(n) { return n; }, disconnect() {}, start() {}, stop() {} };
    }
    resume() {
      if (!allowAudioResume) return Promise.reject(new Error('NotAllowedError'));
      this.state = 'running';
      for (const fn of this._listeners) fn();
      return Promise.resolve();
    }
    suspend() {
      this.state = 'suspended';
      return Promise.resolve();
    }
    addEventListener(type, fn) {
      if (type === 'statechange') this._listeners.add(fn);
    }
    decodeAudioData(_ab, ok) {
      const buf = this.createBuffer(2, 48000 * 120, 48000);
      ok(buf);
      return Promise.resolve(buf);
    }
  }

  const makeStore = () => {
    const map = new Map();
    return {
      getItem(k) {
        if (throwStorage) throw new Error('QuotaExceededError');
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        if (throwStorage) throw new Error('QuotaExceededError');
        map.set(k, String(v));
      },
      removeItem(k) {
        if (throwStorage) throw new Error('QuotaExceededError');
        map.delete(k);
      },
    };
  };

  const doc = new MiniElement('#document');
  doc.title = 'Joint Speaker';
  doc.hidden = false;
  doc.visibilityState = 'visible';
  doc.documentElement = new MiniElement('html', doc);
  doc.body = parseHtmlIntoBody(indexHtml, doc);
  doc.append(doc.body);
  doc.activeElement = doc.body;
  doc.createElement = (tag) => new MiniElement(tag, doc);

  const parsedUrl = new URL(`http://localhost:3000/${search}`);
  const win = {
    location: {
      protocol: parsedUrl.protocol,
      host: parsedUrl.host,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      origin: parsedUrl.origin,
      search: parsedUrl.search,
    },
    history: {
      replaced: [],
      replaceState(_s, _t, url) { this.replaced.push(url); },
    },
    localStorage: makeStore(),
    sessionStorage: makeStore(),
    AudioContext: FakeAudioContext,
    __jointSpeakerRtcOptions: withRtc
      ? { loadOpus: async () => ({ createDecoder: async () => ({ decodeFloat: () => new Float32Array(960), decodePacketLossFloat: () => new Float32Array(960), free() {} }) }) }
      : undefined,
    isSecureContext: true,
    devicePixelRatio: 1,
    scrollTo() {},
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
  };

  let pendingWakeResolve = null;
  const nav = {
    userAgent: ua,
    maxTouchPoints: /iPhone|iPad/.test(ua) ? 5 : 0,
    mediaDevices: displayStream
      ? { getDisplayMedia: async () => displayStream }
      : undefined,
    clipboard: {
      copied: null,
      writeText(t2) { this.copied = t2; return Promise.resolve(); },
    },
    wakeLock: {
      request() {
        return new Promise((resolve) => {
          const lock = {
            released: false,
            listeners: [],
            addEventListener(_ev, fn) { this.listeners.push(fn); },
            release() {
              this.released = true;
              for (const fn of this.listeners) fn();
              return Promise.resolve();
            },
          };
          wakeLocks.push(lock);
          pendingWakeResolve = () => resolve(lock);
        });
      },
    },
  };

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    location: globalThis.location,
    history: globalThis.history,
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    MediaStream: globalThis.MediaStream,
    RTCPeerConnection: globalThis.RTCPeerConnection,
    WebSocket: globalThis.WebSocket,
    XMLHttpRequest: globalThis.XMLHttpRequest,
    fetch: globalThis.fetch,
    confirm: globalThis.confirm,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  globalThis.window = win;
  globalThis.document = doc;
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  globalThis.location = win.location;
  globalThis.history = win.history;
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.MediaStream = class FakeMediaStream { constructor(tracks = []) { this.tracks = tracks; } };
  globalThis.RTCPeerConnection = withRtc ? FakeRTCPeerConnection : undefined;
  globalThis.WebSocket = FakeWebSocket;
  globalThis.XMLHttpRequest = FakeXHR;
  globalThis.confirm = () => true;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.fetch = async (url) => {
    if (url === '/api/info') {
      return { ok: true, json: async () => ({ lan: ['http://192.168.1.50:3000'], port: 3000 }) };
    }
    return { ok: true, headers: { get: () => '0' }, arrayBuffer: async () => new ArrayBuffer(64) };
  };

  const S = initApp();
  t.after(() => {
    S.destroy();
    globalThis.window = saved.window;
    globalThis.document = saved.document;
    Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true, writable: true });
    globalThis.location = saved.location;
    globalThis.history = saved.history;
    globalThis.AudioContext = saved.AudioContext;
    globalThis.AudioWorkletNode = saved.AudioWorkletNode;
    globalThis.MediaStream = saved.MediaStream;
    globalThis.RTCPeerConnection = saved.RTCPeerConnection;
    globalThis.WebSocket = saved.WebSocket;
    globalThis.XMLHttpRequest = saved.XMLHttpRequest;
    globalThis.fetch = saved.fetch;
    globalThis.confirm = saved.confirm;
    globalThis.requestAnimationFrame = saved.requestAnimationFrame;
    globalThis.cancelAnimationFrame = saved.cancelAnimationFrame;
  });

  return {
    S,
    doc,
    win,
    nav,
    sockets,
    xhrs,
    wakeLocks,
    workletModules,
    workletNodes,
    rtcPeers,
    resolveWakeLock: () => pendingWakeResolve?.(),
    setAllowAudioResume: (v) => { allowAudioResume = v; },
  };
}

// ------------------------------------------------------------------ 5. Controller & UI integration tests

test('startup ?room= populates code input and paste normalizes full invite URLs', (t) => {
  const { doc } = mountTestDom(t, { search: '?room=wxyz' });
  const input = doc.querySelector('#code-input');
  const cells = doc.querySelectorAll('.otp-cell');
  assert.equal(input.value, 'WXYZ');
  assert.deepEqual(cells.map((c) => c.textContent), ['W', 'X', 'Y', 'Z']);

  // Paste an invite URL with spaces into #code-input
  input.dispatchEvent({
    type: 'paste',
    clipboardData: { getData: () => '  http://192.168.1.50:3000/?r=klmn  ' },
  });
  assert.equal(input.value, 'KLMN');
  assert.deepEqual(cells.map((c) => c.textContent), ['K', 'L', 'M', 'N']);
});

test('private browsing storage errors do not break nudge slider, reset button, or speaker name', (t) => {
  const { S, doc, sockets } = mountTestDom(t, { search: '?r=ABCD', throwStorage: true });
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  assert.equal(sockets.length, 1);
  sockets[0].serverOpen();
  sockets[0].serverSend({
    type: 'welcome',
    role: 'listener',
    room: 'ABCD',
    state: {
      room: 'ABCD',
      delay: 1000,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 2,
    },
  });

  doc.querySelector('#timing-btn').click();
  assert.equal(doc.querySelector('#settings').hidden, false);
  assert.equal(doc.querySelector('#listen').inert, true);

  const nudgeInput = doc.querySelector('.nudge');
  const resetBtn = doc.querySelector('.nudge-reset');
  assert.equal(resetBtn.hidden, true);

  nudgeInput.value = '35';
  nudgeInput.dispatchEvent({ type: 'input' });
  assert.equal(S.scheduler.nudgeMs, 35);
  assert.equal(doc.querySelector('.nudge-val').textContent, '+35 ms');
  assert.equal(resetBtn.hidden, false);

  resetBtn.click();
  assert.equal(S.scheduler.nudgeMs, 0);
  assert.equal(doc.querySelector('.nudge-val').textContent, '0 ms');
  assert.equal(resetBtn.hidden, true);

  const nameInput = doc.querySelector('#speaker-name');
  nameInput.value = 'Kitchen iPhone';
  doc.querySelector('#settings-close').click();
  assert.equal(S.name, 'Kitchen iPhone');
  assert.equal(doc.querySelector('#listen').inert, false);
});

test('listener clears stale song duration/progress when host leaves while paused and handles no-room cleanly', async (t) => {
  const { S, doc, sockets, wakeLocks, resolveWakeLock } = mountTestDom(t, { search: '?r=ABCD' });
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  const ws = sockets[0];
  ws.serverOpen();
  ws.serverSend({
    type: 'welcome',
    role: 'listener',
    room: 'ABCD',
    state: {
      room: 'ABCD',
      delay: 1000,
      live: { on: false },
      track: { id: 't1', name: 'Sunset Groove', url: '/track/ABCD/t1' },
      playback: { playing: false, startAt: 0, offset: 45, pauseAt: 0 },
      hostOnline: true,
      speakers: 2,
    },
  });

  // Wait for async loadTrack decode
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(S.file.trackId, 't1');
  assert.equal(doc.querySelector('#card-big').textContent, '0:45');
  assert.equal(doc.querySelector('#np-dur').textContent, '-1:15');
  assert.equal(doc.querySelector('#np-fill').style.width, '37.5%');

  // Now host disconnects while song is paused: #np-dur and #np-fill must clear!
  ws.serverSend({
    type: 'state',
    state: {
      room: 'ABCD',
      delay: 1000,
      live: { on: false },
      track: { id: 't1', name: 'Sunset Groove', url: '/track/ABCD/t1' },
      playback: { playing: false, startAt: 0, offset: 45, pauseAt: 0 },
      hostOnline: false,
      speakers: 1,
    },
  });
  assert.equal(doc.querySelector('#now-title').textContent, 'Host left');
  assert.equal(doc.querySelector('#card-big').textContent, '—');
  assert.equal(doc.querySelector('#np-dur').textContent, '');
  assert.equal(doc.querySelector('#np-fill').style.width, '0%');

  // If room expires on reconnect after having joined, shows toast rather than invalid-input error
  ws.serverSend({ type: 'error', code: 'no-room', message: 'No party with that code' });
  assert.equal(doc.body.dataset.screen, 'home');
  assert.equal(doc.querySelector('#code-input').getAttribute('aria-invalid'), null);
  assert.match(doc.querySelector('.island-text').textContent, /party ended/i);

  // Wake lock resolving AFTER leave() is immediately released (no leak)
  resolveWakeLock();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wakeLocks[0].released, true);
  assert.equal(S.wakeLock, null);
});

test('host resolves LAN QR invite, surfaces guest RTT/paused state, and aborts upload on cancel or leave', async (t) => {
  const { S, doc, sockets, xhrs } = mountTestDom(t, {
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });
  doc.querySelector('#host-btn').click();
  const ws = sockets[0];
  ws.serverOpen();
  ws.serverSend({
    type: 'welcome',
    role: 'host',
    room: 'WXYZ',
    hostKey: 'secret-key',
    state: {
      room: 'WXYZ',
      delay: 1000,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 3,
    },
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(S.inviteLink, 'http://192.168.1.50:3000/?r=WXYZ');
  assert.equal(doc.title, 'Party WXYZ · Host — Joint Speaker');

  // Members update highlights paused speaker and shows RTT on active speaker
  ws.serverSend({
    type: 'members',
    members: [
      { id: 'h', name: 'Host', host: true, audio: 'ready', rtt: 2 },
      { id: 'g1', name: 'Alex iPhone', host: false, audio: 'ready', rtt: 14 },
      { id: 'g2', name: 'Sam Android', host: false, audio: 'paused', rtt: 22 },
    ],
  });
  assert.equal(doc.querySelector('#host-sub').textContent, '3 speakers connected · 1 paused');
  const memberItems = doc.querySelectorAll('#speaker-names li');
  assert.equal(memberItems.length, 3);
  assert.match(memberItems[1].textContent, /Alex iPhone.*Connected · 14 ms/);
  assert.match(memberItems[2].textContent, /Sam Android.*Sound paused/);
  assert.equal(memberItems[2].querySelector('small').classList.contains('warn'), true);

  // Start uploading a song file, check progress bar, and cancel it via #upload-cancel
  const fileInput = doc.querySelector('#file-empty .file-input');
  fileInput.files = [{ name: 'My Favorite Track.mp3', size: 4 * 1024 * 1024, type: 'audio/mpeg' }];
  fileInput.dispatchEvent({ type: 'change' });
  assert.equal(xhrs.length, 1);
  assert.equal(doc.querySelector('#upload-box').hidden, false);
  assert.equal(doc.querySelector('#upload-name').textContent, 'My Favorite Track');

  xhrs[0].upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
  assert.equal(doc.querySelector('#upload-progress').getAttribute('aria-valuenow'), '25');

  doc.querySelector('#upload-cancel').click();
  assert.equal(xhrs[0].aborted, true);
  assert.equal(S.upload, null);
  assert.equal(doc.querySelector('#upload-box').hidden, true);

  // Leaving party also aborts any active upload
  fileInput.files = [{ name: 'Second Song.mp3', size: 2 * 1024 * 1024, type: 'audio/mpeg' }];
  fileInput.dispatchEvent({ type: 'change' });
  assert.equal(xhrs.length, 2);
  doc.querySelector('#host [data-leave]').click();
  assert.equal(xhrs[1].aborted, true);
  assert.equal(doc.body.dataset.screen, 'home');
  assert.equal(doc.title, 'Joint Speaker');
});

test('host auto-tune nudge is applied exactly, shown on the slider, and reported back', (t) => {
  const { S, doc, sockets } = mountTestDom(t, { search: '?r=ABCD' });
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  const ws = sockets[0];
  ws.serverOpen();
  ws.serverSend({
    type: 'welcome',
    role: 'listener',
    room: 'ABCD',
    state: {
      room: 'ABCD', delay: 1000, live: { on: false }, track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 }, hostOnline: true, speakers: 2,
    },
  });

  ws.serverSend({ type: 'nudge', nudge: 17 });
  assert.equal(S.scheduler.nudgeMs, 17);
  assert.equal(doc.querySelector('.nudge-val').textContent, '+17 ms');
  const status = ws.sent.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.nudge, 17);

  ws.serverSend({ type: 'nudge', nudge: 'bad' });
  assert.equal(S.scheduler.nudgeMs, 17);
});

test('suspended listener queues incoming sound check until audio is resumed and server-busy unlocks home UI', (t) => {
  const { S, doc, sockets, setAllowAudioResume } = mountTestDom(t, { search: '?r=ABCD' });
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  const ws = sockets[0];
  ws.serverOpen();
  // Sync clock with 3 pongs
  for (let i = 0; i < 3; i++) ws.serverSend({ type: 'pong', t0: performance.now(), ts: performance.now() });

  ws.serverSend({
    type: 'welcome',
    role: 'listener',
    room: 'ABCD',
    state: {
      room: 'ABCD',
      delay: 1000,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 2,
    },
  });

  // Simulate iOS suspending AudioContext when screen locks (auto-resume blocked without user gesture)
  setAllowAudioResume(false);
  S.ctx.state = 'suspended';
  let beepCalls = 0;
  S.scheduler.beeps = () => { beepCalls++; };

  ws.serverSend({ type: 'beeps', at: S.clock.now() + 800, count: 12, interval: 500 });
  assert.equal(beepCalls, 0);
  assert.notEqual(S.pendingCheck, null);
  assert.equal(doc.querySelector('#resume').hidden, false);

  // User taps Resume sound -> user gesture permits resume -> queued sound check plays!
  setAllowAudioResume(true);
  doc.querySelector('#resume-btn').click();
  assert.equal(S.ctx.state, 'running');
  assert.equal(beepCalls, 1);
  assert.equal(S.pendingCheck, null);
  assert.equal(doc.querySelector('#resume').hidden, true);

  // Leave and verify clicking [data-leave] does not trigger unlockOnGesture resume before leaving
  S.ctx.state = 'suspended';
  let resumeAttempts = 0;
  const origResume = S.ctx.resume.bind(S.ctx);
  S.ctx.resume = () => {
    resumeAttempts++;
    return origResume();
  };
  const leaveBtn = doc.querySelector('#listen [data-leave]');
  doc.dispatchEvent({ type: 'pointerdown', target: leaveBtn });
  assert.equal(resumeAttempts, 0);
  leaveBtn.click();

  // Verify server-busy on host start unlocks home controls cleanly
  doc.querySelector('#host-btn').click();
  assert.equal(doc.querySelector('#host-btn').disabled, true);
  const hostWs = sockets.at(-1);
  hostWs.serverOpen();
  hostWs.serverSend({ type: 'error', code: 'server-busy', message: 'Too many active parties right now' });
  assert.equal(doc.body.dataset.screen, 'home');
  assert.equal(doc.querySelector('#host-btn').disabled, false);
  assert.match(doc.querySelector('.island-text').textContent, /Too many active parties/i);
});

test('reconnects immediately on online/visibilitychange and handles host room replacement', (t) => {
  const { S, doc, sockets } = mountTestDom(t, {
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });
  doc.querySelector('#host-btn').click();
  sockets[0].serverOpen();
  sockets[0].serverSend({
    type: 'welcome',
    role: 'host',
    room: 'ABCD',
    hostKey: 'hk1',
    state: {
      room: 'ABCD',
      delay: 1000,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 1,
    },
  });
  assert.equal(S.connected, true);

  // Unexpected network drop
  sockets[0].close(1006, 'network lost');
  assert.equal(S.connected, false);
  assert.equal(doc.querySelector('#host-sub').textContent, 'Reconnecting…');
  assert.equal(sockets.length, 1); // waiting on backoff timer

  // Browser fires 'online' -> immediate reconnect without waiting for backoff timer
  doc.dispatchEvent({ type: 'online' });
  assert.equal(sockets.length, 2);
  sockets[1].serverOpen();
  // Simulate server restart assigning a new room code
  sockets[1].serverSend({
    type: 'welcome',
    role: 'host',
    room: 'NEWP',
    hostKey: 'hk2',
    state: {
      room: 'NEWP',
      delay: 1000,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 1,
    },
  });
  assert.equal(S.connected, true);
  assert.equal(S.room, 'NEWP');
  assert.equal(doc.querySelector('#host-code').textContent, 'NEWP');
  assert.match(doc.querySelector('.island-text').textContent, /Started new party NEWP/);
});

test('scrubber seekLockUntil prevents snap-back until server state arrives', async (t) => {
  const { S, doc, sockets } = mountTestDom(t, {
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });
  doc.querySelector('#host-btn').click();
  const ws = sockets[0];
  ws.serverOpen();
  ws.serverSend({
    type: 'welcome',
    role: 'host',
    room: 'SEEK',
    hostKey: 'hk',
    state: {
      room: 'SEEK',
      delay: 1000,
      live: { on: false },
      track: { id: 'song1', name: 'Test Track', url: '/track/SEEK/song1' },
      playback: { playing: false, startAt: 0, offset: 10, pauseAt: 0 },
      hostOnline: true,
      speakers: 1,
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(S.file.duration, 120);
  assert.equal(doc.querySelector('#t-pos').textContent, '0:10');

  // Host drags scrubber to 50% (1:00) and releases
  const seek = doc.querySelector('#seek');
  seek.value = '500';
  seek.dispatchEvent({ type: 'input' });
  assert.equal(doc.querySelector('#t-pos').textContent, '1:00');
  assert.equal(seek.getAttribute('aria-valuetext'), '1:00 of 2:00');

  seek.dispatchEvent({ type: 'change' });
  assert.deepEqual(ws.sent.at(-1), { type: 'seek', offset: 60 });

  // Before server replies with updated offset, members message triggers renderHost():
  // scrubber must NOT snap back to 0:10!
  ws.serverSend({ type: 'members', members: [] });
  assert.equal(seek.value, '500');
  assert.equal(doc.querySelector('#t-pos').textContent, '1:00');

  // Once server broadcasts new state, seekLockUntil clears and reflects server offset
  ws.serverSend({
    type: 'state',
    state: {
      room: 'SEEK',
      delay: 1000,
      live: { on: false },
      track: { id: 'song1', name: 'Test Track', url: '/track/SEEK/song1' },
      playback: { playing: false, startAt: 0, offset: 60, pauseAt: 0 },
      hostOnline: true,
      speakers: 1,
    },
  });
  assert.equal(S.seekLockUntil, 0);
  assert.equal(doc.querySelector('#t-pos').textContent, '1:00');
});

test('Phase 2: multi-guest WebRTC (speakers >= 2), direct iPhone ws-opus routing, and playback worklet lifecycle', async (t) => {
  const { S, doc, sockets, workletModules, workletNodes, rtcPeers } = mountTestDom(t, {
    search: '?r=OPUS',
    withRtc: true,
  });
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  await new Promise((r) => setTimeout(r, 10));

  // Verify playback-worklet.js loaded and attached to S.out on join
  assert.deepEqual(workletModules, ['/playback-worklet.js']);
  assert.equal(workletNodes.length, 1);
  assert.equal(workletNodes[0].name, 'playback-processor');
  assert.deepEqual(workletNodes[0].options, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  assert.equal(workletNodes[0].connectedTo[0], S.out);

  const ws = sockets[0];
  ws.serverOpen();
  for (let i = 0; i < 3; i++) ws.serverSend({ type: 'pong', t0: performance.now(), ts: performance.now() });

  // Multi-guest party (5 speakers = host + 4 guests) with st.live.rtc = true MUST negotiate WebRTC
  ws.serverSend({
    type: 'welcome',
    role: 'listener',
    room: 'OPUS',
    state: {
      room: 'OPUS',
      delay: 60,
      live: { on: true, source: 'iphone', startedAt: 5000, delay: 60, rtc: true, transport: 'opus' },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 5,
    },
  });

  assert.equal(rtcPeers.length, 1, 'Multi-guest (speakers >= 2) must create RTCPeerConnection');
  assert.equal(doc.querySelector('#now-title').textContent, 'Low-latency Opus');
  assert.match(doc.querySelector('#card-top').textContent, /Multi-speaker sync/);

  // While WebRTC is not actively receiving yet (channel still connecting), fallback WS Opus v2 (byte[0] === 2) routes to handleWsOpus
  let wsOpusCalls = 0;
  S.live.handleWsOpus = async () => {
    wsOpusCalls++;
    return true; // firstFeedback -> triggers sendStatus()
  };
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(S.rtc.closed, false);
  assert.equal(ws.sent.some((m) => m.type === 'rtc-offer'), true);

  Object.defineProperty(S.rtc, 'receiving', { value: false, configurable: true });
  const opusV2Packet = new Uint8Array(20);
  opusV2Packet[0] = 2; // OPUS_V2_MAGIC
  opusV2Packet[1] = 1; // hasServerTs
  const sentBefore = ws.sent.length;
  ws.serverSendBinary(opusV2Packet.buffer);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wsOpusCalls, 1);
  assert.equal(ws.sent.at(-1).type, 'status');
  assert.ok(ws.sent.length > sentBefore);

  // Once WebRTC IS actively receiving, duplicate WS packets are ignored
  Object.defineProperty(S.rtc, 'receiving', { value: true, configurable: true });
  ws.serverSendBinary(opusV2Packet.buffer);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wsOpusCalls, 1);

  // Direct iPhone EmbeddedRelay mode (direct: true, rtc: undefined, transport: 'ws-opus'):
  // closes RTC peer, displays 'Direct from iPhone' + 'Low-latency Opus', and accepts WS Opus v2!
  ws.serverSend({
    type: 'state',
    state: {
      room: 'OPUS',
      delay: 45,
      live: { on: true, source: 'iphone', direct: true, startedAt: 6000, delay: 45, transport: 'ws-opus' },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 3,
    },
  });
  assert.equal(S.rtc, null);
  assert.equal(doc.querySelector('#now-title').textContent, 'Direct from iPhone');
  assert.match(doc.querySelector('#card-top').textContent, /Low-latency Opus/);
  ws.serverSendBinary(opusV2Packet.buffer);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wsOpusCalls, 2);

  // Leaving disconnects worklet & calls S.live.destroy(); re-joining attaches a fresh playback-processor node
  let liveDestroyed = false;
  S.live.destroy = () => { liveDestroyed = true; };
  doc.querySelector('#listen [data-leave]').click();
  assert.equal(liveDestroyed, true);
  assert.equal(S.playbackWorkletNode, null);

  doc.querySelector('#code-input').value = 'NEXT';
  doc.querySelector('#join-form').dispatchEvent({ type: 'submit' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(workletNodes.length, 2);
  assert.equal(workletNodes[1].name, 'playback-processor');
  assert.equal(S.playbackWorkletNode, workletNodes[1]);
});

test('Phase 2: host 40..2000 ms delay slider and 10 ms (480-frame) tab capture with bufferedAmount guard', async (t) => {
  const stoppedTracks = [];
  const fakeStream = {
    getAudioTracks: () => [{ addEventListener() {}, stop() { stoppedTracks.push('audio'); } }],
    getVideoTracks: () => [{ getSettings: () => ({ displaySurface: 'browser' }), addEventListener() {}, stop() { stoppedTracks.push('video'); } }],
    getTracks() { return [...this.getAudioTracks(), ...this.getVideoTracks()]; },
  };
  const { S, doc, sockets, workletModules, workletNodes } = mountTestDom(t, {
    displayStream: fakeStream,
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  });

  const delayInput = doc.querySelector('#delay');
  assert.equal(delayInput.getAttribute('min'), '40');
  assert.equal(delayInput.getAttribute('max'), '2000');
  assert.equal(delayInput.getAttribute('step'), '20');

  doc.querySelector('#host-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  const ws = sockets[0];
  ws.serverOpen();
  ws.serverSend({
    type: 'welcome',
    role: 'host',
    room: 'FAST',
    hostKey: 'hk',
    state: {
      room: 'FAST',
      delay: 140,
      live: { on: false },
      track: null,
      playback: { playing: false, startAt: 0, offset: 0, pauseAt: 0 },
      hostOnline: true,
      speakers: 2,
    },
  });

  assert.equal(doc.querySelector('#delay-val').textContent, '140 ms');
  assert.equal(delayInput.getAttribute('aria-valuetext'), '140 milliseconds');

  // Adjust delay slider down to 60 ms, then up to 1.2 s
  delayInput.value = '60';
  delayInput.dispatchEvent({ type: 'input' });
  assert.equal(doc.querySelector('#delay-val').textContent, '60 ms');
  assert.equal(delayInput.getAttribute('aria-valuetext'), '60 milliseconds');
  delayInput.dispatchEvent({ type: 'change' });
  assert.deepEqual(ws.sent.at(-1), { type: 'set', delay: 60 });

  delayInput.value = '1200';
  delayInput.dispatchEvent({ type: 'input' });
  assert.equal(doc.querySelector('#delay-val').textContent, '1.2 s');
  assert.equal(delayInput.getAttribute('aria-valuetext'), '1.2 seconds');

  // Start live tab capture and verify chunk: 480 (10 ms) + bufferedAmount threshold
  doc.querySelector('#live-start').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(workletModules.includes('/capture-worklet.js'));
  const capNode = workletNodes.find((n) => n.name === 'capture-processor');
  assert.ok(capNode, 'Expected capture-processor AudioWorkletNode');
  assert.deepEqual(capNode.options.processorOptions, { chunk: 480, channels: 2 });

  // Emit a 480-frame stereo Int16 chunk with 10 KB bufferedAmount (< 16384 threshold -> still sent!)
  ws.bufferedAmount = 10000;
  const beforeBinaryCount = ws.sent.filter((m) => m instanceof ArrayBuffer).length;
  const pcmAb = new Int16Array(480 * 2).buffer;
  capNode.port.onmessage({ data: pcmAb });
  const afterBinaryCount = ws.sent.filter((m) => m instanceof ArrayBuffer).length;
  assert.equal(afterBinaryCount, beforeBinaryCount + 1);

  S.playLocal = true;
  doc.querySelector('#live-stop').click();
  assert.ok(capNode.posted.includes('stop'));
});
