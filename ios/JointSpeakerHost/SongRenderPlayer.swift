import AVFAudio
import CoreMedia
import Foundation
import Synchronization

// MARK: - High-Precision NTP Clock Synchronizer

struct SyncClock: Sendable {
    struct Sample: Sendable {
        let received: Double
        let rtt: Double
        let offset: Double
    }

    private(set) var samples: [Sample] = []
    private(set) var offset: Double?
    private(set) var minRtt: Double?
    private var anchor: Sample?
    private var offsetRtt: Double = .infinity
    private var lastAt: Double?
    private var stepSynced = false

    var isSynced: Bool {
        offset != nil && (samples.count >= 3 || (stepSynced && !samples.isEmpty))
    }

    mutating func reset() {
        samples.removeAll(keepingCapacity: true)
        offset = nil
        minRtt = nil
        anchor = nil
        offsetRtt = .infinity
        lastAt = nil
        stepSynced = false
    }

    mutating func addSample(t0: Double, serverTs: Double, received: Double) {
        guard t0.isFinite, serverTs.isFinite, received.isFinite else { return }
        let rtt = received - t0
        guard rtt >= 0, rtt < 5_000 else { return }
        let off = serverTs - (t0 + received) / 2.0
        let sample = Sample(received: received, rtt: rtt, offset: off)

        // Causality-interval step check: without a sleep/wake or server clock jump,
        // true offset lies inside [off - rtt/2, off + rtt/2] plus crystal skew margin.
        if let anc = anchor {
            let dt = received - anc.received
            let causalBound = rtt / 2.0 + anc.rtt / 2.0 + 15.0 + max(0.0, dt) * 0.00025
            if dt < 0 || abs(off - anc.offset) > causalBound {
                if isSynced { stepSynced = true }
                samples = [sample]
                anchor = sample
                offset = off
                minRtt = rtt
                offsetRtt = rtt
                lastAt = received
                return
            }
        }

        let cutoff = received - 40_000.0
        samples.append(sample)
        samples.removeAll { $0.received < cutoff }
        if samples.count > 40 {
            samples.removeFirst(samples.count - 40)
        }
        if samples.count >= 3 {
            stepSynced = false
        }

        let sorted = samples.sorted { $0.rtt < $1.rtt }
        guard let fastest = sorted.first else { return }
        let fastestRtt = fastest.rtt
        anchor = fastest
        minRtt = fastestRtt

        // Reject high-RTT Wi-Fi queuing spikes even within the best quarter
        let rttCap = max(fastestRtt * 2.5, fastestRtt + 8.0)
        let quarter = max(1, (sorted.count + 3) / 4)
        let candidates = sorted.prefix(quarter).filter { $0.rtt <= rttCap }
        let best = candidates.isEmpty ? [fastest] : candidates

        var weightSum = 0.0
        var weightedOff = 0.0
        var weightedRtt = 0.0
        for s in best {
            let w = 1.0 / (s.rtt + 2.0)
            weightSum += w
            weightedOff += s.offset * w
            weightedRtt += s.rtt * w
        }
        let est = weightedOff / weightSum
        let bestRtt = weightedRtt / weightSum

        let dtSec = lastAt.map { max(0.0, (received - $0) / 1_000.0) } ?? 0.0
        lastAt = received

        if let current = offset {
            let agedRtt = offsetRtt + dtSec * 0.5
            if samples.count <= 6 || bestRtt < agedRtt * 0.5 {
                // Snap cleanly during cold-start burst or when Wi-Fi wakes from PSM to a >2x faster RTT
                if bestRtt <= agedRtt {
                    offset = est
                    offsetRtt = bestRtt
                } else {
                    let w = agedRtt / (agedRtt + max(1.0, bestRtt))
                    offset = current + (est - current) * w
                    offsetRtt = bestRtt
                }
            } else {
                let quality = max(0.08, min(1.0, agedRtt / max(1.0, bestRtt)))
                let alpha = 0.25 * quality
                offset = current + (est - current) * alpha
                offsetRtt = agedRtt * (1.0 - alpha) + bestRtt * alpha
            }
        } else {
            offset = est
            offsetRtt = bestRtt
        }
    }
}

// MARK: - Sample-Locked Closed-Loop Song Renderer (48 kHz Stereo)

