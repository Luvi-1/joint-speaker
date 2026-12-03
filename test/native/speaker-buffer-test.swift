// Checks the timing of the iPhone app's own-speaker player (SpeakerBuffer)
// on a Mac, with made-up packets and a made-up audio clock. It can't test what
// iOS does with the sound; it tests that every sample is asked for at the
// right instant.
//
// Run from the repository root:
//   swiftc -O -parse-as-library ios/JointSpeaker/SpeakerBuffer.swift ios/Shared/ServerClock.swift \
//     test/native/speaker-buffer-test.swift -o /tmp/speaker-buffer-test && /tmp/speaker-buffer-test

import Foundation

@main
struct SpeakerBufferTest {
  static var failures = 0

  static func check(_ ok: Bool, _ what: String) {
    print(ok ? "ok   " : "FAIL ", what)
    if !ok { failures += 1 }
  }

  /// A live packet as the server sends it: 512 stereo frames with a click
  /// (one loud sample) every `clickEvery` frames of the stream (0: silence).
  static func packet(seq: Int, rate: Int, capturedAt: Double, clickEvery: Int) -> Data {
    let frames = 512
    var data = Data([1, 2, 0, 0])
    func append<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    append(UInt32(rate))
    append(UInt32(seq))
    append(UInt32(frames))
    append(capturedAt.bitPattern)
    for i in 0..<frames {
      let n = seq * frames + i
      let v: Int16 = clickEvery > 0 && n % clickEvery == 0 ? 16384 : 0
      append(v)
      append(v)
    }
    return data
  }

  /// Plays `seconds` of a stream through the buffer and returns, for every
  /// click that came out, how many ms it was heard after its capture time.
  static func run(
    seconds: Double, rate: Int = 44100, outRate: Double = 48000, delayMs: Double, nudgeMs: Double = 0,
    senderDriftPpm: Double = 0, changeNudgeAt: Double? = nil, newNudge: Double = 0, probeAt: Double? = nil,
    clicks: Bool = true, plan: [(at: Double, v: Double)]? = nil, beepAt: Double? = nil
  ) -> (lags: [(at: Double, ms: Double)], probeHeardAt: Double?, stats: SpeakerBuffer.Stats) {
    let buffer = SpeakerBuffer()
    let offset = 1_700_000_000_000.0  // server ms - local ms
    let latency = 0.031
    buffer.setClock(offset: offset)
    buffer.setDelay(delayMs)
    buffer.setNudge(nudgeMs)
    buffer.setOutput(latency: latency, ioBuffer: 0.005)
    if let probeAt { buffer.addProbe(at: probeAt * 1000 + offset, variant: 0) }
    if let beepAt { buffer.addClick(at: beepAt * 1000 + offset, high: true) }
    // Plan points are given in seconds after the start; the buffer wants server ms.
    if let plan { buffer.setPlan(plan.map { ((100 + $0.at) * 1000 + offset, $0.v) }, jumpAt: 1) }

    let clickEvery = clicks ? rate / 10 : 0  // a click every 100 ms, or none
    let packetSec = 512.0 / Double(rate)
    // A sender whose audio clock runs fast stamps each packet a little later
    // than the sample count alone would say.
    let stampStep = packetSec * 1000 * (1 + senderDriftPpm / 1e6)
    let blockFrames = 480
    var seq = 0
    var lags: [(Double, Double)] = []
    var probeHeardAt: Double?
    var left = [Float](repeating: 0, count: blockFrames)
    var right = [Float](repeating: 0, count: blockFrames)
    var nudge = nudgeMs
    let blocks = Int(seconds * outRate) / blockFrames

    for j in 0..<blocks {
      let hostSec = 100 + Double(j * blockFrames) / outRate
      if let at = changeNudgeAt, nudge != newNudge, hostSec - 100 >= at {
        nudge = newNudge
        buffer.setNudge(newNudge)
      }
      // Packets reach the phone 25 ms after they were captured.
      while 100 + Double(seq) * packetSec + 0.025 <= hostSec {
        let capturedAt = (100 + 0) * 1000 + offset + Double(seq) * stampStep
        buffer.write(packet(seq: seq, rate: rate, capturedAt: capturedAt, clickEvery: clickEvery), arrivedAt: hostSec * 1000)
        seq += 1
      }
      left.withUnsafeMutableBufferPointer { l in
        right.withUnsafeMutableBufferPointer { r in
          buffer.render(hostSec: hostSec, frames: blockFrames, outRate: outRate, left: l.baseAddress!, right: r.baseAddress!)
        }
      }
      for i in 0..<blockFrames {
        let heardMs = (hostSec + Double(i) / outRate + latency) * 1000 + offset
        // The probe fades in from nothing; its first sample above a whisper
        // comes 25 samples (at 48 kHz) after its start.
        if probeAt != nil, probeHeardAt == nil, abs(left[i]) > 0.001 { probeHeardAt = heardMs - 25.0 / 48 }
        // A test click starts at once: its second sample is already above a whisper.
        if beepAt != nil, probeHeardAt == nil, abs(left[i]) > 0.001 { probeHeardAt = heardMs - 1.0 / 48 }
        // A click is one loud sample, spread over two by the resampling; take the louder.
        guard left[i] > 0.2 else { continue }
        if i + 1 < blockFrames, left[i + 1] > left[i] { continue }
        let within = left[i] + (i > 0 ? left[i - 1] : 0) + (i + 1 < blockFrames ? left[i + 1] : 0)
        var exact = heardMs
        if i + 1 < blockFrames, left[i + 1] > 0.01 { exact += Double(left[i + 1] / within) / outRate * 1000 }
        if i > 0, left[i - 1] > 0.01 { exact -= Double(left[i - 1] / within) / outRate * 1000 }
        // Which click was it? The nearest one on the sender's timeline.
        let due = exact - offset + nudge  // when this sound is due, host ms
        let planned = plan.map { SpeakerBuffer.planAt($0.map { ((100 + $0.at) * 1000, $0.v) }, due, fallback: delayMs).v } ?? delayMs
        let sinceStart = exact - ((100 * 1000) + offset) - planned + nudge
        let clickMs = Double(clickEvery) / Double(rate) * 1000 * (1 + senderDriftPpm / 1e6)
        let k = (sinceStart / clickMs).rounded()
        // Reported as the error against the plan: 0 means exactly on time.
        lags.append((hostSec - 100, exact - ((100 * 1000) + offset + k * clickMs) - (plan == nil ? 0 : planned - nudge)))
      }
    }
    return (lags, probeHeardAt.map { ($0 - offset) / 1000 }, buffer.stats(now: (100 + seconds) * 1000))
  }

