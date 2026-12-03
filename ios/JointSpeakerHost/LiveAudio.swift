import AVFAudio
import AudioToolbox
import CoreMedia
import Darwin
import Foundation
import Synchronization

struct LiveAudio {
    static let opusV2Magic: UInt8 = 0x02
    static let opusV2HeaderBytes = 16
    static let maxOpusPayloadBytes = 1160
    static let maxCaptureAgeMs: Double = 180

    static var monotonicMs: Double { CMClockGetHostTimeClock().time.seconds * 1_000 }

    /// Monotonic clock that continues advancing while iOS is asleep, used to detect sleep/wake jumps.
    static var continuousMs: Double { Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1_000_000 }

    struct OpusWirePacket: Sendable, Equatable {
        let sequence: UInt32
        let serverTimestampMs: Double?
        let redundantOpus: Data
        let primaryOpus: Data

        func encodeV2() -> Data {
            let redLen = min(Int(UInt16.max), redundantOpus.count)
            let hasTs = serverTimestampMs?.isFinite == true
            let tsBits: UInt64 = hasTs ? serverTimestampMs!.bitPattern : 0
            var bytes = Data(capacity: LiveAudio.opusV2HeaderBytes + redLen + primaryOpus.count)
            bytes.append(LiveAudio.opusV2Magic)
            bytes.append(hasTs ? 0x01 : 0x00)
            bytes.appendBigEndian(UInt16(redLen))
            bytes.appendBigEndian(sequence)
            bytes.appendBigEndian(tsBits)
            if redLen > 0 {
                bytes.append(redundantOpus.prefix(redLen))
            }
            bytes.append(primaryOpus)
            return bytes
        }

        static func decode(_ data: Data) -> OpusWirePacket? {
            let count = data.count
            guard count >= 7 else { return nil }
            let start = data.startIndex

            // Exact Opus v2 discriminator from locked wire spec:
            // buf[0] === 2 && (buf[1] === 0 || buf[1] === 1) && buf.byteLength >= 17 &&
            // 16 + u16be(2) < buf.byteLength && (buf[1] === 0 || Number.isFinite(f64be(8)))
            if count >= 17, data[start] == LiveAudio.opusV2Magic {
                let flags = data[start + 1]
                if flags == 0 || flags == 1 {
                    let redLen = Int(data.readBigEndianUInt16(at: 2))
                    if 16 + redLen < count {
                        let tsBits = data.readBigEndianUInt64(at: 8)
                        let ts = Double(bitPattern: tsBits)
                        if flags == 0 || ts.isFinite {
                            let seq = data.readBigEndianUInt32(at: 4)
                            let redStart = start + 16
                            let primaryStart = redStart + redLen
                            return OpusWirePacket(
                                sequence: seq,
                                serverTimestampMs: flags == 1 ? ts : nil,
                                redundantOpus: redLen > 0 ? Data(data[redStart ..< primaryStart]) : Data(),
                                primaryOpus: Data(data[primaryStart ..< (start + count)])
                            )
                        }
                    }
                }
            }

            // Legacy 6-byte Opus v1 fallback: [seq(u32be), redundantLen(u16be), red..., primary...]
            let seq = data.readBigEndianUInt32(at: 0)
            let redLen = Int(data.readBigEndianUInt16(at: 4))
            guard 6 + redLen < count else { return nil }
            let redStart = start + 6
            let primaryStart = redStart + redLen
            return OpusWirePacket(
                sequence: seq,
                serverTimestampMs: nil,
                redundantOpus: redLen > 0 ? Data(data[redStart ..< primaryStart]) : Data(),
                primaryOpus: Data(data[primaryStart ..< (start + count)])
            )
        }
    }

    /// Thread-safe 10 ms 48 kHz Stereo Opus + RED v2 frame encoder shared by Direct Host & External Relay modes.
    final class OpusStreamEncoder: Sendable {
        static let frameCount: AVAudioFrameCount = 480

        private final class State: @unchecked Sendable {
            let converter: AVAudioConverter
            let input: AVAudioPCMBuffer
            let output: AVAudioCompressedBuffer
            var previousFrame: (sequence: UInt32, bytes: Data)?
            var resampleTail: (left: Int16, right: Int16, nextSequence: UInt32, sampleRate: UInt32, channels: Int)?

