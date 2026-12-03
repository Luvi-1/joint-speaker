import Accelerate

/// Finds when a sound-check click arrives in a microphone recording.
/// Works on the energy envelope, so it doesn't care about the click's carrier
/// phase (browser and native speakers start their triangle waves differently).
enum ClickDetector {
    /// The click every speaker plays: 1046 Hz triangle, 2 ms attack, ~75/s decay.
    static func clickSamples(sampleRate: Double, lengthMs: Double = 40) -> [Float] {
        let n = Int(sampleRate * lengthMs / 1_000)
        return (0 ..< n).map { i in
            let sec = Float(Double(i) / sampleRate)
            let env: Float = sec < 0.002 ? sec / 0.002 : expf(-(sec - 0.002) * 75)
            let phase = fmodf(sec * 1046, 1)
            return (4 * fabsf(phase - 0.5) - 1) * env
        }
    }

    /// 1 ms moving average of the squared signal. Output[i] covers input[i ..< i + w].
    static func envelope(_ x: [Float], sampleRate: Double) -> [Float] {
        let w = max(1, Int(sampleRate / 1_000))
        guard x.count >= w else { return [] }
        var sq = [Float](repeating: 0, count: x.count)
        vDSP_vsq(x, 1, &sq, 1, vDSP_Length(x.count))
        var out = [Float](repeating: 0, count: x.count - w + 1)
        var acc = sq[0 ..< w].reduce(0, +)
        out[0] = acc
        for i in 1 ..< out.count {
            acc += sq[i + w - 1] - sq[i - 1]
            out[i] = acc
        }
        return out
    }

    /// Sample index in `recording` where a click starts, searched in `from ..< to`.
    /// Returns nil when nothing click-shaped stands clearly above the noise.
    static func onset(in recording: [Float], from: Int, to: Int, sampleRate: Double) -> Double? {
        let template = envelope(clickSamples(sampleRate: sampleRate), sampleRate: sampleRate)
        let lo = max(0, from)
        let hi = min(recording.count, to + template.count + Int(sampleRate / 1_000))
        guard hi - lo > template.count * 2 else { return nil }
        let env = envelope(Array(recording[lo ..< hi]), sampleRate: sampleRate)
        let lags = env.count - template.count + 1
        guard lags > 2 else { return nil }
        var corr = [Float](repeating: 0, count: lags)
        vDSP_conv(env, 1, template, 1, &corr, 1, vDSP_Length(lags), vDSP_Length(template.count))

        var peak: Float = 0
        var peakIndex: vDSP_Length = 0
        vDSP_maxvi(corr, 1, &peak, &peakIndex, vDSP_Length(lags))
        let sorted = corr.sorted()
        let median = sorted[sorted.count / 2]
        guard peak > 0, peak > median * 8 else { return nil }

        // Parabolic interpolation for a sub-sample peak.
        let p = Int(peakIndex)
        var frac = 0.0
        if p > 0, p < lags - 1 {
            let a = Double(corr[p - 1]), b = Double(corr[p]), c = Double(corr[p + 1])
            let denom = a - 2 * b + c
            if denom < 0 { frac = 0.5 * (a - c) / denom }
        }
        return Double(lo + p) + frac
    }

    /// Median after rejecting points more than 3 ms from the raw median.
    /// Nil when fewer than `minCount` agree, so one stray noise doesn't move a phone.
    static func robustMedian(_ values: [Double], minCount: Int) -> Double? {
        guard !values.isEmpty else { return nil }
        let m = median(values)
        let kept = values.filter { abs($0 - m) <= 3 }
        return kept.count >= minCount ? median(kept) : nil
    }

    private static func median(_ v: [Double]) -> Double {
        let s = v.sorted()
        return s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
    }
}
