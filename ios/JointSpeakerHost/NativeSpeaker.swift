import AVFAudio
import AudioToolbox
import CoreMedia
import Foundation
import Network
import Observation
import Synchronization

@MainActor
@Observable
final class NativeSpeaker {
    private(set) var connecting = false
    private(set) var connected = false
    private(set) var roomCode: String?
    private(set) var serverAuthority: String?
    private(set) var speakersCount = 0
    private(set) var hostOnline = false
    private(set) var liveOn = false
    private(set) var directUdpActive = false
    private(set) var rttMs: Int?
    private(set) var trackName: String?
    private(set) var loadingSong = false
    private(set) var playingSong = false
    private(set) var songPosition: Double = 0
    private(set) var songDuration: Double = 0
    private(set) var checkingSound = false
    private(set) var decodedFrames: Int = 0
    private(set) var error: String?

    var speakerName: String = "iPhone Speaker" {
        didSet { sendStatusSoon() }
    }

    var muted: Bool = false {
        didSet {
            renderCore.setMuted(muted)
            songPlayer.setMuted(muted)
            sendStatusSoon()
        }
    }

    /// Positive means this speaker sounds late, so schedule audio earlier (matching web Timing slider).
    var nudgeMs: Double = 0 {
        didSet {
            let clamped = max(-250, min(250, nudgeMs))
            if clamped != nudgeMs {
                nudgeMs = clamped
                return
            }
            renderCore.setNudgeMs(clamped)
            songPlayer.setNudgeMs(clamped)
            audioPipeline.updateConfig { $0.nudgeMs = clamped }
            sendStatusSoon()
        }
    }

    var transportDescription: String {
        if !connected { return "Disconnected" }
        if liveOn {
            return directUdpActive ? "Direct UDP Opus" : "WebSocket Audio"
        }
        if trackName != nil {
            return playingSong ? "Synced Song" : "Song Ready"
        }
        return "Synced · Waiting"
    }

    private let enableHardwareAudio: Bool
    private let clientId = UUID().uuidString.lowercased()
    @ObservationIgnored let renderCore = RealtimeRenderCore()
    @ObservationIgnored let songPlayer = SongRenderPlayer()
    @ObservationIgnored private var audioPipeline: AudioReceivePipeline!

    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var liveSourceNode: AVAudioSourceNode?
    @ObservationIgnored private var songSourceNode: AVAudioSourceNode?
    @ObservationIgnored private var routeChangeObserver: (any NSObjectProtocol)?
    @ObservationIgnored private var cachedOutputLatencyMs: Double = 15.0

    @ObservationIgnored private var baseHTTPURL: URL?
    @ObservationIgnored private var socket: RoomSocket?
    @ObservationIgnored private var receiveTask: Task<Void, Never>?
    @ObservationIgnored private var pingTask: Task<Void, Never>?
    @ObservationIgnored private var statusTask: Task<Void, Never>?
    @ObservationIgnored private var udpTask: Task<Void, Never>?
    @ObservationIgnored private var songDownloadTask: Task<Void, Never>?
    @ObservationIgnored private var songPositionTask: Task<Void, Never>?
    @ObservationIgnored private var pauseWorkTask: Task<Void, Never>?
    @ObservationIgnored private var udpSocket: SpeakerUDPSocket?

    // Clock & stream timing state
    @ObservationIgnored private var syncClock = SyncClock()
    @ObservationIgnored private var burstPingsRemaining = 0
    @ObservationIgnored private var lastClockMonoMs = LiveAudio.monotonicMs
    @ObservationIgnored private var lastClockContMs = LiveAudio.continuousMs
    @ObservationIgnored private var lastPongMs = -Double.infinity

    @ObservationIgnored private var currentLiveStartedAt: Double?
    @ObservationIgnored private var currentTrackId: String?
    @ObservationIgnored private var readyTrackId: String?
    @ObservationIgnored private var currentPlayback: PlaybackInfo?
    @ObservationIgnored private var pendingBeeps: (at: Double, count: Int, interval: Double)?

    struct RampInfo: Decodable, Equatable, Sendable {
        let from: Double
        let at: Double
        let duration: Double
    }

    private struct PlaybackInfo: Decodable, Equatable, Sendable {
        let playing: Bool
        let startAt: Double
        let offset: Double
        let pauseAt: Double
    }

    private struct InboundRelayMessage: Decodable {
        struct LiveInfo: Decodable {
            let on: Bool
            let source: String?
            let direct: Bool?
            let transport: String?
            let startedAt: Double?
            let delay: Double?
            let ramp: RampInfo?
        }
        struct TrackInfo: Decodable {
            let id: String
            let name: String
            let url: String
        }
        struct RoomState: Decodable {
            let room: String
            let delay: Double
            let live: LiveInfo
            let track: TrackInfo?
            let playback: PlaybackInfo
            let hostOnline: Bool
            let speakers: Int
        }
        let type: String
        let room: String?
        let udpToken: String?
        let udpPort: Int?
        let state: RoomState?
        let t0: Double?
        let ts: Double?
        let at: Double?
        let count: Int?
        let interval: Double?
        let nudge: Double?
        let code: String?
        let message: String?
    }

    init(enableHardwareAudio: Bool = true) {
        self.enableHardwareAudio = enableHardwareAudio
        let core = self.renderCore
        self.audioPipeline = AudioReceivePipeline(renderCore: core) { [weak self] frames, udpActive, leadReady in
            Task { @MainActor [weak self] in
                guard let self, self.connected else { return }
                self.decodedFrames = frames
                let udpChanged = self.directUdpActive != udpActive
                if udpChanged {
                    self.directUdpActive = udpActive
                }
                if udpChanged || leadReady {
                    self.sendStatusSoon()
                }
            }
        }
    }

    nonisolated static func parseJoinInput(addressOrInvite: String, roomCodeInput: String) -> (httpURL: URL, wsURL: URL, code: String)? {
        var rawAddress = addressOrInvite.trimmingCharacters(in: .whitespacesAndNewlines)
        var extractedCode = roomCodeInput
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .filter { $0.isLetter }

        // Allow pasting a full invite URL in EITHER field!
        for candidate in [rawAddress, roomCodeInput.trimmingCharacters(in: .whitespacesAndNewlines)] where candidate.contains("://") || candidate.contains("?r=") || candidate.contains("?room=") || candidate.contains("?code=") {
            let normalized = candidate.contains("://") ? candidate : ("http://" + candidate)
            if let comps = URLComponents(string: normalized), let host = comps.host, !host.isEmpty {
                rawAddress = normalized
                for item in comps.queryItems ?? [] where ["r", "room", "code"].contains(item.name.lowercased()) {
                    if let val = item.value?.uppercased().filter(\.isLetter), val.count == 4 {
                        extractedCode = val
                        break
                    }
                }
            }
        }

        guard extractedCode.count == 4,
            extractedCode.utf8.allSatisfy({ $0 >= 0x41 && $0 <= 0x5A }),
            !rawAddress.isEmpty,
            !rawAddress.contains(where: \.isWhitespace)
        else { return nil }

        let urlString: String
        if rawAddress.contains("://") {
            urlString = rawAddress
        } else if rawAddress.filter({ $0 == ":" }).count >= 2 && !rawAddress.hasPrefix("[") {
            urlString = "http://[\(rawAddress)]"
        } else {
            urlString = "http://" + rawAddress
        }

        guard var comps = URLComponents(string: urlString),
            let rawScheme = comps.scheme?.lowercased(),
            let rawHost = comps.host, !rawHost.isEmpty,
            comps.user == nil, comps.password == nil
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

        if let port = comps.port, !(1 ... 65_535).contains(port) {
            return nil
        }

        let cleanHost = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
        guard !cleanHost.isEmpty, cleanHost != "0.0.0.0", cleanHost != "::" else { return nil }

        comps.scheme = httpScheme
        comps.path = "/"
        comps.query = nil
        comps.fragment = nil
        guard let httpURL = comps.url else { return nil }

        comps.scheme = wsScheme
        comps.path = "/ws"
        guard let wsURL = comps.url else { return nil }
        return (httpURL, wsURL, extractedCode)
    }