final class SongRenderPlayer: Sendable {
    static let sampleRate: Double = 48_000
    private static let fadeFrames = 144 // 3 ms click-free crossfade
    private static let maxDecodedFrames = 48_000 * 60 * 25 // 25 minutes safety cap

    struct Schedule: Sendable, Equatable {
        var playing: Bool = false
        var startAtServerMs: Double = 0
        var offsetSeconds: Double = 0
        var pauseAtServerMs: Double = 0
    }

    enum LoadError: Error {
        case unreadable
        case emptyTrack
        case trackTooLong
    }

    final class DecodedTrack: @unchecked Sendable {
        let samples: UnsafeMutablePointer<Int16>
        let frameCount: Int
        let allocatedSamples: Int

        init(samples: UnsafeMutablePointer<Int16>, frameCount: Int, allocatedSamples: Int) {
            self.samples = samples
            self.frameCount = frameCount
            self.allocatedSamples = allocatedSamples
        }

        deinit {
            samples.deinitialize(count: allocatedSamples)
            samples.deallocate()
        }
    }

    private struct State: @unchecked Sendable {
        var track: DecodedTrack?
        var schedule = Schedule()
        var clockOffsetMs: Double = 0
        var hasClockOffset: Bool = false
        var nudgeMs: Double = 0
        var outputLatencyMs: Double = 15.0
        var muted = false
        var volume: Float = 1.0

        var playheadFrame: Double = .nan
        var driftEmaMs: Double = 0
        var fadeRemaining: Int = 0
        var fadeTotal: Int = SongRenderPlayer.fadeFrames
        var lastLeft: Float = 0
        var lastRight: Float = 0
        var reachedEnd = false
    }

    private let state = Mutex(State())

    init() {}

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

    func loadTrack(from fileURL: URL) async throws -> Double {
        let decoded = try await Task.detached(priority: .userInitiated) {
            try Self.decodeFileToStereo48k(url: fileURL)
        }.value

        var oldTrack: DecodedTrack?
        state.withLock { st in
            oldTrack = st.track
            st.track = decoded
            st.playheadFrame = .nan
            st.driftEmaMs = 0
            st.fadeTotal = Self.fadeFrames
            st.fadeRemaining = Self.fadeFrames
            st.reachedEnd = false
        }
        _ = oldTrack // Released outside lock
        return Double(decoded.frameCount) / Self.sampleRate
    }

    func installDecodedTrack(_ decoded: DecodedTrack) {
        var oldTrack: DecodedTrack?
        state.withLock { st in
            oldTrack = st.track
            st.track = decoded
            st.playheadFrame = .nan
            st.driftEmaMs = 0
            st.fadeTotal = Self.fadeFrames
            st.fadeRemaining = Self.fadeFrames
            st.reachedEnd = false
        }
        _ = oldTrack
    }

    func unloadTrack() {
        var oldTrack: DecodedTrack?
        state.withLock { st in
            oldTrack = st.track
            st.track = nil
            st.schedule = Schedule()
            st.playheadFrame = .nan
            st.driftEmaMs = 0
            st.fadeRemaining = 0
            st.reachedEnd = false
        }
        _ = oldTrack
    }

    func setSchedule(_ schedule: Schedule) {
        state.withLock { st in
            let changed = st.schedule != schedule
            st.schedule = schedule
            if schedule.playing {
                st.reachedEnd = false
                if changed && !st.playheadFrame.isNaN {
                    st.fadeTotal = Self.fadeFrames
                    st.fadeRemaining = Self.fadeFrames
                }
            }
        }
    }

    func stopImmediately() {
        state.withLock { st in
            st.schedule = Schedule()
            st.playheadFrame = .nan
            st.driftEmaMs = 0
            st.fadeRemaining = 0
            st.reachedEnd = false
        }
    }

    func setClockOffsetMs(_ offsetMs: Double) {
        guard offsetMs.isFinite else { return }
        state.withLock {
            $0.clockOffsetMs = offsetMs
            $0.hasClockOffset = true
        }
    }

    func clearClockOffset() {
        state.withLock {
            $0.hasClockOffset = false
            $0.clockOffsetMs = 0
        }
    }

    func setNudgeMs(_ nudgeMs: Double) {
        guard nudgeMs.isFinite else { return }
        state.withLock { $0.nudgeMs = nudgeMs }
    }

