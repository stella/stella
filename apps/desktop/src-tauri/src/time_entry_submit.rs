//! Sends only independently confirmed billing fields; no local history is accessible here.
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::{
  account::AccountRequest,
  http_client::{DesktopHttpClient, HttpClientOptions},
  logging::{
    json_cause_logged, log_json_error, log_request_error, replaced_logged,
    request_cause_logged,
  },
};

const FAILURE: &str = "draft time entry request failed";
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

/// The group of an entry not billed in LEDES.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryGroup {
  Client,
  Internal,
}

/// What a guided stella AI draft classified the entry as, as the shared
/// contract spells it; the server checks it against the matter's billing
/// format.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
  tag = "type",
  rename_all = "snake_case",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
pub enum Classification {
  Ledes {
    task_code: String,
    activity_code: String,
  },
  #[serde(rename = "activity_group")]
  Group { activity_group: EntryGroup },
}

/// The contract's bound on a UTBMS code.
const CODE_MAX_CHARS: usize = 20;

impl Classification {
  fn is_valid(&self) -> bool {
    match self {
      Self::Ledes {
        task_code,
        activity_code,
      } => [task_code, activity_code]
        .iter()
        .all(|code| !code.is_empty() && code.chars().count() <= CODE_MAX_CHARS),
      Self::Group { .. } => true,
    }
  }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmedTimeEntry {
  pub matter_id: String,
  pub date_worked: String,
  pub timezone_id: String,
  pub duration_minutes: u32,
  pub narrative: String,
  pub billable: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub classification: Option<Classification>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmedBatch {
  pub idempotency_key: String,
  pub entries: Vec<ConfirmedTimeEntry>,
}

#[derive(Deserialize, Serialize)]
pub struct Matter {
  pub id: String,
  name: String,
  reference: Option<String>,
  color: Option<String>,
}

#[derive(Deserialize)]
struct MattersResponse {
  matters: Vec<Matter>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateSignals {
  last_worked_at: Option<String>,
  newly_assigned_at: Option<String>,
  upcoming_deadline: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatterCandidate {
  #[serde(flatten)]
  matter: Matter,
  client_name: Option<String>,
  signals: CandidateSignals,
  /// Whether time on the matter bills by default on the reviewed day.
  billable_by_default: bool,
}

/// The likely matters for a day's review and the organization's minimum
/// billing unit, which the review previews billed time with.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidatesResponse {
  matters: Vec<MatterCandidate>,
  time_minimum_unit_minutes: u32,
}

/// Whether a matter the day's records name is one the member can open; an
/// inaccessible matter carries no name.
#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatterResolution {
  Accessible { matter: MatterCandidate },
  Inaccessible { id: String },
}

impl MatterResolution {
  fn id(&self) -> &str {
    match self {
      Self::Accessible { matter } => &matter.matter.id,
      Self::Inaccessible { id } => id,
    }
  }
}

#[derive(Deserialize)]
struct ResolveResponse {
  matters: Vec<MatterResolution>,
}

/// One of the member's own entries on a work date as the timesheet holds it:
/// its matter, the start of its narrative, worked and billed minutes, never a
/// time of day, and the entry it was split from, if any.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayEntry {
  id: String,
  matter_id: String,
  matter_name: String,
  matter_reference: String,
  narrative: String,
  duration_minutes: u32,
  billed_minutes: u32,
  split_from: Option<String>,
}

impl DayEntry {
  /// Within the API contract's bounds, counted as it counts them: UTF-16
  /// code units.
  fn within_bounds(&self) -> bool {
    let units = |text: &str| text.encode_utf16().count();
    !self.id.is_empty()
      && self.id.len() <= 200
      && !self.matter_id.is_empty()
      && self.matter_id.len() <= 200
      && units(&self.matter_name) <= 1024
      && units(&self.matter_reference) <= 256
      && units(&self.narrative) <= DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH
      && self
        .split_from
        .as_deref()
        .is_none_or(|split_from| units(split_from) <= 200)
  }
}

/// The member's own client entries on one work date, from any device or the
/// web; the review tells its own apart by the entry ids it drafted. Every
/// entry this computer creates is a client entry on a matter, so the day
/// holds each one that still stands.
#[derive(Deserialize, Serialize)]
pub struct DayEntriesResponse {
  entries: Vec<DayEntry>,
}

impl DayEntriesResponse {
  /// The ids of the entries whose time the day holds now: each entry's
  /// own, and the entry a split one replaced, whose time its parts hold.
  pub fn entry_ids(&self) -> std::collections::BTreeSet<String> {
    self
      .entries
      .iter()
      .flat_map(|entry| std::iter::once(&entry.id).chain(entry.split_from.as_ref()))
      .cloned()
      .collect()
  }
}

/// The API contract's `DESKTOP_DAY_ENTRIES_LIMIT`.
const DAY_ENTRIES_LIMIT: usize = 500;

/// The API contract's `DESKTOP_DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH`.
const DAY_ENTRY_NARRATIVE_PREVIEW_LENGTH: usize = 280;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedEntry {
  pub id: String,
  pub matter_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CreatedBatch {
  pub entries: Vec<CreatedEntry>,
}

fn client() -> Result<DesktopHttpClient, String> {
  DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(Duration::from_secs(15)),
  })
  .map_err(request_cause_logged(FAILURE))
}

