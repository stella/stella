import UIKit

/// Native-proportioned UIKit typing plane with pixel-snapped frames, gap-free
/// multi-touch hit routing, Czech and Slovak accent keys, long-press accents,
/// key preview popups, emoji plane, spacebar trackpad, and reversible word delete.
final class KeyboardKeys: UIView {
  struct Labels {
    let shift: String
    let capsLock: String
    let symbols: String
    let moreSymbols: String
    let letters: String
    let space: String
    let delete: String
    let newLine: String
    let nextKeyboard: String
  }

  typealias Plane = KeyboardPlane
  typealias KeyKind = KeyboardKeyKind

  enum Shift {
    case off
    case once
    case locked
  }

  static let minimumHighlight: TimeInterval = 0.085
  static let holdDelay: TimeInterval = 0.35
  static let doubleTapWindow: TimeInterval = 0.32
  static let trackpadStepPt: CGFloat = 10
  static let deleteWordStepPt: CGFloat = 34
  static let deleteRepeatDelay: TimeInterval = 0.45
  static let deleteRepeatInterval: TimeInterval = 0.08

  var insert: (String) -> Void = { _ in }
  var deleteBackward: () -> Void = {}
  var adjustCursor: (Int) -> Void = { _ in }
  var hasSelection: () -> Bool = { false }
  var textBeforeCursor: () -> String = { "" }
  var wantsCapital: () -> Bool = { false }
  var returnKeyType: UIReturnKeyType = .default {
    didSet {
      if oldValue != returnKeyType {
        refreshKeyAppearance()
      }
    }
  }

  var showGlobeKey = false {
    didSet {
      if oldValue != showGlobeKey {
        rebuild()
      }
    }
  }

  weak var haptics: KeyboardHaptics?

  /// Real UIButton overlaid on the globe slot so iOS's `handleInputModeList` works.
  let nextKeyboardButton = UIButton(type: .system)

  let labels: Labels
  var layout: KeyboardLayoutChoice
  private(set) var field = KeyboardFieldKind.text
  private var documentID: UUID?
  var plane = Plane.letters
  var shift = Shift.off
  var lastShiftTap: Date?
  var lastSpaceTap: Date?
  var keyRows: [[KeyCapView]] = []
  var allKeys: [KeyCapView] = []
  var activeTouches: [ObjectIdentifier: TouchState] = [:]
  var deleteTimer: Timer?
  var deleteStartTimer: Timer?
  var callout: AccentCallout?
  var calloutTouchId: ObjectIdentifier?
  var keyPopup: KeyPreviewPopup?
  var presentEmoji: ((KeyboardEmojiPanel) -> Void)?
  var returnToEmoji: (() -> Void)?
  weak var emojiPanel: KeyboardEmojiPanel?
  var recentEmoji: [String] = []

