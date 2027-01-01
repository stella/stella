//! Which key dictation listens for, and how its presses become dictations.
//!
//! On a Mac the default is the right Command key held on its own, which types
//! no characters; the speaker can pick another modifier. On Windows the
//! default is the combination of Control, Alt and Space, which the global
//! shortcut plugin registers without watching any other key. Holding Control and
//! the Windows key, or the right Control key, needs a keyboard hook that sees
//! every key going down, so Windows offers those only as a choice the speaker
//! makes.
//!
//! A modifier is also part of shortcuts typed on it, so a press becomes a
//! dictation only when it is the key alone and held long enough:
//! - a hold shorter than [`MINIMUM_HOLD`] is discarded without transcribing;
//! - a press while another modifier is already down does not record;
//! - another key changing under the minimum discards the recording. Past
//!   it, another modifier leaves the dictation going, and any other key
//!   discards it, so a shortcut typed on the key never types into it;
//! - Escape while the key is held past the minimum cancels the dictation,
//!   once confirmed when it is long (`dictation_cancel_confirm`).
//!
//! Hands-free ([`KeyMode::HoldOrLock`]): a second press within
//! [`DOUBLE_TAP`] of a short tap's release, or Space while fn is down, locks
//! the dictation. It then records with the key up until the next press of
//! the key finishes it, or Escape cancels it. A dictation started from the
//! tray menu ([`MenuCommand`]) is locked from the start, whatever the mode,
//! and the menu stops or cancels it too.
//!
//! Recording still starts on the press, so nothing is lost to the wait; a
//! discarded hold just throws its audio away. Only a key that also types
//! characters waits [`TYPING_DELAY`] first, so typing one does not open the
//! microphone.

use std::{collections::HashMap, sync::LazyLock, time::Duration};

use serde::{Deserialize, Serialize};

use crate::dictation_cancel_confirm::{CancelConfirm, CancelStep};

/// Holds shorter than this are taps or shortcuts, not dictation.
pub const MINIMUM_HOLD: Duration = Duration::from_millis(300);
/// A second press this soon after a short tap's release locks the dictation.
pub const DOUBLE_TAP: Duration = Duration::from_millis(350);
/// How long a key that also types characters is down before recording starts:
/// long enough for the character's own key to follow, and well under
/// [`MINIMUM_HOLD`], when the start sound tells the speaker to begin.
pub const TYPING_DELAY: Duration = Duration::from_millis(150);
const _: () = assert!(TYPING_DELAY.as_nanos() < MINIMUM_HOLD.as_nanos());

/// The key dictation listens for, as the speaker chose it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HoldChoice {
  /// fn (the globe key), on a Mac.
  Fn,
  RightOption,
  RightCommand,
  /// The right Control key, on a Mac or on Windows.
  RightControl,
  /// Control and the Windows key together, on Windows.
  ControlWindows,
  /// Control, Option (Alt) and Space, held together.
  Combination,
}

impl HoldChoice {
  /// What this computer offers, the default first.
  pub const OFFERED: &'static [Self] = if cfg!(target_os = "windows") {
    &[Self::Combination, Self::ControlWindows, Self::RightControl]
  } else if cfg!(target_os = "macos") {
    &[
      Self::RightCommand,
      Self::RightOption,
      Self::Fn,
      Self::RightControl,
      Self::Combination,
    ]
  } else {
    &[Self::Combination]
  };

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Fn => "fn",
      Self::RightOption => "rightOption",
      Self::RightCommand => "rightCommand",
      Self::RightControl => "rightControl",
      Self::ControlWindows => "controlWindows",
      Self::Combination => "combination",
    }
  }

  /// The stored choice when this computer offers it, otherwise the default.
  pub fn parse(stored: Option<&str>) -> Self {
    Self::OFFERED
      .iter()
      .copied()
      .find(|choice| Some(choice.stored()) == stored)
      .unwrap_or(Self::OFFERED[0])
  }

  /// The choice named by `value`, if this computer offers it.
  pub fn offered(value: &str) -> Option<Self> {
    Self::OFFERED
      .iter()
      .copied()
      .find(|choice| choice.stored() == value)
  }

  /// How a dictation on this key locks. Space with the other keys already
  /// means something: Spotlight on right Command, the input source on right
  /// Control and Windows with Control, a non-breaking space on right Option,
  /// and Space is part of the combination itself.
  pub const fn lock_gestures(self) -> LockGestures {
    match self {
      Self::Fn => LockGestures::DoubleTapOrSpace,
      Self::RightOption
      | Self::RightCommand
      | Self::RightControl
      | Self::ControlWindows
      | Self::Combination => LockGestures::DoubleTap,
    }
  }

  /// Whether the system acts on a press of this key too. Dictation only
  /// listens for fn, so the system still opens the emoji picker or switches
  /// the input source on it, also while the setting was never changed.
  pub fn system_responds(self, globe_key: GlobeKey) -> bool {
    self == Self::Fn && globe_key != GlobeKey::DO_NOTHING
  }
}

/// What the system itself does with the globe (fn) key
/// (`AppleFnUsageType`), as stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GlobeKey {
  /// Never changed: the system default applies.
  Unset,
  #[cfg_attr(
    not(target_os = "macos"),
    allow(dead_code, reason = "only a Mac reads the globe key setting")
  )]
  Value(i64),
}

impl GlobeKey {
  /// "Do Nothing" in the Keyboard settings.
  const DO_NOTHING: Self = Self::Value(0);

  /// The setting as it is right now.
  #[cfg(target_os = "macos")]
  pub fn read() -> Self {
    stella_desktop_macos::globe_key_usage().map_or(Self::Unset, Self::Value)
  }

  #[cfg(not(target_os = "macos"))]
  pub const fn read() -> Self {
    Self::Unset
  }
}

/// How long the key is down before recording starts. Option types
/// characters on many layouts (ą in Polish, @ in German).
const fn record_delay(choice: HoldChoice) -> Duration {
  match choice {
    HoldChoice::RightOption => TYPING_DELAY,
    HoldChoice::Fn
    | HoldChoice::RightCommand
    | HoldChoice::RightControl
    | HoldChoice::ControlWindows
    | HoldChoice::Combination => Duration::ZERO,
  }
}

/// The gestures that lock a dictation on a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LockGestures {
  DoubleTap,
  /// A double tap, or Space pressed while the key is down.
  DoubleTapOrSpace,
}

/// How the key starts and ends a dictation, as the speaker chose it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyMode {
  /// A dictation lasts while the key is held.
  Hold,
  /// As `Hold`, and a lock gesture keeps a dictation going hands-free until
  /// the next press. Holding works as before, so this is the default.
  HoldOrLock,
}

impl KeyMode {
  /// The default first.
  pub const OFFERED: &'static [Self] = &[Self::HoldOrLock, Self::Hold];

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Hold => "hold",
      Self::HoldOrLock => "holdOrLock",
    }
  }

  /// The stored mode, or the default when none is stored.
  pub fn parse(stored: Option<&str>) -> Self {
    Self::offered(stored.unwrap_or_default()).unwrap_or(Self::OFFERED[0])
  }

  pub fn offered(value: &str) -> Option<Self> {
    Self::OFFERED
      .iter()
      .copied()
      .find(|mode| mode.stored() == value)
  }
}

/// One change a listener reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Input {
  /// The key went down. `others_held`: another modifier was already down.
  Down { others_held: bool },
  /// The key went up.
  Up,
  /// Another key changed while the hold key was down.
  OtherKey(OtherKey),
  /// Escape went down while [`Gesture::claim`] claimed it.
  Escape,
  /// Space went down while [`Gesture::claim`] claimed it.
  Space,
  /// The dictation ended without the key: it reached the length limit, or
  /// recording could not start or go on.
  Ended,
}

/// What kind of key changed while the hold key was down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtherKey {
  /// Another modifier: on its own it types nothing.
  Modifier,
  /// A key that types or completes a shortcut, or a change the listener may
  /// have missed.
  NonModifier,
}

/// What the tray menu asks of dictation. A dictation the menu starts is
/// hands-free from the start, so everything that ends a locked dictation
/// ends it too: the next press of the key, Escape, a stop phrase, or the
/// menu again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuCommand {
  Start,
  /// Stop recording and transcribe.
  Stop,
  /// Stop recording and keep nothing. Chosen from a menu, it never asks
  /// again the way a stray Escape on a long dictation does.
  Cancel,
}

