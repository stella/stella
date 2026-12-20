// Adapted from anomalyco/hex ios/HEXShared/FullKeyboard/FullKeyboardTouch.swift
// and Engine/FullKeyboardEngine.swift, c0d3ba8d8d5f5c781ec75dcdb94eac534129ab1d (MIT, see NOTICE).
import CoreGraphics

nonisolated enum KeyboardTouch {
  // A small thumb roll across a border should keep the initially pressed key.
  static func leavesKey(at point: CGPoint, hitFrame: CGRect) -> Bool {
    let dx = max(hitFrame.minX - point.x, 0, point.x - hitFrame.maxX)
    let dy = max(hitFrame.minY - point.y, 0, point.y - hitFrame.maxY)
    return (dx * dx + dy * dy).squareRoot() >= 12.5
  }

  // Pulling down dismisses the picker. Moving up into its choices never does.
  static func acceptsAccent(at point: CGPoint, keyFrame: CGRect, cancelled: Bool) -> Bool {
    !cancelled && point.y - keyFrame.midY <= 57.5
  }
}
