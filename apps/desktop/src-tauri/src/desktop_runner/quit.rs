//! What a quit does with the agents at work on this computer.
//!
//! A member who quits is asked: their agents end with the app, or the app
//! stays. Agents that were turned off and still end are waited for without a
//! question. Either way the wait has a limit, after which the member decides
//! whether the app goes without them. An exit nobody was asked about, as when
//! macOS logs out, restarts or shuts down, asks nothing: the agents are told to
//! end and the app goes a moment later. An update that relaunches the app, and
//! a crash, ask nothing here and keep every run.

use std::time::Duration;

use futures_util::future::BoxFuture;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::oneshot;

use super::DesktopRunnerControl;
use super::lifecycle::{Agents, Phase};
use crate::harness_sidecar::{FORCED_SHUTDOWN, Shutdown};
use crate::i18n::t;

/// How long a quit waits for the agents: past the end of a holder's process,
/// the last step for one that does not answer, and a margin to tell the API how
/// each run ended. So the member is asked to quit without them only once every
/// step was tried, or when the ending hangs.
pub(super) const QUIT_LIMIT: Duration =
  FORCED_SHUTDOWN.saturating_add(Duration::from_secs(5));
/// How long an exit nobody was asked about waits for the agents. A log-out
/// waits for the app meanwhile.
const SESSION_END_LIMIT: Duration = Duration::from_secs(3);

const STILL_WORKING: &str = "agentsEnding.stillWorking";
const SEVERAL_STILL_WORKING: &str = "agentsEnding.severalStillWorking";
const NOT_ENDED: &str = "agentsEnding.notEndedBody";
const STOP_AND_QUIT: &str = "agentsEnding.stopAndQuit";
const STOP_ALL_AND_QUIT: &str = "agentsEnding.stopAllAndQuit";
const QUIT: &str = "tray.quitStellaDesktop";
const CANCEL: &str = "dialog.cancel";

/// The member who quits, as they are asked.
pub(super) trait Member: Sync {
  /// Whether the `count` agents at work stop and the app quits.
  fn stops_agents(&self, count: usize) -> BoxFuture<'_, bool>;
  /// Whether the app quits although an agent could not be stopped.
  fn quits_anyway(&self) -> BoxFuture<'_, bool>;
}

/// Whether the app quits now, with `at_work` agents at work. One quit is
/// answered at a time; another one meanwhile changes nothing.
pub(super) async fn may_quit(
  agents: &Agents,
  at_work: usize,
  member: &impl Member,
) -> bool {
  let Ok(_answered) = agents.quit.try_lock() else {
    return false;
  };
  let shutdown = match agents.phase() {
    Phase::Off => return true,
    Phase::Serving if at_work == 0 => return true,
    Phase::Serving => {
      if !member.stops_agents(at_work).await {
        return false;
      }
      agents.end_to_quit(QUIT_LIMIT).await
    }
    Phase::Ending => agents.end_to_quit(QUIT_LIMIT).await,
    Phase::NotEnded => Shutdown::Unconfirmed,
  };
  if shutdown == Shutdown::Ended || member.quits_anyway().await {
    return true;
  }
  agents.stay();
  false
}

/// The member's answer to a quit, asked in a dialog when it has to be.
pub(crate) async fn member_quits(app: &AppHandle) -> bool {
  let control = app.state::<DesktopRunnerControl>();
  may_quit(&control.agents, control.journal.at_work(), &Dialogs(app)).await
}

/// The app ends in a way nobody was asked about, as when macOS ends the
/// session: tell the agents to end and wait a moment. What takes longer is
/// ended by their holder, for as long as the system lets it run.
pub(crate) fn session_ends(app: &AppHandle) {
  let control = app.state::<DesktopRunnerControl>();
  let agents = &control.agents;
  if control.journal.at_work() == 0 && agents.phase() != Phase::Ending {
    return;
  }
  let ended = tauri::async_runtime::block_on(agents.end_to_quit(SESSION_END_LIMIT));
  if ended != Shutdown::Ended {
    tracing::warn!("the app exited before every agent ended");
  }
}

struct Dialogs<'a>(&'a AppHandle);

impl Member for Dialogs<'_> {
  fn stops_agents(&self, count: usize) -> BoxFuture<'_, bool> {
    let (said, stop) = if count == 1 {
      (STILL_WORKING, STOP_AND_QUIT)
    } else {
      (SEVERAL_STILL_WORKING, STOP_ALL_AND_QUIT)
    };
    Box::pin(ask(self.0, said, None, stop))
  }

  fn quits_anyway(&self) -> BoxFuture<'_, bool> {
    Box::pin(ask(self.0, STILL_WORKING, Some(NOT_ENDED), QUIT))
  }
}

/// Asks in a dialog of the system's own, which needs no window of the app's.
async fn ask(app: &AppHandle, said: &str, more: Option<&str>, confirm: &str) -> bool {
  #[cfg(target_os = "macos")]
  let _in_front = app.run_on_main_thread(|| {
    stella_desktop_macos::activate_for_dialog();
  });
  let (title, message) = wording(t(said), more.map(t));
  let (answered, answer) = oneshot::channel();
  app
    .dialog()
    .message(message)
    .title(title)
    .kind(MessageDialogKind::Warning)
    .buttons(MessageDialogButtons::OkCancelCustom(
      t(confirm).to_owned(),
      t(CANCEL).to_owned(),
    ))
    .show(move |confirmed| {
      let _asked = answered.send(confirmed);
    });
  answer.await.unwrap_or(false)
}

/// A dialog's title and text. macOS sets the title in bold above the text.
#[cfg(not(windows))]
fn wording(said: &str, more: Option<&str>) -> (String, String) {
  (said.to_owned(), more.unwrap_or_default().to_owned())
}

/// A dialog's title and text. Windows shows the title in the caption only,
/// where it names the app.
#[cfg(windows)]
fn wording(said: &str, more: Option<&str>) -> (String, String) {
  let text = more.map_or_else(|| said.to_owned(), |more| format!("{said}\n\n{more}"));
  ("stella desktop".to_owned(), text)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn every_locale_asks_in_its_own_words() {
    for key in [
      STILL_WORKING,
      SEVERAL_STILL_WORKING,
      NOT_ENDED,
      STOP_AND_QUIT,
      STOP_ALL_AND_QUIT,
      QUIT,
      CANCEL,
    ] {
      assert_eq!(
        crate::i18n::locales_missing(key),
        Vec::<&str>::new(),
        "{key}"
      );
    }
  }
}
