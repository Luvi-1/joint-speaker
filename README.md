# Joint Speaker

Turn every phone in the room into one big, synchronized speaker.

One device hosts the party. Friends scan a QR code (or type a 4-letter code) in their phone's browser — or join directly in the native iPhone app. Every phone plays the same audio at the exact same moment, so together they sound like one loud speaker. Each screen also turns into a coloured light that sways in step with all the others.

## Host directly from an iPhone (No Computer Needed)

The native iOS app (**JointSpeakerHost**, iOS 27+) includes a built-in HTTP, `TCP_NODELAY` WebSocket, and UDP server (`EmbeddedRelay`), so an iPhone can host a party anywhere over **home Wi-Fi** or its own **Personal Hotspot** without a Mac or external server.

1. Put your Apple team in `ios/Local.xcconfig` (not uploaded; e.g. `DEVELOPMENT_TEAM = ABCDE12345` and `JS_BUNDLE_PREFIX = com.yourname`), open `ios/JointSpeakerHost.xcodeproj` in Xcode 27 or later, and run **JointSpeakerHost** on your iPhone.
2. Keep **On This iPhone** selected (the default 1-tap mode) and tap **Start a party**. Allow Local Network access if iOS asks.
3. Have friends scan the QR code on your iPhone screen in Safari or Chrome and tap **Join party**.
4. Tap **Start streaming**, choose the full display in the system picker, and play music in any app.

**The host iPhone plays in sync too (experimental: Play in sync on this iPhone, on by default; it relies on undocumented iOS behaviour).** iOS plays Spotify on the host straight away, before any guest can. So the host joins its own party as one more speaker and plays the party's sound through the voice-call path, which has its own volume: the app turns the ordinary media volume down to its last step (Spotify's early sound all but disappears, while the capture still gets it at full level) and plays the call path at the volume you had. It needs microphone permission (nothing is recorded). If this iPhone keeps a single volume for both, it plays along quietly instead; if the stream goes silent while it plays along, it stops playing along on its own. Every phone, the host included, then plays each 10 ms frame at its capture time plus the shared party delay. The host screen shows that **Party delay**; tap **Test guest speakers** while streaming and, if this iPhone's clicks land late or early, slide **This iPhone's timing**.

### Native iPhone-to-iPhone Speaker Mode (`Join Speaker`)

A second iPhone with **JointSpeakerHost** installed can switch to **Join Speaker** (pasting the invite link or entering `host:port` + the 4-letter party code) to join as a native ultra-low-latency speaker:
- Registers directly over UDP (`JSUB` / `JACK`) and receives 10 ms Opus v2 frames (`JMED`) with RED redundant previous-frame recovery (falling back automatically to WebSocket if UDP is blocked).
- Decodes in hardware via `AVAudioConverter` into a 5 ms `AVAudioEngine` I/O buffer with continuous ±0.3% fractional resampling for drift-free multi-phone lockstep.

### Hosting via an External Relay (Optional)

You can also switch **JointSpeakerHost** to **Use External Relay** and point it at `npm start` running on a Mac or LAN server:
1. With Node.js 22 or newer, run `npm install`, then `npm start` on a computer on the same Wi-Fi, and copy the address printed under **On phones (Wi-Fi)**.
2. In **JointSpeakerHost**, select **Use External Relay**, enter that address, and tap **Start a party**.

The iPhone sends encrypted 10 ms Opus v2 frames (with RED previous-frame copies) over UDP to the relay, which fans them out over unordered WebRTC DataChannels to **any number of browser guests simultaneously** (and over `JMED` UDP to native iPhone speakers, or WebSocket Opus v2 if a browser blocks UDP). With one guest, playback starts with a **16 ms** `AudioWorklet` queue; with multiple guests, all speakers lock to a shared server deadline (**25–240 ms**, slewed smoothly from guest timing reports).

