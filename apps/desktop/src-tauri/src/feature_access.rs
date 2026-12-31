//! Fetches which server-gated features exist for the linked account.
//!
//! The request carries only the desktop account key and receives only
//! per-feature decisions; this module never reads or sends feature data. The
//! decision is refreshed at startup, on every account link or unlink, right
//! after the computer wakes, and every 2 minutes. Anything but an explicit
//! `enabled` (no account, a refused credential, an unknown status) turns a
//! feature off, and the gate records why: a refused credential or a refused
//! renewal of the saved link asks the member to reconnect, a feature the
//! server lists without enabling it is not available. With them comes whether
//! the member's role may use AI, which holds for AI this computer runs itself
//! too.
//!
//! Only what the server itself said decides, since a decision also ends the
//! agents at work here. A read that brought no such answer (the network is
//! down after a wake, the server failed, a proxy or a load balancer answered
//! in its place, the Keychain did not answer in time) decides nothing: the
//! last decision stands, bounded by the credential's expiry, and the read is
//! retried within seconds rather than at the next 2 minute tick.
//!
//! Whatever asks for a read, [`ReadPace`] bounds how often one is made.

use serde::Deserialize;
use std::{
  collections::{HashMap, HashSet},
  sync::{Arc, Mutex, OnceLock, PoisonError},
  time::Duration,
};
use tauri::{AppHandle, Manager};

use crate::account::{
  self, AccountRequest, AccountState, BackgroundAccountError, LinkObservation,
};
use crate::feature_gate::{AccountDecision, AiUse, DesktopFeature, FeatureGates};
use crate::http_client::{DesktopHttpClient, HttpClientOptions};
use crate::logging::{json_cause_logged, request_cause_logged};

const REFRESH_INTERVAL: Duration = Duration::from_secs(2 * 60);
/// The first retry after a read that could not happen; each next one waits
/// twice as long, up to the refresh interval.
const FIRST_RETRY: Duration = Duration::from_secs(5);
/// Reads that may follow each other at once, so a member who links an account
/// or comes back to the app sees the change right away.
const READS_AT_ONCE: u32 = 5;
/// Reads kept for a dictation on top of those: it waits half a second for the
/// answer, so it cannot wait for what other callers used up.
const DICTATION_READS: u32 = 5;
/// The pace after that. All together stay well inside the 60 requests a
/// minute the server grants a desktop key for all its routes.
const READ_EVERY: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 16 * 1024;
const ENABLED_STATUS: &str = "enabled";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
  path: String,
}

const CONTRACT: &str =
  include_str!("../../../../packages/api-contract/src/desktop-feature-access.json");

fn contract() -> Contract {
  serde_json::from_str(CONTRACT)
    .expect("the committed desktop feature-access contract must be valid")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
  features: HashMap<String, Decision>,
  /// Only an absent field in an otherwise valid answer identifies an older server.
  #[serde(default = "missing_ai_use", deserialize_with = "read_ai_use")]
  ai_use: AiUse,
}

fn missing_ai_use() -> AiUse {
  AiUse::ServerUpdate
}

fn read_ai_use<'de, D: serde::Deserializer<'de>>(input: D) -> Result<AiUse, D::Error> {
  Ok(
    Option::<Decision>::deserialize(input)?.map_or(AiUse::Unknown, |decision| {
      AiUse::from_status(&decision.status)
    }),
  )
}

#[derive(Deserialize)]
struct Decision {
  status: String,
}

/// What the server answered for the account.
#[derive(Debug, PartialEq, Eq)]
struct Answer {
  enabled: HashSet<DesktopFeature>,
  ai_use: AiUse,
}

/// The features the response enables, and whether the role may use AI.
/// Unknown features and statuses are ignored, so they stay off.
fn answer(body: &[u8]) -> Result<Answer, String> {
  let response: Response = serde_json::from_slice(body)
    .map_err(json_cause_logged("feature access response is invalid"))?;
  Ok(Answer {
    enabled: response
      .features
      .into_iter()
      .filter(|(_, decision)| decision.status == ENABLED_STATUS)
      .filter_map(|(id, _)| DesktopFeature::from_id(&id))
      .collect(),
    ai_use: response.ai_use,
  })
}

/// Why a read produced no list of features from the server.
#[derive(Debug, PartialEq, Eq)]
enum FetchFailure {
  /// Nothing the server said about the account was read: no answer came, the
  /// server failed, or something else on the way answered. The last decision
  /// stands and the read is retried soon, honoring a bounded `Retry-After`.
  Unanswered {
    reason: String,
    retry_after: Option<Duration>,
  },
  /// The request could not be signed because this computer's device proof
  /// is gone: the member has to link again.
  DeviceProofLost,
  /// The server refused the desktop credential: the member has to link
  /// again.
  CredentialRefused,
}