    func setOutputLatencyMs(_ latencyMs: Double) {
        guard latencyMs.isFinite, latencyMs >= 0, latencyMs < 500 else { return }
        state.withLock { $0.outputLatencyMs = latencyMs }
    }

    func setMuted(_ muted: Bool) {
        state.withLock { $0.muted = muted }
    }

    func setVolume(_ volume: Float) {
        state.withLock { $0.volume = max(0.0, min(1.0, volume)) }
    }

    var hasLoadedTrack: Bool {
        state.withLock { $0.track != nil }
    }

    var trackDurationSeconds: Double {
        state.withLock { st in
            guard let track = st.track else { return 0 }
            return Double(track.frameCount) / Self.sampleRate
        }
    }

    var didReachEnd: Bool {
        state.withLock { $0.reachedEnd }
    }

    var currentPlayheadSeconds: Double? {
        state.withLock { st in
            guard !st.playheadFrame.isNaN else { return nil }
            return st.playheadFrame / Self.sampleRate
        }
    }

    nonisolated func render(frames: Int, renderHostMs: Double, into abl: UnsafeMutableAudioBufferListPointer) {
        guard frames > 0, abl.count >= 1 else { return }
        let isNonInterleaved = abl.count >= 2
        guard let out0 = abl[0].mData?.assumingMemoryBound(to: Float.self) else { return }
        let out1 = isNonInterleaved ? abl[1].mData?.assumingMemoryBound(to: Float.self) : nil

        state.withLock { st in
            guard let track = st.track, track.frameCount > 0, st.hasClockOffset else {
                Self.zeroBuffers(frames: frames, out0: out0, out1: out1)
                st.lastLeft = 0
                st.lastRight = 0
                return
            }

            let gain: Float = st.muted ? 0.0 : st.volume
            let frameDurationMs = 1_000.0 / Self.sampleRate
            let baseHearServerMs = renderHostMs + st.outputLatencyMs + st.nudgeMs + st.clockOffsetMs

            // Paused or scheduled-pause path
            if !st.schedule.playing {
                let pauseAt = st.schedule.pauseAtServerMs
                let hasPendingScheduledPause = pauseAt > 0 && baseHearServerMs < pauseAt && !st.playheadFrame.isNaN
                if !hasPendingScheduledPause, abs(st.lastLeft) < 1e-5, abs(st.lastRight) < 1e-5 {
                    st.playheadFrame = .nan
                    st.driftEmaMs = 0
                    Self.zeroBuffers(frames: frames, out0: out0, out1: out1)
                    return
                }

                let inv32k: Float = 1.0 / 32_768.0
                for f in 0 ..< frames {
                    let sampleServerMs = baseHearServerMs + Double(f) * frameDurationMs
                    if hasPendingScheduledPause, sampleServerMs < pauseAt, Int(st.playheadFrame) < track.frameCount {
                        let idx0 = max(0, Int(st.playheadFrame))
                        let idx1 = min(track.frameCount - 1, idx0 + 1)
                        let frac = Float(st.playheadFrame - Double(idx0))
                        let l0 = Float(track.samples[idx0 * 2]) * inv32k
                        let r0 = Float(track.samples[idx0 * 2 + 1]) * inv32k
                        let l1 = Float(track.samples[idx1 * 2]) * inv32k
                        let r1 = Float(track.samples[idx1 * 2 + 1]) * inv32k
                        st.lastLeft = l0 + (l1 - l0) * frac
                        st.lastRight = r0 + (r1 - r0) * frac
                        st.playheadFrame += 1.0
                    } else {
                        st.playheadFrame = .nan
                        st.driftEmaMs = 0
                        st.lastLeft *= 0.96
                        st.lastRight *= 0.96
                    }
                    let outL = max(-1.0, min(1.0, st.lastLeft * gain))
                    let outR = max(-1.0, min(1.0, st.lastRight * gain))
                    if let out1 {
                        out0[f] = outL
                        out1[f] = outR
                    } else {
                        out0[f * 2] = outL
                        out0[f * 2 + 1] = outR
                    }
                }
                return
            }

            // Playing path: closed-loop synchronization to server startAt & offset
            let idealElapsedMs0 = baseHearServerMs - st.schedule.startAtServerMs
            let idealElapsedMsEnd = idealElapsedMs0 + Double(frames) * frameDurationMs

            if idealElapsedMsEnd <= 0 {
                // Entire render quantum precedes startAt: hold silence cleanly
                st.playheadFrame = .nan
                st.driftEmaMs = 0
                for f in 0 ..< frames {
                    st.lastLeft *= 0.96
                    st.lastRight *= 0.96
                    let outL = st.lastLeft * gain
                    let outR = st.lastRight * gain
                    if let out1 {
                        out0[f] = outL
                        out1[f] = outR
                    } else {
                        out0[f * 2] = outL
                        out0[f * 2 + 1] = outR
                    }
                }
                return
            }

            var step = 1.0
            if !st.playheadFrame.isNaN, idealElapsedMs0 >= 0 {
                let idealFrame0 = (st.schedule.offsetSeconds + idealElapsedMs0 / 1_000.0) * Self.sampleRate
                let errorFrames = idealFrame0 - st.playheadFrame
                let errorMs = errorFrames * 1_000.0 / Self.sampleRate
                if abs(errorMs) > 25.0 {
                    st.playheadFrame = max(0.0, idealFrame0)
                    st.driftEmaMs = 0
                    st.fadeTotal = Self.fadeFrames
                    st.fadeRemaining = Self.fadeFrames
                } else {
                    st.driftEmaMs += (errorMs - st.driftEmaMs) * 0.08
                    let corr = max(-0.003, min(0.003, (st.driftEmaMs / 1_000.0) * 0.6))
                    step = 1.0 + corr
                }
            }

            let inv32k: Float = 1.0 / 32_768.0
            for f in 0 ..< frames {
                let elapsedMs = idealElapsedMs0 + Double(f) * frameDurationMs
                if elapsedMs < 0 {
                    st.lastLeft *= 0.96
                    st.lastRight *= 0.96
                    let outL = st.lastLeft * gain
                    let outR = st.lastRight * gain
                    if let out1 {
                        out0[f] = outL
                        out1[f] = outR
                    } else {
                        out0[f * 2] = outL
                        out0[f * 2 + 1] = outR
                    }
                    continue
                }

                if st.playheadFrame.isNaN {
                    let exactStartFrame = max(0.0, (st.schedule.offsetSeconds + elapsedMs / 1_000.0) * Self.sampleRate)
                    st.playheadFrame = exactStartFrame
                    st.driftEmaMs = 0
                    let total = exactStartFrame > 48.0 ? Self.fadeFrames : 16
                    st.fadeTotal = total
                    st.fadeRemaining = total
                }

                let idx0 = Int(st.playheadFrame)
                var sampleL: Float = 0
                var sampleR: Float = 0

                if idx0 >= track.frameCount {
                    st.reachedEnd = true
                    st.lastLeft *= 0.96
                    st.lastRight *= 0.96
                    sampleL = st.lastLeft
                    sampleR = st.lastRight
                } else {
                    let idx1 = min(track.frameCount - 1, idx0 + 1)
                    let frac = Float(st.playheadFrame - Double(idx0))
                    let l0 = Float(track.samples[idx0 * 2]) * inv32k
                    let r0 = Float(track.samples[idx0 * 2 + 1]) * inv32k
                    let l1 = Float(track.samples[idx1 * 2]) * inv32k
                    let r1 = Float(track.samples[idx1 * 2 + 1]) * inv32k
                    let rawL = l0 + (l1 - l0) * frac
                    let rawR = r0 + (r1 - r0) * frac
                    st.playheadFrame += step

                    if st.fadeRemaining > 0 {
                        let fadeTotal = max(1, st.fadeTotal)
                        let ramp = Float(max(0, fadeTotal - st.fadeRemaining)) / Float(fadeTotal)
                        sampleL = st.lastLeft * (1.0 - ramp) + rawL * ramp
                        sampleR = st.lastRight * (1.0 - ramp) + rawR * ramp
                        st.fadeRemaining -= 1
                    } else {
                        sampleL = rawL
                        sampleR = rawR
                    }
                    st.lastLeft = sampleL
                    st.lastRight = sampleR
                }

                let outL = max(-1.0, min(1.0, sampleL * gain))
                let outR = max(-1.0, min(1.0, sampleR * gain))
                if let out1 {
                    out0[f] = outL
                    out1[f] = outR
                } else {
                    out0[f * 2] = outL
                    out0[f * 2 + 1] = outR
                }
            }
        }
    }

