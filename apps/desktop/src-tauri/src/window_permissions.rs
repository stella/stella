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

fn access(app: &App<MockRuntime>, label: &str, command: &str) -> Access {
  let window = builder(app, label, "index.html", WindowKind::Panel)
    .build()
    .unwrap();
  let answer = get_ipc_response(
    &window,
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
