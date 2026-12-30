//! First-run setup: a short tour in its own window that explains what the
//! app does, asks for the permissions it needs, and lets the user try the
//! clipboard shortcut and, where the account has it, dictation. The step
//! logic is a pure function over a small context; this module also owns the
//! device-level progress and the window.

use std::sync::{
  LazyLock, Mutex,
  atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State, webview::PageLoadEvent};

use crate::desktop_features::{Feature, in_feature_order};
use crate::device_preference::DevicePreference;
use crate::feature_gate::{DesktopFeature, FeatureGates};
use crate::permissions::{
  DesktopSurface, Permission, PermissionRow, PermissionStatus, required_permissions,
  surface_available,
};
use crate::window_placement::WorkArea;

pub const ONBOARDING_WINDOW_LABEL: &str = "onboarding";
/// Payload-free: the window re-reads the snapshot.
pub const CHANGED_EVENT: &str = "onboarding-changed";
/// Emitted to the setup window when the clipboard shortcut is pressed while
/// Try it is in front, so the practice scene opens instead of the real
/// clipboard window.
pub const SHORTCUT_PRACTICE_EVENT: &str = "onboarding-clipboard-shortcut";
const PROGRESS_FILE_NAME: &str = "onboarding-v1.json";
const HISTORY_FILE_NAME: &str = "onboarding-history-v1.json";
/// The setup window's size. The browser harness reads these lines and
/// renders every step at this size (`tests/desktop-window-sizes.ts`); the
/// activity step, with its permission row, sets the height.
const WINDOW_WIDTH: f64 = 960.0;
const WINDOW_HEIGHT: f64 = 640.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Step {
  Welcome,
  Connect,
  TryIt,
  Dictation,
  Activity,
  Done,
}

impl Step {
  /// Every step. The tour shows them in this order, except that the steps
  /// that set one feature up take the one order every surface lists the
  /// features in (`tour`).
  pub const ALL: [Self; 6] = [
    Self::Welcome,
    Self::Connect,
    Self::TryIt,
    Self::Dictation,
    Self::Activity,
    Self::Done,
  ];

  /// The feature this step sets up.
  const fn feature(self) -> Option<Feature> {
    match self {
      Self::TryIt => Some(Feature::Clipboard),
      Self::Dictation => Some(Feature::Dictation),
      Self::Activity => Some(Feature::Activity),
      Self::Welcome | Self::Connect | Self::Done => None,
    }
  }
}

/// The tour's steps in order: `Step::ALL`, with the feature steps in the
/// shared feature order (`crate::desktop_features`).
fn tour() -> &'static [Step; 6] {
  static TOUR: LazyLock<[Step; 6]> =
    LazyLock::new(|| in_feature_order(Step::ALL, Step::feature));
  &TOUR
}

/// What decides which steps appear.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlowContext {
  pub linked: bool,
  pub activity_available: bool,
  /// Dictation is on for the account and this build carries the speech
  /// engine.
  pub dictation_available: bool,
  /// Clipboard history exists; managed policy can turn it off, and then
  /// there is no shortcut to try.
  pub clipboard: bool,
}

