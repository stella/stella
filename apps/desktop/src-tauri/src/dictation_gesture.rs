//! Runs the dictation key's [`Gesture`] on a thread of its own. Listeners
//! hand it what the key did, stamped as it happened; the thread wakes at the
//! gesture's deadline (the minimum hold, a tap's wait for a second press),
//! sends the engine what each dictation does, and takes the other keys a
//! dictation claims: Escape to cancel, Space to lock. The tray menu reports
//! here too, so a dictation it starts is one the key and Escape know. While
//! a finished dictation is cleaned up, Escape is taken the same way, to skip
//! that (`dictation_cleanup_skip`).
//!
//! The Windows hook for a chosen hold key sees Escape itself and is told to
//! keep it. Everywhere else (every key on a Mac, whose listener sees
//! modifier changes only, and the combination) the claimed keys are global
//! shortcuts, registered only while a dictation or its cleanup claims them:
//! the keyboard is never watched for them otherwise, and a claimed key never
//! reaches the app in front. Another app may hold a shortcut already, so this
//! thread also says whether Escape is really taken for cleanup.

use std::{
  sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
    mpsc::{self, Receiver, RecvTimeoutError, Sender},
  },
  thread,
  time::{Duration, Instant},
};

use tauri::AppHandle;
use tauri_plugin_global_shortcut::{
  Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};
use tokio::sync::oneshot;

use crate::{
  dictation_ai::Binding,
  dictation_cleanup_skip::{CleanupEscape, Skip, SkipKey, SkipKeyReport, Skipped},
  dictation_hold_key::{
    Action, Claim, Control, Gesture, HoldChoice, Input, MenuCommand,
  },
  dictation_preview,
};

/// Tells one dictation from the next, across listeners too, so the end of
/// one never reaches the gesture of another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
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
  Key(Input, Instant, Option<Binding>, Option<u64>),
  Menu(MenuCommand, Instant, Option<Binding>),
  Control(DictationId, Control, Instant),
  /// The engine ended this dictation without the key.
  Ended(DictationId),
  /// A dictation is cleaned up from now on: Escape skips that.
  CleanupBegan(Skip, SkipKeyReport),
  CleanupEnded(Instant),
  /// Whether the hold key's listener hears the keyboard.
  #[cfg(target_os = "windows")]
  Listening(bool),
  Stop,
}

