//! The one way the app exits or restarts. Tray Quit, an update's relaunch,
//! an Activity restart and an exit asked for any other way all go through
//! here, so nothing that holds an exit is skipped: today the Transcribe
//! window, while it writes the speaker's changes.
//!
//! `ready` asks what holds an exit and hands out the `ExitClearance` that
//! `exit` and `restart` take. An exit requested some other way reaches
//! `exit_requested` from `RunEvent::ExitRequested` and is held until `ready`
//! answers. On Windows an update's install ends the process itself; it takes
//! the updater's relaunch clearance, which carries an `ExitClearance`.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

use crate::{
  app_lifecycle, transcribe_recording::TRANSCRIBE_WINDOW_LABEL, transcribe_window,
};

/// Who asks for the exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Asker {
  /// The speaker: Quit, a window close, an exit the system asked for. Waits
  /// for the answer, whatever the speaker is asked first.
  Speaker,
  /// An update or a restart: waits only so long, and leaves a window the
  /// speaker kept open alone.
  Update,
}

/// Proof that nothing held the exit when `ready` asked. Only `ready` makes
/// one, and `exit` and `restart` take one.
pub(crate) struct ExitClearance(());

impl ExitClearance {
  #[cfg(test)]
  pub(crate) fn for_tests() -> Self {
    Self(())
  }
}

/// Set once an exit cleared by `ready` is under way, so
/// `RunEvent::ExitRequested` lets it through.
static CLEARED: AtomicBool = AtomicBool::new(false);

/// Asks what holds an exit, and waits for its answer.
pub(crate) async fn ready(app: &AppHandle, asker: Asker) -> Option<ExitClearance> {
  transcribe_window::finish_writes(app, asker)
    .await
    .then_some(ExitClearance(()))
}

pub(crate) fn exit(app: &AppHandle, _clearance: &ExitClearance, code: i32) {
  CLEARED.store(true, Ordering::SeqCst);
  app.exit(code);
}

/// Restarts the app once its run loop has exited.
pub(crate) fn restart(app: &AppHandle, _clearance: &ExitClearance) {
  CLEARED.store(true, Ordering::SeqCst);
  app.request_restart();
}

/// Restarts the app and never returns, so nothing runs on past it.
#[cfg(not(target_os = "macos"))]
pub(crate) fn restart_now(app: &AppHandle, _clearance: &ExitClearance) -> ! {
  CLEARED.store(true, Ordering::SeqCst);
  app.restart()
}

/// `RunEvent::ExitRequested`: whether the exit is held. A background exit
/// never goes through; one `ready` cleared does; any other waits for
/// `ready`, then exits or restarts as asked.
pub(crate) fn exit_requested(app: &AppHandle, code: Option<i32>) -> bool {
  if app_lifecycle::should_prevent_exit(code) {
    tracing::info!("prevented background desktop process from exiting");
    return true;
  }
  if CLEARED.load(Ordering::SeqCst)
    || app.get_webview_window(TRANSCRIBE_WINDOW_LABEL).is_none()
  {
    tracing::info!(?code, "desktop process received an explicit exit request");
    return false;
  }
  tracing::info!("desktop exit waits for the transcribe window");
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    if let Some(clearance) = ready(&app, Asker::Speaker).await {
      match code {
        Some(tauri::RESTART_EXIT_CODE) => restart(&app, &clearance),
        _ => exit(&app, &clearance, code.unwrap_or_default()),
      }
    }
  });
  true
}

#[cfg(test)]
mod tests {
  /// What ends or restarts the process, and the only files besides this one
  /// that may name it. `main.rs` ends a helper mode that starts no app; on
  /// Windows the updater's install ends the process, and
  /// `local_store::install_update` takes the relaunch clearance, which
  /// carries an `ExitClearance`.
  const EXITS: &[(&str, &[&str])] = &[
    (".exit(", &[]),
    (".restart()", &[]),
    (".request_restart()", &[]),
    ("AppHandle::exit(", &[]),
    ("AppHandle::restart(", &[]),
    ("AppHandle::request_restart(", &[]),
    ("process::exit(", &["main.rs"]),
    ("process::abort(", &[]),
    (".install(package", &["local_store.rs"]),
    ("download_and_install(", &[]),
  ];

  /// Every exit and restart goes through this module: a call anywhere else
  /// would skip what holds an exit.
  #[test]
  fn no_other_module_exits_or_restarts_the_app() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let own = std::path::Path::new(file!())
      .file_name()
      .and_then(|name| name.to_str())
      .unwrap_or_default()
      .to_string();
    let mut offenders = Vec::new();
    let mut pending = vec![root];
    while let Some(dir) = pending.pop() {
      for entry in std::fs::read_dir(&dir).expect("read src-tauri/src") {
        let path = entry.expect("read a directory entry").path();
        if path.is_dir() {
          pending.push(path);
          continue;
        }
        let name = path
          .file_name()
          .and_then(|name| name.to_str())
          .unwrap_or_default()
          .to_string();
        // Test-only files (`mod tests;` behind `#[cfg(test)]`) start
        // processes of their own.
        if !name.ends_with(".rs") || name == own || name.ends_with("tests.rs") {
          continue;
        }
        // The whole file, its tests and comments too: a call held back by
        // a `#[cfg(test)]` earlier in the file still counts.
        let source = std::fs::read_to_string(&path).expect("read a source file");
        for (call, allowed) in EXITS {
          if source.contains(call) && !allowed.contains(&name.as_str()) {
            offenders.push(format!("{}: {call}", path.display()));
          }
        }
      }
    }
    assert!(
      offenders.is_empty(),
      "Exit or restart the app through app_exit::ready, then app_exit::exit \
       or app_exit::restart: {offenders:?}"
    );
  }
}
