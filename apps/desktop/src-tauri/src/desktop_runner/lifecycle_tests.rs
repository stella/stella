//! The owner against a computer that only keeps count: every short sequence
//! of account decisions, with endings that take no time, take long, or fail
//! first. The same owner on a real runner, supervisor and holder process is
//! in `sidecar_host_tests.rs`.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use tokio::sync::watch;

use super::journal::{Decision, Journal, JournalBacking, SharedJournal};
use super::lifecycle::{
  Agents, Computer, Phase, StartedRunner, TOLD_LIMIT, follow, telling,
};
use super::state::RunnerState;
use crate::feature_gate::AgentAccess;
use crate::harness_sidecar::Shutdown;

/// Only an API that took the socket is waited for, so a computer without a
/// network ends its agents as fast as one with nothing to tell.
#[test]
fn an_ending_waits_only_while_the_api_holds_the_socket() {
  let idle = SharedJournal::default();
  let holding = SharedJournal::default();
  holding.replace("a".to_owned(), Journal::open(JournalBacking::Memory, 0));
  holding
    .insert("run-1".to_owned(), Decision::Accepted, 0)
    .unwrap();
  let states = [
    (RunnerState::Off, false),
    (RunnerState::SignedOut, false),
    (RunnerState::Connecting { attempt: 1 }, false),
    (RunnerState::Resuming, true),
    (RunnerState::Connected, true),
    (
      RunnerState::Retrying {
        attempt: 1,
        retry_in_ms: 1000,
      },
      false,
    ),
    (
      RunnerState::UpgradeRequired {
        minimum_protocol: None,
        current_protocol: None,
      },
      false,
    ),
    (RunnerState::Replaced, false),
  ];
  for (state, waits) in states {
    assert_eq!(telling(&state, &holding), waits, "{state:?}");
    assert!(!telling(&state, &idle), "{state:?} with no run held");
  }
}

#[tokio::test(start_paused = true)]
async fn an_ending_goes_on_without_an_api_that_never_stores_it() {
  let owned = Owned::new(None, &[]);
  owned.computer.world.lock().unwrap().untold = true;
  owned.decide(&on("a"));
  go_by(Duration::from_secs(1)).await;
  owned.decide(&AgentAccess::Off);
  go_by(TOLD_LIMIT.mul_f32(0.9)).await;
  assert_eq!(owned.stands().1, 1, "the runner may still tell it");
  go_by(TOLD_LIMIT).await;
  owned.agrees_with(&AgentAccess::Off, "after the limit");
}

/// Longer than any ending with its retries below.
pub(super) const SETTLES_WITHIN: Duration = Duration::from_secs(300);
pub(super) const SLOW: Duration = Duration::from_secs(20);

/// Let `time` go by on the paused clock every test here runs on.
pub(super) async fn go_by(time: Duration) {
  tokio::time::sleep(time).await; // kit-allow: the clock is paused, no real time goes by
}

#[derive(Default)]
struct World {
  /// The account whose agents work on the computer.
  at_work: Option<String>,
  ending: bool,
  starts: usize,
  ends: usize,
  /// How many of the next runners end by themselves at once.
  short_runners: usize,
  /// How the next endings go: how long each takes, and how it ends. Without
  /// one left, an ending takes no time and works.
  endings: VecDeque<(Duration, Shutdown)>,
  /// The API never stores how a run ended.
  untold: bool,
}

impl World {
  /// Whether the runner that starts for `account` ends by itself at once.
  fn started(&mut self, account: &str) -> bool {
    assert!(!self.ending, "a start waits for the ending");
    assert!(
      self.at_work.as_deref().is_none_or(|held| held == account),
      "no other account's agents are at work when a runner starts"
    );
    self.at_work = Some(account.to_owned());
    self.starts += 1;
    let short = self.short_runners > 0;
    self.short_runners = self.short_runners.saturating_sub(1);
    short
  }
}

struct Fake {
  access: Mutex<AgentAccess>,
  left_for: Option<String>,
  world: Mutex<World>,
  runners: Arc<AtomicUsize>,
}

