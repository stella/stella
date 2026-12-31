import UIKit

/// The key preview, and the accents behind a long press.
extension KeyboardKeys {
  func showKeyPopup(for cap: KeyCapView) {
    guard plane != .numberPad else { return }
    keyPopup?.removeFromSuperview()
    guard let text = cap.label.text, !text.isEmpty else { return }
    let popup = KeyPreviewPopup(anchorKey: cap, text: text)
    let width = max(cap.frame.width + 14, 46)
    let height: CGFloat = 52
    let minX = min(max(cap.frame.midX - width / 2, 2), max(bounds.width - width - 2, 2))
    popup.frame = CGRect(x: minX, y: cap.frame.minY - height - 4, width: width, height: height)
    addSubview(popup)
    keyPopup = popup
  }

  func commitAccent(_ mark: String) {
    lastSpaceTap = nil
    // Read the host at the tap. The cursor may have moved since the last key.
    let accented = hasSelection() ? nil : CzechTyping.accenting(
      mark, after: textBeforeCursor(), slovak: layout == .slovak
    )
    if let accented {
      deleteBackward()
      insert(accented)
    } else {
      insert(mark)
    }
    followCursor()
  }

  func scheduleAccentIfNeeded(
    for cap: KeyCapView,
    state: TouchState,
    touchId: ObjectIdentifier
  ) {
    let options: [String]
    switch cap.kind {
    case let .letter(base):
      guard let choices = KeyboardCharacters.accents[base] else { return }
      options = ([base] + choices).map { shift == .off ? $0 : layout.uppercase($0) }
    case .accent(CzechTyping.caronKey):
      options = [CzechTyping.caronKey, CzechTyping.ringKey]
    default:
      return
    }
    state.accentTimer = Timer.scheduledTimer(
      withTimeInterval: Self.holdDelay, repeats: false
    ) { [weak self, weak cap] _ in
      guard let self, let cap else { return }
      self.keyPopup?.removeFromSuperview()
      self.keyPopup = nil
      self.showAccentCallout(options: options, above: cap, touchId: touchId)
    }
  }

  private func showAccentCallout(
    options: [String],
    above cap: KeyCapView,
    touchId: ObjectIdentifier
  ) {
    callout?.removeFromSuperview()
    haptics?.selectionTick()
    let view = AccentCallout(options: options)
    let width = min(bounds.width - 8, CGFloat(options.count) * 40 + 12)
    let height: CGFloat = 50
    let left = min(max(cap.frame.midX - width / 2, 4), max(bounds.width - width - 4, 4))
    view.frame = CGRect(x: left, y: cap.frame.minY - height - 6, width: width, height: height)
    addSubview(view)
    callout = view
    calloutTouchId = touchId
  }
}
