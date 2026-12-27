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
    if layout != .ar, layout != .he {
      bottom.insert(.shift, at: 0)
    }
    if layout == .qwertz || layout == .sk {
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

  func uniformFrames(
    count: Int, xStart: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, gap: CGFloat,
    snap: (CGFloat) -> CGFloat
  ) -> [CGRect] {
    guard count > 0 else { return [] }
    let keyW = (width - CGFloat(count - 1) * gap) / CGFloat(count)
    return (0 ..< count).map { i in
      let x = snap(xStart + CGFloat(i) * (keyW + gap))
      let nextX = i == count - 1 ? snap(xStart + width) :
        snap(xStart + CGFloat(i + 1) * (keyW + gap) - gap)
      return CGRect(x: x, y: y, width: max(nextX - x, 1), height: height)
    }
  }

  func layoutFlankedRow(
    row: [KeyCapView], xStart: CGFloat, y: CGFloat, totalWidth: CGFloat, height: CGFloat,
    gap: CGFloat,
    snap: (CGFloat) -> CGFloat
  ) -> [CGRect] {
    let middleCount = row.count - 2
    guard middleCount > 0 else {
      return uniformFrames(
        count: row.count,
        xStart: xStart,
        y: y,
        width: totalWidth,
        height: height,
        gap: gap,
        snap: snap
      )
    }
    let flankW = snap(totalWidth * 0.13)
    let sideGap = gap * 1.5
    let middleWidth = totalWidth - 2 * flankW - 2 * sideGap
    var result: [CGRect] = [CGRect(x: snap(xStart), y: y, width: flankW, height: height)]
    result.append(
      contentsOf: uniformFrames(
        count: middleCount, xStart: xStart + flankW + sideGap, y: y, width: middleWidth,
        height: height, gap: gap, snap: snap
      )
    )
    result.append(CGRect(
      x: snap(xStart + totalWidth - flankW),
      y: y,
      width: flankW,
      height: height
    ))
    return result
  }

  func layoutBottomRow(
    row: [KeyCapView], xStart: CGFloat, y: CGFloat, totalWidth: CGFloat, height: CGFloat,
    gap: CGFloat,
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
      let w: CGFloat = switch cap.kind {
      case .space: spaceW
      case .returnKey: idx == row.count - 1 ? snap(xStart + totalWidth - x) : returnW
      default: smallW
      }
      result.append(CGRect(x: snap(x), y: y, width: max(snap(w), 1), height: height))
      x += w + gap
    }
    return result
  }
}
