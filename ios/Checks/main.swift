// Self-check for ClickDetector. Not part of the app target. Run from ios/:
//   swiftc -O JointSpeakerHost/ClickDetector.swift Checks/main.swift -o /tmp/click-check && /tmp/click-check
import Foundation

let sr = 48_000.0
let click = ClickDetector.clickSamples(sampleRate: sr, lengthMs: 100)
var rng = SystemRandomNumberGenerator()

func recording(clicksAtMs: [Double], lengthMs: Double, noise: Float, echoMs: Double, gain: Float) -> [Float] {
    var x = (0 ..< Int(sr * lengthMs / 1_000)).map { _ in Float.random(in: -noise ... noise, using: &rng) }
    for at in clicksAtMs {
        for (delay, g) in [(0.0, gain), (echoMs, gain * 0.4)] {
            // Fractional start so sub-sample accuracy is exercised.
            let start = (at + delay) * sr / 1_000
            let base = Int(start.rounded(.down))
            let frac = Float(start - Double(base))
            for i in 0 ..< click.count - 1 where base + i + 1 < x.count {
                x[base + i + 1] += g * (click[i] * (1 - frac) + click[i + 1] * frac)
            }
        }
    }
    return x
}

var worst = 0.0
for trial in 0 ..< 20 {
    let truth = 300 + Double(trial) * 7.31 // ms
    let x = recording(clicksAtMs: [truth], lengthMs: 900, noise: 0.02, echoMs: 6.5, gain: 0.25)
    let from = Int((truth - 100) * sr / 1_000), to = Int((truth + 250) * sr / 1_000)
    guard let onset = ClickDetector.onset(in: x, from: from, to: to, sampleRate: sr) else {
        fatalError("trial \(trial): click not found")
    }
    let errMs = onset / sr * 1_000 - truth
    worst = max(worst, abs(errMs))
}
print(String(format: "worst onset error over 20 noisy trials with echo: %.3f ms", worst))
precondition(worst < 0.5, "onset error too large")

// Silence (noise only) must not be mistaken for a click.
let quiet = recording(clicksAtMs: [], lengthMs: 900, noise: 0.02, echoMs: 0, gain: 0)
precondition(ClickDetector.onset(in: quiet, from: 4_800, to: 30_000, sampleRate: sr) == nil, "noise detected as click")

precondition(ClickDetector.robustMedian([10, 10.4, 9.8, 10.1, 55], minCount: 4) == 10.05)
precondition(ClickDetector.robustMedian([10, 40, 80], minCount: 2) == nil)
print("ClickDetector checks passed")
