import AVFoundation
import os

/// EXPERIMENTAL — makes this iPhone one of the party's speakers while it is
/// also the one streaming Spotify.
///
/// The problem: Spotify plays out of this iPhone straight away, but the other
/// phones can only play that sound a moment later, so this iPhone is always
/// ahead. iOS has no switch to delay or silence another app.
///
/// The idea: play the party's (delayed) sound here through the iOS voice-chat
/// sound path, the one phone and video calls use. Three things that iOS does
/// for calls then work in our favour:
///   1. The call path has a volume of its own, separate from the ordinary
///      volume that Spotify uses. So the app turns the ordinary volume down to
///      its last step, which all but silences Spotify's own, too-early sound,
///      and plays the party's sound at the call volume (see silenceOtherApps).
///      The broadcast still receives Spotify's sound at full level.
///   2. While a voice-chat path is running, iOS also turns other apps' sound
///      down ("ducking"). That reaches the broadcast too and made every guest
///      quieter, so ducking is kept at its lightest; the low ordinary volume
///      already silences Spotify here.
///   3. Screen broadcasts don't record call audio, so what this iPhone plays
///      should not be streamed back to the party as an echo.
/// None of this is documented behaviour, so it sits behind a switch, watches
/// itself for trouble (watchTheStream) and has to be tried on a real iPhone.
///
/// To the server this is just one more phone in the party: it joins with its
/// own connection, syncs its clock, receives the live sound and plays each
/// piece at its capture time plus the party's delay — the same rules as the
/// web player (public/audio.js), including Auto-sync probes.
actor HostSpeaker {
  static let shared = HostSpeaker()

  enum Status: String, Sendable {
    case off, starting, on, failed
    case micDenied = "mic-denied"
  }

  struct Target: Sendable, Equatable {
    var socketURL: URL
    var room: String
  }

  private let buffer = SpeakerBuffer()
  private let urlSession: URLSession
  private let log = Logger(subsystem: "JointSpeaker", category: "speaker")
  private var engine: AVAudioEngine?
  private var observer: (any NSObjectProtocol)?
  private var target: Target?
  private var runner: Task<Void, Never>?
  private var socket: URLSessionWebSocketTask?
  private var clock = ServerClock()
  private var report: (@Sendable (Status, String?) -> Void)?
  private var idleSince: Double?
  private var calMutedUntil: Double?
  private let recorder = MicRecorder()
  private var listenCentreMs = 0.0  // where the first Auto-sync round found the reference
  private var micBusy = false  // the microphone is recording (Auto-sync or a scan)
  private var lastListen: (facts: [String: Any], pcm: Data)?  // the last Auto-sync recording (debug builds)
  private var lastDelay = 0.0
  private let board = DebugBoard.shared

  // Quietening Spotify with the ordinary volume (see silenceOtherApps).
  private var useVolumeTrick = true
  private var quietVolume: Float = 0.0625  // one press of the volume button above silent
  private var quietened = false  // this run turned the ordinary volume down
  private var separateVolumes: Bool?  // whether iOS kept a volume of its own for the call path
  private var trickFailed = false  // it silenced the stream too: not again until the app restarts
  private var mode = AVAudioSession.Mode.voiceChat
  /// An experiment (set from the diagnostics page): keep the call path's voice
  /// processing bypassed all the time, not only while Auto-sync listens. The
  /// music and this iPhone's own Auto-sync probe then take exactly the same
  /// way out, so what Auto-sync measures is what the music does.
  private var alwaysBypass = false

  // Watching for trouble while playing (see watchTheStream).
  private enum FeedbackCheck: String { case waiting, checking, clear, found }
  private var feedback = FeedbackCheck.waiting
  private var feedbackPauses = 0  // times this iPhone went quiet for the check without an answer
  private var silentSeconds = 0
  private var musicSeconds = 0
  private var silenceStage = 0

  private init() {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 15
    urlSession = URLSession(configuration: config)
    buffer.setNudge(UserDefaults.standard.double(forKey: Self.nudgeKey))
  }

  private static let nudgeKey = "hostSpeakerNudgeMs"
  private static let idKey = "hostSpeakerClientId"
  private static let savedVolumeKey = "volumeBeforePlayingAlong"

  /// Turns this iPhone's own speaker on for `target`, or off with nil.
  func set(_ wanted: Target?, report: @escaping @Sendable (Status, String?) -> Void) async {
    self.report = report
    guard wanted != target else {
      report(wanted == nil ? .off : engine == nil ? .starting : .on, nil)
      return
    }
    stopEverything()
    guard let wanted else {
      await restoreVolume()
      return report(.off, nil)
    }
    target = wanted
    report(.starting, nil)

    // The voice-chat path can't run without microphone permission, even
    // though the microphone's sound is never used or sent anywhere.
    guard await AVAudioApplication.requestRecordPermission() else {
      target = nil
      board.log("speaker: microphone permission refused")
      return report(.micDenied, nil)
    }
    guard target == wanted else { return }
    await silenceOtherApps()
    guard target == wanted else { return }
    do {
      try startEngine()
    } catch {
      log.error("Speaker failed to start: \(error.localizedDescription, privacy: .public)")
      board.log("speaker: FAILED to start: \(error.localizedDescription)")
      stopEverything()
      await restoreVolume()
      return report(.failed, error.localizedDescription)
    }
    await raiseOwnVolume()
    guard target == wanted, engine != nil else { return }
    HostSpeakerFlag.isOn = true
    board.log("speaker: on. \(DebugBoard.json(sessionFacts()))")
    report(.on, nil)
    runner = Task { await self.keepConnected(to: wanted) }
  }

  /// Auto-sync with this iPhone doing the listening: its microphone is on
  /// anyway, and unlike a phone on a plain Wi-Fi page it is allowed to use it.
  func startSync() async {
    guard engine != nil, let socket else { return }
    try? await socket.send(.string(Self.json(["type": "cal", "op": "start"])))
  }

  private func stopEverything() {
    if engine != nil { board.log("speaker: off") }
    runner?.cancel()
    runner = nil
    socket?.cancel(with: .goingAway, reason: nil)
    socket = nil
    target = nil
    HostSpeakerFlag.isOn = false
    if engine != nil {
      stopEngine()
      // Back to plain playback, which lets go of the microphone. The session
      // stays on: the app may be playing silence to keep the party running
      // (BackgroundKeeper).
      try? AVAudioSession.sharedInstance().setCategory(.playback, options: [.mixWithOthers])
    }
    buffer.reset()
    buffer.setMuted(false)
    clock = ServerClock()
    idleSince = nil
    calMutedUntil = nil
    feedback = .waiting
    feedbackPauses = 0
    silentSeconds = 0
    musicSeconds = 0
    silenceStage = 0
  }

  private func stopEngine() {
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    engine?.stop()
    engine = nil
  }

  // MARK: Quietening Spotify

  /// Step one of playing along, before the call path starts: turn the
  /// iPhone's ordinary volume down to its last step. Spotify's own sound,
  /// which is always too early, is then all but silent, while the broadcast
  /// still receives it at full level. The volume from before is remembered
  /// and put back when this iPhone stops playing along (restoreVolume).
  private func silenceOtherApps() async {
    quietened = false
    separateVolumes = nil
    guard useVolumeTrick, !trickFailed else { return }
    // As an ordinary playing app, "the volume" is the ordinary volume.
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, options: [.mixWithOthers])
    try? session.setActive(true)
    try? await Task.sleep(for: .milliseconds(200))  // iOS reports this path's volume a moment later
    let before = session.outputVolume
    let defaults = UserDefaults.standard
    if defaults.object(forKey: Self.savedVolumeKey) == nil { defaults.set(before, forKey: Self.savedVolumeKey) }
    let result = await SystemVolume.shared.set(quietVolume)
    quietened = result.ok
    board.log("volume: ordinary volume \(before) -> \(result.now) (\(result.ok ? "ok" : "iOS did NOT take it"))")
  }

  /// Step two, once the call path runs: "the volume" is now the call volume.
  /// The call path plays quieter than music does, so it goes to full volume.
  /// (If iOS keeps one volume for both, full would bring Spotify's early sound
  /// back too, so then it gets what the ordinary volume was.)
  private func raiseOwnVolume() async {
    guard quietened else { return }
    try? await Task.sleep(for: .milliseconds(250))  // iOS reports the new path's volume a moment later
    let found = SystemVolume.now
    // If the call path has its own volume, it isn't the tiny one just set.
    separateVolumes = abs(found - quietVolume) > 0.04
    let wanted = separateVolumes == true ? 1 : max(0.5, UserDefaults.standard.float(forKey: Self.savedVolumeKey))
    let result = await SystemVolume.shared.set(wanted)
    board.log("volume: call-path volume \(found) -> \(result.now) (\(result.ok ? "ok" : "iOS did NOT take it")). \(separateVolumes == true ? "iOS keeps the two volumes apart: Spotify stays quiet." : "The two volumes look like ONE: Spotify is only turned down by iOS, not silenced.")")
  }

  /// Puts the ordinary volume back the way it was before this iPhone played
  /// along. `onlyIfStillQuiet`: for a later attempt (the app was reopened),
  /// when the person may have set the volume themselves in the meantime.
  private func restoreVolume(onlyIfStillQuiet: Bool = false) async {
    let defaults = UserDefaults.standard
    guard target == nil, engine == nil, defaults.object(forKey: Self.savedVolumeKey) != nil else { return }
    try? await Task.sleep(for: .milliseconds(200))  // let the change back to ordinary playing settle
    guard target == nil, engine == nil, defaults.object(forKey: Self.savedVolumeKey) != nil else { return }
    let saved = defaults.float(forKey: Self.savedVolumeKey)
    let found = SystemVolume.now
    if onlyIfStillQuiet, found > quietVolume + 0.04 {
      defaults.removeObject(forKey: Self.savedVolumeKey)
      return
    }
    let result = await SystemVolume.shared.set(saved)
    if result.ok { defaults.removeObject(forKey: Self.savedVolumeKey) }
    quietened = false
    board.log("volume: ordinary volume back from \(found) to \(result.now) (\(result.ok ? "ok" : "iOS did not take it; trying again when the app is opened"))")
  }

  /// The app came to the front: finish putting the volume back, if stopping
  /// in the background couldn't.
  func appCameToFront() async {
    await restoreVolume(onlyIfStillQuiet: true)
  }

  /// Changes the ordinary volume while the call path is running. iOS only
  /// lets an app reach the ordinary volume while it plays as an ordinary app,
  /// so the call path stops for a moment.
  private func setOrdinaryVolume(_ value: Float?) async -> [String: Any] {
    var facts: [String: Any] = ["callVolumeBefore": SystemVolume.now]
    guard engine != nil else { return ["error": "The speaker isn't on"] }
    stopEngine()
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, options: [.mixWithOthers])
    try? session.setActive(true)
    try? await Task.sleep(for: .milliseconds(250))
    facts["ordinaryVolumeBefore"] = SystemVolume.now
    if let value {
      let result = await SystemVolume.shared.set(value)
      facts["ordinaryVolumeAfter"] = result.now
      facts["taken"] = result.ok
    }
    guard target != nil else { return facts }
    do {
      try startEngine()
    } catch {
      facts["engineError"] = error.localizedDescription
    }
    try? await Task.sleep(for: .milliseconds(250))
    facts["callVolumeAfter"] = SystemVolume.now
    return facts
  }

  // MARK: Watching for trouble

  /// Once a second while playing. Two things could go wrong because this
  /// iPhone plays along, and both would spoil the party for everyone:
  ///   - iOS hands the broadcast silence (because of the lowered volume, or
  ///     because of the call path). Then: undo the volume first, and if that
  ///     doesn't help, stop playing along.
  ///   - this iPhone's own party sound is captured and streamed again, an
  ///     echo that never ends (checkForFeedback).
  private func watchTheStream(_ input: (packets: Int, peak: Float)) {
    guard engine != nil, calMutedUntil == nil, !micBusy, feedback != .checking else { return }
    if input.peak >= 0.003 {
      silentSeconds = 0
      silenceStage = 0
      musicSeconds = input.peak >= 0.02 ? musicSeconds + 1 : 0
    } else {
      musicSeconds = 0
      // Silence only matters while another app (Spotify) says it is playing.
      silentSeconds = AVAudioSession.sharedInstance().isOtherAudioPlaying ? silentSeconds + 1 : 0
    }
    // Quick to undo the volume change, slow to give up playing along.
    if silentSeconds >= (quietened && silenceStage == 0 ? 6 : 12) {
      silentSeconds = 0
      Task { await self.streamWentSilent() }
    } else if musicSeconds >= 4, feedback == .waiting {
      feedback = .checking
      Task { await self.checkForFeedback() }
    }
  }

  private func streamWentSilent() async {
    guard engine != nil else { return }
    if quietened, silenceStage == 0 {
      silenceStage = 1
      trickFailed = true
      quietened = false
      let saved = UserDefaults.standard.float(forKey: Self.savedVolumeKey)
      board.log("WATCH: Spotify is playing but the stream is silent. Putting the ordinary volume back to \(saved), in case the low volume is why.")
      // (The remembered volume stays: it is put back exactly when this stops.)
      let facts = await setOrdinaryVolume(max(0.3, saved))
      board.log("WATCH: \(DebugBoard.json(facts))")
      return
    }
    board.log("WATCH: Spotify is playing but the stream stays silent while this iPhone plays along. Switching this iPhone's speaker off.")
    stopEverything()
    await restoreVolume()
    report?(.failed, "iOS stopped passing on the music while this iPhone played along.")
  }

  /// Is this iPhone's own party sound being captured and streamed again?
  /// Then the music repeats itself exactly one party delay later. Some songs
  /// do that by themselves (a drum loop), so a repeat is tested: go quiet for
  /// a moment (a loop stops, a song doesn't care), then play again (a loop
  /// comes back).
  private func checkForFeedback() async {
    func repeatNow(seconds: Double, _ from: Double, _ to: Double) async -> (echo: SyncEar.Echo?, peak: Float) {
      let music = buffer.snapshot(seconds: seconds)
      return await Task.detached(priority: .utility) {
        var peak: Float = 0
        for v in music.samples { peak = max(peak, abs(v)) }
        return (SyncEar.selfEcho(music.samples, rate: music.rate, fromMs: from, toMs: to), peak)
      }.value
    }
    func giveUp() {
      // No answer this time (the music stopped, or Auto-sync began). Try
      // again later, but don't keep interrupting this iPhone for it.
      feedback = feedbackPauses >= 3 ? .clear : .waiting
      musicSeconds = 0
      if calMutedUntil == nil { buffer.setMuted(false) }
    }
    guard engine != nil, let offset = clock.offset else { return giveUp() }
    let delay = buffer.delayNow(heardMs: ServerClock.localMs() + offset) - buffer.nudge
    let from = max(30, delay - 100)
    let to = delay + 60
    let first = await repeatNow(seconds: 3, from, to)
    guard let loud = first.echo, loud.gain >= 0.25 else {
      feedback = .clear
      board.log("WATCH: no feedback loop (strongest repeat near the party delay: \(first.echo.map { String(format: "%.2f at %.0f ms", $0.gain, $0.lagMs) } ?? "none"))")
      return
    }
    guard engine != nil, calMutedUntil == nil, !micBusy else { return giveUp() }
    board.log("WATCH: the music repeats itself \(Int(loud.lagMs)) ms later at strength \(String(format: "%.2f", loud.gain)). Pausing this iPhone for a moment to see whether that is a feedback loop.")
    // The same repeat: at the same distance, give or take the party delay's own slow changes.
    let same: (SyncEar.Echo?) -> Double = { echo in
      guard let echo, abs(echo.lagMs - loud.lagMs) < 25 else { return 0 }
      return echo.gain
    }

    feedbackPauses += 1
    buffer.setMuted(true)
    try? await Task.sleep(for: .milliseconds(Int(to + 1100)))
    let paused = await repeatNow(seconds: (to + 950) / 1000, from, to)
    guard engine != nil, calMutedUntil == nil else { return giveUp() }
    buffer.setMuted(false)
    guard paused.peak >= 0.02 else { return giveUp() }  // the music stopped: no answer this time
    if same(paused.echo) >= 0.5 * loud.gain {
      feedback = .clear
      board.log("WATCH: still there while this iPhone was quiet, so it is the song itself. No feedback loop.")
      return
    }

    try? await Task.sleep(for: .milliseconds(Int(to + 2200)))
    let again = await repeatNow(seconds: (to + 950) / 1000, from, to)
    guard engine != nil, calMutedUntil == nil else { return giveUp() }
    guard again.peak >= 0.02 else { return giveUp() }
    guard same(again.echo) >= 0.6 * loud.gain else {
      feedback = .clear
      board.log("WATCH: the repeat did not come back with this iPhone's sound, so it was the song. No feedback loop.")
      return
    }
    feedback = .found
    board.log("WATCH: FEEDBACK LOOP. The repeat stops when this iPhone is quiet and comes back when it plays. Switching this iPhone's speaker off.")
    stopEverything()
    await restoreVolume()
    report?(.failed, "This iPhone’s own sound was getting into the stream (an echo that keeps building), so it stopped playing along.")
  }

  // MARK: Sound out

  private func startEngine() throws {
    let session = AVAudioSession.sharedInstance()
    // Voice chat, out of the loudspeaker, without pausing Spotify.
    try session.setCategory(.playAndRecord, mode: mode, options: [.mixWithOthers, .defaultToSpeaker])
    try session.setActive(true)

    let engine = AVAudioEngine()
    let input = engine.inputNode
    try input.setVoiceProcessingEnabled(true)
    input.isVoiceProcessingAGCEnabled = false
    input.isVoiceProcessingInputMuted = true  // the microphone's sound is never used
    input.isVoiceProcessingBypassed = alwaysBypass
    // Duck other apps as little as iOS allows: ducking quietens the broadcast, so every guest.
    input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
      enableAdvancedDucking: false, duckingLevel: .min)

    let hardware = engine.outputNode.inputFormat(forBus: 0)
    let rate = hardware.sampleRate > 0 ? hardware.sampleRate : session.sampleRate
    guard let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2) else {
      throw NSError(domain: "JointSpeaker", code: 2, userInfo: [NSLocalizedDescriptionKey: "No usable sound format"])
    }
    let source = AVAudioSourceNode(format: format, renderBlock: SpeakerBuffer.renderBlock(buffer, outRate: rate))
    engine.attach(source)
    engine.connect(source, to: engine.mainMixerNode, format: format)

    // Keep the microphone half of the voice-chat unit running, but silent:
    // the ducking and the separate volume only apply while it runs.
    let silent = AVAudioMixerNode()
    engine.attach(silent)
    let micFormat = input.outputFormat(forBus: 0)
    if micFormat.sampleRate > 0, micFormat.channelCount > 0 {
      engine.connect(input, to: silent, format: micFormat)
      silent.outputVolume = 0
      engine.connect(silent, to: engine.mainMixerNode, format: nil)
    }

    engine.prepare()
    try engine.start()
    self.engine = engine
    noteOutputTiming()

    // A call, Siri or a new audio route stops the engine: start it again.
    observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { _ in
      Task { await HostSpeaker.shared.restartEngine() }
    }
  }

  private func restartEngine() {
    guard let engine, target != nil else { return }
    let wasRunning = engine.isRunning
    if !wasRunning { try? engine.start() }
    noteOutputTiming()
    board.log("speaker: the sound system changed (engine was \(wasRunning ? "running" : "stopped"), now \(engine.isRunning ? "running" : "STOPPED")). \(DebugBoard.json(sessionFacts()))")
  }

  /// What iOS says about the sound path right now, for the diagnostics page.
  private func sessionFacts() -> [String: Any] {
    let session = AVAudioSession.sharedInstance()
    var facts: [String: Any] = [
      "category": session.category.rawValue,
      "mode": session.mode.rawValue,
      "options": session.categoryOptions.rawValue,
      "outputs": session.currentRoute.outputs.map(\.portType.rawValue),
      "inputs": session.currentRoute.inputs.map(\.portType.rawValue),
      "outLatencyMs": (session.outputLatency * 10000).rounded() / 10,
      "inLatencyMs": (session.inputLatency * 10000).rounded() / 10,
      "ioBufferMs": (session.ioBufferDuration * 10000).rounded() / 10,
      "rate": session.sampleRate,
      "volume": session.outputVolume,
      "otherAudioPlaying": session.isOtherAudioPlaying,
    ]
    if let engine {
      let input = engine.inputNode
      facts["engineRunning"] = engine.isRunning
      facts["voiceProcessing"] = input.isVoiceProcessingEnabled
      facts["bypassed"] = input.isVoiceProcessingBypassed
      facts["micMuted"] = input.isVoiceProcessingInputMuted
      facts["micFormat"] = "\(input.outputFormat(forBus: 0).sampleRate) Hz x\(input.outputFormat(forBus: 0).channelCount)"
      facts["outFormat"] = "\(engine.outputNode.inputFormat(forBus: 0).sampleRate) Hz x\(engine.outputNode.inputFormat(forBus: 0).channelCount)"
    }
    return facts
  }

  private func volumeFacts() -> [String: Any] {
    [
      "now": SystemVolume.now,
      "quietened": quietened,
      "quietVolume": quietVolume,
      "separate": separateVolumes.map { $0 as Any } ?? NSNull(),
      "trickFailed": trickFailed,
      "savedOrdinary": UserDefaults.standard.object(forKey: Self.savedVolumeKey) ?? NSNull(),
      "mode": mode.rawValue,
      "alwaysBypass": alwaysBypass,
      "feedbackCheck": feedback.rawValue,
    ]
  }

  // MARK: Experiments from the diagnostics page (debug builds)

  /// Reads or sets the two volumes while the speaker runs. `ordinary` and
  /// `look` restart the call path for a moment (see setOrdinaryVolume).
  func debugVolume(ordinary: Float?, call: Float?, look: Bool) async -> String {
    var facts: [String: Any] = [:]
    if ordinary != nil || look { facts = await setOrdinaryVolume(ordinary) }
    if let call {
      let result = await SystemVolume.shared.set(call)
      facts["callVolumeSet"] = result.now
      facts["callTaken"] = result.ok
    }
    facts["volume"] = volumeFacts()
    facts["session"] = sessionFacts()
    let text = DebugBoard.json(facts)
    board.log("volume (remote): \(text)")
    return text
  }

  /// Silences (or brings back) this iPhone's party sound, so a microphone
  /// outside the app can hear the other phones, and Spotify's own sound, alone.
  func debugMute(_ on: Bool) -> String {
    guard engine != nil else { return DebugBoard.json(["error": "The speaker isn't on"]) }
    buffer.setMuted(on)
    board.log("mute (remote): \(on)")
    return DebugBoard.json(["muted": on])
  }

  /// Changes how the speaker starts next time: the kind of call path,
  /// whether and how far the ordinary volume is turned down, and whether the
  /// call path's voice processing stays bypassed.
  func debugOptions(mode name: String?, trick: Bool?, quiet: Float?, bypass: Bool? = nil) {
    if let bypass { alwaysBypass = bypass }
    switch name {
    case "videoChat": mode = .videoChat
    case "default": mode = .default
    case "voiceChat": mode = .voiceChat
    default: break
    }
    if let trick {
      useVolumeTrick = trick
      if trick { trickFailed = false }
    }
    if let quiet { quietVolume = min(0.5, max(0, quiet)) }
    board.log("options (remote): mode \(mode.rawValue), volume trick \(useVolumeTrick), quiet volume \(quietVolume), always bypass \(alwaysBypass)")
  }

  // MARK: Measuring what is really heard

  /// Listens for a few seconds while music plays and finds every copy of it
  /// at this iPhone's microphone: Spotify's own sound, straight from the
  /// speaker, and each phone's delayed party sound. `raw` turns the call
  /// path's echo cancelling off for the recording, so this iPhone's own party
  /// sound shows too. Returns JSON for the diagnostics page.
  func scan(raw: Bool, seconds: Double) async -> String {
    guard let engine, let offset = clock.offset else { return DebugBoard.json(["error": "The speaker isn't on (turn on Play on this iPhone too while streaming)"]) }
    guard !micBusy else { return DebugBoard.json(["error": "The microphone is busy (Auto-sync?)"]) }
    micBusy = true
    defer { micBusy = false }
    let input = engine.inputNode
    if raw { input.isVoiceProcessingBypassed = true }
    input.isVoiceProcessingInputMuted = false
    try? await Task.sleep(for: .milliseconds(500))  // let the change settle
    guard self.engine === engine else { return DebugBoard.json(["error": "The speaker stopped"]) }
    recorder.start()
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 4096, format: input.outputFormat(forBus: 0), block: MicRecorder.tap(recorder))
    try? await Task.sleep(for: .milliseconds(Int(max(1.5, min(6, seconds)) * 1000)))
    input.removeTap(onBus: 0)
    input.isVoiceProcessingInputMuted = true
    if raw { input.isVoiceProcessingBypassed = alwaysBypass }
    let mic = recorder.take()
    let music = buffer.snapshot(seconds: 6)
    let micStartMs = mic.startHostSec * 1000 + offset
    let (echoes, repeats) = await Task.detached(priority: .userInitiated) {
      (
        SyncEar.echoScan(mic: mic.samples, micRate: mic.rate, micStartMs: micStartMs, ref: music.samples, refRate: music.rate, refStartMs: music.startMs),
        // The music against itself: a strong repeat one party delay later
        // means this iPhone's own sound is being captured again.
        SyncEar.echoScan(mic: music.samples, micRate: music.rate, micStartMs: 0, ref: music.samples, refRate: music.rate, refStartMs: 0, minLagMs: 40, maxLagMs: 900)
      )
    }.value
    func level(_ samples: [Float]) -> (peak: Float, rms: Float) {
      var peak: Float = 0
      var sum = 0.0
      for v in samples {
        peak = max(peak, abs(v))
        sum += Double(v) * Double(v)
      }
      return (peak, samples.isEmpty ? 0 : Float((sum / Double(samples.count)).squareRoot()))
    }
    let heard = level(mic.samples)
    let played = level(music.samples)
    let stats = buffer.stats()
    let describe: (SyncEar.Echo) -> [String: Any] = {
      [
        "lagMs": ($0.lagMs * 10).rounded() / 10, "level": ($0.level * 1000).rounded() / 1000, "snr": $0.snr.rounded(),
        "gain": ($0.gain * 10000).rounded() / 10000,
      ]
    }
    let answer: [String: Any] = [
      "raw": raw,
      "micSeconds": mic.rate > 0 ? Double(mic.samples.count) / mic.rate : 0,
      "micRate": mic.rate,
      "micPeak": heard.peak,
      "micRms": heard.rms,
      "musicSeconds": music.rate > 0 ? Double(music.samples.count) / music.rate : 0,
      "musicPeak": played.peak,
      "musicRms": played.rms,
      "partyDelayMs": buffer.delayNow(heardMs: ServerClock.localMs() + offset),
      "timingMs": stats.nudge,
      // Each copy of the music heard: ms after it was captured, loudness
      // relative to the loudest copy, and loudness against the music itself.
      "copies": echoes.map(describe),
      "repeats": repeats.sorted { $0.gain > $1.gain }.prefix(4).map(describe),
      "volume": volumeFacts(),
      "session": sessionFacts(),
    ]
    let text = DebugBoard.json(answer)
    board.log("scan: \(text)")
    return text
  }

  /// How long sound takes from the engine to the air, as far as iOS will say.
  private func noteOutputTiming() {
    let session = AVAudioSession.sharedInstance()
    buffer.setOutput(latency: session.outputLatency + session.ioBufferDuration, ioBuffer: session.ioBufferDuration)
  }

  // MARK: Connection

  private func keepConnected(to target: Target) async {
    var failures = 0
    while self.target == target, !Task.isCancelled {
      let ended = await connect(to: target)
      buffer.reset()
      if ended || self.target != target || Task.isCancelled { break }
      failures += 1
      do {
        try await Task.sleep(for: .seconds(min(1.5 * Double(failures), 6)))
      } catch {
        return
      }
    }
    // The party ended on its own (not: this speaker was switched off or restarted).
    if !Task.isCancelled, self.target == target {
      stopEverything()
      Task { await self.restoreVolume() }
      report?(.off, nil)
    }
  }

  /// Runs one connection. Returns true when the party is over and there is
  /// no point reconnecting.
  private func connect(to target: Target) async -> Bool {
    let task = urlSession.webSocketTask(with: target.socketURL)
    socket = task
    task.resume()
    defer { task.cancel(with: .goingAway, reason: nil) }
    async let _ = keepPinging(task)
    async let _ = keepReporting(task)
    do {
      try await task.send(.string(Self.json([
        "type": "hello", "role": "listener", "room": target.room, "name": "Host iPhone", "clientId": Self.clientId(),
      ])))
      while self.target == target {
        switch try await task.receive() {
        case .data(let packet):
          buffer.write(packet, arrivedAt: ServerClock.localMs())
        case .string(let text):
          if handle(text) { return true }
        @unknown default:
          break
        }
      }
    } catch {
      if self.target == target { log.info("Speaker connection dropped: \(error.localizedDescription, privacy: .public)") }
    }
    return false
  }

  /// Reacts to a server message. Returns true if the party has ended.
  private func handle(_ text: String) -> Bool {
    guard let m = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
      let type = m["type"] as? String
    else { return false }
    switch type {
    case "pong":
      if let t0 = m["t0"] as? Double, let ts = m["ts"] as? Double {
        clock.add(t0: t0, serverTs: ts)
        buffer.setClock(offset: clock.isSynced ? clock.offset : nil)
      }
    case "welcome", "state":
      guard let state = m["state"] as? [String: Any] else { break }
      if let delay = state["delay"] as? Double {
        if delay != lastDelay { board.log("party delay \(Int(lastDelay)) -> \(Int(delay)) ms") }
        lastDelay = delay
        buffer.setDelay(delay)
      }
      if let plan = state["delayPlan"] as? [String: Any], let raw = plan["points"] as? [[String: Any]] {
        let points = raw.compactMap { p -> (at: Double, v: Double)? in
          guard let at = p["at"] as? Double, let v = p["v"] as? Double else { return nil }
          return (at, v)
        }
        buffer.setPlan(points, jumpAt: plan["jumpAt"] as? Double ?? 0)
      }
      let live = state["live"] as? [String: Any]
      let streaming = (live?["on"] as? Bool ?? false) && (live?["by"] as? String) == "source"
      idleSince = streaming ? nil : (idleSince ?? ServerClock.localMs())
    case "cal":
      handleSync(m)
    case "beeps":
      // "Play test clicks": the same clicks at the same moments as every phone.
      if let at = m["at"] as? Double, let interval = m["interval"] as? Double {
        let count = min(32, max(0, (m["count"] as? NSNumber)?.intValue ?? 0))
        for i in 0..<count { buffer.addClick(at: at + Double(i) * interval, high: i % 4 == 0) }
        board.log("test clicks: \(count), the first in \(Int((at - (clock.offset ?? 0) - ServerClock.localMs()).rounded())) ms")
      }
    case "error":
      let code = m["code"] as? String
      if code == "no-room" || code == "full" { return true }
    default:
      break
    }
    return false
  }

  /// Auto-sync: go quiet, play this iPhone's probe on its turn, and take the
  /// correction the listening device measured.
  private func handleSync(_ m: [String: Any]) {
    switch m["op"] as? String {
    case "run":
      buffer.setMuted(true)
      if let end = m["end"] as? Double, let offset = clock.offset {
        calMutedUntil = end - offset + 14_000
      } else {
        calMutedUntil = ServerClock.localMs() + 40_000
      }
      for turn in m["turns"] as? [[String: Any]] ?? [] {
        if let at = turn["at"] as? Double {
          buffer.addProbe(at: at, variant: turn["variant"] as? Int ?? 0)
        }
      }
      if let order = m["listen"] as? [String: Any] { beginListening(to: m, order) }
    case "apply":
      if let delta = m["delta"] as? Double {
        let nudge = min(1500, max(-1500, buffer.nudge + delta))
        board.log("sync: this iPhone told to play \(String(format: "%.1f", delta)) ms earlier; timing now \(String(format: "%.1f", nudge)) ms")
        buffer.setNudge(nudge)
        UserDefaults.standard.set(nudge, forKey: Self.nudgeKey)
      }
    case "done":
      buffer.setMuted(false)
      calMutedUntil = nil
      board.log("sync: finished. \(DebugBoard.json(["error": m["error"] ?? NSNull(), "rows": m["rows"] ?? []]))")
    default:
      break
    }
  }

  // MARK: Listening (Auto-sync)

  /// This iPhone is the listener for this round: record the microphone until
  /// every phone has had its turn, then measure and report.
  private func beginListening(to m: [String: Any], _ listen: [String: Any]) {
    guard let engine, let offset = clock.offset, let id = m["id"] as? String, let round = m["round"] as? Int,
      let end = m["end"] as? Double, let order = listen["order"] as? [[String: Any]]
    else { return }
    guard !micBusy else { return board.log("sync: can't listen, the microphone is busy") }
    micBusy = true
    board.log("sync: listening, round \(round + 1), \(order.count) turns, first in \(Int(((order.first?["at"] as? Double ?? 0) - offset - ServerClock.localMs()).rounded())) ms")
    let input = engine.inputNode
    // The raw microphone: voice processing would erase this iPhone's own probe.
    input.isVoiceProcessingBypassed = true
    input.isVoiceProcessingInputMuted = false
    recorder.start()
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 4096, format: input.outputFormat(forBus: 0), block: MicRecorder.tap(recorder))

    let turns = order.compactMap { turn -> (sid: String, at: Double, variant: Int)? in
      guard let sid = turn["sid"] as? String, let at = turn["at"] as? Double else { return nil }
      return (sid, at, turn["variant"] as? Int ?? 0)
    }
    let ref = listen["ref"] as? String
    let before = listen["beforeMs"] as? Double ?? 300
    let after = listen["afterMs"] as? Double ?? 1100
    let wait = max(0, end - offset - ServerClock.localMs() + 300)
    Task {
      try? await Task.sleep(for: .milliseconds(Int(wait)))
      await self.finishListening(id: id, round: round, turns: turns, ref: ref, before: before, after: after, offset: offset)
    }
  }

  private func finishListening(
    id: String, round: Int, turns: [(sid: String, at: Double, variant: Int)], ref: String?, before: Double, after: Double,
    offset: Double
  ) async {
    micBusy = false
    guard let engine, let socket else { return }
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    input.isVoiceProcessingInputMuted = true
    input.isVoiceProcessingBypassed = alwaysBypass
    let recording = recorder.take()
    guard recording.rate > 0, !recording.samples.isEmpty else {
      return board.log("sync: the microphone recorded NOTHING (engine running: \(engine.isRunning))")
    }
    // The microphone delays everything it hears by the same unknown amount.
    // The first, wide round doesn't care; the narrow second round is centred
    // on where the first one found the reference.
    let centre = round == 0 ? 0 : listenCentreMs
    #if DEBUG
      // Kept for the diagnostics page: what the microphone heard in this round.
      var pcm = Data(capacity: recording.samples.count * 2)
      for v in recording.samples {
        withUnsafeBytes(of: Int16(max(-1, min(1, v)) * 32767).littleEndian) { pcm.append(contentsOf: $0) }
      }
      lastListen = (
        [
          "rate": recording.rate, "round": round, "ref": ref ?? NSNull(), "beforeMs": before, "afterMs": after, "centreMs": centre,
          "turns": turns.map { turn in
            [
              "sid": turn.sid, "variant": turn.variant,
              "expectAt": ((turn.at + centre - offset) / 1000 - recording.startHostSec) * recording.rate,
            ] as [String: Any]
          },
        ], pcm
      )
    #endif
    let (solved, measured) = await Task.detached(priority: .userInitiated) {
      let probes = [SyncEar.makeProbe(rate: recording.rate, variant: 0), SyncEar.makeProbe(rate: recording.rate, variant: 1)]
      // Where each probe would start in the recording if its phone were exactly on time.
      let expected = turns.map { turn in
        (sid: turn.sid, expectAt: ((turn.at + centre - offset) / 1000 - recording.startHostSec) * recording.rate, variant: turn.variant)
      }
      let slots = SyncEar.locateRound(recording.samples, probes: probes, turns: expected, ref: ref, beforeMs: before, afterMs: after)
        .map { slot -> SyncEar.Slot in
          var slot = slot
          slot.hit.ms += centre
          return slot
        }
      return (SyncEar.solve(slots, ref: ref), slots)
    }.value
    var loudest: Float = 0
    for v in recording.samples { loudest = max(loudest, abs(v)) }
    let heard = measured.map { "\($0.sid == ref ? "me" : String($0.sid.prefix(4))): \($0.hit.heard ? String(format: "%.1f ms", $0.hit.ms) : "not heard") (snr \(Int($0.hit.snr)))" }
    board.log("sync: round \(round + 1) heard [\(heard.joined(separator: ", "))], reference \(solved.ref), mic \(String(format: "%.1f", Double(recording.samples.count) / recording.rate)) s at \(Int(recording.rate)) Hz, peak \(String(format: "%.3f", loudest))")
    if round == 0 { listenCentreMs = solved.centre }
    let rows = solved.rows.map { row -> [String: Any] in
      ["sid": row.sid, "delta": row.delta.map { $0 as Any } ?? NSNull(), "snr": Int(row.snr.rounded())]
    }
    try? await socket.send(.string(Self.json(["type": "cal", "op": "result", "id": id, "round": round, "ref": solved.ref, "rows": rows])))
  }

  /// The last Auto-sync recording, for the diagnostics page: what the
  /// microphone heard (16-bit samples, base64) and where each probe was expected.
  func debugRecording() -> String {
    guard let last = lastListen else { return Self.json(["error": "No Auto-sync round has been recorded yet"]) }
    var out = last.facts
    out["pcm16"] = last.pcm.base64EncodedString()
    return Self.json(out)
  }

  private func keepPinging(_ task: URLSessionWebSocketTask) async {
    var sent = 0
    while !Task.isCancelled {
      try? await task.send(.string(Self.json(["type": "ping", "t0": ServerClock.localMs()])))
      sent += 1
      do {
        try await Task.sleep(for: .milliseconds(sent < 10 ? 120 : 1500))
      } catch {
        return
      }
    }
  }

  /// Once a second: tell the server how playback is going here, and tidy up.
  private func keepReporting(_ task: URLSessionWebSocketTask) async {
    while !Task.isCancelled {
      do {
        try await Task.sleep(for: .seconds(1))
      } catch {
        return
      }
      let now = ServerClock.localMs()
      if let until = calMutedUntil, now > until {
        buffer.setMuted(false)  // the end of an Auto-sync run got lost
        calMutedUntil = nil
      }
      // The broadcast stopped: let go of the sound path (and the microphone
      // light) instead of playing silence for hours.
      if let idleSince, now - idleSince > 20_000 {
        stopEverything()
        // In a task of its own: this one ends with the connection.
        Task { await self.restoreVolume() }
        report?(.off, nil)
        return
      }
      let input = buffer.takeInput()
      watchTheStream(input)
      let stats = buffer.stats()
      board.set("speaker", [
        "played": stats.played, "emptyBlocks": stats.dropped, "jumps": stats.jumps, "timingMs": stats.nudge,
        "needMs": stats.need ?? NSNull(), "latencyMs": stats.latency * 1000, "clockRttMs": clock.rtt ?? NSNull(),
        "partyDelayMs": clock.offset.map { buffer.delayNow(heardMs: now + $0) } ?? NSNull(), "session": sessionFacts(),
        "inPeak": input.peak, "inPackets": input.packets, "volume": volumeFacts(),
      ])
      let running = engine?.isRunning ?? false
      var status: [String: Any] = [
        "type": "status",
        "nudge": stats.nudge,
        "plays": running,
        "canHear": false,
        // Ready to listen whenever the server wants to line up a new phone.
        "ear": running && !micBusy && clock.isSynced && feedback != .checking,
        "play": [
          "ctx": (engine?.isRunning ?? false) ? "running" : "stopped",
          "played": stats.played,
          "drops": stats.dropped,
          "resyncs": stats.jumps,
          "outMs": Int((stats.latency * 1000).rounded()),
          "gain": 1,
        ],
      ]
      if let rtt = clock.rtt { status["rtt"] = rtt }
      if let need = stats.need { status["need"] = need }
      try? await task.send(.string(Self.json(status)))
    }
  }

  private static func clientId() -> String {
    if let id = UserDefaults.standard.string(forKey: idKey) { return id }
    let id = "ios-speaker-" + UUID().uuidString
    UserDefaults.standard.set(id, forKey: idKey)
    return id
  }

  private static func json(_ value: [String: Any]) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8)
    return String(decoding: data, as: UTF8.self)
  }
}

