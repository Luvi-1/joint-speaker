import AVFAudio
import CoreMedia
import Foundation
import Observation
import Synchronization
#if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
@preconcurrency import ScreenCaptureKit
#endif

@MainActor
@Observable
final class HostRoom: NSObject {
    enum CaptureState {
        case idle, choosing, starting, sharing
    }

    private(set) var isDirectHosting = false
    private(set) var startingDirect = false
    private(set) var address: URL?
    private(set) var availableAddresses: [URL] = []
    private(set) var code: String?
    private(set) var guests = 0

    struct Guest: Decodable, Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let host: Bool
        let audio: String?
        let directUdp: Bool?
    }

    private(set) var guestList: [Guest] = []
    private(set) var checkingSound = false
    private(set) var tuning = false
    private(set) var tuneReport: String?
    private(set) var ending = false
    private(set) var captureState = CaptureState.idle
    private(set) var hasAudio = false
    private(set) var usingOpus = false
    private(set) var error: String?

    /// This iPhone plays along with the guests, in sync, through the call path
    /// (Udit's trick, see CallPathVolume). Spotify's own early sound is turned down.
    var playAlong: Bool = UserDefaults.standard.object(forKey: "playAlong") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(playAlong, forKey: "playAlong")
            if playAlong { startHostSpeaker() } else { stopHostSpeaker() }
        }
    }
    /// Timing for this iPhone's own speaker (+ = play earlier), like a guest's.
    var hostNudgeMs: Double = UserDefaults.standard.double(forKey: "hostSpeakerNudgeMs") {
        didSet {
            UserDefaults.standard.set(hostNudgeMs, forKey: "hostSpeakerNudgeMs")
            hostSpeaker?.nudgeMs = hostNudgeMs
        }
    }
    /// The call-path player, an ordinary listener of this iPhone's own party.
    private(set) var hostSpeaker: NativeSpeaker?
    private(set) var playAlongNote: String?
    /// The shared delay every phone plays at, while streaming.
    private(set) var partyDelayMs: Int?

    var invite: URL? {
        guard let address, let code else { return nil }
        var url = URLComponents(url: address, resolvingAgainstBaseURL: false)
        url?.queryItems = [URLQueryItem(name: "r", value: code)]
        return url?.url
    }

    var canShare: Bool {
        guard code != nil, captureState == .idle else { return false }
        if isDirectHosting { return true }
        return clockSynced
    }

    @ObservationIgnored private var embeddedRelay: EmbeddedRelay?
    @ObservationIgnored private var directPort: UInt16?
    @ObservationIgnored private var hostSpeakerTask: Task<Void, Never>?
    @ObservationIgnored private var silentTicks = 0
    @ObservationIgnored private var socket: RoomSocket?
    private(set) var lastRoom: (address: URL, code: String, key: String)?
    @ObservationIgnored private var currentHostKey: String?
    @ObservationIgnored private var handshakeTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var soundCheckTask: Task<Void, Never>?
    @ObservationIgnored private var receiveTask: Task<Void, Never>?
    @ObservationIgnored private var clockTask: Task<Void, Never>?
    @ObservationIgnored private var sendAudioTask: Task<Void, Never>?
    @ObservationIgnored private var audioQueue: AsyncStream<QueuedPacket>.Continuation?
    @ObservationIgnored private var audioRelayState: AudioRelayState?
    @ObservationIgnored private var realtimeAudio: RealtimeAudio?
    @ObservationIgnored private var syncClock = SyncClock()
    @ObservationIgnored private var burstPingsRemaining = 0
    private var clockSynced = false
    @ObservationIgnored private var lastAudibleMs = -Double.infinity
    @ObservationIgnored private var lastPongMs = -Double.infinity
    @ObservationIgnored private var lastClockMonoMs = LiveAudio.monotonicMs
    @ObservationIgnored private var lastClockContMs = LiveAudio.continuousMs

    #if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
    @ObservationIgnored private var streamBox: AnyObject?
    @ObservationIgnored private var captureOutputBox: AnyObject?
    @ObservationIgnored private var pickerBridgeBox: AnyObject?
    @ObservationIgnored private let captureQueue = DispatchQueue(
        label: "com.a2zopen.jointspeaker.capture",
        qos: .userInteractive
    )

    @available(iOS 27.0, *)
    fileprivate var stream: SCStream? {
        get { streamBox as? SCStream }
        set { streamBox = newValue }
    }

    @available(iOS 27.0, *)
    private var captureOutput: AudioCaptureOutput? {
        get { captureOutputBox as? AudioCaptureOutput }
        set { captureOutputBox = newValue }
    }

    @available(iOS 27.0, *)
    private var pickerBridge: CapturePickerBridge? {
        get { pickerBridgeBox as? CapturePickerBridge }
        set { pickerBridgeBox = newValue }
    }
    #endif

    fileprivate struct QueuedPacket: Sendable {
        let sequence: UInt32
        let audio: LiveAudio.Packet
    }

    private final class AudioRelayState: Sendable {
        struct Snapshot: Sendable {
            var active = true
            var useOpus = false
            var clockOffset: Double?
        }

        private let state: Mutex<Snapshot>

        init(clockOffset: Double?, useOpus: Bool = false) {
            self.state = Mutex(Snapshot(active: true, useOpus: useOpus, clockOffset: clockOffset))
        }

        var snapshot: Snapshot {
            state.withLock { $0 }
        }

        func setClockOffset(_ offset: Double?) {
            state.withLock { $0.clockOffset = offset }
        }

        func setUseOpus(_ enabled: Bool) {
            state.withLock { $0.useOpus = enabled }
        }

        func deactivate() {
            state.withLock {
                $0.active = false
                $0.useOpus = false
            }
        }
    }

    private struct RelayMessage: Decodable {
        struct Live: Decodable {
            let on: Bool
        }
        struct State: Decodable {
            let speakers: Int
            let hostOnline: Bool?
            let live: Live?
        }
        let type: String
        let room: String?
        let hostKey: String?
        let members: [Guest]?
        let state: State?
        let t0: Double?
        let ts: Double?
        let transport: String?
        let code: String?
        let message: String?
    }

    // MARK: - Direct On-Device Hosting (No Computer Needed)

    func startDirectParty() {
        guard socket == nil, embeddedRelay == nil, !startingDirect else { return }
        error = nil
        startingDirect = true

        let relay = EmbeddedRelay { [weak self] snapshot in
            Task { @MainActor [weak self] in
                self?.applyEmbeddedSnapshot(snapshot)
            }
        }
        embeddedRelay = relay

        Task { [weak self] in
            guard let self else { return }
            do {
                let boundPort = try await relay.start(preferredPort: 3000, directHost: true)
                guard self.embeddedRelay === relay else {
                    relay.stop()
                    return
                }
                self.startingDirect = false
                self.isDirectHosting = true
                self.syncClock.reset()
                self.clockSynced = true
                if let snap = relay.currentSnapshot() {
                    self.applyEmbeddedSnapshot(snap)
                } else {
                    let fallback = URL(string: "http://172.20.10.1:\(boundPort)/")!
                    self.availableAddresses = [fallback]
                    self.address = fallback
                }
            } catch {
                guard self.embeddedRelay === relay else { return }
                self.embeddedRelay = nil
                self.startingDirect = false
                self.isDirectHosting = false
                self.error = "Couldn’t start the party server on this iPhone. Close other apps using port 3000 and try again."
            }
        }
    }

    func selectInviteAddress(_ url: URL) {
        guard availableAddresses.contains(url) else { return }
        address = url
    }

    private func applyEmbeddedSnapshot(_ snapshot: EmbeddedRelay.Snapshot) {
        guard isDirectHosting || startingDirect else { return }
        code = snapshot.code
        currentHostKey = snapshot.hostKey
        directPort = snapshot.port
        let discovered = snapshot.lanURLs.compactMap { raw -> URL? in
            var comps = URLComponents(url: raw, resolvingAgainstBaseURL: false)
            comps?.path = "/"
            return comps?.url
        }
        if discovered.isEmpty {
            let hotspotFallback = URL(string: "http://172.20.10.1:\(snapshot.port)/")!
            availableAddresses = [hotspotFallback]
            if address == nil { address = hotspotFallback }
        } else {
            availableAddresses = discovered
            if let current = address, discovered.contains(current) {
                // Keep user's selected interface
            } else {
                address = discovered.first
            }
        }

        guests = snapshot.guests
        if snapshot.guests == 0, checkingSound {
            soundCheckTask?.cancel()
            soundCheckTask = nil
            checkingSound = false
        }
        let mappedGuests = snapshot.guestList.map {
            Guest(
                id: $0.id,
                name: $0.name,
                host: false,
                audio: $0.audio,
                directUdp: $0.directUdp
            )
        }
        if guestList != mappedGuests {
            guestList = mappedGuests
        }
    }

    // MARK: - External Relay Hosting

    nonisolated static func parseAddress(_ input: String) -> (address: URL, socketURL: URL)? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(where: \.isWhitespace) else { return nil }

        let raw: String
        if trimmed.contains("://") {
            raw = trimmed
        } else if trimmed.filter({ $0 == ":" }).count >= 2 && !trimmed.hasPrefix("[") {
            raw = "http://[\(trimmed)]"
        } else {
            raw = "http://" + trimmed
        }

        guard var url = URLComponents(string: raw),
            let rawScheme = url.scheme?.lowercased(),
            let rawHost = url.host, !rawHost.isEmpty,
            url.user == nil, url.password == nil
        else { return nil }

        let httpScheme: String
        let wsScheme: String
        switch rawScheme {
        case "http", "ws":
            httpScheme = "http"
            wsScheme = "ws"
        case "https", "wss":
            httpScheme = "https"
            wsScheme = "wss"
        default:
            return nil
        }

        if let port = url.port, !(1 ... 65_535).contains(port) {
            return nil
        }

        let cleanHost = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        guard !cleanHost.isEmpty, !Self.isLoopbackOrUnspecified(cleanHost) else { return nil }

        url.scheme = httpScheme
        url.path = "/"
        url.query = nil
        url.fragment = nil
        guard let httpAddress = url.url else { return nil }

        url.scheme = wsScheme
        url.path = "/ws"
        guard let socketURL = url.url else { return nil }
        return (httpAddress, socketURL)
    }

    nonisolated private static func isLoopbackOrUnspecified(_ host: String) -> Bool {
        if ["localhost", "localhost.", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "::1", "0:0:0:0:0:0:0:1", "::ffff:7f00:1"].contains(host) {
            return true
        }
        if host.hasPrefix("127.") || host.hasPrefix("::ffff:127.") {
            return true
        }
        return false
    }

    func canReconnect(to input: String) -> Bool {
        guard let lastRoom, let parsed = Self.parseAddress(input) else { return false }
        return parsed.address == lastRoom.address
    }

    func clearError() {
        if error != nil { error = nil }
    }

    func didBecomeActive() {
        if let hostSpeaker {
            hostSpeaker.didBecomeActive()
        } else {
            // Finish putting the volume back if stopping in the background couldn't.
            Task { await CallPathVolume.restore(onlyIfStillQuiet: true) }
        }
        if isDirectHosting, let relay = embeddedRelay, let snap = relay.currentSnapshot() {
            applyEmbeddedSnapshot(snap)
            return
        }
        checkClockContinuity()
        guard let connection = socket, code != nil else { return }
        burstPingsRemaining = 8
        startClockLoop(for: connection)
    }

    func connect(_ input: String) {
        guard socket == nil, embeddedRelay == nil, !startingDirect else { return }
        error = nil
        guard let (resolvedAddress, socketURL) = Self.parseAddress(input) else {
            error = "Enter the relay address shown under On phones (Wi-Fi)."
            return
        }

        var hello: [String: Any] = ["type": "hello", "role": "host", "name": "iPhone"]
        if let lastRoom, lastRoom.address == resolvedAddress {
            hello["room"] = lastRoom.code
            hello["hostKey"] = lastRoom.key
        } else {
            lastRoom = nil
        }

        isDirectHosting = false
        address = resolvedAddress
        availableAddresses = [resolvedAddress]
        lastClockMonoMs = LiveAudio.monotonicMs
        lastClockContMs = LiveAudio.continuousMs
        lastPongMs = lastClockMonoMs
        syncClock.reset()
        clockSynced = false
        burstPingsRemaining = 8

        let connection = RoomSocket(url: socketURL)
        socket = connection
        connection.start()

        handshakeTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            guard let self, !Task.isCancelled, self.socket === connection, self.code == nil else { return }
            self.connectionLost(connection, error: RoomSocket.SocketError.unreachable)
        }

        receiveTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.send(hello, to: connection)
                while !Task.isCancelled {
                    let incoming = try await connection.receiveText()
                    guard self.socket === connection, !Task.isCancelled else { return }
                    if let incoming { self.receive(incoming, from: connection) }
                }
            } catch {
                if !Task.isCancelled {
                    self.connectionLost(connection, error: error)
                }
            }
        }
    }

    func disconnect(keepRoom: Bool = false) {
        if !keepRoom { lastRoom = nil }
        handshakeTimeoutTask?.cancel()
        handshakeTimeoutTask = nil
        soundCheckTask?.cancel()
        soundCheckTask = nil
        checkingSound = false
        ending = false
        startingDirect = false
        stopCapture(notify: false)

        if let relay = embeddedRelay {
            embeddedRelay = nil
            relay.stop()
        }
        isDirectHosting = false

        let connection = socket
        socket = nil
        receiveTask?.cancel()
        clockTask?.cancel()
        receiveTask = nil
        clockTask = nil
        connection?.close()

        syncClock.reset()
        clockSynced = false
        burstPingsRemaining = 0
        lastPongMs = -.infinity
        currentHostKey = nil
        address = nil
        availableAddresses = []
        code = nil
        guests = 0
        guestList = []
    }

    func endParty() {
        guard !ending else { return }
        if isDirectHosting, let relay = embeddedRelay {
            ending = true
            stopCapture(notify: false)
            embeddedRelay = nil
            relay.endDirectParty()
            disconnect(keepRoom: false)
            return
        }

        guard let connection = socket else { return }
        ending = true
        lastRoom = nil
        stopCapture(notify: false)
        Task { [weak self] in
            guard let self else { return }
            await withTaskGroup(of: Void.self) { group in
                group.addTask { [weak self] in
                    try? await self?.send(["type": "end"], to: connection)
                }
                group.addTask {
                    try? await Task.sleep(for: .milliseconds(1_500))
                }
                await group.next()
                group.cancelAll()
            }
            if self.socket === connection {
                self.disconnect(keepRoom: false)
            }
        }
    }

    func testSpeakers() {
        guard guests > 0, !checkingSound, !ending else { return }
        if isDirectHosting, let relay = embeddedRelay {
            checkingSound = true
            _ = relay.sendDirectBeeps()
            soundCheckTask = Task { [weak self] in
                defer {
                    if let self {
                        self.checkingSound = false
                        self.soundCheckTask = nil
                    }
                }
                try? await Task.sleep(for: .seconds(7))
            }
            return
        }

        guard let connection = socket else { return }
        checkingSound = true
        soundCheckTask = Task { [weak self] in
            defer {
                if let self {
                    self.checkingSound = false
                    self.soundCheckTask = nil
                }
            }
            do {
                guard let self else { return }
                try await self.send(["type": "beeps"], to: connection)
                try await Task.sleep(for: .seconds(7))
            } catch {
                if !Task.isCancelled {
                    self?.connectionLost(connection, error: error)
                }
            }
        }
    }

    // MARK: - Auto-tune: measure each guest's speaker with this iPhone's mic

    /// Each guest clicks alone; the mic hears how late its speaker really is
    /// (Wi-Fi clock error + the phone's unreported output delay) and its Timing
    /// is corrected. A second pass checks the result and trims what's left.
    func autoTuneSpeakers() {
        guard isDirectHosting, let relay = embeddedRelay, guests > 0, !tuning, !checkingSound, !ending else { return }
        guard captureState == .idle else {
            tuneReport = "Stop streaming first, then auto-tune."
            return
        }
        tuning = true
        tuneReport = "Listening… keep the room quiet."
        let targets = guestList
        Task { [weak self] in
            guard let self else { return }
            defer {
                self.tuning = false
                self.endTuneAudioSession()
            }
            guard await AVAudioApplication.requestRecordPermission() else {
                self.tuneReport = "Allow microphone access for Joint Speaker in Settings to auto-tune."
                return
            }
            let recorder = MicRecorder()
            do {
                let session = AVAudioSession.sharedInstance()
                // .measurement turns off the mic's echo cancelling and gain control, which would smear clicks.
                try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .mixWithOthers])
                try session.setActive(true)
                try recorder.start()
            } catch {
                self.tuneReport = "Couldn’t start the microphone."
                return
            }
            defer { recorder.stop() }
            try? await Task.sleep(for: .milliseconds(300))

            var lines: [String] = []
            for guest in targets {
                let name = guest.name.isEmpty ? "Speaker" : guest.name
                self.tuneReport = "Listening to \(name)…"
                guard let before = await self.measureClickError(guestId: guest.id, relay: relay, recorder: recorder),
                    relay.adjustDirectGuestNudge(guest.id, by: before) != nil
                else {
                    lines.append("\(name): not heard. Turn it up and bring it closer.")
                    continue
                }
                // Give the guest a moment to apply the new Timing, then check it.
                try? await Task.sleep(for: .milliseconds(400))
                let after = await self.measureClickError(guestId: guest.id, relay: relay, recorder: recorder)
                if let after { _ = relay.adjustDirectGuestNudge(guest.id, by: after) }
                lines.append(String(
                    format: "%@: was %.1f ms %@, now %@",
                    name, abs(before), before >= 0 ? "late" : "early",
                    after.map { String(format: "%.1f ms off", abs($0)) } ?? "not re-checked"
                ))
            }
            self.tuneReport = lines.joined(separator: "\n")
        }
    }

    /// Median arrival error of one guest's clicks, in ms (+ = late). Nil if not clearly heard.
    private func measureClickError(guestId: String, relay: EmbeddedRelay, recorder: MicRecorder) async -> Double? {
        let count = 6
        let interval = 350.0
        guard let at = relay.sendDirectSoloBeeps(to: guestId, count: count, interval: interval) else { return nil }
        let doneMs = at + Double(count - 1) * interval + 400
        try? await Task.sleep(for: .milliseconds(Int(max(0, doneMs - LiveAudio.monotonicMs))))
        let rec = recorder.snapshot()
        let errors = (0 ..< count).compactMap { k -> Double? in
            let expected = at + Double(k) * interval
            // Windows reach 100 ms early to 250 ms late (the Timing range) without touching the next click.
            let from = Int((expected - 100 - rec.startMs) * rec.sampleRate / 1_000)
            let to = Int((expected + 250 - rec.startMs) * rec.sampleRate / 1_000)
            guard let onset = ClickDetector.onset(in: rec.samples, from: from, to: to, sampleRate: rec.sampleRate) else {
                return nil
            }
            return rec.startMs + onset / rec.sampleRate * 1_000 - expected
        }
        return ClickDetector.robustMedian(errors, minCount: 4)
    }

    private func endTuneAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [])
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Clock Loop & External Relay Socket Messages

    private func startClockLoop(for connection: RoomSocket) {
        clockTask?.cancel()
        lastPongMs = LiveAudio.monotonicMs
        clockTask = Task { [weak self] in
            guard let self else { return }
            do {
                while !Task.isCancelled, self.socket === connection {
                    self.checkClockContinuity()
                    let now = LiveAudio.monotonicMs
                    let lastSeen = max(self.lastPongMs, connection.lastActivityMs)
                    if now - lastSeen > 8_000 {
                        self.connectionLost(connection, error: RoomSocket.SocketError.disconnected)
                        return
                    }

                    try await self.sendPing(to: connection)
                    self.realtimeAudio?.probe()
                    if self.captureState == .sharing {
                        self.hasAudio = now - self.lastAudibleMs < 2_500
                    }
                    let intervalMs: Int
                    if self.burstPingsRemaining > 0 {
                        self.burstPingsRemaining -= 1
                        intervalMs = 50
                    } else if self.syncClock.samples.count < 8 {
                        intervalMs = 60
                    } else {
                        intervalMs = 1_500
                    }
                    try await Task.sleep(for: .milliseconds(intervalMs))
                }
            } catch {
                if !Task.isCancelled {
                    self.connectionLost(connection, error: error)
                }
            }
        }
    }

    private func checkClockContinuity() {
        guard !isDirectHosting else { return }
        let nowMono = LiveAudio.monotonicMs
        let nowCont = LiveAudio.continuousMs
        let monoDelta = nowMono - lastClockMonoMs
        let contDelta = nowCont - lastClockContMs
        lastClockMonoMs = nowMono
        lastClockContMs = nowCont

        if abs(contDelta - monoDelta) > 200 {
            syncClock.reset()
            clockSynced = false
            burstPingsRemaining = 8
            audioRelayState?.setClockOffset(nil)
        }
    }

    private func connectionLost(_ connection: RoomSocket, error failure: (any Error)? = nil) {
        guard socket === connection else { return }
        let socketReason = (failure as? RoomSocket.SocketError) ?? connection.terminalError

        switch socketReason {
        case .partyEnded:
            disconnect(keepRoom: false)
        case .replaced:
            disconnect(keepRoom: false)
            error = "This party was opened from another host."
        case .localNetworkDenied:
            let canRejoin = lastRoom != nil
            disconnect(keepRoom: canRejoin)
            error = "Local network access is off. Allow Local Network for Joint Speaker in Settings."
        default:
            let canRejoin = lastRoom != nil
            disconnect(keepRoom: canRejoin)
            error = canRejoin
                ? "Connection lost. Check your Wi-Fi and reconnect to resume hosting."
                : "Can’t reach the relay. Check the server address and your Wi-Fi."
        }
    }

    private func send(_ fields: [String: Any], to connection: RoomSocket) async throws {
        let data = try JSONSerialization.data(withJSONObject: fields)
        try await connection.send(data, binary: false)
    }

    private func sendPing(to connection: RoomSocket) async throws {
        let t0 = LiveAudio.monotonicMs
        let data = try JSONSerialization.data(withJSONObject: ["type": "ping", "t0": t0])
        try await connection.send(data, binary: false)
    }

    private func receive(_ text: String, from connection: RoomSocket) {
        guard let message = try? JSONDecoder().decode(RelayMessage.self, from: Data(text.utf8)) else { return }

        if message.type == "welcome" {
            handshakeTimeoutTask?.cancel()
            handshakeTimeoutTask = nil
            code = message.room
            currentHostKey = message.hostKey
            if let address, let code, let key = message.hostKey {
                lastRoom = (address, code, key)
            }
            burstPingsRemaining = 8
            startClockLoop(for: connection)
        }

        if message.type == "ended" {
            disconnect(keepRoom: false)
            return
        }

        if message.type == "error" {
            if let serverMessage = message.message, !serverMessage.isEmpty {
                error = serverMessage
            }
            if code == nil {
                disconnect(keepRoom: false)
                if error == nil {
                    error = "The relay rejected the request."
                }
                return
            }
        }

        if let members = message.members {
            let listeners = members.filter { !$0.host }
            if guestList != listeners { guestList = listeners }
        }

        if message.type == "media-mode" {
            let opusEnabled = captureState == .sharing && realtimeAudio != nil && message.transport == "opus"
            usingOpus = opusEnabled
            audioRelayState?.setUseOpus(opusEnabled)
        }

        if let state = message.state {
            let hostSlot = (state.hostOnline ?? true) ? 1 : 0
            let updatedGuests = max(0, state.speakers - hostSlot)
            guests = updatedGuests
            if updatedGuests == 0, checkingSound {
                soundCheckTask?.cancel()
                soundCheckTask = nil
                checkingSound = false
            }
        }

        if message.type == "pong", let t0 = message.t0, let ts = message.ts {
            checkClockContinuity()
            let received = LiveAudio.monotonicMs
            let rtt = received - t0
            guard t0.isFinite, ts.isFinite, (0 ..< 5_000).contains(rtt) else { return }
            lastPongMs = received

            syncClock.addSample(t0: t0, serverTs: ts, received: received)
            if syncClock.isSynced != clockSynced {
                clockSynced = syncClock.isSynced
            }
            if let updatedOffset = syncClock.offset {
                audioRelayState?.setClockOffset(updatedOffset)
            }
        }
    }

    // MARK: - Playing Along on This iPhone

    private func startHostSpeaker() {
        guard playAlong, isDirectHosting, captureState == .sharing, hostSpeaker == nil,
            let code, let directPort
        else { return }
        let speaker = NativeSpeaker(callPath: true)
        speaker.speakerName = "This iPhone"
        speaker.nudgeMs = hostNudgeMs
        hostSpeaker = speaker
        playAlongNote = nil
        silentTicks = 0
        embeddedRelay?.setShared(true)
        hostSpeakerTask = Task { [weak self] in
            // The call path can't run without microphone permission, though the mic's sound is never used.
            guard await AVAudioApplication.requestRecordPermission() else {
                self?.stopHostSpeaker(note: "Allow the microphone for Joint Speaker in Settings to play along on this iPhone.")
                return
            }
            let quieted = await CallPathVolume.quietOtherApps()
            guard let self, !Task.isCancelled, self.hostSpeaker === speaker else { return }
            if !quieted { self.playAlongNote = "iOS didn’t let the app turn the media volume down, so the streaming app’s own sound stays loud." }
            speaker.join(addressOrInvite: "127.0.0.1:\(directPort)", roomCode: code)
        }
    }

    private func stopHostSpeaker(note: String? = nil) {
        hostSpeakerTask?.cancel()
        hostSpeakerTask = nil
        playAlongNote = note
        guard let speaker = hostSpeaker else { return }
        hostSpeaker = nil
        embeddedRelay?.setShared(false)
        speaker.leave()
        Task { await CallPathVolume.restore() }
    }

    /// Udit's safety net: if the capture goes silent while another app plays,
    /// the low volume or the call path may be to blame, so stop playing along.
    private func watchPlayAlong() {
        if let failure = hostSpeaker?.error {
            stopHostSpeaker(note: "Stopped playing along on this iPhone. \(failure)")
            return
        }
        guard hostSpeaker != nil, !hasAudio, AVAudioSession.sharedInstance().isOtherAudioPlaying else {
            silentTicks = 0
            return
        }
        silentTicks += 1
        if silentTicks >= 16 {  // ~8 s
            stopHostSpeaker(note: "The stream went silent while this iPhone played along, so it stopped playing along.")
        }
    }

    // MARK: - System Audio Capture (ScreenCaptureKit)

    func chooseCapture() {
        guard canShare else { return }
        error = nil
        #if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
        if #available(iOS 27.0, *) {
            let picker = SCContentSharingPicker.shared
            guard picker.isAvailable else {
                error = "System audio sharing isn’t available on this device. Check Screen Recording restrictions in Settings."
                return
            }
            captureState = .choosing
            let bridge: CapturePickerBridge
            if let existing = pickerBridge {
                bridge = existing
            } else {
                let created = CapturePickerBridge(room: self)
                pickerBridge = created
                bridge = created
            }
            var pickerConfig = SCContentSharingPickerConfiguration()
            pickerConfig.showsMicrophoneControl = false
            pickerConfig.showsCameraControl = false
            picker.defaultConfiguration = pickerConfig
            picker.add(bridge)
            picker.isActive = true
            picker.present()
        } else {
            error = "Live system audio sharing needs iOS 27 or later."
        }
        #else
        error = "System audio sharing requires a physical iPhone."
        #endif
    }

    func stopCapture(notify: Bool = true) {
        guard captureState != .idle else { return }
        let wasAnnounced = captureState == .sharing
        captureState = .idle
        stopHostSpeaker()
        hasAudio = false
        usingOpus = false
        lastAudibleMs = -.infinity
        audioRelayState?.deactivate()
        audioRelayState = nil
        audioQueue?.finish()
        audioQueue = nil
        sendAudioTask?.cancel()
        sendAudioTask = nil
        realtimeAudio?.close()
        realtimeAudio = nil

        #if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
        if #available(iOS 27.0, *) {
            captureOutput = nil
            let picker = SCContentSharingPicker.shared
            if let bridge = pickerBridge {
                picker.remove(bridge)
            }
            picker.isActive = false
            if let oldStream = stream {
                stream = nil
                Task { try? await oldStream.stopCapture() }
            }
        }
        #endif

        if notify, wasAnnounced {
            if isDirectHosting {
                embeddedRelay?.stopDirectLive()
            } else if let connection = socket {
                Task { [weak self] in
                    do {
                        try await self?.send(["type": "live", "on": false], to: connection)
                    } catch {
                        if !Task.isCancelled {
                            self?.connectionLost(connection, error: error)
                        }
                    }
                }
            }
        }
    }

    #if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
    @available(iOS 27.0, *)
    private func noteAudible(at timestampMs: Double) {
        guard captureState == .sharing else { return }
        lastAudibleMs = timestampMs
        if !hasAudio { hasAudio = true }
    }

    @available(iOS 27.0, *)
    private func disableOpusFromSender(for sessionState: AudioRelayState, connection: RoomSocket) {
        guard audioRelayState === sessionState else { return }
        usingOpus = false
        realtimeAudio?.close()
        realtimeAudio = nil
        Task { [weak self] in
            guard let self, self.socket === connection else { return }
            do {
                try await self.send(["type": "media-disable"], to: connection)
            } catch {
                if !Task.isCancelled {
                    self.connectionLost(connection, error: error)
                }
            }
        }
    }

    @available(iOS 27.0, *)
    fileprivate func handlePickerCancel() {
        if captureState == .choosing {
            stopCapture(notify: false)
        }
    }

    @available(iOS 27.0, *)
    fileprivate func handlePickerFail() {
        guard captureState == .choosing else { return }
        stopCapture(notify: false)
        error = "The system sharing picker couldn’t open. Try again on an iPhone."
    }

    @available(iOS 27.0, *)
    fileprivate func handleStreamStop(_ stoppedStream: SCStream, error stopError: any Error) {
        guard stream === stoppedStream else { return }
        stopCapture(notify: true)
        let nsError = stopError as NSError
        if nsError.domain == SCStreamErrorDomain, nsError.code == SCStreamError.userStopped.rawValue {
            return
        }
        error = "System audio sharing ended. Tap Start streaming to try again."
    }

    @available(iOS 27.0, *)
    fileprivate func startCapture(_ filter: SCContentFilter) async {
        guard captureState == .choosing, isDirectHosting || socket != nil else { return }
        let directRelay = isDirectHosting ? embeddedRelay : nil
        let externalConnection = socket
        captureState = .starting
        usingOpus = isDirectHosting

        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.sampleRate = 48_000
        config.channelCount = 2
        config.excludesCurrentProcessAudio = true

        let bridge: CapturePickerBridge
        if let existing = pickerBridge {
            bridge = existing
        } else {
            let created = CapturePickerBridge(room: self)
            pickerBridge = created
            bridge = created
        }

        let candidate = SCStream(filter: filter, configuration: config, delegate: bridge)
        stream = candidate

        let (packets, continuation) = AsyncStream.makeStream(
            of: QueuedPacket.self,
            bufferingPolicy: .bufferingNewest(32)
        )
        audioQueue = continuation

        let output = AudioCaptureOutput(continuation: continuation) { [weak self] audibleMs in
            Task { @MainActor [weak self] in
                self?.noteAudible(at: audibleMs)
            }
        }
        captureOutput = output

        do {
            try candidate.addStreamOutput(output, type: .audio, sampleHandlerQueue: captureQueue)
            try await candidate.startCapture()
        } catch {
            guard stream === candidate else {
                try? await candidate.stopCapture()
                return
            }
            stopCapture(notify: false)
            let nsError = error as NSError
            if nsError.domain == SCStreamErrorDomain, nsError.code == SCStreamError.userDeclined.rawValue {
                return
            }
            self.error = "Couldn’t share system audio. Try starting the system picker again."
            return
        }

        guard stream === candidate else {
            try? await candidate.stopCapture()
            return
        }

        // Direct on-device hosting path: zero loopback socket hop, direct in-memory Opus v2 fanout!
        if let directRelay {
            guard let opusEncoder = LiveAudio.OpusStreamEncoder() else {
                stopCapture(notify: false)
                self.error = "Opus hardware encoder unavailable."
                return
            }
            let relayState = AudioRelayState(clockOffset: 0, useOpus: true)
            audioRelayState = relayState
            directRelay.startDirectLive(shared: playAlong)
            captureState = .sharing
            usingOpus = true
            startHostSpeaker()

            // Keep hasAudio indicator updated in direct mode (where external clockTask isn't running)
            clockTask?.cancel()
            clockTask = Task { [weak self] in
                while let self, !Task.isCancelled, self.captureState == .sharing {
                    let now = LiveAudio.monotonicMs
                    self.hasAudio = now - self.lastAudibleMs < 2_500
                    self.partyDelayMs = directRelay.currentLiveDelay().map { Int($0.rounded()) }
                    self.watchPlayAlong()
                    try? await Task.sleep(for: .milliseconds(500))
                }
            }

            sendAudioTask = Task.detached(priority: .high) {
                for await packet in packets {
                    let snapshot = relayState.snapshot
                    guard !Task.isCancelled, snapshot.active else { return }
                    let age = LiveAudio.monotonicMs - packet.audio.captureMs
                    guard age >= -5, age < LiveAudio.maxCaptureAgeMs else { continue }
                    if let opusV2 = opusEncoder.encode(
                        packet.audio,
                        sequence: packet.sequence,
                        serverTimestampMs: packet.audio.captureMs
                    ) {
                        directRelay.broadcastOpusV2(opusV2, captureMs: packet.audio.captureMs)
                    }
                }
            }
            return
        }

        // External relay path: AES-128-GCM Opus v2 UDP + WebSocket PCM fallback
        guard let connection = externalConnection, socket === connection else {
            try? await candidate.stopCapture()
            return
        }

        let relayState = AudioRelayState(clockOffset: syncClock.offset)
        audioRelayState = relayState
        let media = (code != nil && address != nil) ? RealtimeAudio(room: code!, address: address!) : nil
        realtimeAudio = media

        var announcement: [String: Any] = ["type": "live", "source": "iphone", "on": true]
        if let media { announcement["mediaKey"] = media.mediaKey }

        do {
            try await send(announcement, to: connection)
        } catch {
            guard stream === candidate else { return }
            stopCapture(notify: false)
            if !Task.isCancelled {
                connectionLost(connection, error: error)
            }
            return
        }

        guard stream === candidate, socket === connection else { return }
        media?.probe()
        captureState = .sharing

        sendAudioTask = Task.detached(priority: .high) { [weak self] in
            do {
                for await packet in packets {
                    let snapshot = relayState.snapshot
                    guard !Task.isCancelled, snapshot.active else { return }
                    let age = LiveAudio.monotonicMs - packet.audio.captureMs
                    guard age >= -5, age < LiveAudio.maxCaptureAgeMs else { continue }

                    if snapshot.useOpus, let media {
                        if media.send(packet.audio, sequence: packet.sequence, clockOffset: snapshot.clockOffset) {
                            continue
                        }
                        relayState.setUseOpus(false)
                        media.close()
                        await self?.disableOpusFromSender(for: relayState, connection: connection)
                    }

                    guard let offset = snapshot.clockOffset else { continue }
                    let bytes = packet.audio.encode(
                        sequence: packet.sequence,
                        clockOffset: offset,
                        senderAgeMs: max(0, age)
                    )
                    try await connection.send(bytes, binary: true)
                }
            } catch {
                guard !Task.isCancelled, relayState.snapshot.active else { return }
                await self?.connectionLost(connection, error: error)
            }
        }
    }
    #endif
}