impl FetchFailure {
  fn unanswered(reason: impl Into<String>) -> Self {
    Self::Unanswered {
      reason: reason.into(),
      retry_after: None,
    }
  }
}

/// What an answer says about the account. A proxy or a load balancer can send
/// any status, so a refusal counts only in the server's own words. It refuses
/// an account here for its credential only: every role may make this read.
fn read_answer(
  status: reqwest::StatusCode,
  headers: &reqwest::header::HeaderMap,
  body: &[u8],
) -> Result<Answer, FetchFailure> {
  if status.is_success() {
    return answer(body).map_err(FetchFailure::unanswered);
  }
  match crate::server_answer::classify_bytes(status, headers, body) {
    crate::server_answer::ServerAnswer::CredentialRefused => {
      Err(FetchFailure::CredentialRefused)
    }
    crate::server_answer::ServerAnswer::RateLimited { retry_after }
    | crate::server_answer::ServerAnswer::Retryable { retry_after, .. } => {
      Err(FetchFailure::Unanswered {
        reason: format!("feature access request was answered {status}"),
        retry_after,
      })
    }
    crate::server_answer::ServerAnswer::DeviceProofRefused
    | crate::server_answer::ServerAnswer::Forbidden
    | crate::server_answer::ServerAnswer::Rejected { .. } => Err(
      FetchFailure::unanswered(format!("feature access request was answered {status}")),
    ),
  }
}

/// How long to wait before retrying a read that could not happen.
fn next_retry(previous: Option<Duration>) -> Duration {
  previous.map_or(FIRST_RETRY, |wait| (wait * 2).min(REFRESH_INTERVAL))
}

fn client() -> Result<&'static DesktopHttpClient, String> {
  static CLIENT: OnceLock<DesktopHttpClient> = OnceLock::new();
  if let Some(client) = CLIENT.get() {
    return Ok(client);
  }
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(REQUEST_TIMEOUT),
  })
  .map_err(request_cause_logged("feature access client is unavailable"))?;
  Ok(CLIENT.get_or_init(|| client))
}

fn signed_request(
  client: &DesktopHttpClient,
  request: &AccountRequest,
) -> Result<crate::http_client::DeviceProofRequest, String> {
  crate::http_client::device_proof_request(
    client.get(format!("{}{}", request.api_base_url, contract().path)),
    &request.device_key,
    Some(&request.credential.key),
    None,
  )
}

async fn fetch(request: &AccountRequest) -> Result<Answer, FetchFailure> {
  let mut response =
    signed_request(client().map_err(FetchFailure::unanswered)?, request)
      .map_err(|error| {
        if error == crate::device_proof::RECONNECT {
          FetchFailure::DeviceProofLost
        } else {
          FetchFailure::unanswered(error)
        }
      })?
      .send()
      .await
      .map_err(request_cause_logged("feature access request failed"))
      .map_err(FetchFailure::unanswered)?;
  let status = response.status();
  let headers = response.headers().clone();
  let mut body = Vec::new();
  while let Some(chunk) = response
    .chunk()
    .await
    .map_err(request_cause_logged("feature access response failed"))
    .map_err(FetchFailure::unanswered)?
  {
    if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
      return Err(FetchFailure::unanswered(
        "feature access response is too large",
      ));
    }
    body.extend_from_slice(&chunk);
  }
  read_answer(status, &headers, &body)
}

/// What one read tells about the account's features.
enum Outcome {
  Decided(AccountDecision),
  /// Nothing could be read; the last decision stands. The account is named
  /// when it was read but the server was not reached, so a gate that has no
  /// answer yet knows whose data is local.
  Unknown {
    unconfirmed: Option<AccountDecision>,
    retry_after: Option<Duration>,
  },
}

/// What a read of the account's features decides, and what it says about the
/// saved link.
fn outcome(
  read: Result<Answer, FetchFailure>,
  namespace: String,
  expires_at: chrono::DateTime<chrono::Utc>,
) -> (Outcome, Option<LinkObservation>) {
  match read {
    Ok(Answer { enabled, ai_use }) => (
      Outcome::Decided(AccountDecision::Answered {
        namespace,
        expires_at,
        enabled,
        ai_use,
      }),
      Some(LinkObservation::ServerAccepted),
    ),
    Err(FetchFailure::Unanswered {
      reason,
      retry_after,
    }) => {
      tracing::warn!(error = %reason, "feature access deferred: the server did not answer");
      (
        Outcome::Unknown {
          unconfirmed: Some(AccountDecision::Unconfirmed {
            namespace,
            expires_at,
          }),
          retry_after,
        },
        None,
      )
    }
    Err(FetchFailure::DeviceProofLost) => {
      tracing::warn!("feature access skipped: account needs reconnecting");
      (
        Outcome::Decided(AccountDecision::ReconnectNeeded {
          namespace: Some(namespace),
        }),
        Some(LinkObservation::DeviceProofLost),
      )
    }
    Err(FetchFailure::CredentialRefused) => {
      tracing::warn!(
        "feature access refused the credential; account needs reconnecting"
      );
      (
        Outcome::Decided(AccountDecision::ReconnectNeeded {
          namespace: Some(namespace),
        }),
        Some(LinkObservation::ServerRefused),
      )
    }
  }
}

