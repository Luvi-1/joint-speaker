import Foundation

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