  static func main() {
    // 1. Every click is heard exactly `delay` after it was captured.
    var r = run(seconds: 6, delayMs: 180)
    var settled = r.lags.filter { $0.at > 1 }
    var worst = settled.map { abs($0.ms - 180) }.max() ?? 99
    check(settled.count > 40 && worst < 0.05, "clicks heard 180 ms after capture (worst error \(String(format: "%.3f", worst)) ms, \(settled.count) clicks)")
    // The only empty blocks are the first ones, before the first sound is due.
    check(r.stats.jumps == 0 && r.stats.dropped <= 22, "no skips or gaps once playing (jumps \(r.stats.jumps), empty blocks at the start \(r.stats.dropped))")
    check(r.stats.need != nil && abs(r.stats.need! - (25 + 31 + 10 + 15)) < 12, "reports the delay it needs (\(r.stats.need.map { String(format: "%.0f", $0) } ?? "nil") ms)")

    // 2. Same at 48 kHz in, 44.1 kHz out.
    r = run(seconds: 6, rate: 48000, outRate: 44100, delayMs: 90)
    settled = r.lags.filter { $0.at > 1 }
    worst = settled.map { abs($0.ms - 90) }.max() ?? 99
    check(settled.count > 40 && worst < 0.05, "other sample rates (worst error \(String(format: "%.3f", worst)) ms)")

    // 3. A timing offset of +50 ms plays everything 50 ms earlier.
    r = run(seconds: 6, delayMs: 180, nudgeMs: 50)
    settled = r.lags.filter { $0.at > 1 }
    worst = settled.map { abs($0.ms - 130) }.max() ?? 99
    check(settled.count > 40 && worst < 0.05, "timing +50 ms plays 50 ms earlier (worst error \(String(format: "%.3f", worst)) ms)")

    // 4. A sender whose clock runs 300 ppm fast is followed without skips.
    r = run(seconds: 30, delayMs: 180, senderDriftPpm: 300)
    settled = r.lags.filter { $0.at > 3 }
    worst = settled.map { abs($0.ms - 180) }.max() ?? 99
    check(settled.count > 200 && worst < 0.7 && r.stats.jumps == 0, "follows a drifting sender (worst error \(String(format: "%.3f", worst)) ms, jumps \(r.stats.jumps))")

    // 5. Auto-sync changes the timing mid-stream: it lands on the new timing.
    r = run(seconds: 8, delayMs: 180, changeNudgeAt: 3, newNudge: -40)
    let after = r.lags.filter { $0.at > 4.5 }
    worst = after.map { abs($0.ms - 220) }.max() ?? 99
    check(after.count > 25 && worst < 0.05, "a timing change takes effect (worst error \(String(format: "%.3f", worst)) ms)")

    // 6. An Auto-sync probe starts at the moment it was asked for.
    r = run(seconds: 4, delayMs: 180, nudgeMs: 20, probeAt: 102.0, clicks: false)
    let probeError = r.probeHeardAt.map { abs(($0 - (102.0 - 0.020)) * 1000) } ?? 99
    check(probeError < 0.3, "probe heard at its turn, less this iPhone's timing (error \(String(format: "%.3f", probeError)) ms)")

    // 7. The probe is the same sound the web page listens for. The numbers
    // come from makeProbe(48000, 1, variant) in public/calibrate.js.
    for (variant, wantSum) in [(0, -0.0249), (1, -0.0294)] {
      let probe = SpeakerBuffer.makeProbe(rate: 48000, variant: variant)
      var energy = 0.0
      var sum = 0.0
      for (i, v) in probe.enumerated() {
        energy += Double(v) * Double(v)
        sum += Double(v) * Double(i % 7 + 1)
      }
      check(
        probe.count == 14401 && abs(energy - 2698.4999) < 0.01 && abs(sum - wantSum) < 0.002,
        "probe \(variant) matches the web page's (energy \(String(format: "%.4f", energy)), checksum \(String(format: "%.4f", sum)))")
    }

    // 7b. A test click ("Play test clicks") starts at the moment it was asked
    // for, less this iPhone's timing, like every other phone's.
    r = run(seconds: 4, delayMs: 180, nudgeMs: 20, clicks: false, beepAt: 102.0)
    let beepError = r.probeHeardAt.map { abs(($0 - (102.0 - 0.020)) * 1000) } ?? 99
    check(beepError < 0.05, "test click heard at its moment, less this iPhone's timing (error \(String(format: "%.3f", beepError)) ms)")

    // 8. The party's delay slides from 180 to 140 ms between 3 s and ~16 s:
    // every click lands exactly where the shared plan says, during the slide too.
    r = run(seconds: 20, delayMs: 180, plan: [(0, 180), (3, 180), (3 + 40 / 3.0, 140)])
    let sliding = r.lags.filter { $0.at > 1 }
    worst = sliding.map { abs($0.ms) }.max() ?? 99
    check(sliding.count > 150 && worst < 0.1 && r.stats.jumps == 0, "follows the shared delay plan while it slides (worst error \(String(format: "%.3f", worst)) ms, jumps \(r.stats.jumps))")

    // 9. Same with this iPhone's timing offset set.
    r = run(seconds: 20, delayMs: 180, nudgeMs: 30, plan: [(0, 180), (3, 180), (3 + 40 / 3.0, 140)])
    worst = r.lags.filter { $0.at > 1 }.map { abs($0.ms) }.max() ?? 99
    check(worst < 0.1, "...and with a timing offset (worst error \(String(format: "%.3f", worst)) ms)")

    print(failures == 0 ? "\nAll passed." : "\n\(failures) FAILED.")
    exit(failures == 0 ? 0 : 1)
  }
}
