import UIKit

/// Centralized haptic feedback for the stella keyboard.
///
/// When `choice` is `.off` (or Full Access is off), every method is a strict
/// no-op and no `UIFeedbackGenerator` is instantiated or triggered.
final class KeyboardHaptics {
  private var choice: KeyboardHapticsChoice = .off
  private var keyGenerator: UIImpactFeedbackGenerator?
  private var selectionGenerator: UISelectionFeedbackGenerator?

  func configure(_ next: KeyboardHapticsChoice, allowed: Bool) {
    let effective: KeyboardHapticsChoice = allowed ? next : .off
    guard effective != choice else {
      return
    }
    choice = effective
    switch effective {
    case .off:
      keyGenerator = nil
      selectionGenerator = nil
    case .light:
      keyGenerator = UIImpactFeedbackGenerator(style: .light)
      selectionGenerator = UISelectionFeedbackGenerator()
    case .medium:
      keyGenerator = UIImpactFeedbackGenerator(style: .medium)
      selectionGenerator = UISelectionFeedbackGenerator()
    case .strong:
      keyGenerator = UIImpactFeedbackGenerator(style: .heavy)
      selectionGenerator = UISelectionFeedbackGenerator()
    }
  }

  func keyTap() {
    guard let generator = keyGenerator else {
      return
    }
    generator.impactOccurred(intensity: intensity(for: choice))
  }

  func selectionTick() {
    selectionGenerator?.selectionChanged()
  }

  func dictationStart() {
    guard let generator = keyGenerator else {
      return
    }
    generator.impactOccurred(intensity: min(1.0, intensity(for: choice) + 0.15))
  }

  func dictationStop() {
    guard let generator = keyGenerator else {
      return
    }
    generator.impactOccurred(intensity: intensity(for: choice))
  }

  private func intensity(for choice: KeyboardHapticsChoice) -> CGFloat {
    switch choice {
    case .off:
      return 0
    case .light:
      return 0.55
    case .medium:
      return 0.78
    case .strong:
      return 0.98
    }
  }
}