    @inline(__always)
    private nonisolated static func zeroBuffers(
        frames: Int,
        out0: UnsafeMutablePointer<Float>,
        out1: UnsafeMutablePointer<Float>?
    ) {
        if let out1 {
            out0.update(repeating: 0, count: frames)
            out1.update(repeating: 0, count: frames)
        } else {
            out0.update(repeating: 0, count: frames * 2)
        }
    }

    private nonisolated static func decodeFileToStereo48k(url: URL) throws -> DecodedTrack {
        let file = try AVAudioFile(forReading: url)
        let srcFormat = file.processingFormat
        guard srcFormat.sampleRate > 0, srcFormat.channelCount >= 1 else {
            throw LoadError.unreadable
        }
        guard file.length > 0 else {
            throw LoadError.emptyTrack
        }

        let estimated48k = Int(ceil(Double(file.length) * sampleRate / srcFormat.sampleRate)) + 4096
        guard estimated48k <= maxDecodedFrames else {
            throw LoadError.trackTooLong
        }

        guard let dstFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: sampleRate,
            channels: 2,
            interleaved: true
        ),
            let converter = AVAudioConverter(from: srcFormat, to: dstFormat)
        else {
            throw LoadError.unreadable
        }

        if srcFormat.channelCount == 1 {
            converter.channelMap = [0, 0]
        }

