//! The Keychain record is the account link: profile and usable credential are
//! committed together. A remembered document-edit profile is not a login.

use serde::{Deserialize, Serialize};
use std::sync::{
  Arc, OnceLock,
  atomic::{AtomicU64, Ordering},
};
use tauri::{Emitter, State, WebviewWindow};
use tokio::sync::Mutex;

use crate::logging::with_cause_logged;
use crate::types::{
  DesktopAccountCredential, DesktopAccountIdentity, DesktopAccountSnapshot,
  DesktopLinkFailure, LinkAccountRequest, LinkedAccountSnapshot,
  is_valid_linked_account,
};

// Presigned uploads run outside the account request lease. Retire them as
// soon as a link starts ending, even before a window receives notification.
static LINK_REVISION: AtomicU64 = AtomicU64::new(0);

fn retire_filings() {
  LINK_REVISION.fetch_add(1, Ordering::Release);
}

pub(crate) fn link_revision() -> u64 {
  LINK_REVISION.load(Ordering::Acquire)
}

pub const CHANGED_EVENT: &str = "desktop-account-changed";
const ACCOUNT_PROTOCOL_HEADER: &str = "X-Stella-Desktop-Account-Protocol";
pub type AccountState = Arc<Mutex<AccountStore>>;

// All bearer requests and rotations share one lease, across every desktop window.
pub async fn lock_requests() -> tokio::sync::MutexGuard<'static, ()> {
  static REQUESTS: OnceLock<Mutex<()>> = OnceLock::new();
  REQUESTS.get_or_init(|| Mutex::new(())).lock().await
}

/// Keeps account selection and the document owner inside the same request
/// lease. Callers retain the lease through snapshot or recovery delivery.
pub(crate) struct SessionAccountRead<'a> {
  pub manager: tokio::sync::MutexGuard<'a, crate::session_manager::SessionManager>,
  pub current: Result<Option<LinkedAccount>, String>,
  pub lease: tokio::sync::MutexGuard<'static, ()>,
}

pub(crate) async fn read_session_account<'a>(
  account: &AccountState,
  sessions: &'a crate::commands::AppState,
) -> SessionAccountRead<'a> {
  let lease = lock_requests().await;
  let manager = sessions.lock().await;
  let current = current(account).await;
  SessionAccountRead {
    manager,
    current,
    lease,
  }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingRotation {
  successor_key: String,
}

#[cfg(test)]
#[derive(Clone, Copy)]
enum StorageFault {
  Save,
  ClearRotation,
}

#[cfg(test)]
#[derive(Default)]
pub struct AccountFixture {
  saved: Option<LinkedAccount>,
  pending: Option<PendingRotation>,
  expired: bool,
  fault: Option<StorageFault>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkOutcome {
  Linked,
  Unchanged,
}

/// Why linking an account did not complete: the reason the approving page
/// shows, with the detail the log keeps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LinkError {
  pub(crate) reason: DesktopLinkFailure,
  message: String,
}

impl LinkError {
  pub(crate) fn new(reason: DesktopLinkFailure, message: impl Into<String>) -> Self {
    Self {
      reason,
      message: message.into(),
    }
  }

  fn account_conflict() -> Self {
    Self::new(
      DesktopLinkFailure::AccountConflict,
      "Disconnect the current desktop account before connecting another",
    )
  }
}

// A failure the link does not classify reads as `unavailable`.
impl From<String> for LinkError {
  fn from(message: String) -> Self {
    Self::new(DesktopLinkFailure::Unavailable, message)
  }
}

impl From<&str> for LinkError {
  fn from(message: &str) -> Self {
    Self::new(DesktopLinkFailure::Unavailable, message)
  }
}

impl std::fmt::Display for LinkError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(formatter, "{} ({})", self.message, self.reason.as_str())
  }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LinkedAccount {
  pub api_base_url: String,
  pub web_origin: String,
  pub account: LinkedAccountSnapshot,
  pub identity: DesktopAccountIdentity,
  pub credential: DesktopAccountCredential,
  #[serde(skip)]
  pub(crate) device_key: crate::device_proof::DeviceKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountPolicy {
  key_prefix: String,
  credential_lifetime_seconds: i64,
  rotation_interval_seconds: u64,
  clock_skew_seconds: i64,
  link_protocol: u32,
  credential_refused_message: String,
  error_codes: AccountErrorCodes,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountErrorCodes {
  role_forbidden: String,
  keychain_clear_failed: String,
}

fn policy() -> AccountPolicy {
  serde_json::from_str(include_str!(
    "../../../../packages/api-contract/src/desktop-account-policy.json"
  ))
  .expect("the committed desktop account policy must be valid")
}

/// The link protocol a redemption announces in [`ACCOUNT_PROTOCOL_HEADER`].
#[cfg(all(feature = "dev-runner-stand-in", unix))]
pub(crate) fn link_protocol_header() -> (&'static str, String) {
  (ACCOUNT_PROTOCOL_HEADER, policy().link_protocol.to_string())
}

/// What the API says, without a code, when it refuses the credential itself.
pub(crate) fn credential_refused_message() -> String {
  policy().credential_refused_message
}

pub(crate) fn role_forbidden_error() -> String {
  policy().error_codes.role_forbidden
}

pub(crate) fn keychain_clear_failed() -> String {
  policy().error_codes.keychain_clear_failed
}

/// Credentials the API rejected in this process, by SHA-256. A record whose
/// Keychain removal failed still reads as disconnected, and its key is never
/// sent again.
static REJECTED_CREDENTIALS: std::sync::Mutex<Vec<[u8; 32]>> =
  std::sync::Mutex::new(Vec::new());

fn credential_fingerprint(key: &str) -> [u8; 32] {
  use sha2::{Digest, Sha256};
  let mut fingerprint = [0_u8; 32];
  fingerprint.copy_from_slice(&Sha256::digest(key.as_bytes()));
  fingerprint
}

/// A rejected account whose saved link could not be removed: its key is never
/// presented again, and the windows get the code they recognize.
fn rejected_but_kept(key: &str) -> impl FnOnce(String) -> String + '_ {
  move |cause| {
    tracing::warn!(cause = %cause, "rejected account could not be cleared");
    mark_rejected(key);
    keychain_clear_failed()
  }
}

fn mark_rejected(key: &str) {
  let fingerprint = credential_fingerprint(key);
  let mut rejected = REJECTED_CREDENTIALS
    .lock()
    .unwrap_or_else(std::sync::PoisonError::into_inner);
  if !rejected.contains(&fingerprint) {
    rejected.push(fingerprint);
  }
}

fn is_rejected(key: &str) -> bool {
  REJECTED_CREDENTIALS
    .lock()
    .unwrap_or_else(std::sync::PoisonError::into_inner)
    .contains(&credential_fingerprint(key))
}

/// The API stamps `expiresAt` from its own clock. A desktop clock behind the
/// API sees a fresh credential as longer-lived than the policy allows, so the
/// upper bound tolerates this much skew. The lower bound stays strict: a
/// credential past its own timestamp is not live, whatever the local clock.
pub fn is_live_expiry(value: &str) -> bool {
  is_live_expiry_at(value, chrono::Utc::now())
}

fn is_live_expiry_at(value: &str, now: chrono::DateTime<chrono::Utc>) -> bool {
  chrono::DateTime::parse_from_rfc3339(value).is_ok_and(|expires| {
    let remaining = expires.signed_duration_since(now).num_seconds();
    remaining > 0
      && remaining <= policy().credential_lifetime_seconds + policy().clock_skew_seconds
  })
}

impl LinkedAccount {
  /// Length-delimited identity fields prevent ambiguous concatenations. Only
  /// the digest is used in local paths and keychain account names.
  pub(crate) fn local_data_namespace(&self) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for field in [
      self.api_base_url.as_str(),
      self.identity.organization_id.as_str(),
      self.identity.user_id.as_str(),
    ] {
      hash.update((field.len() as u64).to_be_bytes());
      hash.update(field.as_bytes());
    }
    hex::encode(hash.finalize())
  }
}

/// Result of reading the linked account for headless CLI modes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LinkedAccountNamespace {
  Live(String),
  Expired,
  SignedOut,
}

/// Reads the linked account's local data namespace directly from Keychain
/// without starting the Tauri runtime, enforcing credential liveness
/// (`is_live_expiry`) so expired credentials cannot be used offline.
pub(crate) fn linked_account_namespace_sync() -> Result<LinkedAccountNamespace, String>
{
  let Some(value) = crate::keychain::get_account_connection_sync()? else {
    return Ok(LinkedAccountNamespace::SignedOut);
  };
  let account: LinkedAccount = serde_json::from_str(&value).map_err(
    crate::logging::json_cause_logged("Desktop account connection is unreadable"),
  )?;
  if !is_live_expiry(&account.credential.expires_at) {
    return Ok(LinkedAccountNamespace::Expired);
  }
  Ok(LinkedAccountNamespace::Live(account.local_data_namespace()))
}

/// The stored account's namespace regardless of expiry, for cleanup on
/// disconnect. A Keychain that cannot be read fails the disconnect, so its
/// local data is never left behind unseen; a stored value that is not an
/// account names none.
pub(crate) fn stored_account_namespace_for_cleanup() -> Result<Option<String>, String> {
  let Some(value) = crate::keychain::get_account_connection_sync()? else {
    return Ok(None);
  };
  Ok(
    serde_json::from_str::<LinkedAccount>(&value)
      .ok()
      .map(|account| account.local_data_namespace()),
  )
}

impl LinkedAccount {
  fn from_request(
    request: LinkAccountRequest,
    web_origin: &str,
  ) -> Result<PendingLinkedAccount, String> {
    if !request.credential.key.starts_with(&policy().key_prefix)
      || request.credential.key.len() > 256
      || !is_live_expiry(&request.credential.expires_at)
    {
      return Err("Invalid desktop account connection".into());
    }
    Ok(PendingLinkedAccount {
      api_base_url: crate::config::normalize_self_host_api_base_url(
        &request.api_base_url,
      )?,
      web_origin: crate::config::normalize_self_host_web_origin(web_origin)?,
      credential: request.credential,
      device_key: crate::device_proof::DeviceKey::default(),
    })
  }

  pub(crate) fn snapshot(self) -> DesktopAccountSnapshot {
    let avatar = crate::account_avatar::data_url_for(&self.local_data_namespace());
    DesktopAccountSnapshot::Connected {
      account: self.account,
      identity: self.identity,
      expires_at: self.credential.expires_at,
      server: self.web_origin,
      avatar,
    }
  }
}

struct PendingLinkedAccount {
  api_base_url: String,
  web_origin: String,
  credential: DesktopAccountCredential,
  device_key: crate::device_proof::DeviceKey,
}

/// The member the server's `config` reply names, checked before anything shows
/// or stores it.
pub(crate) fn server_account(
  config: &serde_json::Value,
) -> Result<LinkedAccountSnapshot, String> {
  let account = config
    .get("account")
    .cloned()
    .ok_or_else(|| "Invalid registry account".to_string())
    .and_then(|account| {
      serde_json::from_value(account).map_err(crate::logging::json_cause_logged(
        "Invalid registry account",
      ))
    })?;
  if is_valid_linked_account(&account) {
    Ok(account)
  } else {
    Err("Invalid registry account".into())
  }
}

impl PendingLinkedAccount {
  fn with_server_account(
    self,
    config: &serde_json::Value,
  ) -> Result<LinkedAccount, String> {
    let mut account = server_account(config)?;
    // Only the organization label from this authenticated link belongs to
    // this identity. Never carry a previous label or trust one on the profile.
    account.organization_name = config
      .get("organizationName")
      .and_then(serde_json::Value::as_str)
      .map(str::trim)
      .filter(|name| !name.is_empty() && !name.chars().any(char::is_control))
      .map(str::to_owned);
    let identity: DesktopAccountIdentity = config
      .get("identity")
      .cloned()
      .ok_or_else(|| "Invalid registry identity".to_string())
      .and_then(|identity| {
        serde_json::from_value(identity).map_err(crate::logging::json_cause_logged(
          "Invalid registry identity",
        ))
      })?;
    if identity.user_id.trim().is_empty() || identity.organization_id.trim().is_empty()
    {
      return Err("Invalid registry identity".into());
    }
    Ok(LinkedAccount {
      api_base_url: self.api_base_url,
      web_origin: self.web_origin,
      account,
      identity,
      credential: self.credential,
      device_key: self.device_key,
    })
  }
}

// The real external persistence boundary is supplied per state in tests;
// no global Keychain mocks or production credentials are used by the harness.
#[derive(Default)]
pub enum AccountStore {
  #[default]
  Keychain,
  #[cfg(test)]
  Memory(Option<LinkedAccount>),
  #[cfg(test)]
  ReadOnly(Option<LinkedAccount>),
  #[cfg(test)]
  Fixture(AccountFixture),
}

impl AccountStore {
  #[cfg(test)]
  pub(crate) fn fixture(account: LinkedAccount) -> Self {
    Self::Fixture(AccountFixture {
      saved: Some(account),
      ..Default::default()
    })
  }

  #[cfg(test)]
  pub(crate) async fn link_fixture(
    &mut self,
    account: LinkedAccount,
  ) -> Result<LinkOutcome, LinkError> {
    let mut pending = LinkedAccount::from_request(
      LinkAccountRequest {
        api_base_url: account.api_base_url,
        credential: account.credential,
      },
      &account.web_origin,
    )?;
    pending.device_key = crate::device_proof::DeviceKey::fixture();
    persist_link(self, pending, &account.identity).await
  }

  #[cfg(test)]
  pub(crate) async fn disconnect_fixture(&mut self) -> Result<(), String> {
    self.clear().await
  }

  async fn load(&self) -> Result<Option<LinkedAccount>, String> {
    match self {
      Self::Keychain => {
        let Some(value) = crate::keychain::get_account_connection().await? else {
          return Ok(None);
        };
        let mut account: LinkedAccount = serde_json::from_str(&value).map_err(
          crate::logging::json_cause_logged("Desktop account connection is unreadable"),
        )?;
        account.device_key = crate::device_proof::required().await?;
        Ok(Some(account))
      }
      #[cfg(test)]
      Self::Memory(account) | Self::ReadOnly(account) => Ok(account.clone()),
      #[cfg(test)]
      Self::Fixture(fixture) => Ok(fixture.saved.clone()),
    }
  }

  async fn load_usable(&mut self) -> Result<Option<LinkedAccount>, String> {
    let saved = self.load().await?;
    if saved
      .as_ref()
      .is_some_and(|saved| is_rejected(&saved.credential.key))
    {
      // Retried on every read until the Keychain lets go; the first failure
      // already reached the caller of `invalidate`.
      if self.clear_ended_link().await.is_err() {
        tracing::warn!(
          target: crate::logging::TRAIL_TARGET,
          event = "account.keychain_clear_failed",
          code = "retry_on_read"
        );
      }
      return Ok(None);
    }
    Ok(saved)
  }

  #[allow(
    clippy::needless_pass_by_ref_mut,
    reason = "exclusive persistence operations also mutate the in-memory test store"
  )]
  async fn save(&mut self, account: LinkedAccount) -> Result<(), String> {
    match self {
      Self::Keychain => {
        let value = serde_json::to_string(&account).map_err(
          crate::logging::json_cause_logged("Could not save desktop account"),
        )?;
        crate::keychain::store_account_connection(value).await?;
        *PENDING_KEYS.lock().await = false;
        crate::keychain::clear_account_expired().await
      }
      #[cfg(test)]
      Self::Memory(saved) => {
        *saved = Some(account);
        Ok(())
      }
      #[cfg(test)]
      Self::ReadOnly(_) => Err("Could not save desktop account".into()),
      #[cfg(test)]
      Self::Fixture(fixture) => {
        if matches!(fixture.fault, Some(StorageFault::Save)) {
          return Err("Account save unavailable".into());
        }
        fixture.saved = Some(account);
        fixture.expired = false;
        Ok(())
      }
    }
  }

  #[allow(
    clippy::needless_pass_by_ref_mut,
    reason = "exclusive persistence operations also mutate the in-memory test store"
  )]
  async fn clear(&mut self) -> Result<(), String> {
    match self {
      Self::Keychain => {
        retire_filings();
        crate::keychain::delete_account_connection().await
      }
      #[cfg(test)]
      Self::Memory(saved) => {
        *saved = None;
        Ok(())
      }
      #[cfg(test)]
      Self::ReadOnly(_) => Err("Could not remove desktop account".into()),
      #[cfg(test)]
      Self::Fixture(fixture) => {
        *fixture = AccountFixture::default();
        Ok(())
      }
    }
  }

  async fn clear_ended_link(&mut self) -> Result<(), String> {
    self.clear_link_after_proof(|| {}).await
  }

  async fn clear_link_after_proof(
    &mut self,
    retired: impl FnOnce(),
  ) -> Result<(), String> {
    if matches!(self, Self::Keychain) {
      retire_filings();
      crate::device_proof::unlink(async {
        retired();
        crate::keychain::delete_account_connection().await
      })
      .await
    } else {
      self.clear().await
    }
  }

  async fn pending(&self) -> Result<Option<PendingRotation>, String> {
    match self {
      Self::Keychain => crate::keychain::get_account_rotation()
        .await?
        .map(|value| {
          serde_json::from_str(&value).map_err(crate::logging::json_cause_logged(
            "Account rotation is unreadable",
          ))
        })
        .transpose(),
      #[cfg(test)]
      Self::Fixture(fixture) => Ok(fixture.pending.clone()),
      #[cfg(test)]
      Self::Memory(_) | Self::ReadOnly(_) => Ok(None),
    }
  }

  #[cfg_attr(
    not(test),
    allow(
      clippy::needless_pass_by_ref_mut,
      reason = "test storage variants mutate"
    )
  )]
  async fn stage(&mut self, pending: Option<PendingRotation>) -> Result<(), String> {
    match self {
      Self::Keychain => {
        crate::keychain::set_account_rotation(
          pending
            .map(|value| {
              serde_json::to_string(&value).map_err(crate::logging::json_cause_logged(
                "Could not stage account rotation",
              ))
            })
            .transpose()?,
        )
        .await
      }
      #[cfg(test)]
      Self::Fixture(fixture) => {
        if pending.is_none()
          && matches!(fixture.fault, Some(StorageFault::ClearRotation))
        {
          return Err("Rotation cleanup unavailable".into());
        }
        fixture.pending = pending;
        Ok(())
      }
      #[cfg(test)]
      Self::Memory(_) => {
        if pending.is_none() {
          Ok(())
        } else {
          Err("Account rotation storage unavailable".into())
        }
      }
      #[cfg(test)]
      Self::ReadOnly(_) => Err("Account rotation storage unavailable".into()),
    }
  }

  async fn expired(&self) -> Result<bool, String> {
    match self {
      Self::Keychain => crate::keychain::account_expired().await,
      #[cfg(test)]
      Self::Fixture(fixture) => Ok(fixture.expired),
      #[cfg(test)]
      Self::Memory(_) | Self::ReadOnly(_) => Ok(false),
    }
  }

  #[cfg_attr(
    not(test),
    allow(
      clippy::needless_pass_by_ref_mut,
      reason = "test storage variants mutate"
    )
  )]
  async fn expire(&mut self) -> Result<(), String> {
    match self {
      Self::Keychain => {
        retire_filings();
        crate::keychain::mark_account_expired().await
      }
      #[cfg(test)]
      Self::Fixture(fixture) => {
        *fixture = AccountFixture {
          expired: true,
          ..AccountFixture::default()
        };
        Ok(())
      }
      #[cfg(test)]
      Self::Memory(_) | Self::ReadOnly(_) => self.clear().await,
    }
  }
}

