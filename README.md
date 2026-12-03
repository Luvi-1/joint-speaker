# Joint Speaker

Turn every phone in the room into one big, synchronized speaker.

One device hosts the party: an iPhone with the Joint Speaker app (nothing else needed), or a laptop. Friends scan a QR code (or type a 4-letter code) in their phone's browser; they install nothing. Every phone then plays the same audio at the same moment, so together they sound like one loud speaker. Each screen also turns into a coloured light that changes in step with all the others.

## Start a party (Mac)

**Double-click `Start Joint Speaker.command`.** It starts everything, opens Chrome straight into a new party, and keeps your Mac awake. Keep the Terminal window it opens running during the party; close it to stop.

- If macOS asks whether to allow `node` to accept incoming connections, click **Allow**.
- To bring the invite up big, click **Invite** (or the QR code) and turn your laptop towards everyone.
- Friends scan the QR code with their phone camera and tap **Join**. Phones must be on the **same Wi-Fi** as your Mac.

Prefer the terminal? Run `npm install` once, then `npm start`, and open `http://localhost:3000` in Chrome.

## Start a party (iPhone, no laptop)

The iPhone app is the whole party in one phone. It carries its own server, so it needs no computer and no internet, and it can stream **whatever this iPhone is playing** — Spotify, YouTube, SoundCloud — to every phone.

1. Friends' phones must be able to reach the host iPhone. Either put every phone on the **same Wi-Fi**, or, anywhere else, turn on **Personal Hotspot** on the host iPhone and have friends join it like any Wi-Fi network.
2. Open **Joint Speaker** and tap **Start a party**. Friends scan the QR code with their camera and tap **Join**; they install nothing. The first time, iOS asks to let the app find devices on the local network: allow it, or friends can't connect.
3. On **Stream**, tap **Start streaming**, then **Start Broadcast** in the iOS sheet.
4. Open Spotify (or any music app) and press play. Every phone plays it a split second later, together.
5. The host iPhone plays in step as well: **Play on this iPhone too** is on unless you turn it off (see below). With it off, turn the host iPhone's own volume down: it plays the music immediately, so it would sound like an echo of everyone else.
6. Keep the phones next to the host iPhone for the first few seconds. When a new phone starts playing, the host iPhone lines it up by itself: every phone plays a short sound in turn and the host iPhone listens. To do it again at any time, tap **Sync**, then **Auto-sync**.

To stop, tap **Stop** in Joint Speaker, or the red pill at the top of the screen.

iOS shows a red recording pill while streaming; that's how it marks any app capturing sound. Only the sound is sent, never the screen. Apps that block screen recording (Apple Music, Netflix) stream as silence, and the host page says "Press play" when nothing is coming through.