/// Only the bar of the current hands-free dictation can send these.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Control {
  Pause,
  Resume,
  Discard,
  Finish,
}

/// What a dictation does about an input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
  /// Start recording.
  Start,
  /// The press is a dictation, not a tap: the start sound, and other sound
  /// lowered as the speaker chose.
  Confirm,
  /// The dictation goes on hands-free; confirms it if not confirmed yet.
  Lock,
  Pause,
  Resume,
  /// Stop recording and transcribe.
  Finish,
  /// The speaker cancelled the dictation: stop and keep nothing.
  Cancel,
  /// The speaker cancelled a long dictation once: recording goes on, and
  /// the speaker is asked to cancel again to discard it.
  AskCancel,
  /// The ask to cancel again lapsed: recording goes on as before.
  KeepRecording,
  /// A clean tap timed out. Discard its recording and offer the key hint.
  SingleTap,
  /// As above, but released before the typing delay opened the microphone.
  UnrecordedTap,
  /// A tap or a shortcut on the key, not a dictation: stop and keep nothing.
  Discard,
}

impl Action {
  /// Whether this action ends the dictation in progress.
  pub const fn ends(self) -> bool {
    match self {
      Self::Finish
      | Self::Cancel
      | Self::Discard
      | Self::SingleTap
      | Self::UnrecordedTap => true,
      Self::Start
      | Self::Confirm
      | Self::Lock
      | Self::Pause
      | Self::Resume
      | Self::AskCancel
      | Self::KeepRecording => false,
    }
  }
}

/// The keys besides the hold key a listener takes for dictation while a
/// dictation is in a phase: they act on the dictation and do not reach the
/// app in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Claim {
  /// None: every key reaches the app in front.
  Nothing,
  /// The key is down, under the minimum hold: Space locks, where the key
  /// locks with Space.
  Pressed,
  /// Held past the minimum: Escape cancels, and Space locks where the key
  /// locks with Space.
  Held,
  /// Hands-free: Escape, with the key up, cancels.
  Locked,
}

/// Whether the key that locked a dictation is still down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeyPosition {
  Up,
  Down,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
  Idle,
  /// Down since `since` on a key that may be typing a character: not
  /// recording until [`TYPING_DELAY`] has passed.
  Waiting {
    since: Duration,
  },
  /// Released at `released` before recording started: a second press before
  /// [`DOUBLE_TAP`] has passed starts and locks a dictation.
  Tapped {
    released: Duration,
  },
  /// Down since `since`, recording; not a dictation yet.
  Pressed {
    since: Duration,
  },
  /// Held past the minimum: a dictation, transcribed on release.
  Held {
    cancel: CancelConfirm,
  },
  /// A short tap pressed at `since` and released at `released`, still
  /// recording: a second press before [`DOUBLE_TAP`] has passed locks it,
  /// otherwise it is discarded.
  TapPending {
    since: Duration,
    released: Duration,
  },
  /// Hands-free until the next press of the key alone.
  Locked {
    key: KeyPosition,
    cancel: CancelConfirm,
  },
  /// The key is down, but this press records nothing: a shortcut, the press
  /// that ended a dictation, or a dictation that ended on its own. Until
  /// release.
  Ignoring,
}

/// Turns listener inputs into dictation actions. Pure, so the rules are
/// tested without a keyboard or a clock: `now` is any monotonic time, such
/// as the time since the listener started. A driver calls [`Gesture::elapse`]
/// once [`Gesture::deadline`] passes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Gesture {
  mode: KeyMode,
  lock_gestures: LockGestures,
  record_delay: Duration,
  state: State,
}

impl Gesture {
  pub const fn new(mode: KeyMode, choice: HoldChoice) -> Self {
    Self {
      mode,
      lock_gestures: choice.lock_gestures(),
      record_delay: record_delay(choice),
      state: State::Idle,
    }
  }

  /// When the gesture changes with no input: recording due to start, the
  /// minimum hold reached, a tap's time for a second press over, or an ask to cancel again lapsed.
  pub const fn deadline(&self) -> Option<Duration> {
    match self.state {
      State::Waiting { since } => Some(since.saturating_add(self.record_delay)),
      State::Pressed { since } => Some(since.saturating_add(MINIMUM_HOLD)),
      State::Tapped { released } | State::TapPending { released, .. } => {
        Some(released.saturating_add(DOUBLE_TAP))
      }
      State::Held { cancel } | State::Locked { cancel, .. } => cancel.deadline(),
      State::Idle | State::Ignoring => None,
    }
  }

  /// Applies the next deadline if `now` reached it. `None` once no deadline
  /// `now` reached is left to act on.
  pub fn elapse(&mut self, now: Duration) -> Option<Action> {
    if self.deadline().is_none_or(|deadline| now < deadline) {
      return None;
    }
    let (state, action) = match self.state {
      State::Waiting { since } => (State::Pressed { since }, Action::Start),
      State::Tapped { .. } => (State::Idle, Action::UnrecordedTap),
      State::Pressed { since } => (
        State::Held {
          cancel: CancelConfirm::new(since),
        },
        Action::Confirm,
      ),
      State::TapPending { .. } => (State::Idle, Action::SingleTap),
      State::Held { cancel } => (
        State::Held {
          cancel: cancel.lapse(now)?,
        },
        Action::KeepRecording,
      ),
      State::Locked { key, cancel } => (
        State::Locked {
          key,
          cancel: cancel.lapse(now)?,
        },
        Action::KeepRecording,
      ),
      State::Idle | State::Ignoring => return None,
    };
    self.state = state;
    Some(action)
  }

  /// Every deadline `now` reached, in order.
  pub fn elapse_all(&mut self, now: Duration) -> Vec<Action> {
    // When already handling the next input, never flash an overdue hint.
    std::iter::from_fn(|| self.elapse(now))
      .filter_map(|action| match action {
        Action::SingleTap => Some(Action::Discard),
        Action::UnrecordedTap => None,
        other => Some(other),
      })
      .collect()
  }

  /// One input at `now`, after the deadlines it comes after: the actions, in
  /// order.
  pub fn handle(&mut self, input: Input, now: Duration) -> Vec<Action> {
    let mut actions = self.elapse_all(now);
    let (state, stepped) = self.step(input, now);
    self.state = state;
    actions.extend_from_slice(stepped);
    actions
  }

  /// A tray menu command at `now`, after the deadlines it comes after: the
  /// actions, in order.
  pub fn menu(&mut self, command: MenuCommand, now: Duration) -> Vec<Action> {
    let mut actions = self.elapse_all(now);
    let (state, stepped) = self.menu_step(command, now);
    self.state = state;
    actions.extend_from_slice(stepped);
    actions
  }

  /// Pointer discard always asks, sharing Escape's deadline. Ignore repeated
  /// clicks before the user has had time to read the question.
  pub fn control(&mut self, control: Control, now: Duration) -> Vec<Action> {
    const READ_PROMPT: Duration = Duration::from_millis(500);
    let mut actions = self.elapse_all(now);
    let State::Locked { key, cancel } = self.state else {
      return actions;
    };
    match control {
      Control::Pause => actions.push(Action::Pause),
      Control::Resume => actions.push(Action::Resume),
      Control::Finish => {
        self.state = Self::after_key(key);
        actions.push(Action::Finish);
      }
      Control::Discard => match cancel {
        CancelConfirm::Recording { started } => {
          self.state = State::Locked {
            key,
            cancel: CancelConfirm::Asking {
              started,
              asked: now,
            },
          };
          actions.push(Action::AskCancel);
        }
        CancelConfirm::Asking { asked, .. }
          if now.saturating_sub(asked) >= READ_PROMPT =>
        {
          self.state = Self::after_key(key);
          actions.push(Action::Cancel);
        }
        CancelConfirm::Asking { .. } => {}
      },
    }
    actions
  }

  /// A delayed start still belongs to the original key down.
  pub const fn waiting_to_record(&self) -> bool {
    matches!(self.state, State::Waiting { .. })
  }

  /// The keys the listener takes for dictation now.
  pub const fn claim(&self) -> Claim {
    match self.state {
      State::Pressed { .. } => Claim::Pressed,
      State::Held { .. } => Claim::Held,
      State::Locked { .. } => Claim::Locked,
      State::Idle
      | State::Waiting { .. }
      | State::Tapped { .. }
      | State::TapPending { .. }
      | State::Ignoring => Claim::Nothing,
    }
  }

