import UIKit

extension KeyboardLayoutChoice {
  /// Without a choice from the app, or without Full Access to read it: the
  /// layout of the person's first language.
  static var fallback: KeyboardLayoutChoice {
    let language = Locale.preferredLanguages.first.map { String($0.prefix { $0 != "-" }) }
    return language == "cs" || language == "sk" ? .qwertz : .qwerty
  }

  /// The three letter rows, as iOS lays out the same layout.
  var letterRows: [[String]] {
    switch self {
    case .qwertz:
      return [
        ["q", "w", "e", "r", "t", "z", "u", "i", "o", "p", "ú"],
        ["a", "s", "d", "f", "g", "h", "j", "k", "l", "ů"],
        ["y", "x", "c", "v", "b", "n", "m"],
      ]
    case .qwerty:
      return [
        ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
        ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
        ["z", "x", "c", "v", "b", "n", "m"],
      ]
    }
  }
}

/// The characters behind a long press and on the symbol planes.
enum KeyboardCharacters {
  /// Held, a letter offers these: Czech first, then Slovak.
  static let accents: [String: [String]] = [
    "a": ["á", "ä"],
    "c": ["č"],
    "d": ["ď"],
    "e": ["é", "ě"],
    "i": ["í"],
    "l": ["ľ", "ĺ"],
    "n": ["ň"],
    "o": ["ó", "ô"],
    "r": ["ř", "ŕ"],
    "s": ["š"],
    "t": ["ť"],
    "u": ["ú", "ů"],
    "y": ["ý"],
    "z": ["ž"],
  ]

  static let symbols: [[String]] = [
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
    ["-", "/", ":", ";", "(", ")", "§", "&", "@", "\""],
    [".", ",", "?", "!", "'"],
  ]

  static let moreSymbols: [[String]] = [
    ["[", "]", "{", "}", "#", "%", "^", "*", "+", "="],
    ["_", "\\", "|", "~", "<", ">", "€", "£", "„", "“"],
    [".", ",", "?", "!", "'"],
  ]
}

