import UIKit

/// The app bundles Unicode CLDR data (scripts/keyboard-emoji.ts) so queries
/// stay inside the extension. Joined sequences inherit their component names.
private struct EmojiIndex {
  private let entries: [(emoji: String, keywords: String)]

  init(groups: [[String]], language: String) {
    var terms: [String: String] = [:]
    let preferred = Locale.preferredLanguages.first?.prefix { $0 != "-" }
    var codes: Set<String> = [language, "en"]
    if let preferred { codes.insert(String(preferred)) }
    let locales = codes.map { Locale(identifier: $0) }
    for code in codes {
      guard let url = Bundle.main.url(
        forResource: code, withExtension: "txt", subdirectory: "KeyboardEmoji.bundle"
      ) else {
        precondition(code != language && code != "en", "Missing emoji search resource for " + code)
        continue
      }
      do {
        let data = try String(contentsOf: url, encoding: .utf8)
        for line in data.split(separator: "\n") {
          let pair = line.split(separator: "\t", maxSplits: 1)
          precondition(pair.count == 2, "Invalid emoji search resource")
          terms[String(pair[0]), default: ""] += " " + pair[1]
        }
      } catch {
        preconditionFailure("Unreadable emoji search resource: " + error.localizedDescription)
      }
    }
    entries = groups.dropFirst().joined().map { emoji in
      let base = emoji.replacingOccurrences(of: "\u{FE0F}", with: "")
      var words = terms[base] ?? base.components(separatedBy: "\u{200D}")
        .compactMap { terms[$0] }.joined(separator: " ")
      let scalars = base.unicodeScalars
      if scalars.count == 2, scalars.allSatisfy({ (0x1F1E6...0x1F1FF).contains($0.value) }) {
        let region = scalars.compactMap { Unicode.Scalar($0.value - 0x1F1E6 + 65) }
          .map(String.init).joined()
        words += " " + region + " " + locales.compactMap {
          $0.localizedString(forRegionCode: region)
        }.joined(separator: " ")
      }
      return (emoji, Self.normalize(words))
    }
  }

  private static func normalize(_ value: String) -> String {
    value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
  }

  func matches(_ query: String) -> [String] {
    let words = Self.normalize(query).split(whereSeparator: \.isWhitespace).map(String.init)
    return entries.compactMap { entry in
      words.allSatisfy { entry.keywords.contains($0) } ? entry.emoji : nil
    }
  }
}

private final class EmojiCell: UICollectionViewCell {
  let glyph = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    glyph.textAlignment = .center
    glyph.font = .systemFont(ofSize: 29)
    glyph.frame = contentView.bounds
    glyph.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    contentView.addSubview(glyph)
    contentView.layer.cornerRadius = 11
    contentView.layer.cornerCurve = .continuous
    isAccessibilityElement = true
    accessibilityTraits = .button
  }

  override var isHighlighted: Bool {
    didSet {
      contentView.backgroundColor = isHighlighted ? KeyboardPalette.pressedKey : .clear
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }
}

/// A horizontally scrolling grid. Recent picks live only in the keyboard instance.
final class KeyboardEmojiPanel: UIView, UICollectionViewDataSource, UICollectionViewDelegate {
  static let recentLimit = 32
  var pick: ((String) -> Void)?
  var erase: (() -> Void)?
  var close: (() -> Void)?