impl Computer for Arc<Fake> {
  fn access(&self) -> AgentAccess {
    self.access.lock().unwrap().clone()
  }

  fn left_for(&self) -> Option<String> {
    self.left_for.clone()
  }

  fn start(&self, account: &str) -> StartedRunner {
    assert_eq!(
      self.runners.fetch_add(1, Ordering::SeqCst),
      0,
      "one runner at a time"
    );
    let short = self.world.lock().unwrap().started(account);
    let (stop, mut stopped) = watch::channel(false);
    let runners = Arc::clone(&self.runners);
    let task = tokio::spawn(async move {
      if !short {
        drop(stopped.wait_for(|stopped| *stopped).await);
      }
      runners.fetch_sub(1, Ordering::SeqCst);
    });
    StartedRunner { stop, task }
  }

  fn end(&self) -> BoxFuture<'_, Shutdown> {
    Box::pin(async {
      let (takes, shutdown) = {
        let mut world = self.world.lock().unwrap();
        world.ending = true;
        world.ends += 1;
        world
          .endings
          .pop_front()
          .unwrap_or((Duration::ZERO, Shutdown::Ended))
      };
      go_by(takes).await;
      let mut world = self.world.lock().unwrap();
      world.ending = false;
      if shutdown == Shutdown::Ended {
        world.at_work = None;
      }
      shutdown
    })
  }

  fn telling(&self) -> bool {
    self.world.lock().unwrap().untold
  }

  fn decided(&self, _on: bool) {}
}

/// The owner at work on a computer.
pub(super) struct Owned {
  computer: Arc<Fake>,
  pub(super) agents: Arc<Agents>,
  owner: tokio::task::JoinHandle<()>,
}

impl Drop for Owned {
  fn drop(&mut self) {
    self.owner.abort();
  }
}

impl Owned {
  pub(super) fn new(left_for: Option<&str>, endings: &[(Duration, Shutdown)]) -> Self {
    let left_for = left_for.map(str::to_owned);
    let computer = Arc::new(Fake {
      access: Mutex::new(AgentAccess::NotKnown),
      left_for: left_for.clone(),
      world: Mutex::new(World {
        at_work: left_for,
        endings: endings.iter().copied().collect(),
        ..World::default()
      }),
      runners: Arc::new(AtomicUsize::new(0)),
    });
    let agents = Arc::new(Agents::default());
    let owned = (Arc::clone(&computer), Arc::clone(&agents));
    let orders = agents.orders.subscribe();
    let owner = tokio::spawn(async move {
      follow(&owned.0, orders, &owned.1.phase, TOLD_LIMIT).await;
    });
    Self {
      computer,
      agents,
      owner,
    }
  }

  pub(super) fn decide(&self, access: &AgentAccess) {
    *self.computer.access.lock().unwrap() = access.clone();
    self.agents.decided();
  }

  /// What the owner left once nothing is under way any more.
  pub(super) fn stands(&self) -> (Option<String>, usize, Phase, usize, usize) {
    let world = self.computer.world.lock().unwrap();
    (
      world.at_work.clone(),
      self.computer.runners.load(Ordering::SeqCst),
      self.agents.phase(),
      world.starts,
      world.ends,
    )
  }

  /// Agents work exactly when `access` says so, and for its account.
  pub(super) fn agrees_with(&self, access: &AgentAccess, case: &str) {
    let (at_work, runners, phase, ..) = self.stands();
    match access {
      AgentAccess::On { account } => assert_eq!(
        (at_work, runners, phase),
        (Some(account.clone()), 1, Phase::Serving),
        "{case}"
      ),
      AgentAccess::Off => {
        assert_eq!((at_work, runners, phase), (None, 0, Phase::Off), "{case}");
      }
      AgentAccess::NotKnown => {}
    }
  }
}

pub(super) fn on(account: &str) -> AgentAccess {
  AgentAccess::On {
    account: account.to_owned(),
  }
}

