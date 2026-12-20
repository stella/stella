import Foundation

@main
struct KeyboardFieldKindTests {
  static func main() {
    let fields: [(KeyboardFieldKind, [String], Bool)] = [
      (.text, [], true),
      (.email, ["@", "."], false),
      (.url, [".", "/"], false),
      (.webSearch, ["."], true),
    ]
    for (field, keys, words) in fields {
      precondition(field.takesWords == words)
      precondition(field.keysRightOfSpace == keys.map(KeyboardKeyKind.symbol))
      for pad in [false, true] {
        precondition(field.initialPlane(isPad: pad) == .letters)
      }
    }
    for pad in [false, true] {
      precondition(KeyboardFieldKind.numbersAndPunctuation.initialPlane(isPad: pad) == .symbols)
    }
    for field in [KeyboardFieldKind.numberPad, .decimalPad] {
      precondition(!field.takesWords)
      precondition(field.initialPlane(isPad: false) == .numberPad)
      precondition(field.initialPlane(isPad: true) == .symbols)
      for (region, separator) in [("en_US", "."), ("cs_CZ", ","), ("ar_EG@numbers=arab", "٫")] {
        for globe in [false, true] {
          let rows = field.numberPadRows(locale: Locale(identifier: region), showsGlobe: globe)
          precondition(rows.count == 4)
          let digits = rows.prefix(3).flatMap { $0 }
          precondition(digits == "123456789".map { .symbol(String($0)) })
          var last: [KeyboardKeyKind] = globe ? [.globe] : []
          if field == .decimalPad {
            last.append(.symbol(separator))
          } else if !globe {
            last.append(.blank)
          }
          precondition(rows.last == last + [.symbol("0"), .delete])
        }
      }
    }
    let letters = "0123456789".compactMap { KeyboardFieldKind.letters(for: String($0)) }
    precondition(letters.count == 8 && letters.joined() == "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
  }
}
