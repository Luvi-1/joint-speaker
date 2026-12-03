import Foundation
import Network
import Synchronization

final class RoomSocket: Sendable {
    enum InboundMessage: Sendable {
        case text(String)
        case binary(Data)
    }

    enum SocketError: Error, Equatable, Sendable {
        case closed
        case replaced
        case partyEnded
        case localNetworkDenied
        case unreachable
        case disconnected
    }

    private struct State: Sendable {
        var started = false
        var closed = false
        var terminalError: SocketError?
        var lastActivityMs: Double = LiveAudio.monotonicMs
    }

    private final class OnceContinuation<T: Sendable>: Sendable {
        private let state: Mutex<CheckedContinuation<T, any Error>?>

        init(_ continuation: CheckedContinuation<T, any Error>) {
            self.state = Mutex(continuation)
        }

        func resume(with result: Result<T, any Error>) {
            let continuation = state.withLock { current -> CheckedContinuation<T, any Error>? in
                defer { current = nil }
                return current
            }
            continuation?.resume(with: result)
        }
    }

    private let connection: NWConnection
    private let queue = DispatchQueue(label: "com.a2zopen.jointspeaker.websocket", qos: .userInitiated)
    private let state = Mutex(State())

    var lastActivityMs: Double {
        state.withLock { $0.lastActivityMs }
    }

    var terminalError: SocketError? {
        state.withLock { $0.terminalError }
    }

    init(url: URL) {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.enableKeepalive = true
        tcp.keepaliveIdle = 10
        tcp.keepaliveInterval = 5
        tcp.keepaliveCount = 3
        tcp.connectionTimeout = 10

        let tls = url.scheme?.lowercased() == "wss" ? NWProtocolTLS.Options() : nil
        let parameters = NWParameters(tls: tls, tcp: tcp)
        parameters.serviceClass = .interactiveVoice
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = false
        webSocket.maximumMessageSize = 2 * 1024 * 1024
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        connection = NWConnection(to: .url(url), using: parameters)
    }

    func start() {
        let shouldStart = state.withLock { state -> Bool in
            guard !state.started, !state.closed else { return false }
            state.started = true
            state.lastActivityMs = LiveAudio.monotonicMs
            return true
        }
        guard shouldStart else { return }

        connection.stateUpdateHandler = { [weak self] newState in
            self?.handleConnectionState(newState)
        }
        connection.start(queue: queue)
    }

    func close() {
        let shouldCancel = state.withLock { state -> Bool in
            guard !state.closed else { return false }
            state.closed = true
            if state.terminalError == nil {
                state.terminalError = .closed
            }
            return state.started
        }
        connection.stateUpdateHandler = nil
        if shouldCancel {
            connection.cancel()
        }
    }

    func send(_ data: Data, binary: Bool) async throws {
        try await send(data, opcode: binary ? .binary : .text)
    }

