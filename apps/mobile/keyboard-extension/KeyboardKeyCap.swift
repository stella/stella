import UIKit

/// One key as drawn, and one finger on it.
extension KeyboardKeys {
  final class KeyCapView: UIView {
    let kind: KeyKind
    let label = UILabel()
    private var digitLetters: UILabel?
    let iconView = UIImageView()
    var hitFrame: CGRect = .zero
    var highlightUntil: TimeInterval = 0

    init(kind: KeyKind, numberPad: Bool) {
      self.kind = kind
      super.init(frame: .zero)
      isUserInteractionEnabled = false
      layer.cornerRadius = KeyboardMetrics.cornerRadius
      layer.cornerCurve = .continuous
      layer.shadowOpacity = 0
      layer.borderWidth = 0

      label.textAlignment = .center
      label.adjustsFontSizeToFitWidth = true
      label.minimumScaleFactor = 0.75
      label.isUserInteractionEnabled = false
      addSubview(label)

      if numberPad { addDigitLetters() }

      iconView.contentMode = .center
      iconView.isUserInteractionEnabled = false
      addSubview(iconView)
    }

    private func addDigitLetters() {
      guard case let .symbol(digit) = kind,
            let letters = KeyboardFieldKind.letters(for: digit)
      else { return }
      let detail = UILabel()
      detail.text = letters
      detail.font = .systemFont(ofSize: 10, weight: .semibold)
      detail.textAlignment = .center
      digitLetters = detail
      addSubview(detail)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
      nil
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      label.frame = bounds.insetBy(dx: 2, dy: 0)
      iconView.frame = bounds
      if let detail = digitLetters {
        if bounds.height >= 40 {
          label.frame.size.height = bounds.height - 12
          detail.frame = CGRect(x: 0, y: label.frame.maxY - 2, width: bounds.width, height: 12)
        } else {
          label.frame = CGRect(x: bounds.midX - 29, y: 0, width: 20, height: bounds.height)
          detail.frame = CGRect(x: label.frame.maxX, y: 0, width: 38, height: bounds.height)
        }
      }
    }
  }

  final class TouchState {
    var enteredAt = CACurrentMediaTime()
    var key: KeyCapView
    var startPoint: CGPoint
    var lastPoint: CGPoint
    var accentTimer: Timer?
    var spaceHoldTimer: Timer?
    var trackpadActive = false
    var trackpadAnchorX: CGFloat = 0
    var deleteSwipeActive = false
    var deleteSwipeAnchorX: CGFloat = 0
    var deletedSegments: [String] = []
    var initialDeletedChar: String?

    init(key: KeyCapView, point: CGPoint) {
      self.key = key
      self.startPoint = point
      self.lastPoint = point
    }
  }
}
