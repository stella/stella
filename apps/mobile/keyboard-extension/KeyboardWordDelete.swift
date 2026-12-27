import UIKit

/// Reversible delete: held it repeats, swiped it takes words and gives them back.
extension KeyboardKeys {
  func beginDelete(state: TouchState) {
    lastSpaceTap = nil
    let before = textBeforeCursor()
    state.initialDeletedChar = before.last.map(String.init)
    state.deleteSwipeAnchorX = state.startPoint.x
    deleteBackward()
    followCursor()

    stopDeleting()
    deleteStartTimer = Timer.scheduledTimer(
      withTimeInterval: Self.deleteRepeatDelay,
      repeats: false
    ) {
      [weak self, weak state] _ in
      guard let self, let state, !state.deleteSwipeActive else { return }
      self.deleteTimer = Timer.scheduledTimer(
        withTimeInterval: Self.deleteRepeatInterval,
        repeats: true
      ) {
        [weak self] _ in
        guard let self else { return }
        self.haptics?.keyTap()
        self.deleteBackward()
        self.followCursor()
      }
    }
  }

  func handleDeleteMove(state: TouchState, point: CGPoint) {
    let totalDx = point.x - state.startPoint.x
    if !state.deleteSwipeActive {
      guard totalDx <= -18 else { return }
      state.deleteSwipeActive = true
      state.deleteSwipeAnchorX = point.x
      stopDeleting()
      if let initial = state.initialDeletedChar {
        state.deletedSegments.append(initial)
        state.initialDeletedChar = nil
      }
    }
    let delta = point.x - state.deleteSwipeAnchorX
    if delta <= -Self.deleteWordStepPt {
      state.deleteSwipeAnchorX -= Self.deleteWordStepPt
      if let removed = deletePreviousWord() {
        state.deletedSegments.append(removed)
        haptics?.selectionTick()
      }
    } else if delta >= Self.deleteWordStepPt, let restored = state.deletedSegments.popLast() {
      state.deleteSwipeAnchorX += Self.deleteWordStepPt
      insert(restored)
      haptics?.selectionTick()
      followCursor()
    }
  }

  private func deletePreviousWord() -> String? {
    let before = textBeforeCursor()
    guard let length = Self.wordLength(before: before), length > 0 else {
      return nil
    }
    let removed = String(before.suffix(length))
    for _ in 0 ..< length {
      deleteBackward()
    }
    followCursor()
    return removed
  }

  private static func wordLength(before: String) -> Int? {
    guard !before.isEmpty else { return nil }
    var chars = Array(before)
    var removed = 0
    while let last = chars.last, last.isWhitespace && last != "\n" {
      chars.removeLast()
      removed += 1
    }
    if let last = chars.last, last == "\n" {
      return removed > 0 ? removed : 1
    }
    while let last = chars.last, !last.isWhitespace {
      chars.removeLast()
      removed += 1
    }
    return removed > 0 ? removed : nil
  }

  func stopDeleting() {
    deleteStartTimer?.invalidate()
    deleteStartTimer = nil
    deleteTimer?.invalidate()
    deleteTimer = nil
  }
}
