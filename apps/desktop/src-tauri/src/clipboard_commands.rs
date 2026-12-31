use crate::logging::best_effort;
use serde::{Deserialize, Serialize};
use std::{sync::PoisonError, time::Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::{
  clipboard::{
    ClipboardAppState, ClipboardCaptureUpdate, ClipboardCopyFormat,
    ClipboardEditorNameUpdate, ClipboardGroup, ClipboardItem, ClipboardSnapshot,
    HISTORY_EVENT,
  },
  clipboard_window::{
    self, ClipboardEditorSessions, ClipboardStartupTrace, EditorRead,
  },
  desktop_telemetry::{
    DesktopTelemetry, DesktopTelemetrySpan, DesktopTelemetryWindow, DesktopTimingReport,
  },
  dictation::{self, FromTray},
  dictation_hold_key::MenuCommand,
  foreground_app_visual::ClipboardSourceAppVisual,
  local_window::ClipboardCaller,
};

const STELLA_WEB_APP_URL: &str = "https://my.stll.app";
const ITEM_NOT_FOUND_ERROR: &str = "clipboard item no longer exists";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEditorContext {
  group_limit: usize,
  groups: Vec<ClipboardGroup>,
  item: ClipboardItem,
  source_app_visual: Option<ClipboardSourceAppVisual>,
}

/// The edited content of a text clip; an image clip saves without one.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEditorText {
  plain_text: String,
  html: Option<String>,
}

pub(crate) fn lock_error<T>(poisoned: PoisonError<T>) -> String {
  crate::logging::with_cause_logged("clipboard manager is unavailable")(poisoned)
}

