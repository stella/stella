import CoreGraphics
import Foundation

/// The app and keyboard receive normalized levels. Keep only the last 2.4 s,
/// sampled at the same cadence as recentSpeech in @stll/ui/speech-level.
nonisolated struct DotScopeSimulation {
  /// Time in milliseconds, level from 0 to 1.
  struct Sample: Decodable {
    let time: Double
    let level: Double
  }

  static let interval = 0.04
  private static let shown = 2400.0
  private var samples: [Sample] = []
  private var lastVoice = 0.0
  private var now = 0.0

  mutating func receive(_ level: Float, elapsed: Double) {
    now += elapsed.isFinite ? max(0, elapsed) * 1000 : 0
    let value = level.isFinite ? min(1, max(0, Double(level))) : 0
    if value >= 0.035 { lastVoice = now }
    samples.append(Sample(time: now, level: value))
    // One sample from before the strip stays: the oldest column may need it.
    while samples.count > 1, samples[1].time < now - Self.shown {
      samples.removeFirst()
    }
  }

  /// The level of each column, oldest first, independently of writing direction.
  func bars(_ columns: Int, still: Bool) -> [Double] {
    if samples.isEmpty || now - lastVoice >= 5000 {
      return Array(repeating: 0, count: columns)
    }
    if still { return Array(repeating: samples.last?.level ?? 0, count: columns) }
    return Self.columns(
      samples, time: now, count: columns, shown: Self.shown, frame: Self.interval * 1000
    )
  }

  /// The same rule as speechColumns in @stll/ui: a column stands for a fixed
  /// stretch of time and shows the mean of its samples, so a finished bar keeps
  /// its shape while it moves along. Both pass speech-columns.fixtures.json.
  static func columns(
    _ samples: [Sample], time: Double, count: Int, shown: Double, frame: Double
  ) -> [Double] {
    let stretch = shown / Double(count)
    let oldest = (time / stretch).rounded(.down) - Double(count) + 1
    var sums = Array(repeating: 0.0, count: count)
    var counts = Array(repeating: 0, count: count)
    for sample in samples {
      let column = Int((sample.time / stretch).rounded(.down) - oldest)
      if sums.indices.contains(column) {
        sums[column] += sample.level
        counts[column] += 1
      }
    }
    var next = 0
    return sums.indices.map { column in
      if counts[column] > 0 { return sums[column] / Double(counts[column]) }
      let middle = (oldest + Double(column) + 0.5) * stretch
      while next < samples.count, samples[next].time < middle {
        next += 1
      }
      guard next > 0 else { return 0 }
      let before = samples[next - 1]
      guard next < samples.count else {
        return middle - before.time <= frame ? before.level : 0
      }
      let after = samples[next]
      let span = after.time - before.time
      guard span <= 3 * frame else { return 0 }
      return before.level + (after.level - before.level) * (middle - before.time) / span
    }
  }

  func cells(in size: CGSize, rtl: Bool, still: Bool, draw: (CGRect, CGFloat) -> Void) {
    let count = Int(size.width / 5)
    let pitch: CGFloat = 4.9
    guard count >= 2, size.height >= 3.8 else { return }
    let radius = min(4, Int((size.height - 3.8) / (2 * pitch)))
    let quiet = now - lastVoice >= 5000
    for (column, level) in bars(count, still: still).enumerated() {
      let columnCenter = CGFloat(rtl ? count - 1 - column : column) + 0.5
      for row in -radius ... radius {
        if quiet, row != 0 { continue }
        let amplitude = level * (Double(radius) + 0.6) - Double(abs(row)) + 0.55
        let power = level == 0 ? 0 : min(1, max(0, amplitude))
        let side: CGFloat = still ? 3.6 : 2.1 + CGFloat(power) * 1.7
        let alpha = quiet ? 0.32 : 0.085 + 0.915 * power
        let left = columnCenter * size.width / CGFloat(count) - side / 2
        let top = size.height / 2 + CGFloat(row) * pitch - side / 2
        draw(CGRect(x: left, y: top, width: side, height: side), CGFloat(alpha))
      }
    }
  }
}