  /// Whether Space while the key is down locks the dictation.
  pub const fn space_locks(&self) -> bool {
    matches!(self.mode, KeyMode::HoldOrLock)
      && matches!(self.lock_gestures, LockGestures::DoubleTapOrSpace)
  }

  const fn locks(&self) -> bool {
    matches!(self.mode, KeyMode::HoldOrLock)
  }

  fn step(&self, input: Input, now: Duration) -> (State, &'static [Action]) {
    match (self.state, input) {
      (State::Idle, Input::Down { others_held: false })
        if self.record_delay.is_zero() =>
      {
        (State::Pressed { since: now }, &[Action::Start])
      }
      (State::Idle, Input::Down { others_held: false }) => {
        (State::Waiting { since: now }, &[])
      }
      (State::Idle, Input::Down { others_held: true }) => (State::Ignoring, &[]),
      (
        State::Idle,
        Input::Up | Input::OtherKey(_) | Input::Escape | Input::Space | Input::Ended,
      ) => (State::Idle, &[]),

      // Not recording yet: a character typed on the key leaves no trace.
      (state @ State::Waiting { .. }, Input::Down { .. }) => (state, &[]),
      (State::Waiting { .. }, Input::Up) if self.locks() => {
        (State::Tapped { released: now }, &[])
      }
      (State::Waiting { .. }, Input::Up) => (State::Idle, &[]),
      (
        State::Waiting { .. },
        Input::OtherKey(_) | Input::Escape | Input::Space | Input::Ended,
      ) => (State::Ignoring, &[]),
      (State::Tapped { .. }, Input::Down { others_held: false }) => (
        State::Locked {
          key: KeyPosition::Down,
          cancel: CancelConfirm::new(now),
        },
        &[Action::Start, Action::Lock],
      ),
      (State::Tapped { .. }, Input::Down { others_held: true }) => {
        (State::Ignoring, &[])
      }
      (State::Tapped { .. }, Input::Escape | Input::Ended) => (State::Idle, &[]),
      (state @ State::Tapped { .. }, Input::Up | Input::OtherKey(_) | Input::Space) => {
        (state, &[])
      }

      // Released under the minimum: a tap, unless a second press follows.
      (State::Pressed { since }, Input::Up) if self.locks() => (
        State::TapPending {
          since,
          released: now,
        },
        &[],
      ),
      (State::Pressed { .. }, Input::Up) => (State::Idle, &[Action::Discard]),
      (State::Pressed { since }, Input::Space) if self.space_locks() => (
        State::Locked {
          key: KeyPosition::Down,
          cancel: CancelConfirm::new(since),
        },
        &[Action::Lock],
      ),
      (State::Held { cancel }, Input::Space) if self.space_locks() => (
        State::Locked {
          key: KeyPosition::Down,
          cancel,
        },
        &[Action::Lock],
      ),
      // Under the minimum, Escape is another key on a tap.
      (State::Pressed { .. }, Input::OtherKey(_) | Input::Escape | Input::Space) => {
        (State::Ignoring, &[Action::Discard])
      }
      (State::Pressed { .. } | State::Held { .. }, Input::Ended) => {
        (State::Ignoring, &[])
      }
      (state @ (State::Pressed { .. } | State::Held { .. }), Input::Down { .. }) => {
        (state, &[])
      }

      (State::Held { .. }, Input::Up) => (State::Idle, &[Action::Finish]),
      (State::Held { cancel }, Input::Escape) => match cancel.press(now) {
        (cancel, CancelStep::Ask) => (State::Held { cancel }, &[Action::AskCancel]),
        (_, CancelStep::Cancel) => (State::Ignoring, &[Action::Cancel]),
      },
      // Past the minimum, another modifier on its own types nothing, so the
      // dictation goes on; any other key may be a shortcut, so it discards.
      (state @ State::Held { .. }, Input::OtherKey(OtherKey::Modifier)) => (state, &[]),
      (State::Held { .. }, Input::OtherKey(OtherKey::NonModifier) | Input::Space) => {
        (State::Ignoring, &[Action::Discard])
      }

      (State::TapPending { since, .. }, Input::Down { others_held: false }) => (
        State::Locked {
          key: KeyPosition::Down,
          cancel: CancelConfirm::new(since),
        },
        &[Action::Lock],
      ),
      (State::TapPending { .. }, Input::Down { others_held: true }) => {
        (State::Ignoring, &[Action::Discard])
      }
      (State::TapPending { .. }, Input::Escape) => (State::Idle, &[Action::Discard]),
      (State::TapPending { .. }, Input::Ended) => (State::Idle, &[]),
      (
        state @ State::TapPending { .. },
        Input::Up | Input::OtherKey(_) | Input::Space,
      ) => (state, &[]),

      (
        State::Locked {
          key: KeyPosition::Up,
          ..
        },
        Input::Down { others_held: false },
      ) => (State::Ignoring, &[Action::Finish]),
      // A shortcut typed on the key while locked leaves the dictation going.
      (State::Locked { cancel, .. }, Input::Down { .. }) => (
        State::Locked {
          key: KeyPosition::Down,
          cancel,
        },
        &[],
      ),
      (State::Locked { cancel, .. }, Input::Up) => (
        State::Locked {
          key: KeyPosition::Up,
          cancel,
        },
        &[],
      ),
      (State::Locked { key, cancel }, Input::Escape) => match cancel.press(now) {
        (cancel, CancelStep::Ask) => {
          (State::Locked { key, cancel }, &[Action::AskCancel])
        }
        (_, CancelStep::Cancel) => (Self::after_key(key), &[Action::Cancel]),
      },
      (State::Locked { key, .. }, Input::Ended) => (Self::after_key(key), &[]),
      (state @ State::Locked { .. }, Input::OtherKey(_) | Input::Space) => (state, &[]),

      (State::Ignoring, Input::Up) => (State::Idle, &[]),
      (
        State::Ignoring,
        Input::Down { .. }
        | Input::OtherKey(_)
        | Input::Escape
        | Input::Space
        | Input::Ended,
      ) => (State::Ignoring, &[]),
    }
  }

  const fn menu_step(
    &self,
    command: MenuCommand,
    now: Duration,
  ) -> (State, &'static [Action]) {
    match (self.state, command) {
      // Started and locked at once, recording from now; the key is up.
      (State::Idle | State::Tapped { .. }, MenuCommand::Start) => (
        State::Locked {
          key: KeyPosition::Up,
          cancel: CancelConfirm::new(now),
        },
        &[Action::Start, Action::Lock],
      ),
      // The key is down on a press that records nothing: its release
      // leaves the new dictation going, like the release of a lock.
      (State::Ignoring | State::Waiting { .. }, MenuCommand::Start) => (
        State::Locked {
          key: KeyPosition::Down,
          cancel: CancelConfirm::new(now),
        },
        &[Action::Start, Action::Lock],
      ),
      // One recording at a time: the one in progress is left alone.
      (
        state @ (State::Pressed { .. }
        | State::Held { .. }
        | State::TapPending { .. }
        | State::Locked { .. }),
        MenuCommand::Start,
      ) => (state, &[]),

      (State::Locked { key, .. }, MenuCommand::Stop) => {
        (Self::after_key(key), &[Action::Finish])
      }
      (State::Locked { key, .. }, MenuCommand::Cancel) => {
        (Self::after_key(key), &[Action::Cancel])
      }
      // The key is still down: the rest of the press does nothing.
      (State::Held { .. }, MenuCommand::Stop) => (State::Ignoring, &[Action::Finish]),
      (State::Held { .. }, MenuCommand::Cancel) => (State::Ignoring, &[Action::Cancel]),
      // Not a dictation yet: nothing is kept.
      (State::Pressed { .. }, MenuCommand::Stop | MenuCommand::Cancel) => {
        (State::Ignoring, &[Action::Discard])
      }
      (State::TapPending { .. }, MenuCommand::Stop | MenuCommand::Cancel) => {
        (State::Idle, &[Action::Discard])
      }
      (State::Waiting { .. }, MenuCommand::Stop | MenuCommand::Cancel) => {
        (State::Ignoring, &[])
      }
      (State::Tapped { .. }, MenuCommand::Stop | MenuCommand::Cancel) => {
        (State::Idle, &[])
      }
      (
        state @ (State::Idle | State::Ignoring),
        MenuCommand::Stop | MenuCommand::Cancel,
      ) => (state, &[]),
    }
  }