/// The steps shown, in order. A step that no longer applies is dropped,
/// except the one on screen: connecting mid-step keeps the Connect step
/// visible so the user sees it succeed.
pub fn visible_steps(context: FlowContext, current: Step) -> Vec<Step> {
  tour()
    .iter()
    .copied()
    .filter(|step| {
      *step == current
        || match step {
          Step::Connect => !context.linked,
          Step::Activity => context.activity_available,
          Step::TryIt => context.clipboard,
          Step::Dictation => context.dictation_available,
          Step::Welcome | Step::Done => true,
        }
    })
    .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Input {
  Continue,
  Back,
}

/// The step after `input`. A step that is not visible (a stale resume point)
/// first settles on the next visible one.
pub fn next_step(current: Step, input: Input, context: FlowContext) -> Step {
  let steps = visible_steps(context, current);
  let Some(index) = steps.iter().position(|step| *step == current) else {
    return current;
  };
  match input {
    Input::Continue => steps.get(index + 1).copied().unwrap_or(current),
    Input::Back => index
      .checked_sub(1)
      .and_then(|previous| steps.get(previous).copied())
      .unwrap_or(current),
  }
}

/// Applies `input` only when it was sent from the step the flow is on, so a
/// repeated or stale input (a double click, a click racing a refresh) is a
/// no-op rather than a second move.
pub fn resolve(current: Step, from: Step, input: Input, context: FlowContext) -> Step {
  if from != current {
    return current;
  }
  next_step(current, input, context)
}

/// The step the flow is on. The step a window last showed stays, even when it
/// stopped applying (Connect, once linked), so the user sees it succeed and
/// leaves it with their own input; any other resume point settles first.
pub fn on_screen(stored: Step, shown: Option<Step>, context: FlowContext) -> Step {
  if shown == Some(stored) {
    return stored;
  }
  settle(stored, context)
}

/// A stored resume point may name a step that no longer applies (the account
/// was linked since); settle on the first visible step at or after it.
pub fn settle(stored: Step, context: FlowContext) -> Step {
  let order = |step: Step| tour().iter().position(|candidate| *candidate == step);
  let stored_index = order(stored);
  visible_steps(context, Step::Welcome)
    .into_iter()
    .find(|step| order(*step) >= stored_index)
    .unwrap_or(Step::Done)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Progress {
  // Earlier builds stored this value for first-run progress.
  #[serde(rename = "inProgress")]
  FirstRun {
    resume: Step,
  },
  /// Started again from settings after it was completed: it resumes like
  /// the first run but never reopens at launch.
  Replaying {
    resume: Step,
  },
  Completed,
}

impl Progress {
  /// The first run ended once; a replay from settings does not undo that.
  pub fn first_run_finished(self) -> bool {
    !matches!(self, Self::FirstRun { .. })
  }
}

/// The same tour at another step; a completed tour stays completed.
pub fn resumed(progress: Progress, step: Step) -> Progress {
  match progress {
    Progress::FirstRun { .. } => Progress::FirstRun { resume: step },
    Progress::Replaying { .. } => Progress::Replaying { resume: step },
    Progress::Completed => Progress::Completed,
  }
}

/// The tour from its first step, as settings starts it again. A first run
/// still in progress stays a first run.
pub fn restarted(progress: Progress) -> Progress {
  match progress {
    Progress::FirstRun { .. } => Progress::FirstRun {
      resume: Step::Welcome,
    },
    Progress::Replaying { .. } | Progress::Completed => Progress::Replaying {
      resume: Step::Welcome,
    },
  }
}

/// A feature setup explains on its own when it becomes available after the
/// tour. Activity keeps its account-owned consent in its own window; this
/// only introduces it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Introduction {
  ActivityTimeline,
  Dictation,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupHistory {
  /// Permissions seen granted; one that goes missing reopens setup for it.
  pub granted: Vec<Permission>,
  pub introduced: Vec<Introduction>,
}

/// Whether a feature that just became available is introduced now: only once
/// the first run is over, and only once per feature.
pub fn should_introduce(
  progress: Progress,
  history: &SetupHistory,
  introduction: Introduction,
) -> bool {
  progress.first_run_finished() && !history.introduced.contains(&introduction)
}

/// Records that the user has seen a feature, in its introduction or the tour.
pub fn record_introduced(history: &mut SetupHistory, introduction: Introduction) {
  if !history.introduced.contains(&introduction) {
    history.introduced.push(introduction);
  }
}

/// What the setup window shows: the tour, the permissions that were turned
/// off since, or a feature that became available.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Mode {
  Tour,
  Fix { permissions: Vec<Permission> },
  Introduce { feature: Introduction },
}

/// Needed permissions that were granted before and are not now.
pub fn revoked(granted: &[Permission], rows: &[PermissionRow]) -> Vec<Permission> {
  rows
    .iter()
    .filter(|row| {
      granted.contains(&row.permission) && row.status != PermissionStatus::Granted
    })
    .map(|row| row.permission)
    .collect()
}

/// What setup opens at launch, if anything.
pub fn launch_mode(
  progress: Progress,
  history: &SetupHistory,
  rows: &[PermissionRow],
) -> Option<Mode> {
  match progress {
    Progress::FirstRun { .. } => Some(Mode::Tour),
    Progress::Replaying { .. } | Progress::Completed => {
      let permissions = revoked(&history.granted, rows);
      (!permissions.is_empty()).then_some(Mode::Fix { permissions })
    }
  }
}

/// Remembers every permission granted now; a permission is forgotten only
/// when the user declines to turn it back on.
pub fn remember_granted(granted: &mut Vec<Permission>, rows: &[PermissionRow]) {
  for row in rows {
    if row.status == PermissionStatus::Granted && !granted.contains(&row.permission) {
      granted.push(row.permission);
    }
  }
}

/// Forgets the listed permissions the user leaves off. One that was turned off
/// after the list was made stays remembered, so setup still asks about it.
pub fn forget_declined(
  granted: &mut Vec<Permission>,
  listed: &[Permission],
  rows: &[PermissionRow],
) {
  let still_off = revoked(granted, rows);
  granted.retain(|permission| {
    !(listed.contains(permission) && still_off.contains(permission))
  });
}

pub struct Onboarding {
  progress: Progress,
  /// The step the last snapshot reported; kept for this run only.
  shown: Option<Step>,
  /// True only while the mounted Try it practice page has confirmed it is
  /// listening for `SHORTCUT_PRACTICE_EVENT`. Cleared on unmount, page load
  /// start, window destroy, and leaving Try it.
  practice_ready: bool,
  preference: DevicePreference,
  history: SetupHistory,
  history_preference: DevicePreference,
  mode: Mode,
}

pub type OnboardingState = Mutex<Onboarding>;

impl Onboarding {
  /// An unreadable or unknown file means setup never finished.
  pub fn load() -> Self {
    let preference = DevicePreference::in_app_data(PROGRESS_FILE_NAME);
    let progress = preference
      .read()
      .and_then(|stored| serde_json::from_str(&stored).ok())
      .unwrap_or(Progress::FirstRun {
        resume: Step::Welcome,
      });
    let history_preference = DevicePreference::in_app_data(HISTORY_FILE_NAME);
    let history = history_preference
      .read()
      .and_then(|stored| serde_json::from_str(&stored).ok())
      .unwrap_or_default();
    Self {
      history,
      history_preference,
      mode: Mode::Tour,
      practice_ready: false,
      progress,
      shown: None,
      preference,
    }
  }

  fn update_history(&mut self, change: impl FnOnce(&mut SetupHistory)) {
    let before = self.history.clone();
    change(&mut self.history);
    if self.history == before {
      return;
    }
    let written = serde_json::to_string(&self.history)
      .map_err(|error| error.to_string())
      .and_then(|value| self.history_preference.write(&value));
    if let Err(error) = written {
      tracing::warn!(error = %error, "onboarding history could not be saved");
    }
  }

  fn save(&mut self, progress: Progress) {
    self.progress = progress;
    let written = serde_json::to_string(&progress)
      .map_err(|error| error.to_string())
      .and_then(|value| self.preference.write(&value));
    if let Err(error) = written {
      // The flow still works in memory; it starts over on the next launch.
      tracing::warn!(error = %error, "onboarding progress could not be saved");
    }
  }

  fn step(&self) -> Step {
    match self.progress {
      Progress::FirstRun { resume } | Progress::Replaying { resume } => resume,
      Progress::Completed => Step::Done,
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingSnapshot {
  pub mode: Mode,
  pub step: Step,
  pub steps: Vec<Step>,
  pub linked: bool,
  /// Off where the organization turned the clipboard history off.
  pub clipboard_available: bool,
  pub activity_available: bool,
  /// Asked on the Activity step, beside what they enable.
  pub activity_permissions: Vec<Permission>,
  pub dictation_available: bool,
  /// Asked on the Dictation step, once dictation is turned on.
  pub dictation_permissions: Vec<Permission>,
  /// Read for the last step, which points at the icon.
  pub tray_location: Option<TrayLocation>,
  /// The icon's menu, group by group; read for the last step only.
  pub tray_menu: Vec<Vec<crate::tray::TrayMenuEntry>>,
  /// The symbols beside the icon; read for the last step only.
  pub menu_bar_icons: crate::menu_bar_icons::MenuBarIcons,
  /// Today as the clock beside the icon writes it on Windows; read for the
  /// last step only.
  pub taskbar_date: Option<String>,
}

async fn permission_rows(app: &AppHandle) -> Result<Vec<PermissionRow>, String> {
  let probe = app.clone();
  tauri::async_runtime::spawn_blocking(move || {
    crate::permissions::snapshot(&probe).rows
  })
  .await
  .map_err(crate::logging::with_cause_logged(
    "permission status could not be read",
  ))
}

/// The permissions the Activity step asks for; the last step shows every
/// row neither Activity nor Dictation asks for.
pub fn activity_step_permissions(activity_available: bool) -> &'static [Permission] {
  if activity_available {
    required_permissions(DesktopSurface::ActivityDetails)
  } else {
    &[]
  }
}

/// The permissions the Dictation step asks for, beside the switch that
/// needs them.
pub fn dictation_step_permissions(dictation_available: bool) -> &'static [Permission] {
  if dictation_available {
    required_permissions(DesktopSurface::Dictation)
  } else {
    &[]
  }
}

/// Dictation needs both the account's access and a build with the speech
/// engine.
fn dictation_available(app: &AppHandle) -> bool {
  surface_available(DesktopSurface::Dictation, &app.state::<FeatureGates>())
}

async fn flow_context(app: &AppHandle) -> FlowContext {
  let account = app.state::<crate::account::AccountState>();
  let linked = crate::account::current(&account)
    .await
    .is_ok_and(|linked| linked.is_some());
  let activity_available = app
    .state::<FeatureGates>()
    .is_enabled(DesktopFeature::ActivityTimeline);
  let dictation_available = dictation_available(app);
  FlowContext {
    linked,
    activity_available,
    dictation_available,
    clipboard: !crate::managed_policy::current().clipboard_disabled,
  }
}

async fn snapshot(app: &AppHandle) -> Result<OnboardingSnapshot, String> {
  let context = flow_context(app).await;
  let rows = permission_rows(app).await?;
  let state = app.state::<OnboardingState>();
  let step = {
    let mut onboarding = locked(&state)?;
    let step = on_screen(onboarding.step(), onboarding.shown, context);
    let progress = resumed(onboarding.progress, step);
    if progress != onboarding.progress {
      onboarding.save(progress);
    }
    onboarding.update_history(|history| remember_granted(&mut history.granted, &rows));
    onboarding.shown = Some(step);
    step
  };
  let mode = locked(&state)?.mode.clone();
  Ok(OnboardingSnapshot {
    mode,
    step,
    steps: visible_steps(context, step),
    linked: context.linked,
    clipboard_available: context.clipboard,
    activity_available: context.activity_available,
    activity_permissions: activity_step_permissions(context.activity_available)
      .to_vec(),
    dictation_available: context.dictation_available,
    dictation_permissions: dictation_step_permissions(context.dictation_available)
      .to_vec(),
    tray_location: if step == Step::Done {
      read_tray_location(app)
    } else {
      None
    },
    tray_menu: if step == Step::Done {
      crate::tray::menu_entries(app)
    } else {
      Vec::new()
    },
    menu_bar_icons: if step == Step::Done {
      crate::menu_bar_icons::read()
    } else {
      crate::menu_bar_icons::MenuBarIcons::default()
    },
    taskbar_date: if step == Step::Done {
      read_taskbar_date()
    } else {
      None
    },
  })
}

fn locked<'a>(
  state: &'a State<'_, OnboardingState>,
) -> Result<std::sync::MutexGuard<'a, Onboarding>, String> {
  state.lock().map_err(crate::logging::with_cause_logged(
    "onboarding state is unavailable",
  ))
}