When the iPhone hosts directly, browser guests get the same 10 ms Opus frames over an unordered WebRTC DataChannel too (WebSocket only as a fallback), and every phone keeps the shared deadline (**35–240 ms**, set from the slowest phone's reported need).

## Host from a Mac browser

**Double-click `Start Joint Speaker.command`.** It starts the relay, opens Chrome straight into a new party, and keeps your Mac awake. Keep the Terminal window open during the party; close it to stop.

- If macOS asks whether to allow `node` to accept incoming connections, click **Allow**.
- Click **Invite** or the QR code to display it for the room.
- Friends scan the QR code with their phone camera and tap **Join party** on the **same Wi-Fi**.

Prefer the terminal? Run `npm install` once, then `npm start`, and open `http://localhost:3000` in Chrome.

## Stream from a browser

### Stream a tab (Spotify, YouTube, SoundCloud, anything)
On a computer (Chrome, Edge, Brave, or Arc):
1. Open open.spotify.com in another tab and log in. A free account works.
2. On the host page, click **Share a tab**, pick the Spotify tab, and keep **Also share tab audio** on.
3. Press play in Spotify. If the shared tab stays silent, the host page reminds you to press play.

Tab audio is captured in **10 ms** (`480`-frame) chunks and played on every phone (and the computer) together **140 ms** later by default. The **Delay** slider in **Settings** adjusts that buffer from **40 ms to 2 s** — lower it for near-instant response on fast Wi-Fi, or raise it if phones stutter on congested networks.

## Getting the sync tight

- Click **Sound check** (`Test guest speakers` on iOS) to play synchronized clicks across the room. Expand the speaker count to see which devices have joined and check their ping or audio state.
- **Auto-tune (iPhone host):** put the guest phones next to the host iPhone with their volume up, stop streaming, open the speaker list and tap **Auto-tune timing**. The host's microphone listens to each phone's clicks on its own, measures how late that phone's speaker really is, sets its **Timing** for you, then re-checks it and shows how many milliseconds are left.
- Guests can open **Speaker settings** to name their phone. If one device's hardware output sounds slightly late (for example over Bluetooth), slide **Timing** to the right until its clicks line up with the others (or tap **Reset** to return to `0 ms`). Each phone remembers its name and adjustment.
- Turn every phone's volume all the way up, and keep the screen on with the page open. Phones pause web audio when the screen locks.
- On iPhone, the silent switch is handled automatically on iOS 17 and later.

## How the sync works

1. **Shared clock:** each device pings the host/relay (`120 ms` lock-on burst, then every `1.5 s`), rejects high-RTT outliers, and tracks NTP midpoint offsets — putting devices within a few milliseconds of each other on Wi-Fi or Personal Hotspot.
2. **Timestamped audio & ring-buffer worklet:** every 10 ms frame carries its server playout deadline. Browser guests render live audio on the dedicated Web Audio thread via `PlaybackProcessor` (`public/playback-worklet.js`), eliminating main-thread scheduling jitter.
3. **Drift correction:** device audio clocks run slightly fast or slow. Each speaker measures sub-millisecond queue drift and resamples playback speed by up to ±0.3% (inaudible) to stay locked indefinitely.

## Files

| Path | What it does |
| --- | --- |
| `server.js` | Node HTTP server and WebSocket hub: rooms, clock pings, live-audio relay, QR codes |
| `realtime-media.js` | Multi-guest WebRTC DataChannel Opus v2 + `JSUB`/`JACK`/`JMED` UDP speaker relay |
| `public/audio.js` | Clock sync, drift-correcting scheduler, multi-guest/WS Opus v2 & PCM live receiver |
| `public/playback-worklet.js` | Continuous stereo ring-buffer `AudioWorkletProcessor` with drift resampling & gap crossfade |
| `public/realtime-audio.js` | Browser WebRTC DataChannel guest receiver and Opus WASM decoder |
| `public/capture-worklet.js` | Captures shared tab audio in 10 ms (`480`-frame) chunks on browser hosts |
| `public/app.js` | Screens, controls, state management, and WebSocket/WebRTC networking |
| `public/glyphs.js` | Deterministic shared-clock neon glyph canvas artwork |
| `public/index.html`, `public/styles.css` | Single-card responsive interface |
| `ios/JointSpeakerHost/` | Native Swift 6 iPhone app: `EmbeddedRelay` on-device server, `HostRoom` capture and play-along host, `NativeSpeaker` direct UDP speaker |

## Using it outside one Wi-Fi network

No router nearby? Turn on **Personal Hotspot** on the host iPhone and host directly from **JointSpeakerHost**. For remote internet parties, deploy this folder to any Node host that supports WebSockets (Render, Railway, Fly.io, etc.) over HTTPS.
