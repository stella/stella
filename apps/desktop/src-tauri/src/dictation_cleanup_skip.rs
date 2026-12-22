//! Escape while a dictation is cleaned up: it types the transcript as heard
//! at once and cancels the request. The key's gesture thread
//! (`dictation_gesture`) takes Escape for it with the keys a dictation
//! claims; the dictation thread waits here for the answer, the skip or the
//! time limit, whichever comes first, and types once after that.

use std::{
  future::Future,
  sync::atomic::{AtomicU64, Ordering},
  time::Duration,
};

use serde::Serialize;
use tokio::sync::oneshot;

/// How long Escape stays taken once cleanup is over. A press meant to skip
/// it may land just after the answer, and repeats while the key is still
/// down: neither is for the app in front.
pub const SETTLE: Duration = Duration::from_millis(500);

/// Tells the wait for a cleaned answer that the speaker skipped it.
pub type Skip = oneshot::Sender<()>;
/// Where the wait hears it. Once the [`Skip`] is gone unused, the wait goes
/// on for the answer alone.
pub type Skipped = oneshot::Receiver<()>;

/// Tells one cleanup from the next, so a late report about one never shows on
/// another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CleanupId(u64);

impl CleanupId {
  pub fn next() -> Self {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    Self(NEXT.fetch_add(1, Ordering::Relaxed))
  }
}

/// Whether Escape is kept from the app in front to skip a cleanup. The panel
/// offers the skip only while it is taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipKey {
  /// Nothing listens, or another app holds the key.
  #[default]
  NotTaken,
  Taken,
}

/// Where the gesture thread says whether one cleanup's Escape is taken, each
/// change once. Dropped, it says that it is not, so no way the claim ends
/// leaves the skip on offer.
pub struct SkipKeyReport {
  report: Box<dyn Fn(SkipKey) + Send>,
  said: SkipKey,
}

impl SkipKeyReport {
  pub fn new(report: impl Fn(SkipKey) + Send + 'static) -> Self {
    Self {
      report: Box::new(report),
      said: SkipKey::NotTaken,
    }
  }

  fn say(&mut self, key: SkipKey) {
    if self.said != key {
      self.said = key;
      (self.report)(key);
    }
  }
}

impl Drop for SkipKeyReport {
  fn drop(&mut self) {
    self.say(SkipKey::NotTaken);
  }
}

/// What Escape is to cleanup, as the gesture thread keeps it. Pure: `now` is
/// the same monotonic time the gesture runs on.
#[derive(Default)]
pub enum CleanupEscape {
  #[default]
  Free,
  /// Cleanup runs: the first press skips it, and later ones do nothing.
  Running {
    skip: Option<Skip>,
    report: SkipKeyReport,
  },
  /// Cleanup is over: a late press is taken and does nothing.
  Settling { until: Duration },
}

impl CleanupEscape {
  /// Cleanup started, `skip` ends the wait for it, and `report` hears
  /// whether Escape is taken for that.
  pub fn begin(&mut self, skip: Skip, report: SkipKeyReport) {
    *self = Self::Running {
      skip: Some(skip),
      report,
    };
  }

  /// Escape as the listener has it now.
  pub fn say(&mut self, key: SkipKey) {
    match self {
      Self::Running { report, .. } => report.say(key),
      Self::Free | Self::Settling { .. } => {}
    }
  }

  /// Cleanup is over: answered, skipped, timed out or failed.
  pub fn finish(&mut self, now: Duration) {
    if matches!(self, Self::Running { .. }) {
      *self = Self::Settling {
        until: now.saturating_add(SETTLE),
      };
    }
  }

  /// Whether Escape is kept from the app in front for cleanup.
  pub const fn claims(&self) -> bool {
    match self {
      Self::Free => false,
      Self::Running { .. } | Self::Settling { .. } => true,
    }
  }

  /// When the claim lapses with no further event.
  pub const fn deadline(&self) -> Option<Duration> {
    match self {
      Self::Settling { until } => Some(*until),
      Self::Free | Self::Running { .. } => None,
    }
  }

  pub fn elapse(&mut self, now: Duration) {
    if self.deadline().is_some_and(|until| now >= until) {
      *self = Self::Free;
    }
  }

