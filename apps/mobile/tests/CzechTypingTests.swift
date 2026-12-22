import Foundation

@main
struct CzechTypingTests {
  static func main() {
    for slovak in [false, true] {
      for (key, bases, replacements) in [
        ("´", "aceilnorsuyz", "áćéíĺńóŕśúýź"),
        ("ˇ", "cdelnrstuz", "čďěľňřšťůž"),
        ("˚", "au", "åů"),
      ] {
        let expected = Dictionary(uniqueKeysWithValues: zip(bases, replacements))
        for letter in "abcdefghijklmnopqrstuvwxyz" {
          let result = slovak && key == "ˇ" && letter == "u" ? nil : expected[letter].map(String.init)
          for prefix in ["", "Text "] {
            precondition(CzechTyping.accenting(key, after: prefix + String(letter), slovak: slovak) == result)
            precondition(CzechTyping.accenting(key, after: prefix + letter.uppercased(), slovak: slovak) == result?.uppercased())
          }
        }
        for before in [nil, "", " ", "ř", "´", "ˇ", "✍️", "İ", "123"] {
          precondition(CzechTyping.accenting(key, after: before, slovak: slovak) == nil)
        }
      }
    }
  }
}
