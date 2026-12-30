//! Cleanup of a dictation in the speaker's own Claude Code on this computer,
//! raced against stella AI. A Claude Code process answers its first message in
//! seconds, so one is started and warmed up when a press becomes a dictation;
//! `harness_sidecar` owns it and gives each dictation a process of its own. It
//! waits for the account and organization it was started for, named with every
//! request, so it never takes a dictation made under another.
//!
//! The text then goes to the speaker's own Claude account. stella AI is asked
//! at once when no process is warm or it fails, and beside a warm one that has
//! not answered within [`HEAD_START`]; the first answer that passes the check
//! is typed and the other one is cancelled. Nothing here logs text.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine clean up text")
)]

use std::{cell::Cell, future::Future, pin::pin, time::Duration};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tokio::time::{Instant, sleep};

use crate::{
  desktop_runner::{DesktopRunnerControl, SidecarHarnessHost},
  dictation,
  dictation_app_settings::{self, AppSetting},
  feature_gate::{AiUse, DesktopFeature, FeatureGates},
  harness_sidecar::{DictatedJson, DictationFailure, DictationOutcome, ProbeError},
  runner_protocol::HarnessReport,
};

/// How long a warm Claude Code has the dictation to itself before stella AI
/// is asked too.
pub const HEAD_START: Duration = Duration::from_millis(1_500);
/// How long a warm process waits for a dictation; a discarded one leaves it
/// for the next.
pub const IDLE: Duration = Duration::from_secs(5 * 60);
/// How often a running dictation asks for the process again, well within
/// [`IDLE`], so a long one does not outlast it.
pub const REFRESH: Duration = Duration::from_secs(60);

/// How long an ended process has to exit before its files are removed anyway;
/// past the 5 s after which the holder kills one that does not.
const EXITS_WITHIN: Duration = Duration::from_secs(7);

/// Where the speaker wants cleanup to run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanupPlace {
  /// This computer when Claude Code is connected here, otherwise the cloud.
  #[default]
  Automatic,
  /// This computer, with the cloud as the fallback.
  Computer,
  Cloud,
}

impl CleanupPlace {
  pub const ALL: [Self; 3] = [Self::Automatic, Self::Computer, Self::Cloud];

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Automatic => "automatic",
      Self::Computer => "computer",
      Self::Cloud => "cloud",
    }
  }

  pub fn parse(stored: &str) -> Option<Self> {
    Self::ALL.into_iter().find(|place| place.stored() == stored)
  }
}

/// Why this computer did not clean a dictation up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalMiss {
  /// Dictation or local agents are off for this account, or the server has
  /// not said that its role may use AI.
  NotOffered,
  /// The role of the account may not use AI, which stella AI refuses it too.
  NotPermitted,
  ServerUpdate,
  /// Claude Code is not installed here, or not signed in.
  NotConnected,
  UsageLimit,
  /// The dictation ended before Claude Code was warm.
  NotReady,
  /// stella AI answered first.
  Slower,
  /// It answered, but not with a cleanup of this dictation.
  AnswerRefused,
  Failed,
}

/// A cleanup this computer gave no text for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Missed {
  pub reason: LocalMiss,
  /// Whether a warm process took the dictation and failed at it.
  pub warm: bool,
}

impl Missed {
  pub const fn cold(reason: LocalMiss) -> Self {
    Self {
      reason,
      warm: false,
    }
  }

  pub const fn warm(reason: LocalMiss) -> Self {
    Self { reason, warm: true }
  }
}

impl From<DictationFailure> for LocalMiss {
  fn from(failure: DictationFailure) -> Self {
    match failure {
      DictationFailure::NotReady => Self::NotReady,
      DictationFailure::NeedsLogin => Self::NotConnected,
      DictationFailure::UsageLimit => Self::UsageLimit,
      DictationFailure::AnswerRefused => Self::AnswerRefused,
      DictationFailure::Failed => Self::Failed,
    }
  }
}

/// Why this computer is not asked at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalSkip {
  /// The speaker chose the cloud, or a model only it has.
  NotChosen,
  Missed(Missed),
}

