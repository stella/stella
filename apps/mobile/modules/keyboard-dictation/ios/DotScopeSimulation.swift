// Adapted from anomalyco/hex ios/HEXShared/DotScope.swift
// c0d3ba8d8d5f5c781ec75dcdb94eac534129ab1d (MIT, see NOTICE).
// Only the audio simulation is shared. Both hosts draw into their existing UIKit surfaces.
import Foundation

nonisolated struct DotScopeAutoLevel: Equatable, Sendable {
    private static let minSpan: Float = 16.0
    private static let range: Float = 24.0
    private static let roomMargin: Float = 5.0
    private static let attack: Float = 0.04
    private static let roomFall: Float = 0.30
    private static let roomRise: Float = 6.0

    var peak: Float = -30.0
    var room: Float = -55.0

    mutating func step(loudness: Float, dt: Float, release: Float, noiseFloor: Float) -> Float {
        let db = max(loudness, -120.0)
        func follow(_ value: inout Float, _ target: Float, _ time: Float) {
            value += (target - value) * (1.0 - exp(-dt / max(time, 1e-3)))
        }
        follow(&room, db, db < room ? Self.roomFall : Self.roomRise)
        let lowest = max(room, noiseFloor) + Self.minSpan
        if db > peak {
            follow(&peak, db, Self.attack)
        } else {
            follow(&peak, lowest, release)
        }
        peak = max(peak, lowest)
        let low = max(max(room, noiseFloor) + Self.roomMargin, peak - Self.range)
        return min(1.0, max(0.0, (db - low) / max(peak - low, 1.0)))
    }
}

