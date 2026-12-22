// Adapted from anomalyco/hex ios/HEXShared/FullKeyboard/CzechTyping.swift
// c0d3ba8d8d5f5c781ec75dcdb94eac534129ab1d (MIT, see NOTICE).
import Foundation

/// The Czech layout's ´ and ˇ keys, as the system Czech keyboard was observed to apply them
/// (iOS 27.2 simulator, real touches in Messages, every letter followed by each key, black box).
/// Neither is a dead key: each accents the letter right before it, as Greek's tonos key does,
/// and after anything else (another letter, an accented one, a space, nothing) types itself.
/// ´ gives á ć é í ĺ ń ó ŕ ś ú ý ź; ˇ gives č ď ě ľ ň ř š ť ž, and ů after u; the ring ˚, held on
/// ˇ, gives ů and å. Capitals take theirs (Á, Č, Ů). Delete takes the accented letter whole.
/// Apple's Slovak keyboard, on the same keys, does the same except that ˇ after u types itself
/// ("uˇ"), as it does after o and a: ô and ä are held on o and a (iOS 26.5 and 27.2 simulators).
nonisolated enum CzechTyping {
    static let acuteKey = "\u{00B4}"
    static let caronKey = "\u{02C7}"
    static let ringKey = "\u{02DA}"

    private static let marks: [String: [Character: Character]] = [
        acuteKey: [
            "a": "á", "c": "ć", "e": "é", "i": "í", "l": "ĺ", "n": "ń", "o": "ó", "r": "ŕ", "s": "ś",
            "u": "ú", "y": "ý", "z": "ź",
        ],
        caronKey: [
            "c": "č", "d": "ď", "e": "ě", "l": "ľ", "n": "ň", "r": "ř", "s": "š", "t": "ť", "z": "ž",
            "u": "ů",
        ],
        ringKey: ["a": "å", "u": "ů"],
    ]

    /// The letter `before` ends with, accented by the mark `text` types after it; nil when
    /// the key types the mark itself.
    static func accenting(_ text: String, after before: String?, slovak: Bool = false) -> String? {
        guard let table = marks[text], let last = before?.last, last.isASCII else { return nil }
        let lower = Character(last.lowercased())
        // Slovak has no ů: Apple's Slovak ˇ after u types itself.
        guard let accented = table[lower], !(slovak && text == caronKey && lower == "u") else { return nil }
        return last.isUppercase ? accented.uppercased() : String(accented)
    }
}
