//! Says at once, where the speaker is working, why a dictation heard
//! nothing. A system notification names the input device, and clicking it
//! opens Settings → Dictation. Its failure line offers the next step:
//! request or check microphone access, choose another microphone after
//! silent input, or open Sound settings when sound arrived without speech.
//! Where notifications are off, a panel offers the same action.
//!
//! One notice is not a failure: a dictation that reached its length limit
//! was transcribed up to there, and the speaker is told it stopped.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine fail dictations"
  )
)]

use std::{
  sync::Mutex,
  time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager};

use crate::{
  dictation::Failure,
  permissions::{self, Permission, PermissionStatus},
};

pub const NOTICE_WINDOW_LABEL: &str = "dictation-notice";
/// Tells this notice's notification apart from the app's others when it is
/// clicked.
const NOTIFICATION_ID: i32 = 0x5d1c_7a7e;
/// Payload-free: the panel re-reads its state.
const CHANGED_EVENT: &str = "dictation-notice-changed";

const WIDTH: f64 = 460.0;
const HEIGHT: f64 = 160.0;
/// Room left above the bottom of the work area, clear of the Dock or taskbar.
const BOTTOM_GAP: f64 = 48.0;
/// Another failure of the same kind this soon after its notice shows
/// nothing new: holding the key again and again with the microphone still
/// off does not stack panels.
const REPEAT_WINDOW: Duration = Duration::from_secs(30);
/// An untouched panel goes away on its own.
const LINGER: Duration = Duration::from_secs(12);
// A panel closing on its own can never close the next one of its kind.
const _: () = assert!(LINGER.as_secs() < REPEAT_WINDOW.as_secs());

/// Whether this OS has settings pages the panel can open.
const HAS_SETTINGS_PAGE: bool = cfg!(any(target_os = "macos", target_os = "windows"));

/// The Sound pane on its Input tab, and the same pane by its older name for
/// releases that do not know the newer one.
#[cfg(target_os = "macos")]
const SOUND_INPUT_URLS: [&str; 2] = [
  "x-apple.systempreferences:com.apple.Sound-Settings.extension?input",
  "x-apple.systempreferences:com.apple.preference.sound?input",
];
#[cfg(target_os = "windows")]
const SOUND_INPUT_URLS: [&str; 1] = ["ms-settings:sound"];

/// What a notice says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoticeKind {
  /// The microphone could not be opened, or access has not been granted.
  Microphone,
  /// The microphone delivered only zeros with access granted.
  MicrophoneSilent,
  /// Sound arrived, but no words came of it.
  NothingHeard,
  /// The chosen microphone was not connected; the system default records.
  MicrophoneMissing,
  /// The Mac's lid is closed, cutting off its built-in microphone.
  LidClosed,
  /// The chosen stella AI model is no longer offered and none of its
  /// provider, region and retention is: this computer transcribed instead.
  ModelWithdrawn,
  /// The dictation reached its length limit: what was said up to there
  /// was transcribed, and recording stopped.
  LengthLimit,
  /// stella AI did not answer for the end of a cloud-only dictation, and
  /// what it had already transcribed was inserted.
  CloudPartial,
  /// A spoken instruction for AI cleanup was left out: cleanup was off,
  /// failed or did not take it, and the text was typed without it.
  InstructionNotApplied,
  PasteUnread,
  PasteUnreadInsert,
  PasteReplaced,
}

impl NoticeKind {
  /// The notice a failed dictation gets, if any.
  pub const fn of(failure: Failure) -> Option<Self> {
    match failure {
      Failure::Microphone => Some(Self::Microphone),
      Failure::MicrophoneSilent => Some(Self::MicrophoneSilent),
      Failure::NothingHeard => Some(Self::NothingHeard),
      Failure::PasteUnread => Some(Self::PasteUnread),
      Failure::PasteUnreadInsert => Some(Self::PasteUnreadInsert),
      Failure::PasteReplaced => Some(Self::PasteReplaced),
      Failure::LidClosed => Some(Self::LidClosed),
      Failure::Accessibility
      | Failure::ModelMissing
      | Failure::Transcription
      | Failure::FocusChanged
      | Failure::FocusUnconfirmed
      | Failure::ShortcutHeld
      | Failure::ServerUpdate
      | Failure::AiNotPermitted
      | Failure::CloudTranscription
      | Failure::PasswordField => None,
    }
  }

  pub(crate) fn is_paste(self) -> bool {
    matches!(
      self,
      Self::PasteUnread | Self::PasteUnreadInsert | Self::PasteReplaced
    )
  }

  fn paste_shortcut(self, mac: bool) -> Option<&'static str> {
    match self {
      Self::PasteUnread if mac => Some("Command+V"),
      Self::PasteUnread => Some("Ctrl+V"),
      Self::PasteUnreadInsert => Some("Shift+Insert"),
      _ => None,
    }
  }

  const fn repeat_slot(self) -> Option<usize> {
    match self {
      Self::Microphone => Some(0),
      Self::NothingHeard => Some(1),
      Self::MicrophoneMissing => Some(2),
      Self::ModelWithdrawn => Some(3),
      Self::LengthLimit => Some(4),
      Self::InstructionNotApplied => Some(5),
      Self::MicrophoneSilent => Some(6),
      Self::LidClosed => Some(7),
      Self::CloudPartial => Some(8),
      // Each paste has different text to recover.
      Self::PasteUnread | Self::PasteUnreadInsert | Self::PasteReplaced => None,
    }
  }
}

/// Decides which failed dictations get a notice. Time is a monotonic offset
/// handed in by the caller, so the rule is tested without a clock.
#[derive(Debug, Default)]
pub struct NoticeGate {
  last_shown: [Option<Duration>; 9],
}

impl NoticeGate {
  /// The notice a dictation that failed with `failure` at `now` shows: one
  /// per failed attempt, with repeated settings advice throttled.
  #[cfg(test)]
  pub fn admit(&mut self, failure: Failure, now: Duration) -> Option<NoticeKind> {
    self.admit_kind(NoticeKind::of(failure)?, now)
  }

