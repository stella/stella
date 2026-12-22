// Adapted from anomalyco/hex ios/HEXShared/FullKeyboard/{KeyboardFieldKind,KeyboardNumberPad}.swift
// c0d3ba8d8d5f5c781ec75dcdb94eac534129ab1d (MIT, see NOTICE).
import Foundation

nonisolated enum KeyboardPlane: Equatable {
  case letters
  case symbols
  case moreSymbols
  case numberPad
}

nonisolated enum KeyboardKeyKind: Equatable {
  case letter(String)
  case symbol(String)
  case accent(String)
  case shift
  case delete
  case planeSwitch(KeyboardPlane, String)
  case emojiSwitch
  case space
  case returnKey
  case globe
  case blank
}

nonisolated enum KeyboardFieldKind: Equatable {
  case text, url, email, webSearch, numbersAndPunctuation, numberPad, decimalPad

  var takesWords: Bool { self == .text || self == .webSearch }

  func initialPlane(isPad: Bool) -> KeyboardPlane {
    switch self {
    case .numberPad, .decimalPad: isPad ? .symbols : .numberPad
    case .numbersAndPunctuation: .symbols
    case .text, .url, .email, .webSearch: .letters
    }
  }

  var keysRightOfSpace: [KeyboardKeyKind] {
    switch self {
    case .url: [.symbol("."), .symbol("/")]
    case .email: [.symbol("@"), .symbol(".")]
    case .webSearch: [.symbol(".")]
    case .text, .numberPad, .decimalPad, .numbersAndPunctuation: []
    }
  }

  func numberPadRows(locale: Locale, showsGlobe: Bool) -> [[KeyboardKeyKind]] {
    var last: [KeyboardKeyKind] = showsGlobe ? [.globe] : []
    if self == .decimalPad {
      last.append(.symbol(locale.decimalSeparator ?? "."))
    } else if !showsGlobe {
      last.append(.blank)
    }
    last += [.symbol("0"), .delete]
    return [
      ["1", "2", "3"].map(KeyboardKeyKind.symbol),
      ["4", "5", "6"].map(KeyboardKeyKind.symbol),
      ["7", "8", "9"].map(KeyboardKeyKind.symbol),
      last,
    ]
  }

  static func letters(for digit: String) -> String? {
    switch digit {
    case "2": "ABC"
    case "3": "DEF"
    case "4": "GHI"
    case "5": "JKL"
    case "6": "MNO"
    case "7": "PQRS"
    case "8": "TUV"
    case "9": "WXYZ"
    default: nil
    }
  }
}