            init(converter: AVAudioConverter, input: AVAudioPCMBuffer, output: AVAudioCompressedBuffer) {
                self.converter = converter
                self.input = input
                self.output = output
            }
        }

        private let state: Mutex<State>

        init?() {
            guard let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48_000, channels: 2, interleaved: true),
                let input = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: Self.frameCount)
            else { return nil }

            var description = AudioStreamBasicDescription(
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
            guard let opus = AVAudioFormat(streamDescription: &description),
                let converter = AVAudioConverter(from: pcm, to: opus)
            else { return nil }

            converter.primeMethod = .none
            converter.bitRate = 96_000
            let output = AVAudioCompressedBuffer(
                format: opus,
                packetCapacity: 1,
                maximumPacketSize: max(1200, converter.maximumOutputPacketSize)
            )
            self.state = Mutex(State(converter: converter, input: input, output: output))
        }

        func encode(_ packet: Packet, sequence: UInt32, serverTimestampMs: Double?) -> Data? {
            guard (1 ... 2).contains(packet.channels),
                (8_000 ... 192_000).contains(packet.sampleRate),
                packet.frames > 0,
                packet.pcm.count == packet.frames * packet.channels
            else { return nil }

            return state.withLock { state in
                guard let destination = state.input.int16ChannelData?[0] else { return nil }
                Self.fillStereo48kInput(
                    destination: destination,
                    packet: packet,
                    sequence: sequence,
                    tail: &state.resampleTail
                )
                state.input.frameLength = Self.frameCount
                state.output.packetCount = 0
                state.output.byteLength = 0

                let inputBuffer = state.input
                var fedInput = false
                var error: NSError?
                let status = state.converter.convert(to: state.output, error: &error) { _, inputStatus in
                    if fedInput {
                        inputStatus.pointee = .noDataNow
                        return nil
                    }
                    fedInput = true
                    inputStatus.pointee = .haveData
                    return inputBuffer
                }
                guard status == .haveData, error == nil,
                    state.output.packetCount == 1,
                    state.output.byteLength > 0,
                    state.output.byteLength <= LiveAudio.maxOpusPayloadBytes
                else { return nil }

                let encoded = Data(bytes: state.output.data, count: Int(state.output.byteLength))
                var redundantFrame = Data()
                if let previous = state.previousFrame,
                    previous.sequence &+ 1 == sequence,
                    previous.bytes.count + encoded.count <= LiveAudio.maxOpusPayloadBytes
                {
                    redundantFrame = previous.bytes
                }
                state.previousFrame = (sequence, encoded)

                return OpusWirePacket(
                    sequence: sequence,
                    serverTimestampMs: serverTimestampMs,
                    redundantOpus: redundantFrame,
                    primaryOpus: encoded
                ).encodeV2()
            }
        }