pub async fn current(state: &AccountState) -> Result<Option<LinkedAccount>, String> {
  let mut store = state.lock().await;
  let saved = store.load_usable().await?;
  let expired = saved
    .as_ref()
    .is_some_and(|saved| !is_live_expiry(&saved.credential.expires_at));
  if expired {
    if store.pending().await?.is_some() {
      return Err("Account renewal requires recovery".into());
    }
    store.expire().await?;
  }
  drop(store);
  Ok(saved.filter(|_| !expired))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenewalReply {
  expires_at: String,
  identity: DesktopAccountIdentity,
}

enum RenewalFailure {
  Rejected,
  Throttled,
  Unavailable(String),
}

#[derive(Clone, Copy)]
enum RecoveryMode {
  ProbeOnly,
  Foreground,
  Disconnect,
}

trait RenewalTransport {
  async fn send(
    &self,
    account: &LinkedAccount,
    successor: Option<&str>,
  ) -> Result<RenewalReply, RenewalFailure>;
}

struct HttpRenewal;
impl RenewalTransport for HttpRenewal {
  async fn send(
    &self,
    account: &LinkedAccount,
    successor: Option<&str>,
  ) -> Result<RenewalReply, RenewalFailure> {
    let body = match successor {
      Some(key) => serde_json::json!({"type":"rotate", "successorKey":key}),
      None => serde_json::json!({"type":"probe"}),
    };
    match crate::registry::renewal_request(
      crate::registry::RegistryRequestAuth {
        api_base_url: &account.api_base_url,
        credential_key: &account.credential.key,
        device_key: &account.device_key,
      },
      body,
    )
    .await
    {
      Ok(value) => serde_json::from_value(value).map_err(|error| {
        RenewalFailure::Unavailable(crate::logging::json_cause_logged(
          "Account renewal response is invalid",
        )(error))
      }),
      Err(message) if message == crate::registry::not_connected() => {
        Err(RenewalFailure::Rejected)
      }
      Err(message) if message == crate::registry::rate_limited() => {
        Err(RenewalFailure::Throttled)
      }
      Err(message) => Err(RenewalFailure::Unavailable(message)),
    }
  }
}

/// Why a pending rotation could not be settled.
#[derive(Debug, PartialEq, Eq)]
enum RecoveryError {
  /// The server refused every credential generation of the saved link.
  Refused,
  /// The server's renewal answer named another member or organization, or
  /// an expiry that is not live.
  InvalidReply(&'static str),
  /// Nothing definite: storage, the network, a rate limit, or a successor
  /// only the foreground may replace. The caller may try again.
  Failed(String),
}

impl From<String> for RecoveryError {
  fn from(message: String) -> Self {
    Self::Failed(message)
  }
}

impl RecoveryError {
  fn from_failure(failure: RenewalFailure) -> Self {
    match failure {
      RenewalFailure::Rejected => Self::Refused,
      RenewalFailure::Throttled => Self::Failed(crate::registry::rate_limited()),
      RenewalFailure::Unavailable(message) => Self::Failed(message),
    }
  }

  /// The text callers outside this module have always received.
  fn into_message(self) -> String {
    match self {
      Self::Refused => crate::registry::not_connected(),
      Self::InvalidReply(message) => message.into(),
      Self::Failed(message) => message,
    }
  }
}

fn validate_renewal_reply(
  account: &LinkedAccount,
  reply: &RenewalReply,
) -> Result<(), RecoveryError> {
  if reply.identity.user_id != account.identity.user_id
    || reply.identity.organization_id != account.identity.organization_id
  {
    return Err(RecoveryError::InvalidReply(
      "Account renewal identity changed",
    ));
  }
  if !is_live_expiry(&reply.expires_at) {
    return Err(RecoveryError::InvalidReply(
      "Account renewal expiry is invalid",
    ));
  }
  Ok(())
}

async fn commit_rotation(
  store: &mut AccountStore,
  mut account: LinkedAccount,
  pending: PendingRotation,
  reply: RenewalReply,
) -> Result<LinkedAccount, RecoveryError> {
  validate_renewal_reply(&account, &reply)?;
  account.credential = DesktopAccountCredential {
    key: pending.successor_key,
    expires_at: reply.expires_at,
  };
  store.save(account.clone()).await?;
  store.stage(None).await?;
  Ok(account)
}

// A successor is durable before CAS. On an unknown result, probe it first;
// a timeout never authorizes a retry with an invalidated predecessor.
async fn recover_rotation(
  store: &mut AccountStore,
  account: LinkedAccount,
  transport: &impl RenewalTransport,
  mode: RecoveryMode,
) -> Result<LinkedAccount, RecoveryError> {
  let Some(pending) = store.pending().await? else {
    return Ok(account);
  };
  let candidate = LinkedAccount {
    api_base_url: account.api_base_url.clone(),
    web_origin: account.web_origin.clone(),
    account: account.account.clone(),
    identity: account.identity.clone(),
    device_key: account.device_key.clone(),
    credential: DesktopAccountCredential {
      key: pending.successor_key.clone(),
      expires_at: account.credential.expires_at.clone(),
    },
  };
  match transport.send(&candidate, None).await {
    Ok(reply) => commit_rotation(store, account, pending, reply).await,
    Err(RenewalFailure::Rejected) => match mode {
      // The background never rotates: it only learns, by probes, whether the
      // original still answers. Only both generations being refused is
      // definite; the link is kept for the member to link again.
      RecoveryMode::ProbeOnly => match transport.send(&account, None).await {
        Ok(reply) => {
          validate_renewal_reply(&account, &reply)?;
          Err(RecoveryError::Failed(
            "Account renewal needs foreground recovery".into(),
          ))
        }
        Err(RenewalFailure::Rejected) => {
          // A timed-out rotation can commit between the two probes.
          match transport.send(&candidate, None).await {
            Ok(reply) => commit_rotation(store, account, pending, reply).await,
            Err(failure) => Err(RecoveryError::from_failure(failure)),
          }
        }
        Err(failure) => Err(RecoveryError::from_failure(failure)),
      },
      RecoveryMode::Disconnect => match transport.send(&account, None).await {
        // Keep the journal: a timed-out rotation can still commit, so
        // disconnect revokes the successor too before clearing.
        Ok(reply) => {
          validate_renewal_reply(&account, &reply)?;
          Ok(account)
        }
        // A timed-out rotation can commit between the two probes; adopt a
        // live successor so disconnect revokes it instead of orphaning it.
        Err(RenewalFailure::Rejected) => match transport.send(&candidate, None).await {
          Ok(reply) => commit_rotation(store, account, pending, reply).await,
          Err(RenewalFailure::Rejected) => {
            store
              .clear()
              .await
              .map_err(rejected_but_kept(&account.credential.key))?;
            Err(RecoveryError::Refused)
          }
          Err(failure) => Err(RecoveryError::from_failure(failure)),
        },
        Err(failure) => Err(RecoveryError::from_failure(failure)),
      },
      RecoveryMode::Foreground => {
        match transport.send(&account, Some(&pending.successor_key)).await {
          Ok(reply) => commit_rotation(store, account, pending, reply).await,
          // A timed-out rotation can commit between the first probe and this
          // retry; only both generations being rejected ends the link.
          Err(RenewalFailure::Rejected) => {
            match transport.send(&candidate, None).await {
              Ok(reply) => commit_rotation(store, account, pending, reply).await,
              Err(RenewalFailure::Rejected) => {
                if is_live_expiry(&account.credential.expires_at) {
                  store
                    .clear()
                    .await
                    .map_err(rejected_but_kept(&account.credential.key))?;
                } else {
                  store.expire().await?;
                }
                Err(RecoveryError::Refused)
              }
              Err(failure) => Err(RecoveryError::from_failure(failure)),
            }
          }
          Err(failure) => Err(RecoveryError::from_failure(failure)),
        }
      }
    },
    Err(failure) => Err(RecoveryError::from_failure(failure)),
  }
}

async fn rotate_account(
  store: &mut AccountStore,
  account: LinkedAccount,
  successor_key: String,
  transport: &impl RenewalTransport,
) -> Result<LinkedAccount, String> {
  let pending = PendingRotation { successor_key };
  store.stage(Some(pending.clone())).await?;
  match transport.send(&account, Some(&pending.successor_key)).await {
    Ok(reply) => commit_rotation(store, account, pending, reply)
      .await
      .map_err(RecoveryError::into_message),
    Err(RenewalFailure::Unavailable(message)) => Err(message),
    // The API refused before rotating, so the current key stays live.
    Err(RenewalFailure::Throttled) => {
      store.stage(None).await?;
      Ok(account)
    }
    Err(RenewalFailure::Rejected) => {
      store
        .clear()
        .await
        .map_err(rejected_but_kept(&account.credential.key))?;
      Err(crate::registry::not_connected())
    }
  }
}

pub struct AccountRequest {
  account: LinkedAccount,
  _lease: tokio::sync::MutexGuard<'static, ()>,
}
impl AccountRequest {
  pub(crate) fn request_auth(&self) -> crate::registry::RegistryRequestAuth<'_> {
    crate::registry::RegistryRequestAuth {
      api_base_url: &self.api_base_url,
      credential_key: &self.credential.key,
      device_key: &self.device_key,
    }
  }
  #[cfg(test)]
  pub(crate) async fn fixture(mut account: LinkedAccount) -> Self {
    account.device_key = crate::device_proof::DeviceKey::fixture();
    Self {
      account,
      _lease: lock_requests().await,
    }
  }
}

impl std::ops::Deref for AccountRequest {
  type Target = LinkedAccount;
  fn deref(&self) -> &LinkedAccount {
    &self.account
  }
}

/// Why no account could be loaded for a request.
#[derive(Debug, PartialEq, Eq)]
enum LoadFailure {
  /// The saved link could not be read.
  Unread(String),
  /// The saved link's pending rotation could not be settled.
  Recovery {
    namespace: String,
    error: RecoveryError,
  },
}

impl From<String> for LoadFailure {
  fn from(message: String) -> Self {
    Self::Unread(message)
  }
}

impl LoadFailure {
  fn into_message(self) -> String {
    match self {
      Self::Unread(message) => message,
      Self::Recovery { error, .. } => error.into_message(),
    }
  }
}

async fn load_account_for_request(
  state: &AccountState,
  mode: RecoveryMode,
) -> Result<Option<LinkedAccount>, LoadFailure> {
  let mut store = state.lock().await;
  let Some(saved) = store.load_usable().await? else {
    return Ok(None);
  };
  let namespace = saved.local_data_namespace();
  let saved = recover_rotation(&mut store, saved, &HttpRenewal, mode)
    .await
    .map_err(|error| LoadFailure::Recovery { namespace, error })?;
  let live = is_live_expiry(&saved.credential.expires_at);
  if !live {
    store.expire().await?;
  }
  drop(store);
  Ok(live.then_some(saved))
}

async fn load_request_account(
  state: &AccountState,
  mode: RecoveryMode,
) -> Result<Option<AccountRequest>, LoadFailure> {
  let lease = lock_requests().await;
  Ok(
    load_account_for_request(state, mode)
      .await?
      .map(|account| AccountRequest {
        account,
        _lease: lease,
      }),
  )
}

pub async fn request_account(
  state: &AccountState,
) -> Result<Option<AccountRequest>, String> {
  load_request_account(state, RecoveryMode::ProbeOnly)
    .await
    .map_err(LoadFailure::into_message)
}

/// Why a background read produced no account for a request.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BackgroundAccountError {
  /// The server definitively refused to renew the saved link: it refused
  /// every credential generation, or its renewal answer named another
  /// account or an expiry that is not live. Only linking again helps; the
  /// link is kept until then.
  RenewalRefused { namespace: String },
  /// Nothing definite is known (the Keychain, the network, a rate limit, or
  /// a rotation only the foreground may finish); the read is tried again.
  Unavailable(String),
}

impl BackgroundAccountError {
  fn from_load(failure: LoadFailure) -> Self {
    match failure {
      LoadFailure::Recovery {
        namespace,
        error: RecoveryError::Refused | RecoveryError::InvalidReply(_),
      } => Self::RenewalRefused { namespace },
      LoadFailure::Recovery {
        error: RecoveryError::Failed(message),
        ..
      }
      | LoadFailure::Unread(message) => Self::Unavailable(message),
    }
  }
}

/// [`request_account`], with a definitive renewal refusal told apart from
/// a read that may succeed later.
pub(crate) async fn background_account(
  state: &AccountState,
) -> Result<Option<AccountRequest>, BackgroundAccountError> {
  load_request_account(state, RecoveryMode::ProbeOnly)
    .await
    .map_err(BackgroundAccountError::from_load)
}

pub async fn foreground_account(
  state: &AccountState,
) -> Result<Option<AccountRequest>, String> {
  let Some(mut request) = load_request_account(state, RecoveryMode::Foreground)
    .await
    .map_err(LoadFailure::into_message)?
  else {
    return Ok(None);
  };
  // Presence never calls this owner. Pace interactive bursts without an idle timer.
  static LAST_USE: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();
  let mut last_use = LAST_USE.get_or_init(|| Mutex::new(None)).lock().await;
  let interval = std::time::Duration::from_secs(policy().rotation_interval_seconds);
  if last_use.is_some_and(|last| last.elapsed() < interval) {
    return Ok(Some(request));
  }
  let mut store = state.lock().await;
  let successor = format!(
    "{}{}{}",
    policy().key_prefix,
    random_secret()?,
    random_secret()?
  );
  request.account =
    rotate_account(&mut store, request.account.clone(), successor, &HttpRenewal)
      .await?;
  *last_use = Some(std::time::Instant::now());
  Ok(Some(request))
}

pub async fn expired(state: &AccountState) -> Result<bool, String> {
  state.lock().await.expired().await
}

#[tauri::command]
pub async fn account_record_use(
  app: tauri::AppHandle,
  window: WebviewWindow,
  state: State<'_, AccountState>,
) -> Result<(), String> {
  if !matches!(window.label(), "main" | "clipboard" | "clipboard-editor") {
    return Err("account activity is not available in this window".into());
  }
  let previous = current(&state).await?;
  let request = foreground_account(&state).await.inspect_err(|error| {
    if let Some(notice) = AccountNotice::after_failure(error) {
      notify(&app, notice);
    }
  })?;
  let notice = AccountNotice::after_use(previous.as_ref(), request.as_deref());
  drop(request);
  if let Some(notice) = notice {
    notify(&app, notice);
  }
  Ok(())
}

async fn prepare_replacement(
  store: &mut AccountStore,
  pending: &PendingLinkedAccount,
) -> Result<LinkOutcome, LinkError> {
  let Some(existing) = store.load().await? else {
    return Ok(LinkOutcome::Linked);
  };
  if is_live_expiry(&existing.credential.expires_at)
    && !is_rejected(&existing.credential.key)
  {
    if existing.credential.key != pending.credential.key {
      return Err(LinkError::account_conflict());
    }
    if existing.api_base_url != pending.api_base_url
      || existing.web_origin != pending.web_origin
    {
      return Err(LinkError::new(
        DesktopLinkFailure::AccountConflict,
        "The current desktop account belongs to a different server",
      ));
    }
    return Ok(LinkOutcome::Unchanged);
  }
  store.clear().await?;
  Ok(LinkOutcome::Linked)
}

pub async fn link(
  state: &AccountState,
  sessions: &crate::commands::AppState,
  request: LinkAccountRequest,
  web_origin: &str,
  expected_identity: &DesktopAccountIdentity,
) -> Result<LinkOutcome, LinkError> {
  let mut pending = LinkedAccount::from_request(request, web_origin)?;
  let _lease = lock_requests().await;
  // Resolve the previous link before prepare_link can clear or replace it.
  crate::transcribe_history::resume_disconnect()?;
  pending.device_key = crate::device_proof::required().await?;
  let (prepared, owner) = {
    let mut store = state.lock().await;
    let prepared = match prepare_link(&mut store, pending, expected_identity).await {
      Ok(prepared) => prepared,
      Err(error) => {
        let current = store.load_usable().await;
        drop(store);
        match current {
          Ok(current) => {
            sessions
              .lock()
              .await
              .set_account_owner(
                current
                  .as_ref()
                  .map(crate::document_sessions::AccountOwner::for_account),
              )
              .await?;
            crate::session_manager::SessionManager::attach_pending_listeners(sessions)
              .await;
          }
          Err(lookup_error) => {
            tracing::warn!(error = %lookup_error, "document account lookup remains unavailable")
          }
        }
        return Err(error);
      }
    };
    let current = match &prepared {
      Some(account) => Some(account.clone()),
      None => store.load_usable().await?,
    };
    drop(store);
    let owner = current
      .as_ref()
      .map(crate::document_sessions::AccountOwner::for_account);
    (prepared, owner)
  };
  let mut manager = sessions.lock().await;
  let changed = !manager.is_account_owner(owner.as_ref());
  if changed {
    manager.set_account_owner(None).await?;
  }
  let outcome = match prepared {
    Some(account) => {
      let mut store = state.lock().await;
      store.stage(None).await?;
      retire_filings();
      store.save(account).await?;
      drop(store);
      LinkOutcome::Linked
    }
    None => LinkOutcome::Unchanged,
  };
  manager.set_account_owner(owner).await?;
  drop(manager);
  crate::session_manager::SessionManager::attach_pending_listeners(sessions).await;
  Ok(outcome)
}

#[cfg(test)]
async fn persist_link(
  store: &mut AccountStore,
  pending: PendingLinkedAccount,
  expected_identity: &DesktopAccountIdentity,
) -> Result<LinkOutcome, LinkError> {
  let Some(account) = prepare_link(store, pending, expected_identity).await? else {
    return Ok(LinkOutcome::Unchanged);
  };
  store.stage(None).await?;
  store.save(account).await?;
  Ok(LinkOutcome::Linked)
}

async fn prepare_link(
  store: &mut AccountStore,
  pending: PendingLinkedAccount,
  expected_identity: &DesktopAccountIdentity,
) -> Result<Option<LinkedAccount>, LinkError> {
  let outcome = prepare_replacement(store, &pending).await?;
  if outcome == LinkOutcome::Unchanged {
    return Ok(None);
  }
  let config = crate::registry::request(
    crate::registry::RegistryRequestAuth {
      api_base_url: &pending.api_base_url,
      credential_key: &pending.credential.key,
      device_key: &pending.device_key,
    },
    serde_json::json!({"type":"config"}),
  )
  .await?;
  let account = pending.with_server_account(&config)?;
  if account.identity.user_id != expected_identity.user_id
    || account.identity.organization_id != expected_identity.organization_id
  {
    return Err("Desktop account connection does not match".into());
  }
  Ok(Some(account))
}

/// Ends the link after the API rejected `account`'s credential. The account
/// reads as disconnected from here on even when the Keychain removal fails;
/// that failure is still returned so the caller can show it.
pub async fn invalidate(
  state: &AccountState,
  account: &LinkedAccount,
) -> Result<(), String> {
  mark_rejected(&account.credential.key);
  tracing::info!(target: crate::logging::TRAIL_TARGET, event = "account.invalidated");
  let mut store = state.lock().await;
  if store
    .load()
    .await?
    .is_some_and(|current| current.credential.key == account.credential.key)
  {
    store.clear_ended_link().await.map_err(|cause| {
      tracing::warn!(
        target: crate::logging::TRAIL_TARGET,
        event = "account.keychain_clear_failed",
        code = "invalidate",
        cause = %cause
      );
      keychain_clear_failed()
    })?;
    // The ended link's picture goes with it.
    crate::account_avatar::clear();
  }
  drop(store);
  Ok(())
}

/// Why the saved link can no longer be used. The tray and the account view
/// offer a visible way back instead of features silently disappearing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReconnectCause {
  /// This computer's device proof is gone.
  DeviceProof,
  /// The server refused the desktop credential.
  Server,
}

/// What a read learned about the saved link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LinkObservation {
  /// The saved account and its device proof were read.
  DeviceProofReadable,
  DeviceProofLost,
  /// The server accepted the credential, whatever it decided about features.
  ServerAccepted,
  /// The server refused the credential.
  ServerRefused,
  /// No link is saved, or the saved one was just replaced.
  LinkReplaced,
}

/// A readable device proof says nothing about the server's view of the
/// credential, so it clears only a lost proof.
fn next_reconnect_cause(
  current: Option<ReconnectCause>,
  observation: LinkObservation,
) -> Option<ReconnectCause> {
  match observation {
    LinkObservation::DeviceProofReadable => {
      current.filter(|cause| *cause != ReconnectCause::DeviceProof)
    }
    // A temporary device read failure never supersedes a server refusal.
    LinkObservation::DeviceProofLost => current.or(Some(ReconnectCause::DeviceProof)),
    LinkObservation::ServerAccepted | LinkObservation::LinkReplaced => None,
    LinkObservation::ServerRefused => Some(ReconnectCause::Server),
  }
}