    func join(addressOrInvite: String, roomCode: String) {
        guard !connecting, !connected else { return }
        error = nil
        guard let parsed = Self.parseJoinInput(addressOrInvite: addressOrInvite, roomCodeInput: roomCode) else {
            error = "Enter the host address (or paste the invite link) and the 4-letter party code."
            return
        }

        connecting = true
        baseHTTPURL = parsed.httpURL
        serverAuthority = Self.authorityString(for: parsed.httpURL)
        lastClockMonoMs = LiveAudio.monotonicMs
        lastClockContMs = LiveAudio.continuousMs
        lastPongMs = lastClockMonoMs
        syncClock.reset()
        burstPingsRemaining = 8
        decodedFrames = 0

        let roomBytes = Array(parsed.code.uppercased().utf8)
        audioPipeline.resetStream(clearTotalFrames: true)
        audioPipeline.updateConfig { cfg in
            cfg.expectedRoomBytes = roomBytes
            cfg.liveOn = false
            cfg.nudgeMs = self.nudgeMs
            cfg.outputLatencyMs = self.cachedOutputLatencyMs
            cfg.clockOffsetMs = nil
            cfg.clockSynced = false
        }

        let connection = RoomSocket(url: parsed.wsURL)
        socket = connection
        connection.start()

        let hello: [String: Any] = [
            "type": "hello",
            "role": "listener",
            "room": parsed.code,
            "name": speakerName,
            "clientId": clientId,
        ]

        let pipeline = audioPipeline!
        receiveTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.sendJSON(hello, to: connection)
                while !Task.isCancelled {
                    let inbound = try await connection.receive()
                    guard self.socket === connection, !Task.isCancelled else { return }
                    switch inbound {
                    case .text(let text):
                        self.handleTextMessage(text, from: connection)
                    case .binary(let bytes):
                        if !pipeline.isDirectUdpFresh {
                            pipeline.enqueueWebSocketBinary(bytes)
                        }
                    }
                }
            } catch {
                if !Task.isCancelled {
                    self.handleDisconnect(from: connection, error: error)
                }
            }
        }

        statusTask = Task { [weak self] in
            var tick = 0
            while let self, !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, self.connected else { continue }
                tick &+= 1
                if self.engine != nil {
                    self.refreshHardwareOutputLatency()
                }
                let udpFresh = self.audioPipeline.isDirectUdpFresh
                if self.directUdpActive != udpFresh {
                    self.directUdpActive = udpFresh
                    await self.sendCurrentStatus()
                } else if tick % 2 == 0 {
                    await self.sendCurrentStatus()
                }
            }
        }
    }

    func leave() {
        teardownSession(clearError: true)
    }

    func clearError() {
        if error != nil { error = nil }
    }

    func didBecomeActive() {
        guard connected else { return }
        checkClockContinuity()
        if liveOn || playingSong || checkingSound || songPlayer.hasLoadedTrack || engine != nil {
            ensureEngineRunning()
        }
        if let connection = socket {
            burstPingsRemaining = 8
            startPingLoop(for: connection)
        }
    }

    // MARK: - Session Teardown & Error Handling

    private func teardownSession(clearError: Bool) {
        if clearError { error = nil }
        connecting = false
        connected = false
        roomCode = nil
        serverAuthority = nil
        speakersCount = 0
        hostOnline = false
        liveOn = false
        directUdpActive = false
        rttMs = nil
        trackName = nil
        loadingSong = false
        playingSong = false
        songPosition = 0
        songDuration = 0
        checkingSound = false

        receiveTask?.cancel()
        pingTask?.cancel()
        statusTask?.cancel()
        udpTask?.cancel()
        songDownloadTask?.cancel()
        songPositionTask?.cancel()
        pauseWorkTask?.cancel()
        receiveTask = nil
        pingTask = nil
        statusTask = nil
        udpTask = nil
        songDownloadTask = nil
        songPositionTask = nil
        pauseWorkTask = nil

        udpSocket?.close()
        udpSocket = nil

        let oldSocket = socket
        socket = nil
        oldSocket?.close()

        stopSongPlayer()
        songPlayer.unloadTrack()
        songPlayer.clearClockOffset()
        audioPipeline.updateConfig { $0.liveOn = false }
        audioPipeline.resetStream(clearTotalFrames: false)
        renderCore.resetAll()

        syncClock.reset()
        burstPingsRemaining = 0
        currentLiveStartedAt = nil
        currentTrackId = nil
        readyTrackId = nil
        currentPlayback = nil
        pendingBeeps = nil

        teardownAudioEngine()
    }

    private func handleDisconnect(from connection: RoomSocket, error failure: any Error) {
        guard socket === connection else { return }
        let reason = (failure as? RoomSocket.SocketError) ?? connection.terminalError
        teardownSession(clearError: false)
        switch reason {
        case .partyEnded:
            error = "The host ended the party."
        case .replaced:
            error = "This speaker is open in another session."
        case .localNetworkDenied:
            error = "Local network access is off. Allow Local Network for Joint Speaker in Settings."
        default:
            if error == nil {
                error = "Connection to the party was lost. Check Wi-Fi or Hotspot and rejoin."
            }
        }
    }

    // MARK: - Protocol Handling

    private func handleTextMessage(_ text: String, from connection: RoomSocket) {
        guard let msg = try? JSONDecoder().decode(InboundRelayMessage.self, from: Data(text.utf8)) else { return }

        switch msg.type {
        case "welcome":
            connecting = false
            connected = true
            roomCode = msg.room
            if let room = msg.room {
                let bytes = Array(room.uppercased().utf8)
                audioPipeline.updateConfig { $0.expectedRoomBytes = bytes }
            }
            burstPingsRemaining = 8
            startPingLoop(for: connection)
            if let room = msg.room,
                let tokenHex = msg.udpToken,
                let udpPort = msg.udpPort,
                (1 ... 65_535).contains(udpPort),
                let baseHTTPURL
            {
                startDirectUDP(room: room, tokenHex: tokenHex, port: UInt16(udpPort), baseURL: baseHTTPURL)
            }
            if let state = msg.state {
                applyRoomState(state)
            }
            sendStatusSoon()

        case "state":
            if let state = msg.state {
                applyRoomState(state)
            }

        case "pong":
            if let t0 = msg.t0, let ts = msg.ts {
                handlePong(t0: t0, ts: ts)
            }

        case "beeps":
            let count = msg.count ?? 12
            let interval = msg.interval ?? 500
            if let at = msg.at {
                scheduleBeeps(atServerMs: at, count: count, intervalMs: interval)
            }

        case "nudge":
            // The host's auto-tune measured this speaker and sent a new Timing.
            if let nudge = msg.nudge, nudge.isFinite {
                nudgeMs = nudge
                sendStatusSoon()
            }

        case "ended":
            teardownSession(clearError: false)
            error = "The host ended the party."

        case "error":
            let message = msg.message ?? "Unable to join that party."
            teardownSession(clearError: false)
            error = message

        default:
            break
        }
    }

    private func applyRoomState(_ state: InboundRelayMessage.RoomState) {
        speakersCount = state.speakers
        hostOnline = state.hostOnline
        let delayMs = state.live.delay ?? state.delay
        let ramp = state.live.on ? state.live.ramp : nil

        let wasLive = liveOn
        let startedChanged = currentLiveStartedAt != state.live.startedAt
        liveOn = state.live.on
        currentLiveStartedAt = state.live.startedAt

        if state.live.on {
            stopSongPlayer()
            ensureEngineRunning()
            if !wasLive || startedChanged {
                audioPipeline.resetStream(clearTotalFrames: false)
            }
            audioPipeline.updateConfig { cfg in
                cfg.liveOn = true
                cfg.phoneSource = state.live.source == "iphone"
                cfg.speakersCount = state.speakers
                cfg.delayMs = delayMs
                cfg.ramp = ramp
                cfg.outputLatencyMs = self.cachedOutputLatencyMs
            }
        } else {
            audioPipeline.updateConfig { cfg in
                cfg.liveOn = false
                cfg.speakersCount = state.speakers
                cfg.delayMs = delayMs
                cfg.ramp = nil
            }
            if wasLive {
                audioPipeline.resetStream(clearTotalFrames: false)
            }
        }

        if let track = state.track {
            trackName = track.name
            if currentTrackId != track.id {
                currentTrackId = track.id
                readyTrackId = nil
                downloadTrack(id: track.id, relativePath: track.url)
            }
        } else if currentTrackId != nil {
            stopSongPlayer()
            songPlayer.unloadTrack()
            currentTrackId = nil
            readyTrackId = nil
            trackName = nil
            songDuration = 0
            songPosition = 0
        }

        let prevPlayback = currentPlayback
        currentPlayback = state.playback
        if !state.live.on, let track = state.track, readyTrackId == track.id {
            if prevPlayback != state.playback || wasLive {
                applySongPlayback(state.playback)
            }
        } else if state.live.on {
            playingSong = false
        }
    }

    // MARK: - Direct UDP (JSUB / JACK / JMED) — Zero @MainActor Hops

    private func startDirectUDP(room: String, tokenHex: String, port: UInt16, baseURL: URL) {
        udpTask?.cancel()
        udpSocket?.close()
        udpSocket = nil

        guard room.utf8.count == 4,
            let tokenBytes = Self.hexToData(tokenHex), tokenBytes.count == 4,
            let rawHost = baseURL.host(percentEncoded: false) ?? baseURL.host
        else { return }

        let cleanHost = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !cleanHost.isEmpty else { return }

        var jsub = Data(capacity: 12)
        jsub.append(contentsOf: [0x4A, 0x53, 0x55, 0x42]) // "JSUB"
        jsub.append(Data(room.uppercased().utf8))
        jsub.append(tokenBytes)

        let pipeline = audioPipeline!
        guard let client = SpeakerUDPSocket(host: cleanHost, port: port, queue: pipeline.decodeQueue) else { return }
        udpSocket = client
        client.start { datagram in
            pipeline.handleUDPDatagramOnQueue(datagram)
        }

        let keepalivePacket = jsub
        udpTask = Task { [weak self] in
            while let self, !Task.isCancelled, self.udpSocket === client {
                client.send(keepalivePacket)
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    // MARK: - Clock Sync & Status

    private func startPingLoop(for connection: RoomSocket) {
        pingTask?.cancel()
        lastPongMs = LiveAudio.monotonicMs
        pingTask = Task { [weak self] in
            guard let self else { return }
            do {
                while !Task.isCancelled, self.socket === connection {
                    self.checkClockContinuity()
                    let now = LiveAudio.monotonicMs
                    if now - max(self.lastPongMs, connection.lastActivityMs) > 8_000 {
                        self.handleDisconnect(from: connection, error: RoomSocket.SocketError.disconnected)
                        return
                    }
                    let t0 = LiveAudio.monotonicMs
                    try await self.sendJSON(["type": "ping", "t0": t0], to: connection)
                    let interval: Int
                    if self.burstPingsRemaining > 0 {
                        self.burstPingsRemaining -= 1
                        interval = 50
                    } else if self.syncClock.samples.count < 8 {
                        interval = 60
                    } else {
                        interval = 1_500
                    }
                    try await Task.sleep(for: .milliseconds(interval))
                }
            } catch {
                if !Task.isCancelled {
                    self.handleDisconnect(connection: connection, error: error)
                }
            }
        }
    }

    private func handleDisconnect(connection: RoomSocket, error: any Error) {
        handleDisconnect(from: connection, error: error)
    }

    private func handlePong(t0: Double, ts: Double) {
        checkClockContinuity()
        let received = LiveAudio.monotonicMs
        let rtt = received - t0
        guard t0.isFinite, ts.isFinite, (0 ..< 5_000).contains(rtt) else { return }
        lastPongMs = received

        syncClock.addSample(t0: t0, serverTs: ts, received: received)
        rttMs = syncClock.minRtt.map { Int($0.rounded()) }

        let currentOffset = syncClock.offset
        let synced = syncClock.isSynced
        if let currentOffset {
            songPlayer.setClockOffsetMs(currentOffset)
        }
        audioPipeline.updateConfig { cfg in
            cfg.clockOffsetMs = currentOffset
            cfg.clockSynced = synced
        }

        if let pending = pendingBeeps, synced, currentOffset != nil {
            pendingBeeps = nil
            scheduleBeeps(atServerMs: pending.at, count: pending.count, intervalMs: pending.interval)
        }
    }

    private func checkClockContinuity() {
        let nowMono = LiveAudio.monotonicMs
        let nowCont = LiveAudio.continuousMs
        let monoDelta = nowMono - lastClockMonoMs
        let contDelta = nowCont - lastClockContMs
        lastClockMonoMs = nowMono
        lastClockContMs = nowCont
        if abs(contDelta - monoDelta) > 200 {
            syncClock.reset()
            songPlayer.clearClockOffset()
            burstPingsRemaining = 8
            audioPipeline.updateConfig { cfg in
                cfg.clockOffsetMs = nil
                cfg.clockSynced = false
            }
        }
    }

    private func sendStatusSoon() {
        guard connected else { return }
        Task { [weak self] in
            await self?.sendCurrentStatus()
        }
    }

    private func sendCurrentStatus() async {
        guard connected, let connection = socket else { return }
        var payload: [String: Any] = [
            "type": "status",
            "name": speakerName,
            "audio": muted ? "muted" : "ready",
            "nudge": Int(nudgeMs.rounded()),
            "directUdp": directUdpActive,
        ]
        if let rttMs { payload["rtt"] = rttMs }
        if let readyTrackId { payload["ready"] = readyTrackId }
        if let startedAt = currentLiveStartedAt { payload["phoneStart"] = startedAt }
        if liveOn, speakersCount > 2, let lead = audioPipeline.requiredPhoneLeadMs() {
            payload["phoneLead"] = lead
        }
        try? await sendJSON(payload, to: connection)
    }

    private func sendJSON(_ object: [String: Any], to connection: RoomSocket) async throws {
        let data = try JSONSerialization.data(withJSONObject: object)
        try await connection.send(data, binary: false)
    }

    // MARK: - Sound Check Beeps

    private func scheduleBeeps(atServerMs: Double, count: Int, intervalMs: Double) {
        guard let offset = syncClock.offset, syncClock.isSynced else {
            pendingBeeps = (atServerMs, count, intervalMs)
            return
        }
        ensureEngineRunning()
        refreshHardwareOutputLatency()
        let latencyMs = cachedOutputLatencyMs
        var events: [(monoMs: Double, freq: Float)] = []
        let nowMono = LiveAudio.monotonicMs
        for i in 0 ..< max(0, min(24, count)) {
            let targetMono = (atServerMs + Double(i) * intervalMs - offset) - nudgeMs - latencyMs
            if targetMono >= nowMono - 5 {
                events.append((targetMono, i % 4 == 0 ? 1568 : 1046))
            }
        }
        renderCore.scheduleBeeps(events)
        checkingSound = true
        let totalDurationMs = max(500, (atServerMs - offset - nowMono) + Double(max(0, count - 1)) * intervalMs + 200)
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(min(15_000, totalDurationMs))))
            self?.checkingSound = false
        }
    }

    // MARK: - Synced Song File Download & Closed-Loop Playback

    private func downloadTrack(id: String, relativePath: String) {
        songDownloadTask?.cancel()
        stopSongPlayer()
        songPlayer.unloadTrack()
        guard let baseHTTPURL,
            let url = URL(string: relativePath, relativeTo: baseHTTPURL)?.absoluteURL
        else { return }

        loadingSong = true
        songDownloadTask = Task { [weak self] in
            do {
                let (data, response) = try await URLSession.shared.data(from: url)
                guard let self, !Task.isCancelled, self.currentTrackId == id else { return }
                guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode), !data.isEmpty else {
                    self.loadingSong = false
                    self.error = "Couldn’t download the song from the host."
                    return
                }

                let ext = Self.fileExtension(forMime: http.value(forHTTPHeaderField: "Content-Type"), fallbackPath: relativePath)
                let dst = FileManager.default.temporaryDirectory
                    .appendingPathComponent("js-speaker-\(id)-\(UUID().uuidString).\(ext)")
                defer {
                    try? FileManager.default.removeItem(at: dst)
                }
                try data.write(to: dst, options: .atomic)

                let decodedDuration = try await self.songPlayer.loadTrack(from: dst)
                guard !Task.isCancelled, self.currentTrackId == id else {
                    self.songPlayer.unloadTrack()
                    return
                }

                // Pre-warm AVAudioEngine immediately so Play starts on the exact sample without cold-start delay!
                self.ensureEngineRunning()
                self.refreshHardwareOutputLatency()
                self.songPlayer.setMuted(self.muted)
                self.songPlayer.setNudgeMs(self.nudgeMs)
                if let offset = self.syncClock.offset {
                    self.songPlayer.setClockOffsetMs(offset)
                }

                self.songDuration = decodedDuration
                self.loadingSong = false
                self.readyTrackId = id
                self.sendStatusSoon()

                if !self.liveOn, let playback = self.currentPlayback {
                    self.applySongPlayback(playback)
                }
            } catch {
                guard let self, !Task.isCancelled, self.currentTrackId == id else { return }
                self.loadingSong = false
            }
        }
    }

    private func applySongPlayback(_ playback: PlaybackInfo) {
        pauseWorkTask?.cancel()
        pauseWorkTask = nil

        if let offset = syncClock.offset {
            songPlayer.setClockOffsetMs(offset)
        } else {
            songPlayer.clearClockOffset()
        }
        songPlayer.setNudgeMs(nudgeMs)
        songPlayer.setMuted(muted)

        guard playback.playing, songPlayer.hasLoadedTrack else {
            songPlayer.setSchedule(
                SongRenderPlayer.Schedule(
                    playing: false,
                    startAtServerMs: 0,
                    offsetSeconds: playback.offset,
                    pauseAtServerMs: playback.pauseAt
                )
            )
            if playback.pauseAt > 0, let offset = syncClock.offset {
                let waitMs = (playback.pauseAt - offset) - LiveAudio.monotonicMs
                if waitMs > 5 && waitMs < 2_000 {
                    pauseWorkTask = Task { [weak self] in
                        try? await Task.sleep(for: .milliseconds(Int(waitMs)))
                        guard let self, !Task.isCancelled else { return }
                        self.stopSongPlayer()
                        self.songPosition = playback.offset
                    }
                    return
                }
            }
            stopSongPlayer()
            songPosition = playback.offset
            return
        }

        ensureEngineRunning()
        refreshHardwareOutputLatency()
        songPlayer.setSchedule(
            SongRenderPlayer.Schedule(
                playing: true,
                startAtServerMs: playback.startAt,
                offsetSeconds: max(0, playback.offset),
                pauseAtServerMs: 0
            )
        )
        playingSong = true
        startSongPositionUpdater()
    }

    private func startSongPositionUpdater() {
        songPositionTask?.cancel()
        songPositionTask = Task { [weak self] in
            while let self, !Task.isCancelled, self.playingSong {
                if let pb = self.currentPlayback, pb.playing {
                    let serverNow = LiveAudio.monotonicMs + (self.syncClock.offset ?? 0)
                    let pos = pb.offset + max(0, serverNow - pb.startAt) / 1_000.0
                    self.songPosition = min(self.songDuration, pos)
                    if self.syncClock.offset != nil,
                        (self.songPlayer.didReachEnd || (self.songDuration > 0 && pos >= self.songDuration))
                    {
                        self.stopSongPlayer()
                        break
                    }
                }
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
    }

    private func stopSongPlayer() {
        songPositionTask?.cancel()
        songPositionTask = nil
        songPlayer.stopImmediately()
        playingSong = false
    }

    // MARK: - AVAudioEngine Setup (Identical Session Config Across Host & Speaker)

    private func setupAudioEngineIfNeeded() {
        guard enableHardwareAudio, engine == nil else { return }

        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [])
        try? session.setPreferredSampleRate(48_000)
        try? session.setPreferredIOBufferDuration(0.010)
        try? session.setActive(true)
        #endif

        guard let renderFormat = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2) else { return }
        let liveSrc = renderCore.makeSourceNode(format: renderFormat)
        let songSrc = songPlayer.makeSourceNode(format: renderFormat)

        let avEngine = AVAudioEngine()
        avEngine.attach(liveSrc)
        avEngine.attach(songSrc)

        do {
            if #available(iOS 27.0, macOS 27.0, *) {
                try avEngine.connectNode(liveSrc, to: avEngine.mainMixerNode, format: renderFormat)
                try avEngine.connectNode(songSrc, to: avEngine.mainMixerNode, format: renderFormat)
            } else {
                avEngine.connect(liveSrc, to: avEngine.mainMixerNode, format: renderFormat)
                avEngine.connect(songSrc, to: avEngine.mainMixerNode, format: renderFormat)
            }
            try avEngine.start()
            engine = avEngine
            liveSourceNode = liveSrc
            songSourceNode = songSrc
            refreshHardwareOutputLatency()
            #if os(iOS)
            if routeChangeObserver == nil {
                routeChangeObserver = NotificationCenter.default.addObserver(
                    forName: AVAudioSession.routeChangeNotification,
                    object: AVAudioSession.sharedInstance(),
                    queue: .main
                ) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        self?.refreshHardwareOutputLatency()
                    }
                }
            }
            #endif
        } catch {
            // Headless environment without audio hardware: decode pipeline still runs cleanly.
            engine = nil
            liveSourceNode = nil
            songSourceNode = nil
        }
    }

    private func ensureEngineRunning() {
        guard enableHardwareAudio else { return }
        if engine == nil {
            setupAudioEngineIfNeeded()
            return
        }
        if let engine, !engine.isRunning {
            #if os(iOS)
            try? AVAudioSession.sharedInstance().setActive(true)
            #endif
            try? engine.start()
            refreshHardwareOutputLatency()
        }
    }

    private func teardownAudioEngine() {
        if let obs = routeChangeObserver {
            NotificationCenter.default.removeObserver(obs)
            routeChangeObserver = nil
        }
        guard engine != nil else { return }
        engine?.stop()
        engine = nil
        liveSourceNode = nil
        songSourceNode = nil
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func refreshHardwareOutputLatency() {
        #if os(iOS)
        let lat = AVAudioSession.sharedInstance().outputLatency * 1_000.0
        if lat.isFinite, lat >= 0 {
            cachedOutputLatencyMs = lat
        }
        #else
        cachedOutputLatencyMs = 10.0
        #endif
        songPlayer.setOutputLatencyMs(cachedOutputLatencyMs)
        audioPipeline.updateConfig { $0.outputLatencyMs = self.cachedOutputLatencyMs }
    }

    private static func hexToData(_ hex: String) -> Data? {
        guard hex.count.isMultiple(of: 2) else { return nil }
        var bytes = Data(capacity: hex.count / 2)
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            guard let byte = UInt8(hex[idx ..< next], radix: 16) else { return nil }
            bytes.append(byte)
            idx = next
        }
        return bytes
    }

    private static func authorityString(for url: URL) -> String {
        let host = (url.host(percentEncoded: false) ?? url.host ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let formatted = host.contains(":") ? "[\(host)]" : host
        if let port = url.port { return "\(formatted):\(port)" }
        return formatted
    }

    private static func fileExtension(forMime mime: String?, fallbackPath: String) -> String {
        switch mime?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() {
        case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
        case "audio/mp4", "audio/x-m4a": return "m4a"
        case "audio/aac": return "aac"
        case "audio/flac": return "flac"
        case "audio/ogg", "audio/opus": return "ogg"
        default:
            let ext = (fallbackPath as NSString).pathExtension
            return ext.isEmpty ? "mp3" : ext
        }
    }
}

