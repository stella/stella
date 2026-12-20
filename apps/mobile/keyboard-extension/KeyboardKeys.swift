import UIKit

extension KeyboardLayoutChoice {
  var languageCode: String {
    switch self {
    case .qwertz: return "cs"
    case .qwerty: return "en"
    default: return rawValue
    }
  }

  var spacebarLabel: String {
    let code = languageCode
    let locale = Locale(identifier: code)
    return locale.localizedString(forLanguageCode: code)?.capitalized(with: locale) ?? code
  }

  var letterRows: (top: String, middle: String, bottom: String) {
    switch self {
    case .qwertz, .sk, .hu: return ("qwertzuiop", "asdfghjkl", "yxcvbnm")
    case .qwerty, .it, .pt, .pl, .nl, .ro: return ("qwertyuiop", "asdfghjkl", "zxcvbnm")
    case .de: return ("qwertzuiopü", "asdfghjklöä", "yxcvbnm")
    case .fr: return ("azertyuiop", "qsdfghjklm", "wxcvbn")
    case .es: return ("qwertyuiop", "asdfghjklñ", "zxcvbnm")
    case .tr: return ("qwertyuıopğü", "asdfghjklşi", "zxcvbnmöç")
    case .sv, .fi: return ("qwertyuiopå", "asdfghjklöä", "zxcvbnm")
    case .da: return ("qwertyuiopå", "asdfghjklæø", "zxcvbnm")
    case .no: return ("qwertyuiopå", "asdfghjkløæ", "zxcvbnm")
    case .el: return ("ςερτυθιοπ", "ασδφγηξκλ", "ζχψωβνμ")
    case .ru: return ("йцукенгшщзх", "фывапролджэ", "ячсмитьбю")
    case .uk: return ("йцукенгшщзхї", "фівапролджє", "ячсмитьбю")
    case .ar: return ("ضصثقفغعهخحج", "شسيبلاتنمكط", "ئءؤرىةوزظذد")
    case .he: return ("קראטוןםפ", "שדגכעיחלךף", "זסבהנמצתץ")
    }
  }

  func uppercase(_ letter: String) -> String {
    if self == .tr && letter == "i" { return "İ" }
    if letter == "ß" { return "ẞ" }
    return letter.uppercased()
  }
}

/// Shared Hex-proportioned geometry and palette for the full iOS keyboard.
enum KeyboardMetrics {
  static let horizontalInset: CGFloat = 6.5
  static let accessoryTop: CGFloat = 14
  static let accessoryHeight: CGFloat = 44
  static let accessoryGap: CGFloat = 6
  static let keyHeight: CGFloat = 42
  static let landscapeKeyHeight: CGFloat = 32
  static let columnGap: CGFloat = 6
  static let rowGap: CGFloat = 11
  static let landscapeRowGap: CGFloat = 7
  static let cornerRadius: CGFloat = 8

  static func planeHeight(compact: Bool) -> CGFloat {
    let kh = compact ? landscapeKeyHeight : keyHeight
    let rg = compact ? landscapeRowGap : rowGap
    return 4 * kh + 3 * rg
  }

  static func contentHeight(compact: Bool) -> CGFloat {
    let top = compact ? CGFloat(6) : accessoryTop
    let bar = compact ? CGFloat(38) : accessoryHeight
    let gap = compact ? CGFloat(4) : accessoryGap
    return top + bar + gap + planeHeight(compact: compact) + 4
  }
}

enum KeyboardPalette {
  static let backing = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x1F / 255, green: 0x1F / 255, blue: 0x1F / 255, alpha: 1)
      : UIColor(red: 0xD1 / 255, green: 0xD5 / 255, blue: 0xDB / 255, alpha: 1)
  }

  static let characterKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x43 / 255, green: 0x43 / 255, blue: 0x43 / 255, alpha: 1)
      : UIColor.white
  }

  static let functionKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x43 / 255, green: 0x43 / 255, blue: 0x43 / 255, alpha: 1)
      : UIColor(red: 0xF7 / 255, green: 0xF8 / 255, blue: 0xFA / 255, alpha: 1)
  }

  static let pressedKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x62 / 255, green: 0x62 / 255, blue: 0x62 / 255, alpha: 1)
      : UIColor(red: 0xB9 / 255, green: 0xBE / 255, blue: 0xC6 / 255, alpha: 1)
  }

  static let accessoryCapsule = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x35 / 255, green: 0x35 / 255, blue: 0x35 / 255, alpha: 1)
      : UIColor(white: 1, alpha: 0.72)
  }

  static let activeKeyBackground = UIColor { traits in
    traits.userInterfaceStyle == .dark ? .white : UIColor(white: 0.14, alpha: 1)
  }

  static let activeKeyForeground = UIColor { traits in
    traits.userInterfaceStyle == .dark ? UIColor(white: 0.12, alpha: 1) : .white
  }

  static let spacebarLabel = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0xA6 / 255, green: 0xA6 / 255, blue: 0xA6 / 255, alpha: 1)
      : .secondaryLabel
  }
}

