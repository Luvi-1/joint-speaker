import Foundation

/// Brings the captured sound back up to full level while this iPhone is also
/// a party speaker (the experimental "Play on this iPhone too" switch).
///
/// In that mode iOS turns Spotify down so this iPhone's own, too-early copy is
/// barely heard, and the broadcast may receive that quieter sound. Party music
/// regularly reaches full level, so the loudest moment of the last 20 seconds
/// tells how far it was turned down. The gain rises slowly and drops at once,
/// so it never clips. With the switch off it does nothing.
struct Leveler {
  private var active = false
  private var gain: Float = 1
  private var peaks: [(at: Double, peak: Float)] = []  // loudest sample per second
  private var since = 0.0
  private var flag = false
  private var flagReadAt = -10.0

  /// The gain in use right now (1 when levelling is off).
  var gainNow: Float { active ? gain : 1 }

  /// Applies the gain to `chunk` in place. `now` is in seconds.
  mutating func process(_ chunk: inout PCMChunk, now: Double) {
    if now - flagReadAt > 0.5 {
      flagReadAt = now
      flag = HostSpeakerFlag.isOn
    }
    if flag != active {
      active = flag
      gain = 1
      peaks.removeAll()
      since = now
    }
    guard active else { return }

    if let last = peaks.last, now - last.at < 1 {
      peaks[peaks.count - 1].peak = max(last.peak, chunk.peak)
    } else {
      peaks.append((now, chunk.peak))
    }
    peaks.removeAll { now - $0.at > 20 }

    let loudest = peaks.map(\.peak).max() ?? 0
    // Wait for a second of sound before trusting it; hold during silence.
    var target = gain
    if now - since > 1, loudest > 0.002 { target = min(40, max(1, 0.9 / loudest)) }
    if gain > target {
      gain = target
    } else {
      let seconds = Double(chunk.frames) / Double(max(1, chunk.sampleRate))
      gain = min(target, gain * Float(pow(10, 3 * seconds / 20)))  // +3 dB a second
    }
    if chunk.peak * gain > 0.98 { gain = 0.98 / chunk.peak }
    guard gain > 1.001 else { return }

    for i in chunk.samples.indices {
      let v = Float(chunk.samples[i]) * gain
      chunk.samples[i] = Int16(max(-32768, min(32767, v)))
    }
    chunk.peak = min(1, chunk.peak * gain)
  }
}
