import UIKit

/// Places a full-window branded privacy shield (system blur + Stella's fluted
/// blue waves + centered Stella wordmark) over the app when it resigns active
/// so privileged matters and client data are not captured in iOS App Switcher
/// snapshots.
@MainActor
final class DevicePrivacyShield {
  static let shared = DevicePrivacyShield()

  private static let blurEnabledKey = "app.stll.devicePrivacy.blurEnabled"
  private static let overlayTag = 0x57E11A

  private init() {}

  var isBlurEnabled: Bool {
    UserDefaults.standard.bool(forKey: Self.blurEnabledKey)
  }

  func setBlurEnabled(_ enabled: Bool) {
    UserDefaults.standard.set(enabled, forKey: Self.blurEnabledKey)
    if !enabled {
      hide()
    }
  }

  func show() {
    guard isBlurEnabled else {
      return
    }
    for window in activeWindows() {
      if window.viewWithTag(Self.overlayTag) != nil {
        continue
      }
      let container = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
      container.frame = window.bounds
      container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.tag = Self.overlayTag

      let waves = FlutedWavesView(frame: container.contentView.bounds)
      waves.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.contentView.addSubview(waves)

      let wordmark = StellaWordmarkView()
      wordmark.translatesAutoresizingMaskIntoConstraints = false
      container.contentView.addSubview(wordmark)

      NSLayoutConstraint.activate([
        wordmark.centerXAnchor.constraint(equalTo: container.contentView.centerXAnchor),
        wordmark.centerYAnchor.constraint(equalTo: container.contentView.centerYAnchor),
        wordmark.heightAnchor.constraint(equalToConstant: 36),
        wordmark.widthAnchor.constraint(equalToConstant: 36 * (573.0 / 151.0)),
      ])

      window.addSubview(container)
    }
  }

  func hide() {
    for window in activeWindows() {
      window.viewWithTag(Self.overlayTag)?.removeFromSuperview()
    }
  }

  private func activeWindows() -> [UIWindow] {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
  }
}

/// Draws Stella's fluted-glass blue wave columns (matching the brand canvas
/// grammar) in CoreGraphics so the App Switcher snapshot renders instantly with
/// zero external image assets.
private final class FlutedWavesView: UIView {
  private struct Column {
    let x: CGFloat
    let width: CGFloat
    let r: CGFloat
    let g: CGFloat
    let b: CGFloat
    let ramp: [CGFloat]
  }

  private static let yFractions: [CGFloat] = [0, 0.14, 0.28, 0.42, 0.56, 0.72, 0.86, 1.0]
  private static let columns: [Column] = FlutedWavesView.synthesizeColumns(seed: 42)

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    backgroundColor = .clear
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
      self.setNeedsDisplay()
    }
  }

  required init?(coder: NSCoder) {
    nil
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext(), bounds.width > 0, bounds.height > 0 else {
      return
    }
    let isDark = traitCollection.userInterfaceStyle == .dark
    let alphaScale: CGFloat = isDark ? 0.22 : 0.40
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let scaleX = bounds.width / 1000.0

    for col in Self.columns {
      let x = col.x * scaleX
      let w = col.width * scaleX
      let colRect = CGRect(x: x, y: 0, width: w, height: bounds.height)

      let colors: [CGColor] = col.ramp.map { alpha in
        let a = min(1.0, alpha * alphaScale)
        if isDark {
          return UIColor(red: 212.0 / 255.0, green: 200.0 / 255.0, blue: 184.0 / 255.0, alpha: a)
            .cgColor
        }
        return UIColor(red: col.r, green: col.g, blue: col.b, alpha: a).cgColor
      }

      guard let gradient = CGGradient(
        colorsSpace: colorSpace,
        colors: colors as CFArray,
        locations: Self.yFractions
      ) else {
        continue
      }

      ctx.saveGState()
      ctx.clip(to: colRect)
      ctx.drawLinearGradient(
        gradient,
        start: CGPoint(x: x, y: 0),
        end: CGPoint(x: x, y: bounds.height),
        options: []
      )
      ctx.restoreGState()
    }
  }

  private static func synthesizeColumns(seed: Int) -> [Column] {
    var state = UInt64(max(1, abs(seed) % 2_147_483_647))
    func nextRand() -> CGFloat {
      state = (state * 48_271) % 2_147_483_647
      return CGFloat(state - 1) / 2_147_483_646.0
    }
    func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }
    func clamp01(_ v: CGFloat) -> CGFloat { min(1.0, max(0.0, v)) }
    func makeNoise(periods: Int) -> (CGFloat) -> CGFloat {
      let lattice = (0..<(periods + 2)).map { _ in nextRand() }
      return { x in
        let fx = clamp01(x) * CGFloat(periods)
        let idx = Int(floor(fx))
        let frac = fx - CGFloat(idx)
        let smooth = (1.0 - cos(frac * .pi)) / 2.0
        let a = lattice[min(idx, lattice.count - 1)]
        let b = lattice[min(idx + 1, lattice.count - 1)]
        return a * (1.0 - smooth) + b * smooth
      }
    }

    let clusterNoise = makeNoise(periods: 3)
    let colorNoise = makeNoise(periods: 2)
    let driftNoise = makeNoise(periods: 2)

    var slots: [(x: CGFloat, width: CGFloat)] = []
    var cursor: CGFloat = -20
    while cursor < 1000 {
      let width = nextRand() < 0.18
        ? lerp(12, 22, nextRand())
        : lerp(28, 105, pow(nextRand(), 1.7))
      slots.append((cursor, width))
      cursor += width * lerp(0.85, 1.2, nextRand())
    }

    let rawEnv = slots.map { clusterNoise(($0.x + $0.width / 2.0) / 1000.0) }
    let envMin = rawEnv.min() ?? 0
    let envMax = rawEnv.max() ?? 1
    let span = max(0.0001, envMax - envMin)

    return slots.enumerated().map { idx, slot in
      let xNorm = (slot.x + slot.width / 2.0) / 1000.0
      let env = pow((rawEnv[idx] - envMin) / span, 2.0)
      let amp = env * lerp(0.45, 0.95, nextRand())

      let drift = lerp(0.88, 0.14, xNorm) + (driftNoise(xNorm) - 0.5) * 0.48
      let center = clamp01(drift + (nextRand() - 0.5) * 0.22)
      let bottomAnchored = center >= 0.5
      let sigmaCore = lerp(0.18, 0.42, nextRand())
      let sigmaAbove = bottomAnchored ? sigmaCore : 1.05
      let sigmaBelow = bottomAnchored ? 1.05 : sigmaCore

      let ramp = yFractions.map { y -> CGFloat in
        let d = y - center
        let sigma = d > 0 ? sigmaBelow : sigmaAbove
        return amp * exp(-(d * d) / (2.0 * sigma * sigma))
      }

      let tint = clamp01(colorNoise(xNorm) + (nextRand() - 0.5) * 0.2)
      let jitter = (nextRand() - 0.5) * 14.0
      let r = clamp01((lerp(84, 66, tint) + jitter) / 255.0)
      let g = clamp01((lerp(156, 133, tint) + jitter) / 255.0)
      let b = clamp01((lerp(209, 223, tint) + jitter) / 255.0)
      return Column(x: slot.x, width: slot.width * 1.35, r: r, g: g, b: b, ramp: ramp)
    }
  }
}

