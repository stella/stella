//! Proof that an IPC call came from a local-only feature's own window.
//!
//! Local-only data (clipboard history, the activity timeline) reaches a
//! webview only through accessors that take a [`LocalCaller`]. The proof
//! requires both one of the feature's window labels and the bundled app
//! origin, so another window or a remote page cannot read the data even if a
//! capability grants it the command.

use std::marker::PhantomData;
use tauri::{
  AppHandle, Manager, Runtime,
  ipc::{CommandArg, CommandItem, InvokeError},
};

/// The feature is off or its account is being replaced. Unlike a
/// [`LocalWindowFeature::REFUSAL`], which names a window that never may call,
/// this passes: a change event follows, and the window reads again.
pub(crate) const FEATURE_UNAVAILABLE: &str = "local feature is not available now";

/// A local-only feature whose data is served to its windows only. Adding a
/// feature means one implementation here plus one entry in
/// `tests/local-only-features.ts`.
pub trait LocalWindowFeature {
  const WINDOW_LABELS: &'static [&'static str];
  /// The answer to a window or origin that may never call the feature.
  const REFUSAL: &'static str;

  /// Whether the feature exists right now; a feature that can be switched off
  /// refuses every call while it is off.
  fn is_available<R: Runtime>(_app: &AppHandle<R>) -> bool {
    true
  }

  fn account_binding<R: Runtime>(_app: &AppHandle<R>) -> Option<(u64, String)> {
    None
  }
}

pub struct LocalCaller<F> {
  feature: PhantomData<F>,
  account_binding: Option<(u64, String)>,
}

impl<F: LocalWindowFeature> LocalCaller<F> {
  fn verify(
    label: &str,
    url: Option<&tauri::Url>,
    dev_origin: Option<&tauri::Url>,
  ) -> Option<Self> {
    let feature_window = F::WINDOW_LABELS.contains(&label);
    let app_origin =
      url.is_some_and(|url| crate::app_window::is_app_origin(url, dev_origin));
    (feature_window && app_origin).then_some(Self {
      feature: PhantomData,
      account_binding: None,
    })
  }

  pub(crate) fn account_binding(&self) -> Option<&(u64, String)> {
    self.account_binding.as_ref()
  }

  #[cfg(test)]
  pub(crate) fn for_account_test(generation: u64, namespace: &str) -> Self {
    Self {
      feature: PhantomData,
      account_binding: Some((generation, namespace.into())),
    }
  }

  #[cfg(test)]
  pub(crate) fn for_test() -> Self {
    Self {
      feature: PhantomData,
      account_binding: None,
    }
  }
}

impl<'de, R: Runtime, F: LocalWindowFeature> CommandArg<'de, R> for LocalCaller<F> {
  fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
    let webview = command.message.webview();
    let url = webview.url().ok();
    let dev_origin = crate::app_window::dev_origin(&webview);
    let mut caller = Self::verify(webview.label(), url.as_ref(), dev_origin.as_ref())
      .ok_or_else(|| InvokeError::from(F::REFUSAL))?;
    caller.account_binding = F::account_binding(webview.app_handle());
    if !F::is_available(webview.app_handle()) {
      return Err(InvokeError::from(FEATURE_UNAVAILABLE));
    }
    Ok(caller)
  }
}

pub struct ClipboardWindows;

impl LocalWindowFeature for ClipboardWindows {
  const WINDOW_LABELS: &'static [&'static str] = &[
    crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
    crate::clipboard_window::CLIPBOARD_EDITOR_WINDOW_LABEL,
  ];
  const REFUSAL: &'static str = "clipboard history is not available here";
}

pub type ClipboardCaller = LocalCaller<ClipboardWindows>;

/// Clipboard settings: the Clips windows and the Settings window. These
/// commands change how history is kept and how its groups are named and
/// ordered; the one read returns those settings, never a clip.
pub struct ClipboardSettingsWindows;

impl LocalWindowFeature for ClipboardSettingsWindows {
  const WINDOW_LABELS: &'static [&'static str] = &[
    crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
    crate::clipboard_window::CLIPBOARD_EDITOR_WINDOW_LABEL,
    crate::SETTINGS_WINDOW_LABEL,
  ];
  const REFUSAL: &'static str = "clipboard settings are not available here";
}

pub type ClipboardSettingsCaller = LocalCaller<ClipboardSettingsWindows>;

/// The activity window: the only reader of the day timeline. It reads while
/// the account's history is readable; changes need Activity to be able to
/// record ([`LocalCaller::require_writable`]), and server actions check the
/// live decision themselves.
pub struct ActivityWindows;

