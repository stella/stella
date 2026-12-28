//! Says that an agent is still at work after the agents were turned off. The
//! member may have turned them off in a browser, or signed out, so a system
//! notification says it besides the app's settings.

use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

use crate::i18n::t;

const TITLE: &str = "agentsEnding.stillWorking";
const BODY: &str = "agentsEnding.notEndedBody";

pub(super) fn show(app: &AppHandle) {
  crate::logging::best_effort(
    app
      .notification()
      .builder()
      .title(t(TITLE))
      .body(t(BODY))
      .show(),
    "an agent that could not be ended was not notified",
  );
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn every_locale_says_what_to_do() {
    for key in [TITLE, BODY] {
      assert_eq!(
        crate::i18n::locales_missing(key),
        Vec::<&str>::new(),
        "{key}"
      );
    }
  }
}