/// The characters behind a long press, dead-key composition, and symbol/emoji planes.
enum KeyboardCharacters {
  static let accents: [String: [String]] = [
    "a": ["á", "ä", "à", "â", "ã", "å", "æ", "ą", "ă"],
    "c": ["č", "ç", "ć"],
    "d": ["ď", "đ"],
    "e": ["é", "ě", "è", "ê", "ë", "ę"],
    "g": ["ğ"],
    "i": ["í", "ì", "î", "ï", "ı"],
    "l": ["ľ", "ĺ", "ł"],
    "n": ["ň", "ñ", "ń"],
    "o": ["ó", "ô", "ö", "ò", "õ", "ø", "œ", "ő"],
    "r": ["ř", "ŕ"],
    "s": ["š", "ß", "ś", "ş", "ș"],
    "t": ["ť", "ț"],
    "u": ["ú", "ů", "ü", "ù", "û", "ű"],
    "y": ["ý", "ÿ"],
    "z": ["ž", "ź", "ż"],
    "е": ["ё"], "ь": ["ъ"], "г": ["ґ"],
    "α": ["ά"], "ε": ["έ"], "η": ["ή"], "ι": ["ί", "ϊ", "ΐ"],
    "ο": ["ό"], "υ": ["ύ", "ϋ", "ΰ"], "ω": ["ώ"],
    "ا": ["أ", "إ", "آ", "ٱ"],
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

  enum DeadKey: String, Equatable {
    case acute = "´"
    case caron = "ˇ"

    // Use the same supported letters in either order. Appending a combining
    // scalar avoids a destructive delete/insert pair in the host app.
    func mark(for letter: String) -> String? {
      guard letter.utf8.count == 1 else { return nil }
      switch self {
      case .acute: return "aeiloruy".contains(letter.lowercased()) ? "\u{301}" : nil
      case .caron: return "cdelnrstz".contains(letter.lowercased()) ? "\u{30C}" : nil
      }
    }

    func compose(with letter: String) -> String? {
      guard let suffix = mark(for: letter) else { return nil }
      return (letter + suffix).precomposedStringWithCanonicalMapping
    }

    func suffix(after typed: String, beforeCursor: String, hasSelection: Bool, slovak: Bool) -> String? {
      guard !hasSelection, beforeCursor.last == typed.first else { return nil }
      // In Czech, r + acute begins the next vowel in words such as práce.
      if !slovak && self == .acute && ["l", "r"].contains(typed.lowercased()) { return nil }
      return mark(for: typed)
    }
  }
}

/// Native-proportioned UIKit typing plane with pixel-snapped frames, gap-free
/// multi-touch hit routing, real Czech `´`/`ˇ` dead keys, long-press accents,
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

  private enum Plane {
    case letters
    case symbols
    case moreSymbols
  }

  private enum Shift {
    case off
    case once
    case locked
  }

  private enum KeyKind: Equatable {
    case letter(String)
    case symbol(String)
    case deadKey(KeyboardCharacters.DeadKey)
    case shift
    case delete
    case planeSwitch(Plane, String)
    case emojiSwitch
    case space
    case returnKey
    case globe
  }

  private final class KeyCapView: UIView {
    let kind: KeyKind
    let label = UILabel()
    let iconView = UIImageView()
    var hitFrame: CGRect = .zero
    var highlightUntil: TimeInterval = 0