        private static func fillStereo48kInput(
            destination: UnsafeMutablePointer<Int16>,
            packet: Packet,
            sequence: UInt32,
            tail: inout (left: Int16, right: Int16, nextSequence: UInt32, sampleRate: UInt32, channels: Int)?
        ) {
            let targetFrames = Int(frameCount)
            let sourceFrames = packet.frames
            let channels = packet.channels

            packet.pcm.withUnsafeBufferPointer { source in
                guard let base = source.baseAddress else { return }

                if sourceFrames == targetFrames && channels == 2 {
                    destination.update(from: base, count: targetFrames * 2)
                    tail = (base[(sourceFrames - 1) * 2], base[(sourceFrames - 1) * 2 + 1], sequence &+ 1, packet.sampleRate, channels)
                    return
                }

                if sourceFrames == targetFrames && channels == 1 {
                    for i in 0 ..< targetFrames {
                        let sample = base[i]
                        destination[i * 2] = sample
                        destination[i * 2 + 1] = sample
                    }
                    let last = base[sourceFrames - 1]
                    tail = (last, last, sequence &+ 1, packet.sampleRate, channels)
                    return
                }

                let firstLeft = base[0]
                let firstRight = channels == 2 ? base[1] : firstLeft
                let prevLeft: Int16
                let prevRight: Int16
                if let existing = tail,
                    existing.nextSequence == sequence,
                    existing.sampleRate == packet.sampleRate,
                    existing.channels == channels
                {
                    prevLeft = existing.left
                    prevRight = existing.right
                } else {
                    prevLeft = firstLeft
                    prevRight = firstRight
                }

                @inline(__always)
                func sampleAt(_ index: Int) -> (Double, Double) {
                    if index <= 0 {
                        return (Double(prevLeft), Double(prevRight))
                    }
                    let clamped = min(sourceFrames - 1, index - 1)
                    if channels == 2 {
                        return (Double(base[clamped * 2]), Double(base[clamped * 2 + 1]))
                    } else {
                        let value = Double(base[clamped])
                        return (value, value)
                    }
                }

                let ratio = Double(sourceFrames) / Double(targetFrames)
                for outFrame in 0 ..< targetFrames {
                    let position = Double(outFrame + 1) * ratio
                    let index0 = Int(position.rounded(.down))
                    let fraction = position - Double(index0)
                    let (l0, r0) = sampleAt(index0)
                    let (l1, r1) = sampleAt(min(sourceFrames, index0 + 1))
                    let left = l0 + (l1 - l0) * fraction
                    let right = r0 + (r1 - r0) * fraction
                    destination[outFrame * 2] = Int16(max(-32_768.0, min(32_767.0, left.rounded())))
                    destination[outFrame * 2 + 1] = Int16(max(-32_768.0, min(32_767.0, right.rounded())))
                }

                let lastLeft = channels == 2 ? base[(sourceFrames - 1) * 2] : base[sourceFrames - 1]
                let lastRight = channels == 2 ? base[(sourceFrames - 1) * 2 + 1] : lastLeft
                tail = (lastLeft, lastRight, sequence &+ 1, packet.sampleRate, channels)
            }
        }
    }

    struct Packet: Sendable, Equatable {
        let captureMs: Double
        let sampleRate: UInt32
        let channels: Int
        let pcm: [Int16]

        var frames: Int { channels > 0 ? pcm.count / channels : 0 }

        var isAudible: Bool { pcm.contains { $0 > 32 || $0 < -32 } }

        // Same little-endian header and PCM layout as public/audio.js.
        func encode(sequence: UInt32, clockOffset: Double, senderAgeMs: Double) -> Data {
            let validChannels = max(1, min(2, channels))
            let frameCount = UInt32(max(0, pcm.count / validChannels))
            let sampleCount = Int(frameCount) * validChannels
            let clampedAge: UInt16 = senderAgeMs.isFinite
                ? UInt16(min(65_535, max(0, (senderAgeMs * 10).rounded())))
                : 0
            let rawTimestamp = captureMs + clockOffset
            let serverTimestamp = rawTimestamp.isFinite ? rawTimestamp : 0

            var bytes = Data(capacity: 24 + sampleCount * 2)
            bytes.append(contentsOf: [1, UInt8(validChannels)])
            // The reserved field carries sender age in tenths of a millisecond for timing tests.
            bytes.appendLittleEndian(clampedAge)
            bytes.appendLittleEndian(sampleRate)
            bytes.appendLittleEndian(sequence)
            bytes.appendLittleEndian(frameCount)
            bytes.appendLittleEndian(serverTimestamp.bitPattern)
            pcm.prefix(sampleCount).withUnsafeBufferPointer { buffer in
                for sample in buffer {
                    bytes.appendLittleEndian(sample)
                }
            }
            return bytes
        }
    }

    static func read(_ sample: CMSampleBuffer, captureClock: CMClock?) -> Packet? {
        guard sample.isValid, CMSampleBufferDataIsReady(sample), sample.numSamples > 0,
            let description = sample.formatDescription?.audioStreamBasicDescription,
            description.mFormatID == kAudioFormatLinearPCM
        else { return nil }

        let rate = description.mSampleRate
        let sourceChannels = Int(description.mChannelsPerFrame)
        guard rate.isFinite, (8_000 ... 192_000).contains(rate), sourceChannels >= 1 else { return nil }

        let roundedRate = UInt32(rate.rounded())
        guard roundedRate >= 8_000 else { return nil }

        let flags = description.mFormatFlags
        let isFloat = (flags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (flags & kAudioFormatFlagIsSignedInteger) != 0
        let isBigEndian = (flags & kAudioFormatFlagIsBigEndian) != 0
        let isNonInterleaved = (flags & kAudioFormatFlagIsNonInterleaved) != 0
        let isPacked = (flags & kAudioFormatFlagIsPacked) != 0
        let isAlignedHigh = (flags & kAudioFormatFlagIsAlignedHigh) != 0
        let bitsPerChannel = Int(description.mBitsPerChannel)

        let outChannels = min(2, sourceChannels)
        let callbackMs = monotonicMs
        let pts = sample.presentationTimeStamp
        let hostPts = captureClock?.convertTime(pts, to: CMClockGetHostTimeClock()) ?? pts
        let ptsMs = hostPts.isNumeric ? hostPts.seconds * 1_000 : .nan
        let bufferDurationMs = Double(sample.numSamples) * 1_000 / rate
        // A late callback must keep its capture timestamp. Discard a buffer only
        // when even its newest samples have passed the send age limit.
        if ptsMs.isFinite, callbackMs - ptsMs - bufferDurationMs >= maxCaptureAgeMs {
            return nil
        }

        return try? sample.withAudioBufferList { list, _ -> Packet? in
            guard let decoded = decodePCM(
                list: list,
                requestedFrames: sample.numSamples,
                sourceChannels: sourceChannels,
                outChannels: outChannels,
                bytesPerFrame: Int(description.mBytesPerFrame),
                bitsPerChannel: bitsPerChannel,
                isFloat: isFloat,
                isSignedInt: isSignedInt,
                isBigEndian: isBigEndian,
                isNonInterleaved: isNonInterleaved,
                isPacked: isPacked,
                isAlignedHigh: isAlignedHigh
            ), decoded.frames > 0 else { return nil }

            let expectedMs = callbackMs - Double(decoded.frames) * 1_000 / rate
            let firstFrameMs = ptsMs.isFinite ? ptsMs : expectedMs
            return Packet(
                captureMs: firstFrameMs,
                sampleRate: roundedRate,
                channels: outChannels,
                pcm: decoded.samples
            )
        }
    }

    private static func decodePCM(
        list: UnsafeMutableAudioBufferListPointer,
        requestedFrames: Int,
        sourceChannels: Int,
        outChannels: Int,
        bytesPerFrame: Int,
        bitsPerChannel: Int,
        isFloat: Bool,
        isSignedInt: Bool,
        isBigEndian: Bool,
        isNonInterleaved: Bool,
        isPacked: Bool,
        isAlignedHigh: Bool
    ) -> (frames: Int, samples: [Int16])? {
        let storageBytesPerSample: Int
        if isFloat {
            guard bitsPerChannel == 32 || bitsPerChannel == 64 else { return nil }
            storageBytesPerSample = bitsPerChannel / 8
        } else {
            switch bitsPerChannel {
            case 8:
                storageBytesPerSample = 1
            case 16:
                guard isSignedInt else { return nil }
                storageBytesPerSample = 2
            case 24:
                guard isSignedInt else { return nil }
                storageBytesPerSample = isPacked ? 3 : 4
            case 32:
                guard isSignedInt else { return nil }
                storageBytesPerSample = 4
            default:
                return nil
            }
        }

        if isNonInterleaved {
            guard list.count >= outChannels else { return nil }
            let strideBytes = bytesPerFrame >= storageBytesPerSample ? bytesPerFrame : storageBytesPerSample
            var frames = requestedFrames
            for ch in 0 ..< outChannels {
                let buf = list[ch]
                guard buf.mData != nil, buf.mDataByteSize > 0 else { return nil }
                frames = min(frames, Int(buf.mDataByteSize) / strideBytes)
            }
            guard frames > 0 else { return nil }

            var samples = [Int16]()
            samples.reserveCapacity(frames * outChannels)
            for frame in 0 ..< frames {
                let byteOffset = frame * strideBytes
                for ch in 0 ..< outChannels {
                    guard let raw = list[ch].mData else { return nil }
                    let normalized = readNormalizedSample(
                        from: UnsafeRawPointer(raw),
                        byteOffset: byteOffset,
                        bitsPerChannel: bitsPerChannel,
                        storageBytes: storageBytesPerSample,
                        isFloat: isFloat,
                        isSignedInt: isSignedInt,
                        isBigEndian: isBigEndian,
                        isAlignedHigh: isAlignedHigh
                    )
                    samples.append(scaleWithHeadroom(normalized))
                }
            }
            return (frames, samples)
        } else {
            guard let first = list.first, let rawData = first.mData, first.mDataByteSize > 0 else { return nil }
            let minFrameBytes = sourceChannels * storageBytesPerSample
            let frameStrideBytes = bytesPerFrame >= minFrameBytes ? bytesPerFrame : minFrameBytes
            guard frameStrideBytes > 0 else { return nil }
            let frames = min(requestedFrames, Int(first.mDataByteSize) / frameStrideBytes)
            guard frames > 0 else { return nil }

            let raw = UnsafeRawPointer(rawData)
            var samples = [Int16]()
            samples.reserveCapacity(frames * outChannels)
            for frame in 0 ..< frames {
                let frameBase = frame * frameStrideBytes
                for ch in 0 ..< outChannels {
                    let normalized = readNormalizedSample(
                        from: raw,
                        byteOffset: frameBase + ch * storageBytesPerSample,
                        bitsPerChannel: bitsPerChannel,
                        storageBytes: storageBytesPerSample,
                        isFloat: isFloat,
                        isSignedInt: isSignedInt,
                        isBigEndian: isBigEndian,
                        isAlignedHigh: isAlignedHigh
                    )
                    samples.append(scaleWithHeadroom(normalized))
                }
            }
            return (frames, samples)
        }
    }

    @inline(__always)
    private static func readNormalizedSample(
        from base: UnsafeRawPointer,
        byteOffset: Int,
        bitsPerChannel: Int,
        storageBytes: Int,
        isFloat: Bool,
        isSignedInt: Bool,
        isBigEndian: Bool,
        isAlignedHigh: Bool
    ) -> Double {
        if isFloat {
            if bitsPerChannel == 32 {
                let bits = base.loadUnaligned(fromByteOffset: byteOffset, as: UInt32.self)
                let hostBits = isBigEndian ? UInt32(bigEndian: bits) : UInt32(littleEndian: bits)
                let value = Double(Float(bitPattern: hostBits))
                return value.isFinite ? value : 0
            } else {
                let bits = base.loadUnaligned(fromByteOffset: byteOffset, as: UInt64.self)
                let hostBits = isBigEndian ? UInt64(bigEndian: bits) : UInt64(littleEndian: bits)
                let value = Double(bitPattern: hostBits)
                return value.isFinite ? value : 0
            }
        }

        switch (bitsPerChannel, storageBytes) {
        case (16, 2):
            let raw = base.loadUnaligned(fromByteOffset: byteOffset, as: Int16.self)
            let value = isBigEndian ? Int16(bigEndian: raw) : Int16(littleEndian: raw)
            return Double(value) / 32_768.0
        case (32, 4):
            let raw = base.loadUnaligned(fromByteOffset: byteOffset, as: Int32.self)
            let value = isBigEndian ? Int32(bigEndian: raw) : Int32(littleEndian: raw)
            return Double(value) / 2_147_483_648.0
        case (24, 3):
            let b0 = Int32(base.load(fromByteOffset: byteOffset, as: UInt8.self))
            let b1 = Int32(base.load(fromByteOffset: byteOffset + 1, as: UInt8.self))
            let b2 = Int32(base.load(fromByteOffset: byteOffset + 2, as: UInt8.self))
            let packed = isBigEndian ? ((b0 << 16) | (b1 << 8) | b2) : (b0 | (b1 << 8) | (b2 << 16))
            let signed = (packed & 0x80_0000) != 0 ? (packed | ~0xFF_FFFF) : packed
            return Double(signed) / 8_388_608.0
        case (24, 4):
            let raw = base.loadUnaligned(fromByteOffset: byteOffset, as: Int32.self)
            let host = isBigEndian ? Int32(bigEndian: raw) : Int32(littleEndian: raw)
            if isAlignedHigh {
                return Double(host >> 8) / 8_388_608.0
            } else {
                let low = host & 0xFF_FFFF
                let signed = (low & 0x80_0000) != 0 ? (low | ~0xFF_FFFF) : low
                return Double(signed) / 8_388_608.0
            }
        case (8, 1):
            if isSignedInt {
                let value = base.load(fromByteOffset: byteOffset, as: Int8.self)
                return Double(value) / 128.0
            } else {
                let value = base.load(fromByteOffset: byteOffset, as: UInt8.self)
                return (Double(value) - 128.0) / 128.0
            }
        default:
            return 0
        }
    }

    @inline(__always)
    private static func scaleWithHeadroom(_ sample: Double) -> Int16 {
        guard sample.isFinite else { return 0 }
        let clamped = max(-1.0, min(1.0, sample * 0.85))
        let scaled = clamped < 0 ? (clamped * 32_768.0) : (clamped * 32_767.0)
        return Int16(max(-32_768.0, min(32_767.0, scaled.rounded())))
    }

    struct Packetizer: Sendable {
        private var pending: [Int16] = []
        private var nextMs: Double?
        private var discontinuitySkip: UInt32 = 0
        private var sampleRate: UInt32 = 0
        private var channels = 0

        mutating func append(_ capture: Packet, emit: (Packet) -> Void) {
            append(capture) { packet, _ in emit(packet) }
        }

        mutating func append(_ capture: Packet, emit: (_ packet: Packet, _ skippedFrames: UInt32) -> Void) {
            guard capture.sampleRate >= 8_000, (1 ... 2).contains(capture.channels),
                capture.captureMs.isFinite
            else { return }

            let alignedCount = (capture.pcm.count / capture.channels) * capture.channels
            guard alignedCount > 0 else { return }

            let frameMs = 1_000 / Double(capture.sampleRate)

            if capture.sampleRate != sampleRate || capture.channels != channels {
                let hadPreviousStream = sampleRate != 0
                sampleRate = capture.sampleRate
                channels = capture.channels
                pending.removeAll(keepingCapacity: true)
                nextMs = nil
                if hadPreviousStream {
                    discontinuitySkip &+= 25
                }
            }

            var packetMs = nextMs ?? capture.captureMs
            if let nextMs {
                let expected = nextMs + Double(pending.count / channels) * frameMs
                let difference = capture.captureMs - expected
                if abs(difference) > 120 {
                    pending.removeAll(keepingCapacity: true)
                    packetMs = capture.captureMs
                    discontinuitySkip &+= UInt32(min(60_000, max(25, Int((abs(difference) / 10).rounded()))))
                } else {
                    packetMs += min(0.1, max(-0.1, difference * 0.02))
                }
            }

            if alignedCount == capture.pcm.count {
                pending.append(contentsOf: capture.pcm)
            } else {
                pending.append(contentsOf: capture.pcm.prefix(alignedCount))
            }

            let frames = max(1, Int((Double(sampleRate) / 100.0).rounded()))
            let size = frames * channels
            var consumed = 0
            while pending.count - consumed >= size {
                let end = consumed + size
                emit(
                    Packet(
                        captureMs: packetMs,
                        sampleRate: sampleRate,
                        channels: channels,
                        pcm: Array(pending[consumed ..< end])
                    ),
                    discontinuitySkip
                )
                discontinuitySkip = 0
                consumed = end
                packetMs += Double(frames) * frameMs
            }
            if consumed == pending.count {
                pending.removeAll(keepingCapacity: true)
            } else if consumed > 0 {
                pending.removeFirst(consumed)
            }
            nextMs = packetMs
        }
    }
}

private extension Data {
    mutating func appendLittleEndian<T: FixedWidthInteger>(_ value: T) {
        var wireValue = value.littleEndian
        Swift.withUnsafeBytes(of: &wireValue) { append(contentsOf: $0) }
    }

    mutating func appendBigEndian<T: FixedWidthInteger>(_ value: T) {
        var wireValue = value.bigEndian
        Swift.withUnsafeBytes(of: &wireValue) { append(contentsOf: $0) }
    }

    func readBigEndianUInt16(at offset: Int) -> UInt16 {
        let base = startIndex + offset
        return (UInt16(self[base]) << 8) | UInt16(self[base + 1])
    }

    func readBigEndianUInt32(at offset: Int) -> UInt32 {
        let base = startIndex + offset
        return (UInt32(self[base]) << 24)
            | (UInt32(self[base + 1]) << 16)
            | (UInt32(self[base + 2]) << 8)
            | UInt32(self[base + 3])
    }

    func readBigEndianUInt64(at offset: Int) -> UInt64 {
        let hi = UInt64(readBigEndianUInt32(at: offset))
        let lo = UInt64(readBigEndianUInt32(at: offset + 4))
        return (hi << 32) | lo
    }
}
