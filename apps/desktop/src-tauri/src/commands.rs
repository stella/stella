use crate::logging::best_effort;
use std::sync::Arc;
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

use crate::session_manager::SessionManager;
use crate::types::{AppSnapshot, DesktopNotificationPreferences};

pub type AppState = Arc<Mutex<SessionManager>>;

fn stella_account_url(linked_self_host_origin: Option<&str>) -> String {
  let default_web_origin = crate::config::default_connect_target().1;
  format!(
    "{}/settings/account/connections",
    linked_self_host_origin.unwrap_or(&default_web_origin)
  )
}

/// The API and web origin a new browser connection goes to: the selected
/// self-hosted server, else the build's own server. A remembered self-hosted
/// link without a selected server has no API to connect to yet.
fn browser_connect_target_from(
  selected: Option<&crate::types::TrustedSelfHostConnection>,
  remembered_self_host: bool,
) -> Result<(String, String), String> {
  match selected {
    Some(connection) => Ok((
      connection.api_base_url.clone(),
      connection.web_origin.clone(),
    )),
    None if remembered_self_host => {
      Err("Reconnect the self-hosted desktop server to select its API".into())
    }
    None => Ok(crate::config::default_connect_target()),
  }
}

pub(crate) fn browser_connect_target(
  manager: &SessionManager,
) -> Result<(String, String), String> {
  browser_connect_target_from(
    manager.selected_self_host_connection(),
    manager.linked_self_host_origin().is_some(),
  )
}

/// The server the account card names for a new connection. It is always the
/// server `open_stella_account` would open, or the remembered self-hosted one
/// that has to be reconnected first.
pub(crate) fn browser_connect_server(manager: &SessionManager) -> String {
  match browser_connect_target(manager) {
    Ok((_, web_origin)) => web_origin,
    Err(_) => manager
      .linked_self_host_origin()
      .map_or_else(|| crate::config::default_connect_target().1, str::to_owned),
  }
}

#[tauri::command]
pub async fn get_state(
  state: State<'_, AppState>,
  account: State<'_, crate::account::AccountState>,
) -> Result<AppSnapshot, String> {
  let crate::account::SessionAccountRead {
    manager: mut mgr,
    current,
    lease: _lease,
  } = crate::account::read_session_account(&account, &state).await;
  let current = current?;
  mgr
    .set_account_owner(
      current
        .as_ref()
        .map(crate::document_sessions::AccountOwner::for_account),
    )
    .await?;
  drop(mgr);
  SessionManager::attach_pending_listeners(state.inner()).await;
  let mgr = state.lock().await;
  Ok(mgr.get_snapshot())
}

#[tauri::command]
pub async fn open_recovery_folder(
  target: crate::types::RecoveryTarget,
  window: tauri::WebviewWindow,
  state: State<'_, AppState>,
  account: State<'_, crate::account::AccountState>,
) -> Result<(), String> {
  if window.label() != "main" {
    return Err("document recovery is unavailable in this window".into());
  }
  let crate::account::SessionAccountRead {
    mut manager,
    current,
    lease: _lease,
  } = crate::account::read_session_account(&account, &state).await;
  let current = current?;
  manager
    .set_account_owner(
      current
        .as_ref()
        .map(crate::document_sessions::AccountOwner::for_account),
    )
    .await?;
  drop(manager);
  SessionManager::attach_pending_listeners(state.inner()).await;
  state.lock().await.open_recovery_folder(target)
}

#[tauri::command]
pub async fn open_stella_account(
  app: tauri::AppHandle,
  state: State<'_, AppState>,
  account: State<'_, crate::account::AccountState>,
) -> Result<(), String> {
  if crate::account::reconnect_needed() {
    return crate::account::open_reconnect(&app).await;
  }
  let linked = crate::account::current(&account).await?;
  if linked.is_none() {
    let (api_base_url, origin) = browser_connect_target(&*state.lock().await)?;
    return crate::account::open_browser_connection(
      &app,
      &api_base_url,
      &origin,
      crate::account::LinkIntent::Connect,
    )
    .await
      .inspect_err(|error| {
        tracing::warn!(error = %error, web_origin = %origin, "stella web connection did not open");
      });
  }
  let web_origin = linked.as_ref().map(|account| account.web_origin.as_str());
  app
    .opener()
    .open_url(stella_account_url(web_origin), None::<&str>)
    .map_err(|e| format!("stella desktop could not open stella web: {e}"))
}