        let chunkFrames: AVAudioFrameCount = 32_768
        guard let inChunk = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: chunkFrames),
            let outChunk = AVAudioPCMBuffer(pcmFormat: dstFormat, frameCapacity: chunkFrames)
        else {
            throw LoadError.unreadable
        }

        var capacityFrames = max(8_192, estimated48k)
        var buffer = UnsafeMutablePointer<Int16>.allocate(capacity: capacityFrames * 2)
        buffer.initialize(repeating: 0, count: capacityFrames * 2)
        var writtenFrames = 0
        var reachedEOF = false

        do {
            while true {
                outChunk.frameLength = 0
                var convError: NSError?
                let status = converter.convert(to: outChunk, error: &convError) { requestedPackets, inputStatus in
                    if reachedEOF {
                        inputStatus.pointee = .endOfStream
                        return nil
                    }
                    let toRead = min(inChunk.frameCapacity, max(4_096, requestedPackets))
                    inChunk.frameLength = 0
                    do {
                        try file.read(into: inChunk, frameCount: toRead)
                        if inChunk.frameLength == 0 {
                            reachedEOF = true
                            inputStatus.pointee = .endOfStream
                            return nil
                        }
                        inputStatus.pointee = .haveData
                        return inChunk
                    } catch {
                        reachedEOF = true
                        inputStatus.pointee = .endOfStream
                        return nil
                    }
                }

                if convError != nil || status == .error {
                    break
                }

                let produced = Int(outChunk.frameLength)
                if produced > 0, let srcPtr = outChunk.int16ChannelData?[0] {
                    if writtenFrames + produced > capacityFrames {
                        let nextCapacity = min(maxDecodedFrames + 4096, max(capacityFrames + capacityFrames / 2, writtenFrames + produced + 8192))
                        guard writtenFrames + produced <= nextCapacity else {
                            throw LoadError.trackTooLong
                        }
                        let grown = UnsafeMutablePointer<Int16>.allocate(capacity: nextCapacity * 2)
                        grown.initialize(repeating: 0, count: nextCapacity * 2)
                        grown.update(from: buffer, count: writtenFrames * 2)
                        buffer.deinitialize(count: capacityFrames * 2)
                        buffer.deallocate()
                        buffer = grown
                        capacityFrames = nextCapacity
                    }
                    buffer.advanced(by: writtenFrames * 2).update(from: srcPtr, count: produced * 2)
                    writtenFrames += produced
                }

                if status == .endOfStream || (reachedEOF && produced == 0) {
                    break
                }
            }
        } catch {
            buffer.deinitialize(count: capacityFrames * 2)
            buffer.deallocate()
            throw error
        }

        guard writtenFrames > 0 else {
            buffer.deinitialize(count: capacityFrames * 2)
            buffer.deallocate()
            throw LoadError.emptyTrack
        }

        return DecodedTrack(
            samples: buffer,
            frameCount: writtenFrames,
            allocatedSamples: capacityFrames * 2
        )
    }
}
