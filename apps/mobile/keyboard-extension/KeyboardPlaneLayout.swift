import UIKit

/// Which keys a plane has, and each row's frames.
extension KeyboardKeys {
  func rebuild() {
    stop()
    for key in allKeys {
      key.removeFromSuperview()
    }
    keyRows = []
    allKeys = []

    let specs: [[KeyKind]] = switch plane {
    case .numberPad:
      field.numberPadRows(locale: .current, showsGlobe: showGlobeKey)
    case .letters:
      letterPlaneSpecs()
    case .symbols:
      symbolPlaneSpecs(rows: KeyboardCharacters.symbols, alternate: (.moreSymbols, "#+="))
    case .moreSymbols:
      symbolPlaneSpecs(rows: KeyboardCharacters.moreSymbols, alternate: (.symbols, "123"))
    }

    for rowSpec in specs {
      var row: [KeyCapView] = []
      for kind in rowSpec {
        let cap = KeyCapView(kind: kind, numberPad: plane == .numberPad)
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
    if layout != .arabic, layout != .hebrew {
      bottom.insert(.shift, at: 0)
    }
    if layout == .qwertz || layout == .slovak {
      middle.append(.accent(CzechTyping.acuteKey))
      bottom.append(.accent(CzechTyping.caronKey))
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
    var row = [left]
    if showGlobeKey { row.append(.globe) }
    row += [.emojiSwitch, .space]
    row += field.keysRightOfSpace
    row.append(.returnKey)
    return row
  }

  /// Where one row of keys goes, on the screen's pixels.
  private struct RowSpace {
    var start: CGFloat
    let top: CGFloat
    var width: CGFloat
    let height: CGFloat
    let gap: CGFloat
    let scale: CGFloat

    func snap(_ value: CGFloat) -> CGFloat {
      (value * scale).rounded() / scale
    }
  }

  /// Places every key; answers where the globe key went.
  func placeKeys() -> CGRect {
    let scale = max(traitCollection.displayScale, 1)
    let compact = bounds.width > 500
    let inset = KeyboardMetrics.horizontalInset
    let colGap = KeyboardMetrics.columnGap
    let rowGap = plane == .numberPad ? colGap :
      (compact ? KeyboardMetrics.landscapeRowGap : KeyboardMetrics.rowGap)
    let totalW = bounds.width - 2 * inset
    let keyH = floor(((bounds.height - 3 * rowGap) / 4) * scale) / scale
    var globeFrame: CGRect = .zero

    for (rowIndex, row) in keyRows.enumerated() {
      let top = (CGFloat(rowIndex) * (keyH + rowGap) * scale).rounded() / scale
      let space = RowSpace(
        start: inset, top: top, width: totalW, height: keyH, gap: colGap, scale: scale
      )
      for (cap, frame) in zip(row, frames(for: row, at: rowIndex, in: space)) {
        cap.frame = frame
        if cap.kind == .globe {
          globeFrame = frame
        }
      }
      extendHitFrames(of: row, columnGap: colGap, rowGap: rowGap)
    }
    return globeFrame
  }

  /// Extends each hit target halfway into the adjacent gaps so no gap drops input.
  private func extendHitFrames(of row: [KeyCapView], columnGap: CGFloat, rowGap: CGFloat) {
    for (colIndex, cap) in row.enumerated() {
      let frame = cap.frame
      let leftPad = colIndex == 0 ? frame.minX : columnGap / 2
      let rightPad = colIndex == row.count - 1 ? bounds.width - frame.maxX : columnGap / 2
      let topPad = rowGap / 2
      let bottomPad = rowGap / 2
      cap.hitFrame = CGRect(
        x: frame.minX - leftPad,
        y: frame.minY - topPad,
        width: frame.width + leftPad + rightPad,
        height: frame.height + topPad + bottomPad
      )
    }
  }

  private func frames(
    for row: [KeyCapView], at rowIndex: Int, in space: RowSpace
  ) -> [CGRect] {
    if plane == .numberPad {
      return numberPadFrames(count: row.count, in: space)
    }
    if rowIndex == 3 {
      return bottomRowFrames(row, in: space)
    }
    if rowIndex == 1, plane == .letters, row.count == 9, keyRows[0].count == 10 {
      // Staggered 9-key middle row on ten-column layouts.
      let unitW = (space.width - 9 * space.gap) / 10
      var middle = space
      middle.width = 9 * unitW + 8 * space.gap
      middle.start = space.start + (space.width - middle.width) / 2
      return uniformFrames(count: row.count, in: middle)
    }
    let staggered = plane == .letters && row.count < 10 && row.first?.kind == .shift
    if rowIndex == 2, staggered || plane == .symbols || plane == .moreSymbols {
      // Wider Shift/Symbol and Delete on staggered rows.
      return flankedFrames(count: row.count, in: space)
    }
    return uniformFrames(count: row.count, in: space)
  }

  private func numberPadFrames(count: Int, in space: RowSpace) -> [CGRect] {
    var pad = space
    pad.width = min(space.width, 424)
    pad.start = (bounds.width - pad.width) / 2
    var columns = uniformFrames(count: 3, in: pad)
    if count == 4 {
      // Splitting the decimal pad's first slot leaves zero and delete aligned.
      var first = pad
      first.start = columns[0].minX
      first.width = columns[0].width
      columns.replaceSubrange(0 ... 0, with: uniformFrames(count: 2, in: first))
    }
    return columns
  }

  private func uniformFrames(count: Int, in space: RowSpace) -> [CGRect] {
    guard count > 0 else { return [] }
    let gap = space.gap
    let keyW = (space.width - CGFloat(count - 1) * gap) / CGFloat(count)
    return (0 ..< count).map { index in
      let left = space.snap(space.start + CGFloat(index) * (keyW + gap))
      let right = index == count - 1 ? space.snap(space.start + space.width) :
        space.snap(space.start + CGFloat(index + 1) * (keyW + gap) - gap)
      return CGRect(x: left, y: space.top, width: max(right - left, 1), height: space.height)
    }
  }

  private func flankedFrames(count: Int, in space: RowSpace) -> [CGRect] {
    guard count > 2 else {
      return uniformFrames(count: count, in: space)
    }
    let flankW = space.snap(space.width * 0.13)
    let sideGap = space.gap * 1.5
    var middle = space
    middle.start = space.start + flankW + sideGap
    middle.width = space.width - 2 * flankW - 2 * sideGap
    let flank = { (left: CGFloat) in
      CGRect(x: space.snap(left), y: space.top, width: flankW, height: space.height)
    }
    return [flank(space.start)] + uniformFrames(count: count - 2, in: middle)
      + [flank(space.start + space.width - flankW)]
  }

  private func bottomRowFrames(_ row: [KeyCapView], in space: RowSpace) -> [CGRect] {
    // Hex measured proportions at 402pt: 123 (43.3), Emoji (43.3), Space (flex), Return (93).
    let usable = space.width - CGFloat(row.count - 1) * space.gap
    let smallW = space.snap(usable * 0.116)
    let returnW = space.snap(usable * 0.25)
    let smallCount = row.filter { $0.kind != .space && $0.kind != .returnKey }.count
    let spaceW = max(usable - CGFloat(smallCount) * smallW - returnW, 60)

    var left = space.start
    var result: [CGRect] = []
    for (idx, cap) in row.enumerated() {
      let width: CGFloat = switch cap.kind {
      case .space: spaceW
      case .returnKey:
        idx == row.count - 1 ? space.snap(space.start + space.width - left) : returnW
      default: smallW
      }
      result.append(CGRect(
        x: space.snap(left), y: space.top, width: max(space.snap(width), 1), height: space.height
      ))
      left += width + space.gap
    }
    return result
  }
}