nonisolated struct DotScopeSimulation {
    private static let stepDt: Float = 1.0 / 240.0
    private static let historyCount = 512
    private static let speeds: (Float, Float, Float, Float) = (0.8, 1.25, 1.85, 2.6)
    private static let baseWeights: (Float, Float, Float, Float) = (0.55, 0.42, 0.30, 0.20)
    private static let spatialFreqs: (Float, Float, Float, Float) = (1.4, 2.4, 3.8, 5.6)
    private static let tau: Float = 2.0 * .pi

    private struct Voice {
        var level: Float = 0
        var reservoir: Float = 0
        var energy: Float = 0
        var kick: Float = 0
        var kickVelocity: Float = 0
        var band: Float = 0

        mutating func step(raw: Float, h: Float) {
            let previous = level
            let tLevel: Float = raw > level ? 0.035 : 0.095
            level += (raw - level) * (1.0 - exp(-h / tLevel))
            let rise = max(0.0, (level - previous) / h)
            reservoir += (1.75 * level * level - reservoir / 1.8) * h
            energy = 1.0 - exp(-reservoir * 1.45)
            let w: Float = 2.0 * .pi * 1.3
            let z: Float = 0.22
            kickVelocity += (-w * w * kick - 2.0 * z * w * kickVelocity + 15.0 * rise + 2.2 * level) * h
            kick += kickVelocity * h
            let tBand: Float = raw > band ? 0.025 : 0.14
            band += (raw - band) * (1.0 - exp(-h / tBand))
        }
    }

    private struct Trace {
        var envelope: Float = 0
        var amplitude: Float = 0
        var amplitudeVelocity: Float = 0
        var glowFast: Float = 0
        var glowSpring: Float = 0
        var glowSpringVelocity: Float = 0
        var glowSlow: Float = 0
        var glow: Float = 0
        var phases: SIMD4<Float>
        var history: [Float]
        var head: Int = 0

        init(phases: SIMD4<Float>) {
            self.phases = phases
            self.history = Array(repeating: 0, count: DotScopeSimulation.historyCount * 5)
        }

        mutating func tick(voice: Voice, live: Float, h: Float) {
            func follow(_ value: inout Float, _ target: Float, _ rise: Float, _ fall: Float) {
                let t = target > value ? rise : fall
                value += (target - value) * (1.0 - exp(-h / max(t, 1e-4)))
            }
            follow(&envelope, voice.level, 0.022, 0.15)
            let w = DotScopeSimulation.tau * 6.5
            let z: Float = 0.52
            amplitudeVelocity += (-w * w * (amplitude - envelope) - 2.0 * z * w * amplitudeVelocity) * h
            amplitude += amplitudeVelocity * h

            follow(&glowFast, voice.level, 0.045, 0.13)
            let gw = DotScopeSimulation.tau * 3.6
            let gz: Float = 0.50
            glowSpringVelocity += (-gw * gw * (glowSpring - glowFast) - 2.0 * gz * gw * glowSpringVelocity) * h
            glowSpring += glowSpringVelocity * h
            follow(&glowSlow, voice.level, 0.15, 0.70)

            let swell = 0.8 * max(0.0, glowSpring - 0.25) + 0.04 * max(-0.5, voice.kick)
            glow = min(1.15, max(0.0, swell) + 0.42 * glowSlow + 0.20 * voice.energy) * live

            let go = 0.6 + 1.1 * min(1.0, envelope * 1.6)
            let s = DotScopeSimulation.speeds
            let stepFactors = SIMD4<Float>(s.0, s.1, s.2, s.3) * (h * DotScopeSimulation.tau * go)
            phases += stepFactors
            for lane in 0..<4 where phases[lane] >= DotScopeSimulation.tau {
                phases[lane] = phases[lane].truncatingRemainder(dividingBy: DotScopeSimulation.tau)
            }

            let emphasis = 0.35 + 0.65 * min(2.0, voice.band / (voice.band + 0.06))
            let offset = head * 5
            let amp = max(0.0, amplitude) * live
            let b = DotScopeSimulation.baseWeights
            history[offset] = amp
            history[offset + 1] = amp * b.0 * emphasis
            history[offset + 2] = amp * b.1 * emphasis
            history[offset + 3] = amp * b.2 * emphasis
            history[offset + 4] = amp * b.3 * emphasis
            head = (head + 1) % DotScopeSimulation.historyCount
        }

        func past(delay: Float, channel: Int) -> Float {
            let count = DotScopeSimulation.historyCount
            let d = min(delay / DotScopeSimulation.stepDt, Float(count - 2))
            let i = Int(floor(d))
            let k = d - Float(i)
            let a = (head + 2 * count - 1 - i) % count
            let b = (a + count - 1) % count
            return history[a * 5 + channel] * (1.0 - k) + history[b * 5 + channel] * k
        }
    }
    private var auto = DotScopeAutoLevel()
    private var voices = (Voice(), Voice())
    private var traces = (
        Trace(phases: SIMD4<Float>(0.1, 1.7, 3.3, 4.6)),
        Trace(phases: SIMD4<Float>(2.4, 0.6, 5.1, 1.9))
    )
    private var live: Float = 0
    private var carrier: Float = 0
    private var pending: Float = 0

    mutating func receive(_ level: Float, elapsed: TimeInterval) {
        guard elapsed.isFinite else { return }
        let input = level.isFinite ? min(1, max(0, level)) : 0
        let db: Float = input <= 0.001 ? -90 : -54 + 34 * input
        let h = Self.stepDt
        pending += min(0.1, max(0, Float(elapsed)))
        while pending >= h {
            pending -= h
            let raw = min(1, auto.step(loudness: db, dt: h, release: 3, noiseFloor: -60) * 1.18)
            voices.0.step(raw: raw, h: h)
            voices.1.step(raw: raw * 0.85, h: h)
            live += (1 - live) * (1 - exp(-h / 0.22))
            traces.0.tick(voice: voices.0, live: live, h: h)
            traces.1.tick(voice: voices.1, live: live, h: h)
            carrier += Self.tau * (0.14 + 0.22 * voices.0.energy) * h
            if carrier >= Self.tau { carrier -= Self.tau }
        }
    }

    var glow: Float { min(1, (traces.0.glow + traces.1.glow) * 0.5) }

    // The delay is measured from the centre. Syllables propagate outwards.
    func offset(x: Float, width: Float, second: Bool) -> Float {
        let trace = second ? traces.1 : traces.0
        let xn = (x + 1) * 0.5
        let delay = abs(x) * width * 0.5 / 210
        let p = trace.phases
        let sf = Self.spatialFreqs
        let a = trace.past(delay: delay, channel: 0)
        var spread: Float = 0
        spread += trace.past(delay: delay, channel: 1) * sin(Self.tau * sf.0 * xn - p[0])
        spread += trace.past(delay: delay, channel: 2) * sin(Self.tau * sf.1 * xn - p[1])
        spread += trace.past(delay: delay, channel: 3) * sin(Self.tau * sf.2 * xn - p[2])
        spread += trace.past(delay: delay, channel: 4) * sin(Self.tau * sf.3 * xn - p[3])
        let reach = 1 - 0.48 * x * x
        let helix = (0.08 + 0.55 * a * reach) * sin(Self.tau * 2.1 * xn - carrier)
        let y = tanh(helix + 0.72 * spread * reach) * min(1, (1 - abs(x)) * 5)
        return second ? -y : y
    }
}