    private func send(_ data: Data, opcode: NWProtocolWebSocket.Opcode) async throws {
        try Task.checkCancellation()
        if let error = state.withLock({ state -> SocketError? in
            if let terminal = state.terminalError { return terminal }
            if state.closed || !state.started { return .closed }
            return nil
        }) {
            throw error
        }

        let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
        let context = NWConnection.ContentContext(identifier: "room-message", metadata: [metadata])
        let gate = Mutex<OnceContinuation<Void>?>(nil)

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let once = OnceContinuation(continuation)
                let cancelled = gate.withLock { slot -> Bool in
                    if Task.isCancelled { return true }
                    slot = once
                    return false
                }
                if cancelled {
                    once.resume(with: .failure(CancellationError()))
                    return
                }
                connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
                    if let error {
                        let mapped = self?.mappedError(from: error) ?? .disconnected
                        once.resume(with: .failure(mapped))
                    } else {
                        once.resume(with: .success(()))
                    }
                })
            }
        } onCancel: {
            let once = gate.withLock { slot -> OnceContinuation<Void>? in
                defer { slot = nil }
                return slot
            }
            once?.resume(with: .failure(CancellationError()))
        }
    }

    func receive() async throws -> InboundMessage {
        while !Task.isCancelled {
            let (opcode, payload) = try await receiveFrame()
            noteActivity()
            switch opcode {
            case .text:
                return .text(String(decoding: payload, as: UTF8.self))
            case .binary:
                return .binary(payload)
            case .ping:
                sendPong(payload)
            default:
                continue
            }
        }
        throw CancellationError()
    }

    func receiveText() async throws -> String? {
        while !Task.isCancelled {
            switch try await receive() {
            case .text(let string):
                return string
            case .binary:
                continue
            }
        }
        throw CancellationError()
    }

    private func sendPong(_ payload: Data) {
        let canSend = state.withLock { !$0.closed && $0.started && $0.terminalError == nil }
        guard canSend else { return }
        let metadata = NWProtocolWebSocket.Metadata(opcode: .pong)
        let context = NWConnection.ContentContext(identifier: "room-pong", metadata: [metadata])
        connection.send(content: payload, contentContext: context, isComplete: true, completion: .idempotent)
    }

    private func receiveFrame() async throws -> (NWProtocolWebSocket.Opcode, Data) {
        try Task.checkCancellation()
        if let error = state.withLock({ state -> SocketError? in
            if let terminal = state.terminalError { return terminal }
            if state.closed || !state.started { return .closed }
            return nil
        }) {
            throw error
        }

        let gate = Mutex<OnceContinuation<(NWProtocolWebSocket.Opcode, Data)>?>(nil)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let once = OnceContinuation(continuation)
                let cancelled = gate.withLock { slot -> Bool in
                    if Task.isCancelled { return true }
                    slot = once
                    return false
                }
                if cancelled {
                    once.resume(with: .failure(CancellationError()))
                    return
                }
                connection.receiveMessage { [weak self] data, context, _, error in
                    if let error {
                        let mapped = self?.mappedError(from: error) ?? .disconnected
                        once.resume(with: .failure(mapped))
                        return
                    }
                    guard let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                            as? NWProtocolWebSocket.Metadata else {
                        let terminal = self?.terminalError ?? .disconnected
                        once.resume(with: .failure(terminal))
                        return
                    }
                    if metadata.opcode == .close {
                        let closeError = Self.error(for: metadata.closeCode)
                        self?.recordTerminalError(closeError, cancel: false)
                        once.resume(with: .failure(closeError))
                        return
                    }
                    once.resume(with: .success((metadata.opcode, data ?? Data())))
                }
            }
        } onCancel: {
            let once = gate.withLock { slot -> OnceContinuation<(NWProtocolWebSocket.Opcode, Data)>? in
                defer { slot = nil }
                return slot
            }
            once?.resume(with: .failure(CancellationError()))
        }
    }

    private func noteActivity() {
        let now = LiveAudio.monotonicMs
        state.withLock { $0.lastActivityMs = now }
    }

    private func handleConnectionState(_ newState: NWConnection.State) {
        switch newState {
        case .ready:
            noteActivity()
        case .waiting(let nwError):
            if connection.currentPath?.unsatisfiedReason == .localNetworkDenied {
                recordTerminalError(.localNetworkDenied, cancel: true)
                return
            }
            switch nwError {
            case .posix(let code) where code == .ECONNREFUSED || code == .ETIMEDOUT || code == .ECONNRESET:
                recordTerminalError(.unreachable, cancel: true)
            case .dns, .tls:
                recordTerminalError(.unreachable, cancel: true)
            default:
                break
            }
        case .failed(let nwError):
            let reason: SocketError = connection.currentPath?.unsatisfiedReason == .localNetworkDenied
                ? .localNetworkDenied
                : Self.classify(nwError, fallback: .unreachable)
            recordTerminalError(reason, cancel: true)
        case .cancelled:
            state.withLock { state in
                state.closed = true
                if state.terminalError == nil {
                    state.terminalError = .closed
                }
            }
        default:
            break
        }
    }

    private func recordTerminalError(_ error: SocketError, cancel: Bool) {
        let shouldCancel = state.withLock { state -> Bool in
            if state.terminalError == nil {
                state.terminalError = error
            }
            guard cancel, !state.closed else { return false }
            state.closed = true
            return state.started
        }
        if shouldCancel {
            connection.cancel()
        }
    }

    private func mappedError(from error: NWError) -> SocketError {
        if let existing = terminalError {
            return existing
        }
        if connection.currentPath?.unsatisfiedReason == .localNetworkDenied {
            return .localNetworkDenied
        }
        return Self.classify(error, fallback: .disconnected)
    }

    private static func classify(_ error: NWError, fallback: SocketError) -> SocketError {
        switch error {
        case .posix(let code) where code == .ECANCELED:
            return .closed
        case .posix(let code) where code == .ECONNREFUSED || code == .EHOSTUNREACH || code == .ENETUNREACH || code == .ETIMEDOUT:
            return .unreachable
        case .dns, .tls:
            return .unreachable
        default:
            return fallback
        }
    }

    private static func error(for closeCode: NWProtocolWebSocket.CloseCode) -> SocketError {
        switch closeCode {
        case .privateCode(4000):
            return .replaced
        case .privateCode(4001):
            return .partyEnded
        case .protocolCode(.normalClosure), .protocolCode(.goingAway):
            return .closed
        default:
            return .disconnected
        }
    }
}