static RECONNECT_CAUSE: std::sync::Mutex<Option<ReconnectCause>> =
  std::sync::Mutex::new(None);

fn reconnect_cause() -> Option<ReconnectCause> {
  *RECONNECT_CAUSE
    .lock()
    .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn reconnect_needed() -> bool {
  reconnect_cause().is_some()
}

pub(crate) fn observe_link(app: &tauri::AppHandle, observation: LinkObservation) {
  let changed = {
    let mut cause = RECONNECT_CAUSE
      .lock()
      .unwrap_or_else(std::sync::PoisonError::into_inner);
    let next = next_reconnect_cause(*cause, observation);
    std::mem::replace(&mut *cause, next) != next
  };
  if changed {
    if matches!(
      observation,
      LinkObservation::DeviceProofLost | LinkObservation::ServerRefused
    ) {
      retire_filings();
    }
    crate::activity::refresh_tray(app);
  }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AccountNotice {
  CredentialRenewed,
  AccountChanged,
}

impl AccountNotice {
  fn after_use(
    previous: Option<&LinkedAccount>,
    current: Option<&LinkedAccount>,
  ) -> Option<Self> {
    match (previous, current) {
      (None, None) => None,
      (Some(before), Some(after))
        if before.current_account() == after.current_account() =>
      {
        (before.credential.key != after.credential.key)
          .then_some(Self::CredentialRenewed)
      }
      _ => Some(Self::AccountChanged),
    }
  }

  fn after_failure(error: &str) -> Option<Self> {
    (error == crate::registry::not_connected() || error == keychain_clear_failed())
      .then_some(Self::AccountChanged)
  }

  /// A successor key changes how the next request is signed, not who owns
  /// work in progress. Refresh rights without unloading that work.
  pub(crate) fn deliver(self, changed: impl FnOnce()) {
    match self {
      Self::CredentialRenewed => crate::feature_access::refresh_now(
        crate::feature_access::RefreshCause::CredentialRenewed,
      ),
      Self::AccountChanged => changed(),
    }
  }
}

pub(crate) fn notify(app: &tauri::AppHandle, notice: AccountNotice) {
  notice.deliver(|| account_changed(app));
}

fn account_changed(app: &tauri::AppHandle) {
  use tauri::Manager;
  observe_link(app, LinkObservation::LinkReplaced);
  if let (Some(sessions), Some(account)) = (
    app.try_state::<crate::commands::AppState>(),
    app.try_state::<AccountState>(),
  ) {
    let sessions = Arc::clone(&sessions);
    let account = Arc::clone(&account);
    tauri::async_runtime::spawn(async move {
      let _lease = lock_requests().await;
      let owner = match current(&account).await {
        Ok(account) => account
          .as_ref()
          .map(crate::document_sessions::AccountOwner::for_account),
        Err(error) => {
          tracing::warn!(error = %error, "document account lookup failed");
          return;
        }
      };
      let mut manager = sessions.lock().await;
      if let Err(error) = manager.set_account_owner(owner).await {
        tracing::warn!(error = %error, "document account transition remains pending");
        return;
      }
      drop(manager);
      crate::session_manager::SessionManager::attach_pending_listeners(&sessions).await;
    });
  }
  crate::feature_access::account_changed(app, |app, previous_namespace| {
    crate::activity::unload_account(app, previous_namespace);
    // Transcripts shown or held for the previous account leave with it.
    crate::transcribe_window::close(app);
    #[cfg(dictation)]
    {
      crate::dictation::cancel_active(app);
      crate::dictation::drop_temporary_last(app);
    }
  });
  // Linking, switching and ending the link all read the picture again.
  crate::account_avatar::refresh(app);
  if let Err(error) = app.emit(CHANGED_EVENT, ()) {
    tracing::warn!(error = %error, "desktop account change was not delivered");
  }
}

/// Only the windows whose capability grants the account commands.
fn account_commands_allowed(label: &str) -> bool {
  matches!(
    label,
    "main" | crate::clipboard_window::CLIPBOARD_WINDOW_LABEL
  )
}

fn require_account_window(window: &WebviewWindow) -> Result<(), String> {
  if account_commands_allowed(window.label()) {
    Ok(())
  } else {
    Err("account command is not available in this window".into())
  }
}

/// Minimal read-only account summary for sidebar footers in desktop windows:
/// never exposes server URLs, expiry timestamps, or disconnect authority.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AccountDisplayIdentity {
  /// `name` is the member's name, or their email when they have none: the
  /// one line the footer shows, so nothing else leaves the account window.
  Connected {
    name: String,
    avatar: Option<String>,
  },
  ReconnectRequired,
  Expired,
  Disconnected,
}

/// Only the windows whose capability grants `account_get_display_identity`.
fn display_identity_allowed(label: &str) -> bool {
  label == crate::transcribe_recording::TRANSCRIBE_WINDOW_LABEL
}

fn require_display_identity_window(window: &WebviewWindow) -> Result<(), String> {
  if display_identity_allowed(window.label()) {
    Ok(())
  } else {
    Err("account identity is not available in this window".into())
  }
}

/// The one line that stands for the member: their name, or their email when
/// the name is missing or blank.
pub(crate) fn display_name(name: Option<String>, email: String) -> String {
  name
    .map(|name| name.trim().to_owned())
    .filter(|name| !name.is_empty())
    .unwrap_or(email)
}

#[tauri::command]
pub async fn account_get_display_identity(
  app: tauri::AppHandle,
  window: WebviewWindow,
  state: State<'_, AccountState>,
) -> Result<AccountDisplayIdentity, String> {
  require_display_identity_window(&window)?;
  let _lease = lock_requests().await;
  match current(&state).await {
    Ok(Some(saved)) => {
      observe_link(&app, LinkObservation::DeviceProofReadable);
      if reconnect_cause() == Some(ReconnectCause::Server) {
        return Ok(AccountDisplayIdentity::ReconnectRequired);
      }
      match saved.snapshot() {
        DesktopAccountSnapshot::Connected {
          account, avatar, ..
        } => Ok(AccountDisplayIdentity::Connected {
          name: display_name(account.name, account.email),
          avatar,
        }),
        _ => Ok(AccountDisplayIdentity::Disconnected),
      }
    }
    Err(error) if error == crate::device_proof::RECONNECT => {
      observe_link(&app, LinkObservation::DeviceProofLost);
      Ok(AccountDisplayIdentity::ReconnectRequired)
    }
    Err(error) => Err(error),
    Ok(None) => {
      if state.lock().await.expired().await? {
        Ok(AccountDisplayIdentity::Expired)
      } else {
        Ok(AccountDisplayIdentity::Disconnected)
      }
    }
  }
}

#[tauri::command]
pub async fn account_get_state(
  app: tauri::AppHandle,
  window: WebviewWindow,
  state: State<'_, AccountState>,
  sessions: State<'_, crate::commands::AppState>,
) -> Result<DesktopAccountSnapshot, String> {
  require_account_window(&window)?;
  // Name the server a new connection would really open, never a default the
  // selected self-hosted server overrides.
  let SessionAccountRead {
    mut manager,
    current,
    lease: _lease,
  } = read_session_account(&state, &sessions).await;
  let server = crate::commands::browser_connect_server(&manager);
  if let Ok(current) = &current {
    manager
      .set_account_owner(
        current
          .as_ref()
          .map(crate::document_sessions::AccountOwner::for_account),
      )
      .await?;
  }
  drop(manager);
  crate::session_manager::SessionManager::attach_pending_listeners(sessions.inner())
    .await;
  match current {
    Ok(Some(saved)) => {
      observe_link(&app, LinkObservation::DeviceProofReadable);
      // A credential the server refused looks intact locally; only linking
      // again brings it back.
      if reconnect_cause() == Some(ReconnectCause::Server) {
        return Ok(DesktopAccountSnapshot::ReconnectRequired { server });
      }
      return Ok(saved.snapshot());
    }
    Err(error) if error == crate::device_proof::RECONNECT => {
      observe_link(&app, LinkObservation::DeviceProofLost);
      return Ok(DesktopAccountSnapshot::ReconnectRequired { server });
    }
    Err(error) => return Err(error),
    Ok(None) => observe_link(&app, LinkObservation::LinkReplaced),
  }
  if state.lock().await.expired().await? {
    return Ok(DesktopAccountSnapshot::Expired { server });
  }
  Ok(DesktopAccountSnapshot::Disconnected { server })
}

/// What became of the files this computer kept for an account that left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalAccountFiles {
  Erased,
  /// Some could not be deleted; `account_erase_left_files` tries again.
  Left,
}

impl LocalAccountFiles {
  fn after<T, L>(transcripts: &Result<(), T>, learned: &Result<(), L>) -> Self {
    if transcripts.is_ok() && learned.is_ok() {
      Self::Erased
    } else {
      Self::Left
    }
  }
}

// A partial key deletion and a file error can occur together. Retry the
// remaining keys only for that retired link, under the same request lease.
// Every successful connection write clears this flag. A refresh reporting
// missing device proof changes the filing revision but is still this link.
static PENDING_KEYS: Mutex<bool> = Mutex::const_new(false);

async fn retry_keys(
  pending: &mut bool,
  proof: impl FnOnce() -> Result<bool, String>,
  delete: impl std::future::Future<Output = Result<(), String>>,
) -> Result<(), String> {
  if *pending && !proof()? {
    delete.await?;
  }
  *pending = false;
  Ok(())
}

fn disconnect_result(
  disconnect: Result<Option<String>, String>,
  files: LocalAccountFiles,
) -> Result<LocalAccountFiles, String> {
  if files == LocalAccountFiles::Erased {
    disconnect?;
  }
  Ok(files)
}

/// Tries again to delete what a disconnected account left on this computer.
/// An account connected since keeps its own files.
#[tauri::command]
pub async fn account_erase_left_files(
  app: tauri::AppHandle,
  window: WebviewWindow,
) -> Result<LocalAccountFiles, String> {
  require_account_window(&window)?;
  let _lease = lock_requests().await;
  let keys = retry_keys(
    &mut *PENDING_KEYS.lock().await,
    crate::keychain::account_device_key_present,
    crate::keychain::delete_account_connection(),
  )
  .await;
  let connected = stored_account_namespace_for_cleanup()?;
  let transcripts = crate::transcribe_history::erase_left(&app).await;
  let learned = crate::dictation_learned::erase_except(connected.as_deref());
  keys?;
  Ok(LocalAccountFiles::after(&transcripts, &learned))
}

#[tauri::command]
pub async fn account_disconnect(
  app: tauri::AppHandle,
  window: WebviewWindow,
  state: State<'_, AccountState>,
  sessions: State<'_, crate::commands::AppState>,
) -> Result<LocalAccountFiles, String> {
  require_account_window(&window)?;
  let _lease = lock_requests().await;
  let cleanup_namespace = stored_account_namespace_for_cleanup()?;
  use tauri::Manager;
  let history = app.state::<crate::transcribe_history::TranscribeHistoryState>();
  let preparation = cleanup_namespace
    .as_deref()
    .map(|namespace| crate::transcribe_history::prepare_disconnect(&history, namespace))
    .transpose()?;
  let mut proof_removed = false;
  let disconnect = async {
    let account = load_account_to_disconnect(&state).await?;
    let owner = disconnect_owner(account.as_ref(), cleanup_namespace.clone());
    if let Some(namespace) = &owner {
      crate::local_mcp_settings::erase_account(namespace)?;
    }
    end_link(&state, &sessions, account.as_ref(), || proof_removed = true).await?;
    Ok::<_, String>(owner)
  }
  .await;
  let owner = cleanup_after_disconnect(
    &disconnect,
    cleanup_namespace,
    proof_removed,
    stored_account_namespace_for_cleanup,
  )?;
  if let Err(error) = &disconnect
    && !proof_removed
    && owner.is_none()
  {
    if let Some(guard) = preparation {
      guard.cancel()?;
    }
    return Err(error.clone());
  }
  let transcripts = finish_transcript_cleanup(
    owner,
    async |namespace| crate::transcribe_history::erase_account(&app, namespace).await,
    crate::transcribe_history::erase_left(&app),
  )
  .await;
  // So do the learned dictation fixes kept here, also when the account had
  // expired and its namespace is gone; the server keeps the member's own
  // list.
  let learned = crate::dictation_learned::erase_all();
  // The picture leaves with the account, before any window reads again.
  crate::account_avatar::clear();
  *shared_browser_connection()
    .lock()
    .map_err(with_cause_logged("Desktop connection is unavailable"))? = None;
  notify(&app, AccountNotice::AccountChanged);
  // The Local MCP settings show the signed-in account's sources and token.
  crate::local_mcp_settings::notify_changed(&app);
  // A link already gone still requires cleanup and notification above,
  // but a failed key removal cannot be reported as a successful disconnect.
  if proof_removed && disconnect.is_err() {
    *PENDING_KEYS.lock().await = true;
  }
  disconnect_result(disconnect, LocalAccountFiles::after(&transcripts, &learned))
}

// A retry after an interrupted unlink may have no connection record.
// The pending disk markers then determine whether cleanup is complete.
async fn finish_transcript_cleanup<E>(
  owner: Option<String>,
  erase: impl AsyncFnOnce(String) -> Result<(), E>,
  retry_pending: impl std::future::Future<Output = Result<(), E>>,
) -> Result<(), E> {
  match owner {
    Some(namespace) => erase(namespace).await,
    None => retry_pending.await,
  }
}

fn cleanup_after_disconnect(
  result: &Result<Option<String>, String>,
  prepared: Option<String>,
  proof_removed: bool,
  read: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
  // Once unlink has removed the device proof this link cannot be used.
  // Finish the confirmed cleanup even if a sibling key or readback fails.
  // Recovery may also have ended the link before unlink was reached.
  match result {
    Ok(owner) => Ok(owner.clone()),
    Err(_) if proof_removed || (prepared.is_some() && read()?.is_none()) => {
      Ok(prepared)
    }
    Err(_) => Ok(None),
  }
}

/// Keep the same cleanup owner across recovery and removing the link.
/// Both reads happen under the account lease. No directory enumeration
/// is needed to guess which account was disconnected.
fn disconnect_owner(
  account: Option<&LinkedAccount>,
  stored: Option<String>,
) -> Option<String> {
  account.map(LinkedAccount::local_data_namespace).or(stored)
}

/// The saved account Disconnect ends; one already rejected or without its
/// device key reads as none. The caller holds the account request lease.
async fn load_account_to_disconnect(
  state: &AccountState,
) -> Result<Option<LinkedAccount>, String> {
  match load_account_for_request(state, RecoveryMode::Disconnect).await {
    Ok(account) => Ok(account),
    Err(LoadFailure::Recovery {
      error: RecoveryError::Refused,
      ..
    }) => Ok(None),
    Err(LoadFailure::Unread(error)) if error == crate::device_proof::RECONNECT => {
      Ok(None)
    }
    Err(failure) => Err(failure.into_message()),
  }
}

/// Ends the saved link the way Disconnect does: revokes every live credential
/// generation of `account`, then removes the link and its device key. The
/// caller holds the account request lease.
async fn end_link(
  state: &AccountState,
  sessions: &crate::commands::AppState,
  account: Option<&LinkedAccount>,
  retired: impl FnOnce(),
) -> Result<(), String> {
  // Revocation may succeed even if a later local operation fails.
  retire_filings();
  if let Some(saved) = account {
    let pending = state.lock().await.pending().await?;
    let mut keys = vec![saved.credential.key.clone()];
    keys.extend(pending.map(|pending| pending.successor_key));
    revoke_generations(keys, |key| async move {
      crate::registry::request(
        crate::registry::RegistryRequestAuth {
          api_base_url: &saved.api_base_url,
          credential_key: &key,
          device_key: &saved.device_key,
        },
        serde_json::json!({"type":"revoke"}),
      )
      .await
      .map(|_| ())
    })
    .await?;
  }
  let mut manager = sessions.lock().await;
  manager.set_account_owner(None).await?;
  let mut store = state.lock().await;
  store.clear_link_after_proof(retired).await?;
  drop(store);
  drop(manager);
  Ok(())
}

// Revokes every credential generation that may be live. A rejected key is
// already dead; any other failure keeps local storage so disconnect can retry.
async fn revoke_generations<F, Fut>(keys: Vec<String>, revoke: F) -> Result<(), String>
where
  F: Fn(String) -> Fut,
  Fut: std::future::Future<Output = Result<(), String>>,
{
  for key in keys {
    match revoke(key).await {
      Ok(()) => {}
      Err(error) if error == crate::registry::not_connected() => {}
      Err(error) => return Err(error),
    }
  }
  Ok(())
}

pub const LINK_ALREADY_PENDING: &str =
  "A desktop account connection is already pending";
const LINK_APPROVAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const BRIDGE_PROOF_WINDOW_SECONDS: i64 = 30;

struct BrowserConnection {
  correlation_id: String,
  api_base_url: String,
  web_origin: String,
  port_secret: String,
  // The challenge the approval page received, kept so a signed status names
  // the whole challenge and a page holding a different one cannot match it.
  verifier_hash: String,
  device_jkt: String,
  key: ChallengeKey,
  expires_at: std::time::Duration,
  redemption: LinkRedemption,
  // The approval page URL, kept so a repeated request can show the same
  // challenge again instead of minting a competing one.
  browser_url: String,
}

enum LinkRedemption {
  Waiting {
    verifier: zeroize::Zeroizing<String>,
  },
  Redeeming,
  Connected {
    identity: DesktopAccountIdentity,
  },
  Failed(DesktopLinkFailure),
}

/// What a browser connection asks for. Only a switch may replace an account
/// already linked here, and only once the member confirms it in this app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinkIntent {
  Connect,
  Switch,
}

impl LinkIntent {
  pub(crate) fn parse(value: &str) -> Option<Self> {
    match value {
      "connect" => Some(Self::Connect),
      "switch" => Some(Self::Switch),
      _ => None,
    }
  }
}

/// The key a challenge binds: this device's stored key, or a fresh one for a
/// switch, which stays in memory until the current link has ended.
#[derive(Clone)]
enum ChallengeKey {
  Stored(crate::device_proof::DeviceKey),
  Switch(crate::device_proof::FreshDeviceKey),
  Reconnect(crate::device_proof::FreshDeviceKey, Box<ReconnectTarget>),
}

impl ChallengeKey {
  fn device_key(&self) -> &crate::device_proof::DeviceKey {
    match self {
      Self::Stored(key) => key,
      Self::Switch(fresh) | Self::Reconnect(fresh, _) => fresh.key(),
    }
  }
}

#[derive(Clone)]
pub(crate) struct BrowserConnectionSlot(
  Arc<std::sync::Mutex<Option<BrowserConnection>>>,
);

impl BrowserConnectionSlot {
  pub(crate) fn empty() -> Self {
    Self(Arc::new(std::sync::Mutex::new(None)))
  }

  fn lock(
    &self,
  ) -> std::sync::LockResult<std::sync::MutexGuard<'_, Option<BrowserConnection>>> {
    self.0.lock()
  }
}

pub(crate) fn shared_browser_connection() -> BrowserConnectionSlot {
  static BROWSER_CONNECTION: OnceLock<BrowserConnectionSlot> = OnceLock::new();
  BROWSER_CONNECTION
    .get_or_init(BrowserConnectionSlot::empty)
    .clone()
}

fn monotonic_now() -> std::time::Duration {
  static MONOTONIC_EPOCH: OnceLock<std::time::Instant> = OnceLock::new();
  MONOTONIC_EPOCH
    .get_or_init(std::time::Instant::now)
    .elapsed()
}

fn random_secret() -> Result<String, String> {
  use ring::rand::SecureRandom;
  let mut bytes = [0_u8; 32];
  ring::rand::SystemRandom::new()
    .fill(&mut bytes)
    .map_err(with_cause_logged("Could not start desktop connection"))?;
  Ok(hex::encode(bytes))
}

