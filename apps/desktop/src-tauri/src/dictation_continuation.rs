//! Back-to-back dictations into one field read as one text: the next one
//! joins the one typed before it (`dictation_join`), so a sentence spoken in
//! two goes on in lower case, and a new one after a full stop starts with a
//! capital. Cleanup sees each dictation alone; the join happens as it is
//! typed.
//!
//! A dictation continues the one before only while nothing came between:
//! it is pressed within `CONTINUE_WITHIN` of the typing before, no key came
//! up and no mouse button went down in between (one count that names no key
//! and no place: `stella_desktop_macos::input_count`), and the same app,
//! process and window has focus when it is typed. Anything else, as a word
//! typed, a click into the field, another app or a typing that failed,
//! leaves it to stand alone. Windows gives no such count without a global
//! input hook, so there each dictation stands alone.
//!
//! What is kept is the end of the text dictation typed itself, in this
//! process's memory: no field is read.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine type dictations"
  )
)]

use std::{
  sync::Mutex,
  time::{Duration, Instant},
};

use crate::{
  dictation_focus::{self, FocusTarget},
  dictation_format::{Key, Stroke, TypedText},
  dictation_join,
};

/// The next dictation continues the one typed last when pressed within this.
pub const CONTINUE_WITHIN: Duration = Duration::from_secs(30);
/// The end of the text typed that is kept to join the next dictation to:
/// enough for the mark that ended its last sentence.
const TAIL_CHARACTERS: usize = 64;

/// The dictation typed last, while the next may continue it.
struct Typed {
  focus: FocusTarget,
  tail: String,
  at: Instant,
  input: InputCount,
}

static LAST: Mutex<Option<Typed>> = Mutex::new(None);

/// A dictation the one being recorded may continue, taken at its press.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Previous {
  focus: FocusTarget,
  tail: String,
}

/// What the next dictation joins: the names that keep their capital as its
/// first word and the language spoken.
pub struct Joining<'a> {
  pub previous: Option<&'a Previous>,
  pub names: &'a [String],
  pub language: &'a str,
}

/// At a dictation's press: the dictation typed last, when nothing came
/// between it and this press.
pub fn at_press() -> Option<Previous> {
  let (at, input, previous) = LAST
    .lock()
    .unwrap_or_else(|error| error.into_inner())
    .as_ref()
    .map(|typed| {
      let previous = Previous {
        focus: typed.focus.clone(),
        tail: typed.tail.clone(),
      };
      (typed.at, typed.input, previous)
    })?;
  unbroken(at, input, Instant::now(), input_count()).then_some(previous)
}

/// Whether a dictation pressed at `now`, with the input count at `input_now`,
/// continues one typed at `at` with the count at `input`.
fn unbroken<Count: PartialEq>(
  at: Instant,
  input: Count,
  now: Instant,
  input_now: Option<Count>,
) -> bool {
  now.saturating_duration_since(at) <= CONTINUE_WITHIN && input_now == Some(input)
}

/// `strokes` joined to `previous` when it went into the window `now` has
/// focus: the first text joins it, after the spaces the join takes back.
/// A dictation that starts with a break, or any other focus, stands alone.
pub fn join(
  strokes: Vec<Stroke>,
  joining: &Joining<'_>,
  now: Option<&FocusTarget>,
) -> Vec<Stroke> {
  let Some(previous) = joining.previous else {
    return strokes;
  };
  let same_window =
    now.is_some_and(|now| dictation_focus::moved(&previous.focus, now).is_none());
  if !same_window {
    return strokes;
  }
  // Bold may open before the first text; a break before it starts a line.
  let Some(first) = strokes
    .iter()
    .position(|stroke| !matches!(stroke, Stroke::Command(Key::B)))
  else {
    return strokes;
  };
  let Some(Stroke::Text(text)) = strokes.get(first) else {
    return strokes;
  };
  let joined = dictation_join::join(
    &previous.tail,
    text.as_str(),
    joining.names,
    joining.language,
  );
  let mut out = Vec::with_capacity(strokes.len() + joined.erase);
  out.extend((0..joined.erase).map(|_| Stroke::Key(Key::Backspace)));
  out.extend(strokes[..first].iter().cloned());
  if !joined.text.is_empty() {
    out.push(Stroke::Text(TypedText::new(&joined.text)));
  }
  out.extend(strokes[first + 1..].iter().cloned());
  out
}

/// After `strokes` were typed into `focus`: the next dictation may continue
/// them. `continued` is the dictation they joined, whose end they extend.
pub fn typed(
  focus: Option<&FocusTarget>,
  strokes: &[Stroke],
  continued: Option<&Previous>,
) {
  let (Some(focus), Some(input)) = (focus, input_count()) else {
    forget();
    return;
  };
  let before = continued.map_or("", |previous| previous.tail.as_str());
  *LAST.lock().unwrap_or_else(|error| error.into_inner()) = Some(Typed {
    focus: focus.clone(),
    tail: tail(before, strokes),
    at: Instant::now(),
    input,
  });
}

/// The text `strokes` put into the field, a break as a line break; the
/// spaces they took back from the dictation before are not in it.
pub fn typed_text(strokes: &[Stroke]) -> String {
  let mut text = String::new();
  for stroke in strokes {
    match stroke {
      Stroke::Text(typed) => text.push_str(typed.as_str()),
      Stroke::Key(Key::Return) | Stroke::Shift(Key::Return) => text.push('\n'),
      Stroke::Key(Key::B | Key::Backspace)
      | Stroke::Shift(Key::B | Key::Backspace)
      | Stroke::Command(Key::B | Key::Return | Key::Backspace) => {}
    }
  }
  text
}

