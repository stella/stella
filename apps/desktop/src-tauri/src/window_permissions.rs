//! Which windows Tauri lets call a command, asked of its own permission check
//! with the app's real context. The handler behind the check only answers that
//! it was reached, so no command runs.

use std::collections::BTreeSet;
use std::path::Path;

use tauri::{
  App,
  ipc::{CallbackFn, InvokeBody},
  test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
  webview::InvokeRequest,
};

use crate::SETTINGS_WINDOW_LABEL;
use crate::activity_window::ACTIVITY_WINDOW_LABEL;
use crate::app_window::{WindowKind, builder};
use crate::onboarding::ONBOARDING_WINDOW_LABEL;

const REACHED: &str = "reached";
const PAGE_URL: &str = if cfg!(windows) {
  "http://tauri.localhost"
} else {
  "tauri://localhost"
};

#[derive(Debug, PartialEq, Eq)]
enum Access {
  Reached,
  Refused,
}

fn app() -> App<MockRuntime> {
  let mut context = crate::app_context();
  // The configured icon would appear in the menu bar of whoever runs this.
  context.config_mut().app.tray_icon = None;
  mock_builder()
    .invoke_handler(|invoke| {
      invoke.resolver.resolve(REACHED);
      true
    })
    .build(context)
    .unwrap()
}

/// Every window label a capability file names.
fn window_labels() -> BTreeSet<String> {
  let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
  std::fs::read_dir(directory)
    .unwrap()
    .flat_map(|entry| {
      let source = std::fs::read(entry.unwrap().path()).unwrap();
      labels_in(&serde_json::from_slice(&source).unwrap())
    })
    .collect()
}

fn labels_in(capability: &serde_json::Value) -> Vec<String> {
  let labels: Vec<String> =
    serde_json::from_value(capability["windows"].clone()).unwrap();
  assert!(!labels.is_empty(), "a capability names no window");
  assert!(
    labels.iter().all(|label| !label.is_empty()),
    "a capability names a window without a label"
  );
  labels
}

#[test]
#[should_panic(expected = "a capability names no window")]
fn a_capability_without_a_window_is_refused() {
  labels_in(&serde_json::json!({ "windows": [] }));
}

#[test]
#[should_panic(expected = "a capability names a window without a label")]
fn a_capability_with_an_empty_label_is_refused() {
  labels_in(&serde_json::json!({ "windows": ["main", ""] }));
}

macro_rules! manifest_command_names {
  ($($handler:path => $name:literal,)*) => {
    &[$($name),*]
  };
}

const MANIFEST_COMMANDS: &[&str] = with_stella_commands!(manifest_command_names);

/// Commands in `command_manifest.rs` intentionally granted to no window, each
/// paired with the reason. Any entry that is reachable from a window, or no
/// longer in the manifest, fails the test.
const COMMANDS_FOR_NO_WINDOW: &[(&str, &str)] = &[
  (
    "open_session_file",
    "called natively from tray/session_manager; no page invokes it",
  ),
  (
    "reveal_session",
    "called natively from tray/session_manager; no page invokes it",
  ),
  (
    "finish_session",
    "called natively from tray/session_manager; no page invokes it",
  ),
  (
    "retry_session",
    "called natively from tray/session_manager; no page invokes it",
  ),
  (
    "respond_to_takeover",
    "called natively from session_manager; no page invokes it",
  ),
  (
    "open_edit_root",
    "called natively from session_manager; no page invokes it",
  ),
  (
    "clipboard_update_item",
    "no page invokes it; unused manifest entry",
  ),
  (
    "harness_remove",
    "no page invokes it; unused manifest entry",
  ),
  (
    "local_linked_folders_get",
    "pre-existing gap: invoked by LocalLinkedFoldersSection.tsx without a capability grant",
  ),
  (
    "local_linked_folders_pick",
    "pre-existing gap: invoked by LocalLinkedFoldersSection.tsx without a capability grant",
  ),
  (
    "local_linked_folders_remove",
    "pre-existing gap: invoked by LocalLinkedFoldersSection.tsx without a capability grant",
  ),
];