// MARK: - Nonisolated Audio Receive & Opus/PCM Decode Pipeline (Zero @MainActor Hops)

final class AudioReceivePipeline: @unchecked Sendable {
    private static let udpMediaFreshnessMs: Double = 150.0
    private static let singleMinLeadMs: Double = 58.0 // ~38 ms cushion past end of 10 ms AURemoteIO DMA block + RED headroom
    private static let singleMaxLeadMs: Double = 125.0

    struct Config: Sendable {
        var expectedRoomBytes: [UInt8] = []
        var liveOn = false
        var phoneSource = false
        var speakersCount: Int = 2
        var clockOffsetMs: Double?
        var clockSynced = false
        var nudgeMs: Double = 0
        var outputLatencyMs: Double = 15.0
        var delayMs: Double = 140.0
        var ramp: NativeSpeaker.RampInfo?
    }

    private struct SharedStats: Sendable {
        var lastUdpSeenMonoMs: Double = -.infinity
        var leadSamples: [Double] = []
        var lastLeadSampleMonoMs: Double = -.infinity
        var totalDecodedFrames: Int = 0
    }

    let decodeQueue = DispatchQueue(label: "com.a2zopen.jointspeaker.audio-decode", qos: .userInteractive)
    private let renderCore: RealtimeRenderCore
    private let onTelemetry: @Sendable (_ totalDecodedFrames: Int, _ directUdpActive: Bool, _ notifyLeadReady: Bool) -> Void
    private let configMutex = Mutex(Config())
    private let statsMutex = Mutex(SharedStats())