  /// `admit` for a notice that is not a failure.
  pub fn admit_kind(&mut self, kind: NoticeKind, now: Duration) -> Option<NoticeKind> {
    let Some(slot) = kind.repeat_slot() else {
      return Some(kind);
    };
    let last = &mut self.last_shown[slot];
    let due = last.is_none_or(|last| now.saturating_sub(last) >= REPEAT_WINDOW);
    if due {
      *last = Some(now);
    }
    due.then_some(kind)
  }
}

/// What the panel is showing.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Shown {
  kind: NoticeKind,
  input_device: Option<String>,
  /// The chosen microphone that was not connected.
  missing: Option<String>,
  /// Offer the "Type last dictation again" button on `PasteReplaced` only
  /// while this temporary in-memory dictation generation is still held.
  retype_generation: Option<u64>,
}

#[derive(Debug, Default)]
struct NoticeState {
  shown: Option<Shown>,
  /// Monotonic notice number: renewed on every notice and invalidated on close,
  /// so an earlier linger timer never closes a newer or reopened panel.
  epoch: u64,
}

/// The gate, the start of its clock, and the notice on screen, kept for the
/// life of the app.
pub struct DictationNotice {
  epoch: Instant,
  gate: Mutex<NoticeGate>,
  state: Mutex<NoticeState>,
}

impl Default for DictationNotice {
  fn default() -> Self {
    Self {
      epoch: Instant::now(),
      gate: Mutex::default(),
      state: Mutex::default(),
    }
  }
}

impl DictationNotice {
  fn admit(&self, kind: NoticeKind) -> Option<NoticeKind> {
    let now = self.epoch.elapsed();
    self
      .gate
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .admit_kind(kind, now)
  }

  fn set_shown(&self, shown: Shown) -> u64 {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    state.epoch = state.epoch.wrapping_add(1);
    state.shown = Some(shown);
    state.epoch
  }

  fn invalidate_epoch(&self) -> u64 {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    state.epoch = state.epoch.wrapping_add(1);
    state.epoch
  }

  #[allow(
    clippy::significant_drop_tightening,
    reason = "hold the notice lock across the close call so a concurrent notice cannot race between check and close"
  )]
  fn try_close_for_epoch(&self, epoch: u64, on_close: impl FnOnce()) -> bool {
    let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
    if state.epoch != epoch {
      return false;
    }
    state.epoch = state.epoch.wrapping_add(1);
    on_close();
    true
  }

  fn shown(&self) -> Option<Shown> {
    self
      .state
      .lock()
      .unwrap_or_else(|error| error.into_inner())
      .shown
      .clone()
  }
}

/// The one action the panel offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoticeFix {
  /// The OS has not asked for the microphone yet: ask now.
  Request,
  /// Open the OS page where the microphone is allowed.
  OpenSettings,
  /// Open the sound input settings, where the input device is chosen.
  OpenSound,
  /// Open Settings → Dictation on its microphone choice.
  ChooseMicrophone,
  /// Open Settings → Dictation, where the stella AI model is chosen.
  ChooseModel,
  /// Run the existing retype path into the currently focused field.
  Retype,
}