#[tauri::command]
pub fn clipboard_get_snapshot(
  caller: ClipboardCaller,
  state: State<'_, ClipboardAppState>,
  telemetry: State<'_, DesktopTelemetry>,
  startup: State<'_, ClipboardStartupTrace>,
) -> Result<ClipboardSnapshot, String> {
  let lock_requested = Instant::now();
  let mut manager = state.lock().map_err(lock_error)?;
  let lock_wait = lock_requested.elapsed();
  let build_started = Instant::now();
  manager.prune_expired(chrono::Utc::now())?;
  let snapshot = manager.snapshot(&caller);
  let build = build_started.elapsed();
  drop(manager);

  if let Some(open_kind) = startup.claim_snapshot() {
    let item_count = Some(snapshot.items.len());
    let payload_bytes = Some(snapshot.history_bytes());
    for (span, duration) in [
      (DesktopTelemetrySpan::ClipboardSnapshotLockWait, lock_wait),
      (DesktopTelemetrySpan::ClipboardSnapshotBuild, build),
    ] {
      telemetry.capture_timing(DesktopTimingReport {
        window: DesktopTelemetryWindow::Clipboard,
        span,
        duration,
        open_kind: Some(open_kind),
        item_count,
        payload_bytes,
      });
    }
  }
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_get_capture_update(
  caller: ClipboardCaller,
  revision: u32,
  state: State<'_, ClipboardAppState>,
) -> Result<Option<ClipboardCaptureUpdate>, String> {
  let mut manager = state.lock().map_err(lock_error)?;
  manager.prune_expired(chrono::Utc::now())?;
  Ok(manager.capture_update_for_revision(&caller, revision))
}

#[tauri::command]
pub fn clipboard_complete_welcome(
  caller: ClipboardCaller,
  state: State<'_, ClipboardAppState>,
) -> Result<ClipboardSnapshot, String> {
  let mut manager = state.lock().map_err(lock_error)?;
  manager.complete_welcome()?;
  Ok(manager.snapshot(&caller))
}

#[tauri::command]
pub fn clipboard_exclude_item_source_app(
  caller: ClipboardCaller,
  id: String,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    manager.exclude_source_app(&id)?;
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_delete_item(
  caller: ClipboardCaller,
  id: String,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardDeletion, String> {
  let deletion = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.delete_item(&id)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    ClipboardDeletion {
      snapshot: manager.snapshot(&caller),
      undo: if manager.can_restore_deleted_item() {
        DeletionUndo::Available
      } else {
        DeletionUndo::Unavailable
      },
    }
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(deletion)
}

/// The history without the deleted clip, and whether that clip can return.
#[derive(serde::Serialize)]
pub struct ClipboardDeletion {
  #[serde(flatten)]
  snapshot: ClipboardSnapshot,
  undo: DeletionUndo,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum DeletionUndo {
  Available,
  /// A picture whose stored file could not be read.
  Unavailable,
}

/// Undoes the last `clipboard_delete_item` of this window session.
#[tauri::command]
pub fn clipboard_restore_deleted_item(
  caller: ClipboardCaller,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.restore_deleted_item()? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_duplicate_item(
  caller: ClipboardCaller,
  id: String,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.duplicate_item(&id)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_clear_history(
  caller: ClipboardCaller,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    manager.clear()?;
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_update_item(
  caller: ClipboardCaller,
  id: String,
  plain_text: String,
  html: Option<String>,
  group_id: Option<String>,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.update_item(&id, &plain_text, html.as_deref(), group_id)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_set_item_group(
  caller: ClipboardCaller,
  id: String,
  group_id: Option<String>,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.set_item_group(&id, group_id)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_set_item_name(
  caller: ClipboardCaller,
  id: String,
  name: String,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<ClipboardSnapshot, String> {
  let snapshot = {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.set_item_name(&id, &name)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
    manager.snapshot(&caller)
  };
  best_effort(
    window.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(snapshot)
}

#[tauri::command]
pub fn clipboard_open_editor(
  _caller: ClipboardCaller,
  id: String,
  app: AppHandle,
  state: State<'_, ClipboardAppState>,
) -> Result<(), String> {
  let item = state.lock().map_err(lock_error)?.item(&id);
  let content = match item {
    Some(ClipboardItem::Image { .. }) => clipboard_window::EditorContent::Image,
    Some(_) => clipboard_window::EditorContent::Text,
    None => return Err(ITEM_NOT_FOUND_ERROR.to_string()),
  };
  clipboard_window::open_editor(&app, id, content)
}

/// The open clip, or `None` while the editor window is idle (prewarmed or
/// closed).
#[tauri::command]
pub fn clipboard_get_editor_context(
  caller: ClipboardCaller,
  sessions: State<'_, ClipboardEditorSessions>,
  state: State<'_, ClipboardAppState>,
  telemetry: State<'_, DesktopTelemetry>,
) -> Result<Option<ClipboardEditorContext>, String> {
  let Some(EditorRead {
    item_id,
    first_read,
  }) = sessions.read()?
  else {
    return Ok(None);
  };
  if let Some((duration, open_kind)) = first_read {
    telemetry.capture_timing(DesktopTimingReport {
      window: DesktopTelemetryWindow::ClipboardEditor,
      span: DesktopTelemetrySpan::ClipboardEditorOpen,
      duration,
      open_kind: Some(open_kind),
      item_count: None,
      payload_bytes: None,
    });
  }
  let mut manager = state.lock().map_err(lock_error)?;
  manager.prune_expired(chrono::Utc::now())?;
  let item = manager
    .item_for_webview(&item_id, &caller)
    .ok_or_else(|| ITEM_NOT_FOUND_ERROR.to_string())?;
  let source_app_visual = manager.source_app_visual(&item);
  Ok(Some(ClipboardEditorContext {
    group_limit: crate::clipboard::ClipboardManager::group_limit(),
    groups: manager.groups().to_vec(),
    item,
    source_app_visual,
  }))
}

#[tauri::command]
pub fn clipboard_get_image_preview(
  caller: ClipboardCaller,
  id: String,
  state: State<'_, ClipboardAppState>,
) -> Result<String, String> {
  let (preview, cache) = {
    let manager = state.lock().map_err(lock_error)?;
    (
      manager.image_preview(&id, &caller)?,
      std::sync::Arc::clone(&manager.preview_cache),
    )
  };
  let mut cache = cache.lock().map_err(crate::logging::with_cause_logged(
    "clipboard preview cache lock is poisoned",
  ))?;
  cache.load_preview(&id, preview)
}

#[tauri::command]
pub fn clipboard_save_editor_item(
  _caller: ClipboardCaller,
  id: String,
  name: ClipboardEditorNameUpdate,
  text: Option<ClipboardEditorText>,
  group_id: Option<String>,
  app: AppHandle,
  state: State<'_, ClipboardAppState>,
) -> Result<(), String> {
  let text = text
    .as_ref()
    .map(|text| (text.plain_text.as_str(), text.html.as_deref()));
  {
    let mut manager = state.lock().map_err(lock_error)?;
    if !manager.save_editor_item(&id, name, group_id, text)? {
      return Err(ITEM_NOT_FOUND_ERROR.to_string());
    }
  }
  best_effort(
    app.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(())
}

/// The full-size image as PNG bytes, for the editor to draw on.
#[tauri::command]
pub async fn clipboard_get_image(
  _caller: ClipboardCaller,
  id: String,
  state: State<'_, ClipboardAppState>,
) -> Result<tauri::ipc::Response, String> {
  let image = state.lock().map_err(lock_error)?.image(&id)?;
  let bytes = tauri::async_runtime::spawn_blocking(move || image.load())
    .await
    .map_err(crate::logging::with_cause_logged(
      "clipboard image could not be read",
    ))??;
  Ok(tauri::ipc::Response::new(bytes))
}

const MARKED_UP_CLIP_HEADER: &str = "x-stella-clip";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkedUpClip {
  group_id: Option<String>,
  id: String,
  name: ClipboardEditorNameUpdate,
}

/// Saves the PNG in the request body as a new clip beside the image it was
/// drawn on, which the `x-stella-clip` header names.
#[tauri::command]
pub async fn clipboard_save_marked_up_image(
  _caller: ClipboardCaller,
  app: AppHandle,
  request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
  let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
    return Err("the marked-up image must be sent as bytes".to_string());
  };
  let header = request
    .headers()
    .get(MARKED_UP_CLIP_HEADER)
    .and_then(|value| value.to_str().ok())
    .ok_or_else(|| "the marked-up image names no clip".to_string())?;
  let MarkedUpClip { group_id, id, name } =
    serde_json::from_str(&crate::transcribe_save::percent_decoded(header)).map_err(
      crate::logging::with_cause_logged("the marked-up image names no clip"),
    )?;
  let png = png.clone();
  let saving_app = app.clone();
  let saved = tauri::async_runtime::spawn_blocking(move || {
    crate::clipboard::save_marked_up_image(
      &saving_app.state::<ClipboardAppState>(),
      &id,
      name,
      group_id,
      png,
    )
  })
  .await
  .map_err(crate::logging::with_cause_logged(
    "the marked-up image could not be saved",
  ))??;
  if !saved {
    return Err(ITEM_NOT_FOUND_ERROR.to_string());
  }
  best_effort(
    app.emit(HISTORY_EVENT, ()),
    "clipboard history change was not announced",
  );
  Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageTextRead {
  /// The system clipboard's version when the read began.
  clipboard_version: i64,
  language: ImageTextLanguage,
  text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum ImageTextLanguage {
  Available,
  Approximate,
  PackMissing,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ImageTextCopy {
  Copied,
  /// Something else was copied since the read began, and stays.
  ClipboardChanged,
}

/// Reads the text in the PNG in the request body, on this computer. A read can
/// take a while, so it copies nothing: the editor first checks that the picture
/// is still the one it sent, or text redacted meanwhile would be copied.
#[tauri::command]
pub async fn clipboard_read_image_text(
  _caller: ClipboardCaller,
  request: tauri::ipc::Request<'_>,
) -> Result<ImageTextRead, String> {
  const FAILED: &str = "the text in the image could not be read";
  let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
    return Err("the image must be sent as bytes".to_string());
  };
  let png = png.clone();
  let language = crate::i18n::get_desktop_language();
  let clipboard_version = crate::clipboard::system_clipboard_version();
  tauri::async_runtime::spawn_blocking(move || {
    let read = stella_desktop_image_text::read_image_text(&png, &language)
      .map_err(crate::logging::with_cause_logged(FAILED))?;
    Ok(ImageTextRead {
      clipboard_version,
      language: match read.language {
        stella_desktop_image_text::LanguageSupport::Available => {
          ImageTextLanguage::Available
        }
        stella_desktop_image_text::LanguageSupport::Approximate => {
          ImageTextLanguage::Approximate
        }
        stella_desktop_image_text::LanguageSupport::PackMissing => {
          ImageTextLanguage::PackMissing
        }
      },
      text: read.text,
    })
  })
  .await
  .map_err(crate::logging::with_cause_logged(FAILED))?
}

/// Copies text `clipboard_read_image_text` returned, unless something else was
/// copied since that read began.
#[tauri::command]
pub fn clipboard_copy_image_text(
  _caller: ClipboardCaller,
  text: String,
  clipboard_version: i64,
) -> Result<ImageTextCopy, String> {
  if crate::clipboard::system_clipboard_version() != clipboard_version {
    return Ok(ImageTextCopy::ClipboardChanged);
  }
  crate::clipboard::write_clips_selection(text, None)?;
  Ok(ImageTextCopy::Copied)
}

/// Opens the Windows page that adds a language and its text recognition.
#[tauri::command]
pub fn clipboard_open_text_recognition_settings(
  _caller: ClipboardCaller,
  app: AppHandle,
) -> Result<(), String> {
  use tauri_plugin_opener::OpenerExt as _;
  app
    .opener()
    .open_url("ms-settings:regionlanguage", None::<&str>)
    .map_err(crate::logging::with_cause_logged(
      "Windows settings could not be opened",
    ))
}

#[tauri::command]
pub fn clipboard_close_editor(
  _caller: ClipboardCaller,
  window: WebviewWindow,
) -> Result<(), String> {
  clipboard_window::close_editor(&window)
}

/// Says whether the open editor holds changes a close would drop.
#[tauri::command]
pub fn clipboard_set_editor_draft(
  _caller: ClipboardCaller,
  draft: clipboard_window::EditorDraft,
  sessions: State<'_, ClipboardEditorSessions>,
) -> Result<(), String> {
  sessions.set_draft(draft)
}

/// Copying a clip is two steps the user perceives separately: the write to
/// the system clipboard, then moving the clip to the front of history. The
/// tag tells the window which one failed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ClipboardCopyError {
  /// Nothing reached the system clipboard.
  Copy { message: String },
  /// The window could not hide after a successful copy.
  Hide { message: String },
  /// The system clipboard holds the clip, but history could not record it.
  History { message: String },
}

fn write_history_item(
  state: &ClipboardAppState,
  id: &str,
  format: ClipboardCopyFormat,
) -> Result<(), ClipboardCopyError> {
  let copy_error = |message: String| ClipboardCopyError::Copy { message };
  let (image, item) = {
    let manager = state
      .lock()
      .map_err(|poisoned| copy_error(lock_error(poisoned)))?;
    let item = manager
      .item(id)
      .ok_or_else(|| copy_error(ITEM_NOT_FOUND_ERROR.to_string()))?;
    let image = matches!(&item, ClipboardItem::Image { .. })
      .then(|| manager.image(id))
      .transpose()
      .map_err(copy_error)?;
    drop(manager);
    (image, item)
  };
  let image = image
    .map(|image| image.load())
    .transpose()
    .map_err(copy_error)?;
  // Serialize clipboard publication and export lifetime with watcher cleanup.
  let mut manager = state
    .lock()
    .map_err(|poisoned| copy_error(lock_error(poisoned)))?;
  if let Err(error) = manager.write_item(&item, image.as_deref(), format) {
    manager.clear_suppression();
    return Err(copy_error(error));
  }
  manager
    .touch_item(id, chrono::Utc::now())
    .map(|_| ())
    .map_err(|message| ClipboardCopyError::History { message })
}

/// What a copy does with the window once the clips are on the clipboard.
#[derive(Clone, Copy)]
enum AfterCopy {
  /// A copy made in the window hands off to the app underneath.
  HideWindow,
  /// The window already hid itself; hiding again could close a window the
  /// user reopened in the meantime.
  LeaveWindow,
}

/// Writes the clips in the given order: one as itself, moved to the front of
/// history, several composed into one.
fn copy_items(
  state: &ClipboardAppState,
  ids: &[String],
  format: ClipboardCopyFormat,
  window: &WebviewWindow,
  after: AfterCopy,
) -> Result<(), ClipboardCopyError> {
  let history = if let [id] = ids {
    let history = match write_history_item(state, id, format) {
      Err(error @ ClipboardCopyError::Copy { .. }) => return Err(error),
      outcome => outcome,
    };
    // The clip is on the system clipboard either way, so the hand-off
    // proceeds and a history failure is reported after it.
    best_effort(
      window.emit(HISTORY_EVENT, ()),
      "clipboard history change was not announced",
    );
    history
  } else {
    let copy_error = |message| ClipboardCopyError::Copy { message };
    let mut manager = state
      .lock()
      .map_err(|poisoned| copy_error(lock_error(poisoned)))?;
    let combined = manager.compose_items(ids, format).map_err(copy_error)?;
    if let Err(message) = manager.write_item(&combined, None, format) {
      manager.clear_suppression();
      drop(manager);
      return Err(copy_error(message));
    }
    drop(manager);
    Ok(())
  };
  match after {
    AfterCopy::HideWindow => clipboard_window::hide(window)
      .map_err(|message| ClipboardCopyError::Hide { message })?,
    AfterCopy::LeaveWindow => {}
  }
  history
}

#[tauri::command]
pub fn clipboard_copy_item(
  _caller: ClipboardCaller,
  format: ClipboardCopyFormat,
  id: String,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<(), ClipboardCopyError> {
  copy_items(state.inner(), &[id], format, &window, AfterCopy::HideWindow)
}

#[tauri::command]
pub fn clipboard_copy_items(
  _caller: ClipboardCaller,
  format: ClipboardCopyFormat,
  ids: Vec<String>,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<(), ClipboardCopyError> {
  copy_items(state.inner(), &ids, format, &window, AfterCopy::HideWindow)
}

/// Copies the selection left in the window when an outside click dismissed
/// it. The window hid itself before announcing the dismissal.
#[tauri::command]
pub fn clipboard_copy_dismissed_selection(
  _caller: ClipboardCaller,
  format: ClipboardCopyFormat,
  ids: Vec<String>,
  state: State<'_, ClipboardAppState>,
  window: WebviewWindow,
) -> Result<(), ClipboardCopyError> {
  copy_items(state.inner(), &ids, format, &window, AfterCopy::LeaveWindow)
}

/// Copies or cuts a selection made inside a Clips window (the panel or the
/// editor). The webview routes every native copy here, so the write carries
/// the internal marker and never comes back as a new clip.
#[tauri::command]
pub fn clipboard_copy_selection(
  _caller: ClipboardCaller,
  plain_text: String,
  html: Option<String>,
  state: State<'_, ClipboardAppState>,
) -> Result<(), String> {
  // Serialize with the watcher, which reads formats under the same lock.
  let manager = state.lock().map_err(lock_error)?;
  let written = crate::clipboard::write_clips_selection(plain_text, html);
  drop(manager);
  written
}

#[tauri::command]
pub fn clipboard_hide(
  _caller: ClipboardCaller,
  window: WebviewWindow,
) -> Result<(), String> {
  clipboard_window::hide(&window)
}

/// The page painted its clips after its window opened.
#[tauri::command]
pub fn clipboard_report_painted(_caller: ClipboardCaller, app: AppHandle) {
  clipboard_window::clips_painted(&app);
}

/// Hands over to the app under the window and starts a hands-free dictation
/// there, the way the tray's start does: it binds the account now, and records
/// once the window is gone and focus is back in that app.
#[tauri::command]
pub fn clipboard_dictate(
  _caller: ClipboardCaller,
  app: AppHandle,
  window: WebviewWindow,
) -> Result<(), String> {
  let start = dictation::from_tray(&app, MenuCommand::Start);
  clipboard_window::hide(&window)?;
  if start == FromTray::NotListening {
    // Settings says why nothing listens.
    crate::ensure_main_window(&app, crate::PreferencesTab::Dictation);
  }
  Ok(())
}

#[tauri::command]
pub fn clipboard_open_stella(
  _caller: ClipboardCaller,
  window: WebviewWindow,
) -> Result<(), String> {
  tauri_plugin_opener::open_url(STELLA_WEB_APP_URL, None::<&str>).map_err(|error| {
    tracing::warn!(error = %error, "stella web app could not be opened");
    "stella web app could not be opened".to_string()
  })?;
  clipboard_window::hide(&window)
}
