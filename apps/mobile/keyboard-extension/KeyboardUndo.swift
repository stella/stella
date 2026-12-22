import Foundation

/// Safe context-verified undo for the last inserted dictation (adapted from
/// Hex's `DictationUndo`, MIT). Remembers the surrounding text at insertion so
/// tapping Undo never deletes unrelated text if the user moved or edited elsewhere.
struct KeyboardDictationUndo: Equatable {
  let text: String
  let before: String
  let after: String

  struct Plan: Equatable {
    /// UTF-16 offset from cursor to the end of the inserted dictation.
    let toEnd: Int
    /// Number of `deleteBackward()` steps to remove the inserted dictation.
    let deleteCount: Int
    /// UTF-16 offset from where the dictation started back to the cursor.
    let back: Int
  }

  func plan(before current: String, after following: String, selected: String?) -> Plan? {
    guard selected?.isEmpty ?? true, !text.isEmpty else {
      return nil
    }
    let window = Array(current) + Array(following)
    let cursor = current.count
    let dictation = Array(text)
    let length = dictation.count
    var start = 0
    var end = 0
    if let found = Self.only(dictation, in: window) {
      start = found
      end = found + length
    } else {
      let core = Array(text.drop(while: \.isWhitespace))
      guard core.count < length, Self.only(core, in: window) == 0 else {
        return nil
      }
      end = core.count
    }
    let shownBefore = String(window[..<start])
    let shownAfter = String(window[end...])
    guard shownBefore.hasSuffix(before) || before.hasSuffix(shownBefore),
      shownAfter.hasPrefix(after) || after.hasPrefix(shownAfter)
    else {
      return nil
    }
    let toEnd =
      end >= cursor
      ? String(window[cursor..<end]).utf16.count
      : -String(window[end..<cursor]).utf16.count
    let back: Int
    if cursor < start {
      back = -String(window[cursor..<start]).utf16.count
    } else if cursor > end {
      back = String(window[end..<cursor]).utf16.count
    } else {
      back = 0
    }
    return Plan(toEnd: toEnd, deleteCount: end - start, back: back)
  }

  private static func only(_ part: [Character], in window: [Character]) -> Int? {
    guard !part.isEmpty, window.count >= part.count else {
      return nil
    }
    let starts = (0...(window.count - part.count)).filter {
      window[$0..<($0 + part.count)].elementsEqual(part)
    }
    return starts.count == 1 ? starts.first : nil
  }
}