  /// Where a dictation that ends leaves the key: idle once it is up,
  /// ignoring the rest of the press while it is down.
  const fn after_key(key: KeyPosition) -> State {
    match key {
      KeyPosition::Up => State::Idle,
      KeyPosition::Down => State::Ignoring,
    }
  }
}

/// Whose key names a label uses: the Mac's symbols, or the words Windows and
/// other keyboards print.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyNames {
  Mac,
  Windows,
  Other,
}

impl KeyNames {
  pub const CURRENT: Self = if cfg!(target_os = "macos") {
    Self::Mac
  } else if cfg!(target_os = "windows") {
    Self::Windows
  } else {
    Self::Other
  };
}

#[derive(Debug, Clone, Copy)]
enum Modifier {
  Control,
  Alt,
  Super,
}

/// What one language calls its keys.
#[derive(Deserialize)]
struct LocalKeyNames {
  /// Where its keyboards print another name than Ctrl.
  control: Option<String>,
  space: String,
}

/// By language; `shortcut-keys.ts` reads the same file for the windows.
static LOCAL_KEY_NAMES: LazyLock<HashMap<String, LocalKeyNames>> =
  LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/shared/key-names.json"))
      .expect("the bundled key names are valid")
  });

fn space_label(language: &str) -> &'static str {
  LOCAL_KEY_NAMES
    .get(language)
    .map_or("Space", |local| local.space.as_str())
}

/// A modifier's name, as `shortcut-keys.ts` names it for the windows.
fn modifier_label(modifier: Modifier, names: KeyNames, language: &str) -> &'static str {
  let control = || {
    LOCAL_KEY_NAMES
      .get(language)
      .and_then(|local| local.control.as_deref())
      .unwrap_or("Ctrl")
  };
  match (names, modifier) {
    (KeyNames::Mac, Modifier::Control) => "⌃",
    (KeyNames::Mac, Modifier::Alt) => "⌥",
    (KeyNames::Mac, Modifier::Super) => "⌘",
    (_, Modifier::Control) => control(),
    (_, Modifier::Alt) => "Alt",
    (KeyNames::Windows, Modifier::Super) => "Win",
    (KeyNames::Other, Modifier::Super) => "Super",
  }
}

impl HoldChoice {
  /// The key inside a sentence, as the Settings window writes it (`fn`,
  /// `Right ⌥`, `Ctrl+Win`, `⌃⌥Space`); `right` is the translated
  /// "Right {key}".
  pub fn label(
    self,
    names: KeyNames,
    language: &str,
    right: impl Fn(&str) -> String,
  ) -> String {
    let name = |modifier| modifier_label(modifier, names, language);
    let join = if names == KeyNames::Mac { "" } else { "+" };
    match self {
      Self::Fn => "fn".to_string(),
      Self::RightOption => right(name(Modifier::Alt)),
      Self::RightCommand => right(name(Modifier::Super)),
      Self::RightControl => right(name(Modifier::Control)),
      Self::ControlWindows => {
        format!("{}+{}", name(Modifier::Control), name(Modifier::Super))
      }
      Self::Combination => [
        name(Modifier::Control),
        name(Modifier::Alt),
        space_label(language),
      ]
      .join(join),
    }
  }

  /// The key as this computer's windows name it, in the app's language.
  pub fn named(self) -> String {
    let locale = crate::i18n::active_locale();
    let language = locale.split('-').next().unwrap_or(locale);
    self.label(KeyNames::CURRENT, language, |key| {
      crate::i18n::t_fmt("dictation.holdKey.right", &[("key", key)])
    })
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_cancel_confirm::{CONFIRM_WINDOW, LONG_DICTATION};

  const ALONE: Input = Input::Down { others_held: false };
  const CHORD: Input = Input::Down { others_held: true };
  /// Shift, say, changing while the key is down.
  const MODIFIER: Input = Input::OtherKey(OtherKey::Modifier);
  /// A letter, say, typed while the key is down.
  const TYPED: Input = Input::OtherKey(OtherKey::NonModifier);
  const START: Duration = Duration::from_secs(10);

  fn ms(millis: u64) -> Duration {
    START + Duration::from_millis(millis)
  }

  #[test]
  fn the_system_responds_to_fn_until_it_is_told_to_do_nothing() {
    for globe_key in [
      GlobeKey::Unset,
      GlobeKey::Value(1),
      GlobeKey::Value(2),
      GlobeKey::Value(3),
    ] {
      assert!(HoldChoice::Fn.system_responds(globe_key), "{globe_key:?}");
    }
    assert!(!HoldChoice::Fn.system_responds(GlobeKey::Value(0)));
    for choice in [
      HoldChoice::RightOption,
      HoldChoice::RightCommand,
      HoldChoice::RightControl,
      HoldChoice::ControlWindows,
      HoldChoice::Combination,
    ] {
      assert!(!choice.system_responds(GlobeKey::Unset), "{choice:?}");
    }
  }

  fn hold_only() -> Gesture {
    hold_only_on(HoldChoice::Fn)
  }

  fn hold_only_on(choice: HoldChoice) -> Gesture {
    Gesture::new(KeyMode::Hold, choice)
  }

  fn locking(choice: HoldChoice) -> Gesture {
    Gesture::new(KeyMode::HoldOrLock, choice)
  }

  /// `gesture` after its deadline: the minimum hold, or a tap's wait.
  fn after_deadline(gesture: &mut Gesture) -> Option<Action> {
    let deadline = gesture.deadline()?;
    gesture.elapse(deadline)
  }

  #[test]
  fn hold_keys_are_named_as_the_settings_window_names_them() {
    let right = |key: &str| format!("Right {key}");
    assert_eq!(HoldChoice::Fn.label(KeyNames::Mac, "en", right), "fn");
    assert_eq!(
      HoldChoice::RightOption.label(KeyNames::Mac, "en", right),
      "Right ⌥"
    );
    assert_eq!(
      HoldChoice::RightCommand.label(KeyNames::Mac, "en", right),
      "Right ⌘"
    );
    assert_eq!(
      HoldChoice::Combination.label(KeyNames::Mac, "en", right),
      "⌃⌥Space"
    );
    assert_eq!(
      HoldChoice::Combination.label(KeyNames::Windows, "en", right),
      "Ctrl+Alt+Space"
    );
    assert_eq!(
      HoldChoice::Combination.label(KeyNames::Windows, "de", right),
      "Strg+Alt+Leertaste"
    );
    assert_eq!(
      HoldChoice::Combination.label(KeyNames::Mac, "pt", right),
      "⌃⌥Espaço"
    );
    assert_eq!(
      HoldChoice::ControlWindows.label(KeyNames::Windows, "de", right),
      "Strg+Win"
    );
    assert_eq!(
      HoldChoice::RightControl.label(KeyNames::Windows, "en", |key: &str| {
        format!("{key} droite")
      }),
      "Ctrl droite"
    );
  }

  #[test]
  fn a_long_hold_is_confirmed_at_the_minimum_and_transcribed_on_release() {
    for mut gesture in [hold_only(), locking(HoldChoice::Fn)] {
      assert_eq!(gesture.handle(ALONE, START), [Action::Start]);
      assert_eq!(gesture.deadline(), Some(START + MINIMUM_HOLD));
      assert_eq!(gesture.elapse(START + MINIMUM_HOLD / 2), None);
      assert_eq!(after_deadline(&mut gesture), Some(Action::Confirm));
      assert_eq!(gesture.handle(Input::Up, ms(2_000)), [Action::Finish]);
      assert_eq!(gesture.claim(), Claim::Nothing);
    }
  }

  #[test]
  fn a_release_after_a_missed_deadline_still_confirms_first() {
    let mut gesture = hold_only();
    gesture.handle(ALONE, START);
    assert_eq!(
      gesture.handle(Input::Up, START + MINIMUM_HOLD),
      [Action::Confirm, Action::Finish]
    );
  }

  #[test]
  fn a_short_tap_is_discarded_at_once_when_only_holding_dictates() {
    let mut gesture = hold_only();
    gesture.handle(ALONE, START);
    assert_eq!(gesture.handle(Input::Up, ms(120)), [Action::Discard]);
    assert_eq!(gesture.deadline(), None);
  }

  #[test]
  fn a_short_tap_waits_for_a_second_press_and_is_then_discarded() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    assert_eq!(gesture.handle(Input::Up, ms(120)), []);
    assert_eq!(gesture.deadline(), Some(ms(120) + DOUBLE_TAP));
    assert_eq!(gesture.claim(), Claim::Nothing);
    assert_eq!(after_deadline(&mut gesture), Some(Action::SingleTap));
    // The next press is a new dictation.
    assert_eq!(gesture.handle(ALONE, ms(900)), [Action::Start]);
  }