/// Whether Claude Code can clean a dictation up, by its last report; `None`
/// when it can.
const fn report_miss(report: Option<&HarnessReport>) -> Option<LocalMiss> {
  match report {
    Some(HarnessReport::Ready(_)) => None,
    Some(HarnessReport::NotInstalled(_) | HarnessReport::NeedsLogin(_)) => {
      Some(LocalMiss::NotConnected)
    }
    Some(HarnessReport::LimitUntil(_)) => Some(LocalMiss::UsageLimit),
    Some(HarnessReport::Unsupported(_) | HarnessReport::Unavailable(_)) => {
      Some(LocalMiss::Failed)
    }
    None => Some(LocalMiss::NotReady),
  }
}

/// Whether this computer is asked: what the speaker chose, then whether it
/// can. A chosen cleanup model names one of stella AI's, so automatic
/// follows it there.
const fn asked(
  place: CleanupPlace,
  model_chosen: bool,
  miss: Option<LocalMiss>,
) -> Result<(), LocalSkip> {
  match (place, miss) {
    (CleanupPlace::Cloud, _) => Err(LocalSkip::NotChosen),
    (CleanupPlace::Automatic, _) if model_chosen => Err(LocalSkip::NotChosen),
    (CleanupPlace::Automatic | CleanupPlace::Computer, Some(reason)) => {
      Err(LocalSkip::Missed(Missed::cold(reason)))
    }
    (CleanupPlace::Automatic | CleanupPlace::Computer, None) => Ok(()),
  }
}

/// The account and organization whose dictations this computer may clean up,
/// if any. The API checks the role for its own cleanup, so the same answer
/// holds here: where cleanup runs never gets around it.
fn owner(gates: &FeatureGates) -> Result<String, LocalMiss> {
  let dictation = gates.account_binding(DesktopFeature::Dictation);
  let ai_use = gates.ai_use();
  let agents = gates.account_binding(DesktopFeature::LocalAgents);
  match (ai_use, dictation) {
    (AiUse::ServerUpdate, _) => Err(LocalMiss::ServerUpdate),
    (AiUse::Withheld, _) => Err(LocalMiss::NotPermitted),
    // Equal bindings: no account change came between the three reads.
    (AiUse::Permitted, Some(binding)) if agents.as_ref() == Some(&binding) => {
      Ok(binding.1)
    }
    (AiUse::Permitted | AiUse::Unknown, _) => Err(LocalMiss::NotOffered),
  }
}

fn current_owner(app: &AppHandle) -> Result<String, LocalMiss> {
  let gates = app
    .try_state::<FeatureGates>()
    .ok_or(LocalMiss::NotOffered)?;
  owner(&gates)
}

/// The role may or may not use AI any more: no Claude Code waits for a
/// dictation it may not have, and Settings follows.
pub fn ai_use_changed(app: &AppHandle, ai_use: AiUse) {
  if ai_use != AiUse::Permitted {
    cool(app);
  }
  dictation::publish(app);
}

fn host(app: &AppHandle) -> Option<SidecarHarnessHost> {
  app
    .try_state::<DesktopRunnerControl>()
    .and_then(|control| control.host())
}

/// Claude Code on this computer, for the dictations of one account.
struct Here {
  host: SidecarHarnessHost,
  owner: String,
}

fn here(app: &AppHandle) -> Result<Here, LocalMiss> {
  let owner = current_owner(app)?;
  let host = host(app).ok_or(LocalMiss::NotReady)?;
  match report_miss(host.claude_code_report().as_ref()) {
    Some(miss) => Err(miss),
    None => Ok(Here { host, owner }),
  }
}

/// Why this computer could not clean a dictation up now; `None` when it can.
pub fn miss(app: &AppHandle) -> Option<LocalMiss> {
  here(app).err()
}

