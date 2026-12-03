import AVFoundation
import Network
import os

/// The party server that lives inside this app (PartyServer), for parties
/// with no computer and no internet: this iPhone hosts, and friends' phones
/// connect to it over Wi-Fi or its Personal Hotspot.
enum LocalParty {
  private static let server = OSAllocatedUnfairLock<PartyServer?>(initialState: nil)

  /// Starts the server (once) and returns the address the app itself uses.
  static func start() async -> URL? {
    guard let web = Bundle.main.url(forResource: "web", withExtension: nil),
      let hub = Bundle.main.url(forResource: "hub", withExtension: "cjs")
    else { return nil }
    #if DEBUG
      // A computer on the same network can read what the app is doing at
      // http://<this iPhone>:3000/debug, and run a microphone scan at /debug/scan
      // (test/device/session.mjs runs a whole measuring session this way).
      let party = PartyServer(
        files: .init(web: web, hub: hub),
        debugInfo: { DebugBoard.shared.dump() },
        debugAction: { name, query, done in
          Task {
            switch name {
            case "scan":
              done(await HostSpeaker.shared.scan(raw: query["raw"] != "0", seconds: Double(query["seconds"] ?? "") ?? 3))
            case "volume":
              // Read or set the two volumes: ?ordinary=0.06, ?call=0.8, ?look=1.
              done(await HostSpeaker.shared.debugVolume(
                ordinary: query["ordinary"].flatMap(Float.init), call: query["call"].flatMap(Float.init), look: query["look"] == "1"))
            case "speaker":
              // Switch this iPhone's own speaker on or off without touching the page.
              // Options for the next start: ?mode=videoChat, ?trick=0, ?quiet=0, ?bypass=1.
              await HostSpeaker.shared.debugOptions(
                mode: query["mode"], trick: query["trick"].map { $0 != "0" }, quiet: query["quiet"].flatMap(Float.init),
                bypass: query["bypass"].map { $0 != "0" })
              var target: HostSpeaker.Target?
              if query["on"] != "0", let party = PartySession.load(), let url = party.socketURL {
                target = HostSpeaker.Target(socketURL: url, room: party.room)
              }
              await HostSpeaker.shared.set(target) { status, detail in
                DebugBoard.shared.log("speaker (remote): \(status.rawValue) \(detail ?? "")")
              }
              done("{\"asked\":\(target == nil ? "\"off\"" : "\"on\"")}")
            case "sync":
              await HostSpeaker.shared.startSync()
              done("{\"asked\":\"sync\"}")
            case "recording":
              // What the microphone heard in the last Auto-sync round.
              done(await HostSpeaker.shared.debugRecording())
            case "mute":
              // Silence this iPhone's party sound (?on=0 brings it back).
              done(await HostSpeaker.shared.debugMute(query["on"] != "0"))
            default:
              done("{\"error\":\"unknown\"}")
            }
          }
        })
    #else
      let party = PartyServer(files: .init(web: web, hub: hub))
    #endif
    guard let port = await party.start(ports: [3000, 3001, 3002, 3003, 3004]) else { return nil }
    server.withLock { $0 = party }
    askForLocalNetwork()
    return URL(string: "http://localhost:\(port)")
  }

  /// Friends' phones can only reach this iPhone once iOS has permission for
  /// the local network. Looking for a service on it is what makes iOS ask.
  private static func askForLocalNetwork() {
    let browser = NWBrowser(for: .bonjour(type: "_jointspeaker._tcp", domain: nil), using: .tcp)
    browser.start(queue: .main)
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { browser.cancel() }
  }
}

/// Keeps the app running while another app is in front. iOS freezes an app
/// seconds after it leaves the screen, and with it the party server; an app
/// that is playing sound is left alone. So while a party is on, this plays
/// silence, mixed with whatever else is playing.
final class BackgroundKeeper {
  static let shared = BackgroundKeeper()

  private var player: AVAudioPlayer?
  private var observer: (any NSObjectProtocol)?

  func start() {
    guard player == nil else { return }
    let session = AVAudioSession.sharedInstance()
    // Only choose the sound rules when nothing else in the app has (the
    // "Play on this iPhone too" player sets its own).
    if session.category != .playAndRecord {
      try? session.setCategory(.playback, options: [.mixWithOthers])
    }
    try? session.setActive(true)
    player = try? AVAudioPlayer(data: Self.silence)
    player?.numberOfLoops = -1
    player?.play()
    // A phone call pauses everything; pick up again when it ends.
    observer = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
    ) { note in
      let ended = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.ended.rawValue
      guard ended else { return }
      Task { @MainActor in
        try? AVAudioSession.sharedInstance().setActive(true)
        BackgroundKeeper.shared.player?.play()
      }
    }
  }

  func stop() {
    player?.stop()
    player = nil
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
  }

  /// One second of silence as a WAV file.
  private static let silence: Data = {
    let rate: UInt32 = 8000
    var data = Data()
    func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    data.append(contentsOf: Array("RIFF".utf8))
    append(UInt32(36 + rate * 2))
    data.append(contentsOf: Array("WAVEfmt ".utf8))
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(rate)
    append(rate * 2)
    append(UInt16(2))
    append(UInt16(16))
    data.append(contentsOf: Array("data".utf8))
    append(rate * 2)
    data.append(Data(count: Int(rate) * 2))
    return data
  }()
}