  #[test]
  fn only_a_clean_single_tap_offers_the_hint() {
    for choice in [
      HoldChoice::RightCommand,
      HoldChoice::Combination,
      HoldChoice::RightOption,
    ] {
      for duration in [
        Duration::from_millis(80),
        MINIMUM_HOLD - Duration::from_millis(1),
      ] {
        let mut tap = locking(choice);
        tap.handle(ALONE, START);
        tap.handle(Input::Up, START + duration);
        let deadline = START + duration + DOUBLE_TAP;
        assert_eq!(tap.elapse(deadline - Duration::from_millis(1)), None);
        for input in [Input::Ended, Input::Escape, CHORD, ALONE] {
          let mut interrupted = tap;
          interrupted.handle(input, deadline - Duration::from_millis(1));
          assert_eq!(interrupted.elapse(deadline), None);
        }
        let expected = if duration < record_delay(choice) {
          Action::UnrecordedTap
        } else {
          Action::SingleTap
        };
        assert_eq!(tap.elapse(deadline), Some(expected));
        assert_eq!(tap.deadline(), None);
      }
      for input in [TYPED, MODIFIER, Input::Escape, Input::Ended] {
        let mut shortcut = locking(choice);
        shortcut.handle(ALONE, START);
        shortcut.handle(input, ms(40));
        shortcut.handle(Input::Up, ms(80));
        assert_eq!(shortcut.elapse(ms(80) + DOUBLE_TAP), None);
      }
    }
  }

  #[test]
  fn a_second_press_soon_after_a_tap_locks_and_the_next_press_finishes() {
    let mut gesture = locking(HoldChoice::RightCommand);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    assert_eq!(gesture.handle(ALONE, ms(300)), [Action::Lock]);
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(gesture.handle(Input::Up, ms(400)), []);
    assert_eq!(gesture.deadline(), None, "locked waits as long as it takes");
    assert_eq!(gesture.handle(ALONE, ms(90_000)), [Action::Finish]);
    // The rest of the finishing press does nothing.
    assert_eq!(gesture.handle(Input::Up, ms(90_100)), []);
    assert_eq!(gesture.handle(ALONE, ms(91_000)), [Action::Start]);
  }

