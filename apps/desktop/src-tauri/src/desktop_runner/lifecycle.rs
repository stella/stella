//! The one owner of starting and ending the agents on this computer.
//!
//! It follows the account decision itself ([`AgentAccess`]), so every way the
//! agents are turned off is one way here: the member's switch, a sign-out, a
//! refused or revoked key, another account, policy. One step runs at a time:
//! a start waits until the ending before it is done, and an ending can only
//! reach what was started before it.
//!
//! What an earlier app left at work counts like what this one started. An app
//! that starts for the same account takes it over; one that starts with the
//! agents off, or for another account, ends it.
//!
//! A quit the member agreed to, and an exit nobody was asked about, end
//! everything the same way ([`Agents::end_to_quit`]), whatever the decision
//! says.

use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::Serialize;
use tokio::sync::watch;

use super::journal::SharedJournal;
use super::state::RunnerState;
use crate::feature_gate::AgentAccess;
use crate::harness_sidecar::Shutdown;

/// An ending shows once it has taken this long; most are over before.
const ENDING_SHOWS_AFTER: Duration = Duration::from_secs(1);
/// How soon an ending that left an agent at work is tried again.
const END_RETRY: Duration = Duration::from_secs(30);
/// How long an ending waits until the API has the end of every run.
pub(super) const TOLD_LIMIT: Duration = Duration::from_secs(3);
const TOLD_POLL: Duration = Duration::from_millis(50);

/// What the owner does with the agents now, as the window reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
  /// No runner, and the last ending, if any, was confirmed.
  Off,
  /// A runner serves the account.
  Serving,
  /// Everything at work is being ended, and it takes a while.
  Ending,
  /// An agent may still be at work: the ending could not be confirmed and is
  /// tried again.
  NotEnded,
}

/// What the owner follows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Orders {
  /// Changes with every account decision; what it says is read from the
  /// computer, so the newest one always counts.
  pub(super) decisions: u64,
  /// The app quits: everything at work ends, and nothing starts.
  pub(super) quitting: bool,
}

/// The agents on this computer, as the rest of the app reaches their owner.
pub(super) struct Agents {
  pub(super) orders: watch::Sender<Orders>,
  pub(super) phase: watch::Sender<Phase>,
  /// Held while one quit is answered.
  pub(super) quit: tokio::sync::Mutex<()>,
}

impl Default for Agents {
  fn default() -> Self {
    Self {
      orders: watch::channel(Orders::default()).0,
      phase: watch::channel(Phase::Off).0,
      quit: tokio::sync::Mutex::new(()),
    }
  }
}

impl Agents {
  pub(super) fn phase(&self) -> Phase {
    *self.phase.borrow()
  }

  /// A decision was installed: the owner reads what it says now.
  pub(super) fn decided(&self) {
    self
      .orders
      .send_modify(|orders| orders.decisions = orders.decisions.wrapping_add(1));
  }

  /// End everything at work and wait until this ending, or one under way, is
  /// over, for `limit` at most: one that takes longer goes on unconfirmed.
  /// Nothing starts afterwards until [`Self::stay`].
  pub(super) async fn end_to_quit(&self, limit: Duration) -> Shutdown {
    let mut phases = self.phase.subscribe();
    self.orders.send_modify(|orders| orders.quitting = true);
    let over = async {
      loop {
        let phase = *phases.borrow_and_update();
        match phase {
          Phase::Off => return Shutdown::Ended,
          Phase::NotEnded => return Shutdown::Unconfirmed,
          Phase::Serving | Phase::Ending => {}
        }
        if phases.changed().await.is_err() {
          return Shutdown::Unconfirmed;
        }
      }
    };
    tokio::time::timeout(limit, over)
      .await
      .unwrap_or(Shutdown::Unconfirmed)
  }

  /// The app does not quit after all: the decision counts again.
  pub(super) fn stay(&self) {
    self.orders.send_modify(|orders| orders.quitting = false);
  }
}

/// A runner task and its stop signal.
pub(super) struct StartedRunner {
  pub(super) stop: watch::Sender<bool>,
  pub(super) task: tokio::task::JoinHandle<()>,
}

impl StartedRunner {
  fn is_running(&self) -> bool {
    !self.task.is_finished()
  }

  async fn stop(self) {
    self.stop.send_replace(true);
    if self.task.await.is_err() {
      tracing::warn!("the desktop runner task failed");
    }
  }
}

/// The computer the owner acts on.
pub(super) trait Computer: Send + Sync + 'static {
  /// The decision as it stands now.
  fn access(&self) -> AgentAccess;
  /// The account an earlier app's agents worked for, when it is recorded.
  fn left_for(&self) -> Option<String>;
  fn start(&self, account: &str) -> StartedRunner;
  /// End every run and everything runs left at work.
  fn end(&self) -> BoxFuture<'_, Shutdown>;
  /// Whether the API still has to hear of an end the runner can tell it now.
  fn telling(&self) -> bool;
  /// A decision says the agents are on or off, for what else follows it.
  fn decided(&self, on: bool);
}