#[tauri::command]
pub async fn update_notification_preferences(
  prefs: DesktopNotificationPreferences,
  state: State<'_, AppState>,
) -> Result<AppSnapshot, String> {
  let mut mgr = state.lock().await;
  Ok(mgr.update_notification_preferences(prefs).await)
}

#[tauri::command]
pub async fn open_session_file(
  session_id: String,
  state: State<'_, AppState>,
) -> Result<bool, String> {
  let mut mgr = state.lock().await;
  Ok(mgr.open_session_file(&session_id))
}

#[tauri::command]
pub async fn reveal_session(
  session_id: String,
  state: State<'_, AppState>,
) -> Result<bool, String> {
  let mgr = state.lock().await;
  Ok(mgr.reveal_session(&session_id))
}

#[tauri::command]
pub async fn finish_session(
  session_id: String,
  state: State<'_, AppState>,
) -> Result<bool, String> {
  let mut mgr = state.lock().await;
  let result = mgr.finish_session(&session_id);
  if result {
    mgr.persist_sessions_public().await;
  }
  drop(mgr);
  if result {
    crate::session_manager::retry_session(Arc::clone(state.inner()), &session_id).await;
  }
  Ok(result)
}

#[tauri::command]
pub async fn retry_session(
  session_id: String,
  state: State<'_, AppState>,
) -> Result<bool, String> {
  let mut mgr = state.lock().await;
  let result = mgr.retry_session_now(&session_id);
  if result {
    mgr.persist_sessions_public().await;
  }
  drop(mgr);
  if result {
    crate::session_manager::retry_session(Arc::clone(state.inner()), &session_id).await;
  }
  Ok(result)
}

#[tauri::command]
pub async fn takeover_dialog_respond(
  approved: bool,
  window: tauri::WebviewWindow,
) -> Result<(), String> {
  let label = window.label().to_string();
  crate::session_manager::set_takeover_response(&label, approved);
  best_effort(window.close(), "dialog window could not be closed");
  Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticDialogBounds {
  max_width: f64,
  max_height: f64,
}

#[tauri::command]
pub async fn fit_static_dialog(
  window: tauri::WebviewWindow,
  width: f64,
  height: f64,
) -> Result<StaticDialogBounds, String> {
  if !matches!(
    window.label(),
    "selfhost-connect-dialog" | "pdf-sign-dialog" | "takeover-dialog" | "dictation-fix"
  ) {
    return Err("Only static approval dialogs can request content sizing".into());
  }
  if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
    return Err("Invalid dialog content size".into());
  }
  let keep_top = window.label() == "dictation-fix";
  let area = if keep_top {
    crate::window_placement::window_work_area(&window)
  } else {
    crate::window_placement::target_work_area(window.app_handle())
  };
  let max_width = area.map_or(720.0, |area| (area.width - 64.0).min(720.0));
  let max_height = area.map_or(960.0, |area| (area.height - 64.0).min(960.0));
  let size = tauri::LogicalSize::new(width.min(max_width), height.min(max_height));
  match area {
    Some(area) => {
      let origin = if keep_top {
        let current = window
          .outer_position()
          .ok()
          .zip(window.scale_factor().ok())
          .map(|(pos, scale)| {
            tauri::LogicalPosition::new(
              f64::from(pos.x) / scale,
              f64::from(pos.y) / scale,
            )
          });
        match current {
          Some(pos) => crate::window_placement::anchored_top_origin(pos, area, size),
          None => crate::window_placement::centered_origin(area, size),
        }
      } else {
        crate::window_placement::centered_origin(area, size)
      };
      crate::window_placement::place_window(&window, area, origin, size)
    }
    None => window.set_size(size),
  }
  .map_err(|error| error.to_string())?;
  Ok(StaticDialogBounds {
    max_width,
    max_height,
  })
}