/// The stella keyboard's typing keys: letters in the chosen layout with
/// key preview popups, accents under a long press, shift and caps lock, two
/// symbol planes, spacebar trackpad cursor, double-space period, delete-word
/// swipe, and return. They type whether or not the keyboard has Full Access.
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

  private enum Plane {
    case letters
    case symbols
    case moreSymbols
  }

  private enum Shift {
    case off
    /// The next letter only.
    case once
    case locked
  }

  /// Held this long, a letter offers its accents or space enters trackpad mode.
  private static let holdDelay: TimeInterval = 0.35
  /// Two taps on shift or space this close together lock caps or insert a period.
  private static let doubleTapWindow: TimeInterval = 0.32
  /// Horizontal drag per cursor step while holding spacebar.
  private static let trackpadStepPt: CGFloat = 10
  /// Horizontal drag left from delete per word deleted.
  private static let deleteWordStepPt: CGFloat = 34

  var insert: (String) -> Void = { _ in }
  var deleteBackward: () -> Void = {}
  var adjustCursor: (Int) -> Void = { _ in }
  var textBeforeCursor: () -> String = { "" }
  /// Whether the field wants a capital at the cursor now.
  var wantsCapital: () -> Bool = { false }
  /// Centralized haptic controller (`off` disables every vibration).
  weak var haptics: KeyboardHaptics?
  /// The globe key; the controller gives it the system's keyboard switching.
  let nextKeyboardButton = UIButton(type: .system)

  private let labels: Labels
  private var layout: KeyboardLayoutChoice
  private var plane = Plane.letters
  private var shift = Shift.off
  private var lastShiftTap: Date?
  private var lastSpaceTap: Date?
  private var letterKeys: [(button: UIButton, letter: String)] = []
  private var shiftButton: UIButton?
  private var spaceButton: UIButton?
  private let rows = UIStackView()

  private var deleteTimer: Timer?
  private var deleteSwipeStartX: CGFloat?
  private var deleteSwipeActive = false
  private var deletedWords: [String] = []

  private var spaceHoldTimer: Timer?
  private var trackpadActive = false
  private var trackpadAnchorX: CGFloat = 0

  private var accentTimer: Timer?
  private var callout: AccentCallout?
  private var keyPopup: KeyPreviewPopup?

  init(layout: KeyboardLayoutChoice, labels: Labels) {
    self.layout = layout
    self.labels = labels
    super.init(frame: .zero)
    // A long press's accents and key popups show over the row above.
    clipsToBounds = false
    rows.axis = .vertical
    rows.spacing = 8
    rows.distribution = .fillEqually
    rows.translatesAutoresizingMaskIntoConstraints = false
    addSubview(rows)
    NSLayoutConstraint.activate([
      rows.leadingAnchor.constraint(equalTo: leadingAnchor),
      rows.trailingAnchor.constraint(equalTo: trailingAnchor),
      rows.topAnchor.constraint(equalTo: topAnchor),
      rows.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    rebuild()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  func use(_ next: KeyboardLayoutChoice) {
    guard next != layout else {
      return
    }
    layout = next
    rebuild()
  }

  /// Capitalizes the next letter where the field wants it, unless locked.
  func followCursor() {
    guard shift != .locked else {
      return
    }
    shift = wantsCapital() ? .once : .off
    applyShift()
  }

  func stop() {
    stopDeleting()
    endTrackpad()
    dismissCallout()
    dismissKeyPopup()
  }

  // MARK: - Layout

  private static let characterKey = UIColor { traits in
    traits.userInterfaceStyle == .dark ? UIColor(white: 0.42, alpha: 1) : .white
  }

  private static let functionKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(white: 0.27, alpha: 1)
      : UIColor(red: 0.67, green: 0.69, blue: 0.73, alpha: 1)
  }

  private static func key(title: String? = nil, symbol: String? = nil, function: Bool) -> UIButton {
    var configuration = UIButton.Configuration.filled()
    configuration.baseBackgroundColor = function ? functionKey : characterKey
    configuration.baseForegroundColor = .label
    configuration.cornerStyle = .medium
    configuration.contentInsets = .zero
    configuration.title = title
    configuration.image = symbol.flatMap { UIImage(systemName: $0) }
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
      var attributes = $0
      attributes.font = .systemFont(ofSize: 22)
      return attributes
    }
    let button = UIButton(configuration: configuration)
    button.layer.shadowColor = UIColor.black.cgColor
    button.layer.shadowOpacity = 0.22
    button.layer.shadowRadius = 0.5
    button.layer.shadowOffset = CGSize(width: 0, height: 1)
    return button
  }

  private func rebuild() {
    dismissCallout()
    dismissKeyPopup()
    for row in rows.arrangedSubviews {
      row.removeFromSuperview()
    }
    letterKeys = []
    shiftButton = nil
    spaceButton = nil
    let characterRows: [[String]]
    switch plane {
    case .letters:
      characterRows = layout.letterRows
    case .symbols:
      characterRows = KeyboardCharacters.symbols
    case .moreSymbols:
      characterRows = KeyboardCharacters.moreSymbols
    }
    for (index, characters) in characterRows.enumerated() {
      let keys = characters.map { characterKey($0) }
      let row = UIStackView(arrangedSubviews: keys)
      row.spacing = 5
      row.distribution = .fillEqually
      // The last row holds shift, or the other symbol plane, and delete.
      if index == characterRows.count - 1 {
        rows.addArrangedSubview(
          UIStackView(arrangedSubviews: [planeOrShiftKey(), row, deleteKey()]).spaced(8))
      } else {
        rows.addArrangedSubview(row)
      }
    }
    rows.addArrangedSubview(bottomRow())
    applyShift()
  }

  private func characterKey(_ character: String) -> UIButton {
    let button = Self.key(title: character, function: false)
    button.accessibilityLabel = character
    if plane == .letters {
      letterKeys.append((button, character))
    }
    button.addTarget(self, action: #selector(characterDown(_:)), for: .touchDown)
    button.addTarget(
      self, action: #selector(characterMoved(_:event:)), for: [.touchDragInside, .touchDragOutside])
    button.addTarget(self, action: #selector(characterUp(_:)), for: .touchUpInside)
    button.addTarget(self, action: #selector(characterReleasedOutside(_:)), for: .touchUpOutside)
    button.addTarget(self, action: #selector(characterCancelled), for: .touchCancel)
    return button
  }

  private func planeOrShiftKey() -> UIButton {
    switch plane {
    case .letters:
      let button = Self.key(symbol: "shift", function: true)
      button.addTarget(self, action: #selector(shiftTapped), for: .touchUpInside)
      shiftButton = button
      return button.fixedWidth(44)
    case .symbols:
      let button = Self.key(title: "#+=", function: true)
      button.accessibilityLabel = labels.moreSymbols
      button.addTarget(self, action: #selector(showMoreSymbols), for: .touchUpInside)
      return button.fixedWidth(44)
    case .moreSymbols:
      let button = Self.key(title: "123", function: true)
      button.accessibilityLabel = labels.symbols
      button.addTarget(self, action: #selector(showSymbols), for: .touchUpInside)
      return button.fixedWidth(44)
    }
  }

  private func deleteKey() -> UIButton {
    let button = Self.key(symbol: "delete.left", function: true)
    button.accessibilityLabel = labels.delete
    button.addTarget(self, action: #selector(deleteDown(_:event:)), for: .touchDown)
    button.addTarget(
      self, action: #selector(deleteMoved(_:event:)), for: [.touchDragInside, .touchDragOutside])
    button.addTarget(
      self, action: #selector(stopDeleting), for: [.touchUpInside, .touchUpOutside, .touchCancel])
    return button.fixedWidth(44)
  }

  private func bottomRow() -> UIStackView {
    let planeKey = Self.key(title: plane == .letters ? "123" : "ABC", function: true)
    planeKey.accessibilityLabel = plane == .letters ? labels.symbols : labels.letters
    planeKey.addTarget(
      self, action: plane == .letters ? #selector(showSymbols) : #selector(showLetters),
      for: .touchUpInside)
    nextKeyboardButton.configuration = Self.key(symbol: "globe", function: true).configuration
    nextKeyboardButton.accessibilityLabel = labels.nextKeyboard
    let space = Self.key(title: labels.space, function: false)
    space.addTarget(self, action: #selector(spaceDown(_:event:)), for: .touchDown)
    space.addTarget(
      self, action: #selector(spaceMoved(_:event:)), for: [.touchDragInside, .touchDragOutside])
    space.addTarget(self, action: #selector(spaceUp), for: .touchUpInside)
    space.addTarget(self, action: #selector(spaceCancelled), for: [.touchUpOutside, .touchCancel])
    spaceButton = space
    let newLine = Self.key(symbol: "return", function: true)
    newLine.accessibilityLabel = labels.newLine
    newLine.addTarget(self, action: #selector(typeReturn), for: .touchUpInside)
    return UIStackView(arrangedSubviews: [
      planeKey.fixedWidth(48), nextKeyboardButton.fixedWidth(44), space, newLine.fixedWidth(80),
    ]).spaced(6)
  }

  private func applyShift() {
    let upper = shift != .off
    for (button, letter) in letterKeys {
      var configuration = button.configuration
      configuration?.title = upper ? letter.uppercased() : letter
      button.configuration = configuration
      button.accessibilityLabel = configuration?.title
    }
    guard let shiftButton else {
      return
    }
    var configuration = shiftButton.configuration
    switch shift {
    case .off:
      configuration?.image = UIImage(systemName: "shift")
    case .once:
      configuration?.image = UIImage(systemName: "shift.fill")
    case .locked:
      configuration?.image = UIImage(systemName: "capslock.fill")
    }
    shiftButton.configuration = configuration
    shiftButton.accessibilityLabel = shift == .locked ? labels.capsLock : labels.shift
    shiftButton.accessibilityTraits = shift == .off ? .button : [.button, .selected]
  }

  // MARK: - Typing

  private func type(_ text: String) {
    lastSpaceTap = nil
    insert(text)
    if shift == .once {
      shift = .off
    }
    followCursor()
  }

  private func cased(_ character: String) -> String {
    plane == .letters && shift != .off ? character.uppercased() : character
  }

  @objc private func characterDown(_ sender: UIButton) {
    dismissCallout()
    haptics?.keyTap()
    if let title = letterKeys.first(where: { $0.button === sender })?.letter
      ?? sender.configuration?.title
    {
      showKeyPopup(cased(title), over: sender)
    }
    guard plane == .letters,
      let letter = letterKeys.first(where: { $0.button === sender })?.letter,
      let accents = KeyboardCharacters.accents[letter]
    else {
      return
    }
    accentTimer = Timer.scheduledTimer(withTimeInterval: Self.holdDelay, repeats: false) {
      [weak self] _ in
      self?.dismissKeyPopup()
      self?.haptics?.selectionTick()
      self?.showAccents([letter] + accents, over: sender)
    }
  }

  @objc private func characterMoved(_ sender: UIButton, event: UIEvent) {
    guard let callout, let touch = event.allTouches?.first else {
      return
    }
    let previous = callout.selected
    callout.select(at: touch.location(in: callout))
    if callout.selected != previous {
      haptics?.selectionTick()
    }
  }

  @objc private func characterUp(_ sender: UIButton) {
    accentTimer?.invalidate()
    accentTimer = nil
    dismissKeyPopup()
    if let chosen = callout?.selected {
      dismissCallout()
      type(chosen)
      return
    }
    if let title = letterKeys.first(where: { $0.button === sender })?.letter
      ?? sender.configuration?.title
    {
      type(cased(title))
    }
  }

  /// Let go away from the key: only an accent being chosen is typed.
  @objc private func characterReleasedOutside(_ sender: UIButton) {
    accentTimer?.invalidate()
    accentTimer = nil
    dismissKeyPopup()
    if let chosen = callout?.selected {
      type(chosen)
    }
    dismissCallout()
  }

  @objc private func characterCancelled() {
    accentTimer?.invalidate()
    accentTimer = nil
    dismissKeyPopup()
    dismissCallout()
  }

  private func showKeyPopup(_ label: String, over key: UIButton) {
    dismissKeyPopup()
    let popup = KeyPreviewPopup(label: label)
    addSubview(popup)
    let frame = key.convert(key.bounds, to: self)
    let width = max(frame.width + 12, 44)
    let height = frame.height + 10
    popup.frame = CGRect(
      x: min(max(frame.midX - width / 2, 0), bounds.width - width),
      y: frame.minY - height - 4, width: width, height: height)
    keyPopup = popup
  }

  private func dismissKeyPopup() {
    keyPopup?.removeFromSuperview()
    keyPopup = nil
  }

  private func showAccents(_ options: [String], over key: UIButton) {
    let callout = AccentCallout(options: options.map(cased))
    addSubview(callout)
    let frame = key.convert(key.bounds, to: self)
    let width = CGFloat(options.count) * max(frame.width, 34)
    let height = frame.height + 4
    callout.frame = CGRect(
      x: min(max(frame.midX - width / 2, 0), bounds.width - width),
      y: frame.minY - height - 4, width: width, height: height)
    // The first accent, not the letter itself, is what a press is after.
    callout.select(index: 1)
    self.callout = callout
  }

  private func dismissCallout() {
    callout?.removeFromSuperview()
    callout = nil
  }

  @objc private func shiftTapped() {
    haptics?.keyTap()
    let now = Date()
    if let last = lastShiftTap, now.timeIntervalSince(last) < Self.doubleTapWindow {
      shift = .locked
      lastShiftTap = nil
    } else {
      shift = shift == .off ? .once : .off
      lastShiftTap = now
    }
    applyShift()
  }

  @objc private func showSymbols() {
    haptics?.keyTap()
    plane = .symbols
    rebuild()
  }

  @objc private func showMoreSymbols() {
    haptics?.keyTap()
    plane = .moreSymbols
    rebuild()
  }

  @objc private func showLetters() {
    haptics?.keyTap()
    plane = .letters
    rebuild()
  }

  // MARK: - Spacebar (trackpad cursor & double-space period)

  @objc private func spaceDown(_ sender: UIButton, event: UIEvent) {
    haptics?.keyTap()
    trackpadActive = false
    if let touch = event.allTouches?.first {
      trackpadAnchorX = touch.location(in: self).x
    }
    spaceHoldTimer?.invalidate()
    spaceHoldTimer = Timer.scheduledTimer(withTimeInterval: Self.holdDelay, repeats: false) {
      [weak self] _ in
      self?.beginTrackpad()
    }
  }

  @objc private func spaceMoved(_ sender: UIButton, event: UIEvent) {
    guard trackpadActive, let touch = event.allTouches?.first else {
      return
    }
    let currentX = touch.location(in: self).x
    let delta = currentX - trackpadAnchorX
    let steps = Int((delta / Self.trackpadStepPt).rounded(.towardZero))
    guard steps != 0 else {
      return
    }
    trackpadAnchorX += CGFloat(steps) * Self.trackpadStepPt
    adjustCursor(steps)
    haptics?.selectionTick()
  }

  @objc private func spaceUp() {
    let wasTrackpad = trackpadActive
    endTrackpad()
    if wasTrackpad {
      followCursor()
      return
    }
    let now = Date()
    let before = textBeforeCursor()
    if let last = lastSpaceTap, now.timeIntervalSince(last) < Self.doubleTapWindow,
      before.hasSuffix(" "),
      let previous = before.dropLast().last,
      !previous.isWhitespace && !".!?,;:".contains(previous)
    {
      lastSpaceTap = nil
      deleteBackward()
      insert(". ")
    } else {
      lastSpaceTap = now
      insert(" ")
    }
    // As on the system keyboard, a space after symbols goes back to letters.
    if plane != .letters {
      plane = .letters
      rebuild()
    } else {
      followCursor()
    }
  }

  @objc private func spaceCancelled() {
    endTrackpad()
  }

  private func beginTrackpad() {
    spaceHoldTimer = nil
    trackpadActive = true
    haptics?.selectionTick()
    if var config = spaceButton?.configuration {
      config.baseBackgroundColor = .tintColor.withAlphaComponent(0.22)
      spaceButton?.configuration = config
    }
  }

  private func endTrackpad() {
    spaceHoldTimer?.invalidate()
    spaceHoldTimer = nil
    if trackpadActive, var config = spaceButton?.configuration {
      config.baseBackgroundColor = Self.characterKey
      spaceButton?.configuration = config
    }
    trackpadActive = false
  }

  @objc private func typeReturn() {
    haptics?.keyTap()
    type("\n")
  }

  // MARK: - Delete & delete-word swipe

  @objc private func deleteDown(_ sender: UIButton, event: UIEvent) {
    haptics?.keyTap()
    deleteSwipeActive = false
    deletedWords.removeAll()
    deleteSwipeStartX = event.allTouches?.first?.location(in: self).x
    deleteBackward()
    deleteTimer = Timer.scheduledTimer(withTimeInterval: 0.45, repeats: false) { [weak self] _ in
      self?.deleteTimer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) {
        [weak self] _ in
        guard let self, !self.deleteSwipeActive else { return }
        self.deleteBackward()
      }
    }
  }

  @objc private func deleteMoved(_ sender: UIButton, event: UIEvent) {
    guard let startX = deleteSwipeStartX, let touch = event.allTouches?.first else {
      return
    }
    let currentX = touch.location(in: self).x
    let wanted = max(0, Int(((startX - currentX) / Self.deleteWordStepPt).rounded(.down)))
    if !deleteSwipeActive {
      guard wanted > 0 else { return }
      deleteSwipeActive = true
      deleteTimer?.invalidate()
      deleteTimer = nil
    }
    while deletedWords.count < wanted, deletePreviousWord() {
      haptics?.selectionTick()
    }
    while deletedWords.count > wanted, let restored = deletedWords.popLast() {
      insert(restored)
      haptics?.selectionTick()
    }
  }

  private func deletePreviousWord() -> Bool {
    let before = textBeforeCursor()
    guard let count = Self.wordLength(before: before), count > 0 else {
      return false
    }
    let removed = String(before.suffix(count))
    for _ in 0..<count {
      deleteBackward()
    }
    deletedWords.append(removed)
    return true
  }

  /// Trailing spaces/punctuation plus the preceding word (Option-Delete boundary).
  private static func wordLength(before: String) -> Int? {
    guard !before.isEmpty else {
      return nil
    }
    let chars = Array(before)
    var index = chars.count
    while index > 0, chars[index - 1].isWhitespace {
      index -= 1
    }
    let afterSpaces = index
    while index > 0, !chars[index - 1].isWhitespace {
      if index < afterSpaces && chars[index - 1].isPunctuation {
        break
      }
      index -= 1
    }
    return chars.count - index
  }

  @objc private func stopDeleting() {
    deleteTimer?.invalidate()
    deleteTimer = nil
    deleteSwipeStartX = nil
    deleteSwipeActive = false
    deletedWords.removeAll()
    followCursor()
  }
}

/// Elevated preview bubble shown over a pressed letter key.
private final class KeyPreviewPopup: UIView {
  init(label: String) {
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    backgroundColor = UIColor { traits in
      traits.userInterfaceStyle == .dark ? UIColor(white: 0.46, alpha: 1) : .white
    }
    layer.cornerRadius = 8
    layer.shadowColor = UIColor.black.cgColor
    layer.shadowOpacity = 0.25
    layer.shadowRadius = 3
    layer.shadowOffset = CGSize(width: 0, height: 1)
    let text = UILabel()
    text.text = label
    text.textAlignment = .center
    text.font = .systemFont(ofSize: 28, weight: .regular)
    text.textColor = .label
    text.translatesAutoresizingMaskIntoConstraints = false
    addSubview(text)
    NSLayoutConstraint.activate([
      text.leadingAnchor.constraint(equalTo: leadingAnchor),
      text.trailingAnchor.constraint(equalTo: trailingAnchor),
      text.topAnchor.constraint(equalTo: topAnchor),
      text.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }
}

/// A letter's accents above it, the one under the finger picked.
private final class AccentCallout: UIView {
  private let options: [String]
  private var labels: [UILabel] = []
  private(set) var selected: String?

  init(options: [String]) {
    self.options = options
    super.init(frame: .zero)
    backgroundColor = UIColor { traits in
      traits.userInterfaceStyle == .dark ? UIColor(white: 0.42, alpha: 1) : .white
    }
    layer.cornerRadius = 8
    layer.shadowColor = UIColor.black.cgColor
    layer.shadowOpacity = 0.25
    layer.shadowRadius = 3
    layer.shadowOffset = CGSize(width: 0, height: 1)
    let stack = UIStackView()
    stack.distribution = .fillEqually
    stack.translatesAutoresizingMaskIntoConstraints = false
    for option in options {
      let label = UILabel()
      label.text = option
      label.textAlignment = .center
      label.font = .systemFont(ofSize: 22)
      label.layer.cornerRadius = 6
      label.layer.masksToBounds = true
      labels.append(label)
      stack.addArrangedSubview(label)
    }
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -2),
      stack.topAnchor.constraint(equalTo: topAnchor, constant: 2),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  func select(at point: CGPoint) {
    guard bounds.width > 0 else {
      return
    }
    let index = Int(point.x / (bounds.width / CGFloat(options.count)))
    select(index: min(max(index, 0), options.count - 1))
  }

  func select(index: Int) {
    let chosen = min(max(index, 0), options.count - 1)
    selected = options[chosen]
    for (position, label) in labels.enumerated() {
      label.backgroundColor = position == chosen ? .tintColor : .clear
      label.textColor = position == chosen ? .white : .label
    }
  }
}

extension UIView {
  fileprivate func fixedWidth(_ width: CGFloat) -> Self {
    widthAnchor.constraint(equalToConstant: width).isActive = true
    return self
  }
}

extension UIStackView {
  fileprivate func spaced(_ spacing: CGFloat) -> UIStackView {
    self.spacing = spacing
    return self
  }
}