/// Whether the tour a new install starts with is behind the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstRun {
  Pending,
  Finished,
}

pub fn first_run(app: &AppHandle) -> FirstRun {
  let state = app.state::<OnboardingState>();
  let pending = state
    .lock()
    .is_ok_and(|onboarding| !onboarding.progress.first_run_finished());
  if pending {
    FirstRun::Pending
  } else {
    FirstRun::Finished
  }
}

/// Opens setup after its first run for a permission turned off since.
pub fn show_if_permission_lost(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let rows = match permission_rows(&app).await {
      Ok(rows) => rows,
      Err(error) => {
        tracing::warn!(error = %error, "onboarding permissions could not be read");
        return;
      }
    };
    let mode = {
      let state = app.state::<OnboardingState>();
      let Ok(mut onboarding) = state.lock() else {
        return;
      };
      let mode = launch_mode(onboarding.progress, &onboarding.history, &rows);
      onboarding
        .update_history(|history| remember_granted(&mut history.granted, &rows));
      if let Some(mode) = &mode {
        onboarding.mode = mode.clone();
      }
      mode
    };
    if mode.is_some() {
      show(&app);
    }
  });
}

/// Introduces a feature the server turned on after the tour, once.
pub fn feature_enabled(app: &AppHandle, feature: DesktopFeature) {
  let introduction = match feature {
    DesktopFeature::ActivityTimeline => Introduction::ActivityTimeline,
    DesktopFeature::Dictation if dictation_available(app) => Introduction::Dictation,
    DesktopFeature::Dictation
    | DesktopFeature::DictationCloud
    | DesktopFeature::DictationRetainingModels
    | DesktopFeature::LocalAgents => return,
  };
  if window_state() == SetupWindow::Open {
    return;
  }
  let introduce = {
    let state = app.state::<OnboardingState>();
    let Ok(mut onboarding) = state.lock() else {
      return;
    };
    let introduce =
      should_introduce(onboarding.progress, &onboarding.history, introduction);
    if introduce {
      onboarding.mode = Mode::Introduce {
        feature: introduction,
      };
    }
    introduce
  };
  if introduce {
    show(app);
  }
}

/// Whether the setup window is open, minimized or behind another included.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupWindow {
  Open,
  Closed,
}

/// The window itself is one per process, and so is this: the clipboard asks
/// where no app handle is at hand.
static WINDOW_OPEN: AtomicBool = AtomicBool::new(false);

pub fn window_state() -> SetupWindow {
  if WINDOW_OPEN.load(Ordering::Acquire) {
    SetupWindow::Open
  } else {
    SetupWindow::Closed
  }
}

fn set_window_state(app: &AppHandle, state: SetupWindow) {
  let open = state == SetupWindow::Open;
  if WINDOW_OPEN.swap(open, Ordering::AcqRel) == open {
    return;
  }
  // The clipboard's welcome waits while setup is open, so its page reads
  // again. Only that page: nothing in the history changed.
  crate::logging::best_effort(
    app.emit_to(
      crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
      crate::clipboard::HISTORY_EVENT,
      (),
    ),
    "clipboard was not told about setup",
  );
}

/// What bringing setup forward found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Raised {
  Setup,
  /// Setup is not open, and nothing opened.
  NotOpen,
}

/// Brings an open setup window in front of whatever the person used
/// meanwhile, such as the browser they signed in with.
pub fn raise_if_open(app: &AppHandle) -> Raised {
  let Some(window) = app.get_webview_window(ONBOARDING_WINDOW_LABEL) else {
    return Raised::NotOpen;
  };
  #[cfg(target_os = "macos")]
  crate::logging::best_effort(app.show(), "show onboarding application");
  if window
    .unminimize()
    .and_then(|()| window.show())
    .and_then(|()| window.set_focus())
    .is_err()
  {
    tracing::warn!("onboarding window could not be focused");
  }
  Raised::Setup
}