#[tauri::command]
pub async fn self_host_connect_dialog_respond(
  approved: bool,
  window: tauri::WebviewWindow,
) -> Result<(), String> {
  crate::deep_link::set_self_host_connect_response(approved);
  best_effort(window.close(), "dialog window could not be closed");
  Ok(())
}

/// The PDF signing dialog's Sign and Cancel. Sign keeps the call open until
/// the flow behind it finishes, so the dialog can render the outcome; a
/// response with no flow waiting for it (a second click, an expired dialog)
/// only closes the window.
#[tauri::command]
pub async fn pdf_sign_respond(
  response: crate::pdf_signing::PdfSignDialogResponse,
  window: tauri::WebviewWindow,
) -> Result<crate::pdf_signing::PdfSignResult, String> {
  use crate::pdf_signing::{DialogChoice, PdfSignDialogResponse, PdfSignResult};

  let choice = match response {
    PdfSignDialogResponse::Sign { identity_id, pin } => {
      DialogChoice::Sign { identity_id, pin }
    }
    PdfSignDialogResponse::Retry => DialogChoice::Retry,
    PdfSignDialogResponse::Cancel => DialogChoice::Cancel,
  };
  let waiting = crate::pdf_signing::submit_dialog_choice(choice);

  match waiting {
    Some(outcome) => Ok(outcome.await.unwrap_or(PdfSignResult::Cancelled)),
    None => {
      best_effort(window.close(), "dialog window could not be closed");
      Ok(PdfSignResult::Cancelled)
    }
  }
}

/// Opens the download page of a smart card driver the signing dialog says
/// is missing or needs an update. The page names the driver; the address comes from the
/// desktop's own driver list, never from the page.
#[tauri::command]
pub fn pdf_sign_open_driver_download(
  driver_id: String,
  app: tauri::AppHandle,
) -> Result<(), String> {
  use tauri_plugin_opener::OpenerExt;

  let driver = stella_desktop_pkcs11::drivers::known_driver(&driver_id)
    .ok_or_else(|| format!("no known smart card driver is named {driver_id}"))?;
  app
    .opener()
    .open_url(driver.download_url, None::<&str>)
    .map_err(crate::logging::with_cause_logged(
      "the driver's download page could not be opened",
    ))
}

/// The PDF signing dialog re-reads the certificates it offers while it waits
/// for a choice, so a smart card inserted or removed meanwhile shows up.
/// Listing reads certificates only and never prompts.
#[tauri::command]
pub async fn pdf_sign_identities(
  window: tauri::WebviewWindow,
) -> Result<crate::pdf_signing::DialogListing, String> {
  if window.label() != crate::pdf_signing::DIALOG_LABEL {
    return Err("Only the PDF signing dialog lists signing certificates".into());
  }
  Ok(crate::pdf_signing::dialog_listing().await)
}

/// The certificates this computer can sign with, for Settings. The cards are
/// scanned too, as when the dialog opens: a card's certificate would be
/// missing from the list otherwise. Listing never prompts.
#[tauri::command]
pub async fn signing_certificates(
  window: tauri::WebviewWindow,
) -> Result<crate::pdf_signing::DialogListing, String> {
  if window.label() != "main" {
    return Err("Only Settings lists this computer's signing certificates".into());
  }
  Ok(crate::pdf_signing::rescan_dialog_listing().await)
}

/// The first page of the document the PDF signing dialog asks about, as an
/// image it can show, or `None`.
#[tauri::command]
pub async fn pdf_sign_preview(
  window: tauri::WebviewWindow,
) -> Result<Option<String>, String> {
  if window.label() != crate::pdf_signing::DIALOG_LABEL {
    return Err("Only the PDF signing dialog shows the document".into());
  }
  Ok(crate::pdf_signing::dialog_preview().await)
}