#if canImport(ScreenCaptureKit) && os(iOS) && !targetEnvironment(macCatalyst)
@available(iOS 27.0, *)
private final class AudioCaptureOutput: NSObject, SCStreamOutput, @unchecked Sendable {
    private let continuation: AsyncStream<HostRoom.QueuedPacket>.Continuation
    private let onAudible: @Sendable (Double) -> Void
    private var packetizer = LiveAudio.Packetizer()
    private var sequence: UInt32 = 0
    private var lastReportedAudibleMs = -Double.infinity

    init(
        continuation: AsyncStream<HostRoom.QueuedPacket>.Continuation,
        onAudible: @escaping @Sendable (Double) -> Void
    ) {
        self.continuation = continuation
        self.onAudible = onAudible
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio,
            let capture = LiveAudio.read(sampleBuffer, captureClock: stream.synchronizationClock)
        else { return }
        packetizer.append(capture) { packet, skippedFrames in
            if skippedFrames > 0 {
                sequence &+= skippedFrames
            }
            continuation.yield(HostRoom.QueuedPacket(sequence: sequence, audio: packet))
            sequence &+= 1
            if packet.isAudible {
                let now = LiveAudio.monotonicMs
                if now - lastReportedAudibleMs >= 200 {
                    lastReportedAudibleMs = now
                    onAudible(now)
                }
            }
        }
    }
}