  /// One press of Escape; whether it was cleanup's. While cleanup runs it
  /// always is, as the panel says so. A late press is the dictation's when
  /// one in progress claims Escape too.
  pub fn press(&mut self, dictation_claims: bool) -> bool {
    match self {
      Self::Free => false,
      Self::Running { skip, .. } => {
        if let Some(skip) = skip.take()
          && skip.send(()).is_err()
        {
          tracing::debug!("dictation cleanup was already over");
        }
        true
      }
      Self::Settling { .. } => !dictation_claims,
    }
  }
}

/// How the wait for a cleaned answer ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Waited<T> {
  Answered(T),
  /// The speaker pressed Escape.
  Skipped,
  TimedOut,
}

/// Waits for `request`, for at most `limit` and until the speaker skips it;
/// either way the request is dropped, which cancels it. A skip that comes
/// together with the answer wins: the speaker asked for the words as heard.
pub async fn wait_for<T>(
  limit: Duration,
  skipped: Skipped,
  request: impl Future<Output = T>,
) -> Waited<T> {
  tokio::select! {
    biased;
    Ok(()) = skipped => Waited::Skipped,
    answer = tokio::time::timeout(limit, request) => {
      answer.map_or(Waited::TimedOut, Waited::Answered)
    }
  }
}

#[cfg(test)]
mod tests {
  use std::{
    future::{pending, ready},
    sync::{
      Arc,
      atomic::{AtomicUsize, Ordering},
      mpsc,
    },
  };

  use super::*;

  const LIMIT: Duration = Duration::from_secs(20);
  const CLEANED: &str = "The hearing is on Thursday.";

  /// Counts the requests dropped, answered or not.
  struct Dropped(Arc<AtomicUsize>);

  impl Drop for Dropped {
    fn drop(&mut self) {
      self.0.fetch_add(1, Ordering::SeqCst);
    }
  }

  fn running() -> (CleanupEscape, Skipped) {
    let (skip, skipped) = oneshot::channel();
    let mut escape = CleanupEscape::default();
    escape.begin(skip, SkipKeyReport::new(|_key| {}));
    (escape, skipped)
  }

  /// A cleanup whose reports the receiver hears.
  fn reporting() -> (CleanupEscape, mpsc::Receiver<SkipKey>) {
    let (sender, said) = mpsc::channel();
    let mut escape = CleanupEscape::default();
    escape.begin(
      oneshot::channel().0,
      SkipKeyReport::new(move |key| sender.send(key).unwrap()),
    );
    (escape, said)
  }

  #[test]
  fn the_key_is_reported_when_it_is_taken_and_when_the_claim_ends() {
    for end in [
      (|mut escape| escape.finish(Duration::ZERO)) as fn(CleanupEscape),
      // The listener was replaced or crashed.
      drop,
    ] {
      let (mut escape, said) = reporting();
      escape.say(SkipKey::Taken);
      escape.say(SkipKey::Taken);
      end(escape);
      assert_eq!(
        said.iter().collect::<Vec<_>>(),
        [SkipKey::Taken, SkipKey::NotTaken]
      );
    }
  }

  #[test]
  fn a_key_another_app_holds_is_never_reported_as_taken() {
    let (mut escape, said) = reporting();
    escape.say(SkipKey::NotTaken);
    drop(escape);
    assert_eq!(said.iter().count(), 0);
  }

  #[test]
  fn a_settled_cleanup_reports_no_key() {
    let (mut escape, said) = reporting();
    escape.finish(Duration::ZERO);
    escape.say(SkipKey::Taken);
    assert!(escape.claims());
    assert_eq!(said.iter().count(), 0);
  }

  #[tokio::test(start_paused = true)]
  async fn a_skip_ends_the_wait_at_once_and_cancels_the_request() {
    let (mut escape, skipped) = running();
    let dropped = Arc::new(AtomicUsize::new(0));
    let held = Dropped(Arc::clone(&dropped));
    let request = async move {
      let _held = held;
      pending::<&str>().await
    };
    // The wait is polled first, so the press finds the request under way.
    let (waited, ()) = tokio::join!(
      biased;
      wait_for(LIMIT, skipped, request),
      async {
        assert!(escape.press(false));
        // The clock stands still while this task can run.
        tokio::task::yield_now().await;
        assert_eq!(dropped.load(Ordering::SeqCst), 1);
      },
    );
    assert_eq!(waited, Waited::Skipped);
  }