/// Draws the Stella wordmark vector paths (573 × 151 viewBox) in the adaptive
/// foreground color.
private final class StellaWordmarkView: UIView {
  private static let svgPaths: [String] = [
    "M23.54 44.93L59.65 22.32C63.19 20.1 67.28 18.94 71.49 18.94C75.7 18.94 79.79 20.1 83.32 22.32L135.77 55.14V37.56L91.2 9.63C85.32 5.96 78.5 3.99 71.49 3.99C64.48 3.99 57.63 5.93 51.74 9.63L15.63 32.24C5.85 38.39 0 48.96 0 60.52C0 72.08 5.85 82.65 15.63 88.77L27.27 96.05L67.11 121.04C67.63 121.36 68.08 121.59 68.5 121.75C70.94 122.68 73.58 122.42 75.77 121.07L110.05 99.62C110.05 99.62 110.3 99.46 110.4 99.36L117.8 94.72L107.73 88.48L103.78 86L71.55 106.13L70.07 105.26L23.57 76.11C18.11 72.66 14.95 66.99 14.95 60.52C14.95 54.05 18.11 48.38 23.57 44.93H23.54Z",
    "M119.18 109.86L83.07 132.47C79.53 134.7 75.44 135.85 71.23 135.85C67.02 135.85 62.93 134.7 59.4 132.47L6.91 99.65V117.24L51.49 145.13C57.37 148.8 64.19 150.77 71.2 150.77C78.21 150.77 85.06 148.84 90.94 145.13L127.06 122.52C136.83 116.4 142.69 105.84 142.69 94.27C142.69 82.71 136.83 72.15 127.06 66.03L115.42 58.75L75.57 33.75C75.06 33.43 74.61 33.21 74.19 33.05C71.75 32.11 69.11 32.37 66.92 33.72L32.64 55.17C32.64 55.17 32.38 55.33 32.29 55.43L24.89 60.07L34.96 66.32L38.91 68.8L71.13 48.67L72.61 49.54L119.12 78.69C124.58 82.13 127.73 87.8 127.73 94.27C127.73 100.75 124.58 106.42 119.12 109.86H119.18Z",
    "M230.38 123.02C212.11 123.02 195.46 115.06 189.49 98.78L200.89 89.91C203.96 99.87 213.55 109.82 230.92 109.82C241.23 109.82 248.11 105.84 248.11 98.06C248.11 90.1 240.15 87.56 229.83 85.21L218.26 82.5C205.77 79.6 192.2 73.63 192.2 57.53C192.2 41.61 204.51 31.84 223.5 31.84C241.96 31.84 254.8 41.61 259.69 53.19L247.75 62.05C243.4 51.74 235.08 45.23 222.6 45.23C213.55 45.23 207.04 49.21 207.04 56.63C207.04 64.41 212.83 67.12 224.77 70.01L235.99 72.91C255.71 77.61 262.22 85.75 262.22 97.88C262.22 115.24 247.38 123.02 230.38 123.02Z",
    "M304.21 123.2C289.92 123.2 279.79 113.8 279.79 98.78V45.95H265.67V33.65H279.79V22.43L295.52 10.85V33.65H324.29V45.95H295.52V94.08C295.52 105.29 300.77 108.01 307.65 108.01C315.43 108.01 320.85 101.49 323.21 96.07L328.45 111.63C324.65 117.6 316.33 123.2 304.21 123.2Z",
    "M371.45 123.02C346.66 123.02 329.48 105.29 329.48 77.43C329.48 49.75 346.48 31.84 370.54 31.84C395.33 31.84 410.34 48.3 410.34 73.99C410.34 76.71 409.98 79.42 409.62 81.05H344.67C345.58 99.5 355.89 110 371.45 110C389 110 396.05 100.41 399.49 92.81L409.08 103.66C402.57 114.16 390.44 123.02 371.45 123.02ZM370.54 45.05C356.43 45.05 347.02 53.37 345.03 69.65H396.23C394.6 53.55 385.2 45.05 370.54 45.05Z",
    "M442.77 121.21H427.03V0H442.77V121.21Z",
    "M478.55 121.21H462.81V0H478.55V121.21Z",
    "M516.68 123.02C501.84 123.02 493.52 114.52 493.52 102.94C493.52 91.18 502.39 83.76 514.87 78.16L546.53 64.04C545.99 53.73 541.1 46.13 527.35 46.13C514.87 46.13 506.55 53.37 502.02 62.96L491.35 51.92C496.6 42.88 509.62 31.84 529.16 31.84C550.69 31.84 562.27 44.69 562.27 65.49V101.49C562.27 105.66 563.9 106.92 567.15 106.92H572.76V121.21H562.63C553.58 121.21 547.07 116.87 547.07 104.57V98.42C544.18 110 534.77 123.02 516.68 123.02ZM509.44 100.41C509.44 106.38 513.6 110 521.74 110C536.58 110 547.07 100.23 547.07 87.56V75.44L521.56 87.38C513.24 91.36 509.44 94.98 509.44 100.41Z",
  ]