Keep Joint Speaker open in the background (don't swipe it away): the party runs inside it. Install it with [the steps below](#install-the-iphone-app).

**Experimental: the streaming iPhone as a speaker too.** While streaming, the host page shows a **Play on this iPhone too** switch, which starts on. The app then plays the party's sound on this iPhone in step with the others, through the sound path iOS uses for calls. That path has a volume of its own, so the app does two things to Spotify's own, too-early sound: it turns the iPhone's ordinary volume down to its last step (the broadcast still receives Spotify at full level), and iOS turns other apps down further while a call path runs. The volume buttons then set how loud the party is on this iPhone, and the ordinary volume comes back when streaming stops. iOS asks for the microphone, because the call path needs it; nothing is recorded or sent. All of this relies on iOS behaviour Apple doesn't document, so try it before a party. The app watches for the two ways it could go wrong, a silent stream and an echo that keeps building, and stops playing along by itself if it sees one. Music through the call path sounds thinner than normal playback. A **Song** file (below) is the sure way to have the host iPhone in step: it never depends on this.

## Two ways to play music

### 1. Stream (Spotify, YouTube, SoundCloud, anything)
From the iPhone app, see above. On a laptop (Chrome, Edge or Brave):
1. Open open.spotify.com in another Chrome tab and log in. A free account works.
2. On the host page, click **Share a tab**, pick the Spotify tab, and keep **Also share tab audio** on.
3. Press play in Spotify. If the shared tab stays silent, the host page reminds you to press play.

Friends don't need Spotify or an account; their phones just play the sound.

Control the music in that tab as normal. Every phone (and the laptop) plays it about 1 second later, all together. The **Delay** slider in Settings sets that delay. Lower it for less lag, or raise it if phones stutter on a weak connection.

### 2. Play a song file
Pick an MP3/M4A/WAV from any device, including a phone acting as host. It's sent to every phone, and you get play, pause and seek controls. This mode has the tightest sync because each phone has the whole song in advance.

## Why an app, and why only iPhone?

A web page can't hear other apps, so streaming Spotify from a phone takes a real app. On iPhone, the app uses screen broadcasting (ReplayKit), which hands it the sound of every app. Android has a similar feature, but Spotify and most music apps opt out of it, so an Android app would mostly stream silence. Android phones still join and play along in the browser.

## Getting the sync tight

Every phone's speaker takes a slightly different time to turn a sample into sound, and Bluetooth speakers take far longer. The shared clock can't know that. **Auto-sync** measures it by ear and corrects it:

1. Put the phones next to the device that will listen, volume up, with the room fairly quiet.
2. On the host, tap **Sync**, then **Auto-sync**, and allow the microphone.
3. Each speaker plays a short sound in turn. The listening device hears how early or late each one really is, and every phone shifts itself to match. It takes about 10 to 20 seconds and ends with a line such as "All 5 speakers in sync, within 1 ms of each other."

Run it again when a phone joins, or when a phone switches to or from a Bluetooth speaker. Each phone remembers its setting.

- **By itself.** A device that can listen at any moment (the iPhone app, while it streams and plays along) lines up each new phone a few seconds after it starts playing, once per phone per party. A phone that isn't heard gets two tries.
- **Which device listens?** The host's. The iPhone app listens itself: while it streams with **Play on this iPhone too** on, and whenever it isn't streaming. A Mac host can always listen. Friends' phones in a browser can only listen on a secure (`https://`) page, which means only with the server [online](#put-the-server-online).
- **Distance counts.** Sound travels about 1 metre in 3 ms, so keep the phones within arm's reach of the listening device while it measures.
- **The phone that listens** is the reference: the others line up with its speaker. If that phone itself sounds a touch off afterwards, set it by hand.
- **By hand:** **Sync** also has **Play test clicks** (on the host) and a **Timing** slider on every phone. Slide right if that phone sounds late.
- Keep the screen on with the page open. Phones pause web audio when the screen locks.
- On iPhone, the silent switch is handled automatically on iOS 17 and later.

## Making it sound louder

A phone can't play louder than its own maximum volume — nothing in a browser can change that. **Loud mode**, in the host's Settings, instead makes the most of that maximum on every phone at once:

- Cuts the deep bass a phone speaker can't really reproduce (it mostly just buzzes the case), freeing up headroom for everything else.
- Brings quiet passages up closer to the loud ones, so the song doesn't swing as hard between the two.
- Lifts the midrange slightly, where small speakers are clearest.
- A soft limiter keeps all of that from ever turning into harsh digital clipping.

It's one switch for the whole party — turning it on or off on the host applies it to every connected phone, immediately, with no clicks or pops. It helps most on quieter recordings; music that's already mastered loud won't change much. For more volume on top of that: keep Spotify's own volume at 100%, turn off its "Normalize volume" setting, and add more phones — each time you double the number of speakers, the room gets noticeably louder.

## How the sync works

1. **Shared clock:** each device pings the server every 1.5 s and works out its clock offset, NTP-style. It trusts only the fastest round trips, which typically puts devices within a few milliseconds of each other on Wi-Fi.
2. **Timestamped audio:** each piece of audio carries the server time it should be *heard*. Each device converts that to its own audio clock, including its speaker's output latency, and schedules it with the Web Audio API.
3. **Drift correction:** phone audio clocks run slightly fast or slow. Each device measures its drift and adjusts playback speed by up to ±0.3% (too small to hear) to stay locked.
4. **Auto-sync:** steps 1 to 3 line up the moment each phone *sends* sound to its speaker. Auto-sync lines up the moment the sound is *heard*. Each phone plays a probe (three quick sweeps) at a set time on the shared clock; one device records them and finds each probe's true arrival to a fraction of a millisecond. Its own probe passes through the same microphone, so the microphone's delay cancels out. A second round checks the result.

## Tests

`npm test` runs three sets of tests:

- The Auto-sync maths, with simulated noise, echoes and slow Bluetooth speakers.
- The party server's rules for starting Auto-sync by itself, with made-up connections and a clock the test moves by hand.
- A virtual room (needs Google Chrome): several copies of the real app join a real server, each with a hidden speaker delay. The test measures how far apart they sound before and after Auto-sync, from its own recording of every phone.

The iPhone app's server, player and measuring code are tested on the Mac as well. Each file in `test/native/` starts with the command that runs it. The app's built-in server runs the same virtual-room tests:

```
swiftc -O -parse-as-library ios/JointSpeaker/PartyServer.swift test/native/party-server-main.swift -o /tmp/party-server
PARTY_SERVER_BIN=/tmp/party-server npm test
```

### Measuring real phones

The tests above can't say what a real iPhone does, so there is a measuring session for that. It needs a Mac, but only as the measuring instrument: the party itself still runs on the iPhone alone.

```
test/device/measure.sh --mic
```

This builds the app, installs it on a connected iPhone, and waits for you to start a party with a second phone, start streaming and play a song. The Mac then joins the party as a silent guest and listens with its own microphone. It reports:

- how far apart the phones really play: each phone plays a short sound in turn, and the Mac hears when each one arrives;
- whether Spotify's own, too-early sound can still be heard from the host iPhone, and how loud it is next to the party's sound;
- whether lining up again, or changing how the host iPhone plays, moves those numbers.

The Mac changes no phone's timing. It records for a few seconds at a time, only while it measures, and deletes each recording once it has been read. Without `--mic` the session reports only what the app measures itself. The result is written to `test/device/session.log`. `test/mac-ear.test.js` checks the measuring itself against a room where the true timings are known.

## Put the server online

The iPhone app doesn't need this. A server online is for parties hosted from a browser with nobody on the same Wi-Fi: any phone opens the address and starts or joins a party. The repo includes `render.yaml` for [Render](https://render.com):

1. Sign in to Render with GitHub, choose **New → Blueprint**, and pick this repository. Render reads `render.yaml` and deploys.
2. You get an address like `https://joint-speaker.onrender.com`. Phones can use it in the browser right away.
3. To make the iPhone app use it instead of its own server, put that host name in `ios/Config.xcconfig` (`JS_SERVER_HOST = joint-speaker.onrender.com`) and run the app again.

The free plan sleeps after 15 minutes without visitors and takes about a minute to wake. For a public launch, switch `plan` to `starter` in `render.yaml` so it's always on. Any Node host with WebSockets works too (Railway, Fly.io…).

**Data use:** live streaming sends about 1.4 Mbit/s (≈ 630 MB an hour) to *each* phone, and the server pays for all of it: a 10-phone party is ~6 GB an hour. Song mode sends each phone the file once. Check your host's bandwidth allowance before sharing the address widely.

Built-in limits keep one party or one person from overloading a shared server. Change them with environment variables:

| Variable | Default | Limits |
| --- | --- | --- |
| `MAX_ROOM_SPEAKERS` | 40 | Phones in one party, host included |
| `MAX_ROOMS` | 300 | Parties at once (empty ones are cleared first) |
| `ROOMS_PER_IP_PER_HOUR` | 20 | New parties per address per hour |
| `MAX_UPLOAD_MB` | 80 | One song file |
| `MAX_TOTAL_UPLOAD_MB` | 300 (200 on Render) | All songs held in memory |

## Install the iPhone app

You need a Mac with Xcode and an iPhone on iOS 17 or later. A free Apple ID works for your own phone.

1. Open `ios/JointSpeaker.xcodeproj` in Xcode.
2. In `ios/Config.xcconfig`, set `JS_BUNDLE_PREFIX` to something unique to you (for example `com.yourname`). Leave `JS_SERVER_HOST` empty: the app is then its own server.
3. In Xcode, open **Settings → Accounts** and sign in with your Apple ID. Then select the project, and on **Signing & Capabilities** choose your team for both the **JointSpeaker** and **Broadcast** targets.
4. Connect your iPhone with a cable, pick it at the top of the Xcode window, and press **Run** (▶).
5. On the iPhone, turn on **Settings → Privacy & Security → Developer Mode** if asked, and trust yourself under **Settings → General → VPN & Device Management**.

Apps signed with a free Apple ID stop opening after 7 days; press Run again to renew. To share the app with friends through TestFlight or the App Store, you need the paid Apple Developer Program, and Apple reviews the app first.

The iOS Simulator runs the app, and its built-in server, but can't broadcast, so streaming only works on a real iPhone.

## Files

| Path | What it does |
| --- | --- |
| `hub.cjs` | The party logic: rooms, clock pings, the live-audio relay, Auto-sync's turn-taking, limits. Runs in the computer server and inside the iPhone app |
| `server.js` | The server for a computer or an online host: serves the web app and carries the connections for `hub.cjs` |
| `public/audio.js` | Clock sync, the drift-correcting scheduler, live and file players |
| `public/calibrate.js`, `public/ear-worklet.js` | Auto-sync: the probe sound, the microphone recorder, and the maths that finds each phone's true timing |
| `public/capture-worklet.js` | Captures the shared tab's audio on a laptop host |
| `public/app.js` | Screens, controls and networking (and the hand-off to the iPhone app) |
| `public/index.html`, `public/styles.css` | The interface |
| `render.yaml` | One-click deploy on Render |
| `ios/Config.xcconfig` | The iPhone app's two settings: your ID prefix and server |
| `ios/JointSpeaker/` | The iPhone app: the party page, plus the button that starts a broadcast. `PartyServer.swift` is its built-in server (running `hub.cjs`). `HostSpeaker.swift` and `SpeakerBuffer.swift` are the experimental "Play on this iPhone too" player, `SystemVolume.swift` changes the volume for it, and `SyncEar.swift` is its Auto-sync listening |
| `ios/Broadcast/` | The broadcast extension: turns the iPhone's sound into live packets and streams them |
| `test/device/` | Measuring a real party from a Mac during development: `measure.sh` runs it, `session.mjs` is the session, `ear.mjs` and `mic-record.swift` are the Mac's listening |
| `ios/Shared/` | The party details and the clock code the app and extension share |
| `test/` | The tests, and the virtual room they run in (`test/rig/`) |