pub fn show(app: &AppHandle) {
  if raise_if_open(app) == Raised::Setup {
    return;
  }
  #[cfg(target_os = "macos")]
  crate::logging::best_effort(app.show(), "show onboarding application");
  let builder = crate::app_window::builder(
    app,
    ONBOARDING_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::App,
  )
  .title("stella desktop")
  .inner_size(WINDOW_WIDTH, WINDOW_HEIGHT)
  .resizable(false)
  .maximizable(false);
  let builder = crate::app_window::hidden(builder);
  let builder = crate::window_placement::centered_on_target_screen(
    app,
    builder,
    LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT),
  );
  let builder = builder.on_page_load(|window, payload| {
    if let Some(state) = window.app_handle().try_state::<OnboardingState>()
      && let Ok(mut onboarding) = state.lock()
    {
      onboarding.on_page_load_event(payload.event());
    }
    if payload.event() != PageLoadEvent::Finished {
      return;
    }
    if window.show().and_then(|()| window.set_focus()).is_err() {
      tracing::warn!("onboarding window could not be shown");
    }
  });
  #[cfg(target_os = "macos")]
  let builder = builder
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);
  // Before the window exists, so nothing comes up over it meanwhile.
  set_window_state(app, SetupWindow::Open);
  match builder.build() {
    Ok(window) => {
      // The shortcut may have been paused by the recorder on Try it.
      let handle = app.clone();
      window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
          if let Some(state) = handle.try_state::<OnboardingState>()
            && let Ok(mut onboarding) = state.lock()
          {
            onboarding.on_window_destroyed();
          }
          set_window_state(&handle, SetupWindow::Closed);
          crate::clipboard_shortcut::resume_after_window_closed(&handle);
        }
      });
    }
    Err(error) => {
      set_window_state(app, SetupWindow::Closed);
      tracing::error!(error = %error, "onboarding window could not be created")
    }
  }
}

/// A close that fails is reported to its caller: only the window itself can
/// tell the user.
fn close_window(app: &AppHandle) -> Result<(), String> {
  match app.get_webview_window(ONBOARDING_WINDOW_LABEL) {
    Some(window) => window.close().map_err(crate::logging::with_cause_logged(
      "The setup window could not be closed.",
    )),
    None => Ok(()),
  }
}

impl Onboarding {
  /// Whether this onboarding state is currently showing Try it in an active tour.
  fn is_showing_try_it(&self) -> bool {
    self.mode == Mode::Tour
      && !matches!(self.progress, Progress::Completed)
      && self.shown == Some(Step::TryIt)
  }

  /// Sets whether the mounted Try it page is ready for shortcut capture.
  /// `true` only counts while Try it is the shown step of an open tour.
  pub(crate) fn set_practice_ready(&mut self, ready: bool) {
    self.practice_ready = ready && self.is_showing_try_it();
  }

  pub(crate) fn clear_practice_ready(&mut self) {
    self.practice_ready = false;
  }

  pub(crate) fn on_page_load_event(&mut self, event: PageLoadEvent) {
    if event == PageLoadEvent::Started {
      self.clear_practice_ready();
    }
  }

  pub(crate) fn on_window_destroyed(&mut self) {
    self.clear_practice_ready();
  }

  pub(crate) fn on_step_transition(&mut self, current: Step, next: Step) {
    let progress = resumed(self.progress, next);
    if progress != self.progress {
      self.save(progress);
    }
    if next != current {
      self.shown = Some(next);
      self.clear_practice_ready();
    }
  }

  pub(crate) fn on_restart(&mut self) {
    self.mode = Mode::Tour;
    self.shown = None;
    self.clear_practice_ready();
    let progress = restarted(self.progress);
    self.save(progress);
  }

  pub(crate) fn captures_shortcut(&self) -> bool {
    should_capture_shortcut(
      self.mode == Mode::Tour,
      self.progress,
      self.shown,
      self.practice_ready,
    )
  }
}

#[tauri::command]
pub fn onboarding_set_try_it_ready(
  app: AppHandle,
  ready: bool,
) -> Result<(), String> {
  let state = app.state::<OnboardingState>();
  let mut onboarding = locked(&state)?;
  onboarding.set_practice_ready(ready);
  Ok(())
}

/// Pure decision for whether a clipboard shortcut press belongs to the
/// Try it practice step rather than the real clipboard window.
pub(crate) const fn should_capture_shortcut(
  is_tour: bool,
  progress: Progress,
  shown: Option<Step>,
  practice_ready: bool,
) -> bool {
  is_tour
    && !matches!(progress, Progress::Completed)
    && matches!(shown, Some(Step::TryIt))
    && practice_ready
}

/// Called by the shortcut handler. While the setup window is visible,
/// focused, showing Try it, and the mounted practice page has confirmed it is
/// ready, the press opens the practice clipboard on that page instead of the
/// real clipboard window.
pub fn try_capture_shortcut(app: &AppHandle) -> bool {
  let Some(window) = app.get_webview_window(ONBOARDING_WINDOW_LABEL) else {
    return false;
  };
  if !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
    return false;
  }
  let Some(state) = app.try_state::<OnboardingState>() else {
    return false;
  };
  let captured = state
    .lock()
    .is_ok_and(|onboarding| onboarding.captures_shortcut());
  if captured {
    crate::logging::best_effort(
      app.emit_to(ONBOARDING_WINDOW_LABEL, SHORTCUT_PRACTICE_EVENT, ()),
      "emit onboarding clipboard shortcut practice",
    );
  }
  captured
}

async fn apply(app: &AppHandle, from: Step, input: Input) -> Result<(), String> {
  let context = flow_context(app).await;
  let state = app.state::<OnboardingState>();
  let mut onboarding = locked(&state)?;
  if onboarding.mode != Mode::Tour {
    return Ok(());
  }
  if onboarding.progress == Progress::Completed {
    return Ok(());
  }
  let current = on_screen(onboarding.step(), onboarding.shown, context);
  let next = resolve(current, from, input, context);
  onboarding.on_step_transition(current, next);
  drop(onboarding);
  Ok(())
}

#[tauri::command]
pub async fn onboarding_get_snapshot(
  app: AppHandle,
) -> Result<OnboardingSnapshot, String> {
  snapshot(&app).await
}

/// Who this computer is connected as, for the Connect step. The setup window
/// reads nothing else about the account.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedAccount {
  /// The member's name, or their email when they have none.
  name: String,
  organization: String,
}

pub(crate) fn account_allowed(label: &str) -> bool {
  label == ONBOARDING_WINDOW_LABEL
}

fn connected_account(config: &serde_json::Value) -> Result<ConnectedAccount, String> {
  let account = crate::account::server_account(config)?;
  let organization = config
    .get("organizationName")
    .and_then(serde_json::Value::as_str)
    .ok_or("Invalid registry organization")?;
  Ok(ConnectedAccount {
    name: crate::account::display_name(account.name, account.email),
    organization: organization.trim().to_owned(),
  })
}

