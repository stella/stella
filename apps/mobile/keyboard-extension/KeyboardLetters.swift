import Foundation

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

  var letterRows: (top: String, middle: String, bottom: String) {
    switch self {
    case .qwertz, .sk, .hu: ("qwertzuiop", "asdfghjkl", "yxcvbnm")
    case .qwerty, .it, .pt, .pl, .nl, .ro: ("qwertyuiop", "asdfghjkl", "zxcvbnm")
    case .de: ("qwertzuiopü", "asdfghjklöä", "yxcvbnm")
    case .fr: ("azertyuiop", "qsdfghjklm", "wxcvbn")
    case .es: ("qwertyuiop", "asdfghjklñ", "zxcvbnm")
    case .tr: ("qwertyuıopğü", "asdfghjklşi", "zxcvbnmöç")
    case .sv, .fi: ("qwertyuiopå", "asdfghjklöä", "zxcvbnm")
    case .da: ("qwertyuiopå", "asdfghjklæø", "zxcvbnm")
    case .no: ("qwertyuiopå", "asdfghjkløæ", "zxcvbnm")
    case .el: ("ςερτυθιοπ", "ασδφγηξκλ", "ζχψωβνμ")
    case .ru: ("йцукенгшщзх", "фывапролджэ", "ячсмитьбю")
    case .uk: ("йцукенгшщзхї", "фівапролджє", "ячсмитьбю")
    case .ar: ("ضصثقفغعهخحج", "شسيبلاتنمكط", "ئءؤرىةوزظذد")
    case .he: ("קראטוןםפ", "שדגכעיחלךף", "זסבהנמצתץ")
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