fn new_browser_connection_with_key(
  api_base_url: &str,
  web_origin: &str,
  key: ChallengeKey,
  now: std::time::Duration,
) -> Result<(BrowserConnection, String), String> {
  use sha2::{Digest, Sha256};
  let api_base_url = crate::config::normalize_self_host_api_base_url(api_base_url)?;
  let web_origin = crate::config::normalize_self_host_web_origin(web_origin)?;
  let verifier = zeroize::Zeroizing::new(random_secret()?);
  let port_secret = random_secret()?;
  let correlation_id = uuid::Uuid::new_v4().to_string();
  let verifier_hash = hex::encode(Sha256::digest(verifier.as_bytes()));
  let mut url =
    reqwest::Url::parse(&format!("{web_origin}/settings/account/connections"))
      .map_err(with_cause_logged("Could not start desktop connection"))?;
  let protocol = policy().link_protocol.to_string();
  let device_jkt = key.device_key().thumbprint()?;
  let params = reqwest::Url::parse_with_params(
    "https://localhost",
    [
      ("correlationId", correlation_id.as_str()),
      ("verifierHash", verifier_hash.as_str()),
      ("portSecret", port_secret.as_str()),
      ("protocol", protocol.as_str()),
      ("deviceJkt", device_jkt.as_str()),
    ],
  )
  .map_err(with_cause_logged("Could not start desktop connection"))?;
  url.set_fragment(Some(&format!(
    "desktop-account?{}",
    params.query().unwrap_or_default()
  )));
  Ok((
    BrowserConnection {
      correlation_id,
      api_base_url,
      web_origin,
      port_secret,
      verifier_hash,
      device_jkt,
      key,
      expires_at: now + LINK_APPROVAL_TIMEOUT,
      redemption: LinkRedemption::Waiting { verifier },
      browser_url: url.to_string(),
    },
    url.to_string(),
  ))
}

pub(crate) struct PreparedBrowserConnection {
  connection: BrowserConnection,
  url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ConnectionStart {
  Started,
  /// A request for the same API and web origin while that attempt still waits
  /// for approval: the existing approval page is shown again.
  Resumed,
  SameOriginPending,
  DifferentOriginPending,
}

/// Read just the owner of the saved link. Its device proof may be missing;
/// never use the old credential to start or redeem this challenge.
#[derive(Clone)]
struct ReconnectTarget {
  current: crate::account_switch::CurrentAccount,
  current_email: String,
  labels: SwitchLabels,
  web_origin: String,
  revision: u64,
}

// A change of display labels is not a change of link.
impl PartialEq for ReconnectTarget {
  fn eq(&self, other: &Self) -> bool {
    self.current == other.current
      && self.current_email == other.current_email
      && self.web_origin == other.web_origin
      && self.revision == other.revision
  }
}
impl Eq for ReconnectTarget {}

#[derive(Clone)]
struct SwitchLabels {
  name: Option<String>,
  organization: Option<String>,
  namespace: String,
}

impl From<&LinkedAccount> for SwitchLabels {
  fn from(saved: &LinkedAccount) -> Self {
    Self {
      name: saved.account.name.clone(),
      organization: saved.account.organization_name.clone(),
      namespace: saved.local_data_namespace(),
    }
  }
}

impl ReconnectTarget {
  fn read(value: &str, revision: u64) -> Result<Self, String> {
    let saved: LinkedAccount = serde_json::from_str(value).map_err(
      crate::logging::json_cause_logged("Desktop account connection is unreadable"),
    )?;
    Ok(Self {
      current: saved.current_account(),
      labels: SwitchLabels::from(&saved),
      current_email: saved.account.email,
      web_origin: saved.web_origin,
      revision,
    })
  }

  async fn stored() -> Result<Option<Self>, String> {
    crate::keychain::get_account_connection()
      .await?
      .map(|value| Self::read(&value, link_revision()))
      .transpose()
  }

  fn same_owner(&self, server: &str, identity: &DesktopAccountIdentity) -> bool {
    self.current.api_base_url == server
      && self.current.user_id == identity.user_id
      && self.current.organization_id == identity.organization_id
  }

  fn prepare(
    self,
    algorithm: crate::device_proof::KeyAlgorithm,
  ) -> Result<PreparedBrowserConnection, String> {
    let api = self.current.api_base_url.clone();
    let web = self.web_origin.clone();
    let key = ChallengeKey::Reconnect(
      crate::device_proof::FreshDeviceKey::generate(algorithm)?,
      Box::new(self),
    );
    let (connection, url) =
      new_browser_connection_with_key(&api, &web, key, monotonic_now())?;
    Ok(PreparedBrowserConnection { connection, url })
  }
}

pub(crate) async fn open_reconnect(app: &tauri::AppHandle) -> Result<(), String> {
  // Each caller holds the account request lease.
  let stored = || async {
    let target = ReconnectTarget::stored()
      .await?
      .ok_or("Desktop connection is unavailable")?;
    if !reconnect_needed() {
      return Err("Desktop connection changed".to_string());
    }
    Ok(target)
  };
  let asked = {
    let _lease = lock_requests().await;
    stored().await?
  };
  let algorithm = link_key_algorithm(&asked.current.api_base_url)
    .await
    .map_err(|error| prepare_failure(app, error))?;
  // The server was asked without the lease, so the link may have changed.
  let prepared = {
    let _lease = lock_requests().await;
    let target = stored().await?;
    if target != asked {
      return Err("Desktop connection changed".into());
    }
    target.prepare(algorithm)?
  };
  open_prepared(app, prepared)
}

pub(crate) async fn prepare_browser_connection(
  api_base_url: &str,
  web_origin: &str,
  intent: LinkIntent,
) -> Result<PreparedBrowserConnection, PrepareError> {
  let api_base_url = crate::config::normalize_self_host_api_base_url(api_base_url)?;
  let web_origin = crate::config::normalize_self_host_web_origin(web_origin)?;
  let algorithm = link_key_algorithm(&api_base_url).await?;
  let _lease = lock_requests().await;
  let has_link = crate::keychain::get_account_connection().await?.is_some();
  // With nothing linked there is nothing to switch from, so a switch is an
  // ordinary connection.
  let held = BrowserConnection::held_key(
    shared_browser_connection()
      .lock()
      .map_err(with_cause_logged("Desktop connection is unavailable"))?
      .as_ref(),
    monotonic_now(),
  )
  // A linked key is never replaced, so it needs no such protection.
  .filter(|_| !has_link);
  let key = match intent {
    LinkIntent::Switch if has_link => {
      ChallengeKey::Switch(crate::device_proof::FreshDeviceKey::generate(algorithm)?)
    }
    LinkIntent::Switch | LinkIntent::Connect => ChallengeKey::Stored(match held {
      // The key belongs to that request, so a server that wants another kind
      // has to wait for it.
      Some(key) if key.algorithm() != Some(algorithm) => {
        return Err(LINK_ALREADY_PENDING.into());
      }
      Some(key) => key,
      None => crate::device_proof::prepare(has_link, algorithm).await?,
    }),
  };
  let (connection, url) =
    new_browser_connection_with_key(&api_base_url, &web_origin, key, monotonic_now())?;
  Ok(PreparedBrowserConnection { connection, url })
}

fn reserve_browser_connection(
  pending: &mut Option<BrowserConnection>,
  connection: BrowserConnection,
  now: std::time::Duration,
) -> ConnectionStart {
  if let Some(current) = pending.as_ref()
    && current.is_open(now)
  {
    if current.api_base_url != connection.api_base_url {
      return ConnectionStart::DifferentOriginPending;
    }
    return if current.web_origin == connection.web_origin
      && matches!(current.redemption, LinkRedemption::Waiting { .. })
    {
      ConnectionStart::Resumed
    } else {
      ConnectionStart::SameOriginPending
    };
  }
  *pending = Some(connection);
  ConnectionStart::Started
}

impl PreparedBrowserConnection {
  pub(crate) fn open(self, app: &tauri::AppHandle) -> Result<ConnectionStart, String> {
    use tauri_plugin_opener::OpenerExt;
    let slot = shared_browser_connection();
    let mut pending = slot
      .lock()
      .map_err(with_cause_logged("Desktop connection is unavailable"))?;
    match reserve_browser_connection(&mut pending, self.connection, monotonic_now()) {
      ConnectionStart::Started => {}
      ConnectionStart::Resumed => {
        let url = pending
          .as_ref()
          .map(|current| current.browser_url.clone())
          .ok_or("Desktop connection is unavailable")?;
        drop(pending);
        app
          .opener()
          .open_url(url, None::<&str>)
          // The opener's message can repeat the URL, which carries the port secret.
          .map_err(|_url_bearing| "Could not open desktop connection")?;
        return Ok(ConnectionStart::Resumed);
      }
      outcome @ (ConnectionStart::SameOriginPending
      | ConnectionStart::DifferentOriginPending) => return Ok(outcome),
    }
    // The reservation stays locked while the browser opens, so a failed
    // open is withdrawn before another caller can observe it.
    let opened = app.opener().open_url(self.url, None::<&str>).is_ok();
    if !opened {
      *pending = None;
    }
    drop(pending);
    if opened {
      Ok(ConnectionStart::Started)
    } else {
      Err("Could not open desktop connection".into())
    }
  }
}

pub async fn open_browser_connection(
  app: &tauri::AppHandle,
  api_base_url: &str,
  web_origin: &str,
  intent: LinkIntent,
) -> Result<(), String> {
  let prepared = prepare_browser_connection(api_base_url, web_origin, intent)
    .await
    .map_err(|error| prepare_failure(app, error))?;
  open_prepared(app, prepared)
}

fn open_prepared(
  app: &tauri::AppHandle,
  prepared: PreparedBrowserConnection,
) -> Result<(), String> {
  match prepared.open(app)? {
    ConnectionStart::Started | ConnectionStart::Resumed => Ok(()),
    ConnectionStart::SameOriginPending => Err(LINK_ALREADY_PENDING.into()),
    ConnectionStart::DifferentOriginPending => {
      Err(crate::i18n::t("dialog.handoffAccountMismatch").into())
    }
  }
}

fn valid_bridge_proof(
  connection: &BrowserConnection,
  timestamp: &str,
  proof: &str,
  method: &str,
  uri: &str,
  now: i64,
) -> bool {
  let Ok(seconds) = timestamp.parse::<i64>() else {
    return false;
  };
  if now.abs_diff(seconds) > BRIDGE_PROOF_WINDOW_SECONDS.unsigned_abs() {
    return false;
  }
  let Ok(signature) = hex::decode(proof) else {
    return false;
  };
  let key =
    ring::hmac::Key::new(ring::hmac::HMAC_SHA256, connection.port_secret.as_bytes());
  ring::hmac::verify(
    &key,
    format!("{timestamp}\n{method}\n{uri}").as_bytes(),
    &signature,
  )
  .is_ok()
}

pub(crate) fn authorize_bridge_request_in(
  slot: &BrowserConnectionSlot,
  origin: Option<&str>,
  timestamp: Option<&str>,
  proof: Option<&str>,
  method: &str,
  uri: &str,
) -> bool {
  let (Some(origin), Some(timestamp), Some(proof)) = (origin, timestamp, proof) else {
    return false;
  };
  let Ok(pending) = slot.lock() else {
    return false;
  };
  let Some(connection) = pending.as_ref() else {
    return false;
  };
  connection.web_origin == origin
    && monotonic_now() < connection.expires_at
    && method == "GET"
    && valid_bridge_proof(
      connection,
      timestamp,
      proof,
      method,
      uri,
      chrono::Utc::now().timestamp(),
    )
}

/// Why a link could not be prepared.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PrepareError {
  /// The server is too old to name the key a new link takes.
  ServerOutdated,
  Other(String),
}

impl std::fmt::Display for PrepareError {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.write_str(match self {
      Self::ServerOutdated => crate::i18n::t("dialog.linkServerOutdated"),
      Self::Other(message) => message,
    })
  }
}

impl From<String> for PrepareError {
  fn from(message: String) -> Self {
    Self::Other(message)
  }
}

impl From<&str> for PrepareError {
  fn from(message: &str) -> Self {
    Self::Other(message.into())
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkOptions {
  key_algorithm: String,
}

/// Asks the server which key a new link takes, before that key is made.
pub(crate) async fn link_key_algorithm(
  api_base_url: &str,
) -> Result<crate::device_proof::KeyAlgorithm, PrepareError> {
  let response =
    crate::http_client::DesktopHttpClient::new(crate::http_client::HttpClientOptions {
      redirect: reqwest::redirect::Policy::none(),
      timeout: Some(std::time::Duration::from_secs(20)),
    })
    .map_err(with_cause_logged("Desktop connection is unavailable"))?
    .get(format!("{api_base_url}/v1/desktop-registry/link-options"))
    .send()
    .await
    .map_err(with_cause_logged("Desktop connection is unavailable"))?;
  if response.status() == reqwest::StatusCode::NOT_FOUND {
    return Err(PrepareError::ServerOutdated);
  }
  if !response.status().is_success() {
    return Err("Desktop connection is unavailable".into());
  }
  let body = response
    .bytes()
    .await
    .map_err(with_cause_logged("Desktop connection is unavailable"))?;
  let Ok(options) = serde_json::from_slice::<LinkOptions>(&body) else {
    return Err(PrepareError::ServerOutdated);
  };
  serde_json::from_value(options.key_algorithm.into())
    .map_err(crate::logging::json_cause_logged("Update stella desktop"))
    .map_err(PrepareError::Other)
}

/// Whether a proxy refused the request before the server read it, which a
/// header over the proxy's limit causes. The server itself answers in JSON.
fn refused_by_proxy(response: &reqwest::Response) -> bool {
  matches!(
    response.status(),
    reqwest::StatusCode::BAD_REQUEST
      | reqwest::StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE
  ) && !response
    .headers()
    .get(reqwest::header::CONTENT_TYPE)
    .and_then(|value| value.to_str().ok())
    .is_some_and(|value| value.starts_with("application/json"))
}

/// Names the cause and the next step in the app's own window; the page that
/// started the link only learns that it failed.
fn show_link_failure(app: &tauri::AppHandle, message: String) {
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    if let Err(error) = crate::deep_link::show_connection_confirmation(
      &app,
      crate::deep_link::ConnectionConfirmation::LinkFailed(&message),
    )
    .await
    {
      tracing::warn!(error = %error, "desktop connection notice was not shown");
    }
  });
}

/// Shows the refusals that only the server's operator can resolve.
fn prepare_failure(app: &tauri::AppHandle, error: PrepareError) -> String {
  let message = error.to_string();
  if error == PrepareError::ServerOutdated {
    show_link_failure(app, message.clone());
  }
  message
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RedeemLinkRequest<'a> {
  correlation_id: &'a str,
  verifier: &'a str,
  expected_user_id: &'a str,
  expected_organization_id: &'a str,
  device_jkt: &'a str,
}

struct RedeemRequestOptions<'a> {
  client: &'a crate::http_client::DesktopHttpClient,
  api_base_url: &'a str,
  device_key: &'a crate::device_proof::DeviceKey,
  body: RedeemLinkRequest<'a>,
  bearer: Option<&'a str>,
}

fn redemption_request(
  options: RedeemRequestOptions<'_>,
) -> Result<crate::http_client::DeviceProofRequest, String> {
  let builder = options
    .client
    .post(format!(
      "{}/v1/desktop-registry/redeem-link",
      options.api_base_url
    ))
    .header(ACCOUNT_PROTOCOL_HEADER, policy().link_protocol.to_string())
    .json(&options.body)
    .timeout(std::time::Duration::from_secs(20));
  crate::http_client::device_proof_request(
    builder,
    options.device_key,
    options.bearer,
    Some(options.body.correlation_id),
  )
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", deny_unknown_fields)]
enum RedeemedLink {
  Connected {
    identity: DesktopAccountIdentity,
  },
  Credential {
    account: LinkedAccountSnapshot,
    #[serde(rename = "organizationName")]
    organization_name: String,
    key: String,
    #[serde(rename = "expiresAt")]
    expires_at: String,
  },
}

/// What the approving page reads over the bridge: still waiting, linked, or
/// ended with the reason the page names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ConnectionStatus {
  Pending,
  Connected,
  Failed { reason: DesktopLinkFailure },
}

impl ConnectionStatus {
  const UNAVAILABLE: Self = Self::Failed {
    reason: DesktopLinkFailure::Unavailable,
  };

  /// The status line a signed reply covers: `pending`, `connected`, or
  /// `failed:<reason>`, so a page never reads an unsigned reason.
  fn signed(self) -> String {
    match self {
      Self::Pending => "pending".into(),
      Self::Connected => "connected".into(),
      Self::Failed { reason } => format!("failed:{}", reason.as_str()),
    }
  }
}