async fn response_body(
  request: crate::http_client::DeviceProofRequest,
) -> Result<Vec<u8>, String> {
  let mut response = request
    .send()
    .await
    .map_err(request_cause_logged(FAILURE))?;
  if !response.status().is_success() {
    return Err(FAILURE.to_string());
  }
  let mut body = Vec::new();
  while let Some(chunk) = response
    .chunk()
    .await
    .map_err(request_cause_logged(FAILURE))?
  {
    if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
      return Err(FAILURE.to_string());
    }
    body.extend_from_slice(&chunk);
  }
  Ok(body)
}

pub async fn search_matters(
  account: &AccountRequest,
  query: &str,
) -> Result<Vec<Matter>, String> {
  if query.len() > 200 {
    return Err(FAILURE.to_string());
  }
  let body = response_body(crate::http_client::device_proof_request(
    client()?
      .get(format!("{}/v1/desktop/matters", account.api_base_url))
      .query(&[("query", query)]),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?)
  .await?;
  let response: MattersResponse =
    serde_json::from_slice(&body).map_err(json_cause_logged(FAILURE))?;
  if response.matters.len() > 20
    || response.matters.iter().any(|matter| {
      matter.id.is_empty()
        || matter.id.len() > 200
        || matter.name.len() > 1024
        || matter
          .reference
          .as_ref()
          .is_some_and(|reference| reference.len() > 256)
    })
  {
    return Err(FAILURE.to_string());
  }
  Ok(response.matters)
}

fn is_bounded_candidate(candidate: &MatterCandidate) -> bool {
  !candidate.matter.id.is_empty()
    && candidate.matter.id.len() <= 200
    && candidate.matter.name.len() <= 1024
    && candidate
      .client_name
      .as_ref()
      .is_none_or(|name| name.len() <= 1024)
}

/// `date` is the reviewed local calendar date the caller has parsed; it
/// decides each matter's billing default.
pub async fn candidates(
  account: &AccountRequest,
  date: &str,
) -> Result<CandidatesResponse, String> {
  let body = response_body(crate::http_client::device_proof_request(
    client()?
      .get(format!(
        "{}/v1/desktop/matter-candidates",
        account.api_base_url
      ))
      .query(&[("date", date)]),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?)
  .await?;
  let result: CandidatesResponse =
    serde_json::from_slice(&body).map_err(json_cause_logged(FAILURE))?;
  // The organization setting's bounds: a whole divisor of an hour.
  if !(1..=60).contains(&result.time_minimum_unit_minutes)
    || 60 % result.time_minimum_unit_minutes != 0
    || result.matters.len() > MATTER_LIST_LIMIT
    || !result.matters.iter().all(is_bounded_candidate)
  {
    return Err(FAILURE.to_string());
  }
  Ok(result)
}

/// The contract's bound on matters per shortlist or resolve request.
const MATTER_LIST_LIMIT: usize = 100;

/// Resolves matters by id under the member's own access. Every id must be a
/// distinct matter id; the answer must name each one once, in order. `date`
/// is a local calendar date the caller has parsed; it decides each matter's
/// billing default.
pub async fn resolve_matters(
  account: &AccountRequest,
  date: &str,
  ids: &[String],
) -> Result<Vec<MatterResolution>, String> {
  let ids: Vec<String> = ids.iter().map(|id| id.to_ascii_lowercase()).collect();
  if ids.is_empty()
    || ids.len() > MATTER_LIST_LIMIT
    || ids.iter().any(|id| uuid::Uuid::try_parse(id).is_err())
    || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
  {
    return Err(FAILURE.to_string());
  }
  // Up to a review's worth of ids, more than a URL carries: a POST body.
  let body = response_body(crate::http_client::device_proof_request(
    client()?
      .post(format!(
        "{}/v1/desktop/matter-candidates/resolve",
        account.api_base_url
      ))
      .json(&serde_json::json!({ "date": date, "ids": ids })),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?)
  .await?;
  let result: ResolveResponse =
    serde_json::from_slice(&body).map_err(json_cause_logged(FAILURE))?;
  let answered_in_order = result.matters.len() == ids.len()
    && result
      .matters
      .iter()
      .zip(&ids)
      .all(|(resolution, id)| resolution.id() == id);
  let bounded = result.matters.iter().all(|resolution| match resolution {
    MatterResolution::Accessible { matter } => is_bounded_candidate(matter),
    MatterResolution::Inaccessible { .. } => true,
  });
  if !answered_in_order || !bounded {
    return Err(FAILURE.to_string());
  }
  Ok(result.matters)
}

/// `date` is a local calendar date the caller has parsed.
pub async fn day_entries(
  account: &AccountRequest,
  date: &str,
) -> Result<DayEntriesResponse, String> {
  let body = response_body(crate::http_client::device_proof_request(
    client()?
      .get(format!("{}/v1/desktop/day-entries", account.api_base_url))
      .query(&[("date", date)]),
    &account.device_key,
    Some(&account.credential.key),
    None,
  )?)
  .await?;
  let result: DayEntriesResponse =
    serde_json::from_slice(&body).map_err(json_cause_logged(FAILURE))?;
  if result.entries.len() > DAY_ENTRIES_LIMIT
    || !result.entries.iter().all(DayEntry::within_bounds)
  {
    return Err(FAILURE.to_string());
  }
  Ok(result)
}

// The API contract's narrative limits (`desktop-time-entries.ts`). Its
impl ConfirmedBatch {
  pub fn validate(&self) -> Result<(), String> {
    if self.idempotency_key.is_empty()
      || self.idempotency_key.len() > 128
      || self.entries.is_empty()
      || self.entries.len() > 100
      || self.entries.iter().any(|entry| {
        entry.matter_id.is_empty()
          || entry.matter_id.len() > 128
          || entry.date_worked.len() != 10
          || entry.timezone_id.is_empty()
          || entry.timezone_id.len() > 64
          || entry.duration_minutes == 0
          || entry.duration_minutes > 1440
          || entry.narrative.len() > 40000
          || entry
            .classification
            .as_ref()
            .is_some_and(|classification| !classification.is_valid())
      })
    {
      return Err(FAILURE.to_string());
    }
    Ok(())
  }
}

// The API contract's refusal codes (`refusal-constants.ts`).
const RATE_REQUIRED_CODE: &str = "time_entry_rate_required";
const RATE_ADMIN_REQUIRED_CODE: &str = "time_entry_rate_admin_required";

/// What the member can do about a refused batch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RefusalReason {
  /// No rate applies, and the member may add one.
  MissingRate,
  /// No rate applies, and only an administrator may add one.
  MissingRateAskAdministrator,
  Other,
}

impl RefusalReason {
  fn from_body(body: &[u8]) -> Self {
    #[derive(Deserialize)]
    struct Refusal {
      code: Option<String>,
    }
    // Plain-text refusals carry no code.
    match serde_json::from_slice::<Refusal>(body)
      .ok()
      .and_then(|refusal| refusal.code)
      .as_deref()
    {
      Some(RATE_REQUIRED_CODE) => Self::MissingRate,
      Some(RATE_ADMIN_REQUIRED_CODE) => Self::MissingRateAskAdministrator,
      _ => Self::Other,
    }
  }
}

#[derive(Debug)]
enum AttemptFailure {
  Removed,
  Closed,
  Rejected(RefusalReason),
  Uncertain,
}

async fn batch_body(
  response: &mut reqwest::Response,
) -> Result<Vec<u8>, AttemptFailure> {
  let mut body = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(|error| {
    log_request_error(&error, FAILURE);
    AttemptFailure::Uncertain
  })? {
    if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
      return Err(AttemptFailure::Uncertain);
    }
    body.extend_from_slice(&chunk);
  }
  Ok(body)
}

async fn submit_batch(
  account: &AccountRequest,
  batch: &ConfirmedBatch,
) -> Result<CreatedBatch, AttemptFailure> {
  batch.validate().map_err(replaced_logged(
    FAILURE,
    AttemptFailure::Rejected(RefusalReason::Other),
  ))?;
  let request = client()
    .map_err(replaced_logged(
      FAILURE,
      AttemptFailure::Rejected(RefusalReason::Other),
    ))?
    .put(format!(
      "{}/v1/desktop/time-entries/batch",
      account.api_base_url
    ))
    .json(batch);
  let mut response = crate::http_client::device_proof_request(
    request,
    &account.device_key,
    Some(&account.credential.key),
    None,
  )
  .map_err(replaced_logged(
    FAILURE,
    AttemptFailure::Rejected(RefusalReason::Other),
  ))?
  .send()
  .await
  .map_err(|error| {
    log_request_error(&error, FAILURE);
    AttemptFailure::Uncertain
  })?;
  if !response.status().is_success() {
    // A definitive loss of access leaves no authority to retry the write.
    // Keep its evidence locally, without marking anything saved or cancelled.
    match response.status().as_u16() {
      403 | 404 | 410 => return Err(AttemptFailure::Closed),
      401 | 408 | 429 => return Err(AttemptFailure::Uncertain),
      _ => {}
    }
    // Client rejection still needs ledger recovery: an earlier attempt may
    // have committed even when this retry cannot be accepted.
    if !response.status().is_client_error() {
      return Err(AttemptFailure::Uncertain);
    }
    // The reason only words the message; without it the refusal still stands.
    return Err(AttemptFailure::Rejected(
      batch_body(&mut response)
        .await
        .map_or(RefusalReason::Other, |body| RefusalReason::from_body(&body)),
    ));
  }
  let body = batch_body(&mut response).await?;
  // Serde also accepts positional arrays for structs. Only the object
  // form can identify this response as a creation receipt.
  if !body.trim_ascii_start().starts_with(b"{") {
    return Err(AttemptFailure::Uncertain);
  }
  let reply: BatchReply = serde_json::from_slice(&body).map_err(|error| {
    log_json_error(&error, FAILURE);
    AttemptFailure::Uncertain
  })?;
  match reply {
    BatchReply::Created(created) => {
      validate_created_batch(created, batch).ok_or(AttemptFailure::Uncertain)
    }
    BatchReply::Status(status) if status.removed_for(batch) => {
      Err(AttemptFailure::Removed)
    }
    BatchReply::Status(_) => Err(AttemptFailure::Uncertain),
  }
}

fn validate_created_batch(
  created: CreatedBatch,
  batch: &ConfirmedBatch,
) -> Option<CreatedBatch> {
  if created.entries.len() != batch.entries.len()
    || created
      .entries
      .iter()
      .zip(&batch.entries)
      .any(|(created, confirmed)| {
        created.id.is_empty()
          || created.id.len() > 200
          || !created.matter_id.eq_ignore_ascii_case(&confirmed.matter_id)
      })
  {
    return None;
  }
  Some(created)
}

// Creation replies have no tag. Do not accept an unknown state with entries
// as evidence of a save.
#[derive(Deserialize)]
#[serde(untagged)]
enum BatchReply {
  Created(CreatedBatch),
  Status(BatchStatus),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemainingEntry {
  index: usize,
  id: String,
  matter_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Verification {
  EntriesMatched,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum BatchStatus {
  Removed {
    #[serde(rename = "removedEntryIds")]
    removed_entry_ids: Vec<String>,
    remaining: Vec<RemainingEntry>,
  },
  Committed {
    entries: Vec<CreatedEntry>,
    verification: Option<Verification>,
  },
  Cancelled,
}

impl BatchStatus {
  fn removed_for(&self, batch: &ConfirmedBatch) -> bool {
    let Self::Removed {
      removed_entry_ids,
      remaining,
    } = self
    else {
      return false;
    };
    if removed_entry_ids.is_empty()
      || removed_entry_ids.len() + remaining.len() != batch.entries.len()
    {
      return false;
    }
    let mut ids = std::collections::HashSet::new();
    let mut indices = std::collections::HashSet::new();
    removed_entry_ids
      .iter()
      .all(|id| !id.is_empty() && id.len() <= 200 && ids.insert(id))
      && remaining.iter().all(|entry| {
        !entry.id.is_empty()
          && entry.id.len() <= 200
          && ids.insert(&entry.id)
          && indices.insert(entry.index)
          && batch
            .entries
            .get(entry.index)
            .is_some_and(|line| line.matter_id.eq_ignore_ascii_case(&entry.matter_id))
      })
  }
}

async fn batch_status(
  account: &AccountRequest,
  payload: &impl Serialize,
) -> Result<reqwest::Response, SubmitFailure> {
  let request = client()
    .map_err(replaced_logged(FAILURE, SubmitFailure::Uncertain))?
    .put(format!(
      "{}/v1/desktop/time-entries/batch/status",
      account.api_base_url
    ))
    .json(payload);
  crate::http_client::device_proof_request(
    request,
    &account.device_key,
    Some(&account.credential.key),
    None,
  )
  .map_err(replaced_logged(FAILURE, SubmitFailure::Uncertain))?
  .send()
  .await
  .map_err(replaced_logged(FAILURE, SubmitFailure::Uncertain))
}

#[derive(Debug)]
pub enum SubmitFailure {
  Removed,
  Closed,
  Cancelled(RefusalReason),
  Uncertain,
}

pub async fn submit_batch_with_recovery(
  account: &AccountRequest,
  batch: &ConfirmedBatch,
) -> Result<CreatedBatch, SubmitFailure> {
  match submit_batch(account, batch).await {
    Err(AttemptFailure::Rejected(reason)) => {
      let mut response = batch_status(account, batch).await?;
      // A server with the earlier strict request schema refuses entries.
      // Its key-only fence can still prove cancellation, never a match.
      let key_only = matches!(response.status().as_u16(), 400 | 422);
      if key_only {
        response = batch_status(
          account,
          &serde_json::json!({ "idempotencyKey": batch.idempotency_key }),
        )
        .await?;
      }
      if response.status().as_u16() == 409 {
        #[derive(Deserialize)]
        struct Conflict {
          code: String,
        }
        let Ok(body) = batch_body(&mut response).await else {
          // A truncated or oversized conflict cannot identify a reused key.
          return Err(SubmitFailure::Uncertain);
        };
        return match serde_json::from_slice::<Conflict>(&body) {
          Ok(conflict) if conflict.code == "idempotency_key_reused" => {
            Err(SubmitFailure::Closed)
          }
          _ => Err(SubmitFailure::Uncertain),
        };
      }
      if matches!(response.status().as_u16(), 403 | 404 | 410) {
        return Err(SubmitFailure::Closed);
      }
      if !response.status().is_success() {
        return Err(SubmitFailure::Uncertain);
      }
      // A transport error (logged in batch_body) or an oversized reply
      // gives no evidence of cancellation. Keep the same key for retry.
      let Ok(body) = batch_body(&mut response).await else {
        return Err(SubmitFailure::Uncertain);
      };
      let status: BatchStatus = serde_json::from_slice(&body).map_err(|error| {
        log_json_error(&error, FAILURE);
        SubmitFailure::Uncertain
      })?;
      match status {
        BatchStatus::Removed { .. } if status.removed_for(batch) => {
          Err(SubmitFailure::Removed)
        }
        BatchStatus::Removed { .. } => Err(SubmitFailure::Uncertain),
        BatchStatus::Committed {
          entries,
          verification: Some(Verification::EntriesMatched),
        } if !key_only => validate_created_batch(CreatedBatch { entries }, batch)
          .ok_or(SubmitFailure::Uncertain),
        // A server that ignores the entries can return IDs for this key
        // without confirming the request. Keep the unconfirmed lines visible.
        BatchStatus::Committed { .. } => Err(SubmitFailure::Closed),
        BatchStatus::Cancelled => Err(SubmitFailure::Cancelled(reason)),
      }
    }
    Ok(created) => Ok(created),
    Err(AttemptFailure::Removed) => Err(SubmitFailure::Removed),
    Err(AttemptFailure::Closed) => Err(SubmitFailure::Closed),
    Err(AttemptFailure::Uncertain) => Err(SubmitFailure::Uncertain),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use axum::{Json, Router, http::HeaderMap, routing::put};

  async fn fixture(api_base_url: String) -> AccountRequest {
    let account = serde_json::from_value(serde_json::json!({
      "apiBaseUrl": api_base_url,
      "webOrigin": "https://example.test",
      "account": {"email": "fixture@example.test", "name": null, "verifiedAt": "2026-01-01T00:00:00Z"},
      "identity": {"userId": "user_fixture", "organizationId": "org_fixture"},
      "credential": {"key": "fixture_key", "expiresAt": "2099-01-01T00:00:00Z"}
    })).unwrap();
    AccountRequest::fixture(account).await
  }

  const RESOLVED_ID: &str = "00000000-0000-4000-8000-000000000001";

  #[tokio::test]
  async fn matter_lookups_sign_the_final_request_with_the_account_device() {
    use axum::{body::Bytes, extract::OriginalUri, http::Method, routing::any};
    use std::sync::{
      Arc,
      atomic::{AtomicUsize, Ordering},
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let account = fixture(format!("http://{}", listener.local_addr().unwrap())).await;
    let thumbprint = account.device_key.thumbprint().unwrap();
    let base = account.api_base_url.clone();
    let requests = Arc::new(AtomicUsize::new(0));
    let received = Arc::clone(&requests);
    let router = Router::new().route(
      "/v1/desktop/{*path}",
      any(move |method: Method, OriginalUri(uri): OriginalUri, headers: HeaderMap, sent: Bytes| {
        let mut request = reqwest::Request::new(
          reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap(),
          format!("{base}{uri}").parse().unwrap(),
        );
        *request.headers_mut() = headers;
        crate::device_proof::tests::verify_request(
          &request,
          &thumbprint,
          Some("fixture_key"),
          None,
        );
        let body = match uri.path() {
          "/v1/desktop/matters" => {
            assert_eq!(uri.query(), Some("query=A%2F101"));
            serde_json::json!({"matters": []})
          }
          "/v1/desktop/matter-candidates" => {
            assert_eq!(uri.query(), Some("date=2026-10-07"));
            serde_json::json!({"matters": [], "timeMinimumUnitMinutes": 6})
          }
          "/v1/desktop/matter-candidates/resolve" => {
            assert_eq!(method, Method::POST);
            assert_eq!(uri.query(), None);
            assert_eq!(
              serde_json::from_slice::<serde_json::Value>(&sent).unwrap(),
              serde_json::json!({ "date": "2026-10-07", "ids": [RESOLVED_ID] })
            );
            serde_json::json!({"matters": [{"type": "inaccessible", "id": RESOLVED_ID}]})
          }
          "/v1/desktop/day-entries" => {
            assert_eq!(uri.query(), Some("date=2026-10-07"));
            serde_json::json!({
              "entries": [{
                "id": "entry", "matterId": "matter", "matterName": "Lease",
                "matterReference": "A/101", "narrative": "Reviewed the lease",
                "durationMinutes": 90, "billedMinutes": 96, "splitFrom": "earlier",
              }],
            })
          }
          _ => panic!("Unexpected matter lookup route"),
        };
        received.fetch_add(1, Ordering::SeqCst);
        async { Json(body) }
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    assert!(search_matters(&account, "A/101").await.unwrap().is_empty());
    let review = candidates(&account, "2026-10-07").await.unwrap();
    assert!(review.matters.is_empty());
    assert_eq!(review.time_minimum_unit_minutes, 6);
    let resolved =
      resolve_matters(&account, "2026-10-07", &[RESOLVED_ID.to_ascii_uppercase()])
        .await
        .unwrap();
    assert!(matches!(
      resolved.as_slice(),
      [MatterResolution::Inaccessible { id }] if id == RESOLVED_ID
    ));
    let day = day_entries(&account, "2026-10-07").await.unwrap();
    assert_eq!(day.entries.len(), 1);
    assert_eq!(day.entries[0].duration_minutes, 90);
    assert_eq!(day.entries[0].billed_minutes, 96);
    assert_eq!(day.entries[0].narrative, "Reviewed the lease");
    assert_eq!(day.entries[0].split_from.as_deref(), Some("earlier"));
    // The entry it was split from still has its time on the day.
    assert_eq!(
      day.entry_ids().into_iter().collect::<Vec<_>>(),
      ["earlier", "entry"]
    );
    drop(account);
    assert_eq!(requests.load(Ordering::SeqCst), 4);
    server.abort();
  }

  #[tokio::test]
  async fn outbound_request_contains_only_confirmed_fields_and_credential() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let account = fixture(format!("http://{}", listener.local_addr().unwrap())).await;
    let thumbprint = account.device_key.thumbprint().unwrap();
    let url = format!("{}/v1/desktop/time-entries/batch", account.api_base_url);
    let router = Router::new().route(
      "/v1/desktop/time-entries/batch",
      put(
        move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
          let thumbprint = thumbprint.clone();
          let url = url.clone();
          async move {
          let mut request = reqwest::Request::new(reqwest::Method::PUT, url.parse().unwrap());
          *request.headers_mut() = headers.clone();
          crate::device_proof::tests::verify_request(
            &request,
            &thumbprint,
            Some("fixture_key"),
            None,
          );
          assert_eq!(headers.get("authorization").unwrap(), "Bearer fixture_key");
          assert_eq!(headers.get("user-agent").unwrap(), "stella-desktop");
          assert_eq!(
            body,
            serde_json::json!({
              "idempotencyKey": "batch_fixture", "entries": [{"matterId": "workspace_fixture", "dateWorked": "2026-10-07", "timezoneId": "Europe/Prague",
              "durationMinutes": 12, "narrative": "Confirmed work", "billable": true}]
            })
          );
          Json(serde_json::json!({"entries": [{"id": "entry_fixture", "matterId": "workspace_fixture"}]}))
          }
        },
      ),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let entry: ConfirmedTimeEntry = serde_json::from_value(serde_json::json!({
      "matterId": "workspace_fixture", "dateWorked": "2026-10-07", "timezoneId": "Europe/Prague",
      "durationMinutes": 12, "narrative": "Confirmed work", "billable": true
    })).unwrap();
    let batch = ConfirmedBatch {
      idempotency_key: "batch_fixture".into(),
      entries: vec![entry],
    };
    assert_eq!(
      submit_batch(&account, &batch).await.unwrap().entries[0].id,
      "entry_fixture"
    );
    drop(account);
    server.abort();
  }

  #[test]
  fn a_refusal_names_a_missing_rate_as_the_contract_spells_it() {
    let contract =
      include_str!("../../../../packages/api-contract/src/refusal-constants.ts");
    for (code, reason) in [
      (RATE_REQUIRED_CODE, RefusalReason::MissingRate),
      (
        RATE_ADMIN_REQUIRED_CODE,
        RefusalReason::MissingRateAskAdministrator,
      ),
    ] {
      assert!(contract.contains(&format!("\"{code}\"")));
      let body = serde_json::json!({ "code": code, "message": "refused" });
      assert_eq!(
        RefusalReason::from_body(body.to_string().as_bytes()),
        reason
      );
    }
    for body in ["Forbidden", "{}", r#"{"code":"time_entry_limit"}"#] {
      assert_eq!(
        RefusalReason::from_body(body.as_bytes()),
        RefusalReason::Other
      );
    }
  }

  #[tokio::test]
  async fn uncertain_attempt_then_rejection_recovers_only_an_authoritative_outcome() {
    use axum::http::StatusCode;
    use std::{
      collections::HashSet,
      sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
      },
    };
    for status in [
      "cancelled",
      "committed",
      "unavailable",
      "401",
      "403",
      "404",
      "410",
      "status403",
      "status401",
      "verified",
      "older_receipt",
      "removed",
      "legacy_removed",
      "replay_removed",
      "unknown_status",
      "replay_unknown",
      "replay_array",
      "different",
      "wrong_matter",
      "legacy_cancelled",
      "legacy_committed",
      "legacy_marker",
    ] {
      let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
      let account = fixture(format!("http://{}", listener.local_addr().unwrap())).await;
      let attempts = Arc::new(AtomicUsize::new(0));
      let submissions = Arc::clone(&attempts);
      let recoveries = Arc::new(AtomicUsize::new(0));
      let status_requests = Arc::clone(&recoveries);
      let proofs = Arc::new(Mutex::new(HashSet::new()));
      let submission_proofs = Arc::clone(&proofs);
      let recovery_proofs = Arc::clone(&proofs);
      let submission_thumbprint = account.device_key.thumbprint().unwrap();
      let recovery_thumbprint = submission_thumbprint.clone();
      let submission_url =
        format!("{}/v1/desktop/time-entries/batch", account.api_base_url);
      let recovery_url = format!(
        "{}/v1/desktop/time-entries/batch/status",
        account.api_base_url
      );
      let router = Router::new()
        .route("/v1/desktop/time-entries/batch", put(move |headers: HeaderMap,Json(body):Json<serde_json::Value>| {
          assert_eq!(body["idempotencyKey"], "retry_fixture");
          assert_eq!(body["entries"][0]["narrative"],"Confirmed work");
          let mut request = reqwest::Request::new(reqwest::Method::PUT, submission_url.parse().unwrap());
          *request.headers_mut() = headers;
          let claims = crate::device_proof::tests::verify_request(
            &request, &submission_thumbprint, Some("fixture_key"), None,
          );
          assert!(submission_proofs.lock().unwrap().insert(claims["jti"].as_str().unwrap().to_string()));
          let attempt = submissions.fetch_add(1, Ordering::SeqCst);
          async move {
            if attempt == 0 {
              (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({})))
            } else if attempt==2 {
              (StatusCode::OK, Json(serde_json::json!({"entries": [{"id":"original_entry","matterId":"workspace_fixture"}]})))
            } else if status=="replay_removed" {
              (StatusCode::OK, Json(serde_json::json!({"type":"removed","removedEntryIds":["original_entry"],"remaining":[]})))
            } else if status=="replay_array" {
              (StatusCode::OK, Json(serde_json::json!([[{"id":"original_entry","matterId":"workspace_fixture"}]])))
            } else if status=="replay_unknown" {
              (StatusCode::OK, Json(serde_json::json!({"type":"future","entries":[{"id":"original_entry","matterId":"workspace_fixture"}]})))
            } else if let Ok(code)=status.parse::<u16>() {
              (StatusCode::from_u16(code).unwrap(), Json(serde_json::json!({})))
            } else {
              (StatusCode::BAD_REQUEST, Json(serde_json::json!({"code": RATE_ADMIN_REQUIRED_CODE, "message": "refused"})))
            }
          }
        }))
        .route("/v1/desktop/time-entries/batch/status", put(move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
          let mut request = reqwest::Request::new(reqwest::Method::PUT, recovery_url.parse().unwrap());
          *request.headers_mut() = headers.clone();
          let claims = crate::device_proof::tests::verify_request(
            &request, &recovery_thumbprint, Some("fixture_key"), None,
          );
          assert!(recovery_proofs.lock().unwrap().insert(claims["jti"].as_str().unwrap().to_string()));
          let check = status_requests.fetch_add(1, Ordering::SeqCst);
          async move {
            assert_eq!(headers.get("authorization").unwrap(), "Bearer fixture_key");
            assert_eq!(body["idempotencyKey"], "retry_fixture");
            if check==0 {
              assert_eq!(body["entries"][0]["narrative"],"Confirmed work");
              if status.starts_with("legacy_") {
                return (StatusCode::BAD_REQUEST,Json(serde_json::json!({})));
              }
            } else {
              assert_eq!(body, serde_json::json!({"idempotencyKey": "retry_fixture"}));
            }
            match status {
              "removed" | "legacy_removed" => (StatusCode::OK,Json(serde_json::json!({"type":"removed","removedEntryIds":["original_entry"],"remaining":[]}))),
              "unknown_status" => (StatusCode::OK,Json(serde_json::json!({"type":"future","entries":[]}))),
              "different" => (StatusCode::CONFLICT,Json(serde_json::json!({"code":"idempotency_key_reused"}))),
              "verified" | "older_receipt" | "wrong_matter" | "legacy_marker" => {
                let mut entry=serde_json::json!({"id":"original_entry","matterId":"workspace_fixture"});
                if status=="verified" {
                  entry["undo"]=serde_json::json!("available");
                  entry["updatedAt"]=serde_json::json!("2026-10-07T10:00:00.123Z");
                }
                if status=="wrong_matter" {
                  entry["matterId"]=serde_json::json!("other");
                }
                (StatusCode::OK,Json(serde_json::json!({"type":"committed","verification":"entries_matched","entries":[entry]})))
              }
              "status403" => (StatusCode::FORBIDDEN,Json(serde_json::json!({}))),
              "status401" => (StatusCode::UNAUTHORIZED,Json(serde_json::json!({}))),
              "cancelled" | "legacy_cancelled" => (StatusCode::OK, Json(serde_json::json!({"type": "cancelled"}))),
              "committed" | "legacy_committed" => (StatusCode::OK, Json(serde_json::json!({"type": "committed", "entries": [{"id": "original_entry", "matterId": "workspace_fixture"}]}))),
              _ => (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({}))),
            }
          }
        }));
      let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
      });
      let batch: ConfirmedBatch = serde_json::from_value(serde_json::json!({
        "idempotencyKey": "retry_fixture", "entries": [{"matterId": "workspace_fixture", "dateWorked": "2026-10-07", "timezoneId": "UTC", "durationMinutes": 6, "narrative": "Confirmed work", "billable": false}]
      })).unwrap();
      assert!(matches!(
        submit_batch_with_recovery(&account, &batch).await,
        Err(SubmitFailure::Uncertain)
      ));
      assert_eq!(recoveries.load(Ordering::SeqCst), 0);
      let outcome = submit_batch_with_recovery(&account, &batch).await;
      let mut expected = 2;
      match status {
        "replay_removed" | "removed" | "legacy_removed" => {
          assert!(matches!(outcome, Err(SubmitFailure::Removed)));
        }
        "unknown_status" | "replay_unknown" | "replay_array" => {
          assert!(matches!(outcome, Err(SubmitFailure::Uncertain)));
        }
        "verified" | "older_receipt" => {
          assert_eq!(outcome.unwrap().entries[0].id, "original_entry");
        }
        "cancelled" | "legacy_cancelled" => assert!(matches!(
          outcome,
          Err(SubmitFailure::Cancelled(
            RefusalReason::MissingRateAskAdministrator
          ))
        )),
        "different" | "legacy_marker" | "legacy_committed" | "committed" | "403"
        | "404" | "410" | "status403" => {
          assert!(matches!(outcome, Err(SubmitFailure::Closed)))
        }
        _ => {
          assert!(matches!(outcome, Err(SubmitFailure::Uncertain)));
          let confirmed = submit_batch_with_recovery(&account, &batch).await.unwrap();
          assert_eq!(confirmed.entries.len(), 1);
          assert_eq!(confirmed.entries[0].id, "original_entry");
          expected += 1;
        }
      }
      drop(account);
      let checks =
        usize::from(status.parse::<u16>().is_err() && !status.starts_with("replay_"))
          + usize::from(status.starts_with("legacy_"));
      assert_eq!(attempts.load(Ordering::SeqCst), expected);
      assert_eq!(recoveries.load(Ordering::SeqCst), checks);
      assert_eq!(proofs.lock().unwrap().len(), expected + checks);
      server.abort();
    }
  }

  #[test]
  fn partial_removal_keeps_the_original_positions_and_distinct_ids() {
    let line = |matter: &str| {
      serde_json::json!({
        "matterId": matter, "dateWorked": "2026-10-07", "timezoneId": "UTC",
        "durationMinutes": 6, "narrative": "Confirmed work", "billable": false
      })
    };
    let batch: ConfirmedBatch = serde_json::from_value(serde_json::json!({
      "idempotencyKey":"retry_fixture", "entries":[line("a"), line("b")]
    }))
    .unwrap();
    let receipt = |index: usize, id: &str, matter: &str| {
      let status: BatchStatus = serde_json::from_value(serde_json::json!({
        "type":"removed", "removedEntryIds":["first"],
        "remaining":[{"index":index, "id":id, "matterId":matter, "undo":"available", "updatedAt":"2026-10-07T10:00:00.123Z"}]
      })).unwrap();
      status.removed_for(&batch)
    };
    assert!(receipt(1, "second", "b"));
    assert!(!receipt(0, "second", "b"));
    assert!(!receipt(2, "second", "b"));
    assert!(!receipt(1, "first", "b"));
    assert!(!receipt(1, "second", "a"));
  }

  #[test]
  fn matter_display_colors_survive_the_native_boundary() {
    for color in [Some("--option-emerald"), Some("#A1B2C3"), None] {
      let input = serde_json::json!({
        "matters": [{"id": "workspace_fixture", "name": "Matter", "reference": null, "color": color}]
      });
      let response: MattersResponse = serde_json::from_value(input.clone()).unwrap();
      assert_eq!(
        serde_json::to_value(response.matters).unwrap(),
        input["matters"]
      );
    }
  }

  #[test]
  fn a_classification_crosses_the_boundary_as_the_contract_spells_it() {
    let entry = |classification: serde_json::Value| {
      serde_json::json!({"matterId":"w", "dateWorked":"2026-10-07", "timezoneId":"UTC",
        "durationMinutes":6, "narrative":"Reviewed", "billable":true,
        "classification": classification})
    };
    for classification in [
      serde_json::json!({"type":"ledes", "taskCode":"L120", "activityCode":"A104"}),
      serde_json::json!({"type":"activity_group", "activityGroup":"client"}),
    ] {
      let parsed: ConfirmedTimeEntry =
        serde_json::from_value(entry(classification.clone())).unwrap();
      assert_eq!(
        serde_json::to_value(&parsed).unwrap()["classification"],
        classification
      );
    }
    for refused in [
      serde_json::json!({"type":"ledes", "taskCode":"L120"}),
      serde_json::json!({"type":"ledes", "taskCode":"L120", "activityCode":"A104", "extra":1}),
      serde_json::json!({"type":"activity_group", "activityGroup":"billable"}),
      serde_json::json!({"type":"utbms"}),
    ] {
      assert!(serde_json::from_value::<ConfirmedTimeEntry>(entry(refused)).is_err());
    }
    let batch = |code: &str| ConfirmedBatch {
      idempotency_key: "key".into(),
      entries: vec![
        serde_json::from_value(entry(
          serde_json::json!({"type":"ledes", "taskCode": code, "activityCode":"A104"}),
        ))
        .unwrap(),
      ],
    };
    assert!(batch("L120").validate().is_ok());
    assert!(batch("").validate().is_err());
    assert!(batch(&"L".repeat(CODE_MAX_CHARS + 1)).validate().is_err());
    // Without a classification the entry serializes exactly as before.
    let plain: ConfirmedTimeEntry = serde_json::from_value(serde_json::json!({
      "matterId":"w", "dateWorked":"2026-10-07", "timezoneId":"UTC",
      "durationMinutes":6, "narrative":"Reviewed", "billable":true}))
    .unwrap();
    assert!(
      serde_json::to_value(&plain)
        .unwrap()
        .get("classification")
        .is_none()
    );
  }

  #[test]
  fn unknown_confirmation_fields_are_refused() {
    let valid = serde_json::json!({"matterId":"w", "dateWorked":"2026-10-07", "timezoneId":"UTC",
      "durationMinutes":6, "narrative":"", "billable":true});
    for forbidden in ["segments", "apps", "summary", "block", "source"] {
      let mut input = valid.clone();
      input[forbidden] = serde_json::json!("unexpected");
      assert!(serde_json::from_value::<ConfirmedTimeEntry>(input).is_err());
    }
  }

  #[test]
  fn a_day_entry_is_bounded_as_the_contract_counts_utf16_units() {
    let entry = |narrative: String| DayEntry {
      id: "entry".to_string(),
      matter_id: "matter".to_string(),
      matter_name: "Lease".to_string(),
      matter_reference: "A/101".to_string(),
      narrative,
      duration_minutes: 45,
      billed_minutes: 48,
      split_from: None,
    };
    // Each of these is two UTF-16 code units and four bytes.
    assert!(entry("😀".repeat(140)).within_bounds());
    assert!(!entry("😀".repeat(141)).within_bounds());
    assert!(entry("é".repeat(280)).within_bounds());
    let split = |split_from: String| DayEntry {
      split_from: Some(split_from),
      ..entry(String::new())
    };
    assert!(split("e".repeat(200)).within_bounds());
    assert!(!split("e".repeat(201)).within_bounds());
  }
}
