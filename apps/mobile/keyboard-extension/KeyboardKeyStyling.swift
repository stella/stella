import UIKit

/// How each key looks: at rest, pressed, shifted.
extension KeyboardKeys {
  func refreshKeyAppearance() {
    let now = CACurrentMediaTime()
    let pressedKeys = Set(activeTouches.values.map { ObjectIdentifier($0.key) })
    let uppercase = shift != .off

    for cap in allKeys {
      let isPressed = cap.highlightUntil > now || pressedKeys.contains(ObjectIdentifier(cap))
      cap.iconView.image = nil
      cap.label.text = nil
      cap.label.textColor = .label
      cap.iconView.tintColor = .label

      switch cap.kind {
      case let .letter(base):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey
        cap.label.font = .systemFont(ofSize: uppercase ? 23 : 25, weight: .regular)
        cap.label.text = uppercase ? layout.uppercase(base) : base
      case let .symbol(text):
        let digit = plane == .numberPad && text.first?.isNumber == true
        let background = plane == .numberPad && !digit ? UIColor.clear : KeyboardPalette
          .characterKey
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : background
        cap.label.font = .systemFont(ofSize: digit ? 25 : 23, weight: .regular)
        cap.label.text = text
      case let .accent(accent):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey
        cap.label.font = .systemFont(ofSize: 24, weight: .regular)
        cap.label.text = accent
      case .shift:
        let active = !isPressed && shift != .off
        cap.backgroundColor =
          active
            ? KeyboardPalette.activeKeyBackground
            : (isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey)
        let symbolName =
          shift == .locked ? "capslock.fill" : (shift == .once ? "shift.fill" : "shift")
        cap.iconView.image = UIImage(
          systemName: symbolName,
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
        )
        cap.iconView.tintColor = active ? KeyboardPalette.activeKeyForeground : .label
      case .delete:
        let background = plane == .numberPad ? UIColor.clear : KeyboardPalette.functionKey
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : background
        cap.iconView.image = UIImage(
          systemName: "delete.left",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
        )
      case let .planeSwitch(_, title):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey
        cap.label.font = .systemFont(ofSize: 18, weight: .regular)
        cap.label.text = title
      case .emojiSwitch:
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey
        cap.iconView.image = KeyboardEmojiPanel.grin
      case .blank:
        cap.backgroundColor = .clear
      case .globe:
        cap.backgroundColor = KeyboardPalette.functionKey
      case .space:
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey
        cap.label.font = .systemFont(ofSize: 15, weight: .regular)
        cap.label.textColor = KeyboardPalette.spacebarLabel
        cap.label.text = layout.spacebarLabel
      case .returnKey:
        let accented = isAccentedReturnKey
        cap.backgroundColor = isPressed
          ? KeyboardPalette.pressedKey
          : (accented ? tintColor : KeyboardPalette.functionKey)
        let fg: UIColor = accented && !isPressed ? .white : .label
        if let title = returnKeyTitle {
          cap.label.font = .systemFont(ofSize: 16, weight: .medium)
          cap.label.textColor = fg
          cap.label.text = title
        } else {
          cap.iconView.image = UIImage(
            systemName: "return",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
          )
          cap.iconView.tintColor = fg
        }
      }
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
