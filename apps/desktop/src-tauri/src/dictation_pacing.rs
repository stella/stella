//! How fast a dictation's keys go to the focused app, as a schedule of
//! input batches and pauses that `dictation_input` posts in order.
//!
//! Local apps take text in chunks of many characters, with a short pause
//! between chunks for the app to drain its queue. Remote desktop and virtual
//! machine clients (`AppClass::Remote`) pass each key event on to another
//! computer: a burst arrives there as dropped or garbled keys, and the first
//! key is often lost while the client wakes. They get one character per
//! event pair, a pause between characters and a lead-in before the first.
//! They never get a formatting key either: their class types plain text.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine type these")
)]

use std::time::Duration;

use crate::dictation_format::{AppClass, Key, Stroke};

/// Between local chunks and after a local key press.
const LOCAL_GAP: Duration = Duration::from_millis(2);
/// Before a remote client's first key.
const REMOTE_LEAD_IN: Duration = Duration::from_millis(50);
/// Between a remote client's characters.
const REMOTE_GAP: Duration = Duration::from_millis(4);
/// After a key press sent to a remote client.
const REMOTE_PRESS_GAP: Duration = Duration::from_millis(15);

/// How the focused app takes keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pacing {
  Local,
  Remote,
}

impl Pacing {
  pub const fn of(class: AppClass) -> Self {
    match class {
      AppClass::Remote => Self::Remote,
      AppClass::Rich
      | AppClass::Chat
      | AppClass::Browser
      | AppClass::PlainBrowser
      | AppClass::Terminal
      | AppClass::Other => Self::Local,
    }
  }
}

/// One batch of input the platform posts at once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Input {
  /// Whole characters as UTF-16, typed as Unicode key events.
  Text(Vec<u16>),
  /// A formatting key with the platform's command modifier (Command on
  /// macOS, Control on Windows) and Shift as given.
  Press {
    key: Key,
    command: bool,
    shift: bool,
  },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
  Send(Input),
  Pause(Duration),
}

/// The steps that type `strokes` at `pacing`. A local text batch holds at
/// most `local_units` UTF-16 units and never splits a character.
pub fn schedule(strokes: &[Stroke], pacing: Pacing, local_units: usize) -> Vec<Step> {
  let (lead_in, units, gap, press_gap) = match pacing {
    Pacing::Local => (None, local_units, LOCAL_GAP, LOCAL_GAP),
    // A character is at most two units, so one fits whatever comes first.
    Pacing::Remote => (Some(REMOTE_LEAD_IN), 1, REMOTE_GAP, REMOTE_PRESS_GAP),
  };
  let mut steps = Vec::new();
  if let Some(lead_in) = lead_in
    && !strokes.is_empty()
  {
    steps.push(Step::Pause(lead_in));
  }
  for stroke in strokes {
    let press = |key, command, shift| Input::Press {
      key,
      command,
      shift,
    };
    match stroke {
      Stroke::Text(text) => {
        for chunk in chunks(text.as_str(), units) {
          steps.push(Step::Send(Input::Text(chunk)));
          steps.push(Step::Pause(gap));
        }
      }
      Stroke::Key(key) => {
        steps.push(Step::Send(press(*key, false, false)));
        steps.push(Step::Pause(press_gap));
      }
      Stroke::Shift(key) => {
        steps.push(Step::Send(press(*key, false, true)));
        steps.push(Step::Pause(press_gap));
      }
      Stroke::Command(key) => {
        steps.push(Step::Send(press(*key, true, false)));
        steps.push(Step::Pause(press_gap));
      }
    }
  }
  steps
}

/// `text` as UTF-16 in chunks of at most `units` units, each holding whole
/// characters; a character longer than `units` has a chunk of its own.
fn chunks(text: &str, units: usize) -> Vec<Vec<u16>> {
  let mut parts = Vec::new();
  let mut part = Vec::new();
  let mut buffer = [0; 2];
  for character in text.chars() {
    let encoded = character.encode_utf16(&mut buffer);
    if !part.is_empty() && part.len() + encoded.len() > units {
      parts.push(std::mem::take(&mut part));
    }
    part.extend_from_slice(encoded);
  }
  if !part.is_empty() {
    parts.push(part);
  }
  parts
}

