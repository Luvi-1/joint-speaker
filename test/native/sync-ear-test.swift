// Checks the iPhone app's Auto-sync measuring (SyncEar) on a Mac with a
// made-up recording: phones with known hidden delays, an unknown microphone
// delay, echoes and room noise.
//
// Run from the repository root:
//   swiftc -O -parse-as-library ios/JointSpeaker/SyncEar.swift ios/JointSpeaker/SpeakerBuffer.swift ios/Shared/ServerClock.swift \
//     test/native/sync-ear-test.swift -o /tmp/sync-ear-test && /tmp/sync-ear-test

import Foundation

@main
struct SyncEarTest {
  static func main() {
    var failures = 0
    func check(_ ok: Bool, _ what: String) {
      print(ok ? "ok   " : "FAIL ", what)
      if !ok { failures += 1 }
    }
    var seed: UInt64 = 2024
    func random() -> Double {
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      return Double(seed >> 11) / Double(1 << 53)
    }
    func gaussian() -> Double { (-2 * log(max(random(), 1e-12))).squareRoot() * cos(2 * Double.pi * random()) }

    for rate in [48000.0, 44100.0] {
      let probes = [SyncEar.makeProbe(rate: rate, variant: 0), SyncEar.makeProbe(rate: rate, variant: 1)]
      let slotMs = 850.0
      let micDelayMs = 31.4  // unknown to the app; must cancel out
      let phones: [(sid: String, lateMs: Double)] = [
        ("ear", 4), ("friend", 26.5), ("android", 113.2), ("bluetooth", 268), ("eager", -62.7), ("soundbar", 740),
      ]
      let order = ["ear", "friend", "android", "bluetooth", "eager", "soundbar", "ear"]
      func frames(_ ms: Double) -> Double { ms / 1000 * rate }
      var rec = (0..<Int(frames(500 + Double(order.count) * slotMs + 1600))).map { _ in Float(gaussian() * 0.05) }
      let starts = order.indices.map { frames(500 + Double($0) * slotMs) }
      for (k, sid) in order.enumerated() {
        let late = phones.first { $0.sid == sid }!.lateMs
        for (echoMs, gain) in [(0.0, 0.25), (7.3, 0.12), (23.0, 0.06)] {
          let at = Int((starts[k] + frames(late + micDelayMs + echoMs)).rounded())
          for (i, v) in probes[k % 2].samples.enumerated() where at + i >= 0 && at + i < rec.count {
            rec[at + i] += v * Float(gain)
          }
        }
      }
      let slots = order.enumerated().map { k, sid in
        SyncEar.Slot(sid: sid, hit: SyncEar.locate(rec, probes[k % 2], expectAt: starts[k], beforeMs: 300, afterMs: 1100))
      }
      check(slots.allSatisfy(\.hit.heard), "\(Int(rate)) Hz: every phone heard")
      let solved = SyncEar.solve(slots, ref: "ear")
      var worst = 0.0
      for row in solved.rows {
        let want = phones.first { $0.sid == row.sid }!.lateMs - 4
        worst = max(worst, abs((row.delta ?? 999) - want))
      }
      check(solved.ref == "listener" && worst < 0.3, "\(Int(rate)) Hz: every correction right (worst error \(String(format: "%.3f", worst)) ms)")
      check(abs(solved.centre - (4 + micDelayMs)) < 0.5, "\(Int(rate)) Hz: next round is centred on the reference (\(String(format: "%.1f", solved.centre)) ms)")

      // Nothing but noise: nobody is heard.
      let quiet = (0..<Int(frames(3000))).map { _ in Float(gaussian() * 0.05) }
      check(!SyncEar.locate(quiet, probes[0], expectAt: frames(600), beforeMs: 300, afterMs: 1100).heard, "\(Int(rate)) Hz: noise alone is not a phone")
    }

    // The music itself as the probe: Spotify's own sound 12 ms after capture
    // (quiet), this iPhone's party sound at 180 ms, a friend's 7.5 ms later.
    do {
      let refRate = 44100.0
      let micRate = 48000.0
      var music = [Float](repeating: 0, count: Int(refRate * 5))
      var low = 0.0
      for i in music.indices {
        low += (gaussian() - low) * 0.15  // more bass than treble, like music
        music[i] = Float(low * (0.6 + 0.4 * sin(Double(i) / refRate * 2 * Double.pi * 2)))
      }
      func heard(_ ms: Double) -> Float {  // the music at microphone time `ms`
        let at = ms / 1000 * refRate
        let whole = Int(at)
        guard whole >= 0, whole + 1 < music.count else { return 0 }
        return music[whole] + (music[whole + 1] - music[whole]) * Float(at - Double(whole))
      }
      let micStart = 1500.0
      let mic = (0..<Int(micRate * 3)).map { i -> Float in
        let t = micStart + Double(i) / micRate * 1000
        return 0.1 * heard(t - 12) + 1.0 * heard(t - 180) + 0.4 * heard(t - 187.5) + Float(gaussian() * 0.02)
      }
      let echoes = SyncEar.echoScan(mic: mic, micRate: micRate, micStartMs: 9000 + micStart, ref: music, refRate: refRate, refStartMs: 9000)
      let text = echoes.map { String(format: "%.1f ms x%.2f", $0.lagMs, $0.level) }.joined(separator: ", ")
      func found(_ ms: Double, _ level: Double) -> Bool {
        echoes.contains { abs($0.lagMs - ms) < 0.3 && abs($0.level - level) < level * 0.35 }
      }
      check(found(180, 1) && found(187.5, 0.4) && found(12, 0.1), "finds every copy of the music at the microphone (\(text))")
      // The loudness against the music itself, which stays comparable from scan to scan.
      func gain(_ ms: Double) -> Double { echoes.first { abs($0.lagMs - ms) < 0.3 }?.gain ?? 0 }
      check(
        abs(gain(180) - 1) < 0.3 && abs(gain(187.5) - 0.4) < 0.15 && abs(gain(12) - 0.1) < 0.05,
        "and how loud each copy is (\(String(format: "%.2f, %.2f, %.2f", gain(180), gain(187.5), gain(12))))")

      // A feedback loop: the captured music contains itself again 230 ms later.
      let clean = Array(music[0..<Int(refRate * 3)])
      let plain = SyncEar.selfEcho(clean, rate: refRate, fromMs: 130, toMs: 290)
      check((plain?.gain ?? 0) < 0.25, "music that doesn't repeat shows no feedback (\(String(format: "%.2f", plain?.gain ?? 0)))")
      var looped = clean
      let lag = Int(0.230 * refRate)
      for i in lag..<looped.count { looped[i] += 0.5 * looped[i - lag] }
      let loop = SyncEar.selfEcho(looped, rate: refRate, fromMs: 130, toMs: 290)
      check(
        loop != nil && abs(loop!.lagMs - 230) < 0.5 && loop!.gain > 0.3,
        "a feedback loop is found (\(loop.map { String(format: "%.1f ms, strength %.2f", $0.lagMs, $0.gain) } ?? "nothing"))")
      // A short stretch, as checked while this iPhone is paused for a moment.
      let short = SyncEar.selfEcho(Array(looped[Int(refRate)..<Int(refRate * 2.24)]), rate: refRate, fromMs: 130, toMs: 290)
      check(short != nil && abs(short!.lagMs - 230) < 0.5, "also in 1.2 seconds of sound")
    }

    // As measured on a real iPhone: the listener's own probe overloads its
    // microphone, and falls inside the window in which the other phone is
    // looked for. The other phone is a hundred times quieter.
    do {
      let rate = 48000.0
      let probes = [SyncEar.makeProbe(rate: rate, variant: 0), SyncEar.makeProbe(rate: rate, variant: 1)]
      func frames(_ ms: Double) -> Double { ms / 1000 * rate }
      let order = ["me", "friend", "me"]
      let late = ["me": 75.0, "friend": 131.5]
      var rec = (0..<Int(frames(500 + 3 * 850 + 1600))).map { _ in Float(gaussian() * 0.002) }
      let starts = order.indices.map { frames(500 + Double($0) * 850) }
      for (k, sid) in order.enumerated() {
        for (echoMs, gain) in [(0.0, 1.0), (6.1, 0.4), (19.0, 0.2)] {
          let at = Int((starts[k] + frames(late[sid]! + echoMs)).rounded())
          let level = Float(gain) * (sid == "me" ? 6 : 0.03)
          for (i, v) in probes[k % 2].samples.enumerated() where at + i >= 0 && at + i < rec.count { rec[at + i] += v * level }
        }
      }
      rec = rec.map { max(-1, min(1, $0)) }  // the microphone can't go past full scale
      let alone = SyncEar.locate(rec, probes[1], expectAt: starts[1], beforeMs: 300, afterMs: 1100)
      let turns = order.enumerated().map { k, sid in (sid: sid, expectAt: starts[k], variant: k % 2) }
      let slots = SyncEar.locateRound(rec, probes: probes, turns: turns, ref: "me", beforeMs: 300, afterMs: 1100)
      let solved = SyncEar.solve(slots, ref: "me")
      let delta = solved.rows.first { $0.sid == "friend" }?.delta ?? 999
      check(
        slots.allSatisfy(\.hit.heard) && abs(delta - 56.5) < 0.3,
        "a quiet phone is heard next to the listener's own overloading probe (found \(String(format: "%.2f", delta)) ms, truth 56.50; "
          + "looked for by itself: \(alone.heard ? "heard" : "not heard"), snr \(Int(alone.snr)))")
      // The same room with the friend's phone silent: the listener's own probe
      // must not be taken for it.
      var mute = (0..<rec.count).map { _ in Float(gaussian() * 0.002) }
      for k in [0, 2] {
        for (echoMs, gain) in [(0.0, 1.0), (6.1, 0.4), (19.0, 0.2)] {
          let at = Int((starts[k] + frames(75 + echoMs)).rounded())
          for (i, v) in probes[0].samples.enumerated() where at + i >= 0 && at + i < mute.count { mute[at + i] += v * Float(gain) * 6 }
        }
      }
      mute = mute.map { max(-1, min(1, $0)) }
      let silentAlone = SyncEar.locate(mute, probes[1], expectAt: starts[1], beforeMs: 300, afterMs: 1100)
      let silent = SyncEar.locateRound(mute, probes: probes, turns: turns, ref: "me", beforeMs: 300, afterMs: 1100)
      check(
        silent[0].hit.heard && !silent[1].hit.heard && silent[2].hit.heard,
        "a silent phone is not heard, whatever the listener's own probe does (looked for by itself: "
          + "\(silentAlone.heard ? "heard" : "not heard"), snr \(Int(silentAlone.snr)); with the own probe left out: snr \(Int(silent[1].hit.snr)))")
      // The narrow second round, centred on the listener.
      let narrow = SyncEar.locateRound(
        rec, probes: probes, turns: turns.map { (sid: $0.sid, expectAt: $0.expectAt + frames(75), variant: $0.variant) }, ref: "me",
        beforeMs: 80, afterMs: 80)
      check(
        narrow.allSatisfy(\.hit.heard) && abs(narrow[1].hit.ms - narrow[0].hit.ms - 56.5) < 0.3,
        "...and in the narrow second round (\(String(format: "%.2f", narrow[1].hit.ms - narrow[0].hit.ms)) ms)")
    }

    // A silent listener: line the others up on the middle phone.
    let hit = { (ms: Double) in SyncEar.Hit(ms: ms, snr: 40, heard: true) }
    let solved = SyncEar.solve([.init(sid: "a", hit: hit(100)), .init(sid: "b", hit: hit(130)), .init(sid: "c", hit: hit(90))], ref: nil)
    check(solved.ref == "middle" && solved.rows.map(\.delta) == [0, 30, -10], "silent listener: phones line up on the middle one")

    print(failures == 0 ? "\nAll passed." : "\n\(failures) FAILED.")
    exit(failures == 0 ? 0 : 1)
  }
}
