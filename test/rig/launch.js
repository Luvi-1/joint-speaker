// Starts a private Joint Speaker server and a silent Chrome with the virtual
// room (rig.js) loaded. Used by the sync tests and by `npm run rig`.

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');

/**
 * Starts the server under test: the computer server (server.js), or, with
 * PARTY_SERVER_BIN set, the iPhone app's built-in server compiled for the Mac
 * (see test/native/party-server-main.swift).
 */
export async function startServer(port, env = {}) {
  // PARTY_SERVER_PORT: test a server that is already running there (for
  // example the app in the iOS Simulator, which shares this Mac's network).
  if (process.env.PARTY_SERVER_PORT) return { proc: { kill() {} }, port, log: () => '' };
  const bin = process.env.PARTY_SERVER_BIN;
  const proc = bin
    ? spawn(bin, [String(port), path.join(root, 'public'), path.join(root, 'hub.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, ['server.js'], {
        cwd: root,
        env: { ...process.env, PORT: String(port), ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  let log = '';
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/healthz`)).ok) return { proc, port, log: () => log };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error(`Server did not start on port ${port}:\n${log}`);
}

/** Returns null when Chrome or the driver isn't available, so tests can skip. */
export async function startBrowser({ headless = true } = {}) {
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return null;
  }
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio', // the room is virtual: nothing should come out of this computer
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ];
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({ channel, headless, args });
    } catch {}
  }
  return null;
}

/** Opens the rig page, served from test/rig on the same address as the app. */
export async function openRig(browser, port) {
  const page = await browser.newPage();
  page.on('pageerror', (err) => console.error('  [rig page error]', err.message));
  await page.route('**/__rig/*', async (route) => {
    const name = path.basename(new URL(route.request().url()).pathname);
    try {
      const body = await readFile(path.join(here, name));
      const type = name.endsWith('.html') ? 'text/html' : 'text/javascript';
      await route.fulfill({ body, contentType: `${type}; charset=utf-8` });
    } catch {
      await route.fulfill({ status: 404, body: 'not found' });
    }
  });
  await page.goto(`http://localhost:${port}/__rig/rig.html`);
  await page.waitForFunction(() => window.rig && window.rig.setup);
  return page;
}