    // Queue-confined stream state (accessed exclusively on decodeQueue)
    private var opusDecoder = OpusFrameDecoder()
    private var lastSequence: UInt32?
    private var wrap16Mode = false
    private var opusCaptureMs: Double?
    private var singleFloorMs: Double?
    private var singleArrivalMs: Double?
    private var singleCaptureRefMs: Double?
    private var singleMissStartMs: Double?
    private var singleJitterHistory: [Double] = []
    private var singleLeadMs: Double = singleMinLeadMs
    private var singleAdjustAtMs: Double = 0
    private var lastTelemetryMonoMs: Double = -.infinity
    private var reportedUdpActive = false

    init(
        renderCore: RealtimeRenderCore,
        onTelemetry: @escaping @Sendable (_ totalDecodedFrames: Int, _ directUdpActive: Bool, _ notifyLeadReady: Bool) -> Void
    ) {
        self.renderCore = renderCore
        self.onTelemetry = onTelemetry
    }

    func updateConfig(_ mutate: (inout Config) -> Void) {
        configMutex.withLock { mutate(&$0) }
    }

    var isDirectUdpFresh: Bool {
        let now = LiveAudio.monotonicMs
        return statsMutex.withLock { now - $0.lastUdpSeenMonoMs < Self.udpMediaFreshnessMs }
    }

    var totalDecodedFramesSnapshot: Int {
        statsMutex.withLock { $0.totalDecodedFrames }
    }

    func requiredPhoneLeadMs() -> Int? {
        let now = LiveAudio.monotonicMs
        return statsMutex.withLock { st in
            guard st.leadSamples.count >= 12, now - st.lastLeadSampleMonoMs <= 1_500.0 else { return nil }
            let sorted = st.leadSamples.sorted()
            let idx = max(0, min(sorted.count - 1, Int(ceil(Double(sorted.count) * 0.95)) - 1))
            return max(0, Int(sorted[idx].rounded()))
        }
    }

    func resetStream(clearTotalFrames: Bool) {
        statsMutex.withLock { st in
            st.leadSamples.removeAll(keepingCapacity: true)
            st.lastLeadSampleMonoMs = -.infinity
            if clearTotalFrames {
                st.totalDecodedFrames = 0
                st.lastUdpSeenMonoMs = -.infinity
            }
        }
        decodeQueue.async { [self] in
            self.renderCore.resetLiveBuffer()
            self.opusDecoder.reset()
            self.lastSequence = nil
            self.wrap16Mode = false
            self.opusCaptureMs = nil
            self.singleFloorMs = nil
            self.singleArrivalMs = nil
            self.singleCaptureRefMs = nil
            self.singleMissStartMs = nil
            self.singleJitterHistory.removeAll(keepingCapacity: true)
            self.singleLeadMs = Self.singleMinLeadMs
            self.singleAdjustAtMs = 0
            if clearTotalFrames {
                self.reportedUdpActive = false
            }
        }
    }

    func enqueueWebSocketBinary(_ bytes: Data) {
        decodeQueue.async { [self] in
            let now = LiveAudio.monotonicMs
            // Opus sequence numbers deduplicate packets during a UDP/WebSocket transition.
            if bytes.first == 0x01 {
                let udpFresh = self.statsMutex.withLock { now - $0.lastUdpSeenMonoMs < Self.udpMediaFreshnessMs }
                guard !udpFresh else { return }
            }
            self.processBinaryPayloadOnQueue(bytes, viaUdp: false, nowMono: now)
        }
    }

    /// Invoked directly on `decodeQueue` from `SpeakerUDPSocket` with zero thread/actor hops.
    func handleUDPDatagramOnQueue(_ datagram: Data) {
        guard datagram.count >= 8 else { return }
        let cfg = configMutex.withLock { $0 }
        guard cfg.expectedRoomBytes.count == 4 else { return }

        let s = datagram.startIndex
        guard datagram[s + 4] == cfg.expectedRoomBytes[0],
            datagram[s + 5] == cfg.expectedRoomBytes[1],
            datagram[s + 6] == cfg.expectedRoomBytes[2],
            datagram[s + 7] == cfg.expectedRoomBytes[3]
        else { return }

        let p0 = datagram[s]
        let p1 = datagram[s + 1]
        let p2 = datagram[s + 2]
        let p3 = datagram[s + 3]
        let now = LiveAudio.monotonicMs

        // "JMED"
        if p0 == 0x4A, p1 == 0x4D, p2 == 0x45, p3 == 0x44, datagram.count >= 15 {
            let payload = Data(datagram[(s + 8)...])
            processBinaryPayloadOnQueue(payload, viaUdp: true, nowMono: now)
        }
    }

    /// Synchronous entry point for deterministic unit testing under simulated timestamps.
    func processPacketForTesting(_ payload: Data, nowMono: Double) {
        decodeQueue.sync {
            processBinaryPayloadOnQueue(payload, viaUdp: true, nowMono: nowMono)
        }
    }

    private func markUdpSeenOnQueue(nowMono: Double) {
        let totalFrames = statsMutex.withLock { st -> Int in
            st.lastUdpSeenMonoMs = nowMono
            return st.totalDecodedFrames
        }
        if !reportedUdpActive {
            reportedUdpActive = true
            lastTelemetryMonoMs = nowMono
            onTelemetry(totalFrames, true, false)
        }
    }