/// Where listeners and the engine report to a gesture thread. A report to a
/// thread that stopped is dropped: its listener is being replaced.
#[derive(Clone)]
pub struct GestureInputs {
  sender: Sender<Event>,
  binding: Arc<dyn Fn() -> Option<Binding> + Send + Sync>,
  idle: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl GestureInputs {
  /// What the key did, now.
  pub fn key(&self, input: Input) {
    let at = Instant::now();
    // Sample on the listener, before either queue can outlive a busy engine.
    let pointer = (matches!(input, Input::Down { others_held: false })
      && (self.idle)())
    .then(dictation_preview::pointer_at_press);
    let account = if matches!(input, Input::Down { .. }) {
      (self.binding)()
    } else {
      None
    };
    self.send(Event::Key(input, at, account, pointer));
  }

  /// Bind at the click, before waiting for the tray menu to close.
  /// The gesture clock still starts when recording can begin.
  pub fn menu_action(self, command: MenuCommand) -> impl FnOnce() {
    let account = if command == MenuCommand::Start {
      (self.binding)()
    } else {
      None
    };
    move || self.send(Event::Menu(command, Instant::now(), account))
  }

  pub fn control(&self, id: DictationId, action: Control) {
    self.send(Event::Control(id, action, Instant::now()));
  }

  /// The engine ended dictation `id` itself.
  pub fn ended(&self, id: DictationId) {
    self.send(Event::Ended(id));
  }

  /// Whether the hold key's listener hears the keyboard now.
  #[cfg(target_os = "windows")]
  pub fn listening(&self, listening: bool) {
    self.send(Event::Listening(listening));
  }

  /// Escape is cleanup's from now until the claim is dropped; the receiver
  /// hears the press that skips it, and `report` whether Escape is taken.
  pub fn claim_for_cleanup(self, report: SkipKeyReport) -> (CleanupClaim, Skipped) {
    let (skip, skipped) = oneshot::channel();
    self.send(Event::CleanupBegan(skip, report));
    (CleanupClaim { inputs: self }, skipped)
  }

  fn send(&self, event: Event) {
    if self.sender.send(event).is_err() {
      tracing::debug!("dictation gesture already stopped");
    }
  }
}

/// Escape is taken for cleanup while this lives. Dropping it gives Escape
/// up, so it is given up however cleanup ends, a panic included.
pub struct CleanupClaim {
  inputs: GestureInputs,
}

impl Drop for CleanupClaim {
  fn drop(&mut self) {
    self.inputs.send(Event::CleanupEnded(Instant::now()));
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
  Hook {
    escape: stella_desktop_macos::EscapeClaim,
    /// Whether Windows installed the hook: without it nothing is taken.
    listening: bool,
  },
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
  #[cfg(target_os = "windows")]
  pub const fn hook(escape: stella_desktop_macos::EscapeClaim) -> Self {
    Self::Hook {
      escape,
      listening: false,
    }
  }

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

  fn apply(
    &mut self,
    gesture: &Gesture,
    cleanup: &CleanupEscape,
    inputs: &GestureInputs,
  ) {
    match self {
      #[cfg(target_os = "windows")]
      Self::Hook { escape, .. } => {
        escape.set(if claims_escape(gesture) || cleanup.claims() {
          stella_desktop_macos::Escape::Take
        } else {
          stella_desktop_macos::Escape::PassOn
        });
      }
      Self::Shortcuts {
        app,
        choice,
        registered,
        count_press,
      } => {
        let wanted = claimed_shortcuts(*choice, gesture, cleanup);
        reregister(app, registered, &wanted, inputs, count_press.as_ref());
      }
    }
  }

  fn release(&mut self, inputs: &GestureInputs) {
    match self {
      #[cfg(target_os = "windows")]
      Self::Hook { escape, .. } => {
        escape.set(stella_desktop_macos::Escape::PassOn);
      }
      Self::Shortcuts {
        app, registered, ..
      } => reregister(app, registered, &[], inputs, None),
    }
  }

  /// Whether the hold key's listener hears the keyboard, which the Windows
  /// hook needs to take a key. Shortcuts do without it.
  #[cfg(target_os = "windows")]
  const fn set_listening(&mut self, now: bool) {
    match self {
      Self::Hook { listening, .. } => *listening = now,
      Self::Shortcuts { .. } => {}
    }
  }

  /// Whether the Escape a running cleanup claims is really taken.
  fn skip_key(&self) -> SkipKey {
    match self {
      #[cfg(target_os = "windows")]
      Self::Hook { listening, .. } => {
        if *listening {
          SkipKey::Taken
        } else {
          SkipKey::NotTaken
        }
      }
      Self::Shortcuts { registered, .. } => registered_skip_key(registered),
    }
  }
}

/// The panel names Escape alone, so that is the one that counts.
fn registered_skip_key(registered: &[Shortcut]) -> SkipKey {
  if registered.contains(&Shortcut::new(None, Code::Escape)) {
    SkipKey::Taken
  } else {
    SkipKey::NotTaken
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

/// Whether the dictation in progress takes Escape.
const fn claims_escape(gesture: &Gesture) -> bool {
  match gesture.claim() {
    Claim::Held | Claim::Locked => true,
    Claim::Nothing | Claim::Pressed => false,
  }
}

/// The global shortcuts that take the keys `gesture` and `cleanup` claim on
/// `choice`, each once, with the input it reports.
fn claimed_shortcuts(
  choice: HoldChoice,
  gesture: &Gesture,
  cleanup: &CleanupEscape,
) -> Vec<(Shortcut, Input)> {
  let escape = (Shortcut::new(None, Code::Escape), Input::Escape);
  let space = (Shortcut::new(None, Code::Space), Input::Space);
  let escape_held = (
    Shortcut::new(held_modifiers(choice), Code::Escape),
    Input::Escape,
  );
  let mut claimed = match gesture.claim() {
    Claim::Nothing => Vec::new(),
    Claim::Pressed if gesture.space_locks() => vec![space],
    Claim::Pressed => Vec::new(),
    Claim::Held if gesture.space_locks() => vec![escape_held, space],
    Claim::Held => vec![escape_held],
    Claim::Locked => vec![escape],
  };
  // The hold key may still be down, or down again, so Escape skips cleanup
  // with its modifiers too.
  if cleanup.claims() {
    for taken in [escape, escape_held] {
      if !claimed.contains(&taken) {
        claimed.push(taken);
      }
    }
  }
  claimed
}

/// One key at `now`: the actions, in order. The deadlines it comes after lapse
/// first, though their timeout may not have been handled yet, so an Escape
/// goes to whoever claims it at `now`.
fn handle_key(
  gesture: &mut Gesture,
  cleanup: &mut CleanupEscape,
  input: Input,
  now: Duration,
) -> Vec<Action> {
  cleanup.elapse(now);
  let mut actions = gesture.elapse_all(now);
  if input != Input::Escape || !cleanup.press(claims_escape(gesture)) {
    actions.extend(gesture.handle(input, now));
  }
  actions
}

/// A menu start before the hold deadline begins a new recording. At or
/// after the deadline, Gesture::menu emits the key's delayed Start first.
fn handle_menu(
  gesture: &mut Gesture,
  command: MenuCommand,
  now: Duration,
  pressed: &mut Option<Binding>,
  account: Option<Binding>,
) -> Vec<Action> {
  let key_starts =
    gesture.waiting_to_record() && gesture.deadline().is_some_and(|at| at <= now);
  if command == MenuCommand::Start && !key_starts {
    *pressed = account;
  }
  gesture.menu(command, now)
}

/// A gesture's inputs before its thread starts, so a listener can report to
/// it before the claimer it needs exists: what it reports meanwhile waits.
pub struct PendingGesture {
  inputs: GestureInputs,
  events: Receiver<Event>,
}

pub fn prepare(
  idle: impl Fn() -> bool + Send + Sync + 'static,
  binding: impl Fn() -> Option<Binding> + Send + Sync + 'static,
) -> PendingGesture {
  let (sender, events) = mpsc::channel();
  PendingGesture {
    inputs: GestureInputs {
      sender,
      binding: Arc::new(binding),
      idle: Arc::new(idle),
    },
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
    app: AppHandle,
    gesture: Gesture,
    send: impl Fn(DictationId, Action, Option<Binding>) + Send + 'static,
    claimer: Claimer,
  ) -> Option<GestureDriver> {
    let Self { inputs, events } = self;
    let thread_inputs = inputs.clone();
    match thread::Builder::new()
      .name("dictation-gesture".to_string())
      .spawn(move || run(&app, gesture, &events, &send, claimer, &thread_inputs))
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
  app: &AppHandle,
  mut gesture: Gesture,
  events: &Receiver<Event>,
  send: &dyn Fn(DictationId, Action, Option<Binding>),
  mut claimer: Claimer,
  inputs: &GestureInputs,
) {
  let started = Instant::now();
  let mut current = None;
  let mut pointer_at_press = None;
  let mut pressed = None;
  let mut cleanup = CleanupEscape::default();
  let mut claimed = (Claim::Nothing, false);
  loop {
    let gesture_deadline = gesture.deadline();
    let deadline = [gesture_deadline, cleanup.deadline()]
      .into_iter()
      .flatten()
      .min();
    let event = match deadline {
      Some(deadline) => events.recv_timeout(deadline.saturating_sub(started.elapsed())),
      None => events.recv().map_err(RecvTimeoutError::from),
    };
    // Even Option's typing delay must not leave the previous hint up.
    if matches!(
      &event,
      Ok(Event::Key(Input::Down { .. }, ..) | Event::Menu(..))
    ) {
      dictation_preview::dismiss_hint(app);
    }
    let actions = match event {
      Ok(Event::Key(input, at, account, pointer)) => {
        // A repeated down must not replace the first press while the
        // gesture waits to distinguish a hold from a tap.
        if matches!(input, Input::Down { .. }) && !gesture.waiting_to_record() {
          pointer_at_press = pointer;
          pressed = account;
        }
        handle_key(
          &mut gesture,
          &mut cleanup,
          input,
          at.saturating_duration_since(started),
        )
      }
      Ok(Event::Menu(command, at, account)) => handle_menu(
        &mut gesture,
        command,
        at.saturating_duration_since(started),
        &mut pressed,
        account,
      ),
      Ok(Event::Control(id, action, at)) if current == Some(id) => {
        gesture.control(action, at.saturating_duration_since(started))
      }
      Ok(Event::Control(..)) => Vec::new(),
      Ok(Event::Ended(id)) if current == Some(id) => {
        current = None;
        gesture.handle(Input::Ended, started.elapsed())
      }
      Ok(Event::Ended(_)) => Vec::new(),
      Ok(Event::CleanupBegan(skip, report)) => {
        cleanup.begin(skip, report);
        Vec::new()
      }
      #[cfg(target_os = "windows")]
      Ok(Event::Listening(listening)) => {
        claimer.set_listening(listening);
        Vec::new()
      }
      Ok(Event::CleanupEnded(at)) => {
        cleanup.finish(at.saturating_duration_since(started));
        Vec::new()
      }
      Err(RecvTimeoutError::Timeout) => {
        let now = started.elapsed();
        cleanup.elapse(now);
        gesture.elapse(now).into_iter().collect()
      }
      Ok(Event::Stop) | Err(RecvTimeoutError::Disconnected) => break,
    };
    for action in actions {
      if matches!(action, Action::Start | Action::UnrecordedTap) {
        current = Some(DictationId::next());
      }
      if let Some(id) = current {
        if matches!(action, Action::SingleTap | Action::UnrecordedTap)
          && let Some((pointer, due)) = pointer_at_press.take().zip(gesture_deadline)
        {
          dictation_preview::prepare_hint(app, id, started + due, pointer);
        }
        send(
          id,
          action,
          if action == Action::Start {
            pressed.take()
          } else {
            None
          },
        );
      }
      if action.ends() {
        current = None;
      }
    }
    let claims = (gesture.claim(), cleanup.claims());
    if claims != claimed {
      claimed = claims;
      claimer.apply(&gesture, &cleanup, inputs);
    }
    cleanup.say(claimer.skip_key());
  }
  // The skip goes off the panel before its key is given up.
  drop(cleanup);
  claimer.release(inputs);
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::{
    dictation_cleanup_skip::SETTLE,
    dictation_hold_key::{KeyMode, MINIMUM_HOLD},
  };

  use crate::{
    dictation_ai::{Permission, tests::decision},
    feature_gate::{AccountDecision, AiUse, DesktopFeature, FeatureGates},
  };

  const ALONE: Input = Input::Down { others_held: false };

  fn allow_audio(gates: &FeatureGates, name: &str) {
    let mut granted = decision(name, AiUse::Permitted);
    let AccountDecision::Answered { enabled, .. } = &mut granted else {
      unreachable!()
    };
    enabled.insert(DesktopFeature::DictationCloud);
    gates.install(gates.generation().unwrap(), granted).unwrap();
  }

  #[test]
  fn a_menu_start_uses_the_click_only_if_the_key_did_not_already_start() {
    for before in [true, false] {
      let mut gesture = Gesture::new(KeyMode::Hold, HoldChoice::RightOption);
      assert!(gesture.handle(ALONE, Duration::ZERO).is_empty());
      let deadline = gesture.deadline().unwrap();
      let mut pressed = Some((1, "key".to_string()));
      let now = if before { Duration::ZERO } else { deadline };
      let actions = handle_menu(
        &mut gesture,
        MenuCommand::Start,
        now,
        &mut pressed,
        Some((2, "menu".to_string())),
      );
      assert!(actions.contains(&Action::Start));
      assert_eq!(pressed.unwrap().1, if before { "menu" } else { "key" });
    }
  }

  #[test]
  fn a_tap_queued_while_busy_cannot_offer_a_hint_once_idle() {
    let busy = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let state = busy.clone();
    let pending = prepare(move || !state.load(Ordering::Relaxed), || None);
    pending.inputs().key(ALONE);
    busy.store(false, Ordering::Relaxed);
    assert!(matches!(
      pending.events.try_recv(),
      Ok(Event::Key(_, _, _, None))
    ));
    pending.inputs().key(ALONE);
    assert!(matches!(
      pending.events.try_recv(),
      Ok(Event::Key(_, _, _, Some(_)))
    ));
  }

  #[tokio::test]
  async fn a_queued_press_cannot_clean_up_with_a_later_sign_in() {
    let gates = Arc::new(FeatureGates::default());
    allow_audio(&gates, "first");
    let source = Arc::clone(&gates);
    let pending = prepare(
      || true,
      move || source.account_binding(DesktopFeature::Dictation),
    );
    pending.inputs().key(ALONE);
    gates.invalidate();
    gates.finish_account_change();
    allow_audio(&gates, "second");
    let Event::Key(_, _, Some(pressed), _) = pending.events.try_recv().unwrap() else {
      panic!("expected a bound key down")
    };
    assert_eq!(pressed.1, "first");
    let result = Permission::run(&gates, &pressed, |_| async {
      panic!("neither the local nor cloud cleanup may start")
    })
    .await;
    assert_eq!(result, None::<()>);
  }

  #[tokio::test]
  async fn a_tray_click_keeps_its_account_while_the_menu_closes() {
    let gates = Arc::new(FeatureGates::default());
    allow_audio(&gates, "first");
    let source = Arc::clone(&gates);
    let pending = prepare(
      || true,
      move || source.account_binding(DesktopFeature::Dictation),
    );
    let start = pending.inputs().menu_action(MenuCommand::Start);
    gates.invalidate();
    gates.finish_account_change();
    allow_audio(&gates, "second");
    start();
    let Event::Menu(_, _, Some(pressed)) = pending.events.try_recv().unwrap() else {
      panic!("expected a bound menu start")
    };
    assert_eq!(pressed.1, "first");
    assert!(Permission::obtain(&gates, &pressed).await.is_none());
  }

  #[tokio::test]
  async fn a_tray_recording_cannot_send_replacements_after_relinking() {
    let gates = Arc::new(FeatureGates::default());
    allow_audio(&gates, "first");
    let source = Arc::clone(&gates);
    let pending = prepare(
      || true,
      move || source.account_binding(DesktopFeature::Dictation),
    );
    let start = pending.inputs().menu_action(MenuCommand::Start);
    start();
    let Event::Menu(_, _, Some(pressed)) = pending.events.try_recv().unwrap() else {
      panic!("expected a bound menu start")
    };
    let grant = Permission::obtain(&gates, &pressed).await.unwrap();
    assert!(grant.for_audio().allows("first"));
    gates.invalidate();
    gates.finish_account_change();
    allow_audio(&gates, "second");
    assert!(!grant.for_audio().allows("second"));
    assert!(!grant.for_audio().allows("first"));
    assert!(Permission::obtain(&gates, &pressed).await.is_none());
  }

  fn shortcuts(
    choice: HoldChoice,
    gesture: &Gesture,
  ) -> Vec<(Option<Modifiers>, Code)> {
    shortcuts_beside(&CleanupEscape::default(), choice, gesture)
  }

  fn shortcuts_beside(
    cleanup: &CleanupEscape,
    choice: HoldChoice,
    gesture: &Gesture,
  ) -> Vec<(Option<Modifiers>, Code)> {
    claimed_shortcuts(choice, gesture, cleanup)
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
        assert!(shortcuts(*choice, &Gesture::new(*mode, *choice)).is_empty());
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

  /// Escape taken for cleanup, with nobody waiting on the skip.
  fn cleaning_up() -> CleanupEscape {
    let mut cleanup = CleanupEscape::default();
    cleanup.begin(oneshot::channel().0, SkipKeyReport::new(|_key| {}));
    cleanup
  }

  #[test]
  fn cleanup_takes_escape_alone_and_with_the_hold_keys_modifiers() {
    for (choice, held) in [
      (HoldChoice::Fn, None),
      (HoldChoice::RightOption, Some(Modifiers::ALT)),
      (HoldChoice::RightCommand, Some(Modifiers::SUPER)),
      (HoldChoice::RightControl, Some(Modifiers::CONTROL)),
      (
        HoldChoice::Combination,
        Some(Modifiers::CONTROL | Modifiers::ALT),
      ),
    ] {
      let expected = std::iter::once((None, Code::Escape))
        .chain(held.map(|held| (Some(held), Code::Escape)))
        .collect::<Vec<_>>();
      for mode in KeyMode::OFFERED {
        assert_eq!(
          shortcuts_beside(&cleaning_up(), choice, &Gesture::new(*mode, choice)),
          expected,
          "{choice:?}"
        );
      }
    }
  }

  #[test]
  fn the_skip_is_on_offer_only_while_escape_alone_is_registered() {
    let alone = Shortcut::new(None, Code::Escape);
    let with_option = Shortcut::new(Some(Modifiers::ALT), Code::Escape);
    assert_eq!(registered_skip_key(&[]), SkipKey::NotTaken);
    assert_eq!(registered_skip_key(&[with_option]), SkipKey::NotTaken);
    assert_eq!(registered_skip_key(&[with_option, alone]), SkipKey::Taken);
  }

  /// A press on `at`, with a cleanup that ended `ended` before it.
  fn pressed_after_cleanup(at: Duration, ended: Duration) -> (Gesture, CleanupEscape) {
    let mut cleanup = cleaning_up();
    cleanup.finish(at.checked_sub(ended).unwrap());
    let mut gesture = Gesture::new(KeyMode::Hold, HoldChoice::Combination);
    assert_eq!(gesture.handle(ALONE, at), [Action::Start]);
    (gesture, cleanup)
  }

  /// No timeout was handled between the press and Escape in either test.
  #[test]
  fn escape_past_the_settling_time_is_the_dictations() {
    let at = Duration::from_secs(1);
    let tapped = Duration::from_millis(10);
    let (mut gesture, mut cleanup) = pressed_after_cleanup(at, SETTLE - tapped * 2);
    assert_eq!(
      handle_key(&mut gesture, &mut cleanup, Input::Escape, at + tapped),
      [],
      "a late press is cleanup's"
    );
    assert_eq!(
      handle_key(&mut gesture, &mut cleanup, Input::Escape, at + tapped * 2),
      [Action::Discard]
    );
  }

  #[test]
  fn escape_cancels_a_dictation_that_passed_the_minimum_hold() {
    let at = Duration::from_secs(1);
    let (mut gesture, mut cleanup) = pressed_after_cleanup(at, Duration::ZERO);
    assert!(MINIMUM_HOLD < SETTLE, "cleanup has not settled yet");
    assert_eq!(
      handle_key(&mut gesture, &mut cleanup, Input::Escape, at + MINIMUM_HOLD),
      [Action::Confirm, Action::Cancel]
    );
  }

  #[test]
  fn a_dictation_held_during_cleanup_claims_escape_with_and_without_its_key() {
    for (choice, expected) in [
      (HoldChoice::Fn, vec![(None, Code::Escape)]),
      (
        HoldChoice::RightCommand,
        vec![(Some(Modifiers::SUPER), Code::Escape), (None, Code::Escape)],
      ),
    ] {
      let mut gesture = Gesture::new(KeyMode::Hold, choice);
      let at = Duration::from_secs(1);
      gesture.handle(ALONE, at);
      while gesture.elapse(at + MINIMUM_HOLD).is_some() {}
      assert_eq!(
        shortcuts_beside(&cleaning_up(), choice, &gesture),
        expected,
        "{choice:?}"
      );
    }
  }

  #[test]
  fn escape_is_given_up_when_cleanup_panics() {
    let pending = prepare(|| true, || None);
    let inputs = pending.inputs();
    let crashed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
      let (_claim, _skipped) = inputs.claim_for_cleanup(SkipKeyReport::new(|_key| {}));
      panic!("the request crashed");
    }));
    assert!(crashed.is_err());
    assert!(matches!(
      pending.events.try_recv(),
      Ok(Event::CleanupBegan(..))
    ));
    assert!(matches!(
      pending.events.try_recv(),
      Ok(Event::CleanupEnded(_))
    ));
  }

  #[test]
  fn each_dictation_is_told_apart() {
    assert_ne!(DictationId::next(), DictationId::next());
  }
}
