import AVFAudio
import CryptoKit
import Foundation
import Network
import Synchronization

final class RealtimeAudio: Sendable {
    static let frameCount: AVAudioFrameCount = LiveAudio.OpusStreamEncoder.frameCount

    private struct TransportState: Sendable {
        var counter: UInt32 = 0
        var closed = false
        var failed = false
    }

    private let room: Data
    private let key = SymmetricKey(size: .bits128)
    private let encoder: LiveAudio.OpusStreamEncoder
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "com.a2zopen.jointspeaker.realtime-udp", qos: .userInteractive)
    private let state = Mutex(TransportState())

    let mediaKey: String

    init?(room: String, address: URL) {
        let normalizedRoom = room.uppercased()
        let roomBytes = Data(normalizedRoom.utf8)
        guard roomBytes.count == 4, roomBytes.allSatisfy({ $0 >= 0x41 && $0 <= 0x5A }) else { return nil }

        let rawHost = address.host(percentEncoded: false) ?? address.host
        guard let cleanHost = rawHost?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")),
            !cleanHost.isEmpty,
            let portValue = UInt16(exactly: address.port ?? (address.scheme?.lowercased() == "https" ? 443 : 80)),
            portValue > 0,
            let port = NWEndpoint.Port(rawValue: portValue),
            let encoder = LiveAudio.OpusStreamEncoder()
        else { return nil }

        self.room = roomBytes
        self.encoder = encoder
        self.mediaKey = key.withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() }

        let parameters = NWParameters.udp
        parameters.serviceClass = .interactiveVoice
        let udpConnection = NWConnection(host: NWEndpoint.Host(cleanHost), port: port, using: parameters)
        self.connection = udpConnection

        udpConnection.stateUpdateHandler = { [weak self] newState in
            self?.handleConnectionState(newState)
        }
        udpConnection.start(queue: queue)
    }

    func probe() {
        _ = sendDatagram(plaintext: Data())
    }

    func close() {
        let shouldCancel = state.withLock { state -> Bool in
            guard !state.closed else { return false }
            state.closed = true
            return true
        }
        connection.stateUpdateHandler = nil
        if shouldCancel {
            connection.cancel()
        }
    }

    func send(_ packet: LiveAudio.Packet, sequence: UInt32, clockOffset: Double? = nil) -> Bool {
        let isHealthy = state.withLock { !$0.closed && !$0.failed && $0.counter < UInt32.max }
        guard isHealthy else { return false }

        let serverTs = clockOffset.map { packet.captureMs + $0 }
        guard let opusV2 = encoder.encode(packet, sequence: sequence, serverTimestampMs: serverTs) else {
            return false
        }
        return sendDatagram(plaintext: opusV2)
    }

    private func sendDatagram(plaintext: Data) -> Bool {
        let datagram: Data? = state.withLock { state in
            guard !state.closed, !state.failed, state.counter < UInt32.max else { return nil }
            return sealDatagram(plaintext: plaintext, counter: &state.counter)
        }
        guard let datagram else { return false }
        dispatchDatagram(datagram)
        return true
    }

    private func sealDatagram(plaintext: Data, counter: inout UInt32) -> Data? {
        let packetCounter = counter
        var header = Data(capacity: 24 + plaintext.count)
        header.append(room)
        header.appendWireInteger(packetCounter)
        var nonceBytes = Data(capacity: 12)
        nonceBytes.append(header)
        nonceBytes.append(contentsOf: [0, 0, 0, 0])
        guard let nonce = try? AES.GCM.Nonce(data: nonceBytes),
            let sealed = try? AES.GCM.seal(plaintext, using: key, nonce: nonce)
        else { return nil }
        counter &+= 1
        header.append(sealed.ciphertext)
        header.append(sealed.tag)
        return header
    }

    private func dispatchDatagram(_ datagram: Data) {
        connection.send(content: datagram, completion: .contentProcessed { [weak self] error in
            guard let self, let error else { return }
            if case .posix(let code) = error, code == .ECANCELED { return }
            if case .posix(let code) = error, code == .ECONNREFUSED {
                self.state.withLock { $0.failed = true }
            }
        })
    }

    private func handleConnectionState(_ newState: NWConnection.State) {
        switch newState {
        case .failed:
            state.withLock { $0.failed = true }
        case .waiting(let error):
            if connection.currentPath?.unsatisfiedReason == .localNetworkDenied {
                state.withLock { $0.failed = true }
            } else if case .posix(let code) = error, code == .ECONNREFUSED {
                state.withLock { $0.failed = true }
            }
        case .cancelled:
            state.withLock { $0.closed = true }
        default:
            break
        }
    }
}

private extension Data {
    mutating func appendWireInteger<T: FixedWidthInteger>(_ value: T) {
        var bigEndian = value.bigEndian
        Swift.withUnsafeBytes(of: &bigEndian) { append(contentsOf: $0) }
    }
}