impl LocalWindowFeature for ActivityWindows {
  const WINDOW_LABELS: &'static [&'static str] =
    &[crate::activity_window::ACTIVITY_WINDOW_LABEL];
  const REFUSAL: &'static str = "activity timeline is not available here";

  fn is_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    crate::activity::history_binding(app).is_some()
  }

  fn account_binding<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, String)> {
    crate::activity::history_binding(app)
  }
}

impl ActivityAccountFeature for ActivityWindows {}

/// Activity settings: the activity window and the Settings window. These
/// commands change settings or delete history; none returns the timeline.
pub struct ActivitySettingsWindows;

impl LocalWindowFeature for ActivitySettingsWindows {
  const WINDOW_LABELS: &'static [&'static str] = &[
    crate::activity_window::ACTIVITY_WINDOW_LABEL,
    crate::SETTINGS_WINDOW_LABEL,
  ];
  const REFUSAL: &'static str = "activity settings are not available here";

  fn is_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    ActivityWindows::is_available(app)
  }

  fn account_binding<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, String)> {
    ActivityWindows::account_binding(app)
  }
}

impl ActivityAccountFeature for ActivitySettingsWindows {}

/// Activity setup: the activity window, Settings and the setup window. These
/// commands read and change what setup offers (starting to record, details,
/// calls, consent to AI drafts); none deletes history or returns the
/// timeline or a day's apps.
pub struct ActivitySetupWindows;

impl LocalWindowFeature for ActivitySetupWindows {
  const WINDOW_LABELS: &'static [&'static str] = &[
    crate::activity_window::ACTIVITY_WINDOW_LABEL,
    crate::SETTINGS_WINDOW_LABEL,
    crate::onboarding::ONBOARDING_WINDOW_LABEL,
  ];
  const REFUSAL: &'static str = "activity setup is not available here";

  fn is_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    ActivityWindows::is_available(app)
  }

  fn account_binding<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, String)> {
    ActivityWindows::account_binding(app)
  }
}

impl ActivityAccountFeature for ActivitySetupWindows {}

/// A feature whose callers act on the linked account's activity store.
pub trait ActivityAccountFeature: LocalWindowFeature {}

impl<F: ActivityAccountFeature> LocalCaller<F> {
  pub(crate) fn require_current<R: Runtime>(
    &self,
    app: &AppHandle<R>,
  ) -> Result<(), String> {
    if self.account_binding.is_some()
      && self.account_binding == F::account_binding(app)
      && F::is_available(app)
    {
      return Ok(());
    }
    Err(FEATURE_UNAVAILABLE.into())
  }

  /// Refuses a change while Activity cannot record for the caller's
  /// account: its history is then read-only.
  pub(crate) fn require_writable<R: Runtime>(
    &self,
    app: &AppHandle<R>,
  ) -> Result<(), String> {
    self.require_current(app)?;
    if self.account_binding.is_some()
      && self.account_binding == crate::activity::capture_binding(app)
    {
      return Ok(());
    }
    Err(ACTIVITY_READ_ONLY.into())
  }
}

pub(crate) const ACTIVITY_READ_ONLY: &str =
  "activity history is read-only while it cannot record";

pub type ActivityCaller = LocalCaller<ActivityWindows>;

pub type ActivitySettingsCaller = LocalCaller<ActivitySettingsWindows>;

pub type ActivitySetupCaller = LocalCaller<ActivitySetupWindows>;

#[cfg(test)]
mod tests {
  use super::*;

  const OTHER_LABELS: [&str; 7] = [
    "main",
    "pdf-sign-dialog",
    "selfhost-connect-dialog",
    "takeover-dialog",
    "clipboard ",
    "Clipboard",
    "",
  ];

  fn assert_only_feature_windows_on_the_app_origin<F: LocalWindowFeature>() {
    let page = tauri::Url::parse("tauri://localhost/index.html").unwrap();
    let dev = tauri::Url::parse("http://127.0.0.1:5177").unwrap();
    let dev_page = tauri::Url::parse("http://127.0.0.1:5177/index.html").unwrap();
    assert!(!F::WINDOW_LABELS.is_empty());
    for label in F::WINDOW_LABELS {
      assert!(LocalCaller::<F>::verify(label, Some(&page), None).is_some());
      assert!(LocalCaller::<F>::verify(label, Some(&dev_page), Some(&dev)).is_some());
      assert!(LocalCaller::<F>::verify(label, Some(&dev_page), None).is_none());
      assert!(LocalCaller::<F>::verify(label, None, None).is_none());
      for remote in [
        "https://my.stll.app/",
        "https://example.org/index.html",
        "http://localhost:3000/",
      ] {
        let remote = tauri::Url::parse(remote).unwrap();
        assert!(LocalCaller::<F>::verify(label, Some(&remote), Some(&dev)).is_none());
      }
    }
    for label in OTHER_LABELS
      .iter()
      .filter(|label| !F::WINDOW_LABELS.contains(label))
    {
      assert!(LocalCaller::<F>::verify(label, Some(&page), None).is_none());
    }
  }

