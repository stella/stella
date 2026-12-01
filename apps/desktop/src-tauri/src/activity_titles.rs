//! The one form a window title is stored, compared and shown in: without
//! the unread counts, unsaved markers and app decorations that change while
//! the member stays in the same window. New titles are kept in this form;
//! titles kept before it existed are shown in it and stay as kept.
//!
//! Ported from screenpipe's crates/screenpipe-screen/src/browser_utils/mod.rs at commit 892199f7 (MIT, see NOTICE).

use std::borrow::Cow;

use crate::activity_details::WindowOwner;

/// An unread count: one to three digits, as "99+" too. Four digits are
/// more likely a year ("(2024) Výroční zpráva") than a count.
fn is_count(text: &str) -> bool {
  let digits = text.strip_suffix('+').unwrap_or(text);
  (1..=3).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit())
}

/// `rest` when it says something, else `title`: no rule empties a title.
fn or_whole<'a>(title: &'a str, rest: &'a str) -> &'a str {
  let rest = rest.trim();
  if rest.is_empty() { title } else { rest }
}

/// A leading unread count: "(45) WhatsApp", "[2] Gmail", "💬1 - Discord".
fn without_leading_count(title: &str) -> &str {
  for (open, close) in [('(', ')'), ('[', ']')] {
    if let Some(rest) = title.strip_prefix(open)
      && let Some(end) = rest.find(close)
      && is_count(&rest[..end])
    {
      return or_whole(title, &rest[end + close.len_utf8()..]);
    }
  }
  if let Some(separator) = title.find(" - ")
    && is_emoji_count(&title[..separator])
  {
    return or_whole(title, &title[separator + 3..]);
  }
  title
}

/// Pictographs a chat app puts before a count ("💬1"), with the variation
/// selector that can follow one. Letters and signs such as "§" or "Č" are
/// none, so "§ 1 - Občanský zákoník" keeps its reference.
fn is_badge_pictograph(character: char) -> bool {
  matches!(
    character,
    '\u{2600}'..='\u{27BF}' | '\u{1F300}'..='\u{1FAFF}' | '\u{FE0F}'
  )
}

/// A badge made of pictographs right before a count, nothing else.
fn is_emoji_count(prefix: &str) -> bool {
  let count_start = prefix
    .char_indices()
    .find(|(_, character)| character.is_ascii_digit())
    .map_or(prefix.len(), |(index, _)| index);
  let (badge, count) = prefix.split_at(count_start);
  !badge.is_empty() && badge.chars().all(is_badge_pictograph) && is_count(count)
}

/// A leading unsaved marker: "● notes.md" (code editors), "*Untitled" (Notepad).
fn without_unsaved_marker(title: &str) -> &str {
  title
    .strip_prefix(['●', '*'])
    .map_or(title, |rest| or_whole(title, rest))
}

/// What a macOS document window adds while it has unsaved changes.
const EDITED_SUFFIX: &str = " — Edited";

/// What Word adds to a window title: the app on Windows, and the mode an
/// older document opens in.
const WORD_SUFFIXES: &[&str] = &[" - Word", " [Compatibility Mode]"];

fn without_suffixes<'a>(title: &'a str, suffixes: &[&str]) -> &'a str {
  suffixes
    .iter()
    .find_map(|suffix| title.strip_suffix(suffix))
    .map_or(title, |rest| or_whole(title, rest))
}

/// A browser tab's count inside the page's own name, before the first
/// separator: "Inbox (3) - someone@example.com - Gmail".
fn without_inner_count(title: &str) -> Cow<'_, str> {
  let Some(separator) = title.find(" - ") else {
    return Cow::Borrowed(title);
  };
  let head = &title[..separator];
  if let Some(inner) = head.strip_suffix(')')
    && let Some(open) = inner.rfind(" (")
    && open > 0
    && is_count(&inner[open + 2..])
  {
    return Cow::Owned(format!("{}{}", &head[..open], &title[separator..]));
  }
  Cow::Borrowed(title)
}