async fn current_decision(app: &AppHandle) -> Outcome {
  let Some(state) = app.try_state::<AccountState>() else {
    return Outcome::Decided(AccountDecision::SignedOut);
  };
  let request = match account::background_account(&state).await {
    Ok(Some(request)) => {
      account::observe_link(app, LinkObservation::DeviceProofReadable);
      request
    }
    Ok(None) => {
      account::observe_link(app, LinkObservation::LinkReplaced);
      return Outcome::Decided(AccountDecision::SignedOut);
    }
    // The server refused to renew the link: like a refused credential, only
    // linking again helps, and retrying cannot.
    Err(BackgroundAccountError::RenewalRefused { namespace }) => {
      account::observe_link(app, LinkObservation::ServerRefused);
      tracing::warn!("feature access refused the renewal; account needs reconnecting");
      return Outcome::Decided(AccountDecision::ReconnectNeeded {
        namespace: Some(namespace),
      });
    }
    Err(BackgroundAccountError::Unavailable(error))
      if error == crate::device_proof::RECONNECT =>
    {
      account::observe_link(app, LinkObservation::DeviceProofLost);
      tracing::warn!(error = %error, "feature access skipped: account needs reconnecting");
      return Outcome::Decided(AccountDecision::ReconnectNeeded { namespace: None });
    }
    // The Keychain did not answer (often while the computer sleeps), or the
    // renewal could not be settled yet: the account is still linked, so
    // nothing is decided until it can be read.
    Err(BackgroundAccountError::Unavailable(error)) => {
      tracing::warn!(error = %error, "feature access deferred: account is unreadable now");
      return Outcome::Unknown {
        unconfirmed: None,
        retry_after: None,
      };
    }
  };
  let namespace = request.local_data_namespace();
  let Ok(expires_at) =
    chrono::DateTime::parse_from_rfc3339(&request.credential.expires_at)
      .map(|expiry| expiry.with_timezone(&chrono::Utc))
  else {
    // A saved link without a readable expiry cannot be renewed.
    tracing::warn!(
      "feature access skipped: the saved credential has no readable expiry"
    );
    return Outcome::Decided(AccountDecision::ReconnectNeeded {
      namespace: Some(namespace),
    });
  };
  let fetched = fetch(&request).await;
  drop(request);
  let (read, observation) = outcome(fetched, namespace, expires_at);
  if let Some(observation) = observation {
    account::observe_link(app, observation);
  }
  read
}

/// Requests for a read before the next one is due.
#[derive(Default)]
struct RefreshSignal {
  asked: tokio::sync::Notify,
  /// Set beside `asked` when a dictation waits for the answer.
  dictation: tokio::sync::Notify,
}

impl RefreshSignal {
  fn ask(&self, cause: RefreshCause) {
    if cause == RefreshCause::DictationAiUnknown {
      self.dictation.notify_one();
    }
    self.asked.notify_one();
  }
}

fn refresh_signal() -> &'static RefreshSignal {
  static SIGNAL: OnceLock<RefreshSignal> = OnceLock::new();
  SIGNAL.get_or_init(RefreshSignal::default)
}

/// Takes a request that is already there, without waiting for one.
async fn take_request(signal: &tokio::sync::Notify) {
  tokio::select! {
    biased;
    () = signal.notified() => {}
    () = std::future::ready(()) => {}
  }
}

/// What asked for a read before the next one was due.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefreshCause {
  AccountChanged,
  CredentialRenewed,
  DictationAiRefused,
  DictationAiUnknown,
  RunnerRefused,
  SettingsFocused,
}

fn last_cause() -> &'static Mutex<Option<RefreshCause>> {
  static CAUSE: Mutex<Option<RefreshCause>> = Mutex::new(None);
  &CAUSE
}

/// Bounds the reads of the refresh loop. A caller that asks again whenever a
/// read ends would otherwise repeat it as fast as the server answers and use
/// up the key's requests for every other route.
struct ReadPace {
  /// When the reads made so far are paid off at one per [`READ_EVERY`].
  paid_off: tokio::time::Instant,
}