  #[test]
  fn a_second_press_too_late_starts_a_new_dictation() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    assert_eq!(
      gesture.handle(ALONE, ms(100) + DOUBLE_TAP),
      [Action::Discard, Action::Start]
    );
  }

  #[test]
  fn escape_cancels_a_locked_dictation_with_the_key_up_or_down() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    gesture.handle(ALONE, ms(200));
    // Still holding the second press.
    assert_eq!(gesture.handle(Input::Escape, ms(250)), [Action::Cancel]);
    assert_eq!(gesture.handle(Input::Up, ms(300)), []);

    gesture.handle(ALONE, ms(1_000));
    gesture.handle(Input::Up, ms(1_100));
    gesture.handle(ALONE, ms(1_200));
    gesture.handle(Input::Up, ms(1_300));
    assert_eq!(gesture.handle(Input::Escape, ms(5_000)), [Action::Cancel]);
    assert_eq!(gesture.handle(ALONE, ms(6_000)), [Action::Start]);
  }

  #[test]
  fn space_while_fn_is_down_locks_and_the_release_keeps_it_going() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    assert_eq!(gesture.claim(), Claim::Pressed);
    assert_eq!(gesture.handle(Input::Space, ms(150)), [Action::Lock]);
    // The keys typed while it was down still show up at the release.
    assert_eq!(gesture.handle(TYPED, ms(400)), []);
    assert_eq!(gesture.handle(Input::Up, ms(400)), []);
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(gesture.handle(ALONE, ms(9_000)), [Action::Finish]);

    let mut held = locking(HoldChoice::Fn);
    held.handle(ALONE, START);
    after_deadline(&mut held);
    assert_eq!(held.handle(Input::Space, ms(800)), [Action::Lock]);
  }

  #[test]
  fn space_is_another_key_where_it_does_not_lock() {
    for mut gesture in [hold_only(), locking(HoldChoice::RightCommand)] {
      assert!(!gesture.space_locks());
      gesture.handle(ALONE, START);
      after_deadline(&mut gesture);
      assert_eq!(gesture.handle(Input::Space, ms(800)), [Action::Discard]);
    }
  }

  #[test]
  fn escape_while_held_past_the_minimum_cancels_and_is_a_tap_before() {
    let mut gesture = hold_only();
    gesture.handle(ALONE, START);
    assert_eq!(gesture.claim(), Claim::Pressed);
    after_deadline(&mut gesture);
    assert_eq!(gesture.claim(), Claim::Held);
    assert_eq!(gesture.handle(Input::Escape, ms(900)), [Action::Cancel]);
    assert_eq!(gesture.handle(Input::Up, ms(1_000)), []);

    gesture.handle(ALONE, ms(2_000));
    assert_eq!(gesture.handle(Input::Escape, ms(2_100)), [Action::Discard]);
  }

  #[test]
  fn pointer_controls_require_a_lock_and_discard_requires_a_deliberate_confirmation() {
    for age in [Duration::ZERO, LONG_DICTATION] {
      let mut gesture = hold_only();
      gesture.handle(ALONE, START);
      after_deadline(&mut gesture);
      for control in [
        Control::Pause,
        Control::Resume,
        Control::Discard,
        Control::Finish,
      ] {
        assert_eq!(gesture.control(control, ms(500)), []);
      }
      gesture.handle(Input::Up, ms(600));
      gesture.menu(MenuCommand::Start, ms(700));
      let at = ms(700) + age;
      assert_eq!(gesture.control(Control::Pause, at), [Action::Pause]);
      assert_eq!(gesture.control(Control::Resume, at), [Action::Resume]);
      assert_eq!(gesture.control(Control::Discard, at), [Action::AskCancel]);
      assert_eq!(
        gesture.control(Control::Discard, at + Duration::from_millis(300)),
        []
      );
      assert_eq!(gesture.claim(), Claim::Locked);
      assert_eq!(
        gesture.control(Control::Discard, at + CONFIRM_WINDOW),
        [Action::KeepRecording, Action::AskCancel]
      );
      assert_eq!(
        gesture.control(
          Control::Discard,
          at + CONFIRM_WINDOW + Duration::from_secs(1)
        ),
        [Action::Cancel]
      );
      assert_eq!(gesture.claim(), Claim::Nothing);
    }
  }

  #[test]
  fn a_long_held_dictation_asks_before_escape_cancels_it() {
    let mut gesture = hold_only();
    gesture.handle(ALONE, START);
    after_deadline(&mut gesture);
    let long = START + LONG_DICTATION;
    assert_eq!(gesture.handle(Input::Escape, long), [Action::AskCancel]);
    assert_eq!(gesture.claim(), Claim::Held, "Escape stays claimed");
    assert_eq!(gesture.deadline(), Some(long + CONFIRM_WINDOW));
    assert_eq!(
      gesture.handle(Input::Escape, long + CONFIRM_WINDOW / 2),
      [Action::Cancel]
    );
    assert_eq!(gesture.handle(Input::Up, long + CONFIRM_WINDOW), []);
  }

  #[test]
  fn an_unconfirmed_cancel_lapses_and_the_dictation_goes_on() {
    let mut gesture = hold_only();
    gesture.handle(ALONE, START);
    after_deadline(&mut gesture);
    let long = START + LONG_DICTATION * 2;
    gesture.handle(Input::Escape, long);
    assert_eq!(after_deadline(&mut gesture), Some(Action::KeepRecording));
    assert_eq!(gesture.deadline(), None);
    assert_eq!(gesture.claim(), Claim::Held);
    // A late second Escape asks again; the release still transcribes.
    assert_eq!(
      gesture.handle(Input::Escape, long + CONFIRM_WINDOW * 2),
      [Action::AskCancel]
    );
    assert_eq!(
      gesture.handle(Input::Escape, long + CONFIRM_WINDOW * 4),
      [Action::KeepRecording, Action::AskCancel]
    );
    // Released as that ask lapses: it lapses first.
    assert_eq!(
      gesture.handle(Input::Up, long + CONFIRM_WINDOW * 5),
      [Action::KeepRecording, Action::Finish]
    );
  }

  #[test]
  fn a_long_locked_dictation_asks_with_the_key_up_counting_from_the_first_press() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    gesture.handle(ALONE, ms(200));
    gesture.handle(Input::Up, ms(300));
    // Recording began at the first press, not at the lock.
    assert_eq!(
      gesture.handle(Input::Escape, START + LONG_DICTATION),
      [Action::AskCancel]
    );
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(
      gesture.handle(Input::Escape, START + LONG_DICTATION + CONFIRM_WINDOW / 3),
      [Action::Cancel]
    );
    assert_eq!(gesture.claim(), Claim::Nothing);
    assert_eq!(gesture.handle(ALONE, ms(20_000)), [Action::Start]);
  }

  #[test]
  fn the_key_still_finishes_a_dictation_that_asks_to_cancel() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Space, ms(100));
    gesture.handle(Input::Up, ms(200));
    gesture.handle(Input::Escape, ms(30_000));
    assert_eq!(gesture.handle(ALONE, ms(31_000)), [Action::Finish]);
    assert_eq!(gesture.deadline(), None);
  }

  #[test]
  fn another_key_under_the_minimum_discards_and_the_rest_of_the_hold_is_ignored() {
    for other in [MODIFIER, TYPED] {
      let mut gesture = locking(HoldChoice::Fn);

      gesture.handle(ALONE, START);
      assert_eq!(
        gesture.handle(other, ms(100)),
        [Action::Discard],
        "{other:?}"
      );
      assert_eq!(gesture.handle(other, ms(200)), []);
      assert_eq!(gesture.handle(Input::Up, START + MINIMUM_HOLD * 3), []);
      assert_eq!(gesture.handle(ALONE, ms(5_000)), [Action::Start]);
    }
  }

  #[test]
  fn another_modifier_past_the_minimum_leaves_the_dictation_going() {
    for mode in KeyMode::OFFERED {
      let mut gesture = Gesture::new(*mode, HoldChoice::Fn);

      assert_eq!(gesture.handle(ALONE, START), [Action::Start]);
      assert_eq!(gesture.handle(MODIFIER, ms(5_000)), [Action::Confirm]);
      assert_eq!(gesture.claim(), Claim::Held);
      assert_eq!(gesture.handle(MODIFIER, ms(5_100)), [], "Shift released");
      assert_eq!(gesture.handle(Input::Up, ms(5_200)), [Action::Finish]);
    }
  }

  #[test]
  fn a_key_typed_past_the_minimum_discards_even_after_a_modifier() {
    let mut gesture = locking(HoldChoice::RightCommand);

    gesture.handle(ALONE, START);
    assert_eq!(
      gesture.handle(TYPED, ms(5_000)),
      [Action::Confirm, Action::Discard]
    );
    assert_eq!(gesture.handle(Input::Up, ms(5_100)), []);

    // Shift, then a letter: a shortcut typed on the key.
    gesture.handle(ALONE, ms(10_000));
    after_deadline(&mut gesture);
    assert_eq!(gesture.handle(MODIFIER, ms(15_000)), []);
    assert_eq!(gesture.handle(TYPED, ms(15_100)), [Action::Discard]);
    assert_eq!(gesture.claim(), Claim::Nothing);
    assert_eq!(gesture.handle(Input::Up, ms(15_200)), []);
  }

  #[test]
  fn a_press_with_another_modifier_down_never_records() {
    let mut gesture = locking(HoldChoice::Fn);

    assert_eq!(gesture.handle(CHORD, START), []);
    assert_eq!(gesture.handle(Input::Up, START + MINIMUM_HOLD * 3), []);
  }

  #[test]
  fn a_shortcut_on_the_key_while_locked_leaves_the_dictation_going() {
    let mut gesture = locking(HoldChoice::RightOption);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    gesture.handle(ALONE, ms(200));
    gesture.handle(Input::Up, ms(300));
    assert_eq!(gesture.handle(CHORD, ms(2_000)), []);
    assert_eq!(gesture.handle(TYPED, ms(2_050)), []);
    assert_eq!(gesture.handle(Input::Up, ms(2_100)), []);
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(gesture.handle(ALONE, ms(3_000)), [Action::Finish]);
  }

  #[test]
  fn a_dictation_that_ended_on_its_own_waits_for_the_key_to_come_up() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(ALONE, START);
    gesture.handle(Input::Up, ms(100));
    gesture.handle(ALONE, ms(200));
    gesture.handle(Input::Up, ms(300));
    assert_eq!(gesture.handle(Input::Ended, ms(600_000)), []);
    assert_eq!(gesture.claim(), Claim::Nothing);
    // The press meant to finish it starts the next one.
    assert_eq!(gesture.handle(ALONE, ms(601_000)), [Action::Start]);

    let mut held = hold_only();
    held.handle(ALONE, START);
    after_deadline(&mut held);
    assert_eq!(held.handle(Input::Ended, ms(600_000)), []);
    assert_eq!(held.handle(Input::Up, ms(600_100)), []);
  }

  #[test]
  fn repeats_and_stray_releases_do_nothing() {
    let mut gesture = hold_only();

    assert_eq!(gesture.handle(Input::Up, START), []);
    assert_eq!(gesture.handle(Input::Escape, START), []);
    gesture.handle(ALONE, START);
    assert_eq!(gesture.handle(ALONE, START), []);
  }

  #[test]
  fn the_first_offered_choice_is_the_default() {
    assert_eq!(HoldChoice::parse(None), HoldChoice::OFFERED[0]);
    assert_eq!(HoldChoice::parse(Some("unknown")), HoldChoice::OFFERED[0]);
    assert_eq!(
      HoldChoice::parse(Some("combination")),
      HoldChoice::Combination
    );
  }

  #[test]
  fn every_offered_choice_reads_back_from_its_stored_name() {
    for choice in HoldChoice::OFFERED {
      assert_eq!(HoldChoice::offered(choice.stored()), Some(*choice));
    }
    for mode in KeyMode::OFFERED {
      assert_eq!(KeyMode::parse(Some(mode.stored())), *mode);
    }
    assert_eq!(KeyMode::parse(None), KeyMode::HoldOrLock);
    assert_eq!(KeyMode::parse(Some("toggle")), KeyMode::HoldOrLock);
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn a_mac_defaults_to_right_command_and_offers_no_windows_key() {
    assert_eq!(HoldChoice::OFFERED[0], HoldChoice::RightCommand);
    assert_eq!(HoldChoice::offered("controlWindows"), None);
  }

  #[cfg(target_os = "windows")]
  #[test]
  fn windows_defaults_to_the_combination_and_offers_no_fn() {
    assert_eq!(HoldChoice::OFFERED[0], HoldChoice::Combination);
    assert_eq!(HoldChoice::offered("fn"), None);
  }

  #[test]
  fn a_character_typed_on_the_key_never_starts_recording() {
    for mode in KeyMode::OFFERED {
      let mut gesture = Gesture::new(*mode, HoldChoice::RightOption);
      assert_eq!(gesture.handle(ALONE, START), []);
      assert_eq!(gesture.claim(), Claim::Nothing);
      assert_eq!(gesture.handle(TYPED, ms(100)), []);
      assert_eq!(gesture.handle(Input::Up, START + MINIMUM_HOLD * 3), []);
      assert_eq!(gesture.deadline(), None);
    }
  }

  #[test]
  fn a_key_that_types_records_after_the_delay_and_confirms_on_time() {
    let mut gesture = hold_only_on(HoldChoice::RightOption);
    assert_eq!(gesture.handle(ALONE, START), []);
    assert_eq!(gesture.deadline(), Some(START + TYPING_DELAY));
    assert_eq!(after_deadline(&mut gesture), Some(Action::Start));
    assert_eq!(gesture.deadline(), Some(START + MINIMUM_HOLD));
    assert_eq!(after_deadline(&mut gesture), Some(Action::Confirm));
    assert_eq!(gesture.handle(Input::Up, ms(5_000)), [Action::Finish]);

    // A thread that wakes late still starts before it confirms.
    assert_eq!(gesture.handle(ALONE, ms(6_000)), []);
    assert_eq!(
      gesture.handle(Input::Up, ms(9_000)),
      [Action::Start, Action::Confirm, Action::Finish]
    );
  }

  #[test]
  fn two_quick_taps_start_and_lock_on_a_key_that_types() {
    let mut gesture = locking(HoldChoice::RightOption);
    assert_eq!(gesture.handle(ALONE, START), []);
    assert_eq!(gesture.handle(Input::Up, ms(80)), []);
    assert_eq!(
      gesture.handle(ALONE, ms(250)),
      [Action::Start, Action::Lock]
    );
    assert_eq!(gesture.handle(Input::Up, ms(330)), []);
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(gesture.handle(ALONE, ms(60_000)), [Action::Finish]);

    // One tap alone leaves nothing to discard.
    let mut once = locking(HoldChoice::RightOption);
    once.handle(ALONE, START);
    once.handle(Input::Up, ms(80));
    assert_eq!(once.deadline(), Some(ms(80) + DOUBLE_TAP));
    assert_eq!(after_deadline(&mut once), Some(Action::UnrecordedTap));
    assert_eq!(once.deadline(), None);
  }

  #[test]
  fn the_menu_starts_a_dictation_before_a_key_that_types_records() {
    let mut down = locking(HoldChoice::RightOption);
    down.handle(ALONE, START);
    assert_eq!(
      down.menu(MenuCommand::Start, ms(50)),
      [Action::Start, Action::Lock]
    );
    assert_eq!(down.handle(Input::Up, ms(100)), [], "its release keeps it");
    assert_eq!(down.handle(ALONE, ms(9_000)), [Action::Finish]);

    let mut stopped = locking(HoldChoice::RightOption);
    stopped.handle(ALONE, START);
    assert_eq!(stopped.menu(MenuCommand::Stop, ms(50)), []);
    assert_eq!(stopped.deadline(), None);
  }

  /// While it waits, the gesture claims no key, so Space could not lock.
  #[test]
  fn a_key_that_waits_never_locks_with_space() {
    for choice in CHOICES {
      assert!(
        record_delay(choice).is_zero()
          || choice.lock_gestures() == LockGestures::DoubleTap,
        "{choice:?}"
      );
    }
  }

  /// A seeded generator, so every run checks the same sequences.
  struct SplitMix(u64);

  impl SplitMix {
    fn next(&mut self) -> u64 {
      self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
      let mut z = self.0;
      z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
      z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
      z ^ (z >> 31)
    }

    fn below(&mut self, bound: u64) -> u64 {
      self.next() % bound
    }
  }

  const CHOICES: [HoldChoice; 6] = [
    HoldChoice::Fn,
    HoldChoice::RightOption,
    HoldChoice::RightCommand,
    HoldChoice::RightControl,
    HoldChoice::ControlWindows,
    HoldChoice::Combination,
  ];

  /// What the actions so far say about the dictation in progress.
  #[derive(Debug)]
  struct Dictation {
    /// The press that started it, before any delay.
    started: Duration,
    confirmed: bool,
    /// Down at the start and nothing but repeats since: a tap so far.
    only_the_key: bool,
    /// When the speaker was last asked to cancel again, until it lapsed.
    asked: Option<Duration>,
  }

  /// Checks one action against the invariants and records it.
  fn check(
    dictation: &mut Option<Dictation>,
    action: Action,
    now: Duration,
    pressed: Duration,
  ) {
    match (dictation.as_mut(), action) {
      (None, Action::Start) => {
        *dictation = Some(Dictation {
          started: pressed,
          confirmed: false,
          only_the_key: true,
          asked: None,
        });
      }
      (Some(_), Action::Start) => panic!("two dictations at once"),
      (None, Action::UnrecordedTap) => {}
      (Some(_), Action::UnrecordedTap) => panic!("a recording was started"),
      (Some(current), Action::SingleTap) => {
        assert!(!current.confirmed);
        *dictation = None;
      }
      (None, other) => panic!("{other:?} without a dictation"),
      (Some(current), Action::Confirm) => {
        assert!(!current.confirmed, "confirmed twice");
        assert!(
          now >= current.started + MINIMUM_HOLD,
          "confirmed before the minimum"
        );
        current.confirmed = true;
      }
      (Some(current), Action::Lock) => current.confirmed = true,
      (Some(current), Action::Pause | Action::Resume) => assert!(current.confirmed),
      (Some(current), Action::Finish) => {
        assert!(current.confirmed, "typed a dictation never confirmed");
        *dictation = None;
      }
      (Some(current), Action::AskCancel) => {
        assert!(current.confirmed, "asked to cancel a tap");
        assert!(now >= current.started + LONG_DICTATION, "asked too soon");
        current.asked = Some(now);
      }
      (Some(current), Action::KeepRecording) => {
        let Some(asked) = current.asked.take() else {
          panic!("kept recording with no ask");
        };
        assert!(now >= asked + CONFIRM_WINDOW, "an ask lapsed early");
      }
      (Some(current), Action::Cancel) => {
        // A long dictation is never lost to one cancel.
        assert!(
          now < current.started + LONG_DICTATION
            || current
              .asked
              .is_some_and(|asked| now < asked + CONFIRM_WINDOW),
          "one cancel discarded a long dictation"
        );
        *dictation = None;
      }
      (Some(_), Action::Discard) => *dictation = None,
    }
  }

  /// Random inputs at random intervals, as any listener could report them,
  /// then a way out: whatever happened, the key comes up, time passes and
  /// Escape is pressed twice. Never two dictations at once, every one ends
  /// in exactly one of finish, cancel or discard, a tap shorter than the
  /// minimum never types, a key typed on the key down discards while a
  /// modifier past the minimum does not, a long dictation is cancelled only
  /// by a second Escape within the window, and Escape is claimed only
  /// during a dictation.
  #[test]
  fn random_inputs_keep_one_dictation_at_a_time_and_end_each_once() {
    let mut random = SplitMix(0x5EED_D1C7_A710_0001);
    for _sequence in 0..2_000 {
      let mode = KeyMode::OFFERED[random.below(2) as usize];
      let choice = CHOICES[random.below(CHOICES.len() as u64) as usize];
      let mut gesture = Gesture::new(mode, choice);
      let mut dictation: Option<Dictation> = None;
      let mut now = START;
      let mut key_down = false;
      let mut pressed = START;
      for _step in 0..40 {
        now += Duration::from_millis(random.below(700));
        while let Some(action) = gesture.elapse(now) {
          check(&mut dictation, action, now, pressed);
        }
        let input = match random.below(7) {
          0 | 1 => Input::Down {
            others_held: random.below(4) == 0,
          },
          2 | 3 => Input::Up,
          4 if random.below(2) == 0 => MODIFIER,
          4 => TYPED,
          5 => Input::Escape,
          _ if random.below(2) == 0 => Input::Space,
          _ => Input::Ended,
        };
        let pressed_alone = input == ALONE && !key_down;
        if pressed_alone {
          pressed = now;
        }
        let was_tap = dictation
          .as_ref()
          .is_some_and(|current| current.only_the_key && !current.confirmed);
        let before = dictation.as_ref().map(|current| current.started);
        let claim = gesture.claim();
        let actions = gesture.handle(input, now);
        for action in &actions {
          check(&mut dictation, *action, now, pressed);
        }
        // A key typed on the key down discards; past the minimum, another
        // modifier alone leaves the dictation going.
        match (claim, input) {
          (Claim::Pressed | Claim::Held, TYPED) => {
            assert_eq!(actions, [Action::Discard], "a typed key on {gesture:?}");
          }
          (Claim::Held, MODIFIER) => {
            assert_eq!(actions, [], "a late modifier on {gesture:?}");
          }
          _ => {}
        }
        if let Some(current) = dictation.as_mut()
          && Some(current.started) == before
          && !matches!(input, Input::Down { .. })
        {
          current.only_the_key = false;
        }
        if input == Input::Up
          && was_tap
          && before.is_some_and(|started| now < started + MINIMUM_HOLD)
        {
          assert!(
            !actions.contains(&Action::Finish),
            "a tap shorter than the minimum typed"
          );
        }
        // With the key up, a press alone always starts, locks or finishes. A
        // key that types may instead wait out its delay.
        let waits = !record_delay(choice).is_zero()
          && gesture.state == State::Waiting { since: now };
        assert!(
          !pressed_alone || !actions.is_empty() || waits,
          "a press alone did nothing in {gesture:?}"
        );
        if matches!(input, Input::Down { .. }) {
          key_down = true;
        } else if input == Input::Up {
          key_down = false;
        }
        if dictation.is_none() {
          assert!(
            matches!(gesture.claim(), Claim::Nothing),
            "claimed keys with no dictation: {gesture:?}"
          );
        }
        if input == Input::Ended {
          // The engine ended it: the gesture forgets it without an action.
          dictation = None;
          assert_eq!(gesture.claim(), Claim::Nothing);
        }
      }
      for action in gesture.handle(Input::Up, now) {
        check(&mut dictation, action, now, pressed);
      }
      now += Duration::from_secs(5);
      while let Some(action) = gesture.elapse(now) {
        check(&mut dictation, action, now, pressed);
      }
      for _confirm in 0..2 {
        for action in gesture.handle(Input::Escape, now) {
          check(&mut dictation, action, now, pressed);
        }
      }
      assert!(dictation.is_none(), "a dictation never ended: {gesture:?}");
      assert_eq!(gesture.deadline(), None);
    }
  }

  fn menu_started(mode: KeyMode) -> Gesture {
    let mut gesture = Gesture::new(mode, HoldChoice::Fn);
    assert_eq!(
      gesture.menu(MenuCommand::Start, START),
      [Action::Start, Action::Lock]
    );
    gesture
  }

  #[test]
  fn the_menu_starts_a_hands_free_dictation_the_key_finishes() {
    for mode in KeyMode::OFFERED {
      let mut gesture = menu_started(*mode);
      assert_eq!(gesture.claim(), Claim::Locked);
      assert_eq!(
        gesture.deadline(),
        None,
        "hands-free waits as long as it takes"
      );
      assert_eq!(gesture.handle(ALONE, ms(60_000)), [Action::Finish]);
      // The rest of the finishing press does nothing.
      assert_eq!(gesture.handle(Input::Up, ms(60_100)), []);
      assert_eq!(gesture.handle(ALONE, ms(61_000)), [Action::Start]);
    }
  }

  #[test]
  fn escape_ends_a_menu_dictation_and_asks_first_when_it_is_long() {
    let mut short = menu_started(KeyMode::HoldOrLock);
    assert_eq!(short.handle(Input::Escape, ms(2_000)), [Action::Cancel]);
    assert_eq!(short.claim(), Claim::Nothing);

    let mut long = menu_started(KeyMode::HoldOrLock);
    assert_eq!(
      long.handle(Input::Escape, START + LONG_DICTATION),
      [Action::AskCancel]
    );
    assert_eq!(
      long.handle(Input::Escape, START + LONG_DICTATION + CONFIRM_WINDOW / 3),
      [Action::Cancel]
    );
  }

  #[test]
  fn the_menu_stops_or_cancels_its_dictation_at_once() {
    let mut stopped = menu_started(KeyMode::HoldOrLock);
    assert_eq!(
      stopped.menu(MenuCommand::Stop, ms(30_000)),
      [Action::Finish]
    );
    assert_eq!(stopped.claim(), Claim::Nothing);
    assert_eq!(stopped.menu(MenuCommand::Stop, ms(30_100)), []);
    assert_eq!(stopped.handle(ALONE, ms(31_000)), [Action::Start]);

    // A cancel chosen from the menu is never a stray key, even on a long one.
    let mut cancelled = menu_started(KeyMode::HoldOrLock);
    assert_eq!(
      cancelled.menu(MenuCommand::Cancel, START + LONG_DICTATION * 2),
      [Action::Cancel]
    );
    assert_eq!(cancelled.menu(MenuCommand::Cancel, ms(30_100)), []);
  }

  #[test]
  fn a_dictation_the_engine_ended_lets_the_menu_start_the_next() {
    let mut gesture = menu_started(KeyMode::HoldOrLock);
    assert_eq!(gesture.handle(Input::Ended, ms(5_000)), []);
    assert_eq!(gesture.claim(), Claim::Nothing);
    assert_eq!(
      gesture.menu(MenuCommand::Start, ms(6_000)),
      [Action::Start, Action::Lock]
    );
  }

  #[test]
  fn the_menu_leaves_a_recording_in_progress_alone() {
    let mut pressed = locking(HoldChoice::Fn);
    pressed.handle(ALONE, START);
    let mut held = pressed;
    after_deadline(&mut held);
    let mut tap = pressed;
    tap.handle(Input::Up, ms(100));
    let locked = menu_started(KeyMode::HoldOrLock);
    for gesture in [pressed, held, tap, locked] {
      let mut started = gesture;
      assert_eq!(started.menu(MenuCommand::Start, ms(200)), [], "{gesture:?}");
      assert_eq!(started, gesture);
    }
  }

  #[test]
  fn the_menu_ends_a_held_dictation_and_drops_a_tap() {
    let mut held = locking(HoldChoice::Fn);
    held.handle(ALONE, START);
    after_deadline(&mut held);
    assert_eq!(held.menu(MenuCommand::Stop, ms(2_000)), [Action::Finish]);
    // The key is still down: its release does nothing.
    assert_eq!(held.handle(Input::Up, ms(2_100)), []);

    let mut pressed = locking(HoldChoice::Fn);
    pressed.handle(ALONE, START);
    assert_eq!(pressed.menu(MenuCommand::Stop, ms(100)), [Action::Discard]);
    assert_eq!(pressed.handle(Input::Up, ms(150)), []);

    let mut tap = locking(HoldChoice::Fn);
    tap.handle(ALONE, START);
    tap.handle(Input::Up, ms(100));
    assert_eq!(tap.menu(MenuCommand::Cancel, ms(150)), [Action::Discard]);
    assert_eq!(tap.handle(ALONE, ms(200)), [Action::Start]);
  }

  #[test]
  fn a_menu_start_during_an_ignored_press_goes_on_past_its_release() {
    let mut gesture = locking(HoldChoice::Fn);
    gesture.handle(CHORD, START);
    assert_eq!(
      gesture.menu(MenuCommand::Start, ms(100)),
      [Action::Start, Action::Lock]
    );
    assert_eq!(gesture.handle(Input::Up, ms(200)), []);
    assert_eq!(gesture.claim(), Claim::Locked);
    assert_eq!(gesture.handle(ALONE, ms(5_000)), [Action::Finish]);
  }

  /// Random keys and menu commands: still one dictation at a time, each
  /// ended once, and a menu start always leaves one recording hands-free.
  #[test]
  fn random_keys_and_menu_commands_keep_one_dictation_at_a_time() {
    let mut random = SplitMix(0x5EED_D1C7_A710_0002);
    for _sequence in 0..2_000 {
      let mode = KeyMode::OFFERED[random.below(2) as usize];
      let choice = CHOICES[random.below(CHOICES.len() as u64) as usize];
      let mut gesture = Gesture::new(mode, choice);
      let mut dictation: Option<Dictation> = None;
      let mut now = START;
      let mut key_down = false;
      let mut pressed = START;
      for _step in 0..40 {
        now += Duration::from_millis(random.below(700));
        while let Some(action) = gesture.elapse(now) {
          check(&mut dictation, action, now, pressed);
        }
        let command = match random.below(9) {
          0 | 1 => Some(MenuCommand::Start),
          2 => Some(MenuCommand::Stop),
          3 => Some(MenuCommand::Cancel),
          _ => None,
        };
        let Some(command) = command else {
          let input = match random.below(5) {
            0 | 1 => Input::Down {
              others_held: random.below(4) == 0,
            },
            2 | 3 => Input::Up,
            _ => Input::Escape,
          };
          match input {
            Input::Down { .. } => {
              if !key_down {
                pressed = now;
              }
              key_down = true;
            }
            Input::Up => key_down = false,
            _ => {}
          }
          for action in gesture.handle(input, now) {
            check(&mut dictation, action, now, pressed);
          }
          continue;
        };
        let was_recording = dictation.is_some();
        for action in gesture.menu(command, now) {
          match (command, action) {
            // Chosen from the menu, a cancel never asks first.
            (MenuCommand::Cancel, Action::Cancel) => {
              assert!(dictation.take().is_some(), "cancelled nothing");
            }
            (_, action) => check(&mut dictation, action, now, now),
          }
        }
        match command {
          MenuCommand::Start => {
            assert!(dictation.is_some(), "a menu start left nothing recording");
            if !was_recording {
              assert_eq!(gesture.claim(), Claim::Locked);
            }
          }
          MenuCommand::Stop | MenuCommand::Cancel => {
            assert!(dictation.is_none(), "the menu left a dictation going");
            assert_eq!(gesture.claim(), Claim::Nothing);
          }
        }
      }
    }
  }
}