/// Asks the server, which is the one place that knows the organization's
/// current name.
#[tauri::command]
pub async fn onboarding_get_account(
  app: AppHandle,
  window: tauri::WebviewWindow,
  state: State<'_, crate::account::AccountState>,
) -> Result<ConnectedAccount, String> {
  if !account_allowed(window.label()) {
    return Err("the connected account is not available in this window".into());
  }
  let saved = crate::account::request_account(&state)
    .await?
    .ok_or_else(crate::registry::not_connected)?;
  let config = crate::registry::request_current(
    &app,
    &state,
    &saved,
    serde_json::json!({"type":"config"}),
  )
  .await?;
  drop(saved);
  connected_account(&config)
}

/// `from` is the step the window showed when the user acted.
#[tauri::command]
pub async fn onboarding_advance(
  app: AppHandle,
  from: Step,
  input: Input,
) -> Result<OnboardingSnapshot, String> {
  apply(&app, from, input).await?;
  snapshot(&app).await
}

/// Finishes setup for good; the window does not open again at launch.
#[tauri::command]
pub async fn onboarding_complete(
  app: AppHandle,
  state: State<'_, OnboardingState>,
) -> Result<(), String> {
  let rows = permission_rows(&app).await?;
  let activity = app
    .state::<FeatureGates>()
    .is_enabled(DesktopFeature::ActivityTimeline);
  let dictation = dictation_available(&app);
  locked(&state)?.update_history(|history| {
    remember_granted(&mut history.granted, &rows);
    // The tour showed these features; they are not introduced again.
    for (shown, introduction) in [
      (activity, Introduction::ActivityTimeline),
      (dictation, Introduction::Dictation),
    ] {
      if shown {
        record_introduced(history, introduction);
      }
    }
  });
  locked(&state)?.save(Progress::Completed);
  close_window(&app)
}

/// Closes a fix or an introduction. A permission the fix listed and that is
/// still off is forgotten, so setup does not ask again at every launch; an
/// introduction is not repeated.
#[tauri::command]
pub async fn onboarding_dismiss(app: AppHandle) -> Result<(), String> {
  let rows = permission_rows(&app).await?;
  let state = app.state::<OnboardingState>();
  {
    let mut onboarding = locked(&state)?;
    let mode = onboarding.mode.clone();
    onboarding.update_history(|progress| match mode {
      Mode::Tour => {}
      Mode::Fix { permissions } => {
        forget_declined(&mut progress.granted, &permissions, &rows);
      }
      Mode::Introduce { feature } => record_introduced(progress, feature),
    });
  }
  close_window(&app)?;
  // Not before: a window that stays open still shows what it was opened for.
  locked(&state)?.mode = Mode::Tour;
  Ok(())
}

/// Opens the activity window from its introduction, where its own consent
/// starts recording.
#[tauri::command]
pub async fn onboarding_open_activity(app: AppHandle) -> Result<(), String> {
  onboarding_dismiss(app.clone()).await?;
  crate::activity_window::show(&app);
  Ok(())
}

/// Closes the window and keeps the resume point for the next launch.
#[tauri::command]
pub async fn onboarding_later(app: AppHandle) -> Result<(), String> {
  close_window(&app)
}

/// Starts the tour again from settings. Its window is reused, whatever it
/// was showing.
#[tauri::command]
pub async fn onboarding_restart(app: AppHandle) -> Result<(), String> {
  {
    let state = app.state::<OnboardingState>();
    let mut onboarding = locked(&state)?;
    onboarding.on_restart();
  }
  crate::logging::best_effort(
    app.emit_to(ONBOARDING_WINDOW_LABEL, CHANGED_EVENT, ()),
    "emit onboarding change",
  );
  show(&app);
  Ok(())
}

/// Opens the main window's settings from the last step.
#[tauri::command]
pub async fn onboarding_open_settings(app: AppHandle) -> Result<(), String> {
  crate::ensure_main_window(&app, crate::PreferencesTab::General);
  Ok(())
}

/// The screen edge the app's status icon sits on: the menu bar on macOS,
/// usually the taskbar's notification area on Windows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ScreenEdge {
  Top,
  Bottom,
  Left,
  Right,
}

/// Where the status icon sits on its screen, so the last setup step can
/// point at the real icon rather than describe it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLocation {
  pub edge: ScreenEdge,
  /// The icon's centre along that edge: 0 at its left (or top) end, 1 at
  /// its right (or bottom) end.
  pub along: f64,
}

/// Places `icon` on the nearest edge of `screen`. `None` when the icon has
/// no size or its centre is off that screen, as for an icon Windows keeps in
/// its hidden overflow.
fn tray_location(icon: WorkArea, screen: WorkArea) -> Option<TrayLocation> {
  if icon.width <= 0.0
    || icon.height <= 0.0
    || screen.width <= 0.0
    || screen.height <= 0.0
  {
    return None;
  }
  let centre_x = icon.x + icon.width / 2.0 - screen.x;
  let centre_y = icon.y + icon.height / 2.0 - screen.y;
  if !(0.0..=screen.width).contains(&centre_x)
    || !(0.0..=screen.height).contains(&centre_y)
  {
    return None;
  }
  let distances = [
    (ScreenEdge::Top, centre_y),
    (ScreenEdge::Bottom, screen.height - centre_y),
    (ScreenEdge::Left, centre_x),
    (ScreenEdge::Right, screen.width - centre_x),
  ];
  let (edge, _) = distances
    .into_iter()
    .min_by(|(_, left), (_, right)| left.total_cmp(right))?;
  let along = match edge {
    ScreenEdge::Top | ScreenEdge::Bottom => centre_x / screen.width,
    ScreenEdge::Left | ScreenEdge::Right => centre_y / screen.height,
  };
  Some(TrayLocation { edge, along })
}

/// Where the status icon is now, read from the OS; `None` when it cannot
/// tell (no icon yet, or one hidden in an overflow area).
fn read_tray_location(app: &AppHandle) -> Option<TrayLocation> {
  let placement = crate::tray::status_icon_placement(app)?;
  tray_location(placement.frame, placement.screen)
}

#[cfg(target_os = "windows")]
fn read_taskbar_date() -> Option<String> {
  let date = stella_desktop_macos::taskbar_date();
  if date.is_none() {
    tracing::warn!("Windows did not write today's date");
  }
  date
}