async fn browser_connection_status_in(
  slot: &BrowserConnectionSlot,
  state: &AccountState,
  correlation_id: &str,
) -> ConnectionStatus {
  let expected = {
    let Ok(pending) = slot.lock() else {
      return ConnectionStatus::UNAVAILABLE;
    };
    let Some(connection) = pending.as_ref() else {
      return ConnectionStatus::UNAVAILABLE;
    };
    if connection.correlation_id != correlation_id
      || monotonic_now() >= connection.expires_at
    {
      return ConnectionStatus::UNAVAILABLE;
    }
    match &connection.redemption {
      LinkRedemption::Waiting { .. } | LinkRedemption::Redeeming => {
        return ConnectionStatus::Pending;
      }
      LinkRedemption::Failed(reason) => {
        return ConnectionStatus::Failed { reason: *reason };
      }
      LinkRedemption::Connected { identity } => {
        (connection.api_base_url.clone(), identity.clone())
      }
    }
  };
  match current(state).await {
    Ok(Some(account))
      if account.api_base_url == expected.0
        && account.identity.user_id == expected.1.user_id
        && account.identity.organization_id == expected.1.organization_id =>
    {
      ConnectionStatus::Connected
    }
    Ok(_) | Err(_) => ConnectionStatus::UNAVAILABLE,
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedConnectionStatus {
  correlation_id: String,
  #[serde(flatten)]
  status: ConnectionStatus,
  timestamp: String,
  proof: String,
}

/// Signs `correlationId\nverifierHash\ndeviceJkt\nstatus\ntimestamp` with
/// the port secret, `status` being [`ConnectionStatus::signed`]. The page may
/// approve on its own only after a fresh `pending` status verifies against
/// the challenge it holds, so the signature covers every challenge field a
/// grant binds, not only the correlation.
fn connection_status_proof(
  connection: &BrowserConnection,
  status: &str,
  timestamp: &str,
) -> String {
  let key =
    ring::hmac::Key::new(ring::hmac::HMAC_SHA256, connection.port_secret.as_bytes());
  let message = format!(
    "{}\n{}\n{}\n{status}\n{timestamp}",
    connection.correlation_id, connection.verifier_hash, connection.device_jkt
  );
  hex::encode(ring::hmac::sign(&key, message.as_bytes()).as_ref())
}

pub(crate) async fn signed_browser_connection_status_in(
  slot: &BrowserConnectionSlot,
  state: &AccountState,
  correlation_id: &str,
) -> Result<SignedConnectionStatus, String> {
  let status = browser_connection_status_in(slot, state, correlation_id).await;
  let now = monotonic_now();
  let timestamp = chrono::Utc::now().timestamp().to_string();
  let proof = slot
    .lock()
    .map_err(with_cause_logged("Desktop connection is unavailable"))?
    .as_ref()
    .filter(|connection| {
      connection.correlation_id == correlation_id && now < connection.expires_at
    })
    .map(|connection| connection_status_proof(connection, &status.signed(), &timestamp))
    .ok_or("Desktop connection is unavailable")?;
  Ok(SignedConnectionStatus {
    correlation_id: correlation_id.to_string(),
    status,
    timestamp,
    proof,
  })
}

#[cfg(test)]
pub(crate) struct BridgeProofFixture {
  pub correlation_id: String,
  pub port_secret: String,
  pub verifier_hash: String,
  pub device_jkt: String,
  pub slot: BrowserConnectionSlot,
}

#[cfg(test)]
pub(crate) fn bridge_proof_fixture() -> BridgeProofFixture {
  let (connection, _) = new_browser_connection_with_key(
    "https://api.stll.app",
    "http://localhost:3000",
    ChallengeKey::Stored(crate::device_proof::DeviceKey::fixture()),
    monotonic_now(),
  )
  .unwrap();
  let correlation_id = connection.correlation_id.clone();
  let port_secret = connection.port_secret.clone();
  let verifier_hash = connection.verifier_hash.clone();
  let device_jkt = connection.device_jkt.clone();
  BridgeProofFixture {
    correlation_id,
    port_secret,
    verifier_hash,
    device_jkt,
    slot: BrowserConnectionSlot(Arc::new(std::sync::Mutex::new(Some(connection)))),
  }
}

struct PendingRedemption {
  key: ChallengeKey,
  correlation_id: String,
  api_base_url: String,
  web_origin: String,
  verifier: zeroize::Zeroizing<String>,
}

impl BrowserConnection {
  /// Whether this request still waits for approval or redeems; a later one
  /// cannot replace it until then.
  fn is_open(&self, now: std::time::Duration) -> bool {
    now < self.expires_at
      && matches!(
        self.redemption,
        LinkRedemption::Waiting { .. } | LinkRedemption::Redeeming
      )
  }

  /// The stored device key an open request will link with. Until it ends, no
  /// other request may replace that key. A redemption can outlast the approval
  /// deadline: it waits for the server and for the member's answer.
  fn held_key(
    pending: Option<&Self>,
    now: std::time::Duration,
  ) -> Option<crate::device_proof::DeviceKey> {
    let holds = |connection: &&Self| {
      connection.is_open(now)
        || matches!(connection.redemption, LinkRedemption::Redeeming)
    };
    match pending.filter(holds)?.key {
      ChallengeKey::Stored(ref key) => Some(key.clone()),
      ChallengeKey::Switch(_) | ChallengeKey::Reconnect(..) => None,
    }
  }

  fn claim(
    &mut self,
    correlation_id: &str,
    now: std::time::Duration,
  ) -> Result<PendingRedemption, String> {
    if self.correlation_id != correlation_id
      || now >= self.expires_at
      || !matches!(self.redemption, LinkRedemption::Waiting { .. })
    {
      return Err("Desktop connection is unavailable".into());
    }
    let LinkRedemption::Waiting { verifier } =
      std::mem::replace(&mut self.redemption, LinkRedemption::Redeeming)
    else {
      unreachable!("only a waiting connection can be claimed");
    };
    Ok(PendingRedemption {
      key: self.key.clone(),
      correlation_id: self.correlation_id.clone(),
      api_base_url: self.api_base_url.clone(),
      web_origin: self.web_origin.clone(),
      verifier,
    })
  }
}

pub async fn complete_browser_connection(
  app: &tauri::AppHandle,
  correlation_id: &str,
  expected_identity: DesktopAccountIdentity,
) -> Result<(), LinkError> {
  let slot = shared_browser_connection();
  let pending = {
    let mut connection = slot
      .lock()
      .map_err(with_cause_logged("Desktop connection is unavailable"))?;
    connection
      .as_mut()
      .ok_or("Desktop connection is unavailable")?
      .claim(correlation_id, monotonic_now())?
  };
  let result = redeem_browser_connection(app, pending, expected_identity.clone()).await;
  if let Ok(mut pending) = slot.lock()
    && let Some(connection) = pending.as_mut()
    && connection.correlation_id == correlation_id
  {
    connection.redemption = match &result {
      Ok(()) => LinkRedemption::Connected {
        identity: expected_identity,
      },
      Err(error) => LinkRedemption::Failed(error.reason),
    };
  }
  result
}

impl LinkedAccount {
  fn current_account(&self) -> crate::account_switch::CurrentAccount {
    crate::account_switch::CurrentAccount {
      api_base_url: self.api_base_url.clone(),
      user_id: self.identity.user_id.clone(),
      organization_id: self.identity.organization_id.clone(),
    }
  }
}

/// Whether the saved account is still the one a switch confirmation named.
/// A rotated credential is the same account; another user, organization or
/// server, or no account at all, is not.
fn is_current_account(
  saved: Option<&LinkedAccount>,
  expected: &crate::account_switch::CurrentAccount,
) -> bool {
  saved.is_some_and(|saved| saved.current_account() == *expected)
}

/// How a redemption treats the account already linked here.
enum Redemption<'a> {
  /// The approved account is the one linked here: nothing to redeem.
  AlreadyLinked,
  /// Redeem with the stored key, presenting the current credential if any.
  Connect,
  /// A switch that found nothing linked: its key becomes the device key.
  Fresh(&'a crate::device_proof::FreshDeviceKey),
  /// A switch that replaces the linked account once the member confirms.
  Replace {
    fresh: &'a crate::device_proof::FreshDeviceKey,
    current: crate::account_switch::CurrentAccount,
    current_email: String,
    labels: SwitchLabels,
  },
}

fn plan_redemption<'a>(
  key: &'a ChallengeKey,
  saved: Option<&LinkedAccount>,
  api_base_url: &str,
  expected_identity: &DesktopAccountIdentity,
) -> Result<Redemption<'a>, LinkError> {
  let linked_elsewhere = saved.is_some_and(|saved| {
    saved.api_base_url != api_base_url
      || saved.identity.user_id != expected_identity.user_id
      || saved.identity.organization_id != expected_identity.organization_id
  });
  match key {
    ChallengeKey::Stored(_) if linked_elsewhere => Err(LinkError::account_conflict()),
    ChallengeKey::Stored(_) => Ok(Redemption::Connect),
    ChallengeKey::Reconnect(fresh, target) => Ok(Redemption::Replace {
      fresh,
      current: target.current.clone(),
      current_email: target.current_email.clone(),
      labels: target.labels.clone(),
    }),
    ChallengeKey::Switch(fresh) => Ok(match saved {
      None => Redemption::Fresh(fresh),
      Some(_) if !linked_elsewhere => Redemption::AlreadyLinked,
      Some(saved) => Redemption::Replace {
        fresh,
        current: saved.current_account(),
        current_email: saved.account.email.clone(),
        labels: SwitchLabels::from(saved),
      },
    }),
  }
}

async fn redeem_browser_connection(
  app: &tauri::AppHandle,
  pending: PendingRedemption,
  expected_identity: DesktopAccountIdentity,
) -> Result<(), LinkError> {
  use tauri::Manager;
  let PendingRedemption {
    key,
    api_base_url,
    web_origin,
    verifier,
    correlation_id,
  } = pending;
  let state = app.state::<AccountState>();
  let (saved, reconnect) = match &key {
    ChallengeKey::Reconnect(_, target) => (None, Some(target.as_ref())),
    _ => (foreground_account(&state).await?, None),
  };
  let plan =
    plan_redemption(&key, saved.as_deref(), &api_base_url, &expected_identity)?;
  if matches!(plan, Redemption::AlreadyLinked) {
    drop(saved);
    return Ok(());
  }
  // Only a connection presents the current credential. A switch redeems with
  // its own key, and `saved` is dropped before the member is asked, so ending
  // the current link can take the request lease again.
  let bearer = match plan {
    Redemption::Connect => saved
      .as_ref()
      .map(|account| account.credential.key.as_str()),
    Redemption::AlreadyLinked | Redemption::Fresh(_) | Redemption::Replace { .. } => {
      None
    }
  };
  let device_key = key.device_key();
  let client =
    crate::http_client::DesktopHttpClient::new(crate::http_client::HttpClientOptions {
      redirect: reqwest::redirect::Policy::none(),
      timeout: None,
    })
    .map_err(with_cause_logged("Desktop connection is unavailable"))?;
  let device_jkt = device_key.thumbprint()?;
  let redeem_request = redemption_request(RedeemRequestOptions {
    client: &client,
    api_base_url: &api_base_url,
    device_key,
    body: RedeemLinkRequest {
      correlation_id: &correlation_id,
      verifier: &verifier,
      expected_user_id: &expected_identity.user_id,
      expected_organization_id: &expected_identity.organization_id,
      device_jkt: &device_jkt,
    },
    bearer,
  })?;
  let response = redeem_request
    .send()
    .await
    .map_err(with_cause_logged("Desktop connection is unavailable"))?;
  drop(verifier);
  if response.status() == reqwest::StatusCode::UPGRADE_REQUIRED {
    return Err(LinkError::new(
      DesktopLinkFailure::UpdateRequired,
      "Update stella desktop",
    ));
  }
  if refused_by_proxy(&response) {
    show_link_failure(app, crate::i18n::t("dialog.linkProxyRefused").into());
    return Err("A proxy refused the desktop connection".into());
  }
  if !response.status().is_success() {
    return Err("Desktop connection was not accepted".into());
  }
  let redeemed = response
    .json::<RedeemedLink>()
    .await
    .map_err(with_cause_logged("Desktop connection is unavailable"))?;
  let (account, organization_name, request) = match redeemed {
    RedeemedLink::Connected { identity } => {
      let Some(current) = current(&state).await? else {
        return Err("Desktop connection is unavailable".into());
      };
      if identity.user_id != expected_identity.user_id
        || identity.organization_id != expected_identity.organization_id
        || current.identity.user_id != identity.user_id
        || current.identity.organization_id != identity.organization_id
        || current.api_base_url != api_base_url
        || bearer.is_none_or(|bearer| bearer != current.credential.key)
      {
        return Err("Desktop connection does not match".into());
      }
      return Ok(());
    }
    RedeemedLink::Credential {
      account,
      organization_name,
      key,
      expires_at,
    } => {
      if !is_valid_linked_account(&account) {
        return Err("Desktop connection is unavailable".into());
      }
      (
        account,
        organization_name,
        LinkAccountRequest {
          api_base_url: api_base_url.clone(),
          credential: DesktopAccountCredential { key, expires_at },
        },
      )
    }
  };
  drop(saved);
  let issued = IssuedCredential {
    app,
    device_key,
    web_origin: &web_origin,
    expected_identity: &expected_identity,
    request,
  };
  let adopt = match plan {
    Redemption::Replace {
      fresh,
      current,
      current_email,
      labels,
    } => {
      return crate::account_switch::switch_account(
        &AccountSwitch {
          issued: &issued,
          fresh,
          reconnect,
        },
        &crate::account_switch::SWITCH_GATE,
        &crate::account_switch::SwitchOffer {
          current: &current,
          current_email: &current_email,
          current_name: labels.name.as_deref(),
          current_organization: labels.organization.as_deref(),
          namespace: &labels.namespace,
          name: account.name.as_deref(),
          email: &account.email,
          organization_name: &organization_name,
        },
      )
      .await;
    }
    Redemption::Connect => None,
    Redemption::Fresh(fresh) => Some(fresh),
    Redemption::AlreadyLinked => {
      unreachable!("an account already linked returns before redemption")
    }
  };
  let approved = crate::deep_link::show_connection_confirmation(
    app,
    crate::deep_link::ConnectionConfirmation::Account {
      email: &account.email,
      organization_name: &organization_name,
    },
  )
  .await;
  match approved {
    Ok(true) => {}
    Ok(false) => {
      issued.revoke().await?;
      return Err(LinkError::new(
        DesktopLinkFailure::Declined,
        "Desktop account connection was not approved",
      ));
    }
    Err(error) => {
      issued.revoke().await?;
      return Err(error.into());
    }
  }
  if let Some(fresh) = adopt {
    // Nothing is linked, so no link ends: the switch key simply becomes the
    // device key the new link is saved with.
    let lease = lock_requests().await;
    let adopted = fresh.adopt().await;
    drop(lease);
    if let Err(error) = adopted {
      issued.revoke().await?;
      return Err(error.into());
    }
  }
  issued.link().await
}

/// A credential the API issued for a browser link and this app has not saved.
struct IssuedCredential<'a> {
  app: &'a tauri::AppHandle,
  device_key: &'a crate::device_proof::DeviceKey,
  web_origin: &'a str,
  expected_identity: &'a DesktopAccountIdentity,
  request: LinkAccountRequest,
}

impl IssuedCredential<'_> {
  async fn revoke(&self) -> Result<(), String> {
    crate::registry::request(
      crate::registry::RegistryRequestAuth {
        api_base_url: &self.request.api_base_url,
        credential_key: &self.request.credential.key,
        device_key: self.device_key,
      },
      serde_json::json!({"type":"revoke"}),
    )
    .await
    .map(|_| ())
  }

  /// Saves the credential as this app's account. A credential that cannot be
  /// saved is revoked, so none stays live without a desktop holding it.
  async fn link(&self) -> Result<(), LinkError> {
    use tauri::Manager;
    if let Err(error) = link(
      &self.app.state::<AccountState>(),
      &self.app.state::<crate::commands::AppState>(),
      self.request.clone(),
      self.web_origin,
      self.expected_identity,
    )
    .await
    {
      self.revoke().await?;
      return Err(error);
    }
    notify(self.app, AccountNotice::AccountChanged);
    // Approved in the browser, which still covers the app: setup goes on
    // where the person started it.
    crate::onboarding::raise_if_open(self.app);
    Ok(())
  }
}

struct AccountSwitch<'a> {
  issued: &'a IssuedCredential<'a>,
  reconnect: Option<&'a ReconnectTarget>,
  fresh: &'a crate::device_proof::FreshDeviceKey,
}

impl crate::account_switch::SwitchHost for AccountSwitch<'_> {
  async fn confirm(
    &self,
    offer: &crate::account_switch::SwitchOffer<'_>,
  ) -> Result<bool, String> {
    use crate::deep_link::ConnectionConfirmation;
    let confirmation = if self.reconnect.is_some_and(|target| {
      target.same_owner(
        &self.issued.request.api_base_url,
        self.issued.expected_identity,
      )
    }) {
      ConnectionConfirmation::Account {
        email: offer.email,
        organization_name: offer.organization_name,
      }
    } else {
      ConnectionConfirmation::Switch {
        current_email: offer.current_email,
        current_name: offer.current_name,
        current_organization: offer.current_organization,
        name: offer.name,
        days: crate::transcribe_history::switch_retention(
          self.issued.app,
          offer.namespace,
        )
        .await,
        email: offer.email,
        organization_name: offer.organization_name,
      }
    };
    crate::deep_link::show_connection_confirmation(self.issued.app, confirmation).await
  }

  async fn end_current_link(
    &self,
    _confirmed: crate::account_switch::SwitchConfirmed,
    expected: &crate::account_switch::CurrentAccount,
  ) -> Result<(), crate::account_switch::EndCurrentLink> {
    use crate::account_switch::EndCurrentLink;
    use tauri::Manager;
    let state = self.issued.app.state::<AccountState>();
    let sessions = self.issued.app.state::<crate::commands::AppState>();
    // The check and the revocation share one lease, so no other link can land
    // between them.
    let _lease = lock_requests().await;
    if let Some(target) = self.reconnect
      && (!reconnect_needed()
        || ReconnectTarget::stored()
          .await
          .map_err(EndCurrentLink::Failed)?
          .as_ref()
          != Some(target))
    {
      return Err(EndCurrentLink::Changed);
    }
    // A previous failed Disconnect may have staged a marker while this
    // account remained linked. Resolve it before the saved owner changes.
    crate::transcribe_history::resume_disconnect().map_err(EndCurrentLink::Failed)?;
    let account = load_account_to_disconnect(&state)
      .await
      .map_err(EndCurrentLink::Failed)?;
    // A reconnect has already checked the stored owner under this lease.
    // Missing device proof leaves no usable credential to revoke.
    if (self.reconnect.is_none() || account.is_some())
      && !is_current_account(account.as_ref(), expected)
    {
      return Err(EndCurrentLink::Changed);
    }
    end_link(&state, &sessions, account.as_ref(), || {})
      .await
      .map_err(EndCurrentLink::Failed)?;
    self.fresh.adopt().await.map_err(EndCurrentLink::Failed)
  }

  async fn link_new(&self) -> Result<(), LinkError> {
    self.issued.link().await
  }

  async fn revoke_new(&self) -> Result<(), String> {
    self.issued.revoke().await
  }
}

