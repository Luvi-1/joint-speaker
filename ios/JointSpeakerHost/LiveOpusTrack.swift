import Foundation
import libdatachannel

/// All operations on this sender run on the embedded relay's serial queue.
final class LiveOpusTrack: @unchecked Sendable {
    let session = UUID().uuidString
    private let pc: Int32
    private let track: Int32
    private let channel: Int32
    private let timestampBase = UInt32.random(in: .min ... .max)
    var selected = false
    var wantsPackets = false
    var packetsSelected = false
    var offersPackets: Bool { channel >= 0 }
    private(set) var anchor: (rtp: UInt32, captureMs: Double)?

    init?(offerPackets: Bool) {
        var config = rtcConfiguration()
        config.disableAutoNegotiation = true
        let peer = rtcCreatePeerConnection(&config)
        guard peer >= 0 else { return nil }
        let ssrc = UInt32.random(in: 1 ... .max)
        let media = """
        audio 9 UDP/TLS/RTP/SAVPF 111
        a=mid:audio
        a=sendonly
        a=rtcp-mux
        a=rtpmap:111 opus/48000/2
        a=fmtp:111 stereo=1;sprop-stereo=1
        a=ssrc:\(ssrc) cname:joint
        a=ssrc:\(ssrc) msid:live audio
        """.replacingOccurrences(of: "\n", with: "\r\n")
        let id = rtcAddTrack(peer, "m=" + media + "\r\n")
        guard id >= 0 else { rtcDeletePeerConnection(peer); return nil }
        var options = rtcDataChannelInit()
        options.negotiated = true
        options.manualStream = true
        options.stream = 0
        options.reliability.unordered = true
        options.reliability.unreliable = true
        options.reliability.maxRetransmits = 0
        let dc = offerPackets ? rtcCreateDataChannelEx(peer, "opus", &options) : -1
        var packetizer = rtcPacketizerInit()
        packetizer.ssrc = ssrc
        packetizer.payloadType = 111
        packetizer.clockRate = 48000
        packetizer.sequenceNumber = UInt16.random(in: .min ... .max)
        packetizer.timestamp = timestampBase
        let setup = "joint".withCString { name in
            packetizer.cname = name
            return rtcSetOpusPacketizer(id, &packetizer)
        }
        guard setup >= 0, rtcChainRtcpSrReporter(id) >= 0, rtcSetLocalDescription(peer, "offer") >= 0 else {
            if dc >= 0 { rtcDeleteDataChannel(dc) }
            rtcDeleteTrack(id)
            rtcDeletePeerConnection(peer)
            return nil
        }
        pc = peer
        track = id
        channel = dc
    }

    func gatheredOffer() -> String? {
        let size = rtcGetLocalDescription(pc, nil, 0)
        guard size > 0, size <= 32_768 else { return nil }
        var bytes = [CChar](repeating: 0, count: Int(size))
        guard rtcGetLocalDescription(pc, &bytes, size) > 0 else { return nil }
        let sdp = String(decoding: bytes.prefix(while: { $0 != 0 }).map(UInt8.init(bitPattern:)), as: UTF8.self)
        return sdp.contains("a=candidate:") ? sdp : nil
    }

    func answer(_ sdp: String) -> Bool {
        rtcSetRemoteDescription(pc, sdp, "answer") >= 0
    }

    func addCandidate(_ candidate: String, mid: String) {
        rtcAddRemoteCandidate(pc, candidate, mid)
    }

    func send(_ packet: Data) -> Bool {
        if wantsPackets && channel >= 0 && rtcIsOpen(channel) {
            // A late unreliable frame is less useful than the redundant copy in the next packet.
            if rtcGetBufferedAmount(channel) < 4096 {
                let sent = packet.withUnsafeBytes { raw in
                    guard let start = raw.bindMemory(to: CChar.self).baseAddress else { return false }
                    return rtcSendMessage(channel, start, Int32(raw.count)) >= 0
                }
                if packetsSelected { return sent }
            } else if packetsSelected { return false }
        } else if packetsSelected { return false }
        guard rtcIsOpen(track), packet.count >= 17, packet.first == LiveAudio.opusV2Magic else { return false }
        return packet.withUnsafeBytes { raw in
            let offset = 16 + Int(raw.loadUnaligned(fromByteOffset: 2, as: UInt16.self).bigEndian)
            guard offset < raw.count, let base = raw.baseAddress else { return false }
            let sequence = raw.loadUnaligned(fromByteOffset: 4, as: UInt32.self).bigEndian
            // Preserve missing 10 ms capture intervals in the RTP clock.
            let timestamp = timestampBase &+ (sequence &* 480)
            guard rtcSetTrackRtpTimestamp(track, timestamp) >= 0 else { return false }
            if raw[1] == 1 {
                let captureMs = Double(bitPattern: raw.loadUnaligned(fromByteOffset: 8, as: UInt64.self).bigEndian)
                if captureMs.isFinite { anchor = (timestamp, captureMs) }
            }
            return rtcSendMessage(track, base.advanced(by: offset).assumingMemoryBound(to: CChar.self), Int32(raw.count - offset)) >= 0
        }
    }

    deinit {
        if channel >= 0 { rtcDeleteDataChannel(channel) }
        rtcDeleteTrack(track)
        rtcDeletePeerConnection(pc)
    }
}
