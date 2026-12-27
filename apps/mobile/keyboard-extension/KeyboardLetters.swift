import Foundation

struct KeyboardLetterRows {
  let top: String
  let middle: String
  let bottom: String

  init(_ top: String, _ middle: String, _ bottom: String) {
    self.top = top
    self.middle = middle
    self.bottom = bottom
  }
}

extension KeyboardLayoutChoice {
  var languageCode: String {
    switch self {
    case .qwertz: "cs"
    case .qwerty: "en"
    default: rawValue
    }
  }

  var spacebarLabel: String {
    let code = languageCode
    let locale = Locale(identifier: code)
    return locale.localizedString(forLanguageCode: code)?.capitalized(with: locale) ?? code
  }

  var letterRows: KeyboardLetterRows {
    switch self {
    case .qwertz, .sk, .hu: .init("qwertzuiop", "asdfghjkl", "yxcvbnm")
    case .qwerty, .it, .pt, .pl, .nl, .ro: .init("qwertyuiop", "asdfghjkl", "zxcvbnm")
    case .de: .init("qwertzuiopü", "asdfghjklöä", "yxcvbnm")
    case .fr: .init("azertyuiop", "qsdfghjklm", "wxcvbn")
    case .es: .init("qwertyuiop", "asdfghjklñ", "zxcvbnm")
    case .tr: .init("qwertyuıopğü", "asdfghjklşi", "zxcvbnmöç")
    case .sv, .fi: .init("qwertyuiopå", "asdfghjklöä", "zxcvbnm")
    case .da: .init("qwertyuiopå", "asdfghjklæø", "zxcvbnm")
    case .no: .init("qwertyuiopå", "asdfghjkløæ", "zxcvbnm")
    case .el: .init("ςερτυθιοπ", "ασδφγηξκλ", "ζχψωβνμ")
    case .ru: .init("йцукенгшщзх", "фывапролджэ", "ячсмитьбю")
    case .uk: .init("йцукенгшщзхї", "фівапролджє", "ячсмитьбю")
    case .ar: .init("ضصثقفغعهخحج", "شسيبلاتنمكط", "ئءؤرىةوزظذد")
    case .he: .init("קראטוןםפ", "שדגכעיחלךף", "זסבהנמצתץ")
    }
  }

  func uppercase(_ letter: String) -> String {
    if self == .tr, letter == "i" { return "İ" }
    if letter == "ß" { return "ẞ" }
    return letter.uppercased()
  }
}

/// The characters behind a long press and the symbol/emoji planes.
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
}