    private func processBinaryPayloadOnQueue(_ data: Data, viaUdp: Bool, nowMono: Double) {
        let cfg = configMutex.withLock { $0 }
        guard cfg.liveOn, !data.isEmpty else { return }

        if viaUdp || data[data.startIndex] == LiveAudio.opusV2Magic || data[data.startIndex] != 0x01 {
            guard let opusPacket = LiveAudio.OpusWirePacket.decode(data) else { return }
            if viaUdp { markUdpSeenOnQueue(nowMono: nowMono) }
            processOpusWirePacketOnQueue(opusPacket, cfg: cfg, nowMono: nowMono)
        } else {
            processPcmV1PacketOnQueue(data, cfg: cfg, nowMono: nowMono)
        }
    }

    private func processOpusWirePacketOnQueue(_ packet: LiveAudio.OpusWirePacket, cfg: Config, nowMono: Double) {
        let seq = packet.sequence
        let advance: UInt32
        if let prev = lastSequence {
            if wrap16Mode && seq <= 0xFFFF && prev <= 0xFFFF {
                let delta16 = Int16(bitPattern: UInt16(seq) &- UInt16(prev))
                guard delta16 > 0 else { return }
                advance = UInt32(delta16)
            } else {
                let delta32 = seq &- prev
                if delta32 == 0 { return }
                if delta32 >= 0x8000_0000 {
                    let delta16 = (seq &- prev) & 0xFFFF
                    if prev <= 0xFFFF && seq < 0x0400 && delta16 > 0 && delta16 < 0x0400 {
                        wrap16Mode = true
                        advance = delta16
                    } else {
                        return
                    }
                } else {
                    if seq > 0xFFFF { wrap16Mode = false }
                    advance = delta32
                }
            }
        } else {
            advance = 1
        }
        lastSequence = seq

        let multiShared = cfg.speakersCount > 2 && packet.serverTimestampMs != nil
        if multiShared && !cfg.clockSynced {
            return
        }

        let targetPlayMonoMs: Double
        var notifyLeadReady = false

        if multiShared, let serverTs = packet.serverTimestampMs, let offset = cfg.clockOffsetMs {
            let delay = Self.delayAt(captureServerMs: serverTs, cfg: cfg)
            let arrivalAge = nowMono - (serverTs - offset)
            notifyLeadReady = recordLeadSampleOnQueue(
                leadMs: arrivalAge + cfg.outputLatencyMs + 28.0,
                nowMono: nowMono
            )
            targetPlayMonoMs = (serverTs + delay - offset) - cfg.nudgeMs - cfg.outputLatencyMs
        } else {
            // 2-phone / single-listener adaptive minimum-arrival jitter floor (never starves!)
            let captureMs = opusCaptureMs.map { $0 + Double(advance) * 10.0 } ?? 0.0
            opusCaptureMs = captureMs
            targetPlayMonoMs = computeSingleDeadlineOnQueue(
                captureMs: captureMs,
                packetDurationMs: 10.0,
                cfg: cfg,
                nowMono: nowMono
            )
        }

        @inline(__always)
        func frameDeadlineMs(offsetFrames: Int) -> Double {
            if multiShared, let serverTs = packet.serverTimestampMs, let offset = cfg.clockOffsetMs, offsetFrames > 0 {
                let frameTs = serverTs - Double(offsetFrames) * 10.0
                let d = Self.delayAt(captureServerMs: frameTs, cfg: cfg)
                return (frameTs + d - offset) - cfg.nudgeMs - cfg.outputLatencyMs
            }
            return targetPlayMonoMs - Double(offsetFrames) * 10.0
        }

        var producedFrames = 0
        var primaryForceResync = false

        if advance == 2 {
            // 1 packet missing (N-1): recover via RED or smooth 480-sample concealment so writeCursor stays exact
            let recovered: (left: [Float], right: [Float])
            if !packet.redundantOpus.isEmpty, let red = opusDecoder.decode(packet.redundantOpus) {
                recovered = red
            } else {
                recovered = opusDecoder.concealFrame()
            }
            renderCore.enqueue(
                left: recovered.left,
                right: recovered.right,
                targetStartMonoMs: frameDeadlineMs(offsetFrames: 1),
                nowMonoMs: nowMono,
                forceResync: false
            )
            producedFrames += recovered.left.count
        } else if advance == 3 {
            // 2 packets missing (N-2 and N-1): conceal N-2 AND decode + enqueue RED for N-1!
            let concealedN2 = opusDecoder.concealFrame()
            renderCore.enqueue(
                left: concealedN2.left,
                right: concealedN2.right,
                targetStartMonoMs: frameDeadlineMs(offsetFrames: 2),
                nowMonoMs: nowMono,
                forceResync: false
            )
            producedFrames += concealedN2.left.count

            let recoveredN1: (left: [Float], right: [Float])
            if !packet.redundantOpus.isEmpty, let red = opusDecoder.decode(packet.redundantOpus, smoothJoinFromPrevious: true) {
                recoveredN1 = red
            } else {
                recoveredN1 = opusDecoder.concealFrame()
            }
            renderCore.enqueue(
                left: recoveredN1.left,
                right: recoveredN1.right,
                targetStartMonoMs: frameDeadlineMs(offsetFrames: 1),
                nowMonoMs: nowMono,
                forceResync: false
            )
            producedFrames += recoveredN1.left.count
        } else if advance > 3 {
            // Larger burst loss: recover N-1 if still ahead of playout, else prime decoder and splice cleanly
            primaryForceResync = true
            if !packet.redundantOpus.isEmpty, let red = opusDecoder.decode(packet.redundantOpus) {
                let n1Start = frameDeadlineMs(offsetFrames: 1)
                if n1Start + 10.0 > nowMono + 12.0 {
                    renderCore.enqueue(
                        left: red.left,
                        right: red.right,
                        targetStartMonoMs: n1Start,
                        nowMonoMs: nowMono,
                        forceResync: true
                    )
                    producedFrames += red.left.count
                    primaryForceResync = false
                }
            }
        }

        let primaryDecoded = opusDecoder.decode(packet.primaryOpus) ?? opusDecoder.concealFrame()
        renderCore.enqueue(
            left: primaryDecoded.left,
            right: primaryDecoded.right,
            targetStartMonoMs: targetPlayMonoMs,
            nowMonoMs: nowMono,
            forceResync: primaryForceResync
        )
        producedFrames += primaryDecoded.left.count

        recordDecodedAndMaybePublishOnQueue(addedFrames: producedFrames, notifyLeadReady: notifyLeadReady, nowMono: nowMono)
    }