/// The PDF signing dialog's Rescan button: the smart cards are scanned
/// again, which starts the PKCS #11 helper. The dialog's own refresh never
/// does; it re-reads only the platform store.
#[tauri::command]
pub async fn pdf_sign_rescan_cards(
  window: tauri::WebviewWindow,
) -> Result<crate::pdf_signing::DialogListing, String> {
  if window.label() != crate::pdf_signing::DIALOG_LABEL {
    return Err("Only the PDF signing dialog scans for smart cards".into());
  }
  Ok(crate::pdf_signing::rescan_dialog_listing().await)
}

#[tauri::command]
pub async fn respond_to_takeover(
  session_id: String,
  approved: bool,
  state: State<'_, AppState>,
) -> Result<bool, String> {
  Ok(
    crate::session_manager::respond_to_takeover(
      Arc::clone(state.inner()),
      &session_id,
      approved,
    )
    .await,
  )
}

#[tauri::command]
pub async fn copy_diagnostics(state: State<'_, AppState>) -> Result<bool, String> {
  let mgr = state.lock().await;
  Ok(mgr.copy_diagnostics())
}

#[tauri::command]
pub async fn email_support() -> Result<bool, String> {
  Ok(SessionManager::email_support())
}

/// Settings → About: what the updater is doing, whoever started it. Changes
/// follow as `updater::UPDATER_STATE_EVENT`.
#[tauri::command]
pub fn updater_state() -> crate::updater::UpdaterSnapshot {
  crate::updater::current()
}

/// Settings → About: whether a newer version exists. Installs nothing; a
/// failure is the answer's state.
#[tauri::command]
pub async fn check_for_updates(
  app: tauri::AppHandle,
) -> Result<crate::updater::UpdaterSnapshot, String> {
  Ok(crate::updater::check_from_settings(&app).await)
}

/// Settings → About: installs through the check the background schedule
/// runs, so whatever blocks a relaunch holds it the same way.
#[tauri::command]
pub async fn install_update(
  app: tauri::AppHandle,
) -> Result<crate::updater::UpdaterSnapshot, String> {
  Ok(crate::updater::install_from_settings(&app).await)
}

#[tauri::command]
pub async fn reveal_support_root(state: State<'_, AppState>) -> Result<bool, String> {
  let mgr = state.lock().await;
  Ok(mgr.reveal_support_root())
}

#[tauri::command]
pub async fn open_edit_root(state: State<'_, AppState>) -> Result<bool, String> {
  let mgr = state.lock().await;
  Ok(mgr.open_edit_root().await)
}

/// Whether the Settings window shows its Activity tab: the feature decision
/// only, never activity data.
#[tauri::command]
pub fn is_activity_enabled(app: tauri::AppHandle) -> bool {
  crate::activity::is_enabled(&app)
}

#[tauri::command]
pub async fn set_autostart(
  enabled: bool,
  app: tauri::AppHandle,
) -> Result<bool, String> {
  if enabled {
    crate::autostart::enable(&app)?;
  } else {
    crate::local_store::disable_autostart(&app)?;
  }
  Ok(enabled)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn browser_connect_target_follows_the_selected_server() {
    let selected = crate::types::TrustedSelfHostConnection {
      api_base_url: "https://api.stella.example".into(),
      trusted_at: "2026-10-15T00:00:00Z".into(),
      web_origin: "https://stella.example".into(),
    };
    for remembered in [true, false] {
      assert_eq!(
        browser_connect_target_from(Some(&selected), remembered).unwrap(),
        (
          "https://api.stella.example".to_owned(),
          "https://stella.example".to_owned()
        )
      );
    }
    assert_eq!(
      browser_connect_target_from(None, false).unwrap(),
      crate::config::default_connect_target()
    );
    assert!(browser_connect_target_from(None, true).is_err());
  }

  #[test]
  fn account_settings_url_uses_the_linked_self_host_origin() {
    assert_eq!(
      stella_account_url(Some("https://stella.example")),
      "https://stella.example/settings/account/connections"
    );
    assert_eq!(
      stella_account_url(None),
      "https://my.stll.app/settings/account/connections"
    );
  }
}
