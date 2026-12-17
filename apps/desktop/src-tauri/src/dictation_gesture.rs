//! Runs the dictation key's [`Gesture`] on a thread of its own. Listeners
//! hand it what the key did, stamped as it happened; the thread wakes at the
//! gesture's deadline (the minimum hold, a tap's wait for a second press),
//! sends the engine what each dictation does, and takes the other keys a
//! dictation claims: Escape to cancel, Space to lock. The tray menu reports
//! here too, so a dictation it starts is one the key and Escape know.
//!
//! The Windows hook for a chosen hold key sees Escape itself and is told to
//! keep it. Everywhere else (every key on a Mac, whose listener sees
//! modifier changes only, and the combination) the claimed keys are global
//! shortcuts, registered only while a dictation claims them: the keyboard is
//! never watched for them otherwise, and a claimed key never reaches the app
//! in front.

use std::{
  sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError, Sender},
  },
  thread,
  time::Instant,
};

use tauri::AppHandle;
use tauri_plugin_global_shortcut::{
  Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

use crate::dictation_hold_key::{
  Action, Claim, Gesture, HoldChoice, Input, MenuCommand,
};

/// Tells one dictation from the next, across listeners too, so the end of
/// one never reaches the gesture of another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DictationId(u64);

impl DictationId {
  fn next() -> Self {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    Self(NEXT.fetch_add(1, Ordering::Relaxed))
  }

  #[cfg(test)]
  pub const fn for_tests(id: u64) -> Self {
    Self(id)
  }
}

enum Event {
  Key(Input, Instant),
  Menu(MenuCommand, Instant),
  /// The engine ended this dictation without the key.
  Ended(DictationId),
  Stop,
}

/// Where listeners and the engine report to a gesture thread. A report to a
/// thread that stopped is dropped: its listener is being replaced.
#[derive(Clone)]
pub struct GestureInputs(Sender<Event>);

impl GestureInputs {
  /// What the key did, now.
  pub fn key(&self, input: Input) {
    self.send(Event::Key(input, Instant::now()));
  }

  /// What the tray menu asked, now.
  pub fn menu(&self, command: MenuCommand) {
    self.send(Event::Menu(command, Instant::now()));
  }

  /// The engine ended dictation `id` itself.
  pub fn ended(&self, id: DictationId) {
    self.send(Event::Ended(id));
  }

  fn send(&self, event: Event) {
    if self.0.send(event).is_err() {
      tracing::debug!("dictation gesture already stopped");
    }
  }
}

/// The gesture thread runs while this lives; dropping it stops the thread,
/// which gives up the keys it claimed.
pub struct GestureDriver {
  inputs: GestureInputs,
}

impl GestureDriver {
  pub fn inputs(&self) -> GestureInputs {
    self.inputs.clone()
  }
}

impl Drop for GestureDriver {
  fn drop(&mut self) {
    self.inputs.send(Event::Stop);
  }
}

/// How a gesture takes the keys it claims.
pub enum Claimer {
  /// The Windows hook for a chosen hold key, told whether Escape is taken.
  #[cfg(target_os = "windows")]
  Hook(stella_desktop_macos::EscapeClaim),
  /// Global shortcuts registered while claimed.
  Shortcuts {
    app: AppHandle,
    choice: HoldChoice,
    registered: Vec<Shortcut>,
    /// Told of each press the shortcuts take, for a listener that counts
    /// key presses and must not read these as keys typed on the hold key.
    count_press: Option<PressCounter>,
  },
}

/// Counts one press a claimed shortcut took.
pub type PressCounter = Arc<dyn Fn() + Send + Sync>;

impl Claimer {
  pub const fn shortcuts(app: AppHandle, choice: HoldChoice) -> Self {
    Self::Shortcuts {
      app,
      choice,
      registered: Vec::new(),
      count_press: None,
    }
  }

  /// Shortcuts that tell `count_press` of each press they take.
  #[cfg(target_os = "macos")]
  pub fn counted_shortcuts(
    app: AppHandle,
    choice: HoldChoice,
    count_press: PressCounter,
  ) -> Self {
    Self::Shortcuts {
      app,
      choice,
      registered: Vec::new(),
      count_press: Some(count_press),
    }
  }

  fn apply(&mut self, gesture: &Gesture, inputs: &GestureInputs) {
    match self {
      #[cfg(target_os = "windows")]
      Self::Hook(escape) => escape.set(match gesture.claim() {
        Claim::Held | Claim::Locked => stella_desktop_macos::Escape::Take,
        Claim::Nothing | Claim::Pressed => stella_desktop_macos::Escape::PassOn,
      }),
      Self::Shortcuts {
        app,
        choice,
        registered,
        count_press,
      } => {
        let wanted = claimed_shortcuts(*choice, gesture);
        reregister(app, registered, &wanted, inputs, count_press.as_ref());
      }
    }
  }

  fn release(&mut self, inputs: &GestureInputs) {
    match self {
      #[cfg(target_os = "windows")]
      Self::Hook(escape) => escape.set(stella_desktop_macos::Escape::PassOn),
      Self::Shortcuts {
        app, registered, ..
      } => reregister(app, registered, &[], inputs, None),
    }
  }
}

/// Brings the registered shortcuts in line with `wanted`. One another app
/// already holds is left out: that key then reaches the app as usual.
fn reregister(
  app: &AppHandle,
  registered: &mut Vec<Shortcut>,
  wanted: &[(Shortcut, Input)],
  inputs: &GestureInputs,
  count_press: Option<&PressCounter>,
) {
  registered.retain(|shortcut| {
    if wanted.iter().any(|(kept, _)| kept == shortcut) {
      return true;
    }
    if let Err(error) = app.global_shortcut().unregister(*shortcut) {
      tracing::warn!(%error, "dictation key shortcut could not be released");
    }
    false
  });
  for (shortcut, input) in wanted {
    if registered.contains(shortcut) {
      continue;
    }
    let reported = inputs.clone();
    let input = *input;
    let counted = count_press.cloned();
    let handler =
      move |_app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent| {
        if event.state == ShortcutState::Pressed {
          if let Some(count) = &counted {
            count();
          }
          reported.key(input);
        }
      };
    match app.global_shortcut().on_shortcut(*shortcut, handler) {
      Ok(()) => registered.push(*shortcut),
      Err(error) => tracing::info!(%error, "dictation key shortcut is taken"),
    }
  }
}

/// The modifiers the hold key itself holds down, so Escape pressed during
/// the hold arrives with them.
const fn held_modifiers(choice: HoldChoice) -> Option<Modifiers> {
  match choice {
    HoldChoice::Fn => None,
    HoldChoice::RightOption => Some(Modifiers::ALT),
    HoldChoice::RightCommand => Some(Modifiers::SUPER),
    HoldChoice::RightControl => Some(Modifiers::CONTROL),
    HoldChoice::ControlWindows => Some(Modifiers::CONTROL.union(Modifiers::SUPER)),
    HoldChoice::Combination => Some(Modifiers::CONTROL.union(Modifiers::ALT)),
  }
}

/// The global shortcuts that take the keys `gesture` claims on `choice`,
/// each with the input it reports.
fn claimed_shortcuts(choice: HoldChoice, gesture: &Gesture) -> Vec<(Shortcut, Input)> {
  let space = (Shortcut::new(None, Code::Space), Input::Space);
  let escape_held = (
    Shortcut::new(held_modifiers(choice), Code::Escape),
    Input::Escape,
  );
  match gesture.claim() {
    Claim::Nothing => Vec::new(),
    Claim::Pressed if gesture.space_locks() => vec![space],
    Claim::Pressed => Vec::new(),
    Claim::Held if gesture.space_locks() => vec![escape_held, space],
    Claim::Held => vec![escape_held],
    Claim::Locked => vec![(Shortcut::new(None, Code::Escape), Input::Escape)],
  }
}

/// A gesture's inputs before its thread starts, so a listener can report to
/// it before the claimer it needs exists: what it reports meanwhile waits.
pub struct PendingGesture {
  inputs: GestureInputs,
  events: Receiver<Event>,
}

pub fn prepare() -> PendingGesture {
  let (sender, events) = mpsc::channel();
  PendingGesture {
    inputs: GestureInputs(sender),
    events,
  }
}

impl PendingGesture {
  pub fn inputs(&self) -> GestureInputs {
    self.inputs.clone()
  }

  /// Starts the thread for `gesture`. `send` hands the engine each action
  /// with its dictation; `claimer` takes the keys the gesture claims.
  pub fn start(
    self,
    gesture: Gesture,
    send: impl Fn(DictationId, Action) + Send + 'static,
    claimer: Claimer,
  ) -> Option<GestureDriver> {
    let Self { inputs, events } = self;
    let thread_inputs = inputs.clone();
    match thread::Builder::new()
      .name("dictation-gesture".to_string())
      .spawn(move || run(gesture, &events, &send, claimer, &thread_inputs))
    {
      Ok(_) => Some(GestureDriver { inputs }),
      Err(error) => {
        tracing::warn!(%error, "dictation gesture thread failed to start");
        None
      }
    }
  }
}

fn run(
  mut gesture: Gesture,
  events: &Receiver<Event>,
  send: &dyn Fn(DictationId, Action),
  mut claimer: Claimer,
  inputs: &GestureInputs,
) {
  let started = Instant::now();
  let mut current = None;
  let mut claimed = Claim::Nothing;
  loop {
    let event = match gesture.deadline() {
      Some(deadline) => events.recv_timeout(deadline.saturating_sub(started.elapsed())),
      None => events.recv().map_err(RecvTimeoutError::from),
    };
    let actions = match event {
      Ok(Event::Key(input, at)) => {
        gesture.handle(input, at.saturating_duration_since(started))
      }
      Ok(Event::Menu(command, at)) => {
        gesture.menu(command, at.saturating_duration_since(started))
      }
      Ok(Event::Ended(id)) if current == Some(id) => {
        current = None;
        gesture.handle(Input::Ended, started.elapsed())
      }
      Ok(Event::Ended(_)) => Vec::new(),
      Err(RecvTimeoutError::Timeout) => {
        gesture.elapse(started.elapsed()).into_iter().collect()
      }
      Ok(Event::Stop) | Err(RecvTimeoutError::Disconnected) => break,
    };
    for action in actions {
      if action == Action::Start {
        current = Some(DictationId::next());
      }
      if let Some(id) = current {
        send(id, action);
      }
      if action.ends() {
        current = None;
      }
    }
    if gesture.claim() != claimed {
      claimed = gesture.claim();
      claimer.apply(&gesture, inputs);
    }
  }
  claimer.release(inputs);
}

#[cfg(test)]
mod tests {
  use std::time::Duration;

  use super::*;
  use crate::dictation_hold_key::{KeyMode, MINIMUM_HOLD};

  const ALONE: Input = Input::Down { others_held: false };

  fn shortcuts(
    choice: HoldChoice,
    gesture: &Gesture,
  ) -> Vec<(Option<Modifiers>, Code)> {
    claimed_shortcuts(choice, gesture)
      .into_iter()
      .map(|(shortcut, _)| {
        (
          Some(shortcut.mods).filter(|mods| !mods.is_empty()),
          shortcut.key,
        )
      })
      .collect()
  }

  #[test]
  fn no_shortcut_is_held_outside_a_dictation() {
    for choice in HoldChoice::OFFERED {
      for mode in KeyMode::OFFERED {
        assert!(claimed_shortcuts(*choice, &Gesture::new(*mode, *choice)).is_empty());
      }
    }
  }

  #[test]
  fn fn_takes_space_while_down_and_escape_once_held() {
    let mut gesture = Gesture::new(KeyMode::HoldOrLock, HoldChoice::Fn);
    let at = Duration::from_secs(1);
    gesture.handle(ALONE, at);
    assert_eq!(shortcuts(HoldChoice::Fn, &gesture), [(None, Code::Space)]);
    gesture.elapse(at + MINIMUM_HOLD);
    assert_eq!(
      shortcuts(HoldChoice::Fn, &gesture),
      [(None, Code::Escape), (None, Code::Space)]
    );
  }

  #[test]
  fn escape_during_a_hold_comes_with_the_hold_keys_modifiers() {
    let mut gesture = Gesture::new(KeyMode::HoldOrLock, HoldChoice::RightOption);
    let at = Duration::from_secs(1);
    gesture.handle(ALONE, at);
    assert!(shortcuts(HoldChoice::RightOption, &gesture).is_empty());
    // Recording starts after the key's delay, then the hold is confirmed.
    while gesture.elapse(at + MINIMUM_HOLD).is_some() {}
    assert_eq!(
      shortcuts(HoldChoice::RightOption, &gesture),
      [(Some(Modifiers::ALT), Code::Escape)]
    );
  }

  #[test]
  fn a_locked_dictation_takes_plain_escape_only() {
    let mut gesture = Gesture::new(KeyMode::HoldOrLock, HoldChoice::Combination);
    let at = Duration::from_secs(1);
    gesture.handle(ALONE, at);
    gesture.handle(Input::Up, at + Duration::from_millis(100));
    gesture.handle(ALONE, at + Duration::from_millis(200));
    assert_eq!(
      shortcuts(HoldChoice::Combination, &gesture),
      [(None, Code::Escape)]
    );
  }

  #[test]
  fn each_dictation_is_told_apart() {
    assert_ne!(DictationId::next(), DictationId::next());
  }
}
