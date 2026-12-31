import CoreGraphics
import Foundation

/// The app and keyboard receive normalized levels. Keep only the last 2.4 s,
/// sampled at the same cadence as recentSpeech in @stll/ui/speech-level.
nonisolated struct DotScopeSimulation {
  static let interval = 0.04
  private var history: [(time: Double, level: Double)] = []
  private var lastVoice = 0.0
  private var now = 0.0

  mutating func receive(_ level: Float, elapsed: Double) {
    now += elapsed.isFinite ? max(0, elapsed) : 0
    let value = level.isFinite ? min(1, max(0, Double(level))) : 0
    if value >= 0.035 { lastVoice = now }
    history.append((now, value))
    while history.count > 60 || (history.first?.time ?? now) < now - 2.4 {
      history.removeFirst()
    }
  }

  /// Position runs from oldest to newest, independently of writing direction.
  func sample(_ position: Double, still: Bool) -> Double {
    guard let first = history.first, now - lastVoice < 5 else { return 0 }
    if still { return history.last?.level ?? 0 }
    let time = first.time + (now - first.time) * position
    guard let index = history.firstIndex(where: { $0.time >= time }) else {
      return history.last?.level ?? 0
    }
    let next = history[index]
    if index == 0 || time == next.time { return next.level }
    let previous = history[index - 1]
    let span = next.time - previous.time
    guard span > 0, span <= 3 * Self.interval else { return 0 }
    return previous.level + (next.level - previous.level) * (time - previous.time) / span
  }

  func cells(in size: CGSize, rtl: Bool, still: Bool, draw: (CGRect, CGFloat) -> Void) {
    let count = Int(size.width / 5)
    let pitch: CGFloat = 4.9
    guard count >= 2, size.height >= 3.8 else { return }
    let radius = min(4, Int((size.height - 3.8) / (2 * pitch)))
    let quiet = now - lastVoice >= 5
    let dim = (history.last?.level ?? 0) < 0.035
    for column in 0 ..< count {
      let columnCenter = CGFloat(rtl ? count - 1 - column : column) + 0.5
      let level = sample(Double(column) / Double(count - 1), still: still)
      for row in -radius ... radius {
        if quiet, row != 0 { continue }
        let amplitude = level * (Double(radius) + 0.6) - Double(abs(row)) + 0.55
        let power = level == 0 ? 0 : min(1, max(0, amplitude))
        let side: CGFloat = still ? 3.6 : 2.1 + CGFloat(power) * 1.7
        let alpha = quiet ? 0.32 : 0.085 + 0.915 * power * (dim ? 0.28 : 1)
        let left = columnCenter * size.width / CGFloat(count) - side / 2
        let top = size.height / 2 + CGFloat(row) * pitch - side / 2
        draw(CGRect(x: left, y: top, width: side, height: side), CGFloat(alpha))
      }
    }
  }
}
