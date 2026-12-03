import CoreImage
import CoreImage.CIFilterBuiltins
import CryptoKit
import Darwin
import Foundation
import Network
import Synchronization

final class EmbeddedRelay: @unchecked Sendable {
    struct GuestInfo: Sendable, Equatable, Identifiable {
        let id: String
        let name: String
        let host: Bool
        let audio: String?
        let rtt: Int?
        let readyTrackId: String?
        let directUdp: Bool
    }

    struct PlaybackSnapshot: Sendable, Equatable {
        var playing: Bool
        var startAt: Double
        var offset: Double
        var pauseAt: Double
    }

    struct Snapshot: Sendable, Equatable {
        let code: String
        let hostKey: String
        let port: UInt16
        let lanURLs: [URL]
        let guests: Int
        let guestList: [GuestInfo]
        let trackId: String?
        let trackName: String?
        let playback: PlaybackSnapshot
        let liveOn: Bool
        let liveDelay: Double
    }

    private static let playLeadMs: Double = 380
    private static let seekLeadMs: Double = 220
    private static let pauseLeadMs: Double = 100
    private static let beepsLeadMs: Double = 300
    private static let defaultRoomDelayMs: Double = 140
    private static let iphoneStartDelayMs: Double = 75
    private static let iphoneMinDelayMs: Double = 35
    private static let iphoneMaxDelayMs: Double = 240
    private static let udpTimeoutMs: Double = 3_500
    private static let maxUploadBytes = 80 * 1024 * 1024
    private static let streamChunkBytes = 64 * 1024
    private static let maxPendingOpusFrames = 8
    private static let maxWsBacklogBytes = 32 * 1024
    private static let wsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    private static let mimeTypes: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8",
        "wasm": "application/wasm",
        "css": "text/css; charset=utf-8",
        "svg": "image/svg+xml",
        "png": "image/png",
        "ico": "image/x-icon",
        "json": "application/json; charset=utf-8",
        "webmanifest": "application/manifest+json; charset=utf-8",
        "mp3": "audio/mpeg",
        "m4a": "audio/mp4",
        "aac": "audio/aac",
        "wav": "audio/wav",
        "ogg": "audio/ogg",
        "opus": "audio/ogg",
        "flac": "audio/flac",
        "webm": "audio/webm",
    ]

    private final class WSClient: @unchecked Sendable {
        let socketId = UUID()
        let connection: NWConnection
        var clientId: String
        var name: String = "Phone"
        var role: String?
        var roomCode: String?
        var audio: String?
        var rtt: Int?
        var readyTrackId: String?
        var nudge: Int = 0
        var directUdp = false
        let udpTokenBytes: Data
        let udpTokenHex: String
        var udpConnection: NWConnection?
        var udpLastSeenMs: Double = -.infinity
        var phoneTiming: (startedAt: Double, lead: Double, at: Double)?
        var isAlive = true
        var closed = false
        var pendingSendBytes = 0
        var pendingOpusFrames = 0
        var opusTrack: LiveOpusTrack?

        // Fragmented RFC 6455 message state
        var fragmentOpcode: UInt8 = 0
        var fragmentBuffer = Data()

        init(connection: NWConnection) {
            self.connection = connection
            self.clientId = UUID().uuidString.lowercased()
            var token = [UInt8](repeating: 0, count: 4)
            for i in 0 ..< 4 { token[i] = UInt8.random(in: 0 ... 255) }
            self.udpTokenBytes = Data(token)
            self.udpTokenHex = token.map { String(format: "%02x", $0) }.joined()
        }
    }

    private struct RampState {
        var from: Double
        var at: Double
        var duration: Double
    }

    private struct LiveState {
        var on = false
        var source: String?
        var direct = false
        var transport: String?
        var startedAt: Double = 0
        var delay: Double = EmbeddedRelay.iphoneStartDelayMs
        var ramp: RampState?
    }

    private struct TrackData {
        let id: String
        let name: String
        let mimeType: String
        let data: Data
    }

    private final class Room {
        let code: String
        let hostKey: String
        var directHostActive: Bool
        weak var wsHost: WSClient?
        var listeners: [UUID: WSClient] = [:]
        var delay: Double = EmbeddedRelay.defaultRoomDelayMs
        var live = LiveState()
        var track: TrackData?
        var playback = PlaybackSnapshot(playing: false, startAt: 0, offset: 0, pauseAt: 0)
        var membersTimerScheduled = false

        init(code: String, hostKey: String, directHostActive: Bool) {
            self.code = code
            self.hostKey = hostKey
            self.directHostActive = directHostActive
        }

        var hostOnline: Bool {
            directHostActive || (wsHost != nil && wsHost?.closed == false)
        }
    }

    private let queue = DispatchQueue(label: "com.a2zopen.jointspeaker.embedded-relay", qos: .userInteractive)
    private let publicDir: URL?
    private let opusDistDir: URL?
    private let onSnapshot: (@Sendable (Snapshot) -> Void)?

    private var tcpListener: NWListener?
    private var udpListener: NWListener?
    private var heartbeatTimer: DispatchSourceTimer?
    private var udpConnections: [ObjectIdentifier: NWConnection] = [:]
    private var allClients: [UUID: WSClient] = [:]
    private var rooms: [String: Room] = [:]
    private var primaryRoomCode: String = ""
    private var stopped = false
    private let boundPortMutex = Mutex<UInt16>(0)

    var port: UInt16 {
        boundPortMutex.withLock { $0 }
    }

    init(
        publicDir: URL? = nil,
        opusDistDir: URL? = nil,
        onSnapshot: (@Sendable (Snapshot) -> Void)? = nil
    ) {
        self.publicDir = publicDir ?? Self.resolveDefaultPublicDir()
        self.opusDistDir = opusDistDir ?? Self.resolveDefaultOpusDistDir()
        self.onSnapshot = onSnapshot
    }

    func start(preferredPort: UInt16 = 3000, directHost: Bool = true) async throws -> UInt16 {
        let candidates: [UInt16] = preferredPort == 0
            ? Array(repeating: 0, count: 8)
            : Array(preferredPort ... max(preferredPort, 3010))

        var lastError: (any Error) = URLError(.cannotConnectToHost)
        for candidate in candidates {
            do {
                let (tcp, udp, actualPort) = try await bindPair(port: candidate)
                let snapshot = queue.sync { () -> Snapshot in
                    self.stopped = false
                    self.tcpListener = tcp
                    self.udpListener = udp
                    self.boundPortMutex.withLock { $0 = actualPort }
                    let room = self.createRoomOnQueue(directHostActive: directHost)
                    self.primaryRoomCode = room.code
                    self.installHandlersOnQueue(tcp: tcp, udp: udp)
                    self.startHeartbeatOnQueue()
                    return self.makeSnapshotOnQueue(for: room)
                }
                onSnapshot?(snapshot)
                return actualPort
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    func stop() {
        queue.sync {
            guard !stopped else { return }
            stopped = true
            heartbeatTimer?.cancel()
            heartbeatTimer = nil
            for client in allClients.values {
                client.closed = true
                client.connection.cancel()
            }
            allClients.removeAll()
            for conn in udpConnections.values {
                conn.cancel()
            }
            udpConnections.removeAll()
            rooms.removeAll()
            tcpListener?.cancel()
            udpListener?.cancel()
            tcpListener = nil
            udpListener = nil
            boundPortMutex.withLock { $0 = 0 }
        }
    }

    func currentSnapshot() -> Snapshot? {
        queue.sync {
            guard let room = rooms[primaryRoomCode] else { return nil }
            return makeSnapshotOnQueue(for: room)
        }
    }

    // MARK: - Direct Host In-Memory Controls

    func startDirectLive() {
        queue.async { [weak self] in
            guard let self, !self.stopped, let room = self.rooms[self.primaryRoomCode] else { return }
            let now = LiveAudio.monotonicMs
            for listener in room.listeners.values { listener.phoneTiming = nil; listener.opusTrack = nil }
            room.live = LiveState(
                on: true,
                source: "iphone",
                direct: true,
                transport: "ws-opus",
                startedAt: now,
                delay: Self.iphoneStartDelayMs,
                ramp: nil
            )
            if room.playback.playing {
                room.playback = PlaybackSnapshot(
                    playing: false,
                    startAt: 0,
                    offset: Self.currentPosition(of: room, at: now),
                    pauseAt: now
                )
            }
            self.broadcastStateOnQueue(room)
        }
    }

    func stopDirectLive() {
        queue.async { [weak self] in
            guard let self, !self.stopped, let room = self.rooms[self.primaryRoomCode] else { return }
            guard room.live.on else { return }
            room.live = LiveState(on: false)
            self.broadcastStateOnQueue(room)
        }
    }

    func broadcastOpusV2(_ opusV2Payload: Data, captureMs: Double) {
        queue.async { [weak self] in
            guard let self, !self.stopped, let room = self.rooms[self.primaryRoomCode],
                room.live.on, !room.listeners.isEmpty,
                LiveAudio.monotonicMs - captureMs < LiveAudio.maxCaptureAgeMs
            else { return }
            self.fanOutLiveOpusOnQueue(room: room, opusV2Payload: opusV2Payload)
        }
    }

    func setDirectTrack(name: String, mimeType: String, data: Data) -> String {
        queue.sync {
            guard let room = rooms[primaryRoomCode] else { return "" }
            let id = Self.randomHex(bytes: 6)
            let safeName = String(name.prefix(120))
            let sniffed = Self.sniffAudioMime(data: data, fallbackHeader: mimeType) ?? "audio/mpeg"
            room.track = TrackData(id: id, name: safeName.isEmpty ? "Untitled" : safeName, mimeType: sniffed, data: data)
            room.live = LiveState(on: false)
            room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: 0, pauseAt: 0)
            broadcastStateOnQueue(room)
            return id
        }
    }

    func playDirect(offset: Double? = nil) -> PlaybackSnapshot? {
        queue.sync {
            guard let room = rooms[primaryRoomCode], room.track != nil else { return nil }
            let now = LiveAudio.monotonicMs
            room.live = LiveState(on: false)
            let rawOffset = offset ?? Self.currentPosition(of: room, at: now)
            let clampedOffset = max(0, min(86_400, rawOffset.isFinite ? rawOffset : 0))
            room.playback = PlaybackSnapshot(
                playing: true,
                startAt: now + Self.playLeadMs,
                offset: clampedOffset,
                pauseAt: 0
            )
            broadcastStateOnQueue(room)
            return room.playback
        }
    }

    func pauseDirect() -> PlaybackSnapshot? {
        queue.sync {
            guard let room = rooms[primaryRoomCode], room.playback.playing else { return nil }
            let now = LiveAudio.monotonicMs
            if now < room.playback.startAt {
                room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: room.playback.offset, pauseAt: 0)
            } else {
                let pauseAt = now + Self.pauseLeadMs
                room.playback = PlaybackSnapshot(
                    playing: false,
                    startAt: 0,
                    offset: Self.currentPosition(of: room, at: pauseAt),
                    pauseAt: pauseAt
                )
            }
            broadcastStateOnQueue(room)
            return room.playback
        }
    }

    func seekDirect(to offset: Double) -> PlaybackSnapshot? {
        queue.sync {
            guard let room = rooms[primaryRoomCode], room.track != nil else { return nil }
            let now = LiveAudio.monotonicMs
            let clamped = max(0, min(86_400, offset.isFinite ? offset : 0))
            if room.playback.playing {
                room.playback = PlaybackSnapshot(playing: true, startAt: now + Self.seekLeadMs, offset: clamped, pauseAt: 0)
            } else {
                room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: clamped, pauseAt: 0)
            }
            broadcastStateOnQueue(room)
            return room.playback
        }
    }

    func stopDirect() {
        queue.async { [weak self] in
            guard let self, !self.stopped, let room = self.rooms[self.primaryRoomCode] else { return }
            room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: 0, pauseAt: 0)
            self.broadcastStateOnQueue(room)
        }
    }

    func sendDirectBeeps() -> (at: Double, count: Int, interval: Double)? {
        queue.sync {
            guard let room = rooms[primaryRoomCode] else { return nil }
            let at = LiveAudio.monotonicMs + Self.beepsLeadMs
            broadcastJSONOnQueue(room: room, object: [
                "type": "beeps",
                "at": at,
                "count": 12,
                "interval": 500,
            ])
            return (at, 12, 500)
        }
    }

    /// Clicks on one guest only, so the host's mic can tell whose speaker it hears.
    func sendDirectSoloBeeps(to guestId: String, count: Int, interval: Double) -> Double? {
        queue.sync {
            guard let room = rooms[primaryRoomCode],
                let guest = room.listeners.values.first(where: { $0.clientId == guestId && !$0.closed })
            else { return nil }
            let at = LiveAudio.monotonicMs + Self.beepsLeadMs
            sendJSONOnQueue(to: guest, object: ["type": "beeps", "at": at, "count": count, "interval": interval])
            return at
        }
    }

    /// Moves a guest's Timing by `deltaMs` (+ = play earlier). Returns the new value.
    func adjustDirectGuestNudge(_ guestId: String, by deltaMs: Double) -> Int? {
        queue.sync {
            guard let room = rooms[primaryRoomCode],
                let guest = room.listeners.values.first(where: { $0.clientId == guestId && !$0.closed })
            else { return nil }
            // ±250 ms is the narrower of the browser (±300) and native (±250) limits.
            let nudge = max(-250, min(250, Int((Double(guest.nudge) + deltaMs).rounded())))
            guest.nudge = nudge
            sendJSONOnQueue(to: guest, object: ["type": "nudge", "nudge": nudge])
            scheduleMembersBroadcastOnQueue(room)
            return nudge
        }
    }

    func endDirectParty() {
        queue.sync {
            guard let room = rooms.removeValue(forKey: primaryRoomCode) else { return }
            room.directHostActive = false
            var sockets = Array(room.listeners.values)
            if let wsHost = room.wsHost { sockets.append(wsHost) }
            for client in sockets {
                client.roomCode = nil
                sendJSONOnQueue(to: client, object: ["type": "ended"])
                sendWSCloseAndCancelOnQueue(client: client, code: 4001, reason: "party ended")
            }
        }
        stop()
    }

    // MARK: - Listener Pair Binding

    private func bindPair(port: UInt16) async throws -> (NWListener, NWListener, UInt16) {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 10
        let tcpParams = NWParameters(tls: nil, tcp: tcp)
        tcpParams.serviceClass = .interactiveVoice
        if port > 0 {
            tcpParams.allowLocalEndpointReuse = true
        }

        let tcpListener: NWListener
        if port == 0 {
            tcpListener = try NWListener(using: tcpParams)
        } else {
            guard let explicitPort = NWEndpoint.Port(rawValue: port) else {
                throw URLError(.cannotConnectToHost)
            }
            tcpListener = try NWListener(using: tcpParams, on: explicitPort)
        }
        tcpListener.newConnectionHandler = { [weak self] connection in
            self?.acceptTCPConnectionOnQueue(connection)
        }
        do {
            try await waitListenerReady(tcpListener)
            guard let boundPort = tcpListener.port, boundPort.rawValue > 0 else {
                tcpListener.cancel()
                throw URLError(.cannotConnectToHost)
            }
            let udpParams = NWParameters.udp
            udpParams.serviceClass = .interactiveVoice
            if port > 0 {
                udpParams.allowLocalEndpointReuse = true
            }
            let udpListener = try NWListener(using: udpParams, on: boundPort)
            udpListener.newConnectionHandler = { [weak self] connection in
                self?.acceptUDPConnectionOnQueue(connection)
            }
            do {
                try await waitListenerReady(udpListener)
                return (tcpListener, udpListener, boundPort.rawValue)
            } catch {
                udpListener.cancel()
                tcpListener.cancel()
                throw error
            }
        } catch {
            tcpListener.cancel()
            throw error
        }
    }

    private func waitListenerReady(_ listener: NWListener) async throws {
        final class ReadyGate: Sendable {
            let cont: Mutex<CheckedContinuation<Void, any Error>?>
            init(_ c: CheckedContinuation<Void, any Error>) { self.cont = Mutex(c) }
            func finish(_ result: Result<Void, any Error>) {
                let c = cont.withLock { slot -> CheckedContinuation<Void, any Error>? in
                    defer { slot = nil }
                    return slot
                }
                c?.resume(with: result)
            }
        }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            let gate = ReadyGate(continuation)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    gate.finish(.success(()))
                case .failed(let error):
                    gate.finish(.failure(error))
                case .cancelled:
                    gate.finish(.failure(CancellationError()))
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    private func installHandlersOnQueue(tcp: NWListener, udp: NWListener) {
        tcp.stateUpdateHandler = { _ in }
        tcp.newConnectionHandler = { [weak self] connection in
            self?.acceptTCPConnectionOnQueue(connection)
        }

        udp.stateUpdateHandler = { _ in }
        udp.newConnectionHandler = { [weak self] connection in
            self?.acceptUDPConnectionOnQueue(connection)
        }
    }

    private func startHeartbeatOnQueue() {
        heartbeatTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .seconds(15), repeating: .seconds(15))
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped else { return }
            for client in Array(self.allClients.values) {
                if !client.isAlive {
                    self.disconnectWSClientOnQueue(client)
                    continue
                }
                client.isAlive = false
                self.sendWSFrameOnQueue(to: client, opcode: 0x09, payload: Data())
            }
        }
        timer.resume()
        heartbeatTimer = timer
    }

    // MARK: - UDP JSUB / JACK / JMED

    private func acceptUDPConnectionOnQueue(_ connection: NWConnection) {
        let key = ObjectIdentifier(connection)
        udpConnections[key] = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection else { return }
            if case .failed = state {
                self.udpConnections.removeValue(forKey: ObjectIdentifier(connection))
                connection.cancel()
            } else if case .cancelled = state {
                self.udpConnections.removeValue(forKey: ObjectIdentifier(connection))
            }
        }
        connection.start(queue: queue)
        receiveUDPDatagramLoopOnQueue(connection)
    }

    private func receiveUDPDatagramLoopOnQueue(_ connection: NWConnection) {
        connection.receiveMessage { [weak self, weak connection] data, _, _, error in
            guard let self, let connection, !self.stopped else { return }
            if let data, !data.isEmpty {
                self.handleUDPDatagramOnQueue(data, from: connection)
            }
            if error != nil {
                self.udpConnections.removeValue(forKey: ObjectIdentifier(connection))
                connection.cancel()
                return
            }
            self.receiveUDPDatagramLoopOnQueue(connection)
        }
    }

    private func handleUDPDatagramOnQueue(_ datagram: Data, from connection: NWConnection) {
        // JSUB keepalive: ASCII("JSUB")[4] + ASCII(roomCode)[4] + rawTokenBytes[4] = 12 bytes
        guard datagram.count == 12 else { return }
        let s = datagram.startIndex
        guard datagram[s] == 0x4A, datagram[s + 1] == 0x53, datagram[s + 2] == 0x55, datagram[s + 3] == 0x42 else {
            return
        }
        let codeBytes = datagram[(s + 4) ..< (s + 8)]
        guard codeBytes.allSatisfy({ $0 >= 0x41 && $0 <= 0x5A }),
            let roomCode = String(bytes: codeBytes, encoding: .ascii),
            let room = rooms[roomCode]
        else { return }

        let token = Data(datagram[(s + 8) ..< (s + 12)])
        guard let listener = room.listeners.values.first(where: { !$0.closed && $0.udpTokenBytes == token }) else {
            return
        }

        listener.udpConnection = connection
        listener.udpLastSeenMs = LiveAudio.monotonicMs

        var ack = Data(capacity: 8)
        ack.append(contentsOf: [0x4A, 0x41, 0x43, 0x4B]) // "JACK"
        ack.append(contentsOf: codeBytes)
        connection.send(content: ack, completion: .idempotent)
    }

    private func fanOutLiveOpusOnQueue(room: Room, opusV2Payload: Data) {
        guard opusV2Payload.count >= 17, opusV2Payload.count <= 1180 else { return }
        let now = LiveAudio.monotonicMs
        var jmed = Data(capacity: 8 + opusV2Payload.count)
        jmed.append(contentsOf: [0x4A, 0x4D, 0x45, 0x44]) // "JMED"
        jmed.append(Data(room.code.utf8))
        jmed.append(opusV2Payload)

        let wsFrame = Self.encodeWSFrame(opcode: 0x02, payload: opusV2Payload)

        for listener in room.listeners.values where !listener.closed {
            let udpFresh = (now - listener.udpLastSeenMs) < Self.udpTimeoutMs && listener.udpConnection != nil
            if let track = listener.opusTrack, track.send(opusV2Payload), track.selected { continue }
            if udpFresh, let udpConn = listener.udpConnection {
                udpConn.send(content: jmed, completion: .idempotent)
            }
            if !(listener.directUdp && udpFresh) {
                if listener.pendingSendBytes < Self.maxWsBacklogBytes,
                    listener.pendingOpusFrames < Self.maxPendingOpusFrames
                {
                    sendRawWSDataOnQueue(to: listener, frameData: wsFrame, isOpus: true)
                }
            }
        }
    }

    // MARK: - HTTP + WebSocket Upgrade Connection

    private func acceptTCPConnectionOnQueue(_ connection: NWConnection) {
        connection.stateUpdateHandler = { state in
            if case .failed = state { connection.cancel() }
        }
        connection.start(queue: queue)
        readHTTPRequestOnQueue(connection: connection, buffer: Data())
    }

    private func readHTTPRequestOnQueue(connection: NWConnection, buffer: Data) {
        if let headerEnd = Self.findHeaderTerminator(in: buffer) {
            processHTTPHeaderBufferOnQueue(connection: connection, buffer: buffer, headerEnd: headerEnd)
            return
        }
        if buffer.count > 32 * 1024 {
            sendHTTPResponseAndClose(connection: connection, status: 431, statusText: "Request Header Fields Too Large", headers: [:], body: Data())
            return
        }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { [weak self] chunk, _, isComplete, error in
            guard let self, !self.stopped else {
                connection.cancel()
                return
            }
            if let chunk, !chunk.isEmpty {
                var next = buffer
                next.append(chunk)
                self.readHTTPRequestOnQueue(connection: connection, buffer: next)
                return
            }
            if isComplete || error != nil {
                connection.cancel()
            }
        }
    }

    private struct ParsedHTTPRequest {
        let method: String
        let target: String
        let path: String
        let queryItems: [String: String]
        let headers: [String: String]
    }

    private func processHTTPHeaderBufferOnQueue(connection: NWConnection, buffer: Data, headerEnd: Int) {
        let headerBytes = buffer.prefix(headerEnd)
        let remainder = Data(buffer.dropFirst(headerEnd + 4))
        guard let request = Self.parseHTTPRequest(headerBytes) else {
            sendHTTPResponseAndClose(connection: connection, status: 400, statusText: "Bad Request", headers: ["Content-Type": "text/plain; charset=utf-8"], body: Data("Bad request".utf8))
            return
        }

        // Check RFC 6455 WebSocket upgrade on /ws
        if request.method == "GET", request.path == "/ws",
            request.headers["upgrade"]?.lowercased() == "websocket",
            let wsKey = request.headers["sec-websocket-key"]?.trimmingCharacters(in: .whitespaces),
            !wsKey.isEmpty
        {
            upgradeToWebSocketOnQueue(connection: connection, wsKey: wsKey, initialBuffer: remainder)
            return
        }

        let keepAlive = request.headers["connection"]?.lowercased() != "close"

        if request.method == "POST", request.path == "/api/upload" {
            handleUploadRequestOnQueue(connection: connection, request: request, initialBody: remainder, keepAlive: keepAlive)
            return
        }

        guard request.method == "GET" || request.method == "HEAD" else {
            sendHTTPResponse(
                connection: connection,
                status: 405,
                statusText: "Method Not Allowed",
                headers: ["Allow": "GET, HEAD, POST", "Content-Length": "0"],
                body: Data(),
                keepAlive: false,
                remainder: Data()
            )
            return
        }

        let isHead = request.method == "HEAD"
        handleGetOrHeadOnQueue(connection: connection, request: request, isHead: isHead, keepAlive: keepAlive, remainder: remainder)
    }

    private func handleGetOrHeadOnQueue(
        connection: NWConnection,
        request: ParsedHTTPRequest,
        isHead: Bool,
        keepAlive: Bool,
        remainder: Data
    ) {
        let path = request.path

        if path == "/api/info" {
            let currentPort = boundPortMutex.withLock { $0 }
            let urls = Self.discoverLanURLs(port: currentPort)
            let payload: [String: Any] = ["lan": urls.map(\.absoluteString), "port": Int(currentPort)]
            let body = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
            sendHTTPResponse(
                connection: connection,
                status: 200,
                statusText: "OK",
                headers: [
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Length": "\(body.count)",
                ],
                body: isHead ? Data() : body,
                keepAlive: keepAlive,
                remainder: remainder
            )
            return
        }

        if path == "/qr.svg" {
            let text = String((request.queryItems["text"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(300))
            guard !text.isEmpty, let svgData = Self.renderQRCodeSVG(text: text) else {
                let errBody = Data("Missing text".utf8)
                sendHTTPResponse(
                    connection: connection,
                    status: 400,
                    statusText: "Bad Request",
                    headers: [
                        "Content-Type": "text/plain; charset=utf-8",
                        "Cache-Control": "no-store",
                        "Content-Length": "\(errBody.count)",
                    ],
                    body: isHead ? Data() : errBody,
                    keepAlive: keepAlive,
                    remainder: remainder
                )
                return
            }
            sendHTTPResponse(
                connection: connection,
                status: 200,
                statusText: "OK",
                headers: [
                    "Content-Type": "image/svg+xml",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Length": "\(svgData.count)",
                ],
                body: isHead ? Data() : svgData,
                keepAlive: keepAlive,
                remainder: remainder
            )
            return
        }

        // /track/:room/:id
        if path.hasPrefix("/track/") {
            let parts = path.split(separator: "/", omittingEmptySubsequences: true)
            if parts.count == 3 {
                let roomCode = String(parts[1])
                let trackId = String(parts[2])
                guard let room = rooms[roomCode], let track = room.track, track.id == trackId else {
                    sendHTTPResponse(
                        connection: connection,
                        status: 404,
                        statusText: "Not Found",
                        headers: ["Content-Length": "0"],
                        body: Data(),
                        keepAlive: keepAlive,
                        remainder: remainder
                    )
                    return
                }
                serveTrackOnQueue(
                    connection: connection,
                    track: track,
                    rangeHeader: request.headers["range"],
                    isHead: isHead,
                    keepAlive: keepAlive,
                    remainder: remainder
                )
                return
            }
        }

        // /vendor/opus/*
        if path.hasPrefix("/vendor/opus/") {
            let subPath = String(path.dropFirst("/vendor/opus/".count))
            guard let opusRoot = opusDistDir,
                let fileURL = Self.safeResolveFile(root: opusRoot, relativePath: subPath),
                let fileData = try? Data(contentsOf: fileURL)
            else {
                let notFound = Data("Not found".utf8)
                sendHTTPResponse(
                    connection: connection,
                    status: 404,
                    statusText: "Not Found",
                    headers: ["Content-Type": "text/plain; charset=utf-8", "Content-Length": "\(notFound.count)"],
                    body: isHead ? Data() : notFound,
                    keepAlive: keepAlive,
                    remainder: remainder
                )
                return
            }
            let ext = fileURL.pathExtension.lowercased()
            let contentType = Self.mimeTypes[ext] ?? "application/octet-stream"
            sendHTTPResponse(
                connection: connection,
                status: 200,
                statusText: "OK",
                headers: [
                    "Content-Type": contentType,
                    "Cache-Control": "no-cache",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Length": "\(fileData.count)",
                ],
                body: isHead ? Data() : fileData,
                keepAlive: keepAlive,
                remainder: remainder
            )
            return
        }

        // Static public/*
        let rel = path == "/" ? "index.html" : String(path.dropFirst(path.hasPrefix("/") ? 1 : 0))
        guard let publicRoot = publicDir,
            let fileURL = Self.safeResolveFile(root: publicRoot, relativePath: rel),
            let fileData = try? Data(contentsOf: fileURL)
        else {
            let notFound = Data("Not found".utf8)
            sendHTTPResponse(
                connection: connection,
                status: 404,
                statusText: "Not Found",
                headers: ["Content-Type": "text/plain; charset=utf-8", "Content-Length": "\(notFound.count)"],
                body: isHead ? Data() : notFound,
                keepAlive: keepAlive,
                remainder: remainder
            )
            return
        }

        let ext = fileURL.pathExtension.lowercased()
        let contentType = Self.mimeTypes[ext] ?? "application/octet-stream"
        sendHTTPResponse(
            connection: connection,
            status: 200,
            statusText: "OK",
            headers: [
                "Content-Type": contentType,
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
                "Content-Length": "\(fileData.count)",
            ],
            body: isHead ? Data() : fileData,
            keepAlive: keepAlive,
            remainder: remainder
        )
    }

    private func serveTrackOnQueue(
        connection: NWConnection,
        track: TrackData,
        rangeHeader: String?,
        isHead: Bool,
        keepAlive: Bool,
        remainder: Data
    ) {
        let total = track.data.count
        var baseHeaders: [String: String] = [
            "Content-Type": track.mimeType,
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
        ]

        if let rangeHeader {
            guard let (start, end) = Self.parseByteRange(rangeHeader, totalLength: total) else {
                baseHeaders["Content-Range"] = "bytes */\(total)"
                baseHeaders["Content-Length"] = "0"
                sendHTTPResponse(
                    connection: connection,
                    status: 416,
                    statusText: "Range Not Satisfiable",
                    headers: baseHeaders,
                    body: Data(),
                    keepAlive: keepAlive,
                    remainder: remainder
                )
                return
            }
            let length = end - start + 1
            baseHeaders["Content-Range"] = "bytes \(start)-\(end)/\(total)"
            baseHeaders["Content-Length"] = "\(length)"
            if isHead {
                sendHTTPResponse(connection: connection, status: 206, statusText: "Partial Content", headers: baseHeaders, body: Data(), keepAlive: keepAlive, remainder: remainder)
            } else {
                let slice = track.data.subdata(in: (track.data.startIndex + start) ..< (track.data.startIndex + end + 1))
                streamHTTPBody(connection: connection, status: 206, statusText: "Partial Content", headers: baseHeaders, body: slice, keepAlive: keepAlive, remainder: remainder)
            }
            return
        }

        baseHeaders["Content-Length"] = "\(total)"
        if isHead {
            sendHTTPResponse(connection: connection, status: 200, statusText: "OK", headers: baseHeaders, body: Data(), keepAlive: keepAlive, remainder: remainder)
        } else {
            streamHTTPBody(connection: connection, status: 200, statusText: "OK", headers: baseHeaders, body: track.data, keepAlive: keepAlive, remainder: remainder)
        }
    }

    private func handleUploadRequestOnQueue(
        connection: NWConnection,
        request: ParsedHTTPRequest,
        initialBody: Data,
        keepAlive: Bool
    ) {
        let roomCode = (request.queryItems["room"] ?? "").uppercased()
        let providedKey = request.headers["x-host-key"] ?? ""
        guard let room = rooms[roomCode], Self.constantTimeEqual(room.hostKey, providedKey) else {
            let err = Data("{\"error\":\"Only the host can add songs\"}".utf8)
            sendHTTPResponseAndClose(connection: connection, status: 403, statusText: "Forbidden", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err)
            return
        }

        let declaredLength = request.headers["content-length"].flatMap(Int.init)
        if let declaredLength, declaredLength > Self.maxUploadBytes {
            let err = Data("{\"error\":\"File too big (max 80 MB)\"}".utf8)
            sendHTTPResponseAndClose(connection: connection, status: 413, statusText: "Payload Too Large", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err)
            return
        }
        if let declaredLength, declaredLength == 0 {
            let err = Data("{\"error\":\"That file is empty\"}".utf8)
            sendHTTPResponseAndClose(connection: connection, status: 400, statusText: "Bad Request", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err)
            return
        }

        let targetLength = declaredLength ?? -1
        collectUploadBodyOnQueue(
            connection: connection,
            roomCode: roomCode,
            request: request,
            accumulated: initialBody,
            targetLength: targetLength,
            keepAlive: keepAlive
        )
    }

    private func collectUploadBodyOnQueue(
        connection: NWConnection,
        roomCode: String,
        request: ParsedHTTPRequest,
        accumulated: Data,
        targetLength: Int,
        keepAlive: Bool
    ) {
        if accumulated.count > Self.maxUploadBytes {
            let err = Data("{\"error\":\"File too big (max 80 MB)\"}".utf8)
            sendHTTPResponseAndClose(connection: connection, status: 413, statusText: "Payload Too Large", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err)
            return
        }

        if targetLength >= 0, accumulated.count >= targetLength {
            let exact = accumulated.prefix(targetLength)
            let leftover = Data(accumulated.dropFirst(targetLength))
            finishUploadOnQueue(connection: connection, roomCode: roomCode, request: request, data: Data(exact), keepAlive: keepAlive, remainder: leftover)
            return
        }

        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] chunk, _, isComplete, error in
            guard let self, !self.stopped else {
                connection.cancel()
                return
            }
            if error != nil {
                connection.cancel()
                return
            }
            var next = accumulated
            if let chunk, !chunk.isEmpty {
                next.append(chunk)
            }
            if isComplete {
                if targetLength >= 0, next.count < targetLength {
                    // Truncated upload on client abort — discard cleanly.
                    connection.cancel()
                    return
                }
                self.finishUploadOnQueue(connection: connection, roomCode: roomCode, request: request, data: next, keepAlive: false, remainder: Data())
                return
            }
            self.collectUploadBodyOnQueue(connection: connection, roomCode: roomCode, request: request, accumulated: next, targetLength: targetLength, keepAlive: keepAlive)
        }
    }

    private func finishUploadOnQueue(
        connection: NWConnection,
        roomCode: String,
        request: ParsedHTTPRequest,
        data: Data,
        keepAlive: Bool,
        remainder: Data
    ) {
        guard !data.isEmpty else {
            let err = Data("{\"error\":\"That file is empty\"}".utf8)
            sendHTTPResponse(connection: connection, status: 400, statusText: "Bad Request", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err, keepAlive: keepAlive, remainder: remainder)
            return
        }
        guard let mime = Self.sniffAudioMime(data: data, fallbackHeader: request.headers["content-type"]) else {
            let err = Data("{\"error\":\"Unsupported audio format\"}".utf8)
            sendHTTPResponse(connection: connection, status: 415, statusText: "Unsupported Media Type", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err, keepAlive: keepAlive, remainder: remainder)
            return
        }
        guard let room = rooms[roomCode] else {
            let err = Data("{\"error\":\"Party ended\"}".utf8)
            sendHTTPResponseAndClose(connection: connection, status: 404, statusText: "Not Found", headers: ["Content-Type": "application/json; charset=utf-8", "Content-Length": "\(err.count)"], body: err)
            return
        }

        let trackId = Self.randomHex(bytes: 6)
        let rawName = (request.queryItems["name"] ?? "Untitled").trimmingCharacters(in: .whitespacesAndNewlines)
        let trackName = String((rawName.isEmpty ? "Untitled" : rawName).prefix(120))
        room.track = TrackData(id: trackId, name: trackName, mimeType: mime, data: data)
        room.live = LiveState(on: false)
        room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: 0, pauseAt: 0)
        broadcastStateOnQueue(room)

        let body = Data("{\"id\":\"\(trackId)\"}".utf8)
        sendHTTPResponse(
            connection: connection,
            status: 200,
            statusText: "OK",
            headers: [
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Length": "\(body.count)",
            ],
            body: body,
            keepAlive: keepAlive,
            remainder: remainder
        )
    }

    private func sendHTTPResponseAndClose(
        connection: NWConnection,
        status: Int,
        statusText: String,
        headers: [String: String],
        body: Data
    ) {
        sendHTTPResponse(connection: connection, status: status, statusText: statusText, headers: headers, body: body, keepAlive: false, remainder: Data())
    }

    private func sendHTTPResponse(
        connection: NWConnection,
        status: Int,
        statusText: String,
        headers: [String: String],
        body: Data,
        keepAlive: Bool,
        remainder: Data
    ) {
        var headerLines = "HTTP/1.1 \(status) \(statusText)\r\n"
        var merged = headers
        merged["Connection"] = keepAlive ? "keep-alive" : "close"
        if merged["Content-Length"] == nil {
            merged["Content-Length"] = "\(body.count)"
        }
        for (k, v) in merged {
            headerLines += "\(k): \(v)\r\n"
        }
        headerLines += "\r\n"

        var packet = Data(headerLines.utf8)
        packet.append(body)
        connection.send(content: packet, completion: .contentProcessed { [weak self] error in
            guard let self, error == nil, keepAlive, !self.stopped else {
                connection.cancel()
                return
            }
            self.readHTTPRequestOnQueue(connection: connection, buffer: remainder)
        })
    }

    private func streamHTTPBody(
        connection: NWConnection,
        status: Int,
        statusText: String,
        headers: [String: String],
        body: Data,
        keepAlive: Bool,
        remainder: Data
    ) {
        var headerLines = "HTTP/1.1 \(status) \(statusText)\r\n"
        var merged = headers
        merged["Connection"] = keepAlive ? "keep-alive" : "close"
        for (k, v) in merged {
            headerLines += "\(k): \(v)\r\n"
        }
        headerLines += "\r\n"

        connection.send(content: Data(headerLines.utf8), completion: .contentProcessed { [weak self] error in
            guard let self, error == nil, !self.stopped else {
                connection.cancel()
                return
            }
            self.sendNextChunkOnQueue(connection: connection, body: body, offset: 0, keepAlive: keepAlive, remainder: remainder)
        })
    }

    private func sendNextChunkOnQueue(
        connection: NWConnection,
        body: Data,
        offset: Int,
        keepAlive: Bool,
        remainder: Data
    ) {
        guard offset < body.count else {
            if keepAlive {
                readHTTPRequestOnQueue(connection: connection, buffer: remainder)
            } else {
                connection.cancel()
            }
            return
        }
        let end = min(body.count, offset + Self.streamChunkBytes)
        let chunk = body.subdata(in: (body.startIndex + offset) ..< (body.startIndex + end))
        connection.send(content: chunk, completion: .contentProcessed { [weak self] error in
            guard let self, error == nil, !self.stopped else {
                connection.cancel()
                return
            }
            self.sendNextChunkOnQueue(connection: connection, body: body, offset: end, keepAlive: keepAlive, remainder: remainder)
        })
    }

    // MARK: - RFC 6455 WebSocket Engine

    private func upgradeToWebSocketOnQueue(connection: NWConnection, wsKey: String, initialBuffer: Data) {
        let digest = Insecure.SHA1.hash(data: Data((wsKey + Self.wsGuid).utf8))
        let accept = Data(digest).base64EncodedString()
        let response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"

        let client = WSClient(connection: connection)
        allClients[client.socketId] = client

        connection.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] error in
            guard let self, !self.stopped else {
                connection.cancel()
                return
            }
            if error != nil {
                self.disconnectWSClientOnQueue(client)
                return
            }
            self.readWSFramesOnQueue(client: client, buffer: initialBuffer)
        })
    }

    private func readWSFramesOnQueue(client: WSClient, buffer: Data) {
        guard !client.closed, !stopped else { return }
        var working = buffer

        while let frame = Self.parseNextWSFrame(from: &working) {
            if frame.oversized {
                sendWSCloseAndCancelOnQueue(client: client, code: 1009, reason: "message too big")
                return
            }
            client.isAlive = true
            switch frame.opcode {
            case 0x08: // Close
                disconnectWSClientOnQueue(client)
                return
            case 0x09: // Ping
                if frame.payload.count <= 125 {
                    sendWSFrameOnQueue(to: client, opcode: 0x0A, payload: frame.payload)
                }
            case 0x0A: // Pong
                break
            case 0x01, 0x02: // Text / Binary
                if frame.fin {
                    handleWSMessageOnQueue(client: client, opcode: frame.opcode, payload: frame.payload)
                } else {
                    client.fragmentOpcode = frame.opcode
                    client.fragmentBuffer = frame.payload
                }
            case 0x00: // Continuation
                guard client.fragmentOpcode != 0 else {
                    sendWSCloseAndCancelOnQueue(client: client, code: 1002, reason: "protocol error")
                    return
                }
                if client.fragmentBuffer.count + frame.payload.count > 2 * 1024 * 1024 {
                    sendWSCloseAndCancelOnQueue(client: client, code: 1009, reason: "message too big")
                    return
                }
                client.fragmentBuffer.append(frame.payload)
                if frame.fin {
                    let opcode = client.fragmentOpcode
                    let completePayload = client.fragmentBuffer
                    client.fragmentOpcode = 0
                    client.fragmentBuffer.removeAll(keepingCapacity: false)
                    handleWSMessageOnQueue(client: client, opcode: opcode, payload: completePayload)
                }
            default:
                break
            }
            if client.closed { return }
        }

        let carryover = working
        client.connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] chunk, _, isComplete, error in
            guard let self, !self.stopped else { return }
            if let chunk, !chunk.isEmpty {
                var next = carryover
                next.append(chunk)
                self.readWSFramesOnQueue(client: client, buffer: next)
                return
            }
            if isComplete || error != nil {
                self.disconnectWSClientOnQueue(client)
            }
        }
    }

    private struct ParsedWSFrame {
        let fin: Bool
        let opcode: UInt8
        let payload: Data
        let oversized: Bool
    }

    private static func parseNextWSFrame(from buffer: inout Data) -> ParsedWSFrame? {
        let count = buffer.count
        guard count >= 2 else { return nil }
        let s = buffer.startIndex
        let b0 = buffer[s]
        let b1 = buffer[s + 1]
        let fin = (b0 & 0x80) != 0
        let opcode = b0 & 0x0F
        let masked = (b1 & 0x80) != 0
        var payloadLen = Int(b1 & 0x7F)
        var headerLen = 2

        if payloadLen == 126 {
            guard count >= 4 else { return nil }
            payloadLen = (Int(buffer[s + 2]) << 8) | Int(buffer[s + 3])
            headerLen = 4
        } else if payloadLen == 127 {
            guard count >= 10 else { return nil }
            var len64: UInt64 = 0
            for i in 0 ..< 8 {
                len64 = (len64 << 8) | UInt64(buffer[s + 2 + i])
            }
            if len64 > 2 * 1024 * 1024 {
                buffer.removeAll()
                return ParsedWSFrame(fin: true, opcode: opcode, payload: Data(), oversized: true)
            }
            payloadLen = Int(len64)
            headerLen = 10
        }

        if payloadLen > 2 * 1024 * 1024 {
            buffer.removeAll()
            return ParsedWSFrame(fin: true, opcode: opcode, payload: Data(), oversized: true)
        }

        let maskLen = masked ? 4 : 0
        let totalLen = headerLen + maskLen + payloadLen
        guard count >= totalLen else { return nil }

        var payload: Data
        if masked {
            let maskStart = s + headerLen
            let m0 = buffer[maskStart]
            let m1 = buffer[maskStart + 1]
            let m2 = buffer[maskStart + 2]
            let m3 = buffer[maskStart + 3]
            let mask = (m0, m1, m2, m3)
            let dataStart = maskStart + 4
            var unmasked = [UInt8](repeating: 0, count: payloadLen)
            for i in 0 ..< payloadLen {
                let maskByte: UInt8
                switch i & 3 {
                case 0: maskByte = mask.0
                case 1: maskByte = mask.1
                case 2: maskByte = mask.2
                default: maskByte = mask.3
                }
                unmasked[i] = buffer[dataStart + i] ^ maskByte
            }
            payload = Data(unmasked)
        } else {
            let dataStart = s + headerLen
            payload = Data(buffer[dataStart ..< (dataStart + payloadLen)])
        }

        if totalLen == count {
            buffer.removeAll(keepingCapacity: true)
        } else {
            buffer.removeFirst(totalLen)
        }
        return ParsedWSFrame(fin: fin, opcode: opcode, payload: payload, oversized: false)
    }

    private static func encodeWSFrame(opcode: UInt8, payload: Data) -> Data {
        let len = payload.count
        var frame = Data(capacity: 10 + len)
        frame.append(0x80 | (opcode & 0x0F))
        if len < 126 {
            frame.append(UInt8(len))
        } else if len <= 65_535 {
            frame.append(126)
            frame.append(UInt8((len >> 8) & 0xFF))
            frame.append(UInt8(len & 0xFF))
        } else {
            frame.append(127)
            let len64 = UInt64(len)
            for shift in stride(from: 56, through: 0, by: -8) {
                frame.append(UInt8((len64 >> shift) & 0xFF))
            }
        }
        frame.append(payload)
        return frame
    }

    private func sendWSFrameOnQueue(to client: WSClient, opcode: UInt8, payload: Data) {
        guard !client.closed else { return }
        let frame = Self.encodeWSFrame(opcode: opcode, payload: payload)
        sendRawWSDataOnQueue(to: client, frameData: frame)
    }

    private func sendRawWSDataOnQueue(to client: WSClient, frameData: Data, isOpus: Bool = false) {
        guard !client.closed else { return }
        let byteCount = frameData.count
        client.pendingSendBytes += byteCount
        if isOpus { client.pendingOpusFrames += 1 }
        client.connection.send(content: frameData, completion: .contentProcessed { [weak self, weak client] error in
            guard let self, let client else { return }
            self.queue.async {
                client.pendingSendBytes = max(0, client.pendingSendBytes - byteCount)
                if isOpus { client.pendingOpusFrames -= 1 }
                if error != nil, !client.closed {
                    self.disconnectWSClientOnQueue(client)
                }
            }
        })
    }

    private func sendJSONOnQueue(to client: WSClient, object: [String: Any]) {
        guard !client.closed, let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        sendWSFrameOnQueue(to: client, opcode: 0x01, payload: data)
    }

    private func sendWSCloseAndCancelOnQueue(client: WSClient, code: UInt16, reason: String) {
        guard !client.closed else { return }
        client.closed = true
        allClients.removeValue(forKey: client.socketId)
        var payload = Data()
        payload.append(UInt8((code >> 8) & 0xFF))
        payload.append(UInt8(code & 0xFF))
        payload.append(Data(reason.utf8.prefix(120)))
        let frame = Self.encodeWSFrame(opcode: 0x08, payload: payload)
        client.connection.send(content: frame, completion: .contentProcessed { _ in
            client.connection.cancel()
        })
    }

    private func disconnectWSClientOnQueue(_ client: WSClient) {
        let wasClosed = client.closed
        client.closed = true
        client.udpConnection = nil
        allClients.removeValue(forKey: client.socketId)
        if !wasClosed {
            client.connection.cancel()
        }
        guard let code = client.roomCode else { return }
        client.roomCode = nil
        guard let room = rooms[code] else { return }
        if room.wsHost === client {
            room.wsHost = nil
            if !room.directHostActive {
                room.live = LiveState(on: false)
            }
        }
        room.listeners.removeValue(forKey: client.socketId)
        broadcastStateOnQueue(room)
    }

    // MARK: - Room Protocol Messages

    private func handleWSMessageOnQueue(client: WSClient, opcode: UInt8, payload: Data) {
        if opcode == 0x02 {
            // Binary WebSocket audio relay (if a WS host sends Opus v2 or PCM v1)
            guard let code = client.roomCode, let room = rooms[code],
                room.wsHost === client, room.live.on, !room.listeners.isEmpty
            else { return }
            if payload.first == LiveAudio.opusV2Magic {
                fanOutLiveOpusOnQueue(room: room, opusV2Payload: payload)
            } else if Self.isValidLivePcmPacket(payload) {
                let frame = Self.encodeWSFrame(opcode: 0x02, payload: payload)
                for listener in room.listeners.values where !listener.closed && listener.pendingSendBytes < Self.maxWsBacklogBytes {
                    sendRawWSDataOnQueue(to: listener, frameData: frame)
                }
            }
            return
        }

        let rxTs = LiveAudio.monotonicMs
        guard let json = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any],
            let type = json["type"] as? String
        else { return }

        if type == "ping" {
            guard let t0 = Self.finiteDouble(json["t0"]) else { return }
            let txTs = LiveAudio.monotonicMs
            sendJSONOnQueue(to: client, object: [
                "type": "pong",
                "t0": t0,
                "ts": (rxTs + txTs) / 2,
            ])
            return
        }

        if type == "hello" {
            guard client.roomCode == nil else { return }
            handleHelloOnQueue(client: client, message: json)
            return
        }

        guard let code = client.roomCode, let room = rooms[code] else { return }

        if type.hasPrefix("audio-track-") {
            handleAudioTrackOnQueue(client, room: room, type: type, message: json)
            return
        }

        if type == "status" {
            if let rawName = json["name"] as? String {
                let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { client.name = String(trimmed.prefix(24)) }
            }
            if let audio = json["audio"] as? String, ["ready", "paused", "muted"].contains(audio) {
                client.audio = audio
            }
            if let rtt = Self.finiteDouble(json["rtt"]), rtt >= 0 {
                client.rtt = Int(rtt.rounded())
            } else {
                client.rtt = nil
            }
            if let ready = json["ready"] as? String, !ready.isEmpty {
                client.readyTrackId = String(ready.prefix(64))
            } else {
                client.readyTrackId = nil
            }
            if let nudge = Self.finiteDouble(json["nudge"]) {
                client.nudge = max(-1_000, min(1_000, Int(nudge.rounded())))
            }
            if let directUdp = json["directUdp"] as? Bool {
                client.directUdp = directUdp
            }
            if let track = client.opusTrack, track.selected, !track.packetsSelected, let anchor = track.anchor {
                sendJSONOnQueue(to: client, object: [
                    "type": "audio-track-clock", "session": track.session, "rtp": anchor.rtp, "captureMs": anchor.captureMs,
                ])
            }
            updatePhoneDelayOnQueue(room: room, client: client, message: json)
            scheduleMembersBroadcastOnQueue(room)
            return
        }

        if room.wsHost === client {
            handleWSHostCommandOnQueue(room: room, message: json)
        }
    }

    private func handleAudioTrackOnQueue(_ client: WSClient, room: Room, type: String, message: [String: Any]) {
        guard room.directHostActive, room.live.on, room.live.direct, room.listeners.count == 1,
            room.listeners[client.socketId] === client, Self.finiteDouble(message["startedAt"]) == room.live.startedAt
        else { return }
        if type == "audio-track-request" {
            guard client.opusTrack == nil, let track = LiveOpusTrack(offerPackets: message["packets"] as? Bool == true) else { return }
            client.opusTrack = track
            pollTrackOfferOnQueue(client, track: track, startedAt: room.live.startedAt, attempts: 40)
            return
        }
        guard let track = client.opusTrack, message["session"] as? String == track.session else { return }
        switch type {
        case "audio-track-answer":
            guard let sdp = message["sdp"] as? String, sdp.utf8.count <= 32_768,
                sdp.components(separatedBy: "\nm=").count == (track.offersPackets ? 3 : 2), sdp.contains("\nm=audio "),
                !track.offersPackets || sdp.contains("\nm=application "),
                track.answer(sdp)
            else { client.opusTrack = nil; return }
        case "audio-track-candidate":
            if let value = message["candidate"] as? String, let mid = message["mid"] as? String,
                value.hasPrefix("candidate:"), value.utf8.count < 2048, mid.utf8.count <= 32 {
                track.addCandidate(value, mid: mid)
            }
        case "audio-track-active": track.selected = true
        case "audio-track-packets": track.wantsPackets = track.offersPackets
        case "audio-track-packets-active":
            if track.wantsPackets { track.packetsSelected = true; track.selected = true }
        case "audio-track-stop": client.opusTrack = nil
        default: break
        }
    }

    private func pollTrackOfferOnQueue(_ client: WSClient, track: LiveOpusTrack, startedAt: Double, attempts: Int) {
        guard !client.closed, client.opusTrack === track else { return }
        if let sdp = track.gatheredOffer() {
            sendJSONOnQueue(to: client, object: [
                "type": "audio-track-offer", "session": track.session, "startedAt": startedAt, "sdp": sdp,
            ])
        } else if attempts > 0 {
            queue.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self, weak client, weak track] in
                guard let client, let track else { return }
                self?.pollTrackOfferOnQueue(client, track: track, startedAt: startedAt, attempts: attempts - 1)
            }
        } else {
            client.opusTrack = nil
        }
    }

    private func handleHelloOnQueue(client: WSClient, message: [String: Any]) {
        if let rawName = message["name"] as? String {
            let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { client.name = String(trimmed.prefix(24)) }
        }
        if let rawId = message["clientId"] as? String {
            let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { client.clientId = String(trimmed.prefix(64)) }
        }

        let role = (message["role"] as? String) ?? "listener"
        if role == "host" {
            let requestedCode = (message["room"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            let providedKey = (message["hostKey"] as? String) ?? ""
            let room: Room
            if let requestedCode, let existing = rooms[requestedCode], Self.constantTimeEqual(existing.hostKey, providedKey) {
                room = existing
            } else {
                room = createRoomOnQueue(directHostActive: false)
            }
            if let oldHost = room.wsHost, oldHost !== client {
                oldHost.roomCode = nil
                sendWSCloseAndCancelOnQueue(client: oldHost, code: 4000, reason: "replaced")
            }
            room.wsHost = client
            client.role = "host"
            client.roomCode = room.code
            sendJSONOnQueue(to: client, object: [
                "type": "welcome",
                "role": "host",
                "room": room.code,
                "hostKey": room.hostKey,
                "state": publicStateObjectOnQueue(for: room),
            ])
            broadcastStateOnQueue(room)
            return
        }

        let requestedCode = (message["room"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        guard let room = rooms[requestedCode] else {
            sendJSONOnQueue(to: client, object: [
                "type": "error",
                "code": "no-room",
                "message": "No party with that code",
            ])
            return
        }

        // Retire stale listener socket for the same device clientId
        for (otherId, other) in Array(room.listeners) where other.clientId == client.clientId && other !== client {
            room.listeners.removeValue(forKey: otherId)
            other.roomCode = nil
            sendWSCloseAndCancelOnQueue(client: other, code: 4000, reason: "replaced")
        }

        room.listeners[client.socketId] = client
        client.role = "listener"
        client.roomCode = room.code

        let currentPort = Int(boundPortMutex.withLock { $0 })
        sendJSONOnQueue(to: client, object: [
            "type": "welcome",
            "role": "listener",
            "room": room.code,
            "udpToken": client.udpTokenHex,
            "udpPort": currentPort,
            "state": publicStateObjectOnQueue(for: room),
        ])
        broadcastStateOnQueue(room)
    }

    private func handleWSHostCommandOnQueue(room: Room, message: [String: Any]) {
        guard let type = message["type"] as? String else { return }
        let now = LiveAudio.monotonicMs
        switch type {
        case "end":
            rooms.removeValue(forKey: room.code)
            var sockets = Array(room.listeners.values)
            if let wsHost = room.wsHost { sockets.append(wsHost) }
            for socket in sockets {
                socket.roomCode = nil
                sendJSONOnQueue(to: socket, object: ["type": "ended"])
                sendWSCloseAndCancelOnQueue(client: socket, code: 4001, reason: "party ended")
            }
            return
        case "set":
            guard let rawDelay = Self.finiteDouble(message["delay"]) else { return }
            room.delay = max(40, min(5_000, rawDelay.rounded()))
        case "live":
            let on = (message["on"] as? Bool) ?? false
            let source = message["source"] as? String
            for guest in room.listeners.values { guest.phoneTiming = nil }
            if on, source == "iphone" {
                room.live = LiveState(on: true, source: "iphone", direct: true, transport: "ws-opus", startedAt: now, delay: Self.iphoneStartDelayMs, ramp: nil)
            } else {
                room.live = LiveState(on: on)
            }
            if room.live.on, room.playback.playing {
                room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: Self.currentPosition(of: room, at: now), pauseAt: now)
            }
        case "play":
            guard room.track != nil else { return }
            room.live = LiveState(on: false)
            let rawOffset = Self.finiteDouble(message["offset"]) ?? Self.currentPosition(of: room, at: now)
            room.playback = PlaybackSnapshot(playing: true, startAt: now + Self.playLeadMs, offset: max(0, min(86_400, rawOffset)), pauseAt: 0)
        case "pause":
            guard room.playback.playing else { return }
            if now < room.playback.startAt {
                room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: room.playback.offset, pauseAt: 0)
            } else {
                let at = now + Self.pauseLeadMs
                room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: Self.currentPosition(of: room, at: at), pauseAt: at)
            }
        case "seek":
            guard room.track != nil else { return }
            let offset = max(0, min(86_400, Self.finiteDouble(message["offset"]) ?? 0))
            room.playback = room.playback.playing
                ? PlaybackSnapshot(playing: true, startAt: now + Self.seekLeadMs, offset: offset, pauseAt: 0)
                : PlaybackSnapshot(playing: false, startAt: 0, offset: offset, pauseAt: 0)
        case "stop":
            room.playback = PlaybackSnapshot(playing: false, startAt: 0, offset: 0, pauseAt: 0)
        case "beeps":
            broadcastJSONOnQueue(room: room, object: ["type": "beeps", "at": now + Self.beepsLeadMs, "count": 12, "interval": 500])
            return
        default:
            return
        }
        broadcastStateOnQueue(room)
    }

    private func updatePhoneDelayOnQueue(room: Room, client: WSClient, message: [String: Any]) {
        guard room.live.on, room.live.source == "iphone",
            room.listeners.count >= 2,
            room.listeners[client.socketId] === client,
            let phoneStart = Self.finiteDouble(message["phoneStart"]),
            phoneStart == room.live.startedAt
        else { return }

        let now = LiveAudio.monotonicMs
        if let lead = Self.finiteDouble(message["phoneLead"]) {
            client.phoneTiming = (
                startedAt: room.live.startedAt,
                lead: max(0, min(Self.iphoneMaxDelayMs, lead)),
                at: now
            )
        } else {
            client.phoneTiming = nil
        }

        // A newly joined listener may become audible before its first status arrives.
        let audibleGuests = room.listeners.values.filter { guest in
            !guest.closed && guest.audio != "muted" && guest.audio != "paused"
        }
        let validLeads = audibleGuests.compactMap { guest -> Double? in
            guard let timing = guest.phoneTiming,
                timing.startedAt == room.live.startedAt,
                now - timing.at < 3_000
            else { return nil }
            return timing.lead
        }
        guard let maxLead = validLeads.max() else { return }

        let stepped = ceil((maxLead + 10) / 5.0) * 5.0
        let target = max(Self.iphoneMinDelayMs, min(Self.iphoneMaxDelayMs, stepped))
        let targetChange = target - room.live.delay
        if targetChange < 5 {
            guard targetChange <= -10, validLeads.count == audibleGuests.count else { return }
        }

        let rampStart = now + 100
        var from = room.live.delay
        if let ramp = room.live.ramp, now < ramp.at + ramp.duration + Self.iphoneMaxDelayMs {
            // Raise a downward ramp's floor as soon as a slower listener reports.
            guard ramp.from > room.live.delay, targetChange >= 5 else { return }
            let progress = max(0, min(1, (rampStart - ramp.at) / ramp.duration))
            from = ramp.from + (room.live.delay - ramp.from) * progress
        }

        let change = target - from
        room.live.ramp = RampState(
            from: from,
            at: rampStart,
            duration: max(800, abs(change) * (change > 0 ? 30 : 100))
        )
        room.live.delay = target
        broadcastStateOnQueue(room)
    }

    // MARK: - Room State & Broadcast Helpers

    private func createRoomOnQueue(directHostActive: Bool) -> Room {
        let alphabet = Array("ABCDEFGHJKLMNPQRSTUVWXYZ")
        var code = ""
        repeat {
            code = String((0 ..< 4).map { _ in alphabet.randomElement()! })
        } while rooms[code] != nil
        let key = Self.randomHex(bytes: 16)
        let room = Room(code: code, hostKey: key, directHostActive: directHostActive)
        rooms[code] = room
        return room
    }

    private static func currentPosition(of room: Room, at timestampMs: Double) -> Double {
        let pb = room.playback
        if !pb.playing { return pb.offset }
        return pb.offset + max(0, timestampMs - pb.startAt) / 1_000.0
    }

    private func publicStateObjectOnQueue(for room: Room) -> [String: Any] {
        var liveObj: [String: Any] = ["on": room.live.on]
        if room.live.on {
            if let source = room.live.source { liveObj["source"] = source }
            if room.live.direct {
                liveObj["direct"] = true
                liveObj["audioTrack"] = room.directHostActive && room.listeners.count == 1
            }
            if let transport = room.live.transport { liveObj["transport"] = transport }
            liveObj["startedAt"] = room.live.startedAt
            liveObj["delay"] = room.live.delay
            if let ramp = room.live.ramp {
                liveObj["ramp"] = [
                    "from": ramp.from,
                    "at": ramp.at,
                    "duration": ramp.duration,
                ]
            }
        }

        let trackObj: Any
        if let track = room.track {
            trackObj = [
                "id": track.id,
                "name": track.name,
                "url": "/track/\(room.code)/\(track.id)",
            ]
        } else {
            trackObj = NSNull()
        }

        return [
            "room": room.code,
            "delay": room.live.on && room.live.source == "iphone" ? room.live.delay : room.delay,
            "live": liveObj,
            "track": trackObj,
            "playback": [
                "playing": room.playback.playing,
                "startAt": room.playback.startAt,
                "offset": room.playback.offset,
                "pauseAt": room.playback.pauseAt,
            ],
            "hostOnline": room.hostOnline,
            "speakers": room.listeners.count + (room.hostOnline ? 1 : 0),
        ]
    }

    private func broadcastJSONOnQueue(room: Room, object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        let frame = Self.encodeWSFrame(opcode: 0x01, payload: data)
        for listener in room.listeners.values where !listener.closed {
            sendRawWSDataOnQueue(to: listener, frameData: frame)
        }
        if let wsHost = room.wsHost, !wsHost.closed {
            sendRawWSDataOnQueue(to: wsHost, frameData: frame)
        }
    }

    private func broadcastStateOnQueue(_ room: Room) {
        if !room.live.on || !room.live.direct || room.listeners.count != 1 {
            for guest in room.listeners.values { guest.opusTrack = nil }
        }
        broadcastJSONOnQueue(room: room, object: [
            "type": "state",
            "state": publicStateObjectOnQueue(for: room),
        ])
        scheduleMembersBroadcastOnQueue(room)
        if room.code == primaryRoomCode {
            let snapshot = makeSnapshotOnQueue(for: room)
            onSnapshot?(snapshot)
        }
    }

    private func scheduleMembersBroadcastOnQueue(_ room: Room) {
        if room.code == primaryRoomCode {
            onSnapshot?(makeSnapshotOnQueue(for: room))
        }
        guard !room.membersTimerScheduled else { return }
        room.membersTimerScheduled = true
        let code = room.code
        queue.asyncAfter(deadline: .now() + .milliseconds(250)) { [weak self] in
            guard let self, !self.stopped, let room = self.rooms[code] else { return }
            room.membersTimerScheduled = false
            var members: [[String: Any]] = []
            if room.directHostActive {
                members.append([
                    "id": "iphone-host",
                    "name": "iPhone Host",
                    "host": true,
                    "audio": "ready",
                    "rtt": 0,
                    "ready": room.track?.id as Any,
                    "nudge": 0,
                ])
            } else if let wsHost = room.wsHost, !wsHost.closed {
                members.append(Self.memberObject(from: wsHost, isHost: true))
            }
            let sortedListeners = room.listeners.values
                .filter { !$0.closed }
                .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            for listener in sortedListeners {
                members.append(Self.memberObject(from: listener, isHost: false))
            }
            if let wsHost = room.wsHost, !wsHost.closed {
                self.sendJSONOnQueue(to: wsHost, object: ["type": "members", "members": members])
            }
            if room.code == self.primaryRoomCode {
                self.onSnapshot?(self.makeSnapshotOnQueue(for: room))
            }
        }
    }

    private static func memberObject(from client: WSClient, isHost: Bool) -> [String: Any] {
        [
            "id": client.clientId,
            "name": client.name,
            "host": isHost,
            "audio": client.audio as Any,
            "rtt": client.rtt as Any,
            "ready": client.readyTrackId as Any,
            "nudge": client.nudge,
            "directUdp": client.directUdp,
        ]
    }

    private func makeSnapshotOnQueue(for room: Room) -> Snapshot {
        let currentPort = boundPortMutex.withLock { $0 }
        let now = LiveAudio.monotonicMs
        let guests = room.listeners.values
            .filter { !$0.closed }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            .map { client in
                let udpActive = client.directUdp && (now - client.udpLastSeenMs) < Self.udpTimeoutMs
                return GuestInfo(
                    id: client.clientId,
                    name: client.name,
                    host: false,
                    audio: client.audio,
                    rtt: client.rtt,
                    readyTrackId: client.readyTrackId,
                    directUdp: udpActive
                )
            }
        return Snapshot(
            code: room.code,
            hostKey: room.hostKey,
            port: currentPort,
            lanURLs: Self.discoverLanURLs(port: currentPort),
            guests: guests.count,
            guestList: guests,
            trackId: room.track?.id,
            trackName: room.track?.name,
            playback: room.playback,
            liveOn: room.live.on,
            liveDelay: room.live.on && room.live.source == "iphone" ? room.live.delay : room.delay
        )
    }

    // MARK: - Static Utilities (Interfaces, HTTP, Range, MIME, QR, Paths)

    static func discoverLanURLs(port: UInt16) -> [URL] {
        guard port > 0 else { return [] }
        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let firstAddr = ifaddrPtr else { return [] }
        defer { freeifaddrs(ifaddrPtr) }

        struct Candidate {
            let ip: String
            let priority: Int
        }
        var candidates: [Candidate] = []

        var cursor: UnsafeMutablePointer<ifaddrs>? = firstAddr
        while let current = cursor {
            let entry = current.pointee
            cursor = entry.ifa_next
            let flags = Int32(entry.ifa_flags)
            guard (flags & IFF_UP) != 0,
                (flags & IFF_RUNNING) != 0,
                (flags & IFF_LOOPBACK) == 0,
                let addr = entry.ifa_addr,
                addr.pointee.sa_family == sa_family_t(AF_INET)
            else { continue }

            let ifName = String(cString: entry.ifa_name)
            if ifName.hasPrefix("pdp_ip") || ifName.hasPrefix("utun") || ifName.hasPrefix("ipsec")
                || ifName.hasPrefix("awdl") || ifName.hasPrefix("llw")
            {
                continue
            }

            var sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            var ipBuffer = [UInt8](repeating: 0, count: Int(INET_ADDRSTRLEN))
            let converted = ipBuffer.withUnsafeMutableBytes { raw -> Bool in
                guard let ptr = raw.baseAddress?.assumingMemoryBound(to: CChar.self) else { return false }
                return inet_ntop(AF_INET, &sin.sin_addr, ptr, socklen_t(INET_ADDRSTRLEN)) != nil
            }
            guard converted else { continue }
            let nulIdx = ipBuffer.firstIndex(of: 0) ?? ipBuffer.endIndex
            let ip = String(decoding: ipBuffer[..<nulIdx], as: UTF8.self)
            guard !ip.hasPrefix("127."), ip != "0.0.0.0" else { continue }

            let isLinkLocal = ip.hasPrefix("169.254.")
            let isRFC1918 = Self.isPrivateIPv4(ip)
            let isHotspot = ifName.hasPrefix("bridge") || ifName.hasPrefix("ap")
            let isWiFi = ifName.hasPrefix("en")

            let priority: Int
            if isLinkLocal {
                priority = 40
            } else if isWiFi && isRFC1918 {
                priority = ifName == "en0" ? 0 : 1
            } else if isHotspot && isRFC1918 {
                priority = 2
            } else if isRFC1918 {
                priority = 10
            } else {
                priority = 20
            }
            candidates.append(Candidate(ip: ip, priority: priority))
        }

        candidates.sort {
            if $0.priority != $1.priority { return $0.priority < $1.priority }
            return $0.ip < $1.ip
        }

        var seen = Set<String>()
        var urls: [URL] = []
        for item in candidates where seen.insert(item.ip).inserted {
            if let url = URL(string: "http://\(item.ip):\(port)") {
                urls.append(url)
            }
        }
        return urls
    }

    private static func isPrivateIPv4(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        if parts[0] == 10 { return true }
        if parts[0] == 192 && parts[1] == 168 { return true }
        if parts[0] == 172 && (16 ... 31).contains(parts[1]) { return true }
        return false
    }

    private static func resolveDefaultPublicDir() -> URL? {
        let fm = FileManager.default
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("public", isDirectory: true),
            fm.fileExists(atPath: bundled.appendingPathComponent("index.html").path)
        {
            return bundled
        }
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
        for candidate in [
            cwd.appendingPathComponent("public", isDirectory: true),
            cwd.deletingLastPathComponent().appendingPathComponent("public", isDirectory: true),
        ] {
            if fm.fileExists(atPath: candidate.appendingPathComponent("index.html").path) {
                return candidate
            }
        }
        return nil
    }

    private static func resolveDefaultOpusDistDir() -> URL? {
        let fm = FileManager.default
        if let bundled = Bundle.main.resourceURL?.appendingPathComponent("dist", isDirectory: true),
            fm.fileExists(atPath: bundled.appendingPathComponent("index.js").path)
        {
            return bundled
        }
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
        for candidate in [
            cwd.appendingPathComponent("node_modules/libopus-wasm/dist", isDirectory: true),
            cwd.deletingLastPathComponent().appendingPathComponent("node_modules/libopus-wasm/dist", isDirectory: true),
        ] {
            if fm.fileExists(atPath: candidate.appendingPathComponent("index.js").path) {
                return candidate
            }
        }
        return nil
    }

    private static func safeResolveFile(root: URL, relativePath: String) -> URL? {
        guard !relativePath.isEmpty, !relativePath.contains("\0"), !relativePath.contains("\\") else { return nil }
        let segments = relativePath.split(separator: "/", omittingEmptySubsequences: false)
        for seg in segments {
            if seg.isEmpty || seg == "." || seg == ".." || seg.hasPrefix(".") {
                return nil
            }
        }
        let rootReal = root.resolvingSymlinksInPath().standardizedFileURL
        let candidate = rootReal.appendingPathComponent(relativePath, isDirectory: false).resolvingSymlinksInPath().standardizedFileURL
        let rootPrefix = rootReal.path.hasSuffix("/") ? rootReal.path : (rootReal.path + "/")
        guard candidate.path.hasPrefix(rootPrefix) else { return nil }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue else {
            return nil
        }
        return candidate
    }

    private static func findHeaderTerminator(in data: Data) -> Int? {
        let count = data.count
        guard count >= 4 else { return nil }
        let s = data.startIndex
        for i in 0 ... (count - 4) {
            if data[s + i] == 0x0D, data[s + i + 1] == 0x0A, data[s + i + 2] == 0x0D, data[s + i + 3] == 0x0A {
                return i
            }
        }
        return nil
    }

    private static func parseHTTPRequest(_ headerBytes: Data) -> ParsedHTTPRequest? {
        guard let text = String(data: headerBytes, encoding: .utf8) ?? String(data: headerBytes, encoding: .isoLatin1) else {
            return nil
        }
        let lines = text.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count == 3, parts[2].hasPrefix("HTTP/1.") else { return nil }

        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])
        guard rawTarget.hasPrefix("/"), !rawTarget.contains("\0") else { return nil }

        guard let components = URLComponents(string: "http://local" + rawTarget),
            let decodedPath = components.percentEncodedPath.removingPercentEncoding,
            decodedPath.hasPrefix("/"),
            !decodedPath.contains("\0")
        else { return nil }

        var query: [String: String] = [:]
        for item in components.queryItems ?? [] {
            query[item.name] = item.value ?? ""
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() where !line.isEmpty {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if !name.isEmpty { headers[name] = value }
        }

        return ParsedHTTPRequest(method: method, target: rawTarget, path: decodedPath, queryItems: query, headers: headers)
    }

    private static func parseByteRange(_ header: String, totalLength: Int) -> (Int, Int)? {
        guard totalLength > 0 else { return nil }
        let trimmed = header.trimmingCharacters(in: .whitespaces)
        guard trimmed.lowercased().hasPrefix("bytes=") else { return nil }
        let spec = String(trimmed.dropFirst(6)).trimmingCharacters(in: .whitespaces)
        guard !spec.isEmpty, !spec.contains(",") else { return nil }
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }

        let left = String(parts[0]).trimmingCharacters(in: .whitespaces)
        let right = String(parts[1]).trimmingCharacters(in: .whitespaces)

        if left.isEmpty {
            // Suffix range: bytes=-N
            guard !right.isEmpty, right.allSatisfy(\.isNumber), let suffix = Int(right), suffix > 0 else {
                return nil
            }
            let start = max(0, totalLength - suffix)
            return (start, totalLength - 1)
        }

        guard left.allSatisfy(\.isNumber), let start = Int(left), start >= 0, start < totalLength else {
            return nil
        }

        if right.isEmpty {
            return (start, totalLength - 1)
        }

        guard right.allSatisfy(\.isNumber), let rawEnd = Int(right), rawEnd >= start else {
            return nil
        }
        return (start, min(totalLength - 1, rawEnd))
    }

    static func sniffAudioMime(data: Data, fallbackHeader: String?) -> String? {
        let count = data.count
        let s = data.startIndex
        if count >= 12 {
            if data[s ..< s + 4] == Data("RIFF".utf8), data[(s + 8) ..< (s + 12)] == Data("WAVE".utf8) {
                return "audio/wav"
            }
            if data[(s + 4) ..< (s + 8)] == Data("ftyp".utf8) {
                return "audio/mp4"
            }
        }
        if count >= 4 {
            if data[s ..< s + 4] == Data("OggS".utf8) { return "audio/ogg" }
            if data[s ..< s + 4] == Data("fLaC".utf8) { return "audio/flac" }
            if data[s ..< s + 4] == Data([0x1A, 0x45, 0xDF, 0xA3]) { return "audio/webm" }
        }
        if count >= 3, data[s ..< s + 3] == Data("ID3".utf8) {
            return "audio/mpeg"
        }
        if count >= 2, data[s] == 0xFF, (data[s + 1] & 0xE0) == 0xE0 {
            let layer = (data[s + 1] >> 1) & 0x03
            return layer == 0 ? "audio/aac" : "audio/mpeg"
        }

        if let raw = fallbackHeader?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased() {
            let allowed: Set<String> = [
                "audio/mpeg", "audio/mp3", "audio/mp4", "audio/x-m4a", "audio/aac",
                "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/opus",
                "audio/flac", "audio/webm", "application/octet-stream",
            ]
            if allowed.contains(raw) {
                // Reject HTML/script masquerading as octet-stream
                let prefixText = String(decoding: data.prefix(64), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if prefixText.hasPrefix("<!doctype") || prefixText.hasPrefix("<html") || prefixText.hasPrefix("<script") || prefixText.hasPrefix("<svg") {
                    return nil
                }
                return raw == "audio/mp3" ? "audio/mpeg" : (raw == "audio/x-m4a" ? "audio/mp4" : (raw == "audio/x-wav" || raw == "audio/wave" ? "audio/wav" : raw))
            }
        }
        return nil
    }

    private static func isValidLivePcmPacket(_ data: Data) -> Bool {
        guard data.count >= 24 else { return false }
        let s = data.startIndex
        guard data[s] == 1 else { return false }
        let ch = Int(data[s + 1])
        guard ch == 1 || ch == 2 else { return false }
        let sr = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self).littleEndian }
        let frames = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 12, as: UInt32.self).littleEndian }
        let tsBits = data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 16, as: UInt64.self).littleEndian }
        guard (8_000 ... 384_000).contains(sr), frames > 0, frames <= 192_000, Double(bitPattern: tsBits).isFinite else {
            return false
        }
        return data.count == 24 + Int(frames) * ch * 2
    }

    private static func renderQRCodeSVG(text: String) -> Data? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let extent = output.extent.integral
        let width = Int(extent.width)
        let height = Int(extent.height)
        guard width > 0, height > 0, width <= 256, height <= 256 else { return nil }

        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        let context = CIContext(options: [.useSoftwareRenderer: true])
        context.render(
            output,
            toBitmap: &pixels,
            rowBytes: width * 4,
            bounds: extent,
            format: .RGBA8,
            colorSpace: CGColorSpaceCreateDeviceRGB()
        )

        var path = ""
        path.reserveCapacity(width * height * 8)
        for y in 0 ..< height {
            var runStart: Int?
            for x in 0 ... width {
                let isDark = x < width && pixels[(y * width + x) * 4] < 128
                if isDark, runStart == nil {
                    runStart = x
                } else if !isDark, let start = runStart {
                    path += "M\(start + 1) \(y + 1)h\(x - start)v1h-\(x - start)z"
                    runStart = nil
                }
            }
        }

        let viewSize = width + 2
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 \(viewSize) \(viewSize)\" shape-rendering=\"crispEdges\"><path fill=\"#0E0B2B\" d=\"\(path)\"/></svg>"
        return Data(svg.utf8)
    }

    private static func randomHex(bytes count: Int) -> String {
        (0 ..< count).map { _ in String(format: "%02x", UInt8.random(in: 0 ... 255)) }.joined()
    }

    private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count, !ab.isEmpty else { return false }
        var diff: UInt8 = 0
        for i in 0 ..< ab.count {
            diff |= ab[i] ^ bb[i]
        }
        return diff == 0
    }

    private static func finiteDouble(_ any: Any?) -> Double? {
        if let d = any as? Double, d.isFinite { return d }
        if let n = any as? NSNumber {
            let d = n.doubleValue
            if d.isFinite { return d }
        }
        return nil
    }
}