  static let grin = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 24)).image { _ in
    let rim = UIBezierPath(ovalIn: CGRect(x: 1.5, y: 1.5, width: 21, height: 21))
    rim.lineWidth = 1.6
    rim.stroke()
    for x in [CGFloat(7), CGFloat(14)] {
      UIBezierPath(ovalIn: CGRect(x: x, y: 7, width: 3, height: 4)).fill()
    }
    let smile = UIBezierPath()
    smile.move(to: CGPoint(x: 5.5, y: 13))
    smile.addLine(to: CGPoint(x: 18.5, y: 13))
    smile.addCurve(to: CGPoint(x: 5.5, y: 13), controlPoint1: CGPoint(x: 17, y: 21),
                   controlPoint2: CGPoint(x: 7, y: 21))
    smile.append(UIBezierPath(rect: CGRect(x: 7.5, y: 14, width: 9, height: 1.5)))
    smile.usesEvenOddFillRule = true
    smile.fill()
  }.withRenderingMode(.alwaysTemplate)

  weak var haptics: KeyboardHaptics?
  private let layout: KeyboardLayoutChoice
  private let labels: KeyboardKeys.Labels
  private let groups: [[String]]
  private lazy var index = EmojiIndex(groups: groups, language: layout.languageCode)
  private var query = ""
  private var results: [String]?
  private var searchKeys: KeyboardKeys?
  private let search = UIButton(type: .system)
  private let cancel = UIButton(type: .system)
  private let empty = UILabel()

  private func items(in section: Int) -> [String] {
    results ?? groups[section]
  }
  private let flow = UICollectionViewFlowLayout()
  private lazy var grid = UICollectionView(frame: .zero, collectionViewLayout: flow)
  private let bar = UIStackView()
  private var categories: [UIButton] = []
  private let selection = UIView()
  private let registration = UICollectionView.CellRegistration<EmojiCell, String> {
    cell, _, emoji in
    cell.glyph.text = emoji
    cell.accessibilityLabel = emoji
  }

  init(recent: [String], layout: KeyboardLayoutChoice, labels: KeyboardKeys.Labels) {
    self.layout = layout
    self.labels = labels
    var frequent = recent
    for emoji in "😂❤️👍😭🙏😘🥰😍😊🎉😁💕🤔🔥👏🙌😅🤣🤗😎💯✅✨👀🥹😢🙈💪🤝😬😇🫶".map(String.init)
      where !frequent.contains(emoji) {
      frequent.append(emoji)
    }
    groups = [Array(frequent.prefix(Self.recentLimit))] + Self.catalog.map { $0.characters.map(String.init) }
    super.init(frame: .zero)
    backgroundColor = KeyboardPalette.backing
    flow.scrollDirection = .horizontal
    flow.minimumLineSpacing = 0
    flow.minimumInteritemSpacing = 0
    grid.backgroundColor = .clear
    grid.showsHorizontalScrollIndicator = false
    grid.contentInsetAdjustmentBehavior = .never
    grid.decelerationRate = .fast
    grid.delaysContentTouches = false
    if #available(iOS 26.0, *) {
      grid.topEdgeEffect.isHidden = true
      grid.bottomEdgeEffect.isHidden = true
      grid.leftEdgeEffect.isHidden = true
      grid.rightEdgeEffect.isHidden = true
    }
    grid.dataSource = self
    grid.delegate = self
    addSubview(grid)
    bar.distribution = .fill
    bar.tintColor = .label
    selection.backgroundColor = KeyboardPalette.accessoryCapsule
    selection.isUserInteractionEnabled = false
    bar.addSubview(selection)
    addSubview(bar)
    let strings = KeyboardStrings.current
    search.contentHorizontalAlignment = .leading
    search.tintColor = .secondaryLabel
    search.setTitleColor(.secondaryLabel, for: .normal)
    search.setPreferredSymbolConfiguration(.init(pointSize: 14, weight: .medium), forImageIn: .normal)
    search.backgroundColor = KeyboardPalette.accessoryCapsule
    search.layer.cornerRadius = 12
    search.layer.cornerCurve = .continuous
    var configuration = UIButton.Configuration.plain()
    configuration.contentInsets = .init(top: 0, leading: 12, bottom: 0, trailing: 12)
    configuration.imagePadding = 7
    configuration.titleLineBreakMode = .byTruncatingHead
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var attributes = incoming
      attributes.font = .systemFont(ofSize: 15)
      return attributes
    }
    search.configuration = configuration
    search.setImage(UIImage(systemName: "magnifyingglass"), for: .normal)
    search.setTitle(strings.searchEmoji, for: .normal)
    search.addAction(UIAction { [weak self] _ in self?.beginSearch() }, for: .touchUpInside)
    addSubview(search)
    cancel.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
    cancel.tintColor = .secondaryLabel
    cancel.accessibilityLabel = strings.cancel
    cancel.isHidden = true
    cancel.addAction(UIAction { [weak self] _ in self?.endSearch() }, for: .touchUpInside)
    addSubview(cancel)
    empty.text = strings.noEmoji
    empty.textAlignment = .center
    empty.textColor = .secondaryLabel
    empty.font = .systemFont(ofSize: 15)
    empty.isHidden = true
    grid.backgroundView = empty
    let abc = UIButton(type: .system, primaryAction: UIAction(title: "ABC") { [weak self] _ in
      self?.close?()
    })
    abc.titleLabel?.font = .systemFont(ofSize: 14, weight: .medium)
    abc.titleLabel?.adjustsFontSizeToFitWidth = true
    abc.widthAnchor.constraint(equalToConstant: 44).isActive = true
    abc.accessibilityLabel = strings.letters
    bar.addArrangedSubview(abc)
    for (index, symbol) in (["clock"] + Self.catalog.map(\.symbol)).enumerated() {
      let image = symbol == "face.smiling" ? Self.grin : UIImage(systemName: symbol)
      let button = UIButton(type: .system, primaryAction: UIAction(image: image) {
        [weak self] _ in
        self?.haptics?.selectionTick()
        self?.grid.scrollToItem(at: IndexPath(item: 0, section: index), at: .left, animated: false)
      })
      button.setPreferredSymbolConfiguration(.init(pointSize: 15, weight: .medium), forImageIn: .normal)
      bar.addArrangedSubview(button)
      if let first = categories.first {
        button.widthAnchor.constraint(equalTo: first.widthAnchor).isActive = true
      }
      button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      button.accessibilityLabel = index == 0 ? nil : groups[index].prefix(3).joined(separator: " ")
      categories.append(button)
    }
    let delete = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "delete.left")) {
      [weak self] _ in self?.erase?()
    })
    delete.setPreferredSymbolConfiguration(.init(pointSize: 17, weight: .medium), forImageIn: .normal)
    delete.accessibilityLabel = strings.delete
    bar.addArrangedSubview(delete)
    delete.widthAnchor.constraint(equalTo: abc.widthAnchor).isActive = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  // These keys have no textDocumentProxy callbacks. Only a pick can reach
  // the host, including during repeat delete, an accent hold or a plane change.
  private func beginSearch() {
    guard searchKeys == nil else { return }
    let keys = KeyboardKeys(layout: layout, labels: labels)
    keys.haptics = haptics
    keys.returnToEmoji = { [weak self] in self?.endSearch() }
    keys.textBeforeCursor = { [weak self] in self?.query ?? "" }
    keys.deleteBackward = { [weak self] in
      guard let self, !self.query.isEmpty else { return }
      self.query.removeLast()
      self.filter()
    }
    keys.insert = { [weak self] text in
      guard let self else { return }
      if text == "\n" {
        if let first = self.results?.first { self.pick?(first) }
        self.endSearch()
        return
      }
      guard self.query.count < 64 else { return }
      self.query.append(text)
      self.filter()
    }
    keys.returnKeyType = .done
    searchKeys = keys
    addSubview(keys)
    bar.isHidden = true
    cancel.isHidden = false
    filter()
    setNeedsLayout()
  }

  private func endSearch() {
    searchKeys?.stop()
    searchKeys?.removeFromSuperview()
    searchKeys = nil
    bar.isHidden = false
    cancel.isHidden = true
    query = ""
    filter()
    setNeedsLayout()
  }

  private func filter() {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    results = trimmed.isEmpty ? nil : index.matches(trimmed)
    search.setTitle(query.isEmpty ? KeyboardStrings.current.searchEmoji : query, for: .normal)
    search.tintColor = query.isEmpty ? .secondaryLabel : .label
    search.setTitleColor(search.tintColor, for: .normal)
    empty.isHidden = results?.isEmpty != true
    grid.reloadData()
    grid.setContentOffset(.zero, animated: false)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let inset: CGFloat = 10
    let searching = searchKeys != nil
    let actionWidth: CGFloat = searching ? 44 : 0
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    search.frame = CGRect(x: inset + (rtl ? actionWidth : 0), y: 7,
      width: max(0, bounds.width - 2 * inset - actionWidth), height: 34)
    cancel.frame = CGRect(x: rtl ? inset : search.frame.maxX, y: 0, width: 44, height: 44)
    let height = searching ? 42 : max(0, bounds.height - 92)
    let available = max(0, bounds.width - 2 * KeyboardMetrics.horizontalInset)
    let columns = max(1, floor(available / 44))
    let scale = max(1, traitCollection.displayScale)
    let width = floor(available * scale / columns) / scale
    let margin = (bounds.width - columns * width) / 2
    let rows = max(1, floor(height / 42))
    let gridHeight = floor(height * scale / rows) / scale * rows
    grid.frame = CGRect(x: margin, y: 46, width: columns * width, height: gridHeight)
    bar.frame = CGRect(x: inset, y: grid.frame.maxY + 1, width: max(0, bounds.width - 2 * inset), height: 44)
    bar.layoutIfNeeded()
    searchKeys?.frame = CGRect(x: 0, y: grid.frame.maxY, width: bounds.width,
      height: max(0, bounds.height - grid.frame.maxY))
    guard height > 0, width > 0 else { return }
    let size = CGSize(width: width, height: gridHeight / rows)
    if flow.itemSize != size { flow.itemSize = size }
    scrollViewDidScroll(grid)
  }

  func numberOfSections(in collectionView: UICollectionView) -> Int {
    results == nil ? groups.count : 1
  }

  func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
    items(in: section).count
  }

  func collectionView(_ collectionView: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
    collectionView.dequeueConfiguredReusableCell(using: registration, for: path, item: items(in: path.section)[path.item])
  }

  func collectionView(_ collectionView: UICollectionView, didSelectItemAt path: IndexPath) {
    pick?(items(in: path.section)[path.item])
  }

  // Single-person modifier bases from the same Unicode version as the grid.
  private static let toneBases = Set("☝⛹✊✋✌✍🎅🏂🏃🏄🏇🏊🏋🏌👂👃👆👇👈👉👊👋👌👍👎👏👐👦👧👨👩👫👬👭👮👰👱👲👳👴👵👶👷👸👼💁💂💃💅💆💇💏💑💪🕴🕵🕺🖐🖕🖖🙅🙆🙇🙋🙌🙍🙎🙏🚣🚴🚵🚶🛀🛌🤌🤏🤘🤙🤚🤛🤜🤝🤞🤟🤦🤰🤱🤲🤳🤴🤵🤶🤷🤸🤹🤽🤾🥷🦵🦶🦸🦹🦻🧍🧎🧏🧑🧒🧓🧔🧕🧖🧗🧘🧙🧚🧛🧜🧝🫃🫄🫅🫰🫱🫲🫳🫴🫵🫶🫷🫸".unicodeScalars)

  func collectionView(
    _ collectionView: UICollectionView, contextMenuConfigurationForItemAt path: IndexPath,
    point: CGPoint
  ) -> UIContextMenuConfiguration? {
    let emoji = items(in: path.section)[path.item]
    guard let base = emoji.unicodeScalars.first, Self.toneBases.contains(base),
      emoji.unicodeScalars.dropFirst().allSatisfy({ $0.value == 0xFE0F || $0.properties.isEmojiModifier })
    else { return nil }
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      let actions = ["🏻", "🏼", "🏽", "🏾", "🏿"].map { tone in
        let variant = String(base) + tone
        return UIAction(title: variant) { [weak self] _ in self?.pick?(variant) }
      }
      return UIMenu(children: actions)
    }
  }

  func scrollViewWillEndDragging(
    _ scrollView: UIScrollView, withVelocity velocity: CGPoint,
    targetContentOffset target: UnsafeMutablePointer<CGPoint>
  ) {
    let width = flow.itemSize.width
    guard width > 0 else { return }
    let last = max(0, grid.contentSize.width - grid.bounds.width)
    target.pointee.x = max(0, min(last, (target.pointee.x / width).rounded() * width))
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    let point = CGPoint(x: grid.bounds.minX + flow.itemSize.width / 2, y: grid.bounds.midY)
    let section = grid.indexPathForItem(at: point)?.section
      ?? grid.indexPathsForVisibleItems.map(\.section).min() ?? 0
    for (index, button) in categories.enumerated() {
      button.tintColor = section == index ? .label : .secondaryLabel
      if section == index {
        let diameter = max(0, min(32, button.bounds.width - 1))
        selection.bounds.size = CGSize(width: diameter, height: diameter)
        selection.layer.cornerRadius = diameter / 2
        selection.center = button.center
      }
      button.accessibilityTraits = section == index ? [.selected, .button] : .button
    }
  }

  // Unicode Emoji 15.1, fully-qualified base sequences grouped for the picker.
  private static let catalog: [(symbol: String, characters: String)] = [
    ("face.smiling",
      "😀😃😄😁😆😅🤣😂🙂🙃🫠😉😊😇🥰😍🤩😘😗☺️😚😙🥲😋😛😜🤪😝"
      + "🤑🤗🤭🫢🫣🤫🤔🫡🤐🤨😐😑😶🫥😶‍🌫️😏😒🙄😬😮‍💨🤥🫨🙂‍↔️🙂‍↕️😌😔😪🤤"
      + "😴😷🤒🤕🤢🤮🤧🥵🥶🥴😵😵‍💫🤯🤠🥳🥸😎🤓🧐😕🫤😟🙁☹️😮😯😲😳"
      + "🥺🥹😦😧😨😰😥😢😭😱😖😣😞😓😩😫🥱😤😡😠🤬😈👿💀☠️💩🤡👹"
      + "👺👻👽👾🤖😺😸😹😻😼😽🙀😿😾🙈🙉🙊💌💘💝💖💗💓💞💕💟❣️💔"
      + "❤️‍🔥❤️‍🩹❤️🩷🧡💛💚💙🩵💜🤎🖤🩶🤍💋💯💢💥💫💦💨🕳️💬👁️‍🗨️🗨️🗯️💭💤"
      + "👋🤚🖐️✋🖖🫱🫲🫳🫴🫷🫸👌🤌🤏✌️🤞🫰🤟🤘🤙👈👉👆🖕👇☝️🫵👍"
      + "👎✊👊🤛🤜👏🙌🫶👐🤲🤝🙏✍️💅🤳💪🦾🦿🦵🦶👂🦻👃🧠🫀🫁🦷🦴"
      + "👀👁️👅👄🫦👶🧒👦👧🧑👱👨🧔🧔‍♂️🧔‍♀️👨‍🦰👨‍🦱👨‍🦳👨‍🦲👩👩‍🦰🧑‍🦰👩‍🦱🧑‍🦱👩‍🦳🧑‍🦳👩‍🦲🧑‍🦲"
      + "👱‍♀️👱‍♂️🧓👴👵🙍🙍‍♂️🙍‍♀️🙎🙎‍♂️🙎‍♀️🙅🙅‍♂️🙅‍♀️🙆🙆‍♂️🙆‍♀️💁💁‍♂️💁‍♀️🙋🙋‍♂️🙋‍♀️🧏🧏‍♂️🧏‍♀️🙇🙇‍♂️"
      + "🙇‍♀️🤦🤦‍♂️🤦‍♀️🤷🤷‍♂️🤷‍♀️🧑‍⚕️👨‍⚕️👩‍⚕️🧑‍🎓👨‍🎓👩‍🎓🧑‍🏫👨‍🏫👩‍🏫🧑‍⚖️👨‍⚖️👩‍⚖️🧑‍🌾👨‍🌾👩‍🌾🧑‍🍳👨‍🍳👩‍🍳🧑‍🔧👨‍🔧👩‍🔧"
      + "🧑‍🏭👨‍🏭👩‍🏭🧑‍💼👨‍💼👩‍💼🧑‍🔬👨‍🔬👩‍🔬🧑‍💻👨‍💻👩‍💻🧑‍🎤👨‍🎤👩‍🎤🧑‍🎨👨‍🎨👩‍🎨🧑‍✈️👨‍✈️👩‍✈️🧑‍🚀👨‍🚀👩‍🚀🧑‍🚒👨‍🚒👩‍🚒👮"
      + "👮‍♂️👮‍♀️🕵️🕵️‍♂️🕵️‍♀️💂💂‍♂️💂‍♀️🥷👷👷‍♂️👷‍♀️🫅🤴👸👳👳‍♂️👳‍♀️👲🧕🤵🤵‍♂️🤵‍♀️👰👰‍♂️👰‍♀️🤰🫃"
      + "🫄🤱👩‍🍼👨‍🍼🧑‍🍼👼🎅🤶🧑‍🎄🦸🦸‍♂️🦸‍♀️🦹🦹‍♂️🦹‍♀️🧙🧙‍♂️🧙‍♀️🧚🧚‍♂️🧚‍♀️🧛🧛‍♂️🧛‍♀️🧜🧜‍♂️🧜‍♀️🧝"
      + "🧝‍♂️🧝‍♀️🧞🧞‍♂️🧞‍♀️🧟🧟‍♂️🧟‍♀️🧌💆💆‍♂️💆‍♀️💇💇‍♂️💇‍♀️🚶🚶‍♂️🚶‍♀️🚶‍➡️🚶‍♀️‍➡️🚶‍♂️‍➡️🧍🧍‍♂️🧍‍♀️🧎🧎‍♂️🧎‍♀️🧎‍➡️"
      + "🧎‍♀️‍➡️🧎‍♂️‍➡️🧑‍🦯🧑‍🦯‍➡️👨‍🦯👨‍🦯‍➡️👩‍🦯👩‍🦯‍➡️🧑‍🦼🧑‍🦼‍➡️👨‍🦼👨‍🦼‍➡️👩‍🦼👩‍🦼‍➡️🧑‍🦽🧑‍🦽‍➡️👨‍🦽👨‍🦽‍➡️👩‍🦽👩‍🦽‍➡️🏃🏃‍♂️🏃‍♀️🏃‍➡️🏃‍♀️‍➡️🏃‍♂️‍➡️💃🕺"
      + "🕴️👯👯‍♂️👯‍♀️🧖🧖‍♂️🧖‍♀️🧗🧗‍♂️🧗‍♀️🤺🏇⛷️🏂🏌️🏌️‍♂️🏌️‍♀️🏄🏄‍♂️🏄‍♀️🚣🚣‍♂️🚣‍♀️🏊🏊‍♂️🏊‍♀️⛹️⛹️‍♂️"
      + "⛹️‍♀️🏋️🏋️‍♂️🏋️‍♀️🚴🚴‍♂️🚴‍♀️🚵🚵‍♂️🚵‍♀️🤸🤸‍♂️🤸‍♀️🤼🤼‍♂️🤼‍♀️🤽🤽‍♂️🤽‍♀️🤾🤾‍♂️🤾‍♀️🤹🤹‍♂️🤹‍♀️🧘🧘‍♂️🧘‍♀️"
      + "🛀🛌🧑‍🤝‍🧑👭👫👬💏👩‍❤️‍💋‍👨👨‍❤️‍💋‍👨👩‍❤️‍💋‍👩💑👩‍❤️‍👨👨‍❤️‍👨👩‍❤️‍👩👨‍👩‍👦👨‍👩‍👧👨‍👩‍👧‍👦👨‍👩‍👦‍👦👨‍👩‍👧‍👧👨‍👨‍👦👨‍👨‍👧👨‍👨‍👧‍👦👨‍👨‍👦‍👦👨‍👨‍👧‍👧👩‍👩‍👦👩‍👩‍👧👩‍👩‍👧‍👦👩‍👩‍👦‍👦"
      + "👩‍👩‍👧‍👧👨‍👦👨‍👦‍👦👨‍👧👨‍👧‍👦👨‍👧‍👧👩‍👦👩‍👦‍👦👩‍👧👩‍👧‍👦👩‍👧‍👧🗣️👤👥🫂👪🧑‍🧑‍🧒🧑‍🧑‍🧒‍🧒🧑‍🧒🧑‍🧒‍🧒👣"),
    ("pawprint",
      "🐵🐒🦍🦧🐶🐕🦮🐕‍🦺🐩🐺🦊🦝🐱🐈🐈‍⬛🦁🐯🐅🐆🐴🫎🫏🐎🦄🦓🦌🦬🐮"
      + "🐂🐃🐄🐷🐖🐗🐽🐏🐑🐐🐪🐫🦙🦒🐘🦣🦏🦛🐭🐁🐀🐹🐰🐇🐿️🦫🦔🦇"
      + "🐻🐻‍❄️🐨🐼🦥🦦🦨🦘🦡🐾🦃🐔🐓🐣🐤🐥🐦🐧🕊️🦅🦆🦢🦉🦤🪶🦩🦚🦜"
      + "🪽🐦‍⬛🪿🐦‍🔥🐸🐊🐢🦎🐍🐲🐉🦕🦖🐳🐋🐬🦭🐟🐠🐡🦈🐙🐚🪸🪼🐌🦋🐛"
      + "🐜🐝🪲🐞🦗🪳🕷️🕸️🦂🦟🪰🪱🦠💐🌸💮🪷🏵️🌹🥀🌺🌻🌼🌷🪻🌱🪴🌲"
      + "🌳🌴🌵🌾🌿☘️🍀🍁🍂🍃🪹🪺🍄"),
    ("fork.knife",
      "🍇🍈🍉🍊🍋🍋‍🟩🍌🍍🥭🍎🍏🍐🍑🍒🍓🫐🥝🍅🫒🥥🥑🍆🥔🥕🌽🌶️🫑🥒"
      + "🥬🥦🧄🧅🥜🫘🌰🫚🫛🍄‍🟫🍞🥐🥖🫓🥨🥯🥞🧇🧀🍖🍗🥩🥓🍔🍟🍕🌭🥪"
      + "🌮🌯🫔🥙🧆🥚🍳🥘🍲🫕🥣🥗🍿🧈🧂🥫🍱🍘🍙🍚🍛🍜🍝🍠🍢🍣🍤🍥"
      + "🥮🍡🥟🥠🥡🦀🦞🦐🦑🦪🍦🍧🍨🍩🍪🎂🍰🧁🥧🍫🍬🍭🍮🍯🍼🥛☕🫖"
      + "🍵🍶🍾🍷🍸🍹🍺🍻🥂🥃🫗🥤🧋🧃🧉🧊🥢🍽️🍴🥄🔪🫙🏺"),
    ("car",
      "🌍🌎🌏🌐🗺️🗾🧭🏔️⛰️🌋🗻🏕️🏖️🏜️🏝️🏞️🏟️🏛️🏗️🧱🪨🪵🛖🏘️🏚️🏠🏡🏢"
      + "🏣🏤🏥🏦🏨🏩🏪🏫🏬🏭🏯🏰💒🗼🗽⛪🕌🛕🕍⛩️🕋⛲⛺🌁🌃🏙️🌄🌅"
      + "🌆🌇🌉♨️🎠🛝🎡🎢💈🎪🚂🚃🚄🚅🚆🚇🚈🚉🚊🚝🚞🚋🚌🚍🚎🚐🚑🚒"
      + "🚓🚔🚕🚖🚗🚘🚙🛻🚚🚛🚜🏎️🏍️🛵🦽🦼🛺🚲🛴🛹🛼🚏🛣️🛤️🛢️⛽🛞🚨"
      + "🚥🚦🛑🚧⚓🛟⛵🛶🚤🛳️⛴️🛥️🚢✈️🛩️🛫🛬🪂💺🚁🚟🚠🚡🛰️🚀🛸🛎️🧳"
      + "⌛⏳⌚⏰⏱️⏲️🕰️🕛🕧🕐🕜🕑🕝🕒🕞🕓🕟🕔🕠🕕🕡🕖🕢🕗🕣🕘🕤🕙"
      + "🕥🕚🕦🌑🌒🌓🌔🌕🌖🌗🌘🌙🌚🌛🌜🌡️☀️🌝🌞🪐⭐🌟🌠🌌☁️⛅⛈️🌤️"
      + "🌥️🌦️🌧️🌨️🌩️🌪️🌫️🌬️🌀🌈🌂☂️☔⛱️⚡❄️☃️⛄☄️🔥💧🌊"),
    ("sportscourt",
      "🎃🎄🎆🎇🧨✨🎈🎉🎊🎋🎍🎎🎏🎐🎑🧧🎀🎁🎗️🎟️🎫🎖️🏆🏅🥇🥈🥉⚽"
      + "⚾🥎🏀🏐🏈🏉🎾🥏🎳🏏🏑🏒🥍🏓🏸🥊🥋🥅⛳⛸️🎣🤿🎽🎿🛷🥌🎯🪀"
      + "🪁🔫🎱🔮🪄🎮🕹️🎰🎲🧩🧸🪅🪩🪆♠️♥️♦️♣️♟️🃏🀄🎴🎭🖼️🎨🧵🪡🧶"
      + "🪢"),
    ("lightbulb",
      "👓🕶️🥽🥼🦺👔👕👖🧣🧤🧥🧦👗👘🥻🩱🩲🩳👙👚🪭👛👜👝🛍️🎒🩴👞"
      + "👟🥾🥿👠👡🩰👢🪮👑👒🎩🎓🧢🪖⛑️📿💄💍💎🔇🔈🔉🔊📢📣📯🔔🔕"
      + "🎼🎵🎶🎙️🎚️🎛️🎤🎧📻🎷🪗🎸🎹🎺🎻🪕🥁🪘🪇🪈📱📲☎️📞📟📠🔋🪫"
      + "🔌💻🖥️🖨️⌨️🖱️🖲️💽💾💿📀🧮🎥🎞️📽️🎬📺📷📸📹📼🔍🔎🕯️💡🔦🏮🪔"
      + "📔📕📖📗📘📙📚📓📒📃📜📄📰🗞️📑🔖🏷️💰🪙💴💵💶💷💸💳🧾💹✉️"
      + "📧📨📩📤📥📦📫📪📬📭📮🗳️✏️✒️🖋️🖊️🖌️🖍️📝💼📁📂🗂️📅📆🗒️🗓️📇"
      + "📈📉📊📋📌📍📎🖇️📏📐✂️🗃️🗄️🗑️🔒🔓🔏🔐🔑🗝️🔨🪓⛏️⚒️🛠️🗡️⚔️💣"
      + "🪃🏹🛡️🪚🔧🪛🔩⚙️🗜️⚖️🦯🔗⛓️‍💥⛓️🪝🧰🧲🪜⚗️🧪🧫🧬🔬🔭📡💉🩸💊"
      + "🩹🩼🩺🩻🚪🛗🪞🪟🛏️🛋️🪑🚽🪠🚿🛁🪤🪒🧴🧷🧹🧺🧻🪣🧼🫧🪥🧽🧯"
      + "🛒🚬⚰️🪦⚱️🧿🪬🗿🪧🪪"),
    ("heart",
      "🏧🚮🚰♿🚹🚺🚻🚼🚾🛂🛃🛄🛅⚠️🚸⛔🚫🚳🚭🚯🚱🚷📵🔞☢️☣️⬆️↗️"
      + "➡️↘️⬇️↙️⬅️↖️↕️↔️↩️↪️⤴️⤵️🔃🔄🔙🔚🔛🔜🔝🛐⚛️🕉️✡️☸️☯️✝️☦️☪️"
      + "☮️🕎🔯🪯♈♉♊♋♌♍♎♏♐♑♒♓⛎🔀🔁🔂▶️⏩⏭️⏯️◀️⏪⏮️🔼"
      + "⏫🔽⏬⏸️⏹️⏺️⏏️🎦🔅🔆📶🛜📳📴♀️♂️⚧️✖️➕➖➗🟰♾️‼️⁉️❓❔❕"
      + "❗〰️💱💲⚕️♻️⚜️🔱📛🔰⭕✅☑️✔️❌❎➰➿〽️✳️✴️❇️©️®️™️#️⃣*️⃣0️⃣"
      + "1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣9️⃣🔟🔠🔡🔢🔣🔤🅰️🆎🅱️🆑🆒🆓ℹ️🆔Ⓜ️🆕🆖🅾️🆗"
      + "🅿️🆘🆙🆚🈁🈂️🈷️🈶🈯🉐🈹🈚🈲🉑🈸🈴🈳㊗️㊙️🈺🈵🔴🟠🟡🟢🔵🟣🟤"
      + "⚫⚪🟥🟧🟨🟩🟦🟪🟫⬛⬜◼️◻️◾◽▪️▫️🔶🔷🔸🔹🔺🔻💠🔘🔳🔲"),
    ("flag",
      "🏁🚩🎌🏴🏳️🏳️‍🌈🏳️‍⚧️🏴‍☠️🇦🇨🇦🇩🇦🇪🇦🇫🇦🇬🇦🇮🇦🇱🇦🇲🇦🇴🇦🇶🇦🇷🇦🇸🇦🇹🇦🇺🇦🇼🇦🇽🇦🇿🇧🇦🇧🇧🇧🇩"
      + "🇧🇪🇧🇫🇧🇬🇧🇭🇧🇮🇧🇯🇧🇱🇧🇲🇧🇳🇧🇴🇧🇶🇧🇷🇧🇸🇧🇹🇧🇻🇧🇼🇧🇾🇧🇿🇨🇦🇨🇨🇨🇩🇨🇫🇨🇬🇨🇭🇨🇮🇨🇰🇨🇱🇨🇲"
      + "🇨🇳🇨🇴🇨🇵🇨🇷🇨🇺🇨🇻🇨🇼🇨🇽🇨🇾🇨🇿🇩🇪🇩🇬🇩🇯🇩🇰🇩🇲🇩🇴🇩🇿🇪🇦🇪🇨🇪🇪🇪🇬🇪🇭🇪🇷🇪🇸🇪🇹🇪🇺🇫🇮🇫🇯"
      + "🇫🇰🇫🇲🇫🇴🇫🇷🇬🇦🇬🇧🇬🇩🇬🇪🇬🇫🇬🇬🇬🇭🇬🇮🇬🇱🇬🇲🇬🇳🇬🇵🇬🇶🇬🇷🇬🇸🇬🇹🇬🇺🇬🇼🇬🇾🇭🇰🇭🇲🇭🇳🇭🇷🇭🇹"
      + "🇭🇺🇮🇨🇮🇩🇮🇪🇮🇱🇮🇲🇮🇳🇮🇴🇮🇶🇮🇷🇮🇸🇮🇹🇯🇪🇯🇲🇯🇴🇯🇵🇰🇪🇰🇬🇰🇭🇰🇮🇰🇲🇰🇳🇰🇵🇰🇷🇰🇼🇰🇾🇰🇿🇱🇦"
      + "🇱🇧🇱🇨🇱🇮🇱🇰🇱🇷🇱🇸🇱🇹🇱🇺🇱🇻🇱🇾🇲🇦🇲🇨🇲🇩🇲🇪🇲🇫🇲🇬🇲🇭🇲🇰🇲🇱🇲🇲🇲🇳🇲🇴🇲🇵🇲🇶🇲🇷🇲🇸🇲🇹🇲🇺"
      + "🇲🇻🇲🇼🇲🇽🇲🇾🇲🇿🇳🇦🇳🇨🇳🇪🇳🇫🇳🇬🇳🇮🇳🇱🇳🇴🇳🇵🇳🇷🇳🇺🇳🇿🇴🇲🇵🇦🇵🇪🇵🇫🇵🇬🇵🇭🇵🇰🇵🇱🇵🇲🇵🇳🇵🇷"
      + "🇵🇸🇵🇹🇵🇼🇵🇾🇶🇦🇷🇪🇷🇴🇷🇸🇷🇺🇷🇼🇸🇦🇸🇧🇸🇨🇸🇩🇸🇪🇸🇬🇸🇭🇸🇮🇸🇯🇸🇰🇸🇱🇸🇲🇸🇳🇸🇴🇸🇷🇸🇸🇸🇹🇸🇻"
      + "🇸🇽🇸🇾🇸🇿🇹🇦🇹🇨🇹🇩🇹🇫🇹🇬🇹🇭🇹🇯🇹🇰🇹🇱🇹🇲🇹🇳🇹🇴🇹🇷🇹🇹🇹🇻🇹🇼🇹🇿🇺🇦🇺🇬🇺🇲🇺🇳🇺🇸🇺🇾🇺🇿🇻🇦"
      + "🇻🇨🇻🇪🇻🇬🇻🇮🇻🇳🇻🇺🇼🇫🇼🇸🇽🇰🇾🇪🇾🇹🇿🇦🇿🇲🇿🇼🏴󠁧󠁢󠁥󠁮󠁧󠁿🏴󠁧󠁢󠁳󠁣󠁴󠁿🏴󠁧󠁢󠁷󠁬󠁳󠁿"),
  ]
}

/*
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
*/
