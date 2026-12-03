import Foundation

/// Auto-sync's measuring, for when this iPhone is the device that listens.
/// A straight port of the maths in public/calibrate.js (see there for the
/// reasoning): find each phone's probe in a microphone recording, and turn
/// how late each one arrived into a correction per phone.
nonisolated enum SyncEar {
  struct Probe: Sendable {
    var samples: [Float]
    var parts: [(at: Int, samples: [Float])]  // the three sweeps, for checking a match
    var rate: Double
  }

  struct Hit: Sendable {
    var ms: Double  // > 0: arrived late
    var snr: Double
    var heard: Bool
  }

  struct Slot: Sendable {
    var sid: String
    var hit: Hit
  }

  struct Row: Sendable {
    var sid: String
    var delta: Double?  // > 0: that phone must play this many ms earlier
    var snr: Double
  }

  /// A probe counts as heard when its peak stands this far above the background.
  static let heardSnr = 8.0

  static func makeProbe(rate: Double, variant: Int) -> Probe {
    let samples = SpeakerBuffer.makeProbe(rate: rate, variant: variant)
    let n = Int((50.0 / 1000 * rate).rounded())
    let parts = [0.0, 120.0, 250.0].map { ms -> (Int, [Float]) in
      let at = Int((ms / 1000 * rate).rounded())
      return (at, Array(samples[at..<min(samples.count, at + n)]))
    }
    return Probe(samples: samples, parts: parts, rate: rate)
  }

  /// In-place radix-2 FFT; the count must be a power of two.
  static func fft(_ re: inout [Double], _ im: inout [Double], inverse: Bool = false) {
    let n = re.count
    re.withUnsafeMutableBufferPointer { re in
      im.withUnsafeMutableBufferPointer { im in
        var j = 0
        for i in 1..<n {
          var bit = n >> 1
          while j & bit != 0 {
            j ^= bit
            bit >>= 1
          }
          j ^= bit
          if i < j {
            re.swapAt(i, j)
            im.swapAt(i, j)
          }
        }
        var len = 2
        while len <= n {
          let angle = (inverse ? 2 : -2) * Double.pi / Double(len)
          let wr = cos(angle)
          let wi = sin(angle)
          let half = len >> 1
          var i = 0
          while i < n {
            var cr = 1.0
            var ci = 0.0
            for k in 0..<half {
              let a = i + k
              let b = a + half
              let xr = re[b] * cr - im[b] * ci
              let xi = re[b] * ci + im[b] * cr
              re[b] = re[a] - xr
              im[b] = im[a] - xi
              re[a] += xr
              im[a] += xi
              let next = cr * wr - ci * wi
              ci = cr * wi + ci * wr
              cr = next
            }
            i += len
          }
          len <<= 1
        }
        if inverse {
          for i in 0..<n {
            re[i] /= Double(n)
            im[i] /= Double(n)
          }
        }
      }
    }
  }

  /// How strongly `template` matches `signal` at every position (the envelope
  /// of the cross-correlation: one smooth peak per arrival).
  static func matchEnvelope(_ signal: ArraySlice<Float>, _ template: [Float]) -> [Float] {
    let lags = signal.count - template.count + 1
    guard lags > 0 else { return [] }
    var n = 1
    while n < signal.count + template.count { n <<= 1 }
    var sr = [Double](repeating: 0, count: n)
    var si = [Double](repeating: 0, count: n)
    var tr = [Double](repeating: 0, count: n)
    var ti = [Double](repeating: 0, count: n)
    for (i, v) in signal.enumerated() { sr[i] = Double(v) }
    for (i, v) in template.enumerated() { tr[i] = Double(v) }
    fft(&sr, &si)
    fft(&tr, &ti)
    let half = n >> 1
    for i in 0..<n {
      let keep: Double = i == 0 || i == half ? 1 : i < half ? 2 : 0
      let re = (sr[i] * tr[i] + si[i] * ti[i]) * keep
      let im = (si[i] * tr[i] - sr[i] * ti[i]) * keep
      sr[i] = re
      si[i] = im
    }
    fft(&sr, &si, inverse: true)
    return (0..<lags).map { Float((sr[$0] * sr[$0] + si[$0] * si[$0]).squareRoot()) }
  }

  /// Where the probe arrives in a match envelope: the earliest strong peak,
  /// because an echo can be louder than the direct sound.
  /// Positions where `open` is false are left out, of the search and of the
  /// background level alike (see `locate`).
  static func findArrival(_ env: [Float], rate: Double, open: [Bool]? = nil) -> (index: Double, snr: Double, heard: Bool) {
    guard env.count >= 3 else { return (0, 0, false) }
    func ok(_ i: Int) -> Bool { open?[i] ?? true }
    var p = -1
    for i in 0..<env.count where ok(i) && (p < 0 || env[i] > env[p]) { p = i }
    guard p >= 0 else { return (0, 0, false) }
    let peak = env[p]
    let step = max(1, env.count / 4096)
    let sample = stride(from: 0, to: env.count, by: step).filter(ok).map { env[$0] }.sorted()
    guard !sample.isEmpty else { return (Double(p), 0, false) }
    let middle = sample.count >> 1
    let floor = max(1e-12, sample.count % 2 == 1 ? sample[middle] : (sample[middle - 1] + sample[middle]) / 2)
    let snr = Double(peak / floor)

    let back = Int((0.012 * rate).rounded())
    var first = p
    for i in max(1, p - back)..<max(1, p) where ok(i) && env[i] >= 0.6 * peak && env[i] >= env[i - 1] && env[i] >= env[i + 1] {
      first = i
      break
    }
    var index = Double(first)
    if first > 0, first < env.count - 1 {
      let a = Double(env[first - 1])
      let b = Double(env[first])
      let c = Double(env[first + 1])
      let d = a - 2 * b + c
      if d < 0 { index = Double(first) + 0.5 * (a - c) / d }
    }
    return (index, snr, snr >= heardSnr)
  }

  /// Looks for one probe in a recording. `expectAt` is the sample where it
  /// would start if the phone were perfectly on time.
  ///
  /// `avoid` lists stretches of the recording (in samples) that hold a far
  /// louder sound, such as the listening device's own probe. A probe that
  /// would overlap one can't be told from it, so those positions are left out.
  static func locate(
    _ rec: [Float], _ probe: Probe, expectAt: Double, beforeMs: Double, afterMs: Double, avoid: [Range<Int>] = []
  ) -> Hit {
    let from = max(0, Int((expectAt - beforeMs / 1000 * probe.rate).rounded(.down)))
    let to = min(rec.count, Int((expectAt + afterMs / 1000 * probe.rate).rounded(.up)) + probe.samples.count)
    guard to - from > probe.samples.count else { return Hit(ms: 0, snr: 0, heard: false) }
    let env = matchEnvelope(rec[from..<to], probe.samples)
    let length = probe.samples.count
    var open = [Bool](repeating: true, count: env.count)
    func close(_ lo: Int, _ hi: Int) {
      let a = max(0, lo)
      let b = min(env.count, hi)
      if a < b { for i in a..<b { open[i] = false } }
    }
    for span in avoid { close(span.lowerBound - length - from, span.upperBound - from) }

    var first: Hit?
    for _ in 0..<4 {
      let found = findArrival(env, rate: probe.rate, open: open)
      let at = Double(from) + found.index
      let hit = Hit(ms: (at - expectAt) / probe.rate * 1000, snr: found.snr, heard: found.heard && hasAllSweeps(rec, probe, at: at))
      if hit.heard { return hit }
      if first == nil { first = hit }
      if !found.heard { break }  // nothing strong is left
      // Something strong that is not this probe (another phone's, much
      // louder than this one): look past it.
      close(Int(found.index) - length, Int(found.index) + length)
    }
    return first ?? Hit(ms: 0, snr: 0, heard: false)
  }

  /// One whole round: every turn located in the recording.
  ///
  /// The listening device's own probes are found first. Its speaker is right
  /// next to its microphone, so they are far louder than any other phone's
  /// (on an iPhone they overload the microphone), and a search that includes
  /// one finds nothing else. Those stretches are left out when the other
  /// phones are looked for.
  static func locateRound(
    _ rec: [Float], probes: [Probe], turns: [(sid: String, expectAt: Double, variant: Int)], ref: String?,
    beforeMs: Double, afterMs: Double
  ) -> [Slot] {
    var hits = [Hit?](repeating: nil, count: turns.count)
    var loud: [Range<Int>] = []
    for (k, turn) in turns.enumerated() where ref != nil && turn.sid == ref {
      let probe = probes[turn.variant & 1]
      let hit = locate(rec, probe, expectAt: turn.expectAt, beforeMs: beforeMs, afterMs: afterMs)
      hits[k] = hit
      // Where it is in the recording, with room for its echoes in the room.
      let at = Int((turn.expectAt + (hit.heard ? hit.ms : 0) / 1000 * probe.rate).rounded())
      loud.append((at - Int(0.005 * probe.rate))..<(at + probe.samples.count + Int(0.08 * probe.rate)))
    }
    for (k, turn) in turns.enumerated() where hits[k] == nil {
      hits[k] = locate(rec, probes[turn.variant & 1], expectAt: turn.expectAt, beforeMs: beforeMs, afterMs: afterMs, avoid: loud)
    }
    return turns.indices.map { Slot(sid: turns[$0].sid, hit: hits[$0] ?? Hit(ms: 0, snr: 0, heard: false)) }
  }

  /// A real probe has all three sweeps; a stray one that only lines up a
  /// single sweep does not.
  private static func hasAllSweeps(_ rec: [Float], _ probe: Probe, at: Double) -> Bool {
    let pad = Int((0.0015 * probe.rate).rounded())
    var lo = Float.infinity
    var hi: Float = 0
    for part in probe.parts {
      let from = Int(at.rounded()) + part.at - pad
      let to = from + part.samples.count + 2 * pad
      guard from >= 0, to <= rec.count else { return false }
      let peak = matchEnvelope(rec[from..<to], part.samples).max() ?? 0
      lo = min(lo, peak)
      hi = max(hi, peak)
    }
    return hi > 0 && lo >= 0.3 * hi
  }

  /// One arrival of the music at the microphone.
  struct Echo: Sendable {
    var lagMs: Double  // how long after its capture time this copy was heard
    var level: Double  // loudness relative to the loudest copy (1 = loudest)
    var snr: Double
    /// Loudness against the music itself: 1 means a copy as loud as the
    /// music it is compared with. Comparable from one scan to the next.
    var gain: Double
  }

  /// Finds every copy of the music in a microphone recording: Spotify's own
  /// sound straight from the speaker, and each phone's delayed party sound.
  /// `ref` is the music as it was captured; both recordings carry the server
  /// time of their first sample. Returns the copies found, loudest first.
  static func echoScan(
    mic: [Float], micRate: Double, micStartMs: Double, ref: [Float], refRate: Double, refStartMs: Double,
    minLagMs: Double = -150, maxLagMs: Double = 900
  ) -> [Echo] {
    guard micRate > 0, refRate > 0, mic.count > 100, ref.count > 100 else { return [] }
    let micEndMs = micStartMs + Double(mic.count) / micRate * 1000
    let refEndMs = refStartMs + Double(ref.count) / refRate * 1000
    // The stretch of music to look for: as long as both recordings allow.
    let from = max(refStartMs, micStartMs - minLagMs) + 5
    let length = min(1500, refEndMs - from - 5, micEndMs - maxLagMs - from - 5)
    guard length > 300 else { return [] }

    // Differences instead of raw samples: this favours the crisp parts of
    // music, which mark time far better than bass does.
    let n = Int(length / 1000 * micRate)
    var template = [Float](repeating: 0, count: n)
    var previous: Float = 0
    for i in 0..<n {
      let at = (from - refStartMs) / 1000 * refRate + Double(i) * refRate / micRate
      let whole = Int(at)
      guard whole >= 0, whole + 1 < ref.count else { continue }
      let value = ref[whole] + (ref[whole + 1] - ref[whole]) * Float(at - Double(whole))
      template[i] = value - previous
      previous = value
    }
    let first = Int(((from + minLagMs - micStartMs) / 1000 * micRate).rounded())
    let count = n + Int((maxLagMs - minLagMs) / 1000 * micRate)
    guard first >= 1, first + count <= mic.count else { return [] }
    var signal = [Float](repeating: 0, count: count)
    for i in 0..<count { signal[i] = mic[first + i] - mic[first + i - 1] }

    var energy = 0.0
    for v in template { energy += Double(v) * Double(v) }
    guard energy > 0 else { return [] }
    var env = matchEnvelope(signal[...], template)
    guard let top = env.max(), top > 0 else { return [] }
    let sorted = stride(from: 0, to: env.count, by: max(1, env.count / 4096)).map { env[$0] }.sorted()
    let floor = max(1e-12, sorted[sorted.count / 2])
    var echoes: [Echo] = []
    let apart = Int(0.002 * micRate)  // copies closer than 2 ms count as one
    while echoes.count < 8 {
      var p = 0
      for i in 1..<env.count where env[i] > env[p] { p = i }
      let peak = env[p]
      guard peak >= 0.06 * top, Double(peak / floor) >= 6 else { break }
      echoes.append(Echo(
        lagMs: minLagMs + Double(p) / micRate * 1000, level: Double(peak / top), snr: Double(peak / floor),
        gain: Double(peak) / energy))
      for i in max(0, p - apart)...min(env.count - 1, p + apart) { env[i] = 0 }
    }
    return echoes
  }

  /// How strongly the music repeats itself between `fromMs` and `toMs` later.
  /// A loud repeat exactly one party delay later is the mark of a feedback
  /// loop: this iPhone's own party sound being captured and streamed again.
  /// (Some songs repeat themselves too; the caller tells the two apart.)
  static func selfEcho(_ music: [Float], rate: Double, fromMs: Double, toMs: Double) -> Echo? {
    echoScan(
      mic: music, micRate: rate, micStartMs: 0, ref: music, refRate: rate, refStartMs: 0, minLagMs: fromMs, maxLagMs: toMs
    ).max { $0.gain < $1.gain }
  }

  /// Turns one round of measurements into a correction for each phone,
  /// measured against the listening device (`ref`) when it played too.
  /// Also returns where the reference was found, to centre the next round.
  static func solve(_ slots: [Slot], ref: String?) -> (rows: [Row], ref: String, centre: Double) {
    let turns = slots.enumerated().filter { $0.element.sid == ref && $0.element.hit.heard }
    let others = slots.filter { $0.sid != ref }
    var refAt: (Int) -> Double
    var name = "listener"
    if turns.count >= 2, let a = turns.first, let b = turns.last, b.offset != a.offset {
      refAt = { k in a.element.hit.ms + (b.element.hit.ms - a.element.hit.ms) * Double(k - a.offset) / Double(b.offset - a.offset) }
    } else if let only = turns.first {
      refAt = { _ in only.element.hit.ms }
    } else {
      let heard = others.filter(\.hit.heard).map(\.hit.ms).sorted()
      let mid = heard.isEmpty ? 0 : heard.count % 2 == 1 ? heard[heard.count / 2] : (heard[heard.count / 2 - 1] + heard[heard.count / 2]) / 2
      refAt = { _ in mid }
      name = "middle"
    }
    var rows: [Row] = []
    for (k, slot) in slots.enumerated() where slot.sid != ref {
      rows.append(Row(sid: slot.sid, delta: slot.hit.heard ? slot.hit.ms - refAt(k) : nil, snr: slot.hit.snr))
    }
    if let ref, slots.contains(where: { $0.sid == ref }) {
      rows.append(Row(sid: ref, delta: name == "listener" ? 0 : nil, snr: turns.first?.element.hit.snr ?? 0))
    }
    return (rows, name, refAt(slots.count / 2))
  }
}