    private func computeSingleDeadlineOnQueue(
        captureMs: Double,
        packetDurationMs: Double,
        cfg: Config,
        nowMono: Double
    ) -> Double {
        let observed = nowMono - captureMs
        let elapsedMs = singleArrivalMs.map { nowMono - $0 } ?? .infinity
        if singleFloorMs == nil || elapsedMs > 2_000.0 {
            singleLeadMs = Self.singleMinLeadMs
        } else {
            singleLeadMs = max(Self.singleMinLeadMs, min(Self.singleMaxLeadMs, singleLeadMs))
        }

        if singleFloorMs == nil
            || elapsedMs > 500.0
            || (singleCaptureRefMs != nil && (captureMs < singleCaptureRefMs! || captureMs - singleCaptureRefMs! > 200.0))
        {
            singleFloorMs = observed
            singleMissStartMs = nil
            singleJitterHistory.removeAll(keepingCapacity: true)
        } else if let floor = singleFloorMs {
            singleFloorMs = min(observed, floor + max(0.0, elapsedMs) * 0.004)
        }
        singleArrivalMs = nowMono
        singleCaptureRefMs = captureMs

        let activeFloor = singleFloorMs ?? observed
        let currentJitter = max(0.0, observed - activeFloor)
        singleJitterHistory.append(currentJitter)
        if singleJitterHistory.count > 72 {
            singleJitterHistory.removeFirst(singleJitterHistory.count - 72)
        }

        if singleJitterHistory.count < 16 {
            // Immediate upward adaptation during stream start so early Wi-Fi spikes never underrun
            let earlyTarget = max(Self.singleMinLeadMs, min(Self.singleMaxLeadMs, currentJitter + 44.0))
            if earlyTarget > singleLeadMs + 2.0 {
                singleLeadMs = earlyTarget
            }
        } else if nowMono >= singleAdjustAtMs {
            let sorted = singleJitterHistory.sorted()
            let p95 = sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))]
            let target = max(Self.singleMinLeadMs, min(Self.singleMaxLeadMs, p95 + 44.0))
            if target > singleLeadMs + 3.0 {
                singleLeadMs = target
                singleAdjustAtMs = nowMono + 180.0
            } else if singleJitterHistory.count == 72, target < singleLeadMs {
                singleLeadMs = max(target, singleLeadMs - 1.0)
                singleAdjustAtMs = nowMono + 500.0
            }
        }

        let effectiveNudge = min(cfg.nudgeMs, singleLeadMs - 24.0)
        var deadlineMs = captureMs + (singleFloorMs ?? observed) + singleLeadMs - effectiveNudge
        if deadlineMs + packetDurationMs <= nowMono + 12.0 {
            if singleMissStartMs == nil { singleMissStartMs = nowMono }
            if let missStart = singleMissStartMs, nowMono - missStart >= 55.0 {
                singleFloorMs = observed
                singleMissStartMs = nil
                singleJitterHistory.removeAll(keepingCapacity: true)
                deadlineMs = nowMono + singleLeadMs - min(0.0, effectiveNudge)
            }
        } else {
            singleMissStartMs = nil
        }

        return deadlineMs
    }

    private func processPcmV1PacketOnQueue(_ data: Data, cfg: Config, nowMono: Double) {
        guard data.count >= 24 else { return }
        let s = data.startIndex
        guard data[s] == 1 else { return }
        let channels = Int(data[s + 1])
        guard channels == 1 || channels == 2 else { return }
        let sampleRate = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self).littleEndian }
        let sequence = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 8, as: UInt32.self).littleEndian }
        let frames = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 12, as: UInt32.self).littleEndian })
        let tsBits = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 16, as: UInt64.self).littleEndian }
        let serverTs = Double(bitPattern: tsBits)

        guard (8_000 ... 192_000).contains(sampleRate),
            frames > 0,
            serverTs.isFinite,
            data.count == 24 + frames * channels * 2
        else { return }

        let singlePhone = cfg.phoneSource && cfg.speakersCount <= 2
        let offset = cfg.clockSynced ? cfg.clockOffsetMs : nil
        // Tab audio shares its deadline with host playback, including in a two-device room.
        guard singlePhone || offset != nil else { return }

        let advance: UInt32 = lastSequence.map { sequence &- $0 } ?? 1
        if lastSequence != nil && (advance == 0 || advance >= 0x8000_0000) { return }
        let gap = lastSequence != nil && advance != 1
        lastSequence = sequence

        let packetDurationMs = Double(frames) * 1_000.0 / Double(sampleRate)
        let targetMono: Double
        var notifyLeadReady = false
        if singlePhone {
            targetMono = computeSingleDeadlineOnQueue(
                captureMs: serverTs,
                packetDurationMs: packetDurationMs,
                cfg: cfg,
                nowMono: nowMono
            )
        } else if let offset {
            if cfg.phoneSource {
                let ageMs = nowMono - (serverTs - offset)
                notifyLeadReady = recordLeadSampleOnQueue(
                    leadMs: ageMs + cfg.outputLatencyMs + 28.0,
                    nowMono: nowMono
                )
            }
            let delay = Self.delayAt(captureServerMs: serverTs, cfg: cfg)
            targetMono = (serverTs + delay - offset) - cfg.nudgeMs - cfg.outputLatencyMs
        } else {
            return
        }

        let outFrames = max(1, Int((Double(frames) * 48_000.0 / Double(sampleRate)).rounded()))
        var left = [Float](repeating: 0, count: outFrames)
        var right = [Float](repeating: 0, count: outFrames)

        data.withUnsafeBytes { raw in
            let pcmBase = raw.baseAddress!.advanced(by: 24)
            if Int(sampleRate) == 48_000 && outFrames == frames {
                for i in 0 ..< frames {
                    let s0 = Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: i * channels * 2, as: Int16.self))
                    let l = Float(s0) / 32_768.0
                    let r: Float
                    if channels == 2 {
                        let s1 = Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: (i * 2 + 1) * 2, as: Int16.self))
                        r = Float(s1) / 32_768.0
                    } else {
                        r = l
                    }
                    left[i] = l
                    right[i] = r
                }
            } else {
                let ratio = Double(frames - 1) / Double(max(1, outFrames - 1))
                for i in 0 ..< outFrames {
                    let pos = Double(i) * ratio
                    let idx0 = min(frames - 1, Int(pos))
                    let idx1 = min(frames - 1, idx0 + 1)
                    let frac = Float(pos - Double(idx0))
                    let l0 = Float(Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: idx0 * channels * 2, as: Int16.self))) / 32_768.0
                    let l1 = Float(Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: idx1 * channels * 2, as: Int16.self))) / 32_768.0
                    left[i] = l0 + (l1 - l0) * frac
                    if channels == 2 {
                        let r0 = Float(Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: (idx0 * 2 + 1) * 2, as: Int16.self))) / 32_768.0
                        let r1 = Float(Int16(littleEndian: pcmBase.loadUnaligned(fromByteOffset: (idx1 * 2 + 1) * 2, as: Int16.self))) / 32_768.0
                        right[i] = r0 + (r1 - r0) * frac
                    } else {
                        right[i] = left[i]
                    }
                }
            }
        }

        renderCore.enqueue(left: left, right: right, targetStartMonoMs: targetMono, nowMonoMs: nowMono, forceResync: gap)
        recordDecodedAndMaybePublishOnQueue(addedFrames: outFrames, notifyLeadReady: notifyLeadReady, nowMono: nowMono)
    }

    private func recordLeadSampleOnQueue(leadMs: Double, nowMono: Double) -> Bool {
        statsMutex.withLock { st in
            if nowMono - st.lastLeadSampleMonoMs > 1_500.0 {
                st.leadSamples.removeAll(keepingCapacity: true)
            }
            st.lastLeadSampleMonoMs = nowMono
            st.leadSamples.append(leadMs)
            if st.leadSamples.count > 100 {
                st.leadSamples.removeFirst(st.leadSamples.count - 100)
            }
            return st.leadSamples.count == 12
        }
    }

    private func recordDecodedAndMaybePublishOnQueue(addedFrames: Int, notifyLeadReady: Bool, nowMono: Double) {
        let snap = statsMutex.withLock { st -> (total: Int, udpFresh: Bool) in
            st.totalDecodedFrames &+= addedFrames
            let udpFresh = nowMono - st.lastUdpSeenMonoMs < Self.udpMediaFreshnessMs
            return (st.totalDecodedFrames, udpFresh)
        }
        let udpChanged = snap.udpFresh != reportedUdpActive
        if udpChanged || notifyLeadReady || (nowMono - lastTelemetryMonoMs >= 250.0) {
            reportedUdpActive = snap.udpFresh
            lastTelemetryMonoMs = nowMono
            onTelemetry(snap.total, snap.udpFresh, notifyLeadReady)
        }
    }

    private static func delayAt(captureServerMs: Double, cfg: Config) -> Double {
        guard let ramp = cfg.ramp, ramp.duration > 0 else { return cfg.delayMs }
        let progress = max(0.0, min(1.0, (captureServerMs - ramp.at) / ramp.duration))
        return ramp.from + (cfg.delayMs - ramp.from) * progress
    }
}

// MARK: - Nonisolated Direct UDP Client Socket

private final class SpeakerUDPSocket: Sendable {
    private let connection: NWConnection
    private let queue: DispatchQueue
    private let closed = Mutex(false)

    init?(host: String, port: UInt16, queue: DispatchQueue) {
        guard !host.isEmpty, port > 0, let nwPort = NWEndpoint.Port(rawValue: port) else { return nil }
        let params = NWParameters.udp
        params.serviceClass = .interactiveVoice
        self.connection = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: params)
        self.queue = queue
    }

    func start(onDatagram: @escaping @Sendable (Data) -> Void) {
        connection.start(queue: queue)
        receiveLoop(onDatagram: onDatagram)
    }

    func send(_ payload: Data) {
        let isClosed = closed.withLock { $0 }
        guard !isClosed else { return }
        connection.send(content: payload, completion: .idempotent)
    }

    func close() {
        let shouldCancel = closed.withLock { flag -> Bool in
            guard !flag else { return false }
            flag = true
            return true
        }
        if shouldCancel {
            connection.cancel()
        }
    }

    private func receiveLoop(onDatagram: @escaping @Sendable (Data) -> Void) {
        connection.receiveMessage { [weak self] data, _, _, error in
            guard let self else { return }
            let isClosed = self.closed.withLock { $0 }
            guard !isClosed else { return }
            if let data, data.count >= 8 {
                onDatagram(data)
            }
            if error == nil {
                self.receiveLoop(onDatagram: onDatagram)
            }
        }
    }
}

// MARK: - Native Opus Frame Decoder (48 kHz Stereo Float32 + Concealment)

final class OpusFrameDecoder {
    private static let frameCount: AVAudioFrameCount = 480

    private var converter: AVAudioConverter?
    private var compressedInput: AVAudioCompressedBuffer?
    private var pcmOutput: AVAudioPCMBuffer?
    private var isFreshStream = true
    private var lastLeft: Float = 0
    private var lastRight: Float = 0

    init() {
        rebuild()
    }

    func reset() {
        rebuild()
    }

    private func rebuild() {
        isFreshStream = true
        lastLeft = 0
        lastRight = 0
        var opusDesc = AudioStreamBasicDescription(
            mSampleRate: 48_000,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: Self.frameCount,
            mBytesPerFrame: 0,
            mChannelsPerFrame: 2,
            mBitsPerChannel: 0,
            mReserved: 0
        )
        guard let opusFmt = AVAudioFormat(streamDescription: &opusDesc),
            let pcmFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 2, interleaved: false),
            let conv = AVAudioConverter(from: opusFmt, to: pcmFmt),
            let pcmBuf = AVAudioPCMBuffer(pcmFormat: pcmFmt, frameCapacity: 960)
        else { return }

