import UIKit

/// What a finger does as it lands on a key and as it leaves.
extension KeyboardKeys {
  func isSlidable(_ kind: KeyKind) -> Bool {
    switch kind {
    case .letter, .symbol, .accent:
      true
    default:
      false
    }
  }

  func beginKey(_ cap: KeyCapView, state: TouchState, touchId: ObjectIdentifier) {
    switch cap.kind {
    case .letter, .symbol, .accent:
      haptics?.keyTap()
      showKeyPopup(for: cap)
      scheduleAccentIfNeeded(for: cap, state: state, touchId: touchId)
    case .shift:
      haptics?.keyTap()
      toggleShift()
    case let .planeSwitch(target, _):
      haptics?.keyTap()
      // Rebuilding replaces the pressed 123, ABC or symbol key under the finger.
      let row = keyRows.firstIndex { $0.first === cap }
      plane = target
      rebuild()
      if let row, let replacement = keyRows[row].first, case .planeSwitch = replacement.kind {
        state.key = replacement
        activeTouches[touchId] = state
      }
    case .emojiSwitch:
      haptics?.keyTap()
      stop()
      if let returnToEmoji {
        returnToEmoji()
        return
      }
      let panel = KeyboardEmojiPanel(recent: recentEmoji, layout: layout, labels: labels)
      panel.haptics = haptics
      panel.pick = { [weak self] emoji in
        guard let self else { return }
        self.haptics?.keyTap()
        self.lastSpaceTap = nil
        self.insert(emoji)
        self.recentEmoji.removeAll { $0 == emoji }
        self.recentEmoji.insert(emoji, at: 0)
        if self.recentEmoji.count > KeyboardEmojiPanel.recentLimit { self.recentEmoji.removeLast() }
      }
      panel.erase = deleteBackward
      panel.close = { [weak self] in
        self?.plane = .letters
        self?.rebuild()
        self?.followCursor()
      }
      nextKeyboardButton.isHidden = true
      emojiPanel = panel
      presentEmoji?(panel)
    case .delete:
      haptics?.keyTap()
      beginDelete(state: state)
    case .space:
      haptics?.keyTap()
      state.spaceHoldTimer = Timer
        .scheduledTimer(withTimeInterval: Self.holdDelay, repeats: false) {
          [weak self, weak state] _ in
          guard let self, let state else { return }
          state.trackpadActive = true
          state.trackpadAnchorX = state.lastPoint.x
          self.haptics?.selectionTick()
        }
    case .returnKey:
      haptics?.keyTap()
    case .globe, .blank:
      break
    }
  }

  /// Edge gestures can deliver down and up within one display frame. Keep
  /// only the visual feedback alive. Text entry still finishes on touch-up.
  private func finishHighlight(_ state: TouchState, cancelled: Bool) {
    let cap = state.key
    let popup = keyPopup?.anchorKey === cap ? keyPopup : nil
    let until = state.enteredAt + Self.minimumHighlight
    let remaining = until - CACurrentMediaTime()
    guard !cancelled, remaining > 0 else {
      if let popup {
        popup.removeFromSuperview()
        keyPopup = nil
      }
      return
    }
    cap.highlightUntil = until
    DispatchQueue.main.asyncAfter(deadline: .now() + remaining) { [
      weak self,
      weak cap,
      weak popup
    ] in
      guard let self, let cap, cap.highlightUntil == until else { return }
      cap.highlightUntil = 0
      if let popup, self.keyPopup === popup {
        popup.removeFromSuperview()
        self.keyPopup = nil
      }
      self.refreshKeyAppearance()
    }
  }

  func finishTouch(state: TouchState, touchId: ObjectIdentifier, cancelled: Bool) {
    state.accentTimer?.invalidate()
    state.accentTimer = nil
    state.spaceHoldTimer?.invalidate()
    state.spaceHoldTimer = nil

    if calloutTouchId == touchId {
      let chosen = callout?.selected
      callout?.removeFromSuperview()
      callout = nil
      calloutTouchId = nil
      if let chosen,
         KeyboardTouch.acceptsAccent(
           at: state.lastPoint,
           keyFrame: state.key.frame,
           cancelled: cancelled
         )
      {
        if case .accent = state.key.kind {
          commitAccent(chosen)
        } else {
          commitCharacter(chosen)
        }
      }
      return
    }

    finishHighlight(state, cancelled: cancelled)
    if case .planeSwitch = state.key.kind { return }

    if state.key.kind == .delete {
      stopDeleting()
      return
    }

    if state.trackpadActive {
      state.trackpadActive = false
      return
    }

    guard !cancelled else { return }

    switch state.key.kind {
    case let .letter(base):
      let text = shift == .off ? base : layout.uppercase(base)
      commitCharacter(text)
    case let .symbol(sym):
      insert(sym)
      lastSpaceTap = nil
      followCursor()
    case let .accent(accent):
      commitAccent(accent)
    case .space:
      handleSpaceTap()
    case .returnKey:
      lastSpaceTap = nil
      insert("\n")
      followCursor()
    case .shift, .delete, .planeSwitch, .emojiSwitch, .globe, .blank:
      break
    }
  }

  private func commitCharacter(_ text: String) {
    lastSpaceTap = nil
    insert(text)
    if shift == .once {
      shift = .off
    }
  }

  private func handleSpaceTap() {
    let now = Date()
    if field.takesWords, let previous = lastSpaceTap,
       now.timeIntervalSince(previous) <= Self.doubleTapWindow
    {
      let before = textBeforeCursor()
      if before.hasSuffix(" ") {
        let prior = before.dropLast()
        if let lastChar = prior.last, lastChar.isLetter || lastChar.isNumber {
          deleteBackward()
          insert(". ")
          lastSpaceTap = nil
          followCursor()
          return
        }
      }
    }
    lastSpaceTap = now
    insert(" ")
    if plane != .letters {
      plane = .letters
      rebuild()
    }
    followCursor()
  }

  private func toggleShift() {
    let now = Date()
    if shift == .locked {
      shift = .off
      lastShiftTap = nil
    } else if shift == .once,
              let previous = lastShiftTap,
              now.timeIntervalSince(previous) <= Self.doubleTapWindow
    {
      shift = .locked
      lastShiftTap = nil
    } else if shift == .once {
      shift = .off
      lastShiftTap = nil
    } else {
      shift = .once
      lastShiftTap = now
    }
    refreshKeyAppearance()
  }
}