/// Settings says whether Claude Code can clean up: it follows an install, a
/// sign-in or a limit as soon as `host` reports it.
pub fn watch_report(app: &AppHandle, host: SidecarHarnessHost) {
  let app = app.clone();
  let mut changes = host.report_changes();
  // Read before the caller shares `host`, so no window has shown a report
  // that this one does not know of.
  let mut known = report_miss(host.claude_code_report().as_ref());
  tauri::async_runtime::spawn(async move {
    while changes.changed().await.is_ok() {
      let now = report_miss(host.claude_code_report().as_ref());
      if now != known {
        known = now;
        dictation::publish(&app);
      }
    }
  });
}

/// The dictation settings a waiting Claude Code depends on. Whatever this
/// module goes by is read from here, and `dictation` calls [`cool`] after every
/// change that makes one differ.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
  /// Whether dictation runs at all.
  pub running: bool,
  pub cleanup: bool,
  pub apps: Vec<AppSetting>,
  pub place: CleanupPlace,
  pub model_chosen: bool,
}

impl Settings {
  /// Whether a dictation into the app with `identifier` is cleaned up.
  fn clean_up_for(&self, identifier: Option<&str>) -> bool {
    self.running
      && dictation_app_settings::cleanup_for(&self.apps, identifier, self.cleanup)
  }
}

pub(crate) fn choose<T>(
  settings: &Settings,
  found: Result<T, LocalMiss>,
) -> Result<T, LocalSkip> {
  asked(
    settings.place,
    settings.model_chosen,
    found.as_ref().err().copied(),
  )?;
  found.map_err(|reason| LocalSkip::Missed(Missed::cold(reason)))
}

fn chosen(app: &AppHandle, settings: &Settings) -> Result<Here, LocalSkip> {
  choose(settings, here(app))
}

/// Has Claude Code warm for the end of this dictation into the app with
/// `identifier`, when cleanup is on for it now and will run on this computer.
/// Returns at once: a process that is not warm in time is told by the cleanup
/// itself.
pub fn warm_up(app: &AppHandle, identifier: Option<String>) {
  let app = app.clone();
  // Finding the installed release reads files, and recording must not wait.
  tauri::async_runtime::spawn_blocking(move || {
    let Some(host) = host(&app) else {
      return;
    };
    host.warm_dictation(IDLE, || {
      let settings = dictation::local_cleanup_settings(&app);
      if !settings.clean_up_for(identifier.as_deref()) {
        return None;
      }
      chosen(&app, &settings).ok().map(|here| here.owner)
    });
  });
}

/// Ends the Claude Code that waits for a dictation, if any, and refuses a start
/// checked before now: call it once what makes one unwanted is stored.
pub fn cool(app: &AppHandle) {
  if let Some(host) = host(app) {
    host.cool_dictation();
  }
}

/// As [`cool`], and waits until the process has exited, so its files can go.
pub async fn cool_and_wait(app: &AppHandle) {
  if let Some(host) = host(app) {
    host.cool_dictation_and_wait(EXITS_WITHIN).await;
  }
}

/// A process that waited through the computer's sleep holds connections that
/// are gone, so it ends at every wake.
pub fn watch_wakes(app: &AppHandle) {
  let app = app.clone();
  let mut wakes = crate::presence::subscribe_wakes();
  tauri::async_runtime::spawn(async move {
    while wakes.changed().await.is_ok() {
      cool(&app);
    }
  });
}