    init(kind: KeyKind) {
      self.kind = kind
      super.init(frame: .zero)
      isUserInteractionEnabled = false
      layer.cornerRadius = KeyboardMetrics.cornerRadius
      layer.cornerCurve = .continuous
      layer.shadowOpacity = 0
      layer.borderWidth = 0

      label.textAlignment = .center
      label.adjustsFontSizeToFitWidth = true
      label.minimumScaleFactor = 0.75
      label.isUserInteractionEnabled = false
      addSubview(label)

      iconView.contentMode = .center
      iconView.isUserInteractionEnabled = false
      addSubview(iconView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
      nil
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      label.frame = bounds.insetBy(dx: 2, dy: 0)
      iconView.frame = bounds
    }
  }

  private final class TouchState {
    let startedAt = CACurrentMediaTime()
    var enteredAt = CACurrentMediaTime()
    var key: KeyCapView
    var startPoint: CGPoint
    var lastPoint: CGPoint
    var accentTimer: Timer?
    var spaceHoldTimer: Timer?
    var trackpadActive = false
    var trackpadAnchorX: CGFloat = 0
    var deleteSwipeActive = false
    var deleteSwipeAnchorX: CGFloat = 0
    var deletedSegments: [String] = []
    var initialDeletedChar: String?

    init(key: KeyCapView, point: CGPoint) {
      self.key = key
      self.startPoint = point
      self.lastPoint = point
    }
  }

  private static let minimumHighlight: TimeInterval = 0.085
  private static let accentWindow: TimeInterval = 2
  private static let holdDelay: TimeInterval = 0.35
  private static let doubleTapWindow: TimeInterval = 0.32
  private static let trackpadStepPt: CGFloat = 10
  private static let deleteWordStepPt: CGFloat = 34
  private static let deleteRepeatDelay: TimeInterval = 0.45
  private static let deleteRepeatInterval: TimeInterval = 0.08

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