impl ReadPace {
  fn starting_now() -> Self {
    Self {
      paid_off: tokio::time::Instant::now(),
    }
  }

  /// How long a read has to wait when `at_once` of them may follow each other.
  fn hold(&self, now: tokio::time::Instant, at_once: u32) -> Duration {
    self
      .paid_off
      .saturating_duration_since(now + READ_EVERY * (at_once - 1))
  }

  /// Returns once the next read may start, and counts it. That read answers
  /// every request made while it was held.
  async fn admit(&mut self, refresh: &RefreshSignal) {
    let hold = self.hold(tokio::time::Instant::now(), READS_AT_ONCE);
    if !hold.is_zero() {
      tracing::warn!(
        last_cause = ?*last_cause().lock().unwrap_or_else(PoisonError::into_inner),
        hold_ms = hold.as_millis(),
        "feature access is asked for too often; the next read waits"
      );
      tokio::select! {
        biased;
        () = refresh.dictation.notified() => {
          let at_once = READS_AT_ONCE + DICTATION_READS;
          tokio::time::sleep(self.hold(tokio::time::Instant::now(), at_once)).await;
        }
        () = tokio::time::sleep(hold) => {}
      }
      take_request(&refresh.asked).await;
    }
    take_request(&refresh.dictation).await;
    self.paid_off = self.paid_off.max(tokio::time::Instant::now()) + READ_EVERY;
  }
}

/// Asks the refresh loop to fetch now (after an account link or unlink).
pub fn account_changed(
  app: &AppHandle,
  unload: impl FnOnce(&AppHandle, Option<String>),
) {
  let previous_namespace = app
    .try_state::<FeatureGates>()
    .and_then(|gates| gates.invalidate());
  // A dictation model list read before the change is read again.
  crate::dictation_models::forget();
  // Nothing waits for a dictation of an account that is gone.
  crate::dictation_local_cleanup::cool(app);
  unload(app, previous_namespace);
  if let Some(gates) = app.try_state::<FeatureGates>() {
    gates.finish_account_change();
  }
  refresh_now(RefreshCause::AccountChanged);
}

/// Asks the refresh loop to fetch now: a member who turned a feature on in the
/// browser sees it as soon as they come back to the app.
pub fn refresh_now(cause: RefreshCause) {
  *last_cause().lock().unwrap_or_else(PoisonError::into_inner) = Some(cause);
  refresh_signal().ask(cause);
}

pub type FeatureChangeHandler =
  Arc<dyn Fn(&AppHandle, DesktopFeature, bool) + Send + Sync>;

/// Called with the gates after every installed decision.
pub type DecisionHandler = Arc<dyn Fn(&AppHandle, &FeatureGates) + Send + Sync>;

/// Called when an installed decision changed whether the role may use AI.
pub type AiUseHandler = Arc<dyn Fn(&AppHandle, AiUse) + Send + Sync>;

/// Waits for the single next-read timer, a manual refresh, or a system wake.
async fn wait_for_next_read(
  wait: Duration,
  refresh: &tokio::sync::Notify,
  wakes: &mut tokio::sync::watch::Receiver<u64>,
) {
  let sleep = tokio::time::sleep(wait);
  tokio::pin!(sleep);
  tokio::select! {
    () = &mut sleep => {}
    () = refresh.notified() => {}
    // A wake can follow a network change; the decision is read again
    // right away instead of waiting for the timer.
    changed = wakes.changed() => {
      if changed.is_err() {
        tokio::select! {
          () = &mut sleep => {}
          () = refresh.notified() => {}
        }
      }
    }
  }
}

/// Computes the next wait from the outcome of one read: a retry delay (honoring
/// server `Retry-After` when present) while unanswered, or `REFRESH_INTERVAL`
/// once decided.
fn next_wait_after(
  previous_retry: Option<Duration>,
  outcome: &Outcome,
) -> (Option<Duration>, Duration) {
  match outcome {
    Outcome::Decided(_) => (None, REFRESH_INTERVAL),
    Outcome::Unknown { retry_after, .. } => {
      let wait = retry_after.unwrap_or_else(|| next_retry(previous_retry));
      (Some(wait), wait)
    }
  }
}

