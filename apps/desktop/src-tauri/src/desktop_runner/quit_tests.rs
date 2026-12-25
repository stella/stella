//! Quitting with agents at work, against the owner on a computer that only
//! records what it was told.

use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use futures_util::future::BoxFuture;

use super::lifecycle::Phase;
use super::lifecycle_tests::{Owned, SETTLES_WITHIN, SLOW, go_by, on};
use super::quit::{Member, QUIT_LIMIT, may_quit};
use crate::feature_gate::AgentAccess;
use crate::harness_sidecar::Shutdown;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Asked {
  StopsAgents(usize),
  QuitsAnyway,
}

/// A member who answers after `thinks`.
struct Answers {
  stops_agents: bool,
  quits_anyway: bool,
  thinks: Duration,
  asked: Mutex<Vec<Asked>>,
}

impl Answers {
  fn new(stops_agents: bool, quits_anyway: bool) -> Self {
    Self {
      stops_agents,
      quits_anyway,
      thinks: Duration::ZERO,
      asked: Mutex::new(Vec::new()),
    }
  }

  fn asked(&self) -> Vec<Asked> {
    self
      .asked
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .clone()
  }

  fn answer(&self, asked: Asked, answer: bool) -> BoxFuture<'_, bool> {
    self
      .asked
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .push(asked);
    Box::pin(async move {
      go_by(self.thinks).await;
      answer
    })
  }
}

impl Member for Answers {
  fn stops_agents(&self, count: usize) -> BoxFuture<'_, bool> {
    self.answer(Asked::StopsAgents(count), self.stops_agents)
  }

  fn quits_anyway(&self) -> BoxFuture<'_, bool> {
    self.answer(Asked::QuitsAnyway, self.quits_anyway)
  }
}

/// An owner that settled on `access`.
async fn settled(access: &AgentAccess, endings: &[(Duration, Shutdown)]) -> Owned {
  let owned = Owned::new(None, endings);
  owned.decide(access);
  go_by(SETTLES_WITHIN).await;
  owned
}

#[tokio::test(start_paused = true)]
async fn a_quit_with_no_agent_at_work_asks_nothing() {
  for access in [on("a"), AgentAccess::Off, AgentAccess::NotKnown] {
    let owned = settled(&access, &[]).await;
    let before = owned.stands();
    let member = Answers::new(false, false);
    assert!(may_quit(&owned.agents, 0, &member).await, "{access:?}");
    assert!(member.asked().is_empty());
    assert_eq!(owned.stands(), before, "{access:?}");
  }
}

#[tokio::test(start_paused = true)]
async fn a_member_who_agrees_quits_once_every_agent_ended() {
  for count in [1, 2] {
    let owned = settled(&on("a"), &[(SLOW, Shutdown::Ended)]).await;
    let member = Answers::new(true, false);
    assert!(may_quit(&owned.agents, count, &member).await);
    assert_eq!(member.asked(), [Asked::StopsAgents(count)]);
    assert_eq!(owned.stands(), (None, 0, Phase::Off, 1, 1));

    // Nothing starts while the app goes, whatever is decided meanwhile.
    owned.decide(&on("b"));
    go_by(SETTLES_WITHIN).await;
    assert_eq!(owned.stands(), (None, 0, Phase::Off, 1, 1));
  }
}

#[tokio::test(start_paused = true)]
async fn a_member_who_cancels_leaves_every_agent_at_work() {
  let owned = settled(&on("a"), &[]).await;
  let before = owned.stands();
  let member = Answers::new(false, false);
  assert!(!may_quit(&owned.agents, 1, &member).await);
  go_by(SETTLES_WITHIN).await;
  assert_eq!(owned.stands(), before);
  owned.agrees_with(&on("a"), "cancelled");
}

#[tokio::test(start_paused = true)]
async fn agents_turned_off_and_still_ending_are_waited_for_without_a_question() {
  let owned = settled(&on("a"), &[(SLOW, Shutdown::Ended)]).await;
  owned.decide(&AgentAccess::Off);
  go_by(SLOW / 2).await;
  assert_eq!(owned.agents.phase(), Phase::Ending);
  let member = Answers::new(false, false);
  assert!(may_quit(&owned.agents, 1, &member).await);
  assert!(member.asked().is_empty());
  assert_eq!(owned.stands(), (None, 0, Phase::Off, 1, 1));
}

#[tokio::test(start_paused = true)]
async fn an_agent_that_cannot_be_ended_never_keeps_the_app_from_quitting() {
  for quits_anyway in [true, false] {
    let owned = settled(&on("a"), &[(SLOW, Shutdown::Unconfirmed)]).await;
    let member = Answers::new(true, quits_anyway);
    assert_eq!(may_quit(&owned.agents, 1, &member).await, quits_anyway);
    assert_eq!(member.asked(), [Asked::StopsAgents(1), Asked::QuitsAnyway]);
    go_by(SETTLES_WITHIN).await;
    if quits_anyway {
      // A later try worked, and nothing started again.
      assert_eq!(owned.stands(), (None, 0, Phase::Off, 1, 2));
    } else {
      // The app stays, so its decision counts again.
      owned.agrees_with(&on("a"), "stayed");
    }
  }
}

#[tokio::test(start_paused = true)]
async fn a_quit_is_answered_although_the_ending_never_returns() {
  let owned = settled(&on("a"), &[(Duration::MAX, Shutdown::Ended)]).await;
  for (quits_anyway, asked) in [
    (false, vec![Asked::StopsAgents(1), Asked::QuitsAnyway]),
    // The app stayed; the next quit meets the same ending and is answered too.
    (true, vec![Asked::QuitsAnyway]),
  ] {
    let member = Answers::new(true, quits_anyway);
    let answered =
      tokio::time::timeout(QUIT_LIMIT * 2, may_quit(&owned.agents, 1, &member));
    assert_eq!(answered.await, Ok(quits_anyway));
    assert_eq!(member.asked(), asked);
    assert_eq!(owned.agents.phase(), Phase::Ending);
  }
}

#[tokio::test(start_paused = true)]
async fn an_ending_that_failed_before_the_quit_is_said_at_once() {
  let failing = [(Duration::ZERO, Shutdown::Unconfirmed); 20];
  let owned = settled(&on("a"), &failing).await;
  owned.decide(&AgentAccess::Off);
  go_by(SLOW).await;
  assert_eq!(owned.agents.phase(), Phase::NotEnded);
  let member = Answers::new(false, true);
  assert!(may_quit(&owned.agents, 1, &member).await);
  assert_eq!(member.asked(), [Asked::QuitsAnyway]);
}

#[tokio::test(start_paused = true)]
async fn a_second_quit_while_one_is_answered_asks_nothing() {
  let owned = settled(&on("a"), &[]).await;
  let first = Answers {
    thinks: SLOW,
    ..Answers::new(true, false)
  };
  let second = Answers::new(true, true);
  let (quits, again) = tokio::join!(may_quit(&owned.agents, 1, &first), async {
    go_by(SLOW / 2).await;
    may_quit(&owned.agents, 1, &second).await
  });
  assert!(quits);
  assert!(!again);
  assert!(second.asked().is_empty());
}