/// The Mac's menu bar has one format per language, which the window knows.
#[cfg(not(target_os = "windows"))]
const fn read_taskbar_date() -> Option<String> {
  None
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_connect_step_names_the_member_and_the_organization_and_nothing_else() {
    let config = |name: serde_json::Value| {
      serde_json::json!({
        "account": {
          "email": "member@example.test",
          "name": name,
          "verifiedAt": "2026-10-01T00:00:00Z",
        },
        "identity": { "organizationId": "org_fixture", "userId": "user_fixture" },
        "organizationName": "Horáková & Vrba",
        "registries": [],
      })
    };
    let shown = |config: &serde_json::Value| {
      serde_json::to_value(connected_account(config).unwrap()).unwrap()
    };
    assert_eq!(
      shown(&config("Tereza Horáková".into())),
      serde_json::json!({
        "name": "Tereza Horáková",
        "organization": "Horáková & Vrba",
      })
    );
    assert_eq!(
      shown(&config(serde_json::Value::Null))["name"],
      "member@example.test"
    );
    let mut unnamed = config("Tereza Horáková".into());
    unnamed.as_object_mut().unwrap().remove("organizationName");
    assert!(connected_account(&unnamed).is_err());
    assert!(connected_account(&serde_json::json!({})).is_err());
  }

  /// Every combination with clipboard history; its absence has its own test.
  const CONTEXTS: [FlowContext; 8] = {
    let mut contexts = [FlowContext {
      linked: false,
      activity_available: false,
      dictation_available: false,
      clipboard: true,
    }; 8];
    let mut index = 0;
    while index < 8 {
      contexts[index] = FlowContext {
        linked: index & 1 != 0,
        activity_available: index & 2 != 0,
        dictation_available: index & 4 != 0,
        clipboard: true,
      };
      index += 1;
    }
    contexts
  };

  /// The step Done follows in `context`.
  fn last_before_done(context: FlowContext) -> Step {
    let steps = visible_steps(context, Step::Welcome);
    steps[steps.len() - 2]
  }

  /// The step a successful Try it moves to.
  fn after_try_it(context: FlowContext) -> Step {
    if context.dictation_available {
      Step::Dictation
    } else if context.activity_available {
      Step::Activity
    } else {
      Step::Done
    }
  }

  /// The feature step Done follows when clipboard history is on.
  fn last_feature_step(context: FlowContext) -> Step {
    if context.activity_available {
      Step::Activity
    } else if context.dictation_available {
      Step::Dictation
    } else {
      Step::TryIt
    }
  }
  const INPUTS: [Input; 2] = [Input::Continue, Input::Back];

  /// Every input sequence of length `depth` from Welcome, deterministically.
  fn walks(depth: usize) -> Vec<Vec<Input>> {
    (0..INPUTS.len().pow(depth as u32))
      .map(|mut code| {
        (0..depth)
          .map(|_| {
            let input = INPUTS[code % INPUTS.len()];
            code /= INPUTS.len();
            input
          })
          .collect()
      })
      .collect()
  }

  #[test]
  fn done_is_reached_only_through_the_last_feature_step() {
    for context in CONTEXTS {
      for walk in walks(8) {
        let mut step = Step::Welcome;
        for input in walk {
          let next = next_step(step, input, context);
          if next == Step::Done && step != Step::Done {
            assert_eq!(step, last_feature_step(context), "{context:?}");
          }
          step = next;
        }
      }
    }
  }

  #[test]
  fn every_step_reached_is_visible_and_inapplicable_steps_never_appear() {
    for context in CONTEXTS {
      for walk in walks(8) {
        let mut step = Step::Welcome;
        for input in walk {
          step = next_step(step, input, context);
          assert!(visible_steps(context, step).contains(&step));
          if context.linked {
            assert_ne!(step, Step::Connect);
          }
          if !context.activity_available {
            assert_ne!(step, Step::Activity);
          }
          if !context.dictation_available {
            assert_ne!(step, Step::Dictation);
          }
        }
      }
    }
  }

  #[test]
  fn try_it_advances_on_explicit_continue() {
    for context in CONTEXTS {
      assert_eq!(
        next_step(Step::TryIt, Input::Continue, context),
        after_try_it(context)
      );
    }
  }

  #[test]
  fn shortcut_capture_requires_practice_ready_and_clears_on_every_teardown() {
    let make_try_it = || Onboarding {
      history: SetupHistory::default(),
      history_preference: DevicePreference::in_app_data(HISTORY_FILE_NAME),
      mode: Mode::Tour,
      practice_ready: false,
      progress: Progress::FirstRun {
        resume: Step::TryIt,
      },
      shown: Some(Step::TryIt),
      preference: DevicePreference::in_app_data(PROGRESS_FILE_NAME),
    };

    // 1. Not ready until set_practice_ready(true) is called on Try it.
    let mut onboarding = make_try_it();
    assert!(!onboarding.captures_shortcut());
    onboarding.set_practice_ready(true);
    assert!(onboarding.captures_shortcut());

    // 2. Real page load start handler clears capture.
    onboarding.on_page_load_event(PageLoadEvent::Started);
    assert!(!onboarding.captures_shortcut());

    // 3. Real window destroyed handler clears capture.
    onboarding.set_practice_ready(true);
    assert!(onboarding.captures_shortcut());
    onboarding.on_window_destroyed();
    assert!(!onboarding.captures_shortcut());

    // 4. Real step transition handler clears capture.
    onboarding.set_practice_ready(true);
    assert!(onboarding.captures_shortcut());
    onboarding.on_step_transition(Step::TryIt, Step::Dictation);
    assert!(!onboarding.captures_shortcut());
    // set_practice_ready(true) is ignored while another step is shown.
    onboarding.set_practice_ready(true);
    assert!(!onboarding.captures_shortcut());

    // 5. Real restart handler clears capture.
    let mut onboarding = make_try_it();
    onboarding.set_practice_ready(true);
    assert!(onboarding.captures_shortcut());
    onboarding.on_restart();
    assert!(!onboarding.captures_shortcut());

    // 6. set_practice_ready(true) is ignored when tour is completed or not Tour mode.
    let mut completed = make_try_it();
    completed.progress = Progress::Completed;
    completed.set_practice_ready(true);
    assert!(!completed.captures_shortcut());

    let mut intro = make_try_it();
    intro.mode = Mode::Introduce {
      feature: Introduction::ActivityTimeline,
    };
    intro.set_practice_ready(true);
    assert!(!intro.captures_shortcut());
  }

  #[test]
  fn a_stale_resume_point_settles_on_a_visible_step_at_or_after_it() {
    for context in CONTEXTS {
      for stored in Step::ALL {
        let settled = settle(stored, context);
        assert!(visible_steps(context, settled).contains(&settled));
        let order = |step: Step| tour().iter().position(|s| *s == step);
        assert!(order(settled) >= order(stored));
      }
    }
  }

  #[test]
  fn connecting_during_the_connect_step_keeps_it_on_screen() {
    let linked = FlowContext {
      linked: true,
      activity_available: true,
      dictation_available: true,
      clipboard: true,
    };
    assert!(visible_steps(linked, Step::Connect).contains(&Step::Connect));
    let current = on_screen(Step::Connect, Some(Step::Connect), linked);
    assert_eq!(current, Step::Connect);
    assert_eq!(
      resolve(current, Step::Connect, Input::Continue, linked),
      Step::TryIt
    );
    // A resume point no window has shown in this run still settles past it.
    assert_eq!(on_screen(Step::Connect, None, linked), Step::TryIt);
  }

  #[test]
  fn a_repeated_or_stale_input_never_moves_the_flow_twice() {
    for context in CONTEXTS {
      for walk in walks(6) {
        let mut step = Step::Welcome;
        for input in walk {
          let from = step;
          step = resolve(step, from, input, context);
          assert_eq!(resolve(step, from, input, context), step, "{context:?}");
        }
      }
    }
  }

  #[test]
  fn without_clipboard_history_setup_ends_without_try_it() {
    for context in CONTEXTS.map(|context| FlowContext {
      clipboard: false,
      ..context
    }) {
      for walk in walks(6) {
        let mut step = Step::Welcome;
        for input in walk {
          step = next_step(step, input, context);
          assert_ne!(step, Step::TryIt, "{context:?}");
        }
      }
      let before_done = if context.activity_available {
        Step::Activity
      } else if context.dictation_available {
        Step::Dictation
      } else if context.linked {
        Step::Welcome
      } else {
        Step::Connect
      };
      assert_eq!(last_before_done(context), before_done);
      assert_eq!(next_step(before_done, Input::Continue, context), Step::Done);
      // A resume point saved on Try it before the policy settles on the
      // step after it.
      assert_eq!(settle(Step::TryIt, context), after_try_it(context));
    }
  }

  #[test]
  fn progress_round_trips_through_its_stored_form() {
    for progress in [
      Progress::Completed,
      Progress::FirstRun {
        resume: Step::Connect,
      },
      Progress::Replaying {
        resume: Step::Activity,
      },
      Progress::FirstRun {
        resume: Step::Dictation,
      },
    ] {
      let stored = serde_json::to_string(&progress).unwrap();
      assert_eq!(serde_json::from_str::<Progress>(&stored).unwrap(), progress);
    }
    assert_eq!(
      serde_json::to_value(Progress::FirstRun {
        resume: Step::TryIt
      })
      .unwrap(),
      serde_json::json!({ "status": "inProgress", "resume": "tryIt" })
    );
  }

  #[test]
  fn setup_history_round_trips_independently_of_tour_progress() {
    for history in [
      SetupHistory::default(),
      SetupHistory {
        granted: vec![Permission::Notifications, Permission::Accessibility],
        introduced: vec![Introduction::ActivityTimeline, Introduction::Dictation],
      },
    ] {
      let stored = serde_json::to_string(&history).unwrap();
      assert_eq!(
        serde_json::from_str::<SetupHistory>(&stored).unwrap(),
        history
      );
    }
  }

  fn rows(statuses: &[(Permission, PermissionStatus)]) -> Vec<PermissionRow> {
    statuses
      .iter()
      .map(|(permission, status)| PermissionRow {
        icon: None,
        permission: *permission,
        status: *status,
      })
      .collect()
  }

  const STATUSES: [PermissionStatus; 5] = [
    PermissionStatus::NotDetermined,
    PermissionStatus::Granted,
    PermissionStatus::Denied,
    PermissionStatus::Managed,
    PermissionStatus::NotApplicable,
  ];

  #[test]
  fn only_a_permission_granted_before_and_not_now_is_revoked() {
    for before in [false, true] {
      for status in STATUSES {
        let granted = if before {
          vec![Permission::Notifications]
        } else {
          vec![]
        };
        let current = rows(&[(Permission::Notifications, status)]);
        let expected = before && status != PermissionStatus::Granted;
        assert_eq!(
          revoked(&granted, &current) == vec![Permission::Notifications],
          expected,
          "{before} {status:?}"
        );
      }
    }
  }

  #[test]
  fn launch_opens_the_tour_until_completed_and_then_only_for_revoked_permissions() {
    let current = rows(&[
      (Permission::Notifications, PermissionStatus::Denied),
      (Permission::OpenAtLogin, PermissionStatus::Granted),
    ]);
    let mut history = SetupHistory {
      granted: vec![Permission::Notifications, Permission::OpenAtLogin],
      ..SetupHistory::default()
    };
    assert_eq!(
      launch_mode(
        Progress::FirstRun {
          resume: Step::Welcome
        },
        &history,
        &current,
      ),
      Some(Mode::Tour)
    );
    assert_eq!(
      launch_mode(Progress::Completed, &history, &current),
      Some(Mode::Fix {
        permissions: vec![Permission::Notifications]
      })
    );
    history.granted = vec![Permission::OpenAtLogin];
    assert_eq!(launch_mode(Progress::Completed, &history, &current), None);
  }

  #[test]
  fn dictation_is_offered_right_after_try_it() {
    for context in CONTEXTS
      .into_iter()
      .filter(|context| context.dictation_available)
    {
      let steps = visible_steps(context, Step::Welcome);
      let position = |step: Step| steps.iter().position(|s| *s == step);
      assert_eq!(
        position(Step::Dictation),
        position(Step::TryIt).map(|index| index + 1)
      );
    }
  }

  #[test]
  fn activity_is_offered_last_right_before_done() {
    for context in CONTEXTS
      .into_iter()
      .filter(|context| context.activity_available)
    {
      assert_eq!(last_before_done(context), Step::Activity);
    }
  }

  #[test]
  fn a_feature_step_asks_for_its_own_permissions_only_when_shown() {
    assert_eq!(
      activity_step_permissions(true),
      required_permissions(DesktopSurface::ActivityDetails)
    );
    assert!(activity_step_permissions(false).is_empty());
    assert_eq!(
      dictation_step_permissions(true),
      required_permissions(DesktopSurface::Dictation)
    );
    assert!(dictation_step_permissions(false).is_empty());
  }

  #[test]
  fn a_restart_replays_a_finished_tour_from_welcome_without_reopening_at_launch() {
    let history = SetupHistory::default();
    for progress in [
      Progress::Completed,
      Progress::Replaying {
        resume: Step::TryIt,
      },
    ] {
      let replay = restarted(progress);
      assert_eq!(
        replay,
        Progress::Replaying {
          resume: Step::Welcome
        }
      );
      assert!(replay.first_run_finished());
      assert_eq!(launch_mode(replay, &history, &[]), None);
    }
    for step in Step::ALL {
      let first_run = Progress::FirstRun { resume: step };
      assert!(!first_run.first_run_finished());
      assert_eq!(
        restarted(first_run),
        Progress::FirstRun {
          resume: Step::Welcome
        }
      );
      assert_eq!(
        resumed(
          Progress::FirstRun {
            resume: Step::Welcome
          },
          step
        ),
        first_run
      );
      assert_eq!(
        resumed(
          Progress::Replaying {
            resume: Step::Welcome
          },
          step
        ),
        Progress::Replaying { resume: step }
      );
      assert_eq!(resumed(Progress::Completed, step), Progress::Completed);
    }
  }

  #[test]
  fn a_feature_is_introduced_once_and_only_after_the_first_run() {
    for introduction in [Introduction::ActivityTimeline, Introduction::Dictation] {
      let mut history = SetupHistory::default();
      for step in Step::ALL {
        assert!(!should_introduce(
          Progress::FirstRun { resume: step },
          &history,
          introduction
        ));
      }
      let replaying = Progress::Replaying {
        resume: Step::Welcome,
      };
      assert!(should_introduce(
        Progress::Completed,
        &history,
        introduction
      ));
      assert!(should_introduce(replaying, &history, introduction));
      record_introduced(&mut history, introduction);
      record_introduced(&mut history, introduction);
      assert_eq!(history.introduced, vec![introduction]);
      assert!(!should_introduce(
        Progress::Completed,
        &history,
        introduction
      ));
      assert!(!should_introduce(replaying, &history, introduction));
    }
    // Each feature keeps its own record.
    let mut history = SetupHistory::default();
    record_introduced(&mut history, Introduction::ActivityTimeline);
    assert!(should_introduce(
      Progress::Completed,
      &history,
      Introduction::Dictation
    ));
  }

  #[test]
  fn remembering_grants_adds_and_never_forgets() {
    let mut granted = vec![Permission::Accessibility];
    remember_granted(
      &mut granted,
      &rows(&[
        (Permission::Notifications, PermissionStatus::Granted),
        (Permission::Accessibility, PermissionStatus::Denied),
        (Permission::OpenAtLogin, PermissionStatus::NotDetermined),
      ]),
    );
    assert_eq!(
      granted,
      vec![Permission::Accessibility, Permission::Notifications]
    );
    let before = granted.clone();
    remember_granted(
      &mut granted,
      &rows(&[(Permission::Notifications, PermissionStatus::Granted)]),
    );
    assert_eq!(granted, before);
  }

  #[test]
  fn declining_forgets_only_the_listed_permissions_that_are_still_off() {
    // Notifications: listed and left off. Accessibility: listed and turned
    // back on. Microphone: turned off after the list was made.
    let mut granted = vec![
      Permission::Notifications,
      Permission::Accessibility,
      Permission::Microphone,
    ];
    let current = rows(&[
      (Permission::Notifications, PermissionStatus::Denied),
      (Permission::Accessibility, PermissionStatus::Granted),
      (Permission::Microphone, PermissionStatus::Denied),
    ]);
    forget_declined(
      &mut granted,
      &[Permission::Notifications, Permission::Accessibility],
      &current,
    );
    assert_eq!(
      granted,
      vec![Permission::Accessibility, Permission::Microphone]
    );
    let history = SetupHistory {
      granted,
      ..SetupHistory::default()
    };
    assert_eq!(
      launch_mode(Progress::Completed, &history, &current),
      Some(Mode::Fix {
        permissions: vec![Permission::Microphone]
      })
    );
  }

  const SCREEN: WorkArea = WorkArea {
    x: 0.0,
    y: 0.0,
    width: 2880.0,
    height: 1800.0,
    scale_factor: 1.0,
  };

  fn icon_at(x: f64, y: f64) -> WorkArea {
    WorkArea {
      x,
      y,
      width: 44.0,
      height: 44.0,
      scale_factor: 1.0,
    }
  }

  #[test]
  fn a_menu_bar_icon_sits_on_the_top_edge_where_it_is_drawn() {
    let location = tray_location(icon_at(2178.0, 0.0), SCREEN).unwrap();
    assert_eq!(location.edge, ScreenEdge::Top);
    assert!((location.along - 2200.0 / 2880.0).abs() < 1e-9);
  }

  #[test]
  fn a_taskbar_icon_sits_on_the_bottom_edge_of_its_own_screen() {
    let second = WorkArea {
      x: 2880.0,
      y: 0.0,
      width: 1920.0,
      height: 1080.0,
      scale_factor: 1.0,
    };
    let location = tray_location(icon_at(2880.0 + 1700.0, 1040.0), second).unwrap();
    assert_eq!(location.edge, ScreenEdge::Bottom);
    assert!((location.along - 1722.0 / 1920.0).abs() < 1e-9);
  }

  #[cfg(target_os = "macos")]
  #[test]
  fn native_screen_frames_keep_a_secondary_menu_bar_in_its_own_points() {
    use crate::window_placement::logical_work_area;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    // A 1x display beside a 1920-point 2x primary. Global physical
    // coordinates would also place this icon inside the primary display.
    let screen = NSRect::new(NSPoint::new(1920.0, 0.0), NSSize::new(1920.0, 1080.0));
    let icon = NSRect::new(NSPoint::new(2989.0, 1058.0), NSSize::new(22.0, 22.0));
    let location = tray_location(
      logical_work_area(1080.0, icon),
      logical_work_area(1080.0, screen),
    )
    .unwrap();

    assert_eq!(location.edge, ScreenEdge::Top);
    assert!((location.along - 1080.0 / 1920.0).abs() < 1e-9);
  }

  #[test]
  fn a_vertical_taskbar_reports_the_position_down_its_edge() {
    let location = tray_location(icon_at(4.0, 1500.0), SCREEN).unwrap();
    assert_eq!(location.edge, ScreenEdge::Left);
    assert!((location.along - 1522.0 / 1800.0).abs() < 1e-9);
  }

  #[test]
  fn an_icon_without_a_size_or_off_its_screen_has_no_location() {
    let hidden = WorkArea {
      width: 0.0,
      height: 0.0,
      ..icon_at(100.0, 100.0)
    };
    assert_eq!(tray_location(hidden, SCREEN), None);
    assert_eq!(tray_location(icon_at(-400.0, 10.0), SCREEN), None);
  }

  #[test]
  fn every_location_is_a_fraction_of_its_edge() {
    for x in (0..2880).step_by(97) {
      for y in (0..1800).step_by(83) {
        let icon = icon_at(f64::from(x) - 22.0, f64::from(y) - 22.0);
        let location = tray_location(icon, SCREEN).unwrap();
        assert!((0.0..=1.0).contains(&location.along), "{location:?}");
      }
    }
  }
}