  /// The wait has one outcome, so the dictation thread types once, whatever
  /// side of the answer the press lands on.
  #[tokio::test(start_paused = true)]
  async fn a_press_before_the_answer_or_with_it_wins() {
    // Often enough that a wait which picks either at random is caught.
    for round in 0..16 {
      let answer_first = round % 2 == 0;
      let (mut escape, skipped) = running();
      let (answer, answered) = oneshot::channel();
      // Both are there before the wait looks again.
      let both = async {
        if answer_first {
          answer.send(CLEANED).unwrap();
          assert!(escape.press(false));
        } else {
          assert!(escape.press(false));
          answer.send(CLEANED).unwrap();
        }
      };
      let (waited, ()) = tokio::join!(biased; wait_for(LIMIT, skipped, answered), both);
      assert_eq!(waited, Waited::Skipped, "answer first: {answer_first}");
    }
  }

  #[tokio::test(start_paused = true)]
  async fn a_press_after_the_answer_changes_nothing_and_is_not_the_apps() {
    let (mut escape, skipped) = running();
    assert_eq!(
      wait_for(LIMIT, skipped, ready(CLEANED)).await,
      Waited::Answered(CLEANED)
    );
    assert!(escape.press(false));
  }

  #[tokio::test(start_paused = true)]
  async fn an_answer_is_taken_until_the_limit_and_not_at_it() {
    for (after, expected) in [
      (
        LIMIT.checked_sub(Duration::from_millis(1)),
        Waited::Answered(Ok(CLEANED)),
      ),
      (Some(LIMIT), Waited::TimedOut),
    ] {
      let after = after.unwrap();
      let (_escape, skipped) = running();
      let (answer, answered) = oneshot::channel();
      let (waited, heard) = tokio::join!(
        biased;
        wait_for(LIMIT, skipped, answered),
        async {
          tokio::time::advance(after).await;
          answer.send(CLEANED).is_ok()
        },
      );
      assert_eq!(waited, expected, "{after:?}");
      assert_eq!(heard, expected != Waited::TimedOut, "{after:?}");
    }
  }

  #[tokio::test(start_paused = true)]
  async fn a_listener_that_goes_away_leaves_the_wait_for_the_answer() {
    let (escape, skipped) = running();
    let (answer, answered) = oneshot::channel();
    // The wait sees the listener gone before the answer comes.
    let (waited, ()) = tokio::join!(
      biased;
      wait_for(LIMIT, skipped, answered),
      async {
        drop(escape);
        tokio::task::yield_now().await;
        answer.send(CLEANED).unwrap();
      },
    );
    assert_eq!(waited, Waited::Answered(Ok(CLEANED)));
  }

  #[test]
  fn escape_is_taken_from_the_start_of_cleanup_until_it_settled() {
    let over = Duration::from_secs(8);
    let mut escape = CleanupEscape::default();
    assert!(!escape.claims());
    assert!(!escape.press(false));

    escape.begin(oneshot::channel().0, SkipKeyReport::new(|_key| {}));
    assert!(escape.claims());
    assert_eq!(escape.deadline(), None, "taken as long as cleanup runs");
    escape.elapse(over);
    assert!(escape.claims());

    escape.finish(over);
    assert!(escape.press(false), "a late press is not the app's");
    escape.elapse(over + SETTLE / 2);
    assert!(escape.claims());
    assert_eq!(escape.deadline(), Some(over + SETTLE));
    escape.elapse(over + SETTLE);
    assert!(!escape.claims());
    assert_eq!(escape.deadline(), None);
  }

  #[test]
  fn every_press_while_cleanup_runs_is_taken_and_the_first_one_skips() {
    let (mut escape, mut skipped) = running();
    assert!(escape.press(true), "the panel offers the skip");
    assert_eq!(skipped.try_recv(), Ok(()));
    assert!(escape.press(false));
    assert!(escape.claims());
  }

  #[test]
  fn a_late_press_cancels_the_dictation_that_claims_escape() {
    let (mut escape, _skipped) = running();
    escape.finish(Duration::ZERO);
    assert!(!escape.press(true));
  }

  #[test]
  fn a_claim_that_already_lapsed_stays_free_when_cleanup_ends() {
    let mut escape = CleanupEscape::default();
    escape.finish(Duration::ZERO);
    assert!(!escape.claims());
  }
}
