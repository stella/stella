import UIKit

/// Compact 7-bar live voice waveform shown while dictating, driven by
/// `KeyboardSnapshot.audioLevel` (0...1). Lightweight UIKit layers keep
/// keyboard-extension memory overhead minimal.
final class KeyboardWaveformView: UIView {
  private static let barCount = 7
  private static let barWeights: [CGFloat] = [0.42, 0.68, 0.90, 1.0, 0.86, 0.64, 0.40]
  private let bars: [UIView] = (0..<barCount).map { _ in UIView() }
  private var heightConstraints: [NSLayoutConstraint] = []
  private var phase = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    let stack = UIStackView(arrangedSubviews: bars)
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 3
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.topAnchor.constraint(equalTo: topAnchor),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor),
      heightAnchor.constraint(equalToConstant: 20),
    ])
    for bar in bars {
      bar.backgroundColor = .label
      bar.layer.cornerRadius = 1.5
      bar.translatesAutoresizingMaskIntoConstraints = false
      bar.widthAnchor.constraint(equalToConstant: 3).isActive = true
      let height = bar.heightAnchor.constraint(equalToConstant: 4)
      height.isActive = true
      heightConstraints.append(height)
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  func update(level: Float?) {
    let energy = CGFloat(min(max(level ?? 0.12, 0.08), 1.0))
    phase = (phase + 1) % Self.barCount
    for (index, constraint) in heightConstraints.enumerated() {
      let shimmer = CGFloat(((index + phase) % 3) == 0 ? 1.0 : 0.82)
      let target = max(4, min(18, 4 + 14 * energy * Self.barWeights[index] * shimmer))
      constraint.constant = target
    }
    UIView.animate(
      withDuration: 0.08, delay: 0, options: [.beginFromCurrentState, .curveEaseOut]
    ) {
      self.layoutIfNeeded()
    }
  }
}