/// Runs the refresh loop. `on_decision` is called after every installed
/// decision, `on_ai_use` when that changed whether the role may use AI, and
/// `on_change` with every feature whose state changed, all after the new
/// decision is visible through [`FeatureGates`].
pub fn start(
  app: AppHandle,
  on_decision: DecisionHandler,
  on_ai_use: AiUseHandler,
  on_change: FeatureChangeHandler,
) {
  tauri::async_runtime::spawn(async move {
    let mut ai_use = AiUse::Unknown;
    let mut wakes = crate::presence::subscribe_wakes();
    // Set while the last read could not happen: when to read again.
    let mut retry: Option<Duration> = None;
    let mut pace = ReadPace::starting_now();
    loop {
      pace.admit(refresh_signal()).await;
      let Some(gates) = app.try_state::<FeatureGates>() else {
        return;
      };
      let Some(version) = gates.read_version() else {
        return;
      };
      let read = current_decision(&app).await;
      let (next_retry_state, wait) = next_wait_after(retry, &read);
      retry = next_retry_state;
      let decision = match read {
        Outcome::Decided(decision) => Some(decision),
        Outcome::Unknown { unconfirmed, .. } => {
          tracing::info!(
            retry_in_seconds = wait.as_secs(),
            "feature access read again soon"
          );
          unconfirmed
        }
      };
      if let Some(decision) = decision
        && let Some(changed) = gates.install_read(version, decision)
      {
        // Before any toggle is applied, so a decision is kept before the
        // process can end.
        on_decision(&app, gates.inner());
        let answered = gates.ai_use();
        if answered != ai_use {
          ai_use = answered;
          on_ai_use(&app, answered);
        }
        for feature in changed {
          on_change(&app, feature, gates.is_enabled(feature));
        }
      }
      wait_for_next_read(wait, &refresh_signal().asked, &mut wakes).await;
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::account::LinkedAccount;
  use crate::feature_gate::AgentAccess;

  #[test]
  fn the_contract_lists_exactly_the_known_features() {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FeatureIds {
      feature_ids: Vec<String>,
    }
    assert!(contract().path.starts_with("/v1/"));
    let mut ids = serde_json::from_str::<FeatureIds>(CONTRACT)
      .unwrap()
      .feature_ids;
    ids.sort();
    let mut known = DesktopFeature::ALL
      .iter()
      .map(|feature| feature.id().to_string())
      .collect::<Vec<_>>();
    known.sort();
    assert_eq!(ids, known);
  }

  const AGENTS_ON: &str = r#"{"features":{"local-agents":{"status":"enabled"}}}"#;
  const AGENTS_OFF: &str = r#"{"features":{"local-agents":{"status":"hidden"}}}"#;
  const REFUSAL: &str = r#"{"message":"Reconnect desktop to your account"}"#;

  /// What the agents at work here may do after `answers`, read one after
  /// another as the refresh loop reads them, and what the last one said about
  /// the saved link.
  fn agents_after(
    answers: &[(reqwest::StatusCode, &str)],
  ) -> (AgentAccess, Option<LinkObservation>) {
    let gates = FeatureGates::default();
    let expires_at = chrono::Utc::now() + chrono::Duration::hours(1);
    let mut said = None;
    for (status, body) in answers {
      let read =
        read_answer(*status, &reqwest::header::HeaderMap::new(), body.as_bytes());
      let (read, observation) = outcome(read, "account".into(), expires_at);
      let (Outcome::Decided(decision)
      | Outcome::Unknown {
        unconfirmed: Some(decision),
        ..
      }) = read
      else {
        panic!("the account was read");
      };
      gates
        .install(gates.generation().unwrap(), decision)
        .unwrap();
      said = observation;
    }
    (gates.agent_access(), said)
  }

  #[test]
  fn an_answer_that_is_not_the_servers_own_leaves_the_agents_at_work() {
    let on = AgentAccess::On {
      account: "account".into(),
    };
    let ok = reqwest::StatusCode::OK;
    for status in (300..600).filter_map(|code| reqwest::StatusCode::from_u16(code).ok())
    {
      for body in [
        "",
        "<html>Blocked by your organization</html>",
        "{}",
        "[]",
        r#"{"message":"Forbidden"}"#,
        r#"{"message":"Unauthorized"}"#,
        // About this one request, not about the account.
        r#"{"code":"desktop_proof_expired","message":"Desktop account proof was refused"}"#,
        AGENTS_OFF,
      ] {
        let case = format!("{status} {body}");
        assert_eq!(
          agents_after(&[(ok, AGENTS_ON), (status, body)]),
          (on.clone(), None),
          "{case}"
        );
        // Nothing starts on such an answer either.
        assert_eq!(
          agents_after(&[(status, body)]),
          (AgentAccess::NotKnown, None),
          "{case}"
        );
      }
    }
    // A page in place of the answer can come with a success status too.
    assert_eq!(agents_after(&[(ok, AGENTS_ON), (ok, "<html>")]).0, on);
  }

  #[test]
  fn the_servers_own_answer_ends_the_agents() {
    let ok = reqwest::StatusCode::OK;
    for (status, body, observation) in [
      (ok, AGENTS_OFF, LinkObservation::ServerAccepted),
      (ok, r#"{"features":{}}"#, LinkObservation::ServerAccepted),
      (
        reqwest::StatusCode::UNAUTHORIZED,
        REFUSAL,
        LinkObservation::ServerRefused,
      ),
    ] {
      assert_eq!(
        agents_after(&[(ok, AGENTS_ON), (status, body)]),
        (AgentAccess::Off, Some(observation)),
        "{status} {body}"
      );
    }
  }

  #[test]
  fn a_lost_device_proof_and_a_refused_credential_ask_to_reconnect() {
    for (failure, observation) in [
      (
        FetchFailure::CredentialRefused,
        LinkObservation::ServerRefused,
      ),
      (
        FetchFailure::DeviceProofLost,
        LinkObservation::DeviceProofLost,
      ),
    ] {
      let (read, said) = outcome(Err(failure), "account".into(), chrono::Utc::now());
      assert!(matches!(
        read,
        Outcome::Decided(AccountDecision::ReconnectNeeded { namespace: Some(account) })
          if account == "account"
      ));
      assert_eq!(said, Some(observation));
    }
  }

  #[test]
  fn a_read_that_could_not_happen_is_retried_within_seconds_then_less_often() {
    let mut waits = Vec::new();
    let mut retry = None;
    for _ in 0..7 {
      let wait = next_retry(retry);
      waits.push(wait.as_secs());
      retry = Some(wait);
    }
    assert_eq!(waits, [5, 10, 20, 40, 80, 120, 120]);
  }

  #[test]
  fn only_an_explicit_enabled_status_turns_a_feature_on() {
    let Answer { enabled, .. } = answer(
      br#"{"features":{"activity-timeline":{"status":"enabled"},"other":{"status":"enabled"}}}"#,
    )
    .unwrap();
    assert_eq!(enabled, HashSet::from([DesktopFeature::ActivityTimeline]));

    for body in [
      r#"{"features":{"activity-timeline":{"status":"hidden"}}}"#,
      r#"{"features":{"activity-timeline":{"status":"Enabled"}}}"#,
      r#"{"features":{}}"#,
    ] {
      assert!(
        answer(body.as_bytes()).unwrap().enabled.is_empty(),
        "{body}"
      );
    }
    assert!(answer(b"{}").is_err());
    assert!(answer(b"not json").is_err());
  }

  #[test]
  fn ai_use_is_known_only_from_a_status_the_contract_names() {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Statuses {
      ai_use_statuses: Vec<String>,
    }
    let read = |ai_use: &str| {
      answer(format!(r#"{{"features":{{}}{ai_use}}}"#).as_bytes())
        .unwrap()
        .ai_use
    };
    let statuses = serde_json::from_str::<Statuses>(CONTRACT)
      .unwrap()
      .ai_use_statuses;
    assert_eq!(
      statuses
        .iter()
        .map(|status| read(&format!(r#","aiUse":{{"status":"{status}"}}"#)))
        .collect::<Vec<_>>(),
      [AiUse::Permitted, AiUse::Withheld]
    );
    assert_eq!(read(""), AiUse::ServerUpdate);
    for unread in [r#","aiUse":null"#, r#","aiUse":{"status":"Permitted"}"#] {
      assert_eq!(read(unread), AiUse::Unknown, "{unread}");
    }
  }

  #[test]
  fn a_failed_read_is_not_an_old_server_answer() {
    let (result, observation) = outcome(
      Err(FetchFailure::unanswered("offline")),
      "account".to_owned(),
      chrono::Utc::now() + chrono::Duration::minutes(1),
    );
    assert!(matches!(
      result,
      Outcome::Unknown {
        unconfirmed: Some(AccountDecision::Unconfirmed { .. }),
        ..
      }
    ));
    assert!(observation.is_none());
  }

  #[tokio::test]
  async fn the_request_carries_a_verified_device_proof() {
    let request = AccountRequest::fixture(LinkedAccount {
      api_base_url: "https://api.example.test".into(),
      web_origin: "https://my.example.test".into(),
      identity: crate::types::DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: crate::types::LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: crate::types::DesktopAccountCredential {
        key: "stella_dr_good".into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
      },
      device_key: crate::device_proof::DeviceKey::default(),
    })
    .await;
    let built = signed_request(client().unwrap(), &request).unwrap().build();
    assert_eq!(built.method(), reqwest::Method::GET);
    assert_eq!(
      built.url().as_str(),
      format!("https://api.example.test{}", contract().path)
    );
    assert_eq!(built.headers()["authorization"], "Bearer stella_dr_good");
    crate::device_proof::tests::verify_request(
      &built,
      &request.device_key.thumbprint().unwrap(),
      Some("stella_dr_good"),
      None,
    );
  }

  #[tokio::test]
  async fn fetch_sends_the_signed_account_key_and_reads_the_servers_refusal() {
    use axum::{Router, http::HeaderMap, http::StatusCode, routing::get};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route(
      &contract().path,
      get(|headers: HeaderMap| async move {
        let signed = headers
          .get("dpop")
          .and_then(|value| value.to_str().ok())
          .is_some_and(|proof| proof.split('.').count() == 3);
        match headers
          .get("authorization")
          .and_then(|value| value.to_str().ok())
        {
          Some("Bearer stella_dr_good") if signed => (
            StatusCode::OK,
            r#"{"features":{"activity-timeline":{"status":"enabled"}},"aiUse":{"status":"withheld"}}"#,
          ),
          Some("Bearer stella_dr_blocked") if signed => {
            (StatusCode::FORBIDDEN, "Not available")
          }
          Some("Bearer stella_dr_malformed") if signed => {
            (StatusCode::OK, "<html>portal</html>")
          }
          _ => (StatusCode::UNAUTHORIZED, REFUSAL),
        }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let account = |key: &str| LinkedAccount {
      api_base_url: base.clone(),
      web_origin: "https://my.example.test".into(),
      identity: crate::types::DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: crate::types::LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: crate::types::DesktopAccountCredential {
        key: key.into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
      },
      device_key: crate::device_proof::DeviceKey::default(),
    };

    assert_eq!(
      fetch(&AccountRequest::fixture(account("stella_dr_good")).await)
        .await
        .unwrap(),
      Answer {
        enabled: HashSet::from([DesktopFeature::ActivityTimeline]),
        ai_use: AiUse::Withheld,
      }
    );
    assert!(matches!(
      fetch(&AccountRequest::fixture(account("stella_dr_bad")).await).await,
      Err(FetchFailure::CredentialRefused)
    ));
    // Only what the server itself says is a decision about the account.
    for key in ["stella_dr_blocked", "stella_dr_malformed"] {
      assert!(matches!(
        fetch(&AccountRequest::fixture(account(key)).await).await,
        Err(FetchFailure::Unanswered { .. })
      ));
    }
    server.abort();
    let _stopped = server.await;
    // A server that is gone decides nothing.
    assert!(matches!(
      fetch(&AccountRequest::fixture(account("stella_dr_good")).await).await,
      Err(FetchFailure::Unanswered { .. })
    ));
  }

  /// The most reads in any minute when every read leads to the next request.
  async fn most_reads_a_minute(cause: RefreshCause, at_once: u32) -> usize {
    let refresh = RefreshSignal::default();
    let (_wakes, mut wakes) = tokio::sync::watch::channel(0_u64);
    let mut pace = ReadPace::starting_now();
    let started = pace.paid_off;
    let mut reads = Vec::new();
    while started.elapsed() < Duration::from_secs(10 * 60) {
      pace.admit(&refresh).await;
      reads.push(started.elapsed());
      refresh.ask(cause);
      wait_for_next_read(REFRESH_INTERVAL, &refresh.asked, &mut wakes).await;
    }

    assert!(reads[..at_once as usize].iter().all(Duration::is_zero));
    let minute = Duration::from_secs(60);
    reads
      .iter()
      .map(|from| {
        reads
          .iter()
          .filter(|at| *at >= from && **at < *from + minute)
          .count()
      })
      .max()
      .unwrap()
  }

  #[tokio::test(start_paused = true)]
  async fn a_caller_that_asks_again_after_every_read_is_paced() {
    for (cause, at_once) in [
      (RefreshCause::SettingsFocused, READS_AT_ONCE),
      (RefreshCause::DictationAiRefused, READS_AT_ONCE),
      (
        RefreshCause::DictationAiUnknown,
        READS_AT_ONCE + DICTATION_READS,
      ),
    ] {
      assert_eq!(
        most_reads_a_minute(cause, at_once).await,
        at_once as usize - 1 + 12,
        "{cause:?}"
      );
    }
  }

  #[tokio::test(start_paused = true)]
  async fn a_dictation_does_not_wait_for_what_other_callers_used_up() {
    let refresh = RefreshSignal::default();
    let mut pace = ReadPace::starting_now();
    let started = pace.paid_off;
    for _ in 0..READS_AT_ONCE {
      pace.admit(&refresh).await;
    }
    // Asked before the hold.
    refresh.ask(RefreshCause::DictationAiUnknown);
    pace.admit(&refresh).await;
    assert!(started.elapsed().is_zero());

    // Asked while another caller's read is held.
    let asked_after = Duration::from_secs(1);
    let ((), ()) = tokio::join!(pace.admit(&refresh), async {
      tokio::time::advance(asked_after).await;
      refresh.ask(RefreshCause::DictationAiUnknown);
    });
    assert_eq!(started.elapsed(), asked_after);

    // The dictation's request is spent: the next caller waits again.
    refresh.ask(RefreshCause::SettingsFocused);
    pace.admit(&refresh).await;
    assert_eq!(started.elapsed(), READ_EVERY * 3);
  }

  #[tokio::test(start_paused = true)]
  async fn a_held_read_answers_what_was_asked_during_the_hold() {
    let refresh = RefreshSignal::default();
    let (_wakes, mut wakes) = tokio::sync::watch::channel(0_u64);
    let mut pace = ReadPace::starting_now();
    let started = pace.paid_off;
    for _ in 0..READS_AT_ONCE {
      pace.admit(&refresh).await;
    }
    // The next read is held by the time the request is made.
    let ((), ()) = tokio::join!(pace.admit(&refresh), async {
      refresh.ask(RefreshCause::SettingsFocused);
    });
    assert_eq!(started.elapsed(), READ_EVERY);
    wait_for_next_read(REFRESH_INTERVAL, &refresh.asked, &mut wakes).await;
    assert_eq!(started.elapsed(), READ_EVERY + REFRESH_INTERVAL);
  }

  #[tokio::test(start_paused = true)]
  async fn reads_at_the_normal_interval_are_never_held() {
    let refresh = RefreshSignal::default();
    let mut pace = ReadPace::starting_now();
    let started = pace.paid_off;
    for tick in 0..100 {
      // The timer's read, and a member coming back to the app beside it.
      pace.admit(&refresh).await;
      pace.admit(&refresh).await;
      assert_eq!(started.elapsed(), REFRESH_INTERVAL * tick);
      tokio::time::advance(REFRESH_INTERVAL).await;
    }
  }

  #[tokio::test(start_paused = true)]
  async fn retry_wait_replaces_refresh_interval_while_refresh_and_wake_read_at_once() {
    use std::sync::{
      Mutex,
      atomic::{AtomicUsize, Ordering},
    };

    let refresh = Arc::new(tokio::sync::Notify::new());
    let (wakes_tx, mut wakes_rx) = tokio::sync::watch::channel(0_u64);
    let reads = Arc::new(AtomicUsize::new(0));
    let answers = Arc::new(Mutex::new(std::collections::VecDeque::from([
      Outcome::Decided(AccountDecision::SignedOut),
      Outcome::Unknown {
        unconfirmed: None,
        retry_after: Some(Duration::from_secs(300)),
      },
      Outcome::Unknown {
        unconfirmed: None,
        retry_after: Some(Duration::from_secs(300)),
      },
      Outcome::Unknown {
        unconfirmed: None,
        retry_after: Some(Duration::from_secs(300)),
      },
      Outcome::Decided(AccountDecision::SignedOut),
    ])));

    let refresh_loop = Arc::clone(&refresh);
    let reads_loop = Arc::clone(&reads);
    let answers_loop = Arc::clone(&answers);
    let task = tokio::spawn(async move {
      let mut retry: Option<Duration> = None;
      loop {
        reads_loop.fetch_add(1, Ordering::SeqCst);
        let Some(read) = answers_loop.lock().unwrap().pop_front() else {
          break;
        };
        let (next_retry_state, wait) = next_wait_after(retry, &read);
        retry = next_retry_state;
        wait_for_next_read(wait, &refresh_loop, &mut wakes_rx).await;
      }
    });

    // Initial read happens immediately at t = 0s.
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 1);

    // At t = 115s, a refresh triggers a read that returns a 300s Retry-After.
    tokio::time::advance(Duration::from_secs(115)).await;
    refresh.notify_one();
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 2);

    // The 120s refresh interval must NOT fire during the 300s retry wait.
    tokio::time::advance(Duration::from_secs(299)).await;
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 2);

    // At t = 415s (300s after 115s), exactly one read occurs.
    tokio::time::advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 3);

    // A manual refresh during the next 300s wait reads at once.
    tokio::time::advance(Duration::from_secs(10)).await;
    refresh.notify_one();
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 4);

    // A system wake during the next 300s wait reads at once.
    tokio::time::advance(Duration::from_secs(10)).await;
    wakes_tx.send(1).unwrap();
    tokio::task::yield_now().await;
    assert_eq!(reads.load(Ordering::SeqCst), 5);

    task.abort();
  }
}