  private static let parsedPath: CGPath = {
    let combined = CGMutablePath()
    for d in svgPaths {
      appendSvgPath(d, to: combined)
    }
    return combined
  }()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    backgroundColor = .clear
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
      self.setNeedsDisplay()
    }
  }

  required init?(coder: NSCoder) {
    nil
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext(), bounds.width > 0, bounds.height > 0 else {
      return
    }
    ctx.saveGState()
    ctx.scaleBy(x: bounds.width / 573.0, y: bounds.height / 151.0)
    ctx.addPath(Self.parsedPath)
    ctx.setFillColor(UIColor.label.cgColor)
    ctx.fillPath()
    ctx.restoreGState()
  }

  private static func appendSvgPath(_ d: String, to path: CGMutablePath) {
    let scanner = Scanner(string: d)
    let letters = CharacterSet(charactersIn: "MLCHVZ")
    let delimiters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ","))
    scanner.charactersToBeSkipped = delimiters

    var current = CGPoint.zero
    while !scanner.isAtEnd {
      guard let cmdStr = scanner.scanCharacters(from: letters) else {
        break
      }
      for cmd in cmdStr {
        switch cmd {
        case "M":
          if let x = scanner.scanDouble(), let y = scanner.scanDouble() {
            current = CGPoint(x: x, y: y)
            path.move(to: current)
          }
        case "L":
          if let x = scanner.scanDouble(), let y = scanner.scanDouble() {
            current = CGPoint(x: x, y: y)
            path.addLine(to: current)
          }
        case "H":
          if let x = scanner.scanDouble() {
            current = CGPoint(x: x, y: current.y)
            path.addLine(to: current)
          }
        case "V":
          if let y = scanner.scanDouble() {
            current = CGPoint(x: current.x, y: y)
            path.addLine(to: current)
          }
        case "C":
          if let x1 = scanner.scanDouble(), let y1 = scanner.scanDouble(),
             let x2 = scanner.scanDouble(), let y2 = scanner.scanDouble(),
             let x = scanner.scanDouble(), let y = scanner.scanDouble() {
            current = CGPoint(x: x, y: y)
            path.addCurve(
              to: current,
              control1: CGPoint(x: x1, y: y1),
              control2: CGPoint(x: x2, y: y2)
            )
          }
        case "Z":
          path.closeSubpath()
        default:
          break
        }
      }
    }
  }
}
