import UIKit

/// A fixed dot grid reveals three crossing traces driven by the microphone.
struct SpeechWave {
  private(set) var energy: CGFloat = 0
  private var phase: CGFloat = 0

  mutating func receive(_ level: Float?, elapsed: TimeInterval) {
    guard let level, level.isFinite else {
      self = SpeechWave()
      return
    }
    let target = CGFloat(min(1, max(0, (level - 0.045) / 0.955)))
    let dt = min(0.15, max(0, elapsed))
    let response = target > energy ? 0.04 : 0.135
    energy += (target - energy) * CGFloat(1 - exp(-dt / response))
    if energy < 0.008 { energy = 0 }
    if energy > 0 {
      phase += CGFloat(dt) * (4 + energy * 5)
    }
  }

  /// x runs from -1 to 1. Unequal speeds and wavelengths keep the lobes
  /// from meeting at the same point on every syllable.
  func offset(x: CGFloat, strand: Int) -> CGFloat {
    guard energy > 0 else { return 0 }
    let amplitude = sqrt(energy) * (1 - x * x)
    let bend = sin(4 * x + phase * 0.67)
    switch strand {
    case 0: return amplitude * sin(8 * x - phase + bend)
    case 1: return amplitude * 0.82 * sin(10 * x + phase * 0.73 - bend)
    default: return amplitude * 0.55 * cos(13 * x - phase * 1.23 + bend)
    }
  }
}

final class KeyboardWaveformView: UIView {
  private static let pitch: CGFloat = 2.7
  private let trace = CAShapeLayer()
  private let fade = CAGradientLayer()
  private var wave = SpeechWave()
  private var lastUpdate: CFTimeInterval?
  private var gridSize = CGSize.zero

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = KeyboardPalette.accessoryCapsule
    layer.cornerCurve = .continuous
    clipsToBounds = true
    fade.startPoint = CGPoint(x: 0, y: 0.5)
    fade.endPoint = CGPoint(x: 1, y: 0.5)
    fade.colors = [UIColor.clear, .black, .black, .clear].map { $0.cgColor }
    trace.fillColor = nil
    trace.lineWidth = Self.pitch * 1.35
    trace.mask = fade
    layer.addSublayer(trace)
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: KeyboardWaveformView, _) in
      view.trace.strokeColor = UIColor.label.resolvedColor(with: view.traitCollection).cgColor
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.size != gridSize, bounds.width > 0, bounds.height > 0 else { return }
    gridSize = bounds.size
    layer.cornerRadius = bounds.height / 2
    trace.frame = bounds
    trace.strokeColor = UIColor.label.resolvedColor(with: traitCollection).cgColor
    fade.frame = bounds
    let edge = min(0.45, 24 / bounds.width)
    fade.locations = [0, NSNumber(value: Double(edge)), NSNumber(value: Double(1 - edge)), 1]

    let grid = CAShapeLayer()
    grid.frame = bounds
    grid.fillColor = nil
    grid.strokeColor = UIColor.black.cgColor
    grid.lineWidth = 1.65
    grid.lineCap = .round
    grid.lineDashPattern = [0.05, NSNumber(value: Double(Self.pitch - 0.05))]
    let dots = CGMutablePath()
    for row in -5...5 {
      let y = bounds.midY + CGFloat(row) * Self.pitch
      dots.move(to: CGPoint(x: 0, y: y))
      dots.addLine(to: CGPoint(x: bounds.width, y: y))
    }
    grid.path = dots
    fade.mask = grid
    drawTrace(animated: false)
  }

  func update(level: Float?) {
    let now = CACurrentMediaTime()
    let elapsed = lastUpdate.map { now - $0 } ?? 0.08
    lastUpdate = level == nil ? nil : now
    let wasSilent = wave.energy == 0
    wave.receive(level, elapsed: elapsed)
    let reduced = UIAccessibility.isReduceMotionEnabled
    if wasSilent && wave.energy == 0 && level != nil && !reduced && trace.opacity == 1 { return }
    drawTrace(animated: level != nil && !reduced)
  }

  private func drawTrace(animated: Bool) {
    guard !bounds.isEmpty else { return }
    let path = CGMutablePath()
    let reduced = UIAccessibility.isReduceMotionEnabled
    let radius = reduced ? 0 : min(5 * Self.pitch, bounds.midY * 0.85)
    for strand in 0..<3 {
      for x in stride(from: CGFloat.zero, through: bounds.width, by: Self.pitch) {
        let position = x / bounds.midX - 1
        let y = bounds.midY + radius * wave.offset(x: position, strand: strand)
        let point = CGPoint(x: x, y: y)
        if x == 0 { path.move(to: point) } else { path.addLine(to: point) }
      }
    }
    if animated, let from = trace.presentation()?.path ?? trace.path {
      let animation = CABasicAnimation(keyPath: "path")
      animation.fromValue = from
      animation.toValue = path
      animation.duration = 0.08
      trace.add(animation, forKey: "path")
    } else {
      trace.removeAnimation(forKey: "path")
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    trace.opacity = reduced ? 0.35 + Float(wave.energy) * 0.65 : 1
    trace.path = path
    CATransaction.commit()
  }
}