/// The next dictation stands alone: typing failed, or went somewhere else.
pub fn forget() {
  *LAST.lock().unwrap_or_else(|error| error.into_inner()) = None;
}

/// The last `TAIL_CHARACTERS` of the text `before` once `strokes` were typed
/// after it: a break as a line break, a taken-back space taken off.
fn tail(before: &str, strokes: &[Stroke]) -> String {
  let mut text = before.to_string();
  for stroke in strokes {
    match stroke {
      Stroke::Text(typed) => text.push_str(typed.as_str()),
      Stroke::Key(Key::Return) | Stroke::Shift(Key::Return) => text.push('\n'),
      Stroke::Key(Key::Backspace) | Stroke::Shift(Key::Backspace) => {
        text.pop();
      }
      Stroke::Key(Key::B)
      | Stroke::Shift(Key::B)
      | Stroke::Command(Key::B | Key::Return | Key::Backspace) => {}
    }
  }
  let count = text.chars().count();
  text
    .chars()
    .skip(count.saturating_sub(TAIL_CHARACTERS))
    .collect()
}

#[cfg(target_os = "macos")]
type InputCount = stella_desktop_macos::InputCount;

#[cfg(target_os = "macos")]
#[expect(
  clippy::unnecessary_wraps,
  reason = "the same signature as where no count is read"
)]
fn input_count() -> Option<InputCount> {
  Some(stella_desktop_macos::input_count())
}

/// No count is read here, so nothing continues.
#[cfg(not(target_os = "macos"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InputCount;

#[cfg(not(target_os = "macos"))]
const fn input_count() -> Option<InputCount> {
  None
}

#[cfg(test)]
mod tests {
  use super::*;

  fn text(text: &str) -> Stroke {
    Stroke::Text(TypedText::new(text))
  }

  fn previous(tail: &str) -> Previous {
    Previous {
      focus: FocusTarget::for_tests("com.apple.TextEdit", 7, Some(3)),
      tail: tail.to_string(),
    }
  }

  #[test]
  fn a_dictation_continues_only_within_the_window_with_no_input_between() {
    let at = Instant::now();
    assert!(unbroken(at, 4, at + Duration::from_secs(5), Some(4)));
    assert!(unbroken(at, 4, at + CONTINUE_WITHIN, Some(4)));
    assert!(!unbroken(
      at,
      4,
      at + CONTINUE_WITHIN + Duration::from_millis(1),
      Some(4)
    ));
    // A key or a click between, or no count to read.
    assert!(!unbroken(at, 4, at, Some(5)));
    assert!(!unbroken(at, 4, at, None));
  }

  #[test]
  fn the_first_text_joins_the_dictation_before_in_the_same_window() {
    let before = previous("Pošlu to zítra ");
    let joining = Joining {
      previous: Some(&before),
      names: &[],
      language: "cs",
    };
    let window = before.focus.clone();
    assert_eq!(
      join(vec![text("A pak to podepíšu. ")], &joining, Some(&window)),
      vec![text("a pak to podepíšu. ")]
    );
    // A full stop takes back the space typed before it.
    assert_eq!(
      join(vec![text(". díky. ")], &joining, Some(&window)),
      vec![Stroke::Key(Key::Backspace), text(". Díky. ")]
    );
    // Bold opening first still joins its text.
    assert_eq!(
      join(
        vec![
          Stroke::Command(Key::B),
          text("Důležité"),
          Stroke::Command(Key::B)
        ],
        &joining,
        Some(&window)
      ),
      vec![
        Stroke::Command(Key::B),
        text("důležité"),
        Stroke::Command(Key::B)
      ]
    );
  }

  #[test]
  fn a_dictation_stands_alone_elsewhere_or_after_a_break() {
    let before = previous("Pošlu to zítra ");
    let joining = Joining {
      previous: Some(&before),
      names: &[],
      language: "cs",
    };
    let strokes = vec![text("A pak. ")];
    let other = FocusTarget::for_tests("com.apple.TextEdit", 7, Some(4));
    assert_eq!(join(strokes.clone(), &joining, Some(&other)), strokes);
    assert_eq!(join(strokes.clone(), &joining, None), strokes);
    let alone = Joining {
      previous: None,
      ..joining
    };
    assert_eq!(join(strokes.clone(), &alone, Some(&before.focus)), strokes);
    let broken = vec![Stroke::Key(Key::Return), text("A pak. ")];
    assert_eq!(join(broken.clone(), &joining, Some(&before.focus)), broken);
  }

  #[test]
  fn the_end_kept_is_what_the_field_ends_with() {
    assert_eq!(
      tail("Ano ", &[Stroke::Key(Key::Backspace), text(", díky. ")]),
      "Ano, díky. "
    );
    assert_eq!(
      tail("", &[text("Ano."), Stroke::Shift(Key::Return), text("Ne")]),
      "Ano.\nNe"
    );
    let long = "slovo ".repeat(30);
    let kept = tail("", &[text(&long)]);
    assert_eq!(kept.chars().count(), TAIL_CHARACTERS);
    assert!(long.ends_with(&kept));
  }
}