// MARK: - The microphone

/// Collects the microphone's sound during an Auto-sync round, with the moment
/// (on this iPhone's clock) its first sample was heard.
nonisolated final class MicRecorder: Sendable {
  struct Recording: Sendable {
    var samples: [Float] = []
    var startHostSec = 0.0
    var rate = 0.0
  }

  private struct State {
    var on = false
    var recording = Recording()
    var nextSampleTime: Int64?
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())

  func start() {
    state.withLockUnchecked { $0 = State(on: true) }
  }

  func take() -> Recording {
    state.withLockUnchecked { s in
      s.on = false
      return s.recording
    }
  }

  private func append(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime) {
    guard let channel = buffer.floatChannelData?[0] else { return }
    let frames = Int(buffer.frameLength)
    state.withLockUnchecked { s in
      guard s.on, frames > 0 else { return }
      if s.recording.samples.isEmpty {
        s.recording.rate = buffer.format.sampleRate
        s.recording.startHostSec = when.isHostTimeValid
          ? AVAudioTime.seconds(forHostTime: when.hostTime) : CACurrentMediaTime() - Double(frames) / buffer.format.sampleRate
      } else if when.isSampleTimeValid, let expected = s.nextSampleTime, when.sampleTime > expected,
        when.sampleTime - expected < 48000
      {
        // The system skipped some sound: leave a gap so later samples keep their place.
        s.recording.samples.append(contentsOf: [Float](repeating: 0, count: Int(when.sampleTime - expected)))
      }
      s.recording.samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: frames))
      s.nextSampleTime = when.isSampleTimeValid ? when.sampleTime + Int64(frames) : nil
    }
  }

  /// The block the audio engine calls with microphone sound. Built here,
  /// outside any actor, because it runs on an audio thread.
  static func tap(_ recorder: MicRecorder) -> AVAudioNodeTapBlock {
    { buffer, when in recorder.append(buffer, when) }
  }
}
