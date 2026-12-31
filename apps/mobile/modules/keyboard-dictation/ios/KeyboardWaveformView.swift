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
  private var wave = DotScopeSimulation()
  private var level: Float?
  private var clock: CADisplayLink?
  private var lastUpdate: CFTimeInterval?
  private var remainder: CFTimeInterval = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isOpaque = false
    backgroundColor = .clear
    contentMode = .redraw
    layer.cornerCurve = .continuous
    clipsToBounds = true
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: KeyboardWaveformView, _) in
      view.setNeedsDisplay()
    }
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(refreshClock),
      name: UIAccessibility.reduceMotionStatusDidChangeNotification,
      object: nil
    )
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) { nil }

  override func layoutSubviews() {
    super.layoutSubviews()
    layer.cornerRadius = backgroundColor == .clear ? 0 : bounds.height / 2
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refreshClock()
  }

  func update(level: Float?) {
    self.level = level
    refreshClock()
  }

  @objc private func refreshClock() {
    guard window != nil, let level, !UIAccessibility.isReduceMotionEnabled else {
      clock?.invalidate()
      clock = nil
      lastUpdate = nil
      remainder = 0
      wave = DotScopeSimulation()
      if let level { wave.receive(level, elapsed: 0) }
      setNeedsDisplay()
      return
    }
    guard clock == nil else { return }
    wave.receive(level, elapsed: 0)
    setNeedsDisplay()
    let target = MeterClock()
    target.owner = self
    let link = CADisplayLink(target: target, selector: #selector(MeterClock.tick(_:)))
    link.preferredFramesPerSecond = 60
    link.add(to: .main, forMode: .common)
    clock = link
  }

  fileprivate func drawFrame(at timestamp: CFTimeInterval) {
    guard let level else { return }
    let elapsed = lastUpdate.map { timestamp - $0 } ?? DotScopeSimulation.interval
    guard elapsed + remainder >= DotScopeSimulation.interval else { return }
    remainder = (elapsed + remainder).truncatingRemainder(dividingBy: DotScopeSimulation.interval)
    lastUpdate = timestamp
    wave.receive(level, elapsed: elapsed)
    setNeedsDisplay()
  }

  override func draw(_: CGRect) {
    guard level != nil, let context = UIGraphicsGetCurrentContext() else { return }
    let dark = traitCollection.userInterfaceStyle == .dark
    let color = dark
      ? UIColor(red: 250 / 255, green: 245 / 255, blue: 235 / 255, alpha: 1)
      : UIColor(red: 28 / 255, green: 25 / 255, blue: 23 / 255, alpha: 1)
    context.setFillColor(color.cgColor)
    let inset: CGFloat = backgroundColor == .clear ? 0 : 11
    let area = bounds.insetBy(dx: inset, dy: inset > 0 ? 5 : 0)
    context.translateBy(x: area.minX, y: area.minY)
    wave.cells(
      in: area.size,
      rtl: effectiveUserInterfaceLayoutDirection == .rightToLeft,
      still: UIAccessibility.isReduceMotionEnabled
    ) { cell, opacity in
      context.setAlpha(opacity)
      context.fill(cell)
    }
  }
}