/// The answer's segments as the API would send them. Dropping the future ends
/// the process.
pub async fn clean_up(
  app: &AppHandle,
  permission: crate::dictation_ai::Permission<'_>,
  request: serde_json::Value,
) -> Result<serde_json::Value, LocalSkip> {
  let Here { host, owner } = chosen(app, &dictation::local_cleanup_settings(app))?;
  if !permission.allows(&owner) {
    return Err(LocalSkip::Missed(Missed::cold(LocalMiss::NotOffered)));
  }
  match host.clean_up_dictation(owner, DictatedJson(request)).await {
    Ok(DictationOutcome::Cleaned { segments }) => Ok(segments.0),
    Ok(DictationOutcome::Failed { reason, warm }) => Err(LocalSkip::Missed(Missed {
      reason: reason.into(),
      warm,
    })),
    // No holder is connected: nothing was started for this dictation.
    Err(ProbeError::SidecarDown) => {
      Err(LocalSkip::Missed(Missed::cold(LocalMiss::NotReady)))
    }
    Err(ProbeError::Unavailable(error)) => {
      tracing::warn!(?error, "a dictation could not be handed to Claude Code");
      Err(LocalSkip::Missed(Missed::cold(LocalMiss::Failed)))
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
  Computer,
  Cloud,
}

/// How one side's part in a race ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End<E> {
  Answered,
  Failed(E),
  /// Still at it when an answer, a skip or the time limit ended the wait, and
  /// stopped.
  Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run<E> {
  pub took: Duration,
  pub end: End<E>,
}

impl<E> Run<E> {
  fn of<T>(started: Instant, answer: Result<T, E>) -> (Self, Option<T>) {
    let took = started.elapsed();
    match answer {
      Ok(answer) => (
        Self {
          took,
          end: End::Answered,
        },
        Some(answer),
      ),
      Err(error) => (
        Self {
          took,
          end: End::Failed(error),
        },
        None,
      ),
    }
  }

  fn stopped(started: Instant) -> Self {
    Self {
      took: started.elapsed(),
      end: End::Stopped,
    }
  }
}

/// One dictation's race between this computer and the cloud. It outlives the
/// wait for an answer, so what each side did is known when that was cut short
/// too.
pub struct Race<L, C> {
  began: Instant,
  computer: Option<Run<L>>,
  /// When the request to the cloud began, not when it was due.
  cloud_asked: Cell<Option<Instant>>,
  cloud: Option<Run<C>>,
}

impl<L, C> Race<L, C> {
  pub fn start() -> Self {
    Self {
      began: Instant::now(),
      computer: None,
      cloud_asked: Cell::new(None),
      cloud: None,
    }
  }

  /// Asks this computer, and the cloud as soon as that fails or `head_start`
  /// has passed. The first answer wins, and whose; `None` when neither side
  /// had one. Whatever still runs then, or when this future is dropped, is
  /// dropped, which cancels it. `cloud` is a future, so it asks nothing until
  /// the race first polls it.
  pub async fn run<T>(
    &mut self,
    head_start: Duration,
    computer: impl Future<Output = Result<T, L>>,
    cloud: impl Future<Output = Result<T, C>>,
  ) -> Option<(Side, T)> {
    let cloud_asked = &self.cloud_asked;
    let mut computer = pin!(computer);
    let mut cloud = pin!(async {
      let asked = Instant::now();
      cloud_asked.set(Some(asked));
      Run::of(asked, cloud.await)
    });
    let mut head_start = pin!(sleep(head_start));
    let mut cloud_due = false;
    loop {
      if self.computer.is_some() && self.cloud.is_some() {
        return None;
      }
      tokio::select! {
        biased;
        answer = &mut computer, if self.computer.is_none() => {
          let (run, answer) = Run::of(self.began, answer);
          self.computer = Some(run);
          if let Some(answer) = answer {
            return Some((Side::Computer, answer));
          }
          cloud_due = true;
        }
        (run, answer) = &mut cloud, if cloud_due && self.cloud.is_none() => {
          self.cloud = Some(run);
          if let Some(answer) = answer {
            return Some((Side::Cloud, answer));
          }
        }
        () = &mut head_start, if !cloud_due => cloud_due = true,
      }
    }
  }

  /// What each side did, once the wait is over; the cloud's is `None` when it
  /// was never asked.
  pub fn over(self) -> (Run<L>, Option<Run<C>>) {
    (
      self.computer.unwrap_or_else(|| Run::stopped(self.began)),
      self
        .cloud
        .or_else(|| self.cloud_asked.get().map(Run::stopped)),
    )
  }
}

/// What Settings says about the last cleanup: why stella AI wrote it although
/// the speaker chose this computer, or nothing.
pub const fn fallback(
  place: CleanupPlace,
  answered: Option<Side>,
  computer: &End<LocalSkip>,
) -> Option<LocalMiss> {
  match (place, answered, computer) {
    (
      CleanupPlace::Computer,
      Some(Side::Cloud),
      End::Failed(LocalSkip::Missed(missed)),
    ) => Some(missed.reason),
    (CleanupPlace::Computer, Some(Side::Cloud), End::Stopped) => {
      Some(LocalMiss::Slower)
    }
    _ => None,
  }
}

#[cfg(test)]
mod tests {
  use std::{
    collections::HashSet,
    future::{pending, poll_fn},
    task::Poll,
  };

  use tokio::sync::oneshot;

  use super::*;
  use crate::{
    dictation_cleanup_skip::{Waited, wait_for},
    feature_gate::AccountDecision,
  };

  const LIMIT: Duration = Duration::from_secs(8);

  #[test]
  fn a_process_is_wanted_for_an_app_by_the_settings_over_the_global_one() {
    let mut settings = Settings {
      running: true,
      cleanup: true,
      apps: dictation_app_settings::parse(Some(
        r#"[{"target":{"type":"app","identifier":"com.apple.mail","name":"Mail"},"cleanup":"off","language":null}]"#,
      )),
      place: CleanupPlace::Automatic,
      model_chosen: false,
    };
    assert!(!settings.clean_up_for(Some("com.apple.Mail")));
    assert!(settings.clean_up_for(Some("com.apple.TextEdit")));
    assert!(settings.clean_up_for(None));

    settings.running = false;
    assert!(!settings.clean_up_for(None));
  }

  fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
  }

  type Answer = Result<&'static str, &'static str>;

  #[derive(Default)]
  struct Seen {
    asked: Cell<bool>,
    stopped: Cell<bool>,
  }

  /// A side that ends with what `answered` hears, and counts as stopped when
  /// it is dropped before that.
  async fn side(answered: oneshot::Receiver<Answer>, seen: &Seen) -> Answer {
    struct Stop<'a>(&'a Cell<bool>, bool);
    impl Drop for Stop<'_> {
      fn drop(&mut self) {
        if !self.1 {
          self.0.set(true);
        }
      }
    }
    seen.asked.set(true);
    let mut stop = Stop(&seen.stopped, false);
    let answer = answered.await.unwrap();
    stop.1 = true;
    answer
  }

  #[derive(Clone, Copy)]
  enum Event {
    Computer(Answer),
    Cloud(Answer),
    Escape,
  }

  struct Raced {
    waited: Waited<Option<(Side, &'static str)>>,
    ran_here: Run<&'static str>,
    ran_cloud: Option<Run<&'static str>>,
    computer: Seen,
    cloud: Seen,
  }

  /// The race as a dictation waits for it, with each event so many
  /// milliseconds after the start, in order. The test moves the clock, so the
  /// events of one instant are all there when the race looks again.
  async fn run(events: &[(u64, Event)]) -> Raced {
    let (seen_computer, seen_cloud) = (Seen::default(), Seen::default());
    let (escape, skipped) = oneshot::channel();
    let (computer, computer_answered) = oneshot::channel();
    let (cloud, cloud_answered) = oneshot::channel();
    let mut race = Race::start();
    let wait = wait_for(
      LIMIT,
      skipped,
      race.run(
        HEAD_START,
        side(computer_answered, &seen_computer),
        side(cloud_answered, &seen_cloud),
      ),
    );
    let happen = async {
      let (mut escape, mut computer, mut cloud) =
        (Some(escape), Some(computer), Some(cloud));
      let mut now = Duration::ZERO;
      for &(at, event) in events {
        let at = ms(at);
        // Stops at the end of the head start, so the race sees it then.
        for stop in [HEAD_START, at] {
          if now < stop && stop <= at {
            // What happened so far is seen before the clock moves on.
            tokio::task::yield_now().await;
            tokio::time::advance(stop - now).await;
            now = stop;
          }
        }
        match event {
          Event::Computer(answer) => computer.take().unwrap().send(answer).unwrap(),
          Event::Cloud(answer) => cloud.take().unwrap().send(answer).unwrap(),
          Event::Escape => escape.take().unwrap().send(()).unwrap(),
        }
      }
      // With the senders kept, a side that has no answer stays at it.
      pending::<()>().await;
    };
    let waited = tokio::select! {
      biased;
      waited = wait => waited,
      () = happen => unreachable!("only the wait ends"),
    };
    let (ran_here, ran_cloud) = race.over();
    Raced {
      waited,
      ran_here,
      ran_cloud,
      computer: seen_computer,
      cloud: seen_cloud,
    }
  }

  #[tokio::test(start_paused = true)]
  async fn a_quick_answer_here_never_asks_the_cloud() {
    let race = run(&[
      (0, Event::Cloud(Ok("cloud"))),
      (900, Event::Computer(Ok("here"))),
    ])
    .await;
    assert_eq!(
      race.waited,
      Waited::Answered(Some((Side::Computer, "here")))
    );
    assert_eq!(race.ran_cloud, None);
    assert!(!race.cloud.asked.get());
    assert_eq!(race.ran_here.took, ms(900));
  }

  #[tokio::test(start_paused = true)]
  async fn past_the_head_start_the_first_answer_wins_and_the_other_is_stopped() {
    let cloud_first = run(&[(3_500, Event::Cloud(Ok("cloud")))]).await;
    assert_eq!(
      cloud_first.waited,
      Waited::Answered(Some((Side::Cloud, "cloud")))
    );
    assert_eq!(cloud_first.ran_here.end, End::Stopped);
    assert_eq!(cloud_first.ran_here.took, ms(3_500));
    assert!(cloud_first.computer.stopped.get());
    let asked = cloud_first.ran_cloud.unwrap();
    assert_eq!(
      asked.took,
      ms(3_500) - HEAD_START,
      "counted from when it was asked"
    );

    let here_first = run(&[(2_500, Event::Computer(Ok("here")))]).await;
    assert_eq!(
      here_first.waited,
      Waited::Answered(Some((Side::Computer, "here")))
    );
    assert_eq!(here_first.ran_here.took, ms(2_500));
    assert!(here_first.cloud.stopped.get());
    assert_eq!(here_first.ran_cloud.unwrap().end, End::Stopped);
  }

  /// Asked once at the start, once when the head start is over and once more
  /// before the cloud would be: an answer at that last look still comes first.
  #[tokio::test(start_paused = true)]
  async fn a_cloud_that_was_due_but_never_asked_is_not_one_that_was_stopped() {
    let cloud = Seen::default();
    let (_unanswered, cloud_answered) = oneshot::channel();
    let mut looks = 0;
    let computer = poll_fn(|_context| {
      looks += 1;
      if looks < 3 {
        Poll::Pending
      } else {
        Poll::Ready(Answer::Ok("here"))
      }
    });
    let mut race = Race::start();
    let answered = race
      .run(HEAD_START, computer, side(cloud_answered, &cloud))
      .await;
    assert_eq!(answered, Some((Side::Computer, "here")));
    let (here, asked) = race.over();
    assert_eq!(here.took, HEAD_START, "the cloud was due");
    assert!(!cloud.asked.get());
    assert_eq!(asked, None);
  }

  #[tokio::test(start_paused = true)]
  async fn a_failure_here_asks_the_cloud_at_once() {
    let race = run(&[
      (200, Event::Computer(Err("refused"))),
      (1_200, Event::Cloud(Ok("cloud"))),
    ])
    .await;
    assert_eq!(race.waited, Waited::Answered(Some((Side::Cloud, "cloud"))));
    assert_eq!(race.ran_here.end, End::Failed("refused"));
    assert_eq!(race.ran_here.took, ms(200));
    assert_eq!(
      race.ran_cloud.unwrap().took,
      ms(1_000),
      "no head start is waited out"
    );
  }

  #[tokio::test(start_paused = true)]
  async fn a_failed_cloud_leaves_the_dictation_to_this_computer() {
    let race = run(&[
      (2_000, Event::Cloud(Err("offline"))),
      (5_000, Event::Computer(Ok("here"))),
    ])
    .await;
    assert_eq!(
      race.waited,
      Waited::Answered(Some((Side::Computer, "here")))
    );
    assert_eq!(race.ran_here.took, ms(5_000));
    assert_eq!(race.ran_cloud.unwrap().end, End::Failed("offline"));
  }

  #[tokio::test(start_paused = true)]
  async fn two_failures_end_the_wait_before_the_limit() {
    let race = run(&[
      (300, Event::Computer(Err("refused"))),
      (700, Event::Cloud(Err("offline"))),
    ])
    .await;
    assert_eq!(race.waited, Waited::Answered(None));
    assert_eq!(race.ran_cloud.unwrap().took, ms(400));
  }

  #[tokio::test(start_paused = true)]
  async fn the_limit_holds_for_the_whole_race() {
    let race = run(&[]).await;
    assert_eq!(race.waited, Waited::TimedOut);
    assert_eq!(race.ran_here.end, End::Stopped);
    assert_eq!(race.ran_here.took, LIMIT);
    assert!(race.computer.stopped.get() && race.cloud.stopped.get());
    assert_eq!(race.ran_cloud.unwrap().took, LIMIT - HEAD_START);
  }

  #[tokio::test(start_paused = true)]
  async fn a_skip_stops_both_sides_and_tells_what_they_did() {
    let both = run(&[(3_000, Event::Escape)]).await;
    assert_eq!(both.waited, Waited::Skipped);
    assert!(both.computer.stopped.get() && both.cloud.stopped.get());
    assert_eq!(both.ran_here.end, End::Stopped);
    assert_eq!(both.ran_here.took, ms(3_000));
    assert_eq!(both.ran_cloud.unwrap().took, ms(3_000) - HEAD_START);

    let early = run(&[(1_000, Event::Escape)]).await;
    assert_eq!(early.waited, Waited::Skipped);
    assert_eq!(early.ran_cloud, None);
    assert!(!early.cloud.asked.get(), "a skip never asks the cloud");
  }

  /// Escape with either side's answer at the same instant: one outcome, and
  /// the side that had not answered is stopped.
  #[tokio::test(start_paused = true)]
  async fn a_skip_around_an_answer_leaves_one_outcome() {
    for (side, answer) in [
      (Side::Computer, Event::Computer(Ok("text"))),
      (Side::Cloud, Event::Cloud(Ok("text"))),
    ] {
      for (pressed, skips) in [(1_999, true), (2_000, true), (2_001, false)] {
        let mut events = [(2_000, answer), (pressed, Event::Escape)];
        events.sort_by_key(|(at, _event)| *at);
        let raced = run(&events).await;
        let expected = if skips {
          Waited::Skipped
        } else {
          Waited::Answered(Some((side, "text")))
        };
        assert_eq!(raced.waited, expected, "{side:?} at {pressed}");
        let other = match side {
          Side::Computer => raced.cloud,
          Side::Cloud => raced.computer,
        };
        assert!(other.stopped.get(), "{side:?} at {pressed}");
      }
    }
  }

  fn both() -> HashSet<DesktopFeature> {
    HashSet::from([DesktopFeature::Dictation, DesktopFeature::LocalAgents])
  }

  fn answer(
    gates: &FeatureGates,
    namespace: &str,
    enabled: HashSet<DesktopFeature>,
    ai_use: AiUse,
  ) {
    gates
      .install(
        gates.generation().unwrap(),
        AccountDecision::Answered {
          namespace: namespace.into(),
          expires_at: chrono::Utc::now() + chrono::Duration::hours(1),
          enabled,
          ai_use,
        },
      )
      .unwrap();
  }

  #[test]
  fn this_computer_cleans_up_only_with_both_features_and_a_role_known_to_have_ai() {
    let only = |feature| HashSet::from([feature]);
    for (enabled, ai_use, expected) in [
      (both(), AiUse::Permitted, Ok("a".to_owned())),
      (both(), AiUse::ServerUpdate, Err(LocalMiss::ServerUpdate)),
      (both(), AiUse::Withheld, Err(LocalMiss::NotPermitted)),
      (both(), AiUse::Unknown, Err(LocalMiss::NotOffered)),
      (
        only(DesktopFeature::LocalAgents),
        AiUse::Permitted,
        Err(LocalMiss::NotOffered),
      ),
      (
        only(DesktopFeature::Dictation),
        AiUse::Permitted,
        Err(LocalMiss::NotOffered),
      ),
      (
        HashSet::new(),
        AiUse::Withheld,
        Err(LocalMiss::NotPermitted),
      ),
    ] {
      let gates = FeatureGates::default();
      assert_eq!(owner(&gates), Err(LocalMiss::NotOffered), "not read yet");
      let on = format!("{enabled:?}");
      answer(&gates, "a", enabled, ai_use);
      assert_eq!(owner(&gates), expected, "{ai_use:?}, {on}");
    }
  }

  /// The same answers for both accounts, so only whose they are differs.
  #[test]
  fn no_account_change_leaves_the_owner_a_process_was_started_for() {
    let gates = FeatureGates::default();
    let account = "server, organization 1, member";
    answer(&gates, account, both(), AiUse::Permitted);
    let started_for = owner(&gates);
    assert_eq!(started_for.as_deref(), Ok(account));

    for next in [
      "server, organization 1, other member",
      "server, organization 2, member",
    ] {
      let _previous = gates.invalidate();
      assert_eq!(
        owner(&gates),
        Err(LocalMiss::NotOffered),
        "while it changes"
      );
      gates.finish_account_change();
      assert_eq!(owner(&gates), Err(LocalMiss::NotOffered), "not read yet");
      answer(&gates, next, both(), AiUse::Permitted);
      assert_eq!(owner(&gates).as_deref(), Ok(next));
      assert_ne!(owner(&gates), started_for);
    }

    // Unlinked while offline: nothing answers for an account any more.
    let _previous = gates.invalidate();
    gates.finish_account_change();
    assert_eq!(owner(&gates), Err(LocalMiss::NotOffered));
  }

  #[test]
  fn the_computer_is_asked_only_where_chosen_and_able() {
    let off = Some(LocalMiss::NotOffered);
    for (place, model_chosen, miss, expected) in [
      (CleanupPlace::Automatic, false, None, Ok(())),
      (
        CleanupPlace::Automatic,
        true,
        None,
        Err(LocalSkip::NotChosen),
      ),
      (
        CleanupPlace::Automatic,
        false,
        off,
        Err(LocalSkip::Missed(Missed::cold(LocalMiss::NotOffered))),
      ),
      (CleanupPlace::Computer, false, None, Ok(())),
      (CleanupPlace::Computer, true, None, Ok(())),
      (
        CleanupPlace::Computer,
        false,
        off,
        Err(LocalSkip::Missed(Missed::cold(LocalMiss::NotOffered))),
      ),
      (CleanupPlace::Cloud, false, None, Err(LocalSkip::NotChosen)),
    ] {
      assert_eq!(asked(place, model_chosen, miss), expected, "{place:?}");
    }
  }

  #[test]
  fn settings_names_the_reason_only_when_the_chosen_computer_was_not_used() {
    let refused =
      End::Failed(LocalSkip::Missed(Missed::warm(LocalMiss::AnswerRefused)));
    let cloud = Some(Side::Cloud);
    assert_eq!(
      fallback(CleanupPlace::Computer, cloud, &refused),
      Some(LocalMiss::AnswerRefused)
    );
    assert_eq!(
      fallback(CleanupPlace::Computer, cloud, &End::Stopped),
      Some(LocalMiss::Slower)
    );
    assert_eq!(
      fallback(CleanupPlace::Computer, Some(Side::Computer), &End::Answered),
      None
    );
    assert_eq!(fallback(CleanupPlace::Computer, None, &End::Stopped), None);
    assert_eq!(fallback(CleanupPlace::Automatic, cloud, &refused), None);
  }

  #[test]
  fn every_place_reads_back_as_stored() {
    for place in CleanupPlace::ALL {
      assert_eq!(CleanupPlace::parse(place.stored()), Some(place));
      assert_eq!(
        serde_json::to_value(place).unwrap(),
        serde_json::json!(place.stored())
      );
    }
    assert_eq!(CleanupPlace::parse("elsewhere"), None);
  }
}