/// What the panel offers: `None` where this OS has nowhere to send the user.
pub const fn fix_for(
  kind: NoticeKind,
  status: PermissionStatus,
  has_settings_page: bool,
) -> Option<NoticeFix> {
  match (kind, status) {
    (NoticeKind::Microphone, PermissionStatus::NotDetermined) => {
      Some(NoticeFix::Request)
    }
    (NoticeKind::Microphone, _) if has_settings_page => Some(NoticeFix::OpenSettings),
    (NoticeKind::Microphone, _) => None,
    (NoticeKind::NothingHeard, _) if has_settings_page => Some(NoticeFix::OpenSound),
    (NoticeKind::NothingHeard, _) => None,
    (
      NoticeKind::MicrophoneMissing
      | NoticeKind::MicrophoneSilent
      | NoticeKind::LidClosed,
      _,
    ) => Some(NoticeFix::ChooseMicrophone),
    (NoticeKind::ModelWithdrawn, _) => Some(NoticeFix::ChooseModel),
    (
      NoticeKind::LengthLimit
      | NoticeKind::CloudPartial
      | NoticeKind::InstructionNotApplied
      | NoticeKind::PasteUnread
      | NoticeKind::PasteUnreadInsert
      | NoticeKind::PasteReplaced,
      _,
    ) => None,
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSnapshot {
  kind: NoticeKind,
  fix: Option<NoticeFix>,
  /// The input device the dictation listened to, as the OS names it.
  input_device: Option<String>,
  /// The chosen microphone that was not connected.
  missing: Option<String>,
  /// Generation of the temporary dictation offered by `NoticeFix::Retype`.
  #[serde(skip_serializing_if = "Option::is_none")]
  retype_generation: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoticeAction {
  Fix,
  /// Open Settings → Dictation on its microphone choice.
  ChooseMicrophone,
  Dismiss,
}

/// The catalogue keys of a notice's title and body.
pub const fn notice_text(
  kind: NoticeKind,
  microphone: PermissionStatus,
  mac: bool,
) -> (&'static str, &'static str) {
  match (kind, microphone) {
    (NoticeKind::MicrophoneSilent, _) => (
      "dictation.microphone.noSound",
      "dictation.notice.silentBody",
    ),
    (NoticeKind::PasteUnread | NoticeKind::PasteUnreadInsert, _) => (
      "dictation.notice.pasteTitle",
      "dictation.notice.pasteUnreadBody",
    ),
    (NoticeKind::PasteReplaced, _) => (
      "dictation.notice.pasteTitle",
      "dictation.notice.pasteReplacedBody",
    ),
    (NoticeKind::NothingHeard, _) => (
      "dictation.notice.nothingTitle",
      "dictation.notice.nothingBody",
    ),
    (NoticeKind::MicrophoneMissing, _) => (
      "dictation.notice.missingTitle",
      "dictation.notice.missingBody",
    ),
    (NoticeKind::LidClosed, _) => (
      "dictation.notice.lidClosedTitle",
      "dictation.notice.lidClosedBody",
    ),
    (NoticeKind::ModelWithdrawn, _) => {
      ("dictation.notice.modelTitle", "dictation.notice.modelBody")
    }
    (NoticeKind::LengthLimit, _) => {
      ("dictation.notice.limitTitle", "dictation.notice.limitBody")
    }
    (NoticeKind::CloudPartial, _) => (
      "dictation.notice.cloudPartialTitle",
      "dictation.notice.cloudPartialBody",
    ),
    (NoticeKind::InstructionNotApplied, _) => (
      "dictation.notice.instructionTitle",
      "dictation.notice.instructionBody",
    ),
    (NoticeKind::Microphone, PermissionStatus::NotDetermined) => {
      ("dictation.notice.title", "dictation.notice.allowBody")
    }
    (NoticeKind::Microphone, _) if mac => {
      ("dictation.notice.title", "dictation.notice.checkBodyMac")
    }
    (NoticeKind::Microphone, _) => {
      ("dictation.notice.title", "dictation.notice.checkBodyPc")
    }
  }
}

/// Settings → Dictation, focused on the microphone choice.
fn choose_microphone(app: &AppHandle) {
  crate::show_settings(app, crate::SettingsView::Microphone);
}

/// Settings → Dictation, where the stella AI model is chosen.
fn choose_model(app: &AppHandle) {
  crate::show_settings(
    app,
    crate::SettingsView::Tab(crate::PreferencesTab::Dictation),
  );
}

/// Opens Settings → Dictation when this notice's notification is clicked:
/// on the model choice for a withdrawn model, else on the microphone.
pub fn listen_for_clicks(app: &AppHandle) {
  use tauri_plugin_notification::NotificationExt;

  let handle = app.clone();
  crate::logging::best_effort(
    app.notification().on_action(move |performed| {
      if performed.notification().map(|shown| shown.id()) != Some(NOTIFICATION_ID) {
        return;
      }
      let kind = handle
        .state::<DictationNotice>()
        .shown()
        .map(|shown| shown.kind);
      match kind {
        // Keep focus where the speaker can paste.
        Some(
          NoticeKind::PasteUnread
          | NoticeKind::PasteUnreadInsert
          | NoticeKind::PasteReplaced,
        ) => {}
        Some(
          NoticeKind::ModelWithdrawn
          | NoticeKind::LengthLimit
          | NoticeKind::CloudPartial
          | NoticeKind::InstructionNotApplied,
        ) => {
          choose_model(&handle);
        }
        Some(
          NoticeKind::Microphone
          | NoticeKind::MicrophoneSilent
          | NoticeKind::NothingHeard
          | NoticeKind::MicrophoneMissing
          | NoticeKind::LidClosed,
        )
        | None => choose_microphone(&handle),
      }
    }),
    "dictation notice clicks are not heard",
  );
}

/// Shows the notice as a system notification; false where notifications
/// are off or could not be shown.
fn notify(app: &AppHandle, shown: &Shown) -> bool {
  use tauri_plugin_notification::NotificationExt;

  if permissions::status(app, Permission::Notifications) != PermissionStatus::Granted {
    return false;
  }
  let (title, body) = notice_text(
    shown.kind,
    permissions::status(app, Permission::Microphone),
    cfg!(target_os = "macos"),
  );
  let device = shown.input_device.as_deref().unwrap_or_default();
  let missing = shown.missing.as_deref().unwrap_or_default();
  // A fallback whose device has no name still says where it went.
  let using = if device.is_empty() {
    crate::i18n::t("dictation.microphone.systemDefault")
  } else {
    device
  };
  let shortcut = shown.kind.paste_shortcut(cfg!(target_os = "macos"));
  let vars = [
    ("device", using),
    ("missing", missing),
    ("shortcut", shortcut.unwrap_or_default()),
  ];
  let title = crate::i18n::t_fmt(title, &vars);
  let mut text = crate::i18n::t_fmt(body, &vars);
  if !device.is_empty()
    && !matches!(
      shown.kind,
      NoticeKind::MicrophoneMissing | NoticeKind::MicrophoneSilent
    )
  {
    text.push('\n');
    text.push_str(&crate::i18n::t_fmt("dictation.notice.inputDevice", &vars));
  }
  app
    .notification()
    .builder()
    .id(NOTIFICATION_ID)
    .title(title)
    .body(text)
    .show()
    .inspect_err(|error| tracing::warn!(%error, "dictation notice was not notified"))
    .is_ok()
}

/// Notifies an open notice panel to re-read its state (for example, when a
/// temporary in-memory dictation is dropped so the Retype button disappears).
pub fn refresh_panel(app: &AppHandle) {
  if app.get_webview_window(NOTICE_WINDOW_LABEL).is_some() {
    crate::logging::best_effort(
      app.emit_to(NOTICE_WINDOW_LABEL, CHANGED_EVENT, ()),
      "emit dictation notice refresh",
    );
  }
}

/// Called with every failed dictation; tells the speaker when the gate
/// admits it: a notification, else the panel, or an open panel brought up to
/// date.
pub fn on_failure(app: &AppHandle, failure: Failure, input_device: Option<String>) {
  on_failure_with_retype(app, failure, input_device, None);
}

pub(crate) fn notice_for_failure(
  failure: Failure,
  retype_generation: Option<u64>,
) -> Option<(NoticeKind, Option<u64>)> {
  if let Some(kind) = NoticeKind::of(failure) {
    Some((
      kind,
      retype_generation.filter(|_| kind == NoticeKind::PasteReplaced),
    ))
  } else {
    retype_generation.map(|generation| (NoticeKind::PasteReplaced, Some(generation)))
  }
}

pub fn on_failure_with_retype(
  app: &AppHandle,
  failure: Failure,
  input_device: Option<String>,
  retype_generation: Option<u64>,
) {
  if let Some((kind, retype_generation)) =
    notice_for_failure(failure, retype_generation)
  {
    tell(
      app,
      Shown {
        kind,
        input_device: if kind.is_paste() { None } else { input_device },
        missing: None,
        retype_generation,
      },
    );
  }
}

/// Called when a dictation found its chosen stella AI model withdrawn with
/// none of its class offered; this computer transcribes it instead.
pub fn on_model_withdrawn(app: &AppHandle) {
  tell(
    app,
    Shown {
      kind: NoticeKind::ModelWithdrawn,
      input_device: None,
      missing: None,
      retype_generation: None,
    },
  );
}

/// Called when a dictation reached its length limit and was transcribed up
/// to there.
pub fn on_length_limit(app: &AppHandle) {
  tell(
    app,
    Shown {
      kind: NoticeKind::LengthLimit,
      input_device: None,
      missing: None,
      retype_generation: None,
    },
  );
}

/// Called when stella AI did not answer for the end of a cloud-only
/// dictation and what it had already transcribed was inserted.
pub fn on_cloud_partial(app: &AppHandle) {
  tell(
    app,
    Shown {
      kind: NoticeKind::CloudPartial,
      input_device: None,
      missing: None,
      retype_generation: None,
    },
  );
}

/// Called once a dictation with a spoken instruction was typed without
/// it.
pub fn on_instruction_not_applied(app: &AppHandle) {
  tell(
    app,
    Shown {
      kind: NoticeKind::InstructionNotApplied,
      input_device: None,
      missing: None,
      retype_generation: None,
    },
  );
}

/// Called when the chosen microphone was not connected at the press and
/// `using`, the system default, records instead.
pub fn on_missing_microphone(app: &AppHandle, missing: &str, using: Option<String>) {
  tell(
    app,
    Shown {
      kind: NoticeKind::MicrophoneMissing,
      input_device: using,
      missing: Some(missing.to_string()),
      retype_generation: None,
    },
  );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PanelAction {
  EmitChanged,
  None,
  Show,
}

const fn panel_action(notified: bool, panel_open: bool) -> PanelAction {
  if panel_open {
    PanelAction::EmitChanged
  } else if notified {
    PanelAction::None
  } else {
    PanelAction::Show
  }
}

fn tell_with(
  notice: &DictationNotice,
  shown: Shown,
  notify: impl FnOnce(&Shown) -> bool,
  panel_open: impl FnOnce() -> bool,
  on_emit: impl FnOnce(),
  on_show: impl FnOnce(u64),
  on_schedule: impl FnOnce(u64),
) -> Option<u64> {
  notice.admit(shown.kind)?;
  let notified = notify(&shown);
  let epoch = notice.set_shown(shown);
  let action = panel_action(notified, panel_open());
  match action {
    PanelAction::EmitChanged => {
      on_emit();
      on_schedule(epoch);
    }
    PanelAction::None => {}
    PanelAction::Show => on_show(epoch),
  }
  Some(epoch)
}

fn tell(app: &AppHandle, shown: Shown) {
  let notice = app.state::<DictationNotice>();
  let _ = tell_with(
    &notice,
    shown,
    |shown| shown.retype_generation.is_none() && notify(app, shown),
    || app.get_webview_window(NOTICE_WINDOW_LABEL).is_some(),
    || {
      crate::logging::best_effort(
        app.emit_to(NOTICE_WINDOW_LABEL, CHANGED_EVENT, ()),
        "emit dictation notice change",
      );
    },
    |epoch| show(app, epoch),
    |epoch| schedule_close(app, epoch),
  );
}

fn show(app: &AppHandle, epoch: u64) {
  let size = LogicalSize::new(WIDTH, HEIGHT);
  let mut builder = crate::app_window::builder(
    app,
    NOTICE_WINDOW_LABEL,
    "index.html",
    crate::app_window::WindowKind::Panel,
  )
  .title("stella desktop")
  .inner_size(size.width, size.height)
  .resizable(false)
  .decorations(false)
  .transparent(true)
  .shadow(true)
  .always_on_top(true)
  .focused(false)
  .skip_taskbar(true);
  if let Some(area) = crate::window_placement::target_work_area(app) {
    let origin = crate::window_placement::centered_origin(area, size);
    let y = (area.y + area.height - HEIGHT - BOTTOM_GAP).max(area.y);
    builder = builder.position(origin.x, y);
  }
  if builder.build().is_err() {
    tracing::warn!("dictation notice could not be created");
    return;
  }
  schedule_close(app, epoch);
}

fn schedule_close(app: &AppHandle, epoch: u64) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(LINGER).await;
    close_if_current(&app, epoch);
  });
}

fn close_if_current(app: &AppHandle, epoch: u64) {
  // Check, invalidate, and close under the same state lock so a notice
  // arriving in between cannot be closed by an earlier timer.
  let _ = app
    .state::<DictationNotice>()
    .try_close_for_epoch(epoch, || {
      if let Some(window) = app.get_webview_window(NOTICE_WINDOW_LABEL)
        && window.close().is_err()
      {
        tracing::warn!("dictation notice could not be closed");
      }
    });
}

fn close(app: &AppHandle) {
  app.state::<DictationNotice>().invalidate_epoch();
  if let Some(window) = app.get_webview_window(NOTICE_WINDOW_LABEL)
    && window.close().is_err()
  {
    tracing::warn!("dictation notice could not be closed");
  }
}

fn snapshot_for(
  shown: Option<Shown>,
  requested: Option<NoticeKind>,
  permission: PermissionStatus,
  has_settings_page: bool,
  generation_held: impl FnOnce(u64) -> bool,
) -> NoticeSnapshot {
  let kind = requested.unwrap_or_else(|| {
    shown
      .as_ref()
      .map_or(NoticeKind::Microphone, |shown| shown.kind)
  });
  let matching = shown.filter(|shown| shown.kind == kind);
  let held_generation = if kind == NoticeKind::PasteReplaced {
    matching
      .as_ref()
      .and_then(|shown| shown.retype_generation)
      .filter(|&gen_id| generation_held(gen_id))
  } else {
    None
  };
  let fix = if held_generation.is_some() {
    Some(NoticeFix::Retype)
  } else {
    fix_for(kind, permission, has_settings_page)
  };
  NoticeSnapshot {
    kind,
    fix,
    input_device: matching
      .as_ref()
      .and_then(|shown| shown.input_device.clone()),
    missing: matching.and_then(|shown| shown.missing),
    retype_generation: held_generation,
  }
}

fn action_kind(shown: Option<&Shown>, requested: Option<NoticeKind>) -> NoticeKind {
  requested.unwrap_or_else(|| shown.map_or(NoticeKind::Microphone, |shown| shown.kind))
}

#[tauri::command]
pub async fn dictation_notice_get_state(
  app: AppHandle,
  kind: Option<NoticeKind>,
) -> Result<NoticeSnapshot, String> {
  let shown = app.state::<DictationNotice>().shown();
  let permission = permissions::status(&app, Permission::Microphone);
  #[cfg(dictation)]
  let is_held = match shown.as_ref().and_then(|shown| shown.retype_generation) {
    Some(generation) => {
      let app = app.clone();
      tokio::task::spawn_blocking(move || {
        crate::dictation::is_temporary_generation_held(&app, generation)
      })
      .await
      .unwrap_or(false)
    }
    None => false,
  };
  #[cfg(not(dictation))]
  let is_held = false;
  Ok(snapshot_for(
    shown,
    kind,
    permission,
    HAS_SETTINGS_PAGE,
    |_| is_held,
  ))
}

#[tauri::command]
pub async fn dictation_notice_respond(
  app: AppHandle,
  action: NoticeAction,
  kind: Option<NoticeKind>,
  generation: Option<u64>,
) -> Result<(), String> {
  close(&app);
  match action {
    NoticeAction::Dismiss => return Ok(()),
    NoticeAction::ChooseMicrophone => {
      choose_microphone(&app);
      return Ok(());
    }
    NoticeAction::Fix => {}
  }
  let shown = app.state::<DictationNotice>().shown();
  let kind = action_kind(shown.as_ref(), kind);
  let fix_app = app.clone();
  tauri::async_runtime::spawn_blocking(move || match kind {
    NoticeKind::Microphone => permissions::request(&fix_app, Permission::Microphone),
    NoticeKind::NothingHeard => open_sound_input_settings(),
    NoticeKind::MicrophoneMissing
    | NoticeKind::MicrophoneSilent
    | NoticeKind::LidClosed => {
      choose_microphone(&fix_app);
      Ok(())
    }
    NoticeKind::ModelWithdrawn => {
      choose_model(&fix_app);
      Ok(())
    }
    NoticeKind::PasteReplaced => {
      // Only honor the generation the clicked notice was drawn for; a newer
      // notice arriving just before the click never types dictation 2.
      #[cfg(dictation)]
      if let Some(clicked_generation) = generation {
        crate::dictation::retype_temporary_generation(&fix_app, clicked_generation);
      }
      #[cfg(not(dictation))]
      let _ = generation;
      Ok(())
    }
    // Offers nothing to fix.
    NoticeKind::LengthLimit
    | NoticeKind::CloudPartial
    | NoticeKind::InstructionNotApplied
    | NoticeKind::PasteUnread
    | NoticeKind::PasteUnreadInsert => Ok(()),
  })
  .await
  .map_err(crate::logging::with_cause_logged(
    "dictation notice action could not run",
  ))?
}

/// The sound input settings.
fn open_sound_input_settings() -> Result<(), String> {
  #[cfg(any(target_os = "macos", target_os = "windows"))]
  {
    permissions::open_first_page(&SOUND_INPUT_URLS)
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    Err("this computer has no sound settings page to open".to_string())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const fn at(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
  }

  #[test]
  fn a_microphone_failure_shows_one_notice() {
    let mut gate = NoticeGate::default();

    assert_eq!(
      gate.admit(Failure::Microphone, at(100)),
      Some(NoticeKind::Microphone)
    );
    // Holding the key again with the microphone still off adds nothing.
    assert_eq!(gate.admit(Failure::Microphone, at(101)), None);
    assert_eq!(gate.admit(Failure::Microphone, at(129)), None);
  }

  #[test]
  fn a_failure_after_the_repeat_window_shows_the_notice_again() {
    let mut gate = NoticeGate::default();
    assert!(gate.admit(Failure::Microphone, at(100)).is_some());

    assert!(gate.admit(Failure::Microphone, at(130)).is_some());
    // The window restarts from the notice just shown.
    assert!(gate.admit(Failure::Microphone, at(140)).is_none());
  }

  #[test]
  fn a_dictation_that_heard_no_speech_shows_its_own_notice_once() {
    let mut gate = NoticeGate::default();
    assert!(gate.admit(Failure::Microphone, at(100)).is_some());

    // A different outcome is news even inside the microphone's window.
    assert_eq!(
      gate.admit(Failure::NothingHeard, at(105)),
      Some(NoticeKind::NothingHeard)
    );
    assert_eq!(gate.admit(Failure::NothingHeard, at(110)), None);
    assert_eq!(
      gate.admit(Failure::NothingHeard, at(135)),
      Some(NoticeKind::NothingHeard)
    );
  }

  #[test]
  fn only_an_unread_paste_still_on_the_clipboard_offers_the_target_shortcut() {
    let mut gate = NoticeGate::default();
    for (failure, kind, mac, shortcut) in [
      (
        Failure::PasteUnread,
        NoticeKind::PasteUnread,
        true,
        Some("Command+V"),
      ),
      (
        Failure::PasteUnread,
        NoticeKind::PasteUnread,
        false,
        Some("Ctrl+V"),
      ),
      (
        Failure::PasteUnreadInsert,
        NoticeKind::PasteUnreadInsert,
        false,
        Some("Shift+Insert"),
      ),
      (
        Failure::PasteReplaced,
        NoticeKind::PasteReplaced,
        false,
        None,
      ),
    ] {
      assert_eq!(kind.paste_shortcut(mac), shortcut);
      assert_eq!(gate.admit(failure, at(100)), Some(kind));
      assert_eq!(gate.admit(failure, at(101)), Some(kind));
      assert_eq!(fix_for(kind, PermissionStatus::Denied, true), None);
      let (title, body) = notice_text(kind, PermissionStatus::Denied, mac);
      for locale in crate::i18n::shipped_locales() {
        assert!(!crate::i18n::message_in(locale, title).unwrap().is_empty());
        let message = crate::i18n::message_in(locale, body).unwrap();
        assert!(!message.is_empty());
        assert_eq!(
          message.contains("{shortcut}"),
          shortcut.is_some(),
          "{locale}"
        );
      }
    }
  }

  #[test]
  fn other_failures_show_no_notice_and_leave_the_next_one_due() {
    let mut gate = NoticeGate::default();
    for failure in [
      Failure::Accessibility,
      Failure::ModelMissing,
      Failure::Transcription,
      Failure::FocusChanged,
      Failure::FocusUnconfirmed,
      Failure::ShortcutHeld,
      Failure::ServerUpdate,
      Failure::AiNotPermitted,
      Failure::CloudTranscription,
      Failure::PasswordField,
    ] {
      assert_eq!(gate.admit(failure, at(100)), None, "{failure:?}");
    }

    assert!(gate.admit(Failure::Microphone, at(100)).is_some());
    assert!(gate.admit(Failure::NothingHeard, at(100)).is_some());
  }

  #[test]
  fn an_unasked_microphone_is_asked_for_and_any_other_is_sent_to_settings() {
    assert_eq!(
      fix_for(
        NoticeKind::Microphone,
        PermissionStatus::NotDetermined,
        true
      ),
      Some(NoticeFix::Request)
    );
    for status in [
      PermissionStatus::Denied,
      PermissionStatus::Granted,
      PermissionStatus::NotApplicable,
    ] {
      assert_eq!(
        fix_for(NoticeKind::Microphone, status, true),
        Some(NoticeFix::OpenSettings)
      );
      assert_eq!(fix_for(NoticeKind::Microphone, status, false), None);
    }
  }

  #[test]
  fn no_speech_sends_the_speaker_to_the_sound_input_settings() {
    for status in [PermissionStatus::Granted, PermissionStatus::NotDetermined] {
      assert_eq!(
        fix_for(NoticeKind::NothingHeard, status, true),
        Some(NoticeFix::OpenSound)
      );
      assert_eq!(fix_for(NoticeKind::NothingHeard, status, false), None);
    }
  }

  #[test]
  fn a_missing_microphone_is_told_once_and_leads_to_the_choice() {
    let mut gate = NoticeGate::default();
    let missing = NoticeKind::MicrophoneMissing;
    assert_eq!(gate.admit_kind(missing, at(100)), Some(missing));
    assert_eq!(gate.admit_kind(missing, at(110)), None);
    // A failure of the same dictation is still told.
    assert!(gate.admit(Failure::NothingHeard, at(110)).is_some());
    assert_eq!(
      fix_for(missing, PermissionStatus::Granted, false),
      Some(NoticeFix::ChooseMicrophone)
    );
    assert_eq!(
      notice_text(missing, PermissionStatus::Granted, true),
      (
        "dictation.notice.missingTitle",
        "dictation.notice.missingBody"
      )
    );
  }

  #[test]
  fn each_notice_says_what_happened_and_what_to_check() {
    assert_eq!(
      notice_text(
        NoticeKind::Microphone,
        PermissionStatus::NotDetermined,
        true
      ),
      ("dictation.notice.title", "dictation.notice.allowBody")
    );
    assert_eq!(
      notice_text(NoticeKind::Microphone, PermissionStatus::Denied, true),
      ("dictation.notice.title", "dictation.notice.checkBodyMac")
    );
    assert_eq!(
      notice_text(NoticeKind::Microphone, PermissionStatus::Granted, false),
      ("dictation.notice.title", "dictation.notice.checkBodyPc")
    );
    assert_eq!(
      notice_text(NoticeKind::NothingHeard, PermissionStatus::Granted, true),
      (
        "dictation.notice.nothingTitle",
        "dictation.notice.nothingBody"
      )
    );
  }

  #[test]
  fn a_silent_microphone_names_the_input_and_offers_another_microphone() {
    let kind = NoticeKind::of(Failure::MicrophoneSilent).unwrap();
    // The classified failure remains the same if permissions change later.
    for status in [
      PermissionStatus::Granted,
      PermissionStatus::Denied,
      PermissionStatus::NotDetermined,
    ] {
      for has_settings_page in [false, true] {
        assert_eq!(
          fix_for(kind, status, has_settings_page),
          Some(NoticeFix::ChooseMicrophone)
        );
        assert_eq!(
          notice_text(kind, status, has_settings_page),
          (
            "dictation.microphone.noSound",
            "dictation.notice.silentBody"
          )
        );
      }
    }
  }

  #[test]
  fn a_dictation_cut_at_its_length_limit_is_told_once_and_offers_no_fix() {
    let mut gate = NoticeGate::default();
    assert_eq!(
      gate.admit_kind(NoticeKind::LengthLimit, at(100)),
      Some(NoticeKind::LengthLimit)
    );
    assert_eq!(gate.admit_kind(NoticeKind::LengthLimit, at(110)), None);
    for status in [PermissionStatus::Granted, PermissionStatus::Denied] {
      assert_eq!(fix_for(NoticeKind::LengthLimit, status, true), None);
    }
    assert_eq!(
      notice_text(NoticeKind::LengthLimit, PermissionStatus::Granted, true),
      ("dictation.notice.limitTitle", "dictation.notice.limitBody")
    );
  }

  #[test]
  fn a_cloud_partial_dictation_is_told_once_and_offers_no_fix() {
    let mut gate = NoticeGate::default();
    assert_eq!(NoticeKind::of(Failure::CloudTranscription), None);
    assert_eq!(
      gate.admit_kind(NoticeKind::CloudPartial, at(100)),
      Some(NoticeKind::CloudPartial)
    );
    assert_eq!(gate.admit_kind(NoticeKind::CloudPartial, at(110)), None);
    assert_eq!(
      gate.admit_kind(NoticeKind::LengthLimit, at(110)),
      Some(NoticeKind::LengthLimit)
    );
    for status in [PermissionStatus::Granted, PermissionStatus::Denied] {
      assert_eq!(fix_for(NoticeKind::CloudPartial, status, true), None);
    }
    assert_eq!(
      notice_text(NoticeKind::CloudPartial, PermissionStatus::Granted, true),
      (
        "dictation.notice.cloudPartialTitle",
        "dictation.notice.cloudPartialBody"
      )
    );
    assert_eq!(
      serde_json::to_value(NoticeSnapshot {
        kind: NoticeKind::CloudPartial,
        fix: None,
        input_device: None,
        missing: None,
        retype_generation: None,
      })
      .unwrap(),
      serde_json::json!({
        "kind": "cloudPartial",
        "fix": null,
        "inputDevice": null,
        "missing": null,
      })
    );
  }

  #[test]
  fn a_closed_lid_is_told_once_and_leads_to_the_microphone_choice() {
    let mut gate = NoticeGate::default();
    assert_eq!(
      gate.admit(Failure::LidClosed, at(100)),
      Some(NoticeKind::LidClosed)
    );
    assert_eq!(gate.admit(Failure::LidClosed, at(110)), None);
    assert!(gate.admit(Failure::Microphone, at(110)).is_some());
    for status in [
      PermissionStatus::NotDetermined,
      PermissionStatus::Denied,
      PermissionStatus::Granted,
      PermissionStatus::NotApplicable,
    ] {
      assert_eq!(
        fix_for(NoticeKind::LidClosed, status, false),
        Some(NoticeFix::ChooseMicrophone)
      );
      assert_eq!(
        fix_for(NoticeKind::LidClosed, status, true),
        Some(NoticeFix::ChooseMicrophone)
      );
    }
    assert_eq!(
      notice_text(NoticeKind::LidClosed, PermissionStatus::Granted, true),
      (
        "dictation.notice.lidClosedTitle",
        "dictation.notice.lidClosedBody"
      )
    );
    assert_eq!(
      serde_json::to_value(NoticeSnapshot {
        kind: NoticeKind::LidClosed,
        fix: Some(NoticeFix::ChooseMicrophone),
        input_device: None,
        missing: None,
        retype_generation: None,
      })
      .unwrap(),
      serde_json::json!({
        "kind": "lidClosed",
        "fix": "chooseMicrophone",
        "inputDevice": null,
        "missing": null,
      })
    );
  }

  #[test]
  fn every_notice_text_is_in_every_locale() {
    for key in [
      "dictation.notice.title",
      "dictation.notice.allowBody",
      "dictation.notice.checkBodyMac",
      "dictation.notice.checkBodyPc",
      "dictation.notice.nothingTitle",
      "dictation.notice.nothingBody",
      "dictation.microphone.noSound",
      "dictation.notice.silentBody",
      "dictation.notice.inputDevice",
      "dictation.notice.missingTitle",
      "dictation.notice.missingBody",
      "dictation.notice.lidClosedTitle",
      "dictation.notice.lidClosedBody",
      "dictation.notice.chooseMicrophone",
      "dictation.notice.limitTitle",
      "dictation.notice.limitBody",
      "dictation.notice.cloudPartialTitle",
      "dictation.notice.cloudPartialBody",
    ] {
      assert!(
        crate::i18n::locales_missing(key).is_empty(),
        "missing {key}"
      );
    }
  }

  #[test]
  fn the_panel_reads_its_state_by_string_name() {
    assert_eq!(
      serde_json::to_value(NoticeSnapshot {
        kind: NoticeKind::NothingHeard,
        fix: Some(NoticeFix::OpenSound),
        input_device: Some("AirPods Pro 3".to_string()),
        missing: None,
        retype_generation: None,
      })
      .unwrap(),
      serde_json::json!({
        "kind": "nothingHeard",
        "fix": "openSound",
        "inputDevice": "AirPods Pro 3",
        "missing": null,
      })
    );
    assert_eq!(
      serde_json::from_value::<NoticeAction>(serde_json::json!("fix")).unwrap(),
      NoticeAction::Fix
    );
  }

  #[test]
  fn a_rate_limited_lid_closed_notice_still_gets_the_lid_closed_action() {
    let mut gate = NoticeGate::default();
    let mut shown = None;
    let mut record = |failure: Failure, device: Option<&str>, now: Duration| {
      if let Some(kind) = gate.admit(failure, now) {
        shown = Some(Shown {
          kind,
          input_device: device.map(str::to_string),
          missing: None,
          retype_generation: None,
        });
      }
    };

    record(Failure::LidClosed, None, at(0));
    record(Failure::NothingHeard, Some("USB Mic"), at(5));
    // Within REPEAT_WINDOW (30s): the repeated LidClosed notice is held back,
    // so `shown` still carries NothingHeard.
    record(Failure::LidClosed, None, at(10));
    assert_eq!(
      shown.as_ref().map(|entry| entry.kind),
      Some(NoticeKind::NothingHeard)
    );

    let snapshot = snapshot_for(
      shown.clone(),
      Some(NoticeKind::LidClosed),
      PermissionStatus::Granted,
      true,
      |_| false,
    );
    assert_eq!(
      snapshot,
      NoticeSnapshot {
        kind: NoticeKind::LidClosed,
        fix: Some(NoticeFix::ChooseMicrophone),
        input_device: None,
        missing: None,
        retype_generation: None,
      }
    );
    assert_eq!(
      action_kind(shown.as_ref(), Some(NoticeKind::LidClosed)),
      NoticeKind::LidClosed
    );
  }

  #[test]
  fn paste_replaced_offers_retype_only_while_its_generation_is_held() {
    let without = snapshot_for(
      Some(Shown {
        kind: NoticeKind::PasteReplaced,
        input_device: None,
        missing: None,
        retype_generation: None,
      }),
      None,
      PermissionStatus::Granted,
      true,
      |_| true,
    );
    assert_eq!(without.fix, None);

    let with_held = snapshot_for(
      Some(Shown {
        kind: NoticeKind::PasteReplaced,
        input_device: None,
        missing: None,
        retype_generation: Some(42),
      }),
      None,
      PermissionStatus::Granted,
      true,
      |generation| generation == 42,
    );
    assert_eq!(with_held.fix, Some(NoticeFix::Retype));
    assert_eq!(with_held.retype_generation, Some(42));

    // Once that generation is dropped or replaced by another generation, the
    // button disappears at once.
    let after_drop = snapshot_for(
      Some(Shown {
        kind: NoticeKind::PasteReplaced,
        input_device: None,
        missing: None,
        retype_generation: Some(42),
      }),
      None,
      PermissionStatus::Granted,
      true,
      |generation| generation == 43,
    );
    assert_eq!(after_drop.fix, None);

    // Click carrying kind = PasteReplaced never runs another notice's action
    // even if a different notice (e.g. Microphone) replaced `shown` first.
    let newer_mic = Shown {
      kind: NoticeKind::Microphone,
      input_device: None,
      missing: None,
      retype_generation: None,
    };
    assert_eq!(
      action_kind(Some(&newer_mic), Some(NoticeKind::PasteReplaced)),
      NoticeKind::PasteReplaced
    );
    // Notification clicks passing no kind keep today's behavior.
    assert_eq!(action_kind(Some(&newer_mic), None), NoticeKind::Microphone);

    // An open panel always receives the changed event even if a new notice
    // also went out as a system notification.
    assert_eq!(panel_action(true, true), PanelAction::EmitChanged);
    assert_eq!(panel_action(false, true), PanelAction::EmitChanged);
    assert_eq!(panel_action(true, false), PanelAction::None);
    assert_eq!(panel_action(false, false), PanelAction::Show);
  }

  #[test]
  fn a_repeat_the_gate_refuses_sends_no_system_notification() {
    let notice = DictationNotice::default();
    let mut notified = 0usize;
    for _ in 0..2 {
      tell_with(
        &notice,
        Shown {
          kind: NoticeKind::Microphone,
          input_device: None,
          missing: None,
          retype_generation: None,
        },
        |_shown| {
          notified += 1;
          true
        },
        || false,
        || {},
        |_epoch| {},
        |_epoch| {},
      );
    }
    assert_eq!(notified, 1);
  }

  #[test]
  fn close_timer_renews_on_open_panel_and_ignores_stale_epochs() {
    let notice = DictationNotice::default();
    let mut shown_epochs = Vec::new();
    let mut emitted = 0usize;
    let mut scheduled = Vec::new();

    // First notice opens the panel via Show.
    let e1 = tell_with(
      &notice,
      Shown {
        kind: NoticeKind::PasteReplaced,
        input_device: None,
        missing: None,
        retype_generation: Some(1),
      },
      |_shown| false,
      || false,
      || emitted += 1,
      |epoch| shown_epochs.push(epoch),
      |epoch| scheduled.push(epoch),
    )
    .expect("admitted");
    assert_eq!(shown_epochs, vec![e1]);
    assert_eq!(emitted, 0);

    // Second notice on an open panel takes EmitChanged and MUST schedule a fresh timer.
    let e2 = tell_with(
      &notice,
      Shown {
        kind: NoticeKind::PasteReplaced,
        input_device: None,
        missing: None,
        retype_generation: Some(2),
      },
      |_shown| false,
      || true,
      || emitted += 1,
      |epoch| shown_epochs.push(epoch),
      |epoch| scheduled.push(epoch),
    )
    .expect("admitted");
    assert_ne!(e1, e2);
    assert_eq!(emitted, 1);
    assert_eq!(
      scheduled,
      vec![e2],
      "EmitChanged arm of tell must schedule a fresh close timer for the new epoch"
    );

    // Stale timer e1 cannot close e2.
    let mut closed = 0usize;
    assert!(!notice.try_close_for_epoch(e1, || closed += 1));
    assert_eq!(closed, 0);

    // Dismissing invalidates e2; reopening gets e3; neither e1 nor e2 can close e3.
    notice.invalidate_epoch();
    assert!(!notice.try_close_for_epoch(e2, || closed += 1));
    let e3 = notice.set_shown(Shown {
      kind: NoticeKind::PasteReplaced,
      input_device: None,
      missing: None,
      retype_generation: Some(3),
    });
    assert_ne!(e2, e3);
    assert!(!notice.try_close_for_epoch(e1, || closed += 1));
    assert!(!notice.try_close_for_epoch(e2, || closed += 1));
    assert_eq!(closed, 0);
    // Current timer e3 closes once and invalidates itself atomically.
    assert!(notice.try_close_for_epoch(e3, || closed += 1));
    assert_eq!(closed, 1);
    assert!(!notice.try_close_for_epoch(e3, || closed += 1));
  }

  #[test]
  fn accessibility_fallback_with_held_generation_shows_recovery_notice() {
    // Reported failure remains Accessibility (NoticeKind::of is still None),
    // but when this delivery held a temporary generation, show PasteReplaced
    // bound to that exact generation.
    assert_eq!(NoticeKind::of(Failure::Accessibility), None);
    assert_eq!(
      notice_for_failure(Failure::Accessibility, Some(42)),
      Some((NoticeKind::PasteReplaced, Some(42)))
    );
    assert_eq!(notice_for_failure(Failure::Accessibility, None), None);
    assert_eq!(
      notice_for_failure(Failure::PasteReplaced, Some(7)),
      Some((NoticeKind::PasteReplaced, Some(7)))
    );
  }
}