/// Posts each batch with `post` and waits each pause with `pause`, in order;
/// stops at the first batch the system refuses.
pub fn run<E>(
  steps: &[Step],
  mut post: impl FnMut(&Input) -> Result<(), E>,
  mut pause: impl FnMut(Duration),
) -> Result<(), E> {
  for step in steps {
    match step {
      Step::Send(input) => post(input)?,
      Step::Pause(duration) => pause(*duration),
    }
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_format::TypedText;

  fn text(value: &str) -> Stroke {
    Stroke::Text(TypedText::new(value))
  }

  fn units(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
  }

  /// The text the schedule types, joined.
  fn typed(steps: &[Step]) -> String {
    let all = steps
      .iter()
      .filter_map(|step| match step {
        Step::Send(Input::Text(units)) => Some(units.clone()),
        Step::Send(Input::Press { .. }) | Step::Pause(_) => None,
      })
      .flatten()
      .collect::<Vec<_>>();
    String::from_utf16(&all).unwrap_or_default()
  }

  #[test]
  fn only_remote_clients_are_paced() {
    assert_eq!(Pacing::of(AppClass::Remote), Pacing::Remote);
    for class in [
      AppClass::Rich,
      AppClass::Chat,
      AppClass::Browser,
      AppClass::PlainBrowser,
      AppClass::Terminal,
      AppClass::Other,
    ] {
      assert_eq!(Pacing::of(class), Pacing::Local, "{class:?}");
    }
    assert_eq!(
      Pacing::of(AppClass::of(Some("com.microsoft.rdc.macos"))),
      Pacing::Remote
    );
  }

  #[test]
  fn local_text_goes_in_chunks_with_a_short_pause_after_each() {
    let steps = schedule(&[text("abcdefgh")], Pacing::Local, 3);
    assert_eq!(
      steps,
      [
        Step::Send(Input::Text(units("abc"))),
        Step::Pause(LOCAL_GAP),
        Step::Send(Input::Text(units("def"))),
        Step::Pause(LOCAL_GAP),
        Step::Send(Input::Text(units("gh"))),
        Step::Pause(LOCAL_GAP),
      ]
    );
  }

  #[test]
  fn a_remote_client_gets_a_lead_in_then_one_character_at_a_time() {
    let steps = schedule(&[text("ř😀a")], Pacing::Remote, 64);
    assert_eq!(
      steps,
      [
        Step::Pause(REMOTE_LEAD_IN),
        Step::Send(Input::Text(units("ř"))),
        Step::Pause(REMOTE_GAP),
        Step::Send(Input::Text(units("😀"))),
        Step::Pause(REMOTE_GAP),
        Step::Send(Input::Text(units("a"))),
        Step::Pause(REMOTE_GAP),
      ]
    );
  }

  #[test]
  fn key_presses_keep_their_modifiers_and_pause_after() {
    let strokes = [
      text("a"),
      Stroke::Command(Key::B),
      Stroke::Shift(Key::Return),
      Stroke::Key(Key::Return),
    ];
    let presses = |pacing| {
      schedule(&strokes, pacing, 16)
        .windows(2)
        .filter_map(|pair| match pair {
          [Step::Send(press @ Input::Press { .. }), Step::Pause(after)] => {
            Some((press.clone(), *after))
          }
          _ => None,
        })
        .collect::<Vec<_>>()
    };
    let expected = |gap| {
      vec![
        (
          Input::Press {
            key: Key::B,
            command: true,
            shift: false,
          },
          gap,
        ),
        (
          Input::Press {
            key: Key::Return,
            command: false,
            shift: true,
          },
          gap,
        ),
        (
          Input::Press {
            key: Key::Return,
            command: false,
            shift: false,
          },
          gap,
        ),
      ]
    };
    assert_eq!(presses(Pacing::Local), expected(LOCAL_GAP));
    assert_eq!(presses(Pacing::Remote), expected(REMOTE_PRESS_GAP));
  }

  #[test]
  fn nothing_to_type_waits_for_nothing() {
    assert!(schedule(&[], Pacing::Remote, 16).is_empty());
  }

  /// Any text, at any chunk size and pacing: every character arrives once,
  /// in order, no batch is larger than allowed unless one character is, and
  /// no batch splits a character.
  #[test]
  fn every_schedule_types_the_text_exactly_in_whole_characters() {
    let samples = [
      "",
      "a",
      "Příliš žluťoučký kůň úpěl ďábelské ódy",
      "😀😀😀 a 😀",
      "日本語のテキスト、そして English.",
      "§ 2 odst. 1 písm. a)",
    ];
    for sample in samples {
      for local_units in 1..=20 {
        for pacing in [Pacing::Local, Pacing::Remote] {
          let steps = schedule(&[text(sample), text(sample)], pacing, local_units);
          assert_eq!(typed(&steps), format!("{sample}{sample}"), "{pacing:?}");
          let limit = match pacing {
            Pacing::Local => local_units,
            Pacing::Remote => 1,
          };
          for step in &steps {
            if let Step::Send(Input::Text(batch)) = step {
              let string = String::from_utf16(batch);
              assert!(string.is_ok(), "a batch splits a character");
              let characters = string.map_or(0, |value| value.chars().count());
              assert!(
                batch.len() <= limit || characters == 1,
                "{pacing:?} batch of {} units over {limit}",
                batch.len()
              );
            }
          }
        }
      }
    }
  }

  #[test]
  fn running_posts_in_order_waits_each_pause_and_stops_at_a_refusal() {
    let steps = schedule(&[text("ab"), Stroke::Key(Key::Return)], Pacing::Remote, 16);
    let mut log = Vec::new();
    let posted = std::cell::RefCell::new(Vec::new());
    let result: Result<(), ()> = run(
      &steps,
      |input| {
        posted.borrow_mut().push(input.clone());
        Ok(())
      },
      |duration| log.push(duration),
    );
    assert_eq!(result, Ok(()));
    assert_eq!(posted.borrow().len(), 3);
    assert_eq!(
      log,
      [REMOTE_LEAD_IN, REMOTE_GAP, REMOTE_GAP, REMOTE_PRESS_GAP]
    );

    let mut sent = 0;
    let refused: Result<(), &str> = run(
      &steps,
      |_input| {
        sent += 1;
        if sent == 2 { Err("refused") } else { Ok(()) }
      },
      |_duration| {},
    );
    assert_eq!(refused, Err("refused"));
    assert_eq!(sent, 2);
  }
}
