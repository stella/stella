import UIKit

/// How each key looks: at rest, pressed, shifted.
extension KeyboardKeys {
  func refreshKeyAppearance() {
    let now = CACurrentMediaTime()
    let pressedKeys = Set(activeTouches.values.map { ObjectIdentifier($0.key) })

    for cap in allKeys {
      let isPressed = cap.highlightUntil > now || pressedKeys.contains(ObjectIdentifier(cap))
      cap.iconView.image = nil
      cap.label.text = nil
      cap.label.textColor = .label
      cap.iconView.tintColor = .label
      style(cap, isPressed: isPressed)
    }
  }

  private func style(_ cap: KeyCapView, isPressed: Bool) {
    switch cap.kind {
    case let .letter(base):
      let uppercase = shift != .off
      fill(cap, KeyboardPalette.characterKey, isPressed: isPressed)
      write(uppercase ? layout.uppercase(base) : base, on: cap, size: uppercase ? 23 : 25)
    case let .symbol(text):
      let digit = plane == .numberPad && text.first?.isNumber == true
      let clear = plane == .numberPad && !digit
      fill(cap, clear ? .clear : KeyboardPalette.characterKey, isPressed: isPressed)
      write(text, on: cap, size: digit ? 25 : 23)
    case let .accent(accent):
      fill(cap, KeyboardPalette.characterKey, isPressed: isPressed)
      write(accent, on: cap, size: 24)
    case let .planeSwitch(_, title):
      fill(cap, KeyboardPalette.functionKey, isPressed: isPressed)
      write(title, on: cap, size: 18)
    case .space:
      fill(cap, KeyboardPalette.characterKey, isPressed: isPressed)
      write(layout.spacebarLabel, on: cap, size: 15)
      cap.label.textColor = KeyboardPalette.spacebarLabel
    case .shift:
      styleShift(cap, isPressed: isPressed)
    case .delete, .emojiSwitch:
      let deletes = cap.kind == .delete
      let clear = deletes && plane == .numberPad
      fill(cap, clear ? .clear : KeyboardPalette.functionKey, isPressed: isPressed)
      cap.iconView.image = deletes ? Self.symbol("delete.left") : KeyboardEmojiPanel.grin
    case .returnKey:
      styleReturn(cap, isPressed: isPressed)
    case .blank, .globe:
      cap.backgroundColor = cap.kind == .blank ? .clear : KeyboardPalette.functionKey
    }
  }

  private func fill(_ cap: KeyCapView, _ color: UIColor, isPressed: Bool) {
    cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : color
  }

  private func write(_ text: String, on cap: KeyCapView, size: CGFloat) {
    cap.label.font = .systemFont(ofSize: size, weight: .regular)
    cap.label.text = text
  }

  private static func symbol(_ name: String) -> UIImage? {
    UIImage(
      systemName: name,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
    )
  }

  private func styleShift(_ cap: KeyCapView, isPressed: Bool) {
    let active = !isPressed && shift != .off
    let resting = active ? KeyboardPalette.activeKeyBackground : KeyboardPalette.functionKey
    fill(cap, resting, isPressed: isPressed)
    cap.iconView.image = switch shift {
    case .off: Self.symbol("shift")
    case .once: Self.symbol("shift.fill")
    case .locked: Self.symbol("capslock.fill")
    }
    cap.iconView.tintColor = active ? KeyboardPalette.activeKeyForeground : .label
  }

  private func styleReturn(_ cap: KeyCapView, isPressed: Bool) {
    let accented = isAccentedReturnKey
    fill(cap, accented ? tintColor : KeyboardPalette.functionKey, isPressed: isPressed)
    let foreground: UIColor = accented && !isPressed ? .white : .label
    if let title = returnKeyTitle {
      cap.label.font = .systemFont(ofSize: 16, weight: .medium)
      cap.label.textColor = foreground
      cap.label.text = title
    } else {
      cap.iconView.image = Self.symbol("return")
      cap.iconView.tintColor = foreground
    }
  }

  private var isAccentedReturnKey: Bool {
    switch returnKeyType {
    case .go, .search, .send, .done, .join, .route, .continue:
      true
    default:
      false
    }
  }

  private var returnKeyTitle: String? {
    switch returnKeyType {
    case .search: "Search"
    case .send: "Send"
    case .go: "Go"
    case .done: "Done"
    default: nil
    }
  }
}
