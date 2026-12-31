//! Dictation and retype normally paste through `dictation_paste`, which
//! restores the previous clipboard after a read. This module posts the
//! Windows shortcut, formatting and continuation keys, and paced text for
//! remote clients, unsupported shortcuts and unavailable snapshots.

use crate::{
  dictation_format::{Key, Stroke},
  dictation_pacing::{self, Input, Pacing},
};

/// How long typing waits for the speaker to let go of the shortcut.
#[cfg(any(target_os = "windows", test))]
const RELEASE_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
#[cfg(target_os = "windows")]
const RELEASE_POLL: std::time::Duration = std::time::Duration::from_millis(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TypeTextFailed;

/// Sends every stroke in order at `pacing` and stops at the first one the
/// system refuses.
pub fn send(strokes: &[Stroke], pacing: Pacing) -> Result<(), TypeTextFailed> {
  dictation_pacing::run(
    &dictation_pacing::schedule(strokes, pacing, TEXT_UNITS),
    post,
    std::thread::sleep,
  )
}

/// Posts one batch as the platform types it.
fn post(input: &Input) -> Result<(), TypeTextFailed> {
  match input {
    Input::Text(units) => type_units(units),
    Input::Press {
      key,
      command,
      shift,
    } => press(*key, *command, *shift),
  }
}

/// Asks `held` every `poll` until it reports nothing held, for at most
/// `limit` of the time `elapsed` reports; `pause` waits between the asks.
/// Whether everything was released in time.
#[cfg(any(target_os = "windows", test))]
fn released_within(
  limit: std::time::Duration,
  poll: std::time::Duration,
  mut held: impl FnMut() -> bool,
  elapsed: impl Fn() -> std::time::Duration,
  mut pause: impl FnMut(std::time::Duration),
) -> bool {
  loop {
    if !held() {
      return true;
    }
    if elapsed() >= limit {
      return false;
    }
    pause(poll);
  }
}

/// Waits, briefly, until Control, Alt, Shift and the Windows keys are
/// physically up. Windows applies a held modifier to injected keys, so the
/// shortcut still held at release would turn the text into shortcuts. False
/// when one is still down after [`RELEASE_WAIT`]; nothing may be typed then.
#[cfg(target_os = "windows")]
pub fn wait_for_released_modifiers() -> bool {
  use winsafe::co::VK;

  let started = std::time::Instant::now();
  released_within(
    RELEASE_WAIT,
    RELEASE_POLL,
    || {
      [VK::CONTROL, VK::MENU, VK::SHIFT, VK::LWIN, VK::RWIN]
        .into_iter()
        .any(winsafe::GetAsyncKeyState)
    },
    || started.elapsed(),
    std::thread::sleep,
  )
}

/// macOS posts every event with its own modifier flags, so a held key does
/// not change what is typed.
#[cfg(not(target_os = "windows"))]
pub const fn wait_for_released_modifiers() -> bool {
  true
}

/// Whether the system lets this app type into others. Asks when it does not.
#[cfg(target_os = "macos")]
pub fn request_access() -> bool {
  stella_desktop_macos::accessibility_trusted()
    || stella_desktop_macos::request_accessibility_permission()
}

/// One event carries this many units at most.
#[cfg(target_os = "macos")]
const TEXT_UNITS: usize = stella_desktop_macos::TEXT_EVENT_UNITS;

#[cfg(target_os = "macos")]
fn type_units(units: &[u16]) -> Result<(), TypeTextFailed> {
  stella_desktop_macos::post_text(units).map_err(|_error| TypeTextFailed)
}

/// `command` is the Command key on macOS.
#[cfg(target_os = "macos")]
fn press(key: Key, command: bool, shift: bool) -> Result<(), TypeTextFailed> {
  use stella_desktop_macos::FormattingKey;

  let key = match key {
    Key::Return => FormattingKey::Return,
    Key::B => FormattingKey::B,
    Key::Backspace => FormattingKey::Backspace,
  };
  stella_desktop_macos::press_key(key, command, shift).map_err(|_error| TypeTextFailed)
}

/// Windows lets any app of the same integrity level send input.
#[cfg(target_os = "windows")]
pub const fn request_access() -> bool {
  true
}

/// Each unit is its own event pair; one batch takes this many.
#[cfg(target_os = "windows")]
const TEXT_UNITS: usize = 64;

#[cfg(target_os = "windows")]
fn type_units(units: &[u16]) -> Result<(), TypeTextFailed> {
  use winsafe::{self as w, co};

  let events = units
    .iter()
    .flat_map(|unit| {
      [
        co::KEYEVENTF::UNICODE,
        co::KEYEVENTF::UNICODE | co::KEYEVENTF::KEYUP,
      ]
      .map(|flags| {
        w::HwKbMouse::Kb(w::KEYBDINPUT {
          wScan: *unit,
          dwFlags: flags,
          ..Default::default()
        })
      })
    })
    .collect::<Vec<_>>();
  send_input(&events)
}

/// `command` is the Control key on Windows. The modifier goes down before the
/// key and up after it, in one batch no other input can interleave with.
#[cfg(target_os = "windows")]
fn press(key: Key, command: bool, shift: bool) -> Result<(), TypeTextFailed> {
  use winsafe::co;

  let key = match key {
    Key::Return => co::VK::RETURN,
    Key::B => co::VK::CHAR_B,
    Key::Backspace => co::VK::BACK,
  };
  send_input(&chord(key, command, shift))
}

#[cfg(target_os = "windows")]
fn chord(key: winsafe::co::VK, command: bool, shift: bool) -> Vec<winsafe::HwKbMouse> {
  use winsafe::{self as w, co};
  let modifiers = [(command, co::VK::CONTROL), (shift, co::VK::SHIFT)]
    .into_iter()
    .filter_map(|(held, modifier)| held.then_some(modifier))
    .collect::<Vec<_>>();
  let event = |key: co::VK, up: bool| {
    w::HwKbMouse::Kb(w::KEYBDINPUT {
      wVk: key,
      dwFlags: (if up {
        co::KEYEVENTF::KEYUP
      } else {
        co::KEYEVENTF::default()
      }) | (if key == co::VK::INSERT {
        co::KEYEVENTF::EXTENDEDKEY
      } else {
        co::KEYEVENTF::default()
      }),
      ..Default::default()
    })
  };
  modifiers
    .iter()
    .map(|modifier| event(*modifier, false))
    .chain([event(key, false), event(key, true)])
    .chain(
      modifiers
        .iter()
        .rev()
        .map(|modifier| event(*modifier, true)),
    )
    .collect()
}

/// Only a zero count guarantees no paste key was posted. A partial batch
/// may have reached key-down already, so wait for the clipboard read.
#[cfg(target_os = "windows")]
pub fn paste(shortcut: crate::dictation_paste::Shortcut) -> bool {
  use crate::dictation_paste::Shortcut;
  use winsafe::co::VK;
  let events = match shortcut {
    Shortcut::Standard => chord(VK::CHAR_V, true, false),
    Shortcut::ShiftInsert => chord(VK::INSERT, false, true),
  };
  winsafe::SendInput(&events).is_ok_and(|sent| sent > 0)
}

#[cfg(target_os = "windows")]
fn send_input(events: &[winsafe::HwKbMouse]) -> Result<(), TypeTextFailed> {
  let sent = winsafe::SendInput(events).map_err(|_error| TypeTextFailed)?;
  if sent as usize == events.len() {
    Ok(())
  } else {
    Err(TypeTextFailed)
  }
}

#[cfg(test)]
mod tests {
  use std::{cell::Cell, time::Duration};

  use super::*;

  #[test]
  fn typing_goes_ahead_once_the_keys_are_released() {
    let now = Cell::new(Duration::ZERO);
    let poll = Duration::from_millis(1);
    let mut polls = 0;
    assert!(released_within(
      RELEASE_WAIT,
      poll,
      || {
        polls += 1;
        polls < 4
      },
      || now.get(),
      |by| now.set(now.get() + by),
    ));
    assert_eq!(polls, 4);
    assert_eq!(now.get(), poll * 3);
  }

  #[test]
  fn keys_held_past_the_wait_type_nothing_and_the_wait_is_bounded() {
    let now = Cell::new(Duration::ZERO);
    let limit = Duration::from_millis(40);
    let poll = Duration::from_millis(5);
    let mut polls = 0;
    assert!(!released_within(
      limit,
      poll,
      || {
        polls += 1;
        true
      },
      || now.get(),
      |by| now.set(now.get() + by),
    ));
    // It waits the whole limit and gives up at the first ask past it.
    assert_eq!(now.get(), limit);
    assert_eq!(polls, 9);
  }
}