  private let labels: Labels
  private var layout: KeyboardLayoutChoice
  private var plane = Plane.letters
  private var shift = Shift.off
  private var lastTypedLetter: (text: String, time: TimeInterval)?
  private var pendingDeadKey: KeyboardCharacters.DeadKey?
  private var lastShiftTap: Date?
  private var lastSpaceTap: Date?
  private var keyRows: [[KeyCapView]] = []
  private var allKeys: [KeyCapView] = []
  private var activeTouches: [ObjectIdentifier: TouchState] = [:]
  private var deleteTimer: Timer?
  private var deleteStartTimer: Timer?
  private var callout: AccentCallout?
  private var calloutTouchId: ObjectIdentifier?
  private var keyPopup: KeyPreviewPopup?
  var presentEmoji: ((KeyboardEmojiPanel) -> Void)?
  var returnToEmoji: (() -> Void)?
  private weak var emojiPanel: KeyboardEmojiPanel?
  private var recentEmoji: [String] = []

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
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular)),
      for: .normal)
    nextKeyboardButton.accessibilityLabel = labels.nextKeyboard
    nextKeyboardButton.isHidden = true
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
    lastTypedLetter = nil
    pendingDeadKey = nil
    rebuild()
  }

  func invalidateAccentTarget() {
    lastTypedLetter = nil
  }

  func followCursor() {
    guard shift != .locked else {
      return
    }
    shift = wantsCapital() ? .once : .off
    refreshKeyAppearance()
  }

  func stop() {
    lastTypedLetter = nil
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
    pendingDeadKey = nil
    refreshKeyAppearance()
  }

  // MARK: - Plane Construction & Pixel-Snapped Layout

  private func rebuild() {
    stop()
    for key in allKeys {
      key.removeFromSuperview()
    }
    keyRows = []
    allKeys = []

    let specs: [[KeyKind]]
    switch plane {
    case .letters:
      specs = letterPlaneSpecs()
    case .symbols:
      specs = symbolPlaneSpecs(rows: KeyboardCharacters.symbols, alternate: (.moreSymbols, "#+="))
    case .moreSymbols:
      specs = symbolPlaneSpecs(rows: KeyboardCharacters.moreSymbols, alternate: (.symbols, "123"))
    }

    for rowSpec in specs {
      var row: [KeyCapView] = []
      for kind in rowSpec {
        let cap = KeyCapView(kind: kind)
        addSubview(cap)
        row.append(cap)
        allKeys.append(cap)
      }
      keyRows.append(row)
    }

    if nextKeyboardButton.superview == nil {
      addSubview(nextKeyboardButton)
    } else {
      bringSubviewToFront(nextKeyboardButton)
    }

    refreshKeyAppearance()
    setNeedsLayout()
  }

  private func letterPlaneSpecs() -> [[KeyKind]] {
    let rows = layout.letterRows
    let top = rows.top.map { KeyKind.letter(String($0)) }
    var middle = rows.middle.map { KeyKind.letter(String($0)) }
    var bottom = rows.bottom.map { KeyKind.letter(String($0)) }
    if layout != .ar && layout != .he {
      bottom.insert(.shift, at: 0)
    }
    if layout == .qwertz || layout == .sk {
      middle.append(.deadKey(.acute))
      bottom.append(.deadKey(.caron))
    }
    bottom.append(.delete)
    return [top, middle, bottom, bottomRowSpecs(left: .planeSwitch(.symbols, "123"))]
  }

  private func symbolPlaneSpecs(
    rows: [[String]],
    alternate: (Plane, String)
  ) -> [[KeyKind]] {
    [
      rows[0].map(KeyKind.symbol),
      rows[1].map(KeyKind.symbol),
      [.planeSwitch(alternate.0, alternate.1)] + rows[2].map(KeyKind.symbol) + [.delete],
      bottomRowSpecs(left: .planeSwitch(.letters, "ABC")),
    ]
  }

  private func bottomRowSpecs(left: KeyKind) -> [KeyKind] {
    if showGlobeKey {
      return [left, .globe, .emojiSwitch, .space, .returnKey]
    }
    return [left, .emojiSwitch, .space, .returnKey]
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard bounds.width > 0, bounds.height > 0, keyRows.count == 4 else {
      return
    }
    let scale = max(traitCollection.displayScale, 1)
    let compact = bounds.width > 500
    let inset = KeyboardMetrics.horizontalInset
    let colGap = KeyboardMetrics.columnGap
    let rowGap = compact ? KeyboardMetrics.landscapeRowGap : KeyboardMetrics.rowGap
    let totalW = bounds.width - 2 * inset
    let keyH = floor(((bounds.height - 3 * rowGap) / 4) * scale) / scale

    func snap(_ v: CGFloat) -> CGFloat {
      (v * scale).rounded() / scale
    }

    var nextGlobeFrame: CGRect = .zero

    for (rowIndex, row) in keyRows.enumerated() {
      let y = snap(CGFloat(rowIndex) * (keyH + rowGap))
      let frames: [CGRect]
      if rowIndex == 3 {
        frames = layoutBottomRow(row: row, xStart: inset, y: y, totalWidth: totalW, height: keyH, gap: colGap, snap: snap)
      } else if rowIndex == 1 && plane == .letters && row.count == 9 && keyRows[0].count == 10 {
        // Staggered 9-key middle row on ten-column layouts.
        let unitW = (totalW - 9 * colGap) / 10
        let rowW = 9 * unitW + 8 * colGap
        let startX = inset + (totalW - rowW) / 2
        frames = uniformFrames(count: row.count, xStart: startX, y: y, width: rowW, height: keyH, gap: colGap, snap: snap)
      } else if rowIndex == 2 && ((plane == .letters && row.count < 10 && row.first?.kind == .shift) || plane == .symbols || plane == .moreSymbols) {
        // Wider Shift/Symbol and Delete on staggered rows.
        frames = layoutFlankedRow(row: row, xStart: inset, y: y, totalWidth: totalW, height: keyH, gap: colGap, snap: snap)
      } else {
        frames = uniformFrames(count: row.count, xStart: inset, y: y, width: totalW, height: keyH, gap: colGap, snap: snap)
      }

      for (colIndex, cap) in row.enumerated() {
        let frame = frames[colIndex]
        cap.frame = frame
        // Extend hit target halfway into adjacent gaps so no gap drops input.
        let leftPad = colIndex == 0 ? inset : colGap / 2
        let rightPad = colIndex == row.count - 1 ? inset : colGap / 2
        let topPad = rowIndex == 0 ? rowGap / 2 : rowGap / 2
        let bottomPad = rowIndex == 3 ? rowGap / 2 : rowGap / 2
        cap.hitFrame = CGRect(
          x: frame.minX - leftPad,
          y: frame.minY - topPad,
          width: frame.width + leftPad + rightPad,
          height: frame.height + topPad + bottomPad)
        if cap.kind == .globe {
          nextGlobeFrame = frame
        }
      }
    }

    nextKeyboardButton.isHidden = !showGlobeKey || emojiPanel != nil
    if showGlobeKey {
      nextKeyboardButton.frame = nextGlobeFrame
    }
  }

  private func uniformFrames(
    count: Int, xStart: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, gap: CGFloat,
    snap: (CGFloat) -> CGFloat
  ) -> [CGRect] {
    guard count > 0 else { return [] }
    let keyW = (width - CGFloat(count - 1) * gap) / CGFloat(count)
    return (0..<count).map { i in
      let x = snap(xStart + CGFloat(i) * (keyW + gap))
      let nextX = i == count - 1 ? snap(xStart + width) : snap(xStart + CGFloat(i + 1) * (keyW + gap) - gap)
      return CGRect(x: x, y: y, width: max(nextX - x, 1), height: height)
    }
  }

  private func layoutFlankedRow(
    row: [KeyCapView], xStart: CGFloat, y: CGFloat, totalWidth: CGFloat, height: CGFloat, gap: CGFloat,
    snap: (CGFloat) -> CGFloat
  ) -> [CGRect] {
    let middleCount = row.count - 2
    guard middleCount > 0 else {
      return uniformFrames(count: row.count, xStart: xStart, y: y, width: totalWidth, height: height, gap: gap, snap: snap)
    }
    let flankW = snap(totalWidth * 0.13)
    let sideGap = gap * 1.5
    let middleWidth = totalWidth - 2 * flankW - 2 * sideGap
    var result: [CGRect] = [CGRect(x: snap(xStart), y: y, width: flankW, height: height)]
    result.append(
      contentsOf: uniformFrames(
        count: middleCount, xStart: xStart + flankW + sideGap, y: y, width: middleWidth, height: height, gap: gap, snap: snap))
    result.append(CGRect(x: snap(xStart + totalWidth - flankW), y: y, width: flankW, height: height))
    return result
  }

  private func layoutBottomRow(
    row: [KeyCapView], xStart: CGFloat, y: CGFloat, totalWidth: CGFloat, height: CGFloat, gap: CGFloat,
    snap: (CGFloat) -> CGFloat
  ) -> [CGRect] {
    // Hex measured proportions at 402pt: 123 (43.3), Emoji (43.3), Space (flex), Return (93).
    let usable = totalWidth - CGFloat(row.count - 1) * gap
    let smallW = snap(usable * 0.116)
    let returnW = snap(usable * 0.25)
    let smallCount = row.filter { $0.kind != .space && $0.kind != .returnKey }.count
    let spaceW = max(usable - CGFloat(smallCount) * smallW - returnW, 60)

    var x = xStart
    var result: [CGRect] = []
    for (idx, cap) in row.enumerated() {
      let w: CGFloat
      switch cap.kind {
      case .space: w = spaceW
      case .returnKey: w = idx == row.count - 1 ? snap(xStart + totalWidth - x) : returnW
      default: w = smallW
      }
      result.append(CGRect(x: snap(x), y: y, width: max(snap(w), 1), height: height))
      x += w + gap
    }
    return result
  }

  // MARK: - Key Styling

  private func refreshKeyAppearance() {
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
      case .letter(let base):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey
        cap.label.font = .systemFont(ofSize: uppercase ? 23 : 25, weight: .regular)
        cap.label.text = uppercase ? layout.uppercase(base) : base
      case .symbol(let text):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey
        cap.label.font = .systemFont(ofSize: 23, weight: .regular)
        cap.label.text = text
      case .deadKey(let dead):
        let active = !isPressed && pendingDeadKey == dead
        cap.backgroundColor =
          active
          ? KeyboardPalette.activeKeyBackground
          : (isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.characterKey)
        cap.label.textColor = active ? KeyboardPalette.activeKeyForeground : .label
        cap.label.font = .systemFont(ofSize: 24, weight: .regular)
        cap.label.text = dead.rawValue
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
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular))
        cap.iconView.tintColor = active ? KeyboardPalette.activeKeyForeground : .label
      case .delete:
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey
        cap.iconView.image = UIImage(
          systemName: "delete.left",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular))
      case .planeSwitch(_, let title):
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey
        cap.label.font = .systemFont(ofSize: 18, weight: .regular)
        cap.label.text = title
      case .emojiSwitch:
        cap.backgroundColor = isPressed ? KeyboardPalette.pressedKey : KeyboardPalette.functionKey
        cap.iconView.image = KeyboardEmojiPanel.grin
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
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .regular))
          cap.iconView.tintColor = fg
        }
      }
    }
  }

  private var isAccentedReturnKey: Bool {
    switch returnKeyType {
    case .go, .search, .send, .done, .join, .route, .continue:
      return true
    default:
      return false
    }
  }

  private var returnKeyTitle: String? {
    switch returnKeyType {
    case .search: return "Search"
    case .send: return "Send"
    case .go: return "Go"
    case .done: return "Done"
    default: return nil
    }
  }

  // MARK: - Plane-Level Multi-Touch Coordinator

  private func key(at point: CGPoint) -> KeyCapView? {
    if let direct = allKeys.first(where: { $0.kind != .globe && $0.hitFrame.contains(point) }) {
      return direct
    }
    // Nearest key fallback so taps near the border never drop input.
    return allKeys
      .filter { $0.kind != .globe }
      .min { a, b in
        hypot(a.center.x - point.x, a.center.y - point.y)
          < hypot(b.center.x - point.x, b.center.y - point.y)
      }
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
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

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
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
        let delta = point.x - state.trackpadAnchorX
        let steps = Int(delta / Self.trackpadStepPt)
        if steps != 0 {
          state.trackpadAnchorX += CGFloat(steps) * Self.trackpadStepPt
          haptics?.selectionTick()
          adjustCursor(steps)
        }
        continue
      }

      // Delete word-swipe tracking (reversible, including the initial char).
      if state.key.kind == .delete {
        handleDeleteMove(state: state, point: point)
        continue
      }

      // Slide-between-keys for character / dead keys before committing on release.
      if isSlidable(state.key.kind), let hovered = key(at: point), hovered !== state.key,
        isSlidable(hovered.kind)
      {
        state.accentTimer?.invalidate()
        state.accentTimer = nil
        state.enteredAt = CACurrentMediaTime()
        hovered.highlightUntil = 0
        state.key = hovered
        showKeyPopup(for: hovered)
        scheduleAccentIfNeeded(for: hovered, state: state, touchId: id)
        refreshKeyAppearance()
      }
      state.lastPoint = point
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      guard let state = activeTouches.removeValue(forKey: id) else { continue }
      finishTouch(state: state, touchId: id, cancelled: false)
    }
    refreshKeyAppearance()
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      guard let state = activeTouches.removeValue(forKey: id) else { continue }
      finishTouch(state: state, touchId: id, cancelled: true)
    }
    refreshKeyAppearance()
  }

  private func isSlidable(_ kind: KeyKind) -> Bool {
    switch kind {
    case .letter, .symbol, .deadKey:
      return true
    default:
      return false
    }
  }

  private func beginKey(_ cap: KeyCapView, state: TouchState, touchId: ObjectIdentifier) {
    switch cap.kind {
    case .letter, .symbol, .deadKey:
      haptics?.keyTap()
      showKeyPopup(for: cap)
      scheduleAccentIfNeeded(for: cap, state: state, touchId: touchId)
    case .shift:
      haptics?.keyTap()
      toggleShift()
    case .planeSwitch(let target, _):
      haptics?.keyTap()
      pendingDeadKey = nil
      lastTypedLetter = nil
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
      pendingDeadKey = nil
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
        if self.recentEmoji.count > 24 { self.recentEmoji.removeLast() }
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
      lastTypedLetter = nil
      haptics?.keyTap()
      beginDelete(state: state)
    case .space:
      haptics?.keyTap()
      state.spaceHoldTimer = Timer.scheduledTimer(withTimeInterval: Self.holdDelay, repeats: false) {
        [weak self, weak state] _ in
        guard let self, let state else { return }
        self.lastTypedLetter = nil
        state.trackpadActive = true
        state.trackpadAnchorX = state.lastPoint.x
        self.haptics?.selectionTick()
      }
    case .returnKey:
      haptics?.keyTap()
    case .globe:
      break
    }
  }

  // Edge gestures can deliver down and up within one display frame. Keep
  // only the visual feedback alive. Text entry still finishes on touch-up.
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
    DispatchQueue.main.asyncAfter(deadline: .now() + remaining) { [weak self, weak cap, weak popup] in
      guard let self, let cap, cap.highlightUntil == until else { return }
      cap.highlightUntil = 0
      if let popup, self.keyPopup === popup {
        popup.removeFromSuperview()
        self.keyPopup = nil
      }
      self.refreshKeyAppearance()
    }
  }

  private func finishTouch(state: TouchState, touchId: ObjectIdentifier, cancelled: Bool) {
    state.accentTimer?.invalidate()
    state.accentTimer = nil
    state.spaceHoldTimer?.invalidate()
    state.spaceHoldTimer = nil

    if calloutTouchId == touchId {
      let chosen = callout?.selected
      callout?.removeFromSuperview()
      callout = nil
      calloutTouchId = nil
      if !cancelled, let chosen {
        lastTypedLetter = nil
        commitCharacter(chosen)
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

    let candidate = lastTypedLetter
    lastTypedLetter = nil
    switch state.key.kind {
    case .letter(let base):
      let text = shift == .off ? base : layout.uppercase(base)
      commitLetter(text)
    case .symbol(let sym):
      flushPendingDeadKey()
      insert(sym)
      lastSpaceTap = nil
      followCursor()
    case .deadKey(let dead):
      if pendingDeadKey == dead {
        // Double-tap dead key inserts the standalone mark.
        pendingDeadKey = nil
        insert(dead.rawValue)
      } else if pendingDeadKey == nil, let candidate,
        CACurrentMediaTime() - state.startedAt < Self.holdDelay,
        CACurrentMediaTime() - candidate.time < Self.accentWindow,
        let mark = dead.suffix(
          after: candidate.text, beforeCursor: textBeforeCursor(), hasSelection: hasSelection(),
          slovak: layout == .sk)
      {
        insert(mark)
      } else {
        flushPendingDeadKey()
        pendingDeadKey = dead
      }
    case .space:
      handleSpaceTap()
    case .returnKey:
      flushPendingDeadKey()
      lastSpaceTap = nil
      insert("\n")
      followCursor()
    case .shift, .delete, .planeSwitch, .emojiSwitch, .globe:
      break
    }
  }

  // MARK: - Character & Dead-Key Composition

  private func commitLetter(_ text: String) {
    if let dead = pendingDeadKey {
      pendingDeadKey = nil
      if let composed = dead.compose(with: text) {
        commitCharacter(composed)
      } else {
        commitCharacter(dead.rawValue + text)
      }
      return
    }
    commitCharacter(text)
    if layout == .qwertz || layout == .sk {
      lastTypedLetter = (text, CACurrentMediaTime())
    }
  }

  private func commitCharacter(_ text: String) {
    lastSpaceTap = nil
    insert(text)
    if shift == .once {
      shift = .off
    }
  }

  private func flushPendingDeadKey() {
    if let dead = pendingDeadKey {
      pendingDeadKey = nil
      insert(dead.rawValue)
    }
  }

  private func handleSpaceTap() {
    if let dead = pendingDeadKey {
      pendingDeadKey = nil
      insert(dead.rawValue)
      lastSpaceTap = nil
      return
    }
    let now = Date()
    if let previous = lastSpaceTap, now.timeIntervalSince(previous) <= Self.doubleTapWindow {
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

  // MARK: - Reversible Delete & Word-Swipe

  private func beginDelete(state: TouchState) {
    if pendingDeadKey != nil {
      pendingDeadKey = nil
      refreshKeyAppearance()
      return
    }
    lastSpaceTap = nil
    let before = textBeforeCursor()
    state.initialDeletedChar = before.last.map(String.init)
    state.deleteSwipeAnchorX = state.startPoint.x
    deleteBackward()
    followCursor()

    stopDeleting()
    deleteStartTimer = Timer.scheduledTimer(withTimeInterval: Self.deleteRepeatDelay, repeats: false) {
      [weak self, weak state] _ in
      guard let self, let state, !state.deleteSwipeActive else { return }
      self.deleteTimer = Timer.scheduledTimer(withTimeInterval: Self.deleteRepeatInterval, repeats: true) {
        [weak self] _ in
        guard let self else { return }
        self.haptics?.keyTap()
        self.deleteBackward()
        self.followCursor()
      }
    }
  }

  private func handleDeleteMove(state: TouchState, point: CGPoint) {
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
    for _ in 0..<length {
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

  private func stopDeleting() {
    deleteStartTimer?.invalidate()
    deleteStartTimer = nil
    deleteTimer?.invalidate()
    deleteTimer = nil
  }

  // MARK: - Popups & Accents

  private func showKeyPopup(for cap: KeyCapView) {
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

  private func scheduleAccentIfNeeded(for cap: KeyCapView, state: TouchState, touchId: ObjectIdentifier) {
    guard case .letter(let base) = cap.kind, let choices = KeyboardCharacters.accents[base] else {
      return
    }
    let uppercase = shift != .off
    let options = ([base] + choices).map { uppercase ? layout.uppercase($0) : $0 }
    state.accentTimer = Timer.scheduledTimer(withTimeInterval: Self.holdDelay, repeats: false) {
      [weak self, weak cap] _ in
      guard let self, let cap else { return }
      self.keyPopup?.removeFromSuperview()
      self.keyPopup = nil
      self.showAccentCallout(options: options, above: cap, touchId: touchId)
    }
  }

  private func showAccentCallout(options: [String], above cap: KeyCapView, touchId: ObjectIdentifier) {
    callout?.removeFromSuperview()
    haptics?.selectionTick()
    let view = AccentCallout(options: options)
    let width = min(bounds.width - 8, CGFloat(options.count) * 40 + 12)
    let height: CGFloat = 50
    let x = min(max(cap.frame.midX - width / 2, 4), max(bounds.width - width - 4, 4))
    view.frame = CGRect(x: x, y: cap.frame.minY - height - 6, width: width, height: height)
    addSubview(view)
    callout = view
    calloutTouchId = touchId
  }
}

private final class KeyPreviewPopup: UIView {
  weak var anchorKey: UIView?

  init(anchorKey: UIView, text: String) {
    self.anchorKey = anchorKey
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    backgroundColor = KeyboardPalette.pressedKey
    layer.cornerRadius = 10
    layer.cornerCurve = .continuous

    let label = UILabel()
    label.text = text
    label.font = .systemFont(ofSize: 30, weight: .regular)
    label.textColor = .label
    label.textAlignment = .center
    label.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(label)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }
}

private final class AccentCallout: UIView {
  private let options: [String]
  private var cells: [UILabel] = []
  private var selectedIndex = 0

  var selected: String {
    options[selectedIndex]
  }

  init(options: [String]) {
    self.options = options
    super.init(frame: .zero)
    // The top row overlaps the toolbar. Keep its controls out of the accent choices.
    backgroundColor = KeyboardPalette.characterKey
    layer.cornerRadius = 12
    layer.cornerCurve = .continuous

    let stack = UIStackView()
    stack.semanticContentAttribute = .forceLeftToRight
    stack.distribution = .fillEqually
    stack.spacing = 2
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
      stack.topAnchor.constraint(equalTo: topAnchor, constant: 5),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -5),
    ])

    for option in options {
      let label = UILabel()
      label.text = option
      label.font = .systemFont(ofSize: 22, weight: .regular)
      label.textAlignment = .center
      label.layer.cornerRadius = 8
      label.layer.cornerCurve = .continuous
      label.clipsToBounds = true
      cells.append(label)
      stack.addArrangedSubview(label)
    }
    select(index: 0)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    nil
  }

  func select(at point: CGPoint) {
    guard !options.isEmpty, bounds.width > 0 else { return }
    let ratio = max(0, min(0.999, point.x / bounds.width))
    select(index: Int(ratio * CGFloat(options.count)))
  }

  func select(index: Int) {
    selectedIndex = max(0, min(options.count - 1, index))
    for (idx, cell) in cells.enumerated() {
      let active = idx == selectedIndex
      cell.backgroundColor = active ? .tintColor : .clear
      cell.textColor = active ? .white : .label
    }
  }
}