  #[test]
  fn every_refusal_has_a_reason_in_the_windows() {
    let reasons: std::collections::HashMap<String, String> =
      serde_json::from_str(include_str!("../../fixtures/native-refusals.json"))
        .unwrap();
    for refusal in [
      ClipboardWindows::REFUSAL,
      ClipboardSettingsWindows::REFUSAL,
      ActivityWindows::REFUSAL,
      ActivitySettingsWindows::REFUSAL,
      ActivitySetupWindows::REFUSAL,
    ] {
      assert_eq!(
        reasons.get(refusal).map(String::as_str),
        Some("windowRefused")
      );
    }
    assert_eq!(
      reasons.get(FEATURE_UNAVAILABLE).map(String::as_str),
      Some("featureUnavailable")
    );
  }

  #[test]
  fn clipboard_callers_are_clipboard_windows_on_the_app_origin() {
    assert_only_feature_windows_on_the_app_origin::<ClipboardWindows>();
  }

  #[test]
  fn clipboard_settings_callers_add_only_the_settings_window() {
    assert_only_feature_windows_on_the_app_origin::<ClipboardSettingsWindows>();
    assert_eq!(
      ClipboardSettingsWindows::WINDOW_LABELS,
      [
        crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
        crate::clipboard_window::CLIPBOARD_EDITOR_WINDOW_LABEL,
        crate::SETTINGS_WINDOW_LABEL,
      ]
    );
    let page = tauri::Url::parse("tauri://localhost/index.html").unwrap();
    // The Settings window reaches clipboard settings, never the history.
    assert!(
      LocalCaller::<ClipboardSettingsWindows>::verify(
        crate::SETTINGS_WINDOW_LABEL,
        Some(&page),
        None
      )
      .is_some()
    );
    assert!(
      LocalCaller::<ClipboardWindows>::verify(
        crate::SETTINGS_WINDOW_LABEL,
        Some(&page),
        None
      )
      .is_none()
    );
  }

  #[test]
  fn activity_callers_are_the_activity_window_on_the_app_origin() {
    assert_only_feature_windows_on_the_app_origin::<ActivityWindows>();
    for label in ClipboardWindows::WINDOW_LABELS {
      assert!(
        LocalCaller::<ActivityWindows>::verify(
          label,
          Some(&tauri::Url::parse("tauri://localhost/index.html").unwrap()),
          None
        )
        .is_none()
      );
    }
  }

  #[test]
  fn activity_settings_callers_add_only_the_settings_window() {
    assert_only_feature_windows_on_the_app_origin::<ActivitySettingsWindows>();
    assert_eq!(
      ActivitySettingsWindows::WINDOW_LABELS,
      [
        crate::activity_window::ACTIVITY_WINDOW_LABEL,
        crate::SETTINGS_WINDOW_LABEL,
      ]
    );
    let page = tauri::Url::parse("tauri://localhost/index.html").unwrap();
    // The Settings window reaches activity settings, never the timeline.
    assert!(
      LocalCaller::<ActivitySettingsWindows>::verify(
        crate::SETTINGS_WINDOW_LABEL,
        Some(&page),
        None
      )
      .is_some()
    );
    assert!(
      LocalCaller::<ActivityWindows>::verify(
        crate::SETTINGS_WINDOW_LABEL,
        Some(&page),
        None
      )
      .is_none()
    );
    for label in ClipboardWindows::WINDOW_LABELS {
      assert!(
        LocalCaller::<ActivitySettingsWindows>::verify(label, Some(&page), None)
          .is_none()
      );
    }
  }

  #[test]
  fn activity_setup_callers_add_only_the_setup_window() {
    assert_only_feature_windows_on_the_app_origin::<ActivitySetupWindows>();
    assert_eq!(
      ActivitySetupWindows::WINDOW_LABELS,
      [
        crate::activity_window::ACTIVITY_WINDOW_LABEL,
        crate::SETTINGS_WINDOW_LABEL,
        crate::onboarding::ONBOARDING_WINDOW_LABEL,
      ]
    );
    let page = tauri::Url::parse("tauri://localhost/index.html").unwrap();
    // Setup reaches its own choices, never activity settings or the timeline.
    let setup = crate::onboarding::ONBOARDING_WINDOW_LABEL;
    assert!(
      LocalCaller::<ActivitySetupWindows>::verify(setup, Some(&page), None).is_some()
    );
    assert!(
      LocalCaller::<ActivitySettingsWindows>::verify(setup, Some(&page), None)
        .is_none()
    );
    assert!(LocalCaller::<ActivityWindows>::verify(setup, Some(&page), None).is_none());
  }
}