/// `title` in its comparable form, for a window `owner` owns. Applying it
/// again changes nothing.
pub fn normalized_title(owner: WindowOwner, title: &str) -> String {
  // Every rule runs until none changes anything, so decorations stacked in
  // any order all leave and the result is a fixed point.
  let mut current = title.trim().to_string();
  loop {
    let mut next = without_unsaved_marker(&current);
    next = without_leading_count(next);
    next = without_suffixes(next, &[EDITED_SUFFIX]);
    if owner == WindowOwner::Word {
      next = without_suffixes(next, WORD_SUFFIXES);
    }
    let next = match owner {
      WindowOwner::Browser => without_inner_count(next),
      WindowOwner::Word | WindowOwner::PasswordManager | WindowOwner::Other => {
        Cow::Borrowed(next)
      }
    };
    if next == current.as_str() {
      return current;
    }
    current = next.into_owned();
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const OWNERS: [WindowOwner; 4] = [
    WindowOwner::Browser,
    WindowOwner::Word,
    WindowOwner::PasswordManager,
    WindowOwner::Other,
  ];

  #[test]
  fn unread_counts_leave_the_title() {
    for (title, expected) in [
      ("(45) WhatsApp", "WhatsApp"),
      ("(1) Gmail - Inbox", "Gmail - Inbox"),
      ("(999) Slack", "Slack"),
      ("(99+) Chat | Microsoft Teams", "Chat | Microsoft Teams"),
      ("[2] Gmail - Inbox", "Gmail - Inbox"),
      ("[15] Discord", "Discord"),
      ("💬1 - Matter channel | Discord", "Matter channel | Discord"),
      ("(3) (more) stuff", "(more) stuff"),
    ] {
      for owner in OWNERS {
        assert_eq!(normalized_title(owner, title), expected, "{title}");
      }
    }
  }

  #[test]
  fn titles_without_a_count_keep_their_parentheses() {
    for title in [
      "WhatsApp",
      "(hello) world",
      "(5)",
      "(2024) Výroční zpráva.docx",
      "(1234) Spis",
      "Smlouva (2).docx",
      "Pozvánka [koncept]",
      // References a lawyer's pages start with are no badges.
      "§ 1 - Občanský zákoník",
      "§ 2 - Civil Code - Google Chrome",
      "Čj.1 - Spis",
      "Č. 12 - Rozsudek",
      "№5 - Protokol",
    ] {
      for owner in OWNERS {
        assert_eq!(normalized_title(owner, title), title, "{title}");
      }
    }
  }

  #[test]
  fn decorations_stacked_in_any_order_leave_in_one_pass() {
    let prefixes = ["", "(3) ", "[2] ", "💬1 - ", "● ", "*"];
    let inner = ["", " (4)", " (2) (5)"];
    let suffixes = ["", " — Edited", " [Compatibility Mode]", " - Word"];
    for owner in OWNERS {
      for first in prefixes {
        for second in prefixes {
          for count in inner {
            for suffix in suffixes {
              for last in suffixes {
                let title =
                  format!("{first}{second}Inbox{count} - Smlouva{suffix}{last}");
                let once = normalized_title(owner, &title);
                assert_eq!(normalized_title(owner, &once), once, "{title}");
                assert!(once.contains("Smlouva"), "{title}");
              }
            }
          }
        }
      }
    }
    assert_eq!(
      normalized_title(WindowOwner::Browser, "Inbox (2) (3) - Gmail"),
      "Inbox - Gmail"
    );
  }

  #[test]
  fn a_count_inside_a_browser_tab_title_leaves_only_in_browsers() {
    assert_eq!(
      normalized_title(
        WindowOwner::Browser,
        "Inbox (3) - someone@example.test - Gmail"
      ),
      "Inbox - someone@example.test - Gmail"
    );
    // A document saved as a second copy keeps its name everywhere else.
    assert_eq!(
      normalized_title(WindowOwner::Other, "Smlouva (2) - Notes"),
      "Smlouva (2) - Notes"
    );
    assert_eq!(
      normalized_title(WindowOwner::Browser, "(2024) - Report - Chrome"),
      "(2024) - Report - Chrome"
    );
  }

  #[test]
  fn unsaved_markers_leave_the_title_on_macos_and_windows() {
    for (owner, title, expected) in [
      // macOS document windows.
      (
        WindowOwner::Other,
        "Kupní smlouva.pages — Edited",
        "Kupní smlouva.pages",
      ),
      (
        WindowOwner::Word,
        "Kupní smlouva.docx — Edited",
        "Kupní smlouva.docx",
      ),
      // Code editors and Notepad on Windows.
      (
        WindowOwner::Other,
        "● notes.md — matters",
        "notes.md — matters",
      ),
      (
        WindowOwner::Other,
        "*Untitled - Notepad",
        "Untitled - Notepad",
      ),
    ] {
      assert_eq!(normalized_title(owner, title), expected, "{title}");
    }
  }

  #[test]
  fn word_decorations_leave_only_words_titles() {
    for (title, expected) in [
      // Word on Windows names itself after the document.
      ("Kupní smlouva.docx - Word", "Kupní smlouva.docx"),
      (
        "Kupní smlouva.doc [Compatibility Mode] - Word",
        "Kupní smlouva.doc",
      ),
      // Word on macOS.
      (
        "Kupní smlouva.doc [Compatibility Mode]",
        "Kupní smlouva.doc",
      ),
    ] {
      assert_eq!(normalized_title(WindowOwner::Word, title), expected);
    }
    // Another app's window keeps a title that merely ends the same way.
    assert_eq!(
      normalized_title(WindowOwner::Browser, "Tips - Word - Google Chrome"),
      "Tips - Word - Google Chrome"
    );
    assert_eq!(
      normalized_title(WindowOwner::Other, "Draft - Word"),
      "Draft - Word"
    );
  }

  #[test]
  fn no_title_is_emptied_and_the_form_is_stable() {
    for title in [
      "",
      "   ",
      "●",
      "*",
      "(3)",
      " — Edited",
      " - Word",
      "(3) ● *Draft [Compatibility Mode] - Word — Edited",
      "Inbox (12) - Gmail",
      "  (7) Slack  ",
    ] {
      for owner in OWNERS {
        let once = normalized_title(owner, title);
        assert_eq!(normalized_title(owner, &once), once, "{title}");
        assert_eq!(once.is_empty(), title.trim().is_empty(), "{title}");
      }
    }
    assert_eq!(
      normalized_title(
        WindowOwner::Word,
        "(3) ● *Draft [Compatibility Mode] - Word — Edited"
      ),
      "Draft"
    );
  }
}
