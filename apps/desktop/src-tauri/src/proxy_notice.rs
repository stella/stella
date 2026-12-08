//! Says what to change when the system's proxy settings leave the desktop no
//! route to a destination: they list only proxies it cannot connect through
//! (an FTP proxy, a proxy type it does not know) and no direct connection.
//! Requests there fail at once, and the feature that sent one can only say it
//! failed, so a system notification names the settings to change.

use std::{
  sync::Mutex,
  time::{Duration, Instant},
};

use tauri::AppHandle;

/// Another blocked destination this soon after a notice shows nothing new:
/// the settings are the same, and many requests can be blocked at once.
const REPEAT_WINDOW: Duration = Duration::from_secs(60 * 60);

/// Shows the notice for blocked destinations from now on.
pub(crate) fn install(app: &AppHandle) {
  let app = app.clone();
  let epoch = Instant::now();
  let shown_at = Mutex::new(None);
  crate::http_client::on_blocked_route(move || {
    if take_turn(&shown_at, epoch.elapsed()) {
      notify(&app);
    }
  });
}

/// Whether a notice shows at `now` (time since the app started), recording
/// it when it does.
fn take_turn(shown_at: &Mutex<Option<Duration>>, now: Duration) -> bool {
  let mut shown_at = shown_at
    .lock()
    .unwrap_or_else(std::sync::PoisonError::into_inner);
  let due = shown_at.is_none_or(|shown| now.saturating_sub(shown) >= REPEAT_WINDOW);
  if due {
    *shown_at = Some(now);
  }
  due
}

fn notify(app: &AppHandle) {
  use tauri_plugin_notification::NotificationExt;

  use crate::i18n::t;
  use crate::logging::best_effort;

  best_effort(
    app
      .notification()
      .builder()
      .title(t("notification.proxyBlockedTitle"))
      .body(t("notification.proxyBlockedBody"))
      .show(),
    "a blocked proxy route was not notified",
  );
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_notice_shows_once_per_window() {
    let shown_at = Mutex::new(None);
    let start = Duration::from_secs(5);
    assert!(take_turn(&shown_at, start));
    assert!(!take_turn(&shown_at, start));
    assert!(!take_turn(
      &shown_at,
      start + REPEAT_WINDOW - Duration::from_secs(1)
    ));
    assert!(take_turn(&shown_at, start + REPEAT_WINDOW));
    assert!(!take_turn(
      &shown_at,
      start + REPEAT_WINDOW + Duration::from_secs(1)
    ));
  }

  #[test]
  fn every_locale_says_what_to_change() {
    for key in [
      "notification.proxyBlockedTitle",
      "notification.proxyBlockedBody",
    ] {
      assert_eq!(
        crate::i18n::locales_missing(key),
        Vec::<&str>::new(),
        "{key}"
      );
    }
  }
}
