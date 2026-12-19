import UIKit

/// The app bundles Unicode CLDR data (scripts/keyboard-emoji.py) so queries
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

/// A horizontally scrolling grid. Recent picks live only in the keyboard instance.
final class KeyboardEmojiPanel: UIView, UICollectionViewDataSource, UICollectionViewDelegate {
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
  private let registration = UICollectionView.CellRegistration<UICollectionViewCell, String> {
    cell, _, emoji in
    var content = UIListContentConfiguration.cell()
    content.text = emoji
    content.textProperties.font = .systemFont(ofSize: 30)
    content.textProperties.alignment = .center
    content.directionalLayoutMargins = .zero
    cell.contentConfiguration = content
    cell.accessibilityLabel = emoji
    cell.accessibilityTraits = .button
    cell.isAccessibilityElement = true
  }

  init(recent: [String], layout: KeyboardLayoutChoice, labels: KeyboardKeys.Labels) {
    self.layout = layout
    self.labels = labels
    var frequent = recent
    for emoji in "😂❤️👍😭🙏😘🥰😍😊🎉😁💕🤔🔥👏🙌😅🤣🤗😎💯✅✨👀".map(String.init)
      where !frequent.contains(emoji) {
      frequent.append(emoji)
    }
    groups = [Array(frequent.prefix(24))] + Self.catalog.map { $0.characters.map(String.init) }
    super.init(frame: .zero)
    backgroundColor = KeyboardPalette.backing
    flow.scrollDirection = .horizontal
    flow.minimumLineSpacing = 0
    flow.minimumInteritemSpacing = 0
    grid.backgroundColor = .clear
    grid.showsHorizontalScrollIndicator = false
    grid.dataSource = self
    grid.delegate = self
    addSubview(grid)
    bar.distribution = .fillEqually
    bar.tintColor = .label
    addSubview(bar)
    let strings = KeyboardStrings.current
    search.tintColor = .secondaryLabel
    search.backgroundColor = KeyboardPalette.accessoryCapsule
    search.layer.cornerRadius = 17
    search.setImage(UIImage(systemName: "magnifyingglass"), for: .normal)
    search.setTitle(" " + strings.searchEmoji, for: .normal)
    search.titleLabel?.lineBreakMode = .byTruncatingHead
    search.titleLabel?.font = .systemFont(ofSize: 16)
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
    abc.titleLabel?.adjustsFontSizeToFitWidth = true
    abc.accessibilityLabel = strings.letters
    bar.addArrangedSubview(abc)
    for (index, symbol) in (["clock"] + Self.catalog.map(\.symbol)).enumerated() {
      let button = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: symbol)) {
        [weak self] _ in
        self?.grid.scrollToItem(at: IndexPath(item: 0, section: index), at: .left, animated: false)
      })
      button.setPreferredSymbolConfiguration(.init(pointSize: 16), forImageIn: .normal)
      button.accessibilityLabel = index == 0 ? nil : groups[index].prefix(3).joined(separator: " ")
      categories.append(button)
      bar.addArrangedSubview(button)
    }
    let delete = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "delete.left")) {
      [weak self] _ in self?.erase?()
    })
    delete.accessibilityLabel = strings.delete
    bar.addArrangedSubview(delete)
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
    search.setTitle(" " + (query.isEmpty ? KeyboardStrings.current.searchEmoji : query), for: .normal)
    search.tintColor = query.isEmpty ? .secondaryLabel : .label
    search.setTitleColor(search.tintColor, for: .normal)
    empty.isHidden = results?.isEmpty != true
    grid.reloadData()
    grid.setContentOffset(.zero, animated: false)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let inset = KeyboardMetrics.horizontalInset
    let searching = searchKeys != nil
    let actionWidth: CGFloat = searching ? 44 : 0
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    search.frame = CGRect(x: inset + (rtl ? actionWidth : 0), y: 5,
      width: max(0, bounds.width - 2 * inset - actionWidth), height: 34)
    cancel.frame = CGRect(x: rtl ? inset : search.frame.maxX, y: 0, width: 44, height: 44)
    let height = searching ? 42 : max(0, bounds.height - 88)
    grid.frame = CGRect(x: 0, y: 44, width: bounds.width, height: height)
    bar.frame = CGRect(x: 0, y: grid.frame.maxY, width: bounds.width, height: 44)
    searchKeys?.frame = CGRect(x: 0, y: grid.frame.maxY, width: bounds.width,
      height: max(0, bounds.height - grid.frame.maxY))
    guard height > 0 else { return }
    let size = CGSize(width: 46, height: floor(height / max(1, floor(height / 42))))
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

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    let section = grid.indexPathsForVisibleItems.map(\.section).min() ?? 0
    for (index, button) in categories.enumerated() {
      button.tintColor = section == index ? .label : .secondaryLabel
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