#[cfg(test)]
fn new_browser_connection(
  api_base_url: &str,
  web_origin: &str,
) -> Result<(BrowserConnection, String), String> {
  new_browser_connection_with_key(
    api_base_url,
    web_origin,
    ChallengeKey::Stored(crate::device_proof::DeviceKey::fixture()),
    std::time::Duration::ZERO,
  )
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn display_identity_is_only_for_the_transcribe_window() {
    assert!(display_identity_allowed(
      crate::transcribe_recording::TRANSCRIBE_WINDOW_LABEL
    ));
    for label in [
      "main",
      crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
      "activity",
      "",
    ] {
      assert!(!display_identity_allowed(label), "{label}");
    }
  }

  /// A window granted a command that then refuses it could only fail, so both
  /// lists name the same windows.
  #[test]
  fn the_windows_granted_an_account_command_are_the_ones_it_answers() {
    const LABELS: [&str; 5] = [
      "main",
      crate::clipboard_window::CLIPBOARD_WINDOW_LABEL,
      crate::transcribe_recording::TRANSCRIBE_WINDOW_LABEL,
      crate::onboarding::ONBOARDING_WINDOW_LABEL,
      "activity",
    ];
    let capabilities: Vec<serde_json::Value> =
      std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities"))
        .unwrap()
        .map(|entry| {
          serde_json::from_slice(&std::fs::read(entry.unwrap().path()).unwrap())
            .unwrap()
        })
        .collect();
    let granted = |permission: &str| -> std::collections::BTreeSet<&str> {
      capabilities
        .iter()
        .filter(|capability| {
          capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|granted| granted == permission)
        })
        .flat_map(|capability| capability["windows"].as_array().unwrap())
        .map(|window| window.as_str().unwrap())
        .collect()
    };
    let answered = |allowed: fn(&str) -> bool| -> std::collections::BTreeSet<&str> {
      LABELS.into_iter().filter(|label| allowed(label)).collect()
    };
    for (permission, allowed) in [
      (
        "allow-account-get-state",
        account_commands_allowed as fn(&str) -> bool,
      ),
      ("allow-account-disconnect", account_commands_allowed),
      ("allow-account-erase-left-files", account_commands_allowed),
      (
        "allow-account-get-display-identity",
        display_identity_allowed,
      ),
      (
        "allow-onboarding-get-account",
        crate::onboarding::account_allowed,
      ),
    ] {
      assert_eq!(granted(permission), answered(allowed), "{permission}");
    }
  }

  #[test]
  fn display_name_is_the_trimmed_name_or_the_email() {
    let email = || "member@example.test".to_owned();
    assert_eq!(
      display_name(Some("  Example Member ".into()), email()),
      "Example Member"
    );
    assert_eq!(
      display_name(Some("   ".into()), email()),
      "member@example.test"
    );
    assert_eq!(display_name(None, email()), "member@example.test");
  }

  #[test]
  fn initial_and_linked_redemptions_bind_the_grant_nonce_to_the_device_key() {
    let client = crate::http_client::DesktopHttpClient::new(
      crate::http_client::HttpClientOptions::default(),
    )
    .unwrap();
    let key = crate::device_proof::DeviceKey::fixture();
    let jkt = key.thumbprint().unwrap();
    for bearer in [None, Some("stella_dr_account")] {
      let request = redemption_request(RedeemRequestOptions {
        client: &client,
        api_base_url: "https://api.example.test",
        device_key: &key,
        body: RedeemLinkRequest {
          correlation_id: "correlation",
          verifier: "verifier",
          expected_user_id: "user_fixture",
          expected_organization_id: "org_fixture",
          device_jkt: &jkt,
        },
        bearer,
      })
      .unwrap()
      .build();
      crate::device_proof::tests::verify_request(
        &request,
        &jkt,
        bearer,
        Some("correlation"),
      );
      assert_eq!(
        request.headers()[ACCOUNT_PROTOCOL_HEADER].to_str().unwrap(),
        policy().link_protocol.to_string()
      );
      assert_eq!(request.url().path(), "/v1/desktop-registry/redeem-link");
      let body: serde_json::Value =
        serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
      assert_eq!(
        body,
        serde_json::json!({"correlationId":"correlation", "verifier":"verifier", "expectedUserId":"user_fixture", "expectedOrganizationId":"org_fixture", "deviceJkt":jkt})
      );
    }
  }

  #[test]
  fn an_unexpired_connection_cannot_be_replaced() {
    let (connection, original_url) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let original_id = connection.correlation_id.clone();
    let expires_at = connection.expires_at;
    let now = expires_at - LINK_APPROVAL_TIMEOUT;
    let mut pending = Some(connection);
    let (replacement, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    assert_eq!(
      reserve_browser_connection(&mut pending, replacement, now),
      ConnectionStart::Resumed,
      "a repeated request shows the waiting approval page again"
    );
    assert_eq!(pending.as_ref().unwrap().correlation_id, original_id);
    assert_eq!(pending.as_ref().unwrap().browser_url, original_url);
    let (other_web, _) =
      new_browser_connection("https://api.stll.app", "https://web.example.test")
        .unwrap();
    assert_eq!(
      reserve_browser_connection(&mut pending, other_web, now),
      ConnectionStart::SameOriginPending,
      "another web origin never receives the waiting challenge"
    );
    assert_eq!(pending.as_ref().unwrap().correlation_id, original_id);
    pending.as_mut().unwrap().redemption = LinkRedemption::Redeeming;
    let (while_redeeming, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    assert_eq!(
      reserve_browser_connection(&mut pending, while_redeeming, now),
      ConnectionStart::SameOriginPending,
      "a redemption in flight is not shown again"
    );
    assert_eq!(pending.as_ref().unwrap().correlation_id, original_id);
    let (other_server, _) =
      new_browser_connection("https://other.example.test", "https://web.example.test")
        .unwrap();
    assert_eq!(
      reserve_browser_connection(&mut pending, other_server, now),
      ConnectionStart::DifferentOriginPending,
      "a pending connection for another API cannot count as the requested link"
    );
    assert_eq!(pending.as_ref().unwrap().correlation_id, original_id);
    let (replacement, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let replacement_id = replacement.correlation_id.clone();
    assert_eq!(
      reserve_browser_connection(&mut pending, replacement, expires_at),
      ConnectionStart::Started
    );
    assert_eq!(pending.unwrap().correlation_id, replacement_id);
  }

  #[test]
  fn a_finished_connection_allows_a_fresh_grant() {
    for status in [
      LinkRedemption::Failed(DesktopLinkFailure::AccountConflict),
      LinkRedemption::Connected {
        identity: fixture("stella_dr_fixture", 60).identity,
      },
    ] {
      let (mut connection, _) =
        new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
      connection.redemption = status;
      let mut pending = Some(connection);
      let (replacement, _) =
        new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
      let replacement_id = replacement.correlation_id.clone();
      assert_eq!(
        reserve_browser_connection(
          &mut pending,
          replacement,
          std::time::Duration::ZERO
        ),
        ConnectionStart::Started
      );
      assert_eq!(pending.unwrap().correlation_id, replacement_id);
    }
  }

  #[test]
  fn browser_connection_keeps_the_verifier_in_native_memory() {
    use sha2::{Digest, Sha256};
    let (connection, url) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let LinkRedemption::Waiting { verifier } = &connection.redemption else {
      panic!("new connection must wait");
    };
    let parsed = reqwest::Url::parse(&url).unwrap();
    let fragment = parsed
      .fragment()
      .unwrap()
      .strip_prefix("desktop-account?")
      .unwrap();
    let fields: std::collections::HashMap<_, _> =
      reqwest::Url::parse(&format!("https://localhost?{fragment}"))
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect();
    assert_eq!(fields.len(), 5);
    assert_eq!(
      fields.get("protocol"),
      Some(&policy().link_protocol.to_string())
    );
    assert_eq!(
      fields.get("correlationId"),
      Some(&connection.correlation_id)
    );
    assert_eq!(
      fields.get("verifierHash"),
      Some(&hex::encode(Sha256::digest(verifier.as_bytes())))
    );
    assert_eq!(fields.get("portSecret"), Some(&connection.port_secret));
    assert_eq!(
      fields.get("deviceJkt"),
      Some(&connection.key.device_key().thumbprint().unwrap())
    );
    assert_eq!(fields.get("verifierHash"), Some(&connection.verifier_hash));
    assert_eq!(fields.get("deviceJkt"), Some(&connection.device_jkt));
    assert!(!url.contains(verifier.as_str()));
    assert_ne!(verifier.as_str(), connection.port_secret.as_str());
  }

  #[test]
  fn browser_connection_claims_require_a_current_matching_request() {
    let (mut connection, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let correlation_id = connection.correlation_id.clone();
    let now = std::time::Duration::ZERO;
    assert!(connection.claim("another", now).is_err());
    assert!(
      connection
        .claim(&correlation_id, connection.expires_at)
        .is_err()
    );
    assert!(connection.claim(&correlation_id, now).is_ok());
    assert!(connection.claim(&correlation_id, now).is_err());
    assert!(matches!(connection.redemption, LinkRedemption::Redeeming));
    connection.redemption = LinkRedemption::Connected {
      identity: fixture("stella_dr_fixture", 60).identity,
    };
    assert!(connection.claim(&correlation_id, now).is_err());
    assert!(matches!(
      connection.redemption,
      LinkRedemption::Connected { .. }
    ));
  }

  #[test]
  fn bridge_proofs_match_the_connection_and_request_window() {
    let (connection, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let timestamp = "1790851200";
    let now = timestamp.parse::<i64>().unwrap();
    let path = "/v1/account?apiBaseUrl=https%3A%2F%2Fapi.stll.app";
    let key =
      ring::hmac::Key::new(ring::hmac::HMAC_SHA256, connection.port_secret.as_bytes());
    let proof = hex::encode(
      ring::hmac::sign(&key, format!("{timestamp}\nGET\n{path}").as_bytes()).as_ref(),
    );
    assert!(valid_bridge_proof(
      &connection,
      timestamp,
      &proof,
      "GET",
      path,
      now
    ));
    assert!(valid_bridge_proof(
      &connection,
      timestamp,
      &proof,
      "GET",
      path,
      now + 30
    ));
    for (time, signature, method, uri, at) in [
      (timestamp, "", "GET", path, now),
      (timestamp, "invalid", "GET", path, now),
      (timestamp, proof.as_str(), "POST", path, now),
      (timestamp, proof.as_str(), "GET", "/health", now),
      (timestamp, proof.as_str(), "GET", path, now + 31),
      (timestamp, proof.as_str(), "GET", path, now - 31),
      ("invalid", proof.as_str(), "GET", path, now),
    ] {
      assert!(!valid_bridge_proof(
        &connection,
        time,
        signature,
        method,
        uri,
        at
      ));
    }
    let (another, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    assert!(!valid_bridge_proof(
      &another, timestamp, &proof, "GET", path, now
    ));
  }

  #[test]
  fn connection_status_proofs_bind_the_whole_challenge() {
    let (connection, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let timestamp = "1790851200";
    let key =
      ring::hmac::Key::new(ring::hmac::HMAC_SHA256, connection.port_secret.as_bytes());
    let proof = connection_status_proof(&connection, "pending", timestamp);
    let signature = hex::decode(&proof).unwrap();
    let message = |correlation: &str, hash: &str, jkt: &str, status: &str, at: &str| {
      format!("{correlation}\n{hash}\n{jkt}\n{status}\n{at}")
    };
    let (id, hash, jkt) = (
      connection.correlation_id.as_str(),
      connection.verifier_hash.as_str(),
      connection.device_jkt.as_str(),
    );
    assert!(
      ring::hmac::verify(
        &key,
        message(id, hash, jkt, "pending", timestamp).as_bytes(),
        &signature
      )
      .is_ok()
    );
    let other_hash = "0".repeat(64);
    let other_jkt = "A".repeat(43);
    let other_id = "11111111-1111-4111-8111-111111111111";
    for changed in [
      message(other_id, hash, jkt, "pending", timestamp),
      message(id, &other_hash, jkt, "pending", timestamp),
      message(id, hash, &other_jkt, "pending", timestamp),
      message(id, hash, jkt, "connected", timestamp),
      message(id, hash, jkt, "pending", "1790851201"),
      // The format before the challenge was bound.
      format!("{id}\npending\n{timestamp}"),
    ] {
      assert!(ring::hmac::verify(&key, changed.as_bytes(), &signature).is_err());
    }
    let (another, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    assert_ne!(another.verifier_hash, connection.verifier_hash);
    assert_ne!(
      connection_status_proof(&another, "pending", timestamp),
      proof
    );
  }

  const ACCOUNT_LINK_CONTRACT: &str = include_str!(
    "../../../../packages/api-contract/src/desktop-account-link.fixtures.json"
  );

  #[test]
  fn connection_statuses_match_the_shared_contract_and_sign_their_reason() {
    let contract: serde_json::Value =
      serde_json::from_str(ACCOUNT_LINK_CONTRACT).unwrap();
    let mut reasons = Vec::new();
    for entry in contract["connectionStatuses"].as_array().unwrap() {
      let status: ConnectionStatus =
        serde_json::from_value(entry["payload"].clone()).unwrap();
      assert_eq!(serde_json::to_value(status).unwrap(), entry["payload"]);
      assert_eq!(status.signed(), entry["signed"].as_str().unwrap());
      if let ConnectionStatus::Failed { reason } = status {
        assert_eq!(serde_json::to_value(reason).unwrap(), reason.as_str());
        reasons.push(reason);
      }
    }
    assert_eq!(reasons, DesktopLinkFailure::ALL);
  }

  #[test]
  fn a_signed_failure_names_its_reason() {
    let (connection, _) =
      new_browser_connection("https://api.stll.app", "https://my.stll.app").unwrap();
    let timestamp = "1790851200";
    let conflict = ConnectionStatus::Failed {
      reason: DesktopLinkFailure::AccountConflict,
    };
    let proof = connection_status_proof(&connection, &conflict.signed(), timestamp);
    for other in DesktopLinkFailure::ALL
      .into_iter()
      .filter(|reason| *reason != DesktopLinkFailure::AccountConflict)
    {
      assert_ne!(
        connection_status_proof(
          &connection,
          &ConnectionStatus::Failed { reason: other }.signed(),
          timestamp
        ),
        proof
      );
    }
  }

  #[test]
  fn a_link_to_another_account_is_refused_as_an_account_conflict() {
    let linked = fixture("stella_dr_existing", 60);
    let stored = ChallengeKey::Stored(crate::device_proof::DeviceKey::fixture());
    let other_user = DesktopAccountIdentity {
      user_id: "user_other".into(),
      organization_id: linked.identity.organization_id.clone(),
    };
    let other_organization = DesktopAccountIdentity {
      user_id: linked.identity.user_id.clone(),
      organization_id: "org_other".into(),
    };
    for (api_base_url, identity) in [
      (linked.api_base_url.as_str(), &other_user),
      (linked.api_base_url.as_str(), &other_organization),
      ("https://other.example.test", &linked.identity),
    ] {
      let Err(error) = plan_redemption(&stored, Some(&linked), api_base_url, identity)
      else {
        panic!("a connection never replaces another linked account");
      };
      assert_eq!(error.reason, DesktopLinkFailure::AccountConflict);
    }
    assert!(matches!(
      plan_redemption(
        &stored,
        Some(&linked),
        &linked.api_base_url,
        &linked.identity
      ),
      Ok(Redemption::Connect)
    ));
    assert!(matches!(
      plan_redemption(&stored, None, &linked.api_base_url, &other_user),
      Ok(Redemption::Connect)
    ));
  }

  #[test]
  fn a_switch_applies_only_to_the_account_its_confirmation_named() {
    let named = fixture("stella_dr_existing", 60);
    let expected = named.current_account();
    let mut rotated = named.clone();
    rotated.credential.key = "stella_dr_rotated".into();
    assert!(is_current_account(Some(&named), &expected));
    assert!(
      is_current_account(Some(&rotated), &expected),
      "a rotated credential is still the named account"
    );
    let mut other_user = named.clone();
    other_user.identity.user_id = "user_other".into();
    let mut other_organization = named.clone();
    other_organization.identity.organization_id = "org_other".into();
    let mut other_server = named.clone();
    other_server.api_base_url = "https://other.example.test".into();
    for replaced in [other_user, other_organization, other_server] {
      assert!(!is_current_account(Some(&replaced), &expected));
    }
    assert!(!is_current_account(None, &expected));
  }

  #[test]
  fn reconnect_without_device_proof_needs_approval_even_for_the_same_owner() {
    let linked = fixture("stella_dr_existing", 60);
    // The Keychain account record does not contain the device proof.
    let record = serde_json::to_string(&linked).unwrap();
    let target = ReconnectTarget::read(&record, 7).unwrap();
    assert!(target.same_owner(&linked.api_base_url, &linked.identity));
    let prepared = target
      .clone()
      .prepare(crate::device_proof::KeyAlgorithm::MlDsa65)
      .unwrap();
    let key = &prepared.connection.key;
    // A reconnect cannot take the ordinary switch's AlreadyLinked shortcut.
    assert!(matches!(
      plan_redemption(key, None, &linked.api_base_url, &linked.identity),
      Ok(Redemption::Replace { .. })
    ));
    assert!(target != ReconnectTarget::read(&record, 8).unwrap());
    assert!(!target.same_owner("https://other.example.test", &linked.identity));
    for other in [
      DesktopAccountIdentity {
        user_id: "other".into(),
        ..linked.identity.clone()
      },
      DesktopAccountIdentity {
        organization_id: "other".into(),
        ..linked.identity.clone()
      },
    ] {
      assert!(!target.same_owner(&linked.api_base_url, &other));
      let Ok(Redemption::Replace {
        current,
        current_email,
        ..
      }) = plan_redemption(key, None, &linked.api_base_url, &other)
      else {
        panic!("a different account requires switch confirmation");
      };
      assert_eq!(current, linked.current_account());
      assert_eq!(current_email, linked.account.email);
    }
  }

  #[test]
  fn only_a_switch_offers_to_replace_the_linked_account() {
    let linked = fixture("stella_dr_existing", 60);
    let switch = ChallengeKey::Switch(
      crate::device_proof::FreshDeviceKey::generate(
        crate::device_proof::KeyAlgorithm::MlDsa65,
      )
      .unwrap(),
    );
    let other = DesktopAccountIdentity {
      user_id: "user_other".into(),
      organization_id: "org_other".into(),
    };
    let Ok(Redemption::Replace {
      current,
      current_email,
      ..
    }) = plan_redemption(&switch, Some(&linked), &linked.api_base_url, &other)
    else {
      panic!("a switch offers to replace another linked account");
    };
    assert_eq!(current_email, linked.account.email);
    assert_eq!(current, linked.current_account());
    assert!(matches!(
      plan_redemption(
        &switch,
        Some(&linked),
        &linked.api_base_url,
        &linked.identity
      ),
      Ok(Redemption::AlreadyLinked)
    ));
    assert!(matches!(
      plan_redemption(&switch, None, &linked.api_base_url, &other),
      Ok(Redemption::Fresh(_))
    ));
  }

  fn fixture(key: &str, expires_in: i64) -> LinkedAccount {
    LinkedAccount {
      device_key: crate::device_proof::DeviceKey::fixture(),
      api_base_url: "https://api.stll.app".into(),
      web_origin: "https://my.stll.app".into(),
      identity: DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: DesktopAccountCredential {
        key: key.into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::seconds(expires_in))
          .to_rfc3339(),
      },
    }
  }

  #[test]
  fn reading_device_proof_again_cannot_replace_server_acceptance() {
    use LinkObservation::{
      DeviceProofLost, DeviceProofReadable, ServerAccepted, ServerRefused,
    };
    let refused = next_reconnect_cause(None, ServerRefused);
    let unreadable = next_reconnect_cause(refused, DeviceProofLost);
    let readable = next_reconnect_cause(unreadable, DeviceProofReadable);
    assert_eq!(readable, Some(ReconnectCause::Server));
    assert_eq!(next_reconnect_cause(readable, ServerAccepted), None);
  }

  #[test]
  fn a_refused_credential_needs_reconnecting_until_the_server_accepts_a_link() {
    use LinkObservation::{
      DeviceProofLost, DeviceProofReadable, LinkReplaced, ServerAccepted, ServerRefused,
    };
    let causes = [
      None,
      Some(ReconnectCause::DeviceProof),
      Some(ReconnectCause::Server),
    ];
    for current in causes {
      assert_eq!(
        next_reconnect_cause(current, ServerRefused),
        Some(ReconnectCause::Server)
      );
      assert_eq!(
        next_reconnect_cause(current, DeviceProofLost),
        if current == Some(ReconnectCause::Server) {
          Some(ReconnectCause::Server)
        } else {
          Some(ReconnectCause::DeviceProof)
        }
      );
      assert_eq!(next_reconnect_cause(current, ServerAccepted), None);
      assert_eq!(next_reconnect_cause(current, LinkReplaced), None);
    }
    // Reading the saved link locally never hides the server's refusal.
    assert_eq!(
      next_reconnect_cause(Some(ReconnectCause::Server), DeviceProofReadable),
      Some(ReconnectCause::Server)
    );
    assert_eq!(
      next_reconnect_cause(Some(ReconnectCause::DeviceProof), DeviceProofReadable),
      None
    );
    assert_eq!(next_reconnect_cause(None, DeviceProofReadable), None);
  }

  #[tokio::test]
  async fn key_retry_stays_with_the_disconnected_link() {
    let mut pending = true;
    assert!(
      retry_keys(&mut pending, || Ok(false), async { Err("busy".to_owned()) })
        .await
        .is_err()
    );
    assert!(pending);
    retry_keys(&mut pending, || Ok(false), async { Ok(()) })
      .await
      .unwrap();
    assert!(!pending);
    for (saved, has_proof) in [(true, false), (false, true)] {
      pending = !saved;
      retry_keys(&mut pending, || Ok(has_proof), async {
        panic!("replacement")
      })
      .await
      .unwrap();
      assert!(!pending);
    }
  }

  #[tokio::test]
  async fn a_retry_without_an_owner_reports_pending_files_until_erasure_succeeds() {
    for pending in [Err("disk unavailable"), Ok(())] {
      let sibling_failure = Err("another key could not be removed".to_owned());
      let owner =
        cleanup_after_disconnect(&sibling_failure, None, true, || panic!("no owner"))
          .unwrap();
      let erased = finish_transcript_cleanup(
        owner,
        async |_| panic!("no owner to erase"),
        async { pending },
      )
      .await;
      let result = disconnect_result(
        sibling_failure,
        LocalAccountFiles::after(&erased, &Ok::<_, ()>(())),
      );
      if pending.is_ok() {
        assert!(result.is_err());
      } else {
        assert_eq!(result.unwrap(), LocalAccountFiles::Left);
      }
    }
  }

  #[test]
  fn disconnect_fences_memory_after_the_connection_was_removed_before_a_later_error() {
    let owner = fixture("stella_dr_a", 3600).local_data_namespace();
    let failed = Err("another key could not be removed".to_owned());
    let cleanup = |remaining| {
      cleanup_after_disconnect(&failed, Some(owner.clone()), false, || remaining)
    };
    assert_eq!(cleanup(Ok(Some(owner.clone()))), Ok(None));
    assert_eq!(cleanup(Ok(None)), Ok(Some(owner.clone())));
    assert!(cleanup(Err("unreadable".into())).is_err());
    // After proof removal the UI offers Reconnect, not a second Disconnect.
    // Erase now even if the account key is retained or cannot be read.
    assert_eq!(
      cleanup_after_disconnect(&failed, Some(owner.clone()), true, || panic!(
        "readback is not required"
      )),
      Ok(Some(owner))
    );
  }

  #[test]
  fn disconnect_uses_the_saved_owner_even_when_no_request_account_is_available() {
    let linked = fixture("stella_dr_a", 3600);
    let namespace = linked.local_data_namespace();
    let mut other = linked.clone();
    other.identity.user_id = "other".into();
    assert_eq!(
      disconnect_owner(None, Some(namespace.clone())),
      Some(namespace.clone())
    );
    assert_eq!(
      disconnect_owner(Some(&linked), Some(other.local_data_namespace())),
      Some(namespace)
    );
    assert_eq!(disconnect_owner(None, None), None);
  }

  #[test]
  fn local_data_namespaces_bind_server_organization_and_user() {
    let a = fixture("stella_dr_a", 3600);
    let namespace = a.local_data_namespace();
    assert_eq!(namespace.len(), 64);
    assert!(namespace.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let mut refreshed = a.clone();
    refreshed.credential.key = "stella_dr_rotated".into();
    refreshed.account.email = "changed@example.test".into();
    refreshed.web_origin = "https://another-web.example.test".into();
    assert_eq!(namespace, refreshed.local_data_namespace());
    for field in ["server", "organization", "user"] {
      let mut b = a.clone();
      match field {
        "server" => b.api_base_url = "https://another.example.test".into(),
        "organization" => b.identity.organization_id.push_str("-other"),
        "user" => b.identity.user_id.push_str("-other"),
        _ => unreachable!(),
      }
      assert_ne!(namespace, b.local_data_namespace());
    }
  }

  fn pending(key: &str) -> PendingLinkedAccount {
    PendingLinkedAccount {
      device_key: crate::device_proof::DeviceKey::fixture(),
      api_base_url: "https://api.stll.app".into(),
      web_origin: "https://my.stll.app".into(),
      credential: fixture(key, 60).credential,
    }
  }

  #[tokio::test]
  async fn a_profile_is_connected_only_while_its_shared_credential_is_live() {
    let max_lifetime =
      policy().credential_lifetime_seconds + policy().clock_skew_seconds;
    for lifetime in [-60, 0, 60, max_lifetime, max_lifetime + 60] {
      let state = Arc::new(Mutex::new(AccountStore::Memory(Some(fixture(
        "stella_dr_fixture",
        lifetime,
      )))));
      assert_eq!(
        current(&state).await.unwrap().is_some(),
        lifetime > 0 && lifetime <= max_lifetime
      );
      if lifetime <= 0 || lifetime > max_lifetime {
        let store = state.lock().await;
        assert!(matches!(&*store, AccountStore::Memory(None)));
        drop(store);
      }
    }
    assert!(!is_live_expiry("not-a-date"));
  }

  #[test]
  fn a_fresh_credential_survives_bounded_clock_skew_in_either_direction() {
    let api_now = chrono::Utc::now();
    let expires_at = (api_now
      + chrono::Duration::seconds(policy().credential_lifetime_seconds))
    .to_rfc3339();
    let local = |offset: i64| api_now + chrono::Duration::seconds(offset);

    assert!(is_live_expiry_at(&expires_at, local(0)));
    assert!(is_live_expiry_at(&expires_at, local(-1)));
    assert!(is_live_expiry_at(
      &expires_at,
      local(-policy().clock_skew_seconds)
    ));
    assert!(!is_live_expiry_at(
      &expires_at,
      local(-policy().clock_skew_seconds - 1)
    ));
    assert!(is_live_expiry_at(
      &expires_at,
      local(policy().clock_skew_seconds)
    ));
    assert!(is_live_expiry_at(
      &expires_at,
      local(policy().credential_lifetime_seconds - 1)
    ));
    assert!(!is_live_expiry_at(
      &expires_at,
      local(policy().credential_lifetime_seconds)
    ));
  }

  #[tokio::test]
  async fn replacement_requires_disconnect_while_the_saved_credential_is_live() {
    let existing = fixture("stella_dr_existing", 60);
    let mut store = AccountStore::Memory(Some(existing));
    assert_eq!(
      prepare_replacement(&mut store, &pending("stella_dr_existing"))
        .await
        .unwrap(),
      LinkOutcome::Unchanged
    );
    assert_eq!(
      prepare_replacement(&mut store, &pending("stella_dr_other"))
        .await
        .unwrap_err()
        .reason,
      DesktopLinkFailure::AccountConflict
    );

    let mut other_server = pending("stella_dr_existing");
    other_server.api_base_url = "https://other.example".into();
    assert_eq!(
      prepare_replacement(&mut store, &other_server)
        .await
        .unwrap_err()
        .reason,
      DesktopLinkFailure::AccountConflict
    );

    let mut expired = AccountStore::Memory(Some(fixture("stella_dr_expired", -60)));
    assert_eq!(
      prepare_replacement(&mut expired, &pending("stella_dr_new"))
        .await
        .unwrap(),
      LinkOutcome::Linked
    );
    assert!(matches!(expired, AccountStore::Memory(None)));
  }

  #[tokio::test]
  async fn an_expired_credential_that_cannot_be_removed_blocks_the_link() {
    let mut store = AccountStore::ReadOnly(Some(fixture("stella_dr_expired", -60)));
    assert_eq!(
      prepare_replacement(&mut store, &pending("stella_dr_new"))
        .await
        .unwrap_err(),
      LinkError::from("Could not remove desktop account")
    );

    let state = Arc::new(Mutex::new(AccountStore::ReadOnly(Some(fixture(
      "stella_dr_expired",
      -60,
    )))));
    let Err(error) = current(&state).await else {
      panic!("a credential that cannot be removed must not read as signed out");
    };
    assert_eq!(error, "Could not remove desktop account");
  }

  #[tokio::test]
  async fn an_idempotent_retry_cannot_overwrite_the_saved_profile() {
    let mut existing = fixture("stella_dr_existing", 60);
    existing.account.email = "authenticated@example.test".into();
    let mut store = AccountStore::Memory(Some(existing));

    assert_eq!(
      prepare_replacement(&mut store, &pending("stella_dr_existing"))
        .await
        .unwrap(),
      LinkOutcome::Unchanged
    );
    let AccountStore::Memory(Some(saved)) = store else {
      panic!("idempotent retry must preserve the saved account")
    };
    assert_eq!(saved.account.email, "authenticated@example.test");
  }

  #[test]
  fn older_links_round_trip_the_new_profile_without_its_display_label() {
    // The old record and identity reject unknown fields. Only the nested
    // account profile accepts a label it does not yet know.
    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct OldLink {
      api_base_url: String,
      web_origin: String,
      account: OldProfile,
      identity: DesktopAccountIdentity,
      credential: DesktopAccountCredential,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct OldProfile {
      email: String,
      name: Option<String>,
      verified_at: String,
    }

    let mut linked = fixture("stella_dr_fixture", 60);
    let namespace = linked.local_data_namespace();
    let original = serde_json::to_string(&linked).unwrap();
    let owner = ReconnectTarget::read(&original, 7).unwrap();
    linked.account.organization_name = Some("Aster Legal".into());
    let record = serde_json::to_string(&linked).unwrap();
    let target = ReconnectTarget::read(&record, 7).unwrap();
    assert!(target == owner);
    assert_eq!(target.labels.organization.as_deref(), Some("Aster Legal"));
    assert_eq!(target.labels.namespace, namespace);
    let old: OldLink = serde_json::from_str(&record).unwrap();
    let rewritten = serde_json::to_string(&old).unwrap();
    assert_eq!(rewritten, original);
    let restored: LinkedAccount = serde_json::from_str(&rewritten).unwrap();
    assert!(restored.account.organization_name.is_none());
    assert_eq!(restored.local_data_namespace(), namespace);
  }

  #[test]
  fn authenticated_config_is_the_only_saved_profile_source() {
    let account = pending("stella_dr_fixture")
      .with_server_account(&serde_json::json!({
        "identity": {"userId": "user_server", "organizationId": "org_server"},
        "organizationName": "Aster Legal",
        "account": {
          "organizationName": "Other",
          "email": "server@example.test",
          "name": "Server Profile",
          "verifiedAt": "2026-09-12T20:00:00Z"
        }
      }))
      .unwrap();
    assert_eq!(account.account.email, "server@example.test");
    assert_eq!(
      account.account.organization_name.as_deref(),
      Some("Aster Legal")
    );
    assert_eq!(account.identity.user_id, "user_server");
    assert_eq!(account.identity.organization_id, "org_server");

    for config in [
      serde_json::json!({}),
      serde_json::json!({"account": null}),
      serde_json::json!({"account": {"email":"invalid"}}),
    ] {
      assert!(
        pending("stella_dr_fixture")
          .with_server_account(&config)
          .is_err()
      );
    }
  }

  #[test]
  fn a_profile_without_complete_server_identity_cannot_be_linked() {
    for identity in [
      serde_json::Value::Null,
      serde_json::json!({"userId":"user_server"}),
      serde_json::json!({"organizationId":"org_server"}),
      serde_json::json!({"userId":"", "organizationId":"org_server"}),
      serde_json::json!({"userId":"user_server", "organizationId":"  "}),
    ] {
      let config = serde_json::json!({
        "account": {
          "email":"server@example.test",
          "name":null,
          "verifiedAt":"2026-09-12T20:00:00Z"
        },
        "identity": identity
      });
      assert!(
        pending("stella_dr_fixture")
          .with_server_account(&config)
          .is_err()
      );
    }
  }

  #[tokio::test]
  async fn invalidation_is_idempotent_and_cannot_disconnect_a_newer_account() {
    let old = fixture("stella_dr_invalidated_old", 60);
    let new = fixture("stella_dr_invalidated_new", 60);
    let state = Arc::new(Mutex::new(AccountStore::Memory(Some(new.clone()))));
    invalidate(&state, &old).await.unwrap();
    assert_eq!(
      current(&state).await.unwrap().unwrap().credential.key,
      new.credential.key
    );
    invalidate(&state, &new).await.unwrap();
    invalidate(&state, &new).await.unwrap();
    assert!(current(&state).await.unwrap().is_none());
  }

  #[tokio::test]
  async fn a_rejected_credential_reads_as_disconnected_when_the_keychain_keeps_it() {
    let rejected = fixture("stella_dr_rejected_readonly", 60);
    let state = Arc::new(Mutex::new(AccountStore::ReadOnly(Some(rejected.clone()))));
    assert_eq!(
      invalidate(&state, &rejected).await.unwrap_err(),
      keychain_clear_failed()
    );
    // The record is still in the store, but nothing reads its key again.
    let store = state.lock().await;
    assert!(matches!(&*store, AccountStore::ReadOnly(Some(_))));
    drop(store);
    assert!(current(&state).await.unwrap().is_none());
    assert!(request_account(&state).await.unwrap().is_none());
    assert!(foreground_account(&state).await.unwrap().is_none());
  }

  #[test]
  fn account_persistence_and_link_requests_cannot_omit_the_credential() {
    let saved = fixture("stella_dr_fixture", 60);
    let serialized = serde_json::to_value(&saved).unwrap();
    let restored: LinkedAccount = serde_json::from_value(serialized.clone()).unwrap();
    assert_eq!(restored.account.email, saved.account.email);
    assert_eq!(restored.credential.key, saved.credential.key);
    let mut profile_only = serialized;
    profile_only.as_object_mut().unwrap().remove("credential");
    assert!(serde_json::from_value::<LinkedAccount>(profile_only).is_err());
    assert!(
      serde_json::from_value::<LinkAccountRequest>(serde_json::json!({
        "apiBaseUrl": saved.api_base_url,
      }))
      .is_err()
    );
  }

  struct QueuedRenewal {
    replies: std::sync::Mutex<
      std::collections::VecDeque<Result<RenewalReply, RenewalFailure>>,
    >,
    requests: std::sync::Mutex<Vec<(String, Option<String>)>>,
  }

  impl QueuedRenewal {
    fn new(replies: Vec<Result<RenewalReply, RenewalFailure>>) -> Self {
      Self {
        replies: std::sync::Mutex::new(replies.into()),
        requests: std::sync::Mutex::new(Vec::new()),
      }
    }

    fn requests(&self) -> Vec<(String, Option<String>)> {
      self.requests.lock().unwrap().clone()
    }
  }

  impl RenewalTransport for QueuedRenewal {
    async fn send(
      &self,
      account: &LinkedAccount,
      successor: Option<&str>,
    ) -> Result<RenewalReply, RenewalFailure> {
      self
        .requests
        .lock()
        .unwrap()
        .push((account.credential.key.clone(), successor.map(str::to_owned)));
      self
        .replies
        .lock()
        .unwrap()
        .pop_front()
        .expect("unexpected renewal request")
    }
  }

  fn renewal_reply(account: &LinkedAccount) -> RenewalReply {
    RenewalReply {
      expires_at: (chrono::Utc::now()
        + chrono::Duration::seconds(policy().credential_lifetime_seconds))
      .to_rfc3339(),
      identity: account.identity.clone(),
    }
  }

  #[tokio::test]
  async fn renewal_keeps_the_transcript_filing_owner_and_link() {
    let original = fixture("stella_dr_original", 60);
    let owner = original.local_data_namespace();
    let revision = link_revision();
    let reply = renewal_reply(&original);
    let mut store = AccountStore::fixture(original.clone());
    let renewed = rotate_account(
      &mut store,
      original,
      "stella_dr_next".into(),
      &QueuedRenewal::new(vec![Ok(reply)]),
    )
    .await
    .unwrap();
    assert_eq!(renewed.credential.key, "stella_dr_next");
    assert_eq!(renewed.local_data_namespace(), owner);
    assert_eq!(link_revision(), revision);
  }

  fn rotation_fixture(account: LinkedAccount) -> AccountStore {
    AccountStore::Fixture(AccountFixture {
      saved: Some(account),
      pending: Some(PendingRotation {
        successor_key: "stella_dr_successor".into(),
      }),
      expired: false,
      fault: None,
    })
  }

  async fn assert_rotation_pending(store: &AccountStore, original: &LinkedAccount) {
    assert_eq!(
      store
        .load()
        .await
        .unwrap()
        .unwrap()
        .device_key
        .thumbprint()
        .unwrap(),
      original.device_key.thumbprint().unwrap()
    );
    assert_eq!(
      serde_json::to_value(store.load().await.unwrap().unwrap()).unwrap(),
      serde_json::to_value(original).unwrap()
    );
    assert_eq!(
      store.pending().await.unwrap().unwrap().successor_key,
      "stella_dr_successor"
    );
    assert!(!store.expired().await.unwrap());
  }

  #[tokio::test]
  async fn proof_refusals_preserve_saved_credentials_during_rotation_and_recovery() {
    use axum::{Json, Router, http::StatusCode, routing::post};
    for code in [
      "desktop_proof_expired",
      "desktop_proof_invalid",
      "desktop_proof_replayed",
      "desktop_device_mismatch",
    ] {
      let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
      let mut original = fixture("stella_dr_original", 60);
      original.api_base_url = format!("http://{}", listener.local_addr().unwrap());
      let router = Router::new().route(
        "/v1/desktop-registry/renew",
        post(move || async move {
          (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"code": code})),
          )
        }),
      );
      let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
      });
      let mut store = rotation_fixture(original.clone());
      assert!(
        rotate_account(
          &mut store,
          original.clone(),
          "stella_dr_successor".into(),
          &HttpRenewal
        )
        .await
        .is_err()
      );
      assert_rotation_pending(&store, &original).await;
      for mode in [
        RecoveryMode::ProbeOnly,
        RecoveryMode::Foreground,
        RecoveryMode::Disconnect,
      ] {
        assert!(
          recover_rotation(&mut store, original.clone(), &HttpRenewal, mode)
            .await
            .is_err()
        );
        assert_rotation_pending(&store, &original).await;
      }
      server.abort();
    }
  }

  #[tokio::test]
  async fn credential_refusals_clear_saved_credentials_during_rotation_and_recovery() {
    use axum::{Json, Router, http::StatusCode, routing::post};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut original = fixture("stella_dr_original", 60);
    original.api_base_url = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new().route(
      "/v1/desktop-registry/renew",
      post(|| async {
        (
          StatusCode::UNAUTHORIZED,
          Json(serde_json::json!({"message":"Reconnect desktop to your account"})),
        )
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let mut store = rotation_fixture(original.clone());
    assert!(
      rotate_account(
        &mut store,
        original.clone(),
        "stella_dr_successor".into(),
        &HttpRenewal
      )
      .await
      .is_err()
    );
    assert!(store.load().await.unwrap().is_none());
    assert!(store.pending().await.unwrap().is_none());
    for mode in [RecoveryMode::Foreground, RecoveryMode::Disconnect] {
      let mut store = rotation_fixture(original.clone());
      assert!(
        recover_rotation(&mut store, original.clone(), &HttpRenewal, mode)
          .await
          .is_err()
      );
      assert!(store.load().await.unwrap().is_none());
      assert!(store.pending().await.unwrap().is_none());
    }
    server.abort();
  }

  #[test]
  fn account_changes_still_unload_work_even_if_the_key_matches() {
    let owner = fixture("same", 60);
    assert_eq!(
      AccountNotice::after_failure(&crate::registry::not_connected()),
      Some(AccountNotice::AccountChanged)
    );
    assert_eq!(
      AccountNotice::after_failure(&keychain_clear_failed()),
      Some(AccountNotice::AccountChanged)
    );
    assert_eq!(AccountNotice::after_failure("offline"), None);
    assert_eq!(AccountNotice::after_use(Some(&owner), Some(&owner)), None);
    assert_eq!(AccountNotice::after_use(None, None), None);
    let mut member = owner.clone();
    member.identity.user_id.push('2');
    let mut organization = owner.clone();
    organization.identity.organization_id.push('2');
    let mut server = owner.clone();
    server.api_base_url = "https://other.example".into();
    for next in [Some(&member), Some(&organization), Some(&server), None] {
      assert_eq!(
        AccountNotice::after_use(Some(&owner), next),
        Some(AccountNotice::AccountChanged)
      );
    }
  }

  #[tokio::test]
  async fn accepted_credential_rotation_keeps_the_device_key() {
    let original = fixture("stella_dr_original", 60);
    let jkt = original.device_key.thumbprint().unwrap();
    let mut store = AccountStore::Fixture(AccountFixture {
      saved: Some(original.clone()),
      ..AccountFixture::default()
    });
    let transport = QueuedRenewal::new(vec![Ok(renewal_reply(&original))]);
    let rotated = rotate_account(
      &mut store,
      original.clone(),
      "stella_dr_successor".into(),
      &transport,
    )
    .await
    .unwrap();
    let notice = AccountNotice::after_use(Some(&original), Some(&rotated)).unwrap();
    assert_eq!(notice, AccountNotice::CredentialRenewed);
    use crate::feature_gate::{DesktopFeature, FeatureGates, answered};
    let gates = FeatureGates::default();
    let feature = DesktopFeature::Dictation;
    let namespace = original.local_data_namespace();
    gates
      .install(
        gates.generation().unwrap(),
        answered(&namespace, [feature].into()),
      )
      .unwrap();
    let binding = gates.account_binding(feature).unwrap();
    let mut unloaded = false;
    notice.deliver(|| {
      unloaded = true;
      gates.invalidate();
    });
    assert!(!unloaded);
    assert_eq!(gates.account_binding(feature), Some(binding));
    AccountNotice::AccountChanged.deliver(|| {
      unloaded = true;
    });
    assert!(unloaded);
    assert_eq!(
      crate::document_sessions::AccountOwner::for_account(&original),
      crate::document_sessions::AccountOwner::for_account(&rotated)
    );
    assert_eq!(rotated.credential.key, "stella_dr_successor");
    assert_eq!(rotated.device_key.thumbprint().unwrap(), jkt);
    assert_eq!(
      store
        .load()
        .await
        .unwrap()
        .unwrap()
        .device_key
        .thumbprint()
        .unwrap(),
      jkt
    );
  }

  #[tokio::test]
  async fn lost_rotation_response_survives_restart_and_only_probes_the_successor() {
    let original = fixture("stella_dr_original", 60);
    let mut store = AccountStore::Fixture(AccountFixture {
      saved: Some(original.clone()),
      ..AccountFixture::default()
    });
    let transport = QueuedRenewal::new(vec![Err(RenewalFailure::Unavailable(
      "lost response".into(),
    ))]);
    assert!(
      rotate_account(
        &mut store,
        original.clone(),
        "stella_dr_successor".into(),
        &transport
      )
      .await
      .is_err()
    );
    assert_eq!(
      transport.requests(),
      vec![(
        "stella_dr_original".into(),
        Some("stella_dr_successor".into())
      )]
    );
    assert_rotation_pending(&store, &original).await;
    let mut restarted = AccountStore::Fixture(AccountFixture {
      saved: store.load().await.unwrap(),
      pending: store.pending().await.unwrap(),
      expired: store.expired().await.unwrap(),
      fault: None,
    });
    let recovery = QueuedRenewal::new(vec![Ok(renewal_reply(&original))]);
    let recovered = recover_rotation(
      &mut restarted,
      original.clone(),
      &recovery,
      RecoveryMode::ProbeOnly,
    )
    .await
    .unwrap();
    assert_eq!(
      recovery.requests(),
      vec![("stella_dr_successor".into(), None)]
    );
    assert_eq!(recovered.credential.key, "stella_dr_successor");
    assert_eq!(
      recovered.device_key.thumbprint().unwrap(),
      original.device_key.thumbprint().unwrap()
    );
    assert_eq!(
      restarted.load().await.unwrap().unwrap().credential.key,
      "stella_dr_successor"
    );
    assert!(restarted.pending().await.unwrap().is_none());
    assert_eq!(recovered.account.email, original.account.email);
    assert!(is_live_expiry(&recovered.credential.expires_at));
  }

  #[tokio::test]
  async fn unknown_successor_probe_never_retries_the_original_in_any_recovery_mode() {
    for mode in [
      RecoveryMode::ProbeOnly,
      RecoveryMode::Foreground,
      RecoveryMode::Disconnect,
    ] {
      let original = fixture("stella_dr_original", 60);
      let mut store = rotation_fixture(original.clone());
      let transport = QueuedRenewal::new(vec![Err(RenewalFailure::Unavailable(
        "probe unavailable".into(),
      ))]);
      assert_eq!(
        recover_rotation(&mut store, original.clone(), &transport, mode)
          .await
          .err(),
        Some(RecoveryError::Failed("probe unavailable".into()))
      );
      assert_eq!(
        transport.requests(),
        vec![("stella_dr_successor".into(), None)]
      );
      assert_rotation_pending(&store, &original).await;
    }
  }

  #[tokio::test]
  async fn definite_successor_rejection_permits_the_foreground_original_transition() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Ok(renewal_reply(&original)),
    ]);
    let recovered =
      recover_rotation(&mut store, original, &transport, RecoveryMode::Foreground)
        .await
        .unwrap();
    assert_eq!(
      transport.requests(),
      vec![
        ("stella_dr_successor".into(), None),
        (
          "stella_dr_original".into(),
          Some("stella_dr_successor".into())
        ),
      ]
    );
    assert_eq!(recovered.credential.key, "stella_dr_successor");
    assert!(store.pending().await.unwrap().is_none());
  }

  #[tokio::test]
  async fn throttled_rotation_keeps_the_current_key_and_drops_the_successor() {
    let original = fixture("stella_dr_original", 60);
    let mut store = AccountStore::Fixture(AccountFixture {
      saved: Some(original.clone()),
      ..AccountFixture::default()
    });
    let transport = QueuedRenewal::new(vec![Err(RenewalFailure::Throttled)]);
    let kept = rotate_account(
      &mut store,
      original.clone(),
      "stella_dr_successor".into(),
      &transport,
    )
    .await
    .unwrap();
    assert_eq!(
      transport.requests(),
      vec![(
        "stella_dr_original".into(),
        Some("stella_dr_successor".into())
      )]
    );
    assert_eq!(kept.credential.key, original.credential.key);
    assert_eq!(
      kept.device_key.thumbprint().unwrap(),
      original.device_key.thumbprint().unwrap()
    );
    assert_eq!(
      store.load().await.unwrap().unwrap().credential.key,
      original.credential.key
    );
    assert!(store.pending().await.unwrap().is_none());
    assert!(!store.expired().await.unwrap());
    assert!(policy().rotation_interval_seconds > 0);
  }

  #[tokio::test]
  async fn throttled_recovery_keeps_the_pending_successor() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Throttled),
    ]);
    assert_eq!(
      recover_rotation(
        &mut store,
        original.clone(),
        &transport,
        RecoveryMode::Foreground
      )
      .await
      .err(),
      Some(RecoveryError::Failed(crate::registry::rate_limited()))
    );
    assert_rotation_pending(&store, &original).await;
  }

  #[tokio::test]
  async fn foreground_recovery_adopts_a_successor_committed_during_the_retry() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
      Ok(renewal_reply(&original)),
    ]);
    let recovered =
      recover_rotation(&mut store, original, &transport, RecoveryMode::Foreground)
        .await
        .unwrap();
    assert_eq!(
      transport.requests(),
      vec![
        ("stella_dr_successor".into(), None),
        (
          "stella_dr_original".into(),
          Some("stella_dr_successor".into())
        ),
        ("stella_dr_successor".into(), None),
      ]
    );
    assert_eq!(recovered.credential.key, "stella_dr_successor");
    assert_eq!(
      store.load().await.unwrap().unwrap().credential.key,
      "stella_dr_successor"
    );
    assert!(store.pending().await.unwrap().is_none());
    assert!(!store.expired().await.unwrap());
  }

  #[tokio::test]
  async fn foreground_recovery_clears_only_after_both_generations_are_rejected() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
    ]);
    assert_eq!(
      recover_rotation(&mut store, original, &transport, RecoveryMode::Foreground)
        .await
        .err(),
      Some(RecoveryError::Refused)
    );
    assert_eq!(transport.requests().len(), 3);
    assert!(store.load().await.unwrap().is_none());
    assert!(store.pending().await.unwrap().is_none());
  }

  #[tokio::test]
  async fn background_recovery_cannot_rotate_or_revive_a_rejected_successor() {
    for seconds in [60, -60] {
      let original = fixture("stella_dr_original", seconds);
      let mut store = rotation_fixture(original.clone());
      // The original still answers: only the foreground may finish the
      // rotation, and nothing definite is known.
      let transport = QueuedRenewal::new(vec![
        Err(RenewalFailure::Rejected),
        Ok(renewal_reply(&original)),
      ]);
      assert!(matches!(
        recover_rotation(
          &mut store,
          original.clone(),
          &transport,
          RecoveryMode::ProbeOnly
        )
        .await,
        Err(RecoveryError::Failed(_))
      ));
      assert_eq!(
        transport.requests(),
        vec![
          ("stella_dr_successor".into(), None),
          ("stella_dr_original".into(), None),
        ]
      );
      assert_rotation_pending(&store, &original).await;
    }
  }

  #[tokio::test]
  async fn background_recovery_reports_a_refusal_of_both_generations_and_keeps_the_link()
   {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
    ]);
    assert_eq!(
      recover_rotation(
        &mut store,
        original.clone(),
        &transport,
        RecoveryMode::ProbeOnly
      )
      .await
      .err(),
      Some(RecoveryError::Refused)
    );
    assert_eq!(
      transport.requests(),
      vec![
        ("stella_dr_successor".into(), None),
        ("stella_dr_original".into(), None),
        ("stella_dr_successor".into(), None),
      ]
    );
    // Nothing is cleared in the background: the member links again.
    assert_rotation_pending(&store, &original).await;
  }

  #[test]
  fn background_recovery_tells_a_definitive_refusal_from_one_that_may_pass() {
    let refused = |namespace: &str| BackgroundAccountError::RenewalRefused {
      namespace: namespace.into(),
    };
    let namespace = fixture("stella_dr_original", 60).local_data_namespace();
    let cases = [
      (RecoveryError::Refused, refused(&namespace)),
      (
        RecoveryError::InvalidReply("Account renewal identity changed"),
        refused(&namespace),
      ),
      (
        RecoveryError::Failed(crate::registry::rate_limited()),
        BackgroundAccountError::Unavailable(crate::registry::rate_limited()),
      ),
      (
        RecoveryError::Failed("network unavailable".into()),
        BackgroundAccountError::Unavailable("network unavailable".into()),
      ),
    ];
    for (error, expected) in cases {
      assert_eq!(
        BackgroundAccountError::from_load(LoadFailure::Recovery {
          namespace: namespace.clone(),
          error,
        }),
        expected
      );
    }
    assert_eq!(
      BackgroundAccountError::from_load(LoadFailure::Unread(
        "keychain did not answer".into()
      )),
      BackgroundAccountError::Unavailable("keychain did not answer".into())
    );
  }

  #[tokio::test]
  async fn disconnect_recovers_the_original_by_probe_without_rotating_it() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Ok(renewal_reply(&original)),
    ]);
    let recovered = recover_rotation(
      &mut store,
      original.clone(),
      &transport,
      RecoveryMode::Disconnect,
    )
    .await
    .unwrap();
    assert_eq!(
      transport.requests(),
      vec![
        ("stella_dr_successor".into(), None),
        ("stella_dr_original".into(), None)
      ]
    );
    assert_eq!(recovered.credential.key, original.credential.key);
    assert_eq!(
      store.load().await.unwrap().unwrap().credential.key,
      original.credential.key
    );
    // The journal stays until disconnect has revoked the successor too.
    assert_eq!(
      store.pending().await.unwrap().unwrap().successor_key,
      "stella_dr_successor"
    );
  }

  #[tokio::test]
  async fn disconnect_revokes_a_successor_committed_after_recovery() {
    let calls = std::sync::Mutex::new(Vec::new());
    let result = revoke_generations(
      vec!["stella_dr_original".into(), "stella_dr_successor".into()],
      |key| {
        calls.lock().unwrap().push(key.clone());
        async move {
          if key == "stella_dr_original" {
            Err(crate::registry::not_connected())
          } else {
            Ok(())
          }
        }
      },
    )
    .await;
    assert!(result.is_ok());
    assert_eq!(
      *calls.lock().unwrap(),
      vec![
        "stella_dr_original".to_string(),
        "stella_dr_successor".to_string()
      ]
    );
  }

  #[tokio::test]
  async fn disconnect_keeps_storage_when_a_successor_revoke_is_unavailable() {
    let result = revoke_generations(
      vec!["stella_dr_original".into(), "stella_dr_successor".into()],
      |key| async move {
        if key == "stella_dr_successor" {
          Err("network unavailable".to_string())
        } else {
          Ok(())
        }
      },
    )
    .await;
    assert_eq!(result.err(), Some("network unavailable".to_string()));
  }

  #[tokio::test]
  async fn disconnect_adopts_a_successor_committed_between_the_probes() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
      Ok(renewal_reply(&original)),
    ]);
    let recovered =
      recover_rotation(&mut store, original, &transport, RecoveryMode::Disconnect)
        .await
        .unwrap();
    assert_eq!(
      transport.requests(),
      vec![
        ("stella_dr_successor".into(), None),
        ("stella_dr_original".into(), None),
        ("stella_dr_successor".into(), None),
      ]
    );
    assert_eq!(recovered.credential.key, "stella_dr_successor");
    assert_eq!(
      store.load().await.unwrap().unwrap().credential.key,
      "stella_dr_successor"
    );
    assert!(store.pending().await.unwrap().is_none());
  }

  #[tokio::test]
  async fn disconnect_clears_only_after_both_generations_are_rejected() {
    let original = fixture("stella_dr_original", 60);
    let mut store = rotation_fixture(original.clone());
    let transport = QueuedRenewal::new(vec![
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
      Err(RenewalFailure::Rejected),
    ]);
    assert_eq!(
      recover_rotation(&mut store, original, &transport, RecoveryMode::Disconnect)
        .await
        .err(),
      Some(RecoveryError::Refused)
    );
    assert_eq!(transport.requests().len(), 3);
    assert!(store.load().await.unwrap().is_none());
    assert!(store.pending().await.unwrap().is_none());
  }

  #[tokio::test]
  async fn invalid_renewal_identity_or_expiry_preserves_the_original_and_journal() {
    for (invalid, mode) in [
      "user",
      "organization",
      "malformed-expiry",
      "expired",
      "unbounded-expiry",
    ]
    .into_iter()
    .flat_map(|invalid| {
      [
        (invalid, RecoveryMode::Foreground),
        (invalid, RecoveryMode::Disconnect),
        (invalid, RecoveryMode::ProbeOnly),
      ]
    }) {
      let original = fixture("stella_dr_original", 60);
      let mut reply = renewal_reply(&original);
      match invalid {
        "user" => reply.identity.user_id = "other-user".into(),
        "organization" => reply.identity.organization_id = "other-organization".into(),
        "malformed-expiry" => reply.expires_at = "not-a-date".into(),
        "expired" => {
          reply.expires_at =
            (chrono::Utc::now() - chrono::Duration::seconds(60)).to_rfc3339()
        }
        "unbounded-expiry" => {
          reply.expires_at = (chrono::Utc::now()
            + chrono::Duration::seconds(
              policy().credential_lifetime_seconds + policy().clock_skew_seconds + 60,
            ))
          .to_rfc3339()
        }
        _ => unreachable!(),
      }
      let mut store = rotation_fixture(original.clone());
      let probes_original =
        matches!(mode, RecoveryMode::Disconnect | RecoveryMode::ProbeOnly);
      let replies = if probes_original {
        vec![Err(RenewalFailure::Rejected), Ok(reply)]
      } else {
        vec![Ok(reply)]
      };
      let transport = QueuedRenewal::new(replies);
      // An answer for another account or an expiry that is not live is
      // definite, and never saved.
      assert!(matches!(
        recover_rotation(&mut store, original.clone(), &transport, mode).await,
        Err(RecoveryError::InvalidReply(_))
      ));
      let expected = if probes_original {
        vec![
          ("stella_dr_successor".into(), None),
          ("stella_dr_original".into(), None),
        ]
      } else {
        vec![("stella_dr_successor".into(), None)]
      };
      assert_eq!(transport.requests(), expected);
      assert_rotation_pending(&store, &original).await;
    }
  }

  #[tokio::test]
  async fn staging_failure_prevents_any_rotation_network_request() {
    let original = fixture("stella_dr_original", 60);
    let mut store = AccountStore::ReadOnly(Some(original.clone()));
    let transport = QueuedRenewal::new(vec![]);
    assert!(
      rotate_account(
        &mut store,
        original.clone(),
        "stella_dr_successor".into(),
        &transport
      )
      .await
      .is_err()
    );
    assert!(transport.requests().is_empty());
    assert_eq!(
      store.load().await.unwrap().unwrap().credential.key,
      original.credential.key
    );
  }

  #[tokio::test]
  async fn expiration_keeps_only_a_marker_and_explicit_disconnect_resets_it() {
    let original = fixture("stella_dr_original", -60);
    let state = Arc::new(Mutex::new(AccountStore::Fixture(AccountFixture {
      saved: Some(original),
      ..AccountFixture::default()
    })));
    assert!(current(&state).await.unwrap().is_none());
    assert!(expired(&state).await.unwrap());
    let mut store = state.lock().await;
    assert!(store.load().await.unwrap().is_none());
    assert!(store.pending().await.unwrap().is_none());
    let AccountStore::Fixture(fixture) = &*store else {
      panic!("fixture store required")
    };
    assert!(fixture.saved.is_none());
    assert!(fixture.pending.is_none());
    store.clear().await.unwrap();
    assert!(!store.expired().await.unwrap());
    assert!(store.load().await.unwrap().is_none());
    drop(store);
  }

  #[tokio::test]
  async fn storage_failure_after_server_rotation_preserves_restart_recovery() {
    for fault in [StorageFault::Save, StorageFault::ClearRotation] {
      let original = fixture("stella_dr_original", 60);
      let mut store = AccountStore::Fixture(AccountFixture {
        saved: Some(original.clone()),
        fault: Some(fault),
        ..AccountFixture::default()
      });
      let transport = QueuedRenewal::new(vec![Ok(renewal_reply(&original))]);
      assert!(
        rotate_account(
          &mut store,
          original.clone(),
          "stella_dr_successor".into(),
          &transport
        )
        .await
        .is_err()
      );
      assert_eq!(
        store.pending().await.unwrap().unwrap().successor_key,
        "stella_dr_successor"
      );
      let saved = store.load().await.unwrap().unwrap();
      assert_eq!(
        saved.credential.key,
        if matches!(fault, StorageFault::Save) {
          "stella_dr_original"
        } else {
          "stella_dr_successor"
        }
      );
      let mut restarted = AccountStore::Fixture(AccountFixture {
        saved: Some(saved.clone()),
        pending: store.pending().await.unwrap(),
        ..AccountFixture::default()
      });
      let probe = QueuedRenewal::new(vec![Ok(renewal_reply(&original))]);
      let recovered =
        recover_rotation(&mut restarted, saved, &probe, RecoveryMode::ProbeOnly)
          .await
          .unwrap();
      assert_eq!(recovered.credential.key, "stella_dr_successor");
      assert_eq!(probe.requests(), vec![("stella_dr_successor".into(), None)]);
      assert!(restarted.pending().await.unwrap().is_none());
    }
  }
  async fn serve(router: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    base
  }

  #[tokio::test]
  async fn the_server_names_the_key_of_a_new_link_or_is_named_outdated() {
    use crate::device_proof::KeyAlgorithm;
    use axum::{Router, http::StatusCode, routing::get};
    let asked = |status: StatusCode, body: &'static str| async move {
      let router = Router::new().route(
        "/v1/desktop-registry/link-options",
        get(move || async move { (status, body) }),
      );
      link_key_algorithm(&serve(router).await).await
    };
    let ok = StatusCode::OK;
    assert_eq!(
      asked(ok, r#"{"keyAlgorithm":"ML-DSA-65"}"#).await,
      Ok(KeyAlgorithm::MlDsa65)
    );
    assert_eq!(
      asked(ok, r#"{"keyAlgorithm":"ES256"}"#).await,
      Ok(KeyAlgorithm::Es256)
    );
    // An older server has no such route, or answers without the algorithm.
    assert_eq!(
      link_key_algorithm(&serve(Router::new()).await).await,
      Err(PrepareError::ServerOutdated)
    );
    for body in ["{}", "<html></html>"] {
      assert_eq!(asked(ok, body).await, Err(PrepareError::ServerOutdated));
    }
    // A server that is down or newer is never called outdated.
    assert_eq!(
      asked(StatusCode::BAD_GATEWAY, "").await,
      Err("Desktop connection is unavailable".into())
    );
    assert_eq!(
      asked(ok, r#"{"keyAlgorithm":"later"}"#).await,
      Err("Update stella desktop".into())
    );
  }

  #[tokio::test]
  async fn only_an_answer_the_server_did_not_write_is_a_proxy_refusal() {
    use axum::{Router, http::StatusCode, routing::get};
    for (status, content_type, expected) in [
      (StatusCode::BAD_REQUEST, "text/html", true),
      (
        StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
        "text/html",
        true,
      ),
      (
        StatusCode::BAD_REQUEST,
        "application/json; charset=utf-8",
        false,
      ),
      (StatusCode::UNAUTHORIZED, "text/html", false),
      (StatusCode::OK, "text/html", false),
    ] {
      let base = serve(Router::new().route(
        "/",
        get(move || async move { (status, [("content-type", content_type)], "") }),
      ))
      .await;
      let response = crate::http_client::DesktopHttpClient::new(
        crate::http_client::HttpClientOptions::default(),
      )
      .unwrap()
      .get(base)
      .send()
      .await
      .unwrap();
      assert_eq!(
        refused_by_proxy(&response),
        expected,
        "{status} {content_type}"
      );
    }
  }

  #[test]
  fn an_open_link_request_keeps_its_stored_key() {
    let key = crate::device_proof::DeviceKey::fixture();
    let now = monotonic_now();
    let (mut connection, _) = new_browser_connection_with_key(
      "https://api.stll.app",
      "https://my.stll.app",
      ChallengeKey::Stored(key.clone()),
      now,
    )
    .unwrap();
    let held = |connection: &BrowserConnection, now| {
      BrowserConnection::held_key(Some(connection), now)
        .map(|key| key.thumbprint().unwrap())
    };
    let jkt = Some(key.thumbprint().unwrap());
    assert_eq!(held(&connection, now), jkt);
    assert_eq!(held(&connection, connection.expires_at), None);
    connection.redemption = LinkRedemption::Redeeming;
    assert_eq!(held(&connection, now), jkt);
    assert_eq!(held(&connection, connection.expires_at), jkt);
    connection.redemption = LinkRedemption::Failed(DesktopLinkFailure::Declined);
    assert_eq!(held(&connection, now), None);
    assert!(BrowserConnection::held_key(None, now).is_none());
  }

  #[test]
  fn account_link_protocol_matches_the_api_policy_and_advertised_capability() {
    assert!(
      crate::types::BRIDGE_CAPABILITIES
        .contains(&format!("account-link.v{}", policy().link_protocol).as_str())
    );
    let source =
      include_str!("../../../../packages/api-contract/src/desktop-registry.ts");
    assert!(source.contains(&format!("\"{ACCOUNT_PROTOCOL_HEADER}\"")));
    let keys =
      include_str!("../../../../packages/api-contract/src/desktop-link-key.ts");
    assert!(
      keys.contains(r#"DESKTOP_LINK_KEY_ALGORITHMS = ["ML-DSA-65", "ES256"] as const"#)
    );
  }
}