        conv.primeMethod = .none
        converter = conv
        compressedInput = AVAudioCompressedBuffer(format: opusFmt, packetCapacity: 1, maximumPacketSize: 1500)
        pcmOutput = pcmBuf
    }

    func concealFrame() -> (left: [Float], right: [Float]) {
        let target = Int(Self.frameCount)
        var left = [Float](repeating: 0, count: target)
        var right = [Float](repeating: 0, count: target)
        var l = lastLeft
        var r = lastRight
        for i in 0 ..< target {
            l *= 0.988
            r *= 0.988
            left[i] = l
            right[i] = r
        }
        lastLeft = l
        lastRight = r
        return (left, right)
    }

    func decode(_ opusBytes: Data, smoothJoinFromPrevious: Bool = false) -> (left: [Float], right: [Float])? {
        guard !opusBytes.isEmpty, opusBytes.count <= 1500,
            let converter, let compressedInput, let pcmOutput
        else { return nil }

        opusBytes.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
                compressedInput.data.copyMemory(from: base, byteCount: opusBytes.count)
            }
        }
        compressedInput.byteLength = UInt32(opusBytes.count)
        compressedInput.packetCount = 1
        compressedInput.packetDescriptions?[0] = AudioStreamPacketDescription(
            mStartOffset: 0,
            mVariableFramesInPacket: Self.frameCount,
            mDataByteSize: UInt32(opusBytes.count)
        )

        pcmOutput.frameLength = 0
        var fed = false
        var err: NSError?
        let status = converter.convert(to: pcmOutput, error: &err) { _, inputStatus in
            if fed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            inputStatus.pointee = .haveData
            return compressedInput
        }

        let produced = Int(pcmOutput.frameLength)
        guard (status == .haveData || status == .inputRanDry), err == nil,
            produced > 0,
            let ch0 = pcmOutput.floatChannelData?[0],
            let ch1 = pcmOutput.floatChannelData?[1]
        else { return nil }

        let target = Int(Self.frameCount)
        var left: [Float]
        var right: [Float]
        let audioStartIdx: Int

        if produced < target {
            let pad = target - produced
            left = [Float](repeating: 0, count: target)
            right = [Float](repeating: 0, count: target)
            for i in 0 ..< produced {
                left[pad + i] = ch0[i]
                right[pad + i] = ch1[i]
            }
            audioStartIdx = pad
        } else {
            left = Array(UnsafeBufferPointer(start: ch0, count: target))
            right = Array(UnsafeBufferPointer(start: ch1, count: target))
            audioStartIdx = 0
        }

        // Smooth 16-sample ramp after Opus pre-skip on stream start so initial sample never clicks
        if isFreshStream || audioStartIdx > 0 {
            isFreshStream = false
            let rampCount = min(16, target - audioStartIdx)
            for i in 0 ..< rampCount {
                let g = Float(i) / Float(max(1, rampCount))
                left[audioStartIdx + i] *= g
                right[audioStartIdx + i] *= g
            }
        } else if smoothJoinFromPrevious {
            let rampCount = min(32, target)
            let prevL = lastLeft
            let prevR = lastRight
            for i in 0 ..< rampCount {
                let g = Float(i + 1) / Float(rampCount)
                left[i] = prevL * (1.0 - g) + left[i] * g
                right[i] = prevR * (1.0 - g) + right[i] * g
            }
        }

        lastLeft = left[target - 1]
        lastRight = right[target - 1]
        return (left, right)
    }
}

// MARK: - Real-Time Safe Ring Buffer + Pre-Roll + Drift Resampler + Beeps Synthesizer

final class RealtimeRenderCore: Sendable {
    static let sampleRate: Double = 48_000
    private static let capacityFrames = 48_000 * 6 // 6 seconds pre-allocated
    private static let fadeFrames = 144 // 3 ms click-free crossfade
    private static let minStartupSafetyMs: Double = 36.0

    private struct BeepItem: Sendable {
        let startMonoMs: Double
        let frequency: Float
    }

    struct Diagnostics: Sendable {
        let underrunEvents: Int
        let resyncEvents: Int
        let bufferedFrames: Double
        let hasActiveStream: Bool
    }

    private struct State: @unchecked Sendable {
        let left: UnsafeMutablePointer<Float>
        let right: UnsafeMutablePointer<Float>
        var writeCursor: Int64 = 0
        var minValidCursor: Int64 = 0
        var readCursor: Double = .nan
        var anchorWriteEndMonoMs: Double = .nan
        var hasActiveStream = false
        var fadeRemaining = 0
        var lastRenderedLeft: Float = 0
        var lastRenderedRight: Float = 0
        var lastEnqueuedLeft: Float = 0
        var lastEnqueuedRight: Float = 0
        var driftEmaMs: Double = 0
        var muted = false
        var nudgeMs: Double = 0
        var inUnderrun = false
        var underrunEvents = 0
        var resyncEvents = 0
        var beeps: [BeepItem] = []
    }

    private let state: Mutex<State>

    init() {
        let left = UnsafeMutablePointer<Float>.allocate(capacity: Self.capacityFrames)
        let right = UnsafeMutablePointer<Float>.allocate(capacity: Self.capacityFrames)
        left.initialize(repeating: 0, count: Self.capacityFrames)
        right.initialize(repeating: 0, count: Self.capacityFrames)
        var initial = State(left: left, right: right)
        initial.beeps.reserveCapacity(24)
        self.state = Mutex(initial)
    }

    deinit {
        state.withLock { st in
            st.left.deinitialize(count: Self.capacityFrames)
            st.left.deallocate()
            st.right.deinitialize(count: Self.capacityFrames)
            st.right.deallocate()
        }
    }

    nonisolated func makeSourceNode(format: AVAudioFormat) -> AVAudioSourceNode {
        AVAudioSourceNode(format: format) { [self] _, timestamp, frameCount, outputData -> OSStatus in
            let abl = UnsafeMutableAudioBufferListPointer(outputData)
            let hostSec: Double
            if (timestamp.pointee.mFlags.rawValue & AudioTimeStampFlags.hostTimeValid.rawValue) != 0,
                timestamp.pointee.mHostTime > 0
            {
                hostSec = AVAudioTime.seconds(forHostTime: timestamp.pointee.mHostTime)
            } else {
                hostSec = CMClockGetHostTimeClock().time.seconds
            }
            self.render(frames: Int(frameCount), renderHostMs: hostSec * 1_000.0, into: abl)
            return noErr
        }
    }

    var diagnostics: Diagnostics {
        state.withLock { st in
            let buffered = st.readCursor.isNaN ? Double(st.writeCursor - st.minValidCursor) : Double(st.writeCursor) - max(Double(st.minValidCursor), st.readCursor)
            return Diagnostics(
                underrunEvents: st.underrunEvents,
                resyncEvents: st.resyncEvents,
                bufferedFrames: buffered,
                hasActiveStream: st.hasActiveStream
            )
        }
    }

    func setMuted(_ muted: Bool) {
        state.withLock { $0.muted = muted }
    }

    func setNudgeMs(_ nudgeMs: Double) {
        state.withLock { $0.nudgeMs = nudgeMs }
    }

    func resetLiveBuffer() {
        state.withLock { st in
            st.minValidCursor = st.writeCursor
            st.readCursor = .nan
            st.anchorWriteEndMonoMs = .nan
            st.hasActiveStream = false
            st.fadeRemaining = Self.fadeFrames
            st.driftEmaMs = 0
            st.inUnderrun = false
            st.lastEnqueuedLeft = 0
            st.lastEnqueuedRight = 0
        }
    }

    func resetAll() {
        state.withLock { st in
            st.minValidCursor = st.writeCursor
            st.readCursor = .nan
            st.anchorWriteEndMonoMs = .nan
            st.hasActiveStream = false
            st.fadeRemaining = Self.fadeFrames
            st.driftEmaMs = 0
            st.inUnderrun = false
            st.underrunEvents = 0
            st.resyncEvents = 0
            st.lastEnqueuedLeft = 0
            st.lastEnqueuedRight = 0
            st.beeps.removeAll(keepingCapacity: true)
        }
    }

    func scheduleBeeps(_ events: [(monoMs: Double, freq: Float)]) {
        state.withLock { st in
            st.beeps.removeAll(keepingCapacity: true)
            for item in events.prefix(24) {
                st.beeps.append(BeepItem(startMonoMs: item.monoMs, frequency: item.freq))
            }
        }
    }

