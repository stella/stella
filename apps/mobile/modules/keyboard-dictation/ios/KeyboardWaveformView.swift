import UIKit

@MainActor
private final class MeterClock: NSObject {
  weak var owner: KeyboardWaveformView?

  @objc func tick(_ link: CADisplayLink) {
    guard let owner else { link.invalidate(); return }
    owner.drawFrame(at: link.targetTimestamp)
  }
}

final class KeyboardWaveformView: UIView {
  private static let pitch: CGFloat = 2.7
  private let trace = CAShapeLayer()
  private let fade = CAGradientLayer()
  private var wave: DotScopeSimulation?
  private var level: Float?
  private var clock: CADisplayLink?
  private var lastUpdate: CFTimeInterval?
  private var gridSize = CGSize.zero

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    layer.cornerCurve = .continuous
    clipsToBounds = true
    fade.startPoint = CGPoint(x: 0, y: 0.5)
    fade.endPoint = CGPoint(x: 1, y: 0.5)
    fade.colors = [UIColor.clear, .black, .black, .clear].map { $0.cgColor }
    trace.strokeColor = UIColor.label.resolvedColor(with: traitCollection).cgColor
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
    drawTrace()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refreshClock()
  }

  func update(level: Float?) {
    self.level = level.flatMap { $0.isFinite ? min(1, max(0, $0)) : nil }
    refreshClock()
  }

  private func refreshClock() {
    guard window != nil, level != nil, !UIAccessibility.isReduceMotionEnabled else {
      clock?.invalidate()
      clock = nil
      lastUpdate = nil
      wave = nil
      if window != nil { drawTrace() }
      return
    }
    guard clock == nil else { return }
    wave = DotScopeSimulation()
    let target = MeterClock()
    target.owner = self
    let link = CADisplayLink(target: target, selector: #selector(MeterClock.tick(_:)))
    link.preferredFramesPerSecond = 60
    link.add(to: .main, forMode: .common)
    clock = link
  }

  fileprivate func drawFrame(at timestamp: CFTimeInterval) {
    guard let level, !UIAccessibility.isReduceMotionEnabled else {
      refreshClock()
      return
    }
    wave?.receive(level, elapsed: lastUpdate.map { timestamp - $0 } ?? 1.0 / 60)
    lastUpdate = timestamp
    drawTrace()
  }

  private func drawTrace() {
    guard !bounds.isEmpty else { return }
    let path = CGMutablePath()
    let radius = min(5 * Self.pitch, bounds.midY * 0.85)
    let count = max(1, Int(ceil(bounds.width / Self.pitch)))
    for second in [false, true] {
      for index in 0...count {
        let fraction = CGFloat(index) / CGFloat(count)
        let offset = wave?.offset(x: Float(fraction * 2 - 1), width: Float(bounds.width), second: second) ?? 0
        let point = CGPoint(x: fraction * bounds.width, y: bounds.midY + radius * CGFloat(offset))
        if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
      }
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    trace.opacity = 0.4 + (wave?.glow ?? level ?? 0) * 0.6
    trace.path = path
    CATransaction.commit()
  }
}
