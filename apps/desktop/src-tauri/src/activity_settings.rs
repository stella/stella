//! Activity settings commands, for the activity window and the Settings
//! window. Every command takes an [`ActivitySettingsCaller`]: these change
//! settings or delete history, and the one read returns settings and the
//! names of one day's apps, never the timeline. What setup also offers
//! lives in `activity_setup`. Every change announces itself through
//! `activity::emit_changed`, so both windows and the tray read again.

use chrono::Utc;
use tauri::{AppHandle, State};

use crate::{
  activity::{
    self, ActivityAppDetailCapture, ActivityAppState, ActivityCalendarSource,
    ActivityDeletionError, ActivityDeletionOutcome, ActivityDeletionRecovery,
    ActivityHistoryDisposition, ActivityOtherHistoryRecovery, ActivityRetention,
    ActivitySettingsSnapshot,
  },
  activity_commands::{lock_error, update},
  activity_details,
  activity_scoped_exclusions::ScopedExclusion,
  foreground_app::AppExclusion,
  local_window::ActivitySettingsCaller,
};

#[tauri::command]
pub fn activity_get_settings(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  date: Option<String>,
) -> Result<ActivitySettingsSnapshot, String> {
  let now = Utc::now();
  let date = match date {
    Some(date) => activity::parse_date(&date)?,
    None => now.with_timezone(&chrono::Local).date_naive(),
  };
  let capture_details = {
    let manager = state.lock().map_err(lock_error)?;
    caller.require_current(&app)?;
    manager.require_caller(&caller)?;
    manager.capture_details()
  };
  let details_access = activity_details::access_status(capture_details);
  let manager = state.lock().map_err(lock_error)?;
  caller.require_current(&app)?;
  manager.require_caller(&caller)?;
  let other_account_history_days = manager.other_account_history_days()?;
  let mut snapshot = manager.settings_snapshot(
    date,
    now,
    &caller,
    other_account_history_days,
    details_access,
  );
  drop(manager);
  snapshot.resolve_app_visuals();
  snapshot.add_capture(&app, caller.account_binding());
  Ok(snapshot)
}

/// Where the day review reads calendar events from; `off` stops every read.
#[tauri::command]
pub fn activity_set_calendar_source(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  source: ActivityCalendarSource,
) -> Result<(), String> {
  update(&app, &state, &caller, |manager| {
    manager.set_calendar_source(source)
  })
}

#[tauri::command]
pub fn activity_set_retention(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  retention: ActivityRetention,
) -> Result<(), String> {
  update(&app, &state, &caller, |manager| {
    manager.set_retention(retention, Utc::now())
  })
}

#[tauri::command]
pub fn activity_exclude_app(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  identifier: String,
  name: String,
  history: ActivityHistoryDisposition,
) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
  let outcome = update(&app, &state, &caller, |manager| {
    manager.exclude_app(&identifier, &name, history)
  });
  if outcome.is_err() {
    // A failed write can come after the app went on the list: the windows
    // read what was really saved.
    activity::emit_changed(&app);
  }
  outcome
}

#[tauri::command]
pub fn activity_remove_app_exclusion(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  identifier: String,
) -> Result<(), String> {
  update(&app, &state, &caller, |manager| {
    manager.remove_exclusion(&identifier)
  })
}

#[tauri::command]
pub fn activity_delete_day(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  date: String,
) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
  let date = activity::parse_date(&date)?;
  update(&app, &state, &caller, |manager| manager.delete_day(date))
}

#[tauri::command]
pub async fn activity_delete_all(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  recovery: ActivityDeletionRecovery,
) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
  let _confirmation = crate::time_entry_commands::BATCH_CONFIRMATION.lock().await;
  update(&app, &state, &caller, |manager| {
    manager.delete_all(recovery)
  })
}

#[tauri::command]
pub fn activity_delete_other_account_history(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  recovery: ActivityOtherHistoryRecovery,
) -> Result<ActivityDeletionOutcome, ActivityDeletionError> {
  update(&app, &state, &caller, |manager| {
    manager.delete_other_account_history(recovery)
  })
}

#[tauri::command]
pub fn activity_set_app_detail_capture(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  identifier: String,
  name: String,
  mode: ActivityAppDetailCapture,
) -> Result<(), String> {
  update(&app, &state, &caller, |manager| {
    manager.set_app_detail_capture(&identifier, &name, mode, Utc::now())
  })
}

#[tauri::command]
pub fn activity_set_scoped_exclusion(
  caller: ActivitySettingsCaller,
  app_handle: AppHandle,
  state: State<'_, ActivityAppState>,
  app: AppExclusion,
  keyword: String,
  enabled: bool,
) -> Result<(), String> {
  let rule = ScopedExclusion::new(&app, &keyword)?;
  update(&app_handle, &state, &caller, |manager| {
    manager.set_scoped_exclusion(rule, enabled, Utc::now())
  })
}

#[tauri::command]
pub fn activity_preview_scoped_exclusion(
  caller: ActivitySettingsCaller,
  app_handle: AppHandle,
  state: State<'_, ActivityAppState>,
  app: AppExclusion,
  keyword: String,
  date: String,
) -> Result<usize, String> {
  let date = activity::parse_date(&date)?;
  let rule = ScopedExclusion::new(&app, &keyword)?;
  let manager = state.lock().map_err(lock_error)?;
  caller.require_current(&app_handle)?;
  manager.require_caller(&caller)?;
  manager.scoped_exclusion_preview(date, &rule)
}

#[tauri::command]
pub fn activity_open_accessibility_settings(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
) -> Result<(), String> {
  let manager = state.lock().map_err(lock_error)?;
  caller.require_current(&app)?;
  manager.require_caller(&caller)?;
  drop(manager);
  activity_details::open_accessibility_settings()
}

#[tauri::command]
pub fn activity_set_browser_title_capture(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  identifier: String,
  name: String,
  enabled: bool,
) -> Result<(), String> {
  update(&app, &state, &caller, |manager| {
    manager.set_browser_title_capture(&identifier, &name, enabled, Utc::now())
  })
}
