import AVFoundation
import os

/// Holds the live sound between the network and the loudspeaker, and decides
/// which sample to play at every instant. Written to by the connection, read
/// by the audio thread; a lock keeps the two apart.
nonisolated final class SpeakerBuffer: Sendable {
  struct Stats: Sendable {
    var played = 0
    var dropped = 0
    var jumps = 0
    var nudge = 0.0
    var latency = 0.0
    var need: Double?
  }

  private struct State {
    static let capacity = 1 << 18  // frames kept: about 6 s
    var ring = [Float](repeating: 0, count: capacity * 2)  // interleaved stereo
    var rate = 44100.0  // of the incoming sound
    var writeFrame = 0  // frames received since the last restart
    var anchorMs = 0.0  // server time at which frame 0 was captured
    var lastSeq: UInt32?
    var readPos: Double?  // the frame being played, with fraction

    var delayMs = 350.0  // the party's delay, when there is no plan
    var plan: [(at: Double, v: Double)] = []  // the party's shared delay plan (see hub.cjs planDelay)
    var jumpAt: Double?
    var nudgeMs = 0.0  // + plays earlier (set by Auto-sync)
    var clockOffset: Double?  // server ms - this iPhone's host-clock ms
    var latency = 0.02  // seconds from the engine to the air
    var ioBuffer = 0.01
    var muted = false
    var gain: Float = 1

    // Short sounds still to play at a set moment: Auto-sync probes (kind 0
    // and 1) and test clicks (kind 2: low, 3: high).
    var sounds: [(atMs: Double, kind: Int)] = []
    var soundCache: [Int: (rate: Double, samples: [Float])] = [:]

    var stats = Stats()
    var needs: [(at: Double, ms: Double)] = []
    var inPackets = 0  // received since takeInput() was last called
    var inPeak: Float = 0  // their loudest sample, 0...1
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())

  var nudge: Double { state.withLockUnchecked { $0.nudgeMs } }

  func setNudge(_ ms: Double) { state.withLockUnchecked { $0.nudgeMs = ms; $0.readPos = nil } }
  func setDelay(_ ms: Double) { state.withLockUnchecked { $0.delayMs = ms } }

  /// The party's delay plan: points of (server time heard, delay ms), with
  /// straight lines between. A new `jumpAt` means the delay jumped: start
  /// again at the new timing instead of sliding to it.
  func setPlan(_ points: [(at: Double, v: Double)], jumpAt: Double) {
    state.withLockUnchecked { s in
      if let old = s.jumpAt, old != jumpAt { s.readPos = nil }
      s.jumpAt = jumpAt
      s.plan = points
    }
  }

  /// The delay at server time T, and how fast it is changing (ms per ms).
  /// The same formula as planAt in public/audio.js.
  static func planAt(_ points: [(at: Double, v: Double)], _ t: Double, fallback: Double) -> (v: Double, slope: Double) {
    guard let first = points.first else { return (fallback, 0) }
    if t <= first.at { return (first.v, 0) }
    for i in 1..<points.count where t <= points[i].at {
      let a = points[i - 1]
      let b = points[i]
      guard b.at > a.at else { return (b.v, 0) }
      let slope = (b.v - a.v) / (b.at - a.at)
      return (a.v + slope * (t - a.at), slope)
    }
    return (points[points.count - 1].v, 0)
  }
  func setClock(offset: Double?) { state.withLockUnchecked { $0.clockOffset = offset } }
  func setMuted(_ muted: Bool) { state.withLockUnchecked { $0.muted = muted } }
  func setOutput(latency: Double, ioBuffer: Double) {
    state.withLockUnchecked {
      $0.latency = latency
      $0.ioBuffer = ioBuffer
    }
  }

  func reset() {
    state.withLockUnchecked {
      $0.writeFrame = 0
      $0.lastSeq = nil
      $0.readPos = nil
      $0.sounds.removeAll()
      $0.needs.removeAll()
    }
  }

  /// The last `seconds` of the music as it was captured, mixed to mono, with
  /// the server time of its first sample. For comparing with the microphone.
  func snapshot(seconds: Double) -> (samples: [Float], rate: Double, startMs: Double) {
    state.withLockUnchecked { s in
      let count = min(s.writeFrame, State.capacity - 1, Int(seconds * s.rate))
      let first = s.writeFrame - count
      var out = [Float](repeating: 0, count: count)
      for i in 0..<count {
        let slot = ((first + i) & (State.capacity - 1)) * 2
        out[i] = (s.ring[slot] + s.ring[slot + 1]) / 2
      }
      return (out, s.rate, s.anchorMs + Double(first) / s.rate * 1000)
    }
  }

  /// What arrived since the last call: how many packets, and their loudest
  /// sample (0...1). Tells music from silence.
  func takeInput() -> (packets: Int, peak: Float) {
    state.withLockUnchecked { s in
      defer {
        s.inPackets = 0
        s.inPeak = 0
      }
      return (s.inPackets, s.inPeak)
    }
  }

  /// The party's delay right now, for the diagnostics page.
  func delayNow(heardMs: Double) -> Double {
    state.withLockUnchecked { Self.planAt($0.plan, heardMs + $0.nudgeMs, fallback: $0.delayMs).v }
  }

  func stats(now: Double = ServerClock.localMs()) -> Stats {
    state.withLockUnchecked { s in
      var out = s.stats
      out.nudge = s.nudgeMs
      out.latency = s.latency
      s.needs.removeAll { now - $0.at > 6000 }
      if let last = s.needs.last, now - last.at < 2500 { out.need = s.needs.map(\.ms).max() }
      return out
    }
  }

  /// Takes one live packet (see `packLive` in public/audio.js for the layout).
  func write(_ packet: Data, arrivedAt localMs: Double) {
    guard packet.count >= 24, packet[packet.startIndex] == 1 else { return }
    let channels = Int(packet[packet.startIndex + 1])
    let rate = Double(packet.readLittleEndian(UInt32.self, at: 4))
    let seq = packet.readLittleEndian(UInt32.self, at: 8)
    let frames = Int(packet.readLittleEndian(UInt32.self, at: 12))
    let capturedAt = Double(bitPattern: packet.readLittleEndian(UInt64.self, at: 16))
    guard channels >= 1, channels <= 2, rate >= 8000, frames > 0, frames <= 16384,
      packet.count >= 24 + frames * channels * 2
    else { return }

    state.withLockUnchecked { s in
      // A gap, a new rate or a jump in time: start a fresh timeline.
      let expected = s.anchorMs + Double(s.writeFrame) / s.rate * 1000
      if s.lastSeq == nil || seq != s.lastSeq! &+ 1 || rate != s.rate || abs(capturedAt - expected) > 40 {
        s.rate = rate
        s.writeFrame = 0
        s.readPos = nil
      }
      s.lastSeq = seq
      s.anchorMs = capturedAt - Double(s.writeFrame) / rate * 1000

      var loudest: UInt16 = 0
      packet.withUnsafeBytes { raw in
        let base = raw.baseAddress!.advanced(by: 24)
        for i in 0..<frames {
          let l = Int16(littleEndian: base.loadUnaligned(fromByteOffset: i * channels * 2, as: Int16.self))
          let r = channels == 2
            ? Int16(littleEndian: base.loadUnaligned(fromByteOffset: i * channels * 2 + 2, as: Int16.self)) : l
          let slot = ((s.writeFrame + i) & (State.capacity - 1)) * 2
          s.ring[slot] = Float(l) / 32768
          s.ring[slot + 1] = Float(r) / 32768
          loudest = max(loudest, l.magnitude, r.magnitude)
        }
      }
      s.writeFrame += frames
      s.inPackets += 1
      s.inPeak = max(s.inPeak, Float(loudest) / 32768)

      // The smallest party delay that would still have played this packet in
      // time here; the server sets the delay from every phone's answer.
      if let offset = s.clockOffset {
        let ms = localMs + offset - capturedAt + (s.latency + 2 * s.ioBuffer) * 1000 + s.nudgeMs + 15
        if let last = s.needs.last, localMs - last.at < 1000 {
          s.needs[s.needs.count - 1].ms = max(last.ms, ms)
        } else {
          s.needs.append((localMs, ms))
        }
      }
    }
  }

  /// Schedules an Auto-sync probe to be heard at server time `at`.
  func addProbe(at serverMs: Double, variant: Int) {
    state.withLockUnchecked { $0.sounds.append((serverMs, variant & 1)) }
  }

  /// Schedules one test click ("Play test clicks") to be heard at server time `at`.
  func addClick(at serverMs: Double, high: Bool) {
    state.withLockUnchecked { s in
      guard s.sounds.count < 64 else { return }
      s.sounds.append((serverMs, high ? 3 : 2))
    }
  }

  /// Fills `frames` of output that will leave the engine at `hostSec`.
  func render(hostSec: Double, frames: Int, outRate: Double, left: UnsafeMutablePointer<Float>, right: UnsafeMutablePointer<Float>) {
    state.withLockUnchecked { s in
      for i in 0..<frames {
        left[i] = 0
        right[i] = 0
      }
      guard let offset = s.clockOffset else { return }
      // Server time at which the first of these frames is heard.
      let heardMs = (hostSec + s.latency) * 1000 + offset

      // Music: the sample captured `delay` ago, shifted by this iPhone's own
      // timing. The delay follows the party's shared plan, exactly as every
      // other phone does, so they stay together even while it changes.
      let target: Float = s.muted ? 0 : 1
      if s.writeFrame > 0 {
        // The plan is read at the moment this sound is *due* (heard time plus
        // this iPhone's timing offset), as the web player does.
        let delay = Self.planAt(s.plan, heardMs + s.nudgeMs, fallback: s.delayMs)
        let ideal = (heardMs - delay.v + s.nudgeMs - s.anchorMs) / 1000 * s.rate
        var step = s.rate / outRate * (1 - delay.slope)
        if let pos = s.readPos, abs(ideal - pos) < 0.04 * s.rate {
          // Close: glide back onto the ideal line, at most 0.5% fast or slow.
          step *= 1 + min(0.005, max(-0.005, (ideal - pos) / s.rate * 0.5))
        } else {
          if s.readPos != nil { s.stats.jumps += 1 }
          s.readPos = ideal
        }
        var pos = s.readPos ?? ideal
        let oldest = Double(max(0, s.writeFrame - State.capacity + 1))
        let newest = Double(s.writeFrame - 2)
        var missed = false
        for i in 0..<frames {
          s.gain += (target - s.gain) * 0.002
          if pos >= oldest, pos <= newest {
            let whole = Int(pos)
            let frac = Float(pos - Double(whole))
            let a = (whole & (State.capacity - 1)) * 2
            let b = ((whole + 1) & (State.capacity - 1)) * 2
            left[i] = (s.ring[a] + (s.ring[b] - s.ring[a]) * frac) * s.gain
            right[i] = (s.ring[a + 1] + (s.ring[b + 1] - s.ring[a + 1]) * frac) * s.gain
          } else {
            missed = true
          }
          pos += step
        }
        s.readPos = pos
        if missed { s.stats.dropped += 1 } else { s.stats.played += 1 }
      }

      // Auto-sync probes and test clicks, straight on top.
      if !s.sounds.isEmpty {
        for k in s.sounds.indices {
          let kind = s.sounds[k].kind
          if s.soundCache[kind]?.rate != outRate {
            s.soundCache[kind] = (outRate, Self.makeSound(rate: outRate, kind: kind))
          }
          guard let sound = s.soundCache[kind]?.samples else { continue }
          // A phone that plays early (positive timing) is heard at `at - nudge`.
          let start = (heardMs - (s.sounds[k].atMs - s.nudgeMs)) / 1000 * outRate
          for i in 0..<frames {
            let idx = Int((start + Double(i)).rounded())
            if idx >= 0, idx < sound.count {
              left[i] += sound[idx]
              right[i] += sound[idx]
            }
          }
        }
        let endOfBuffer = heardMs + Double(frames) / outRate * 1000
        let nudge = s.nudgeMs
        s.sounds.removeAll { endOfBuffer - ($0.atMs - nudge) > 600 }
      }
    }
  }

  /// The block the audio engine calls for more sound. Built here, outside any
  /// actor, because it runs on the audio thread.
  static func renderBlock(_ buffer: SpeakerBuffer, outRate: Double) -> AVAudioSourceNodeRenderBlock {
    { _, timestamp, frameCount, bufferList in
      let stamp = timestamp.pointee
      let hostSec = stamp.mFlags.contains(.hostTimeValid)
        ? AVAudioTime.seconds(forHostTime: stamp.mHostTime) : CACurrentMediaTime()
      let buffers = UnsafeMutableAudioBufferListPointer(bufferList)
      guard let first = buffers.first, let left = first.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
      let right = buffers.count > 1 ? buffers[1].mData?.assumingMemoryBound(to: Float.self) : nil
      buffer.render(hostSec: hostSec, frames: Int(frameCount), outRate: outRate, left: left, right: right ?? left)
      return noErr
    }
  }

  /// One of the short sounds, at the level it is played.
  private static func makeSound(rate: Double, kind: Int) -> [Float] {
    kind >= 2 ? makeClick(rate: rate, high: kind == 3) : makeProbe(rate: rate, variant: kind).map { $0 * 0.9 }
  }

  /// A test click: the same short "tick" the web page plays (`beeps` in
  /// public/audio.js): a triangle wave that starts at once and dies away.
  static func makeClick(rate: Double, high: Bool) -> [Float] {
    let hz = high ? 1568.0 : 1046.0
    let attack = 0.002, tail = 0.09, length = 0.1
    var out = [Float](repeating: 0, count: Int((length * rate).rounded()))
    for i in out.indices {
      let t = Double(i) / rate
      let level = t < attack ? 0.9 * t / attack : 0.9 * pow(0.001 / 0.9, min(1, (t - attack) / (tail - attack)))
      let p = (hz * t).truncatingRemainder(dividingBy: 1)
      let wave = p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4
      out[i] = Float(level * wave)
    }
    return out
  }

  /// The Auto-sync probe: three quick sweeps. Must match `makeProbe` in
  /// public/calibrate.js exactly, or the listening device won't recognise it.
  static func makeProbe(rate: Double, variant: Int) -> [Float] {
    let lowHz = 1500.0, highHz = 6000.0, sweepMs = 50.0
    let startsMs = [0.0, 120.0, 250.0]
    let rising = variant & 1 == 0 ? [true, false, true] : [false, true, false]
    var out = [Float](repeating: 0, count: Int(((startsMs[2] + sweepMs) / 1000 * rate).rounded()) + 1)
    let n = Int((sweepMs / 1000 * rate).rounded())
    let duration = Double(n) / rate
    let fade = Int((0.2 * Double(n)).rounded())
    for (k, startMs) in startsMs.enumerated() {
      let f0 = rising[k] ? lowHz : highHz
      let f1 = rising[k] ? highHz : lowHz
      let at = Int((startMs / 1000 * rate).rounded())
      for i in 0..<n where at + i < out.count {
        let t = Double(i) / rate
        let phase = 2 * Double.pi * (f0 * t + (f1 - f0) * t * t / (2 * duration))
        var window = 1.0
        if i < fade {
          window = 0.5 - 0.5 * cos(Double.pi * Double(i) / Double(fade))
        } else if i >= n - fade {
          window = 0.5 - 0.5 * cos(Double.pi * Double(n - 1 - i) / Double(fade))
        }
        out[at + i] += Float(sin(phase) * window)
      }
    }
    return out
  }
}

extension Data {
  /// Reads a little-endian integer `offset` bytes into the data.
  nonisolated func readLittleEndian<T: FixedWidthInteger>(_ type: T.Type, at offset: Int) -> T {
    withUnsafeBytes { T(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: T.self)) }
  }
}
