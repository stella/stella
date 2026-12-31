//! The one way the app exits or restarts. Quit in the tray, in the app's menu
//! and in the Dock, an update's relaunch, an Activity restart and an exit
//! asked for any other way all go through here, so nothing that holds an exit
//! is skipped: the Transcribe window, while it writes the speaker's changes,
//! and the agents at work, about which a member who quits is asked.
//!
//! `ready` asks what holds an exit and hands out the `ExitClearance` that
//! `exit` and `restart` take. An exit requested some other way reaches
//! `exit_requested` from `RunEvent::ExitRequested` and is held until `ready`
//! answers. On Windows an update's install ends the process itself; it takes
//! the updater's relaunch clearance, which carries an `ExitClearance`.
//!
//! When macOS ends the session there is nobody to ask and little time: the
//! app goes straight to `RunEvent::Exit`, where `exiting` tells the agents to
//! end.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager};

use crate::{
  app_lifecycle, commands::AppState, desktop_runner::quit as agents, transcribe_window,
};

/// Who asks for the exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Asker {
  /// The speaker: Quit, a window close. Waits for the answer, whatever the
  /// speaker is asked first.
  Speaker,
  /// An update or a restart: waits only so long, leaves a window the speaker
  /// kept open alone, and keeps every agent at work.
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
  let goes = transcribe_window::finish_writes(app, asker).await
    && match asker {
      Asker::Speaker => agents::member_quits(app).await,
      Asker::Update => true,
    };
  goes.then_some(ExitClearance(()))
}

/// The member quits.
pub(crate) fn quit(app: &AppHandle) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let Some(clearance) = ready(&app, Asker::Speaker).await else {
      return;
    };
    let manager = app.state::<AppState>();
    manager.lock().await.persist_sessions_public().await;
    exit(&app, &clearance, 0);
  });
}

pub(crate) fn exit(app: &AppHandle, _clearance: &ExitClearance, code: i32) {
  #[cfg(dictation)]
  {
    crate::dictation::cancel_active(app);
    crate::dictation::drop_temporary_last(app);
  }
  CLEARED.store(true, Ordering::SeqCst);
  app.exit(code);
}

/// Restarts the app once its run loop has exited.
pub(crate) fn restart(app: &AppHandle, _clearance: &ExitClearance) {
  #[cfg(dictation)]
  {
    crate::dictation::cancel_active(app);
    crate::dictation::drop_temporary_last(app);
  }
  CLEARED.store(true, Ordering::SeqCst);
  app.request_restart();
}

/// Restarts the app and never returns, so nothing runs on past it.
#[cfg(not(target_os = "macos"))]
pub(crate) fn restart_now(app: &AppHandle, _clearance: &ExitClearance) -> ! {
  #[cfg(dictation)]
  {
    crate::dictation::cancel_active(app);
    crate::dictation::drop_temporary_last(app);
    crate::dictation_paste::delivery::quit();
  }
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
  if CLEARED.load(Ordering::SeqCst) {
    tracing::info!(?code, "desktop process received an explicit exit request");
    return false;
  }
  tracing::info!("desktop exit waits for what holds it");
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    if code == Some(tauri::RESTART_EXIT_CODE) {
      if let Some(clearance) = ready(&app, Asker::Update).await {
        restart(&app, &clearance);
      }
    } else if let Some(clearance) = ready(&app, Asker::Speaker).await {
      exit(&app, &clearance, code.unwrap_or_default());
    }
  });
  true
}

/// `RunEvent::Exit`, the last moment the app has. An exit `ready` did not
/// clear is one nobody was asked about, as when macOS ends the session.
pub(crate) fn exiting(app: &AppHandle) {
  if !CLEARED.load(Ordering::SeqCst) {
    agents::session_ends(app);
  }
}

#[cfg(test)]
mod tests {
  /// What ends or restarts the process, and the only files (under `src/`)
  /// besides this one that may name it. `main.rs` ends a helper mode that
  /// starts no app.
  const EXITS: &[(&str, &[&str])] = &[
    (".exit(", &[]),
    (".restart()", &[]),
    (".request_restart()", &[]),
    ("AppHandle::exit(", &[]),
    ("AppHandle::restart(", &[]),
    ("AppHandle::request_restart(", &[]),
    ("process::exit(", &["main.rs"]),
    ("process::abort(", &[]),
    ("process::restart(", &[]),
    ("download_and_install", &[]),
  ];

  /// On Windows the updater plugin's install ends the process. Only
  /// `local_store::install_update` calls it, and it takes the relaunch
  /// clearance, which carries an `ExitClearance`. In any other file that
  /// names the plugin, any `.install(` method call counts, and so do a call
  /// through the type (`Update::install(`) and importing the type under
  /// another name, which would hide one.
  const UPDATER_PLUGIN: &str = "tauri_plugin_updater";
  const UPDATE_INSTALLS: &[&str] = &[".install(", "Update::install(", "Updateas"];
  const UPDATE_INSTALLER: &str = "local_store.rs";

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
    let mut pending = vec![root.clone()];
    while let Some(dir) = pending.pop() {
      for entry in std::fs::read_dir(&dir).expect("read src-tauri/src") {
        let path = entry.expect("read a directory entry").path();
        if path.is_dir() {
          pending.push(path);
          continue;
        }
        // Where the file sits under `src/`, so a file elsewhere with an
        // allowed name is not let through.
        let name = path
          .strip_prefix(&root)
          .expect("a file under src-tauri/src")
          .components()
          .map(|part| part.as_os_str().to_string_lossy())
          .collect::<Vec<_>>()
          .join("/");
        // Test-only files (`mod tests;` behind `#[cfg(test)]`) start
        // processes of their own.
        if !name.ends_with(".rs") || name == own || name.ends_with("tests.rs") {
          continue;
        }
        // The whole file, its tests and comments too, without whitespace: a
        // call held back by a `#[cfg(test)]` earlier in the file, or split
        // over lines, still counts.
        let source: String = std::fs::read_to_string(&path)
          .expect("read a source file")
          .chars()
          .filter(|c| !c.is_whitespace())
          .collect();
        for (call, allowed) in EXITS {
          if source.contains(call) && !allowed.contains(&name.as_str()) {
            offenders.push(format!("{}: {call}", path.display()));
          }
        }
        if source.contains(UPDATER_PLUGIN) && name != UPDATE_INSTALLER {
          for call in UPDATE_INSTALLS {
            if source.contains(call) {
              offenders.push(format!("{}: {call}", path.display()));
            }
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