/// Whether the API still has to store the end of a run, and is there to.
pub(super) fn telling(runner: &RunnerState, journal: &SharedJournal) -> bool {
  match runner {
    // The API took the socket, and hears of every end the journal holds.
    RunnerState::Resuming | RunnerState::Connected => journal.has_held_run(),
    // No API answered: a computer without a network waits for nothing. The
    // journal keeps the ends for the account's next runner.
    RunnerState::Connecting { .. }
    | RunnerState::Retrying { .. }
    | RunnerState::SignedOut
    | RunnerState::Replaced
    | RunnerState::UpgradeRequired { .. }
    | RunnerState::Off => false,
  }
}

/// What may be at work on this computer.
enum AtWork {
  Nothing,
  /// Whatever an earlier app left, for the account it recorded, if it did.
  Left {
    account: Option<String>,
  },
  Serving {
    account: String,
    runner: StartedRunner,
  },
  /// What an ending could not confirm.
  NotEnded,
}

/// Follow the orders until their source is gone. An ending waits `told_within`
/// at most for the API ([`TOLD_LIMIT`] in the app).
pub(super) async fn follow(
  computer: &impl Computer,
  mut orders: watch::Receiver<Orders>,
  phase: &watch::Sender<Phase>,
  told_within: Duration,
) {
  let mut at_work = AtWork::Left {
    account: computer.left_for(),
  };
  loop {
    let quitting = orders.borrow_and_update().quitting;
    let decision = computer.access();
    match decision {
      AgentAccess::On { .. } => computer.decided(true),
      AgentAccess::Off => computer.decided(false),
      AgentAccess::NotKnown => {}
    }
    let access = if quitting { AgentAccess::Off } else { decision };
    let on = matches!(access, AgentAccess::On { .. });
    at_work = match (access, at_work) {
      (AgentAccess::NotKnown, kept) | (AgentAccess::Off, kept @ AtWork::Nothing) => {
        kept
      }
      (AgentAccess::On { account }, AtWork::Nothing) => start(computer, account, phase),
      (AgentAccess::On { account }, AtWork::Left { account: left })
        if left.as_ref().is_none_or(|left| *left == account) =>
      {
        start(computer, account, phase)
      }
      (
        AgentAccess::On { account },
        AtWork::Serving {
          account: served,
          runner,
        },
      ) if account == served => {
        if runner.is_running() {
          AtWork::Serving { account, runner }
        } else {
          start(computer, account, phase)
        }
      }
      (AgentAccess::On { .. } | AgentAccess::Off, ending) => {
        end(computer, ending, phase, told_within).await
      }
    };
    // What was at work for another account ended: now this one's start.
    if on && matches!(at_work, AtWork::Nothing) {
      continue;
    }
    let retry = async {
      match at_work {
        AtWork::NotEnded => tokio::time::sleep(END_RETRY).await,
        AtWork::Nothing | AtWork::Left { .. } | AtWork::Serving { .. } => {
          std::future::pending().await
        }
      }
    };
    tokio::select! {
      changed = orders.changed() => if changed.is_err() {
        return;
      },
      () = retry => {}
    }
  }
}

fn start(
  computer: &impl Computer,
  account: String,
  phase: &watch::Sender<Phase>,
) -> AtWork {
  let runner = computer.start(&account);
  phase.send_replace(Phase::Serving);
  AtWork::Serving { account, runner }
}

/// End everything first and stop the runner last, so the API hears from this
/// computer how each run ended.
async fn end(
  computer: &impl Computer,
  ending: AtWork,
  phase: &watch::Sender<Phase>,
  told_within: Duration,
) -> AtWork {
  let everything = async {
    let shutdown = computer.end().await;
    if let AtWork::Serving { runner, .. } = ending {
      let told = async {
        while computer.telling() {
          tokio::time::sleep(TOLD_POLL).await;
        }
      };
      if tokio::time::timeout(told_within, told).await.is_err() {
        tracing::info!("the API did not confirm the end of every run in time");
      }
      runner.stop().await;
    }
    shutdown
  };
  tokio::pin!(everything);
  let shutdown = match tokio::time::timeout(ENDING_SHOWS_AFTER, &mut everything).await {
    Ok(shutdown) => shutdown,
    Err(_takes_longer) => {
      // Another try shows what the one before found until it finds better.
      phase.send_if_modified(|shown| {
        let first = *shown != Phase::NotEnded;
        if first {
          *shown = Phase::Ending;
        }
        first
      });
      everything.await
    }
  };
  match shutdown {
    Shutdown::Ended => {
      phase.send_replace(Phase::Off);
      AtWork::Nothing
    }
    Shutdown::Unconfirmed => {
      phase.send_if_modified(|shown| {
        std::mem::replace(shown, Phase::NotEnded) != Phase::NotEnded
      });
      AtWork::NotEnded
    }
  }
}
