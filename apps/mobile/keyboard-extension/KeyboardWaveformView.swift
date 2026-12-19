import UIKit

/// A fixed dot grid clips an animated envelope. Only microphone snapshots
/// advance the trace, so silence and a missing sample never generate motion.
final class KeyboardWaveformView: UIView {
  private static let pitch: CGFloat = 2.7
  private let trace = CAShapeLayer()
  private let fade = CAGradientLayer()
  private var levels: [CGFloat] = []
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
    trace.lineWidth = Self.pitch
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
    if let level {
      levels.insert(CGFloat(min(1, max(0, level))), at: 0)
      if levels.count > 48 { levels.removeLast() }
    } else {
      levels.removeAll(keepingCapacity: true)
    }
    drawTrace(animated: level != nil && !UIAccessibility.isReduceMotionEnabled)
  }

  private func drawTrace(animated: Bool) {
    guard !bounds.isEmpty else { return }
    let path = CGMutablePath()
    let reduced = UIAccessibility.isReduceMotionEnabled
    for x in stride(from: CGFloat.zero, through: bounds.width, by: Self.pitch) {
      // Spread each sample across several columns, newest at the center.
      let age = abs(x - bounds.midX) / max(9, bounds.width / 80)
      let index = Int(age)
      let current = index < levels.count ? levels[index] : 0
      let previous = index + 1 < levels.count ? levels[index + 1] : 0
      let energy = current + (previous - current) * (age - CGFloat(index))
      let height = reduced ? 1 : 1 + energy * 14
      path.move(to: CGPoint(x: x, y: bounds.midY - height))
      path.addLine(to: CGPoint(x: x, y: bounds.midY + height))
    }
    if animated, let from = trace.presentation()?.path ?? trace.path {
      let animation = CABasicAnimation(keyPath: "path")
      animation.fromValue = from
      animation.toValue = path
      animation.duration = 0.09
      trace.add(animation, forKey: "path")
    } else {
      trace.removeAnimation(forKey: "path")
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    trace.opacity = reduced ? 0.35 + Float(levels.first ?? 0) * 0.65 : 1
    trace.path = path
    CATransaction.commit()
  }
}