  init(layout: KeyboardLayoutChoice, labels: Labels) {
    self.layout = layout
    self.labels = labels
    super.init(frame: .zero)
    isMultipleTouchEnabled = true
    clipsToBounds = false
    nextKeyboardButton.tintColor = .label
    nextKeyboardButton.layer.cornerRadius = KeyboardMetrics.cornerRadius
    nextKeyboardButton.configurationUpdateHandler = { button in
      button.backgroundColor = button.isHighlighted ? KeyboardPalette.pressedKey : .clear
    }
    nextKeyboardButton.setImage(
      UIImage(
        systemName: "globe",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)
      ),
      for: .normal
    )
    nextKeyboardButton.accessibilityLabel = labels.nextKeyboard
    nextKeyboardButton.isHidden = true
    rebuild()
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    nil
  }

  func use(_ next: KeyboardLayoutChoice) {
    guard next != layout else {
      return
    }
    layout = next
    rebuild()
  }

  func setField(_ type: UIKeyboardType?, document: UUID) {
    let next: KeyboardFieldKind = switch type {
    case .URL: .url
    case .emailAddress: .email
    case .webSearch: .webSearch
    case .numbersAndPunctuation: .numbersAndPunctuation
    case .numberPad, .asciiCapableNumberPad: .numberPad
    case .decimalPad: .decimalPad
    default: .text
    }
    // A held delete or the second tap of a double space belongs to the old document.
    guard documentID != document || field != next else { return }
    documentID = document
    field = next
    plane = field.initialPlane(isPad: traitCollection.userInterfaceIdiom == .pad)
    shift = .off
    lastShiftTap = nil
    lastSpaceTap = nil
    rebuild()
  }

  func followCursor() {
    guard shift != .locked else {
      return
    }
    shift = field.takesWords && wantsCapital() ? .once : .off
    refreshKeyAppearance()
  }

  func stop() {
    emojiPanel?.removeFromSuperview()
    emojiPanel = nil
    nextKeyboardButton.isHidden = !showGlobeKey
    stopDeleting()
    for state in activeTouches.values {
      state.accentTimer?.invalidate()
      state.spaceHoldTimer?.invalidate()
    }
    activeTouches.removeAll()
    for cap in allKeys { cap.highlightUntil = 0 }
    callout?.removeFromSuperview()
    callout = nil
    calloutTouchId = nil
    keyPopup?.removeFromSuperview()
    keyPopup = nil
    refreshKeyAppearance()
  }

  // MARK: - Plane Construction & Pixel-Snapped Layout

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, bounds.height > 0, keyRows.count == 4 else {
      return
    }
    let globeFrame = placeKeys()
    nextKeyboardButton.isHidden = !showGlobeKey || emojiPanel != nil
    if showGlobeKey {
      nextKeyboardButton.frame = globeFrame
    }
  }

  // MARK: - Plane-Level Multi-Touch Coordinator

  func key(at point: CGPoint) -> KeyCapView? {
    if let direct = allKeys.first(where: { $0.hitFrame.contains(point) }) {
      return direct.kind == .blank || direct.kind == .globe ? nil : direct
    }
    // Nearest key fallback so taps near the border never drop input.
    return allKeys
      .filter { $0.kind != .globe && $0.kind != .blank }
      .min { one, other in
        hypot(one.center.x - point.x, one.center.y - point.y)
          < hypot(other.center.x - point.x, other.center.y - point.y)
      }
  }

  override func touchesBegan(_ touches: Set<UITouch>, with _: UIEvent?) {
    for touch in touches {
      let point = touch.location(in: self)
      guard let cap = key(at: point) else { continue }
      let id = ObjectIdentifier(touch)
      let state = TouchState(key: cap, point: point)
      cap.highlightUntil = 0
      activeTouches[id] = state
      beginKey(cap, state: state, touchId: id)
    }
    refreshKeyAppearance()
  }

  override func touchesMoved(_ touches: Set<UITouch>, with _: UIEvent?) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      guard let state = activeTouches[id] else { continue }
      let point = touch.location(in: self)

      // Accent callout tracking takes priority for its owning touch.
      if calloutTouchId == id, let callout {
        callout.select(at: touch.location(in: callout))
        continue
      }

      // Spacebar trackpad cursor drag.
      if state.trackpadActive {
        dragCursor(state, to: point)
        continue
      }

      // Delete word-swipe tracking (reversible, including the initial char).
      if state.key.kind == .delete {
        handleDeleteMove(state: state, point: point)
        continue
      }

      slideToKey(state, at: point, touchId: id)
      state.lastPoint = point
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with _: UIEvent?) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      guard let state = activeTouches.removeValue(forKey: id) else { continue }
      state.lastPoint = touch.location(in: self)
      finishTouch(state: state, touchId: id, cancelled: false)
    }
    refreshKeyAppearance()
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with _: UIEvent?) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      guard let state = activeTouches.removeValue(forKey: id) else { continue }
      finishTouch(state: state, touchId: id, cancelled: true)
    }
    refreshKeyAppearance()
  }
}

/// Touch timers are installed on the main run loop. A selector keeps the
/// callback on that actor and runs it inline, before the next touch event.
@MainActor
final class KeyboardTouchTimer: NSObject {
  private let action: @MainActor () -> Void

  private init(action: @escaping @MainActor () -> Void) {
    self.action = action
  }

  static func schedule(
    after delay: TimeInterval, repeats: Bool = false,
    action: @escaping @MainActor () -> Void
  ) -> Timer {
    Timer.scheduledTimer(
      timeInterval: delay, target: KeyboardTouchTimer(action: action),
      selector: #selector(fire), userInfo: nil, repeats: repeats
    )
  }

  @objc private func fire(_: Timer) {
    action()
  }
}