    func enqueue(
        left: [Float],
        right: [Float],
        targetStartMonoMs: Double,
        nowMonoMs: Double = LiveAudio.monotonicMs,
        forceResync: Bool
    ) {
        let count = min(left.count, right.count)
        guard count > 0, count < Self.capacityFrames / 4 else { return }

        state.withLock { st in
            let cap = Int64(Self.capacityFrames)
            let durationMs = Double(count) * 1_000.0 / Self.sampleRate

            // Fresh stream start: enforce safety pre-roll floor and never wipe ring indices
            if !st.hasActiveStream {
                let safeStartMs = max(targetStartMonoMs, nowMonoMs + Self.minStartupSafetyMs)
                st.minValidCursor = st.writeCursor
                let base = st.writeCursor
                for i in 0 ..< count {
                    let slot = Int((base + Int64(i)) % cap)
                    st.left[slot] = left[i]
                    st.right[slot] = right[i]
                }
                st.writeCursor = base + Int64(count)
                st.lastEnqueuedLeft = left[count - 1]
                st.lastEnqueuedRight = right[count - 1]
                st.anchorWriteEndMonoMs = safeStartMs + durationMs
                st.readCursor = .nan
                st.hasActiveStream = true
                st.fadeRemaining = Self.fadeFrames
                st.driftEmaMs = 0
                st.inUnderrun = false
                return
            }

            // Splice on forceResync without destroying unread buffered samples!
            if forceResync {
                let hasUnreadAudio = !st.readCursor.isNaN && st.readCursor < Double(st.writeCursor)
                let gapMs = st.anchorWriteEndMonoMs.isFinite ? (targetStartMonoMs - st.anchorWriteEndMonoMs) : .infinity

                if hasUnreadAudio, gapMs >= -2.0, gapMs <= 250.0 {
                    if gapMs > 1.0 {
                        let gapFrames = min(12_000, Int((gapMs * 48.0).rounded()))
                        var tailL = st.lastEnqueuedLeft
                        var tailR = st.lastEnqueuedRight
                        let gapBase = st.writeCursor
                        for g in 0 ..< gapFrames {
                            tailL *= 0.96
                            tailR *= 0.96
                            let slot = Int((gapBase + Int64(g)) % cap)
                            st.left[slot] = tailL
                            st.right[slot] = tailR
                        }
                        st.writeCursor += Int64(gapFrames)
                        st.lastEnqueuedLeft = tailL
                        st.lastEnqueuedRight = tailR
                    }

                    let xfade = min(count, Self.fadeFrames)
                    let base = st.writeCursor
                    let prevL = st.lastEnqueuedLeft
                    let prevR = st.lastEnqueuedRight
                    for i in 0 ..< count {
                        let slot = Int((base + Int64(i)) % cap)
                        if i < xfade {
                            let g = Float(i + 1) / Float(xfade)
                            st.left[slot] = prevL * (1.0 - g) + left[i] * g
                            st.right[slot] = prevR * (1.0 - g) + right[i] * g
                        } else {
                            st.left[slot] = left[i]
                            st.right[slot] = right[i]
                        }
                    }
                    st.writeCursor = base + Int64(count)
                    st.lastEnqueuedLeft = left[count - 1]
                    st.lastEnqueuedRight = right[count - 1]
                    st.anchorWriteEndMonoMs = targetStartMonoMs + durationMs
                    Self.clampOldestUnread(&st, cap: cap)
                    return
                }

                if hasUnreadAudio, gapMs < -2.0, gapMs >= -250.0 {
                    let overlapFrames = Int((-gapMs * 48.0).rounded())
                    let safeFloor = max(st.minValidCursor, Int64(st.readCursor.rounded(.up)) + 48)
                    let spliceAt = max(safeFloor, st.writeCursor - Int64(overlapFrames))
                    let xfade = min(count, Self.fadeFrames)
                    let existingEnd = st.writeCursor
                    for i in 0 ..< count {
                        let pos = spliceAt + Int64(i)
                        let slot = Int(pos % cap)
                        if i < xfade, pos < existingEnd {
                            let g = Float(i + 1) / Float(xfade)
                            st.left[slot] = st.left[slot] * (1.0 - g) + left[i] * g
                            st.right[slot] = st.right[slot] * (1.0 - g) + right[i] * g
                        } else {
                            st.left[slot] = left[i]
                            st.right[slot] = right[i]
                        }
                    }
                    st.writeCursor = spliceAt + Int64(count)
                    st.lastEnqueuedLeft = left[count - 1]
                    st.lastEnqueuedRight = right[count - 1]
                    st.anchorWriteEndMonoMs = targetStartMonoMs + durationMs
                    Self.clampOldestUnread(&st, cap: cap)
                    return
                }

                // Large timeline step (>250 ms) or buffer was already dry: restart cleanly at writeCursor
                let safeStartMs = max(targetStartMonoMs, nowMonoMs + Self.minStartupSafetyMs)
                st.minValidCursor = st.writeCursor
                let base = st.writeCursor
                for i in 0 ..< count {
                    let slot = Int((base + Int64(i)) % cap)
                    st.left[slot] = left[i]
                    st.right[slot] = right[i]
                }
                st.writeCursor = base + Int64(count)
                st.lastEnqueuedLeft = left[count - 1]
                st.lastEnqueuedRight = right[count - 1]
                st.anchorWriteEndMonoMs = safeStartMs + durationMs
                st.readCursor = .nan
                st.fadeRemaining = Self.fadeFrames
                st.driftEmaMs = 0
                st.inUnderrun = false
                st.resyncEvents &+= 1
                return
            }

            // Standard contiguous append
            let baseIdx = st.writeCursor
            for i in 0 ..< count {
                let slot = Int((baseIdx + Int64(i)) % cap)
                st.left[slot] = left[i]
                st.right[slot] = right[i]
            }
            st.writeCursor = baseIdx + Int64(count)
            st.lastEnqueuedLeft = left[count - 1]
            st.lastEnqueuedRight = right[count - 1]
            st.anchorWriteEndMonoMs = targetStartMonoMs + durationMs
            Self.clampOldestUnread(&st, cap: cap)
        }
    }

    @inline(__always)
    private static func clampOldestUnread(_ st: inout State, cap: Int64) {
        let minAllowed = max(st.minValidCursor, st.writeCursor - (cap - 2048))
        st.minValidCursor = minAllowed
        if !st.readCursor.isNaN, st.readCursor < Double(minAllowed) - 96_000.0 {
            st.readCursor = Double(minAllowed)
            st.fadeRemaining = Self.fadeFrames
        }
    }

    nonisolated func render(frames: Int, renderHostMs: Double, into abl: UnsafeMutableAudioBufferListPointer) {
        guard frames > 0, abl.count >= 1 else { return }
        let isNonInterleaved = abl.count >= 2
        guard let out0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
        let out1 = isNonInterleaved ? abl[1].mData?.assumingMemoryBound(to: Float.self) : nil

        state.withLock { st in
            let cap = Int64(Self.capacityFrames)
            var step = 1.0

            if st.hasActiveStream, st.anchorWriteEndMonoMs.isFinite {
                let remainingMs = st.anchorWriteEndMonoMs - renderHostMs
                let idealRead = Double(st.writeCursor) - (remainingMs * Self.sampleRate / 1_000.0)

                if st.readCursor.isNaN {
                    // Honor the scheduled preroll or skip samples whose deadline has passed.
                    st.readCursor = min(idealRead, Double(st.writeCursor))
                    st.driftEmaMs = 0
                } else {
                    let errorFrames = idealRead - st.readCursor
                    let errorMs = errorFrames * 1_000.0 / Self.sampleRate
                    if abs(errorMs) > 95.0 {
                        // Preserve negative/pre-roll offsets so we never re-trigger fadeRemaining every callback!
                        let floorCursor = Double(st.minValidCursor) - 96_000.0
                        st.readCursor = max(floorCursor, min(Double(st.writeCursor), idealRead))
                        st.driftEmaMs = 0
                        st.fadeRemaining = Self.fadeFrames
                        st.resyncEvents &+= 1
                    } else {
                        st.driftEmaMs += (errorMs - st.driftEmaMs) * 0.05
                        let correction = max(-0.003, min(0.003, (st.driftEmaMs / 1_000.0) * 0.5))
                        step = 1.0 + correction
                    }
                }
            }

            let muted = st.muted
            let frameDurationMs = 1_000.0 / Self.sampleRate
            let minValid = Double(st.minValidCursor)
            let writeLimit = st.writeCursor

            for f in 0 ..< frames {
                var sampleL: Float = 0
                var sampleR: Float = 0

                if st.hasActiveStream, !st.readCursor.isNaN {
                    if st.readCursor < minValid {
                        // Pre-roll before targetStartMonoMs: advance readCursor without draining buffered samples!
                        st.readCursor += step
                        st.lastRenderedLeft *= 0.96
                        st.lastRenderedRight *= 0.96
                        sampleL = st.lastRenderedLeft
                        sampleR = st.lastRenderedRight
                    } else if Int64(st.readCursor) < writeLimit {
                        st.inUnderrun = false
                        let base = Int64(st.readCursor)
                        let frac = Float(st.readCursor - Double(base))
                        let i0 = Int(base % cap)
                        let nextBase = (base + 1 < writeLimit) ? (base + 1) : base
                        let i1 = Int(nextBase % cap)
                        let rawL = st.left[i0] + (st.left[i1] - st.left[i0]) * frac
                        let rawR = st.right[i0] + (st.right[i1] - st.right[i0]) * frac
                        st.readCursor += step

                        if st.fadeRemaining > 0 {
                            let gain = Float(Self.fadeFrames - st.fadeRemaining) / Float(Self.fadeFrames)
                            sampleL = st.lastRenderedLeft * (1.0 - gain) + rawL * gain
                            sampleR = st.lastRenderedRight * (1.0 - gain) + rawR * gain
                            st.fadeRemaining -= 1
                        } else {
                            sampleL = rawL
                            sampleR = rawR
                        }
                        st.lastRenderedLeft = sampleL
                        st.lastRenderedRight = sampleR
                    } else {
                        // Buffer underrun: smooth exponential tail & arm click-free fade-in
                        if !st.inUnderrun {
                            st.inUnderrun = true
                            st.underrunEvents &+= 1
                            st.fadeRemaining = Self.fadeFrames
                        }
                        if st.readCursor < Double(writeLimit) + 12_000.0 {
                            st.readCursor += 1.0
                        }
                        st.lastRenderedLeft *= 0.965
                        st.lastRenderedRight *= 0.965
                        sampleL = st.lastRenderedLeft
                        sampleR = st.lastRenderedRight
                    }
                } else {
                    st.lastRenderedLeft *= 0.965
                    st.lastRenderedRight *= 0.965
                    sampleL = st.lastRenderedLeft
                    sampleR = st.lastRenderedRight
                }

                // Synthesize sample-accurate triangle sound-check beeps
                if !st.beeps.isEmpty {
                    let sampleMs = renderHostMs + Double(f) * frameDurationMs
                    for b in st.beeps {
                        let dt = sampleMs - b.startMonoMs
                        if dt >= 0 && dt < 100.0 {
                            let sec = Float(dt / 1_000.0)
                            let env: Float = sec < 0.002
                                ? (sec / 0.002) * 0.85
                                : 0.85 * expf(-sec * 75.0)
                            let phase = fmodf(sec * b.frequency, 1.0)
                            let tri = 4.0 * fabsf(phase - 0.5) - 1.0
                            let click = tri * env
                            sampleL += click
                            sampleR += click
                        }
                    }
                }

                if muted {
                    sampleL = 0
                    sampleR = 0
                } else {
                    sampleL = max(-1.0, min(1.0, sampleL))
                    sampleR = max(-1.0, min(1.0, sampleR))
                }

                if let out1 {
                    out0[f] = sampleL
                    out1[f] = sampleR
                } else {
                    out0[f * 2] = sampleL
                    out0[f * 2 + 1] = sampleR
                }
            }

            if !st.beeps.isEmpty {
                let endMs = renderHostMs + Double(frames) * frameDurationMs
                st.beeps.removeAll { endMs - $0.startMonoMs > 150.0 }
            }
        }
    }
}