fn access_on(window: &tauri::WebviewWindow<MockRuntime>, command: &str) -> Access {
  let answer = get_ipc_response(
    window,
    InvokeRequest {
      cmd: command.into(),
      callback: CallbackFn(0),
      error: CallbackFn(1),
      url: PAGE_URL.parse().unwrap(),
      body: InvokeBody::default(),
      headers: Default::default(),
      invoke_key: INVOKE_KEY.to_string(),
    },
  );
  match answer {
    Ok(body) => {
      assert_eq!(body.deserialize::<String>().unwrap(), REACHED);
      Access::Reached
    }
    Err(error) => {
      let error = error.as_str().unwrap();
      assert!(
        error.starts_with(&format!("{command} not allowed")),
        "{error}"
      );
      Access::Refused
    }
  }
}

#[test]
fn every_manifest_command_is_reachable_from_at_least_one_window() {
  let app = app();
  let labels = window_labels();
  let windows: Vec<(String, tauri::WebviewWindow<MockRuntime>)> = labels
    .into_iter()
    .map(|label| {
      let window = builder(&app, &label, "index.html", WindowKind::Panel)
        .build()
        .unwrap();
      (label, window)
    })
    .collect();

  let manifest: BTreeSet<&str> = MANIFEST_COMMANDS.iter().copied().collect();
  let exempt: std::collections::BTreeMap<&str, &str> =
    COMMANDS_FOR_NO_WINDOW.iter().copied().collect();
  assert_eq!(
    exempt.len(),
    COMMANDS_FOR_NO_WINDOW.len(),
    "duplicate entry in COMMANDS_FOR_NO_WINDOW"
  );
  for (&command, &reason) in &exempt {
    assert!(
      manifest.contains(command),
      "COMMANDS_FOR_NO_WINDOW names {command} which is not in command_manifest.rs"
    );
    assert!(
      !reason.trim().is_empty(),
      "COMMANDS_FOR_NO_WINDOW entry {command} has no reason"
    );
  }

  let mut unreachable = Vec::new();
  let mut unexpectedly_reachable = Vec::new();
  for &command in MANIFEST_COMMANDS {
    let reached_by: Vec<&str> = windows
      .iter()
      .filter(|(_, window)| access_on(window, command) == Access::Reached)
      .map(|(label, _)| label.as_str())
      .collect();
    if exempt.contains_key(command) {
      if !reached_by.is_empty() {
        unexpectedly_reachable.push((command, reached_by));
      }
    } else if reached_by.is_empty() {
      unreachable.push(command);
    }
  }

  assert!(
    unexpectedly_reachable.is_empty(),
    "commands listed in COMMANDS_FOR_NO_WINDOW are reachable: {unexpectedly_reachable:?}"
  );
  assert!(
    unreachable.is_empty(),
    "manifest commands not granted to any window:\n{}",
    unreachable.join("\n")
  );
}

fn access(app: &App<MockRuntime>, label: &str, command: &str) -> Access {
  let window = builder(app, label, "index.html", WindowKind::Panel)
    .build()
    .unwrap();
  access_on(&window, command)
}

fn assert_reached_only_from(windows: &[&str], command: &str) {
  let app = app();
  let labels = window_labels();
  assert!(windows.iter().all(|window| labels.contains(*window)));
  for label in &labels {
    let expected = if windows.contains(&label.as_str()) {
      Access::Reached
    } else {
      Access::Refused
    };
    assert_eq!(
      access(&app, label, command),
      expected,
      "{command} from {label}"
    );
  }
}

macro_rules! only_from {
  ($windows:expr => $($command:ident),* $(,)?) => {
    $(
      #[test]
      fn $command() {
        assert_reached_only_from($windows, stringify!($command));
      }
    )*
  };
}

only_from! {
  &[SETTINGS_WINDOW_LABEL] =>
  dictation_get_cleanup_models,
  dictation_open_keyboard_settings,
  dictation_set_citation_form,
  dictation_set_cleanup_instructions,
  dictation_set_cleanup_model,
  dictation_set_cleanup_place,
  dictation_set_instruction_phrases,
  dictation_set_key_mode,
  dictation_set_stop_phrases,
  activity_remove_app_exclusion,
}

only_from! {
  &[ACTIVITY_WINDOW_LABEL, SETTINGS_WINDOW_LABEL] =>
  activity_set_app_detail_capture,
}

only_from! {
  &[ONBOARDING_WINDOW_LABEL] =>
  onboarding_set_try_it_ready,
}