/// Every sequence of `length` decisions.
fn sequences(length: usize) -> Vec<Vec<AgentAccess>> {
  let decisions = [on("a"), on("b"), AgentAccess::Off, AgentAccess::NotKnown];
  let mut all = vec![Vec::new()];
  for _ in 0..length {
    all = all
      .into_iter()
      .flat_map(|sequence: Vec<AgentAccess>| {
        decisions.iter().map(move |next| {
          let mut longer = sequence.clone();
          longer.push(next.clone());
          longer
        })
      })
      .collect();
  }
  all
}

const ENDINGS: [&[(Duration, Shutdown)]; 3] = [
  &[],
  &[(SLOW, Shutdown::Ended), (SLOW, Shutdown::Ended)],
  &[
    (Duration::ZERO, Shutdown::Unconfirmed),
    (SLOW, Shutdown::Unconfirmed),
  ],
];

#[tokio::test(start_paused = true)]
async fn agents_work_exactly_while_the_decision_says_so() {
  for sequence in sequences(4) {
    for left_for in [None, Some("a")] {
      for endings in ENDINGS {
        let owned = Owned::new(left_for, endings);
        for (index, access) in sequence.iter().enumerate() {
          let before = owned.stands();
          owned.decide(access);
          go_by(SETTLES_WITHIN).await;
          let case = format!("{sequence:?} at {index}, left {left_for:?}, {endings:?}");
          owned.agrees_with(access, &case);
          if *access == AgentAccess::NotKnown {
            assert_eq!(owned.stands(), before, "nothing starts or ends: {case}");
          }
        }
      }
    }
  }
}

#[tokio::test(start_paused = true)]
async fn the_newest_decision_counts_when_they_come_faster_than_an_ending() {
  for sequence in sequences(4) {
    for left_for in [None, Some("a")] {
      for endings in ENDINGS {
        let owned = Owned::new(left_for, endings);
        for access in &sequence {
          owned.decide(access);
          go_by(Duration::from_millis(300)).await;
        }
        go_by(SETTLES_WITHIN).await;
        let case = format!("{sequence:?}, left {left_for:?}, {endings:?}");
        owned.agrees_with(sequence.last().unwrap(), &case);
      }
    }
  }
}

#[tokio::test(start_paused = true)]
async fn an_ending_shows_only_when_it_takes_a_while_and_a_failed_one_never_reads_as_off()
 {
  let owned = Owned::new(
    Some("a"),
    &[
      (Duration::from_millis(900), Shutdown::Ended),
      (SLOW, Shutdown::Unconfirmed),
      (SLOW, Shutdown::Unconfirmed),
      (SLOW, Shutdown::Ended),
    ],
  );
  let mut phase = owned.agents.phase.subscribe();
  let mut next = async || {
    phase.changed().await.unwrap();
    *phase.borrow_and_update()
  };
  owned.decide(&AgentAccess::Off);
  // The ending that is over at once is never announced.
  assert_eq!(next().await, Phase::Off);
  owned.decide(&on("a"));
  assert_eq!(next().await, Phase::Serving);
  owned.decide(&AgentAccess::Off);
  assert_eq!(next().await, Phase::Ending);
  assert_eq!(next().await, Phase::NotEnded);
  // Two more tries, and nothing said until one works.
  assert_eq!(next().await, Phase::Off);
  assert_eq!(owned.stands(), (None, 0, Phase::Off, 1, 4));
}

#[tokio::test(start_paused = true)]
async fn a_runner_that_ended_by_itself_starts_again_and_ends_no_agent() {
  let owned = Owned::new(None, &[]);
  owned.computer.world.lock().unwrap().short_runners = 1;
  for (starts, runners) in [(1, 0), (2, 1), (2, 1)] {
    owned.decide(&on("a"));
    go_by(SETTLES_WITHIN).await;
    assert_eq!(
      owned.stands(),
      (Some("a".to_owned()), runners, Phase::Serving, starts, 0)
    );
  }
}