@available(iOS 27.0, *)
private final class CapturePickerBridge: NSObject, SCContentSharingPickerObserver, SCStreamDelegate, @unchecked Sendable {
    private nonisolated(unsafe) weak var room: HostRoom?

    init(room: HostRoom) {
        self.room = room
    }

    func contentSharingPicker(
        _ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?
    ) {
        let target = room
        Task { @MainActor in
            await target?.startCapture(filter)
        }
    }

    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        let target = room
        Task { @MainActor in
            target?.handlePickerCancel()
        }
    }

    func contentSharingPickerStartDidFailWithError(_ error: any Error) {
        let target = room
        Task { @MainActor in
            target?.handlePickerFail()
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: any Error) {
        let target = room
        Task { @MainActor in
            target?.handleStreamStop(stream, error: error)
        }
    }
}
#endif

/// Records the host's mic, placing every sample on the shared monotonic clock
/// (`LiveAudio.monotonicMs`) that the relay schedules guest clicks on.
private final class MicRecorder: @unchecked Sendable {
    struct Recording {
        var startMs: Double = 0
        var sampleRate: Double = 48_000
        var samples: [Float] = []
    }

    private let engine = AVAudioEngine()
    private let state = Mutex(Recording())
    private var started = false

    func start() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw CancellationError() }
        // The tap's host time is when the buffer reached the app; the mic itself heard it earlier.
        let inputLatencyMs = AVAudioSession.sharedInstance().inputLatency * 1_000
        state.withLock { $0 = Recording(startMs: 0, sampleRate: format.sampleRate, samples: []) }
        input.installTap(onBus: 0, bufferSize: 2_048, format: format) { [self] buffer, when in
            guard let channel = buffer.floatChannelData?[0], when.isHostTimeValid else { return }
            let bufferMs = AVAudioTime.seconds(forHostTime: when.hostTime) * 1_000 - inputLatencyMs
            let frames = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))
            state.withLock { rec in
                if rec.samples.isEmpty {
                    rec.startMs = bufferMs
                } else {
                    // Only re-align on a real gap (a dropped buffer), not timestamp jitter.
                    let expected = Int(((bufferMs - rec.startMs) * rec.sampleRate / 1_000).rounded())
                    if abs(expected - rec.samples.count) > Int(rec.sampleRate / 500), expected > 0 {
                        if expected > rec.samples.count {
                            rec.samples.append(contentsOf: repeatElement(0, count: expected - rec.samples.count))
                        } else {
                            rec.samples.removeLast(rec.samples.count - expected)
                        }
                    }
                }
                rec.samples.append(contentsOf: frames)
            }
        }
        started = true
        engine.prepare()
        try engine.start()
    }

    func snapshot() -> Recording {
        state.withLock { $0 }
    }

    func stop() {
        guard started else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        started = false
    }
}
