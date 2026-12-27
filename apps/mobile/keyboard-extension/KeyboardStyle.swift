import UIKit

/// Shared Hex-proportioned geometry and palette for the full iOS keyboard.
enum KeyboardMetrics {
  static let horizontalInset: CGFloat = 6.5
  static let accessoryTop: CGFloat = 14
  static let accessoryHeight: CGFloat = 44
  static let accessoryGap: CGFloat = 6
  static let keyHeight: CGFloat = 42
  static let landscapeKeyHeight: CGFloat = 32
  static let columnGap: CGFloat = 6
  static let rowGap: CGFloat = 11
  static let landscapeRowGap: CGFloat = 7
  static let cornerRadius: CGFloat = 8

  static func planeHeight(compact: Bool) -> CGFloat {
    let keys = compact ? landscapeKeyHeight : keyHeight
    let gaps = compact ? landscapeRowGap : rowGap
    return 4 * keys + 3 * gaps
  }

  static func contentHeight(compact: Bool) -> CGFloat {
    let top = compact ? CGFloat(6) : accessoryTop
    let bar = compact ? CGFloat(38) : accessoryHeight
    let gap = compact ? CGFloat(4) : accessoryGap
    return top + bar + gap + planeHeight(compact: compact) + 4
  }
}

enum KeyboardPalette {
  static let backing = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x1F / 255, green: 0x1F / 255, blue: 0x1F / 255, alpha: 1)
      : UIColor.systemGray5
  }

  static let characterKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x43 / 255, green: 0x43 / 255, blue: 0x43 / 255, alpha: 1)
      : UIColor.white
  }

  static let functionKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x43 / 255, green: 0x43 / 255, blue: 0x43 / 255, alpha: 1)
      : UIColor(red: 0xF7 / 255, green: 0xF8 / 255, blue: 0xFA / 255, alpha: 1)
  }

  static let pressedKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x62 / 255, green: 0x62 / 255, blue: 0x62 / 255, alpha: 1)
      : UIColor(red: 0xB9 / 255, green: 0xBE / 255, blue: 0xC6 / 255, alpha: 1)
  }

  static let accessoryCapsule = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x35 / 255, green: 0x35 / 255, blue: 0x35 / 255, alpha: 1)
      : UIColor(white: 1, alpha: 0.72)
  }

  static let activeKeyBackground = UIColor { traits in
    traits.userInterfaceStyle == .dark ? .white : UIColor(white: 0.14, alpha: 1)
  }

  static let activeKeyForeground = UIColor { traits in
    traits.userInterfaceStyle == .dark ? UIColor(white: 0.12, alpha: 1) : .white
  }

  static let spacebarLabel = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0xA6 / 255, green: 0xA6 / 255, blue: 0xA6 / 255, alpha: 1)
      : .secondaryLabel
  }
}
