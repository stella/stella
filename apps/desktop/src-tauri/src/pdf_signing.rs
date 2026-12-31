//! Signing a PDF with a certificate that never leaves the user's keychain or
//! certificate store.
//!
//! The web app hands the desktop a one-shot handoff token over a deep link.
//! Redeeming it yields a short-lived session token, and the desktop then runs
//! the signature in two round trips: the API turns the chosen certificate
//! into the bytes to sign, the keychain signs them, the API embeds the
//! signature and stores the result as a new version.
//!
//! Rust owns the flow end to end; the dialog picks a certificate and reports
//! what happened. The session token lives in this module's stack for the
//! length of one flow: it is never persisted, never logged, and never reaches
//! the webview.

use crate::logging::best_effort;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use stella_desktop_pkcs11::protocol::{Pin, PinEntry, PinRetries};
use stella_desktop_signing_core::{
  CloseRequest, PromptOwner, Signer, SigningErrorCode, SigningIdentity, SigningKeyType,
  unix_now,
};
use tauri::AppHandle;
use tokio::sync::{Mutex, oneshot};

use crate::config;
use crate::device_preference::DevicePreference;
use crate::http_client::{DesktopHttpClient, HttpClientOptions};
use crate::pkcs11_signing::{
  CODE_TOKEN_SIGNING_FAILED, CODE_TOKEN_TIMEOUT, CODE_TOKEN_UNREADABLE, DriverNotice,
  HelperFailure, TokenIdentity, TokenScan, TokenSource,
};
use crate::session_manager::SessionManager;
use crate::types::{ErrorResponse, is_safe_session_id};

/// The certificate and signature phases each run a PDF signing pass on the
/// server, which is slower than a plain request.
const SIGNING_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const CANCEL_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the picker may sit unanswered. The session token outlives it, so
/// a user who steps away loses the dialog rather than a half-open session.
const DIALOG_TIMEOUT: Duration = Duration::from_secs(300);
/// What must be left of the session for a finalization to be worth starting:
/// a retry offered closer to the expiry than this would only meet an expired
/// token.
const EXPIRY_MARGIN: Duration = Duration::from_secs(30);
/// Enumerating the keychain is local work; a wait past this means the
/// keychain is wedged.
const IDENTITY_LISTING_TIMEOUT: Duration = Duration::from_secs(20);
/// Signing blocks on the user's keychain consent prompt the first time this
/// binary uses a key.
const SIGNING_TIMEOUT: Duration = Duration::from_secs(180);
/// How long the confirmed version number stays on screen before the dialog is
/// taken down.
const SIGNED_DIALOG_LINGER: Duration = Duration::from_secs(2);
/// Finalizations the dialog offers before giving up. The API caps attempts
/// at the same number and closes the session after the last one.
const MAX_FINALIZE_ATTEMPTS: u32 = 3;

pub const DIALOG_LABEL: &str = "pdf-sign-dialog";
/// The one type the API stores page pictures in.
const PREVIEW_MIME_TYPE: &str = "image/webp";
/// The API caps the picture at 1 MiB; base64 adds a third.
const PREVIEW_MAX_BASE64_BYTES: usize = 1_400_000;
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(10);
const DIALOG_WIDTH: f64 = 420.0;
/// Initial viewport; the page requests its measured content size after rendering.
const DIALOG_HEIGHT: f64 = 640.0;

/// What the platform keeps signing keys in, as the log names it.
#[cfg(target_os = "windows")]
const SIGNING_STORE: &str = "the certificate store";
#[cfg(not(target_os = "windows"))]
const SIGNING_STORE: &str = "the keychain";
/// The same, as the dialog picks its wording by it: a key with a
/// `CertificateStore` variant reads that variant where the store is not a
/// keychain.
#[cfg(target_os = "windows")]
const DIALOG_STORE: &str = "certificateStore";
#[cfg(not(target_os = "windows"))]
const DIALOG_STORE: &str = "keychain";

const DIGEST_ALGORITHM: &str = "SHA-256";
const DIGEST_BYTES: usize = 32;

/// The close reasons the API accepts. The desktop only ever reports the two
/// it can observe on its own; the rest are the API's to set.
const REASON_USER_CANCELLED: &str = "user_cancelled";
const REASON_UNSUPPORTED_PLATFORM: &str = "unsupported_platform";

/// Failures the desktop reports itself, beside the signer's own
/// ([`SigningErrorCode`]) and the API's (`pdf_signing_*`, passed through).
const CODE_NETWORK_UNREACHABLE: &str = "network_unreachable";
const CODE_RESPONSE_UNREADABLE: &str = "response_unreadable";
/// The API refused without a code of its own.
const CODE_REQUEST_FAILED: &str = "request_failed";
/// Reused from the API: the session ran out before the flow could finish.
const CODE_SESSION_EXPIRED: &str = "pdf_signing_session_expired";

/// The dialog's catalogue key for a code the user may see. Every code the
/// desktop produces has one; an API code it does not know falls back to the
/// generic message, shown with the code itself.
const GENERIC_MESSAGE_KEY: &str = "pdfSignErrors.generic";

fn message_key(code: &str) -> &'static str {
  match code {
    "cancelled" => "pdfSignErrors.cancelled",
    "pin_incorrect" => "pdfSignErrors.pinIncorrect",
    "pin_locked" => "pdfSignErrors.pinLocked",
    "token_not_present" => "pdfSignErrors.tokenNotPresent",
    "key_not_found" => "pdfSignErrors.keyNotFound",
    "unsupported_algorithm" => "pdfSignErrors.unsupportedAlgorithm",
    "keychain_locked" => "pdfSignErrors.keychainLocked",
    "keychain_timeout" => "pdfSignErrors.keychainTimeout",
    "authentication_required" => "pdfSignErrors.authenticationRequired",
    "unsupported_platform" => "pdfSignUnsupported",
    "keychain_unavailable" => "pdfSignErrors.keychainUnavailable",
    "signing_failed" => "pdfSignErrors.signingFailed",
    CODE_TOKEN_TIMEOUT => "pdfSignErrors.tokenTimeout",
    CODE_TOKEN_SIGNING_FAILED => "pdfSignErrors.tokenSigningFailed",
    CODE_TOKEN_UNREADABLE => "pdfSignErrors.tokenUnreadable",
    CODE_NETWORK_UNREACHABLE => "pdfSignErrors.networkUnreachable",
    CODE_RESPONSE_UNREADABLE => "pdfSignErrors.responseUnreadable",
    "pdf_signing_session_expired" | "pdf_signing_session_not_found" => {
      "pdfSignErrors.sessionEnded"
    }
    "pdf_signing_permission_revoked" => "pdfSignErrors.permissionRevoked",
    "pdf_signing_base_version_diverged" => "pdfSignErrors.documentChanged",
    "pdf_signing_certificate_rejected"
    | "pdf_signing_certificate_malformed"
    | "pdf_signing_certificate_unsupported_key_type"
    | "pdf_signing_certificate_key_usage_forbids_signing" => {
      "pdfSignErrors.certificateRejected"
    }
    "pdf_signing_certificate_not_yet_valid" => "pdfSignErrors.certificateNotYetValid",
    "pdf_signing_certificate_expired" => "pdfSignErrors.certificateExpired",
    "pdf_signing_certificate_revoked" => "pdfSignErrors.certificateRevoked",
    "pdf_signing_certified_document" => "pdfSignErrors.certifiedDocument",
    "pdf_signing_would_break_signatures" => "pdfSignErrors.wouldBreakSignatures",
    "pdf_signing_stamp_unrenderable" => "pdfSignErrors.stampName",
    "pdf_signing_stamp_overflow" => "pdfSignErrors.stampOverflow",
    "pdf_signing_stamp_placement"
    | "pdf_signing_stamp_off_page"
    | "pdf_signing_stamp_page_not_found"
    | "pdf_signing_stamp_time_zone" => "pdfSignErrors.stampPlacement",
    "pdf_signing_prepare_failed" => "pdfSignErrors.prepareFailed",
    "pdf_signing_signature_invalid" => "pdfSignErrors.signatureInvalid",
    "pdf_signing_certificate_conflict"
    | "pdf_signing_certificate_missing"
    | "pdf_signing_signature_conflict"
    | "pdf_signing_finalize_attempts_exhausted"
    | "pdf_signing_digest_mismatch" => "pdfSignErrors.startAgain",
    "pdf_signing_finalize_unavailable" | "pdf_signing_finalize_in_progress" => {
      "pdfSignErrors.temporarilyUnavailable"
    }
    "pdf_signing_edit_session_open" => "pdfSignErrors.editSessionOpen",
    "pdf_signing_failed" => "pdfSignErrors.embedFailed",
    _ => GENERIC_MESSAGE_KEY,
  }
}

/// The single in-flight dialog's channels. One window label means one flow at
/// a time, so a second deep link is turned away rather than stacked.
static DIALOG_BRIDGE: std::sync::Mutex<Option<DialogBridge>> =
  std::sync::Mutex::new(None);

/// The first page of the document in the open dialog, on its way from the API.
/// The dialog takes it once; a new flow replaces what an old one left.
static DIALOG_PREVIEW: std::sync::Mutex<Option<oneshot::Receiver<DocumentPreview>>> =
  std::sync::Mutex::new(None);

struct DialogBridge {
  choice: oneshot::Sender<DialogChoice>,
  outcome: oneshot::Receiver<PdfSignResult>,
}

/// What the dialog's buttons mean to the flow.
pub enum DialogChoice {
  /// `pin` is typed for a token without a PIN pad, and `None` otherwise.
  Sign {
    identity_id: String,
    pin: Option<Pin>,
  },
  /// Finalize again with the signature already made: no new PIN.
  Retry,
  Cancel,
}

/// The dialog's request, as it arrives from the webview.
#[derive(serde::Deserialize)]
#[serde(
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  tag = "action"
)]
pub enum PdfSignDialogResponse {
  Sign {
    identity_id: String,
    #[serde(default)]
    pin: Option<Pin>,
  },
  Retry,
  Cancel,
}

/// What the dialog renders once the flow is done.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(
  rename_all = "camelCase",
  rename_all_fields = "camelCase",
  tag = "status"
)]
pub enum PdfSignResult {
  Cancelled,
  Signed {
    version_number: i64,
  },
  /// `code` names the failure; `message_key` is the dialog catalogue's
  /// wording for it (the generic one, shown with the code, for a code the
  /// desktop does not know). `retry_within_ms`: the API kept the session and
  /// the signature, so the dialog offers to finalize again for that long.
  Failed {
    code: String,
    message_key: &'static str,
    retry_within_ms: Option<u64>,
  },
  /// The token refused the PIN: the dialog asks for it again, warning by
  /// `pin_retries` how close the card is to locking.
  PinRejected {
    message_key: &'static str,
    pin_retries: PinRetries,
  },
}

impl PdfSignResult {
  fn failed(code: &str, retry_within: Option<Duration>) -> Self {
    Self::Failed {
      code: code.to_string(),
      message_key: message_key(code),
      retry_within_ms: retry_within
        .map(|window| u64::try_from(window.as_millis()).unwrap_or(u64::MAX)),
    }
  }
}

/// Why the dialog opened at all: what it can offer the user.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum DialogState {
  /// At least one stored identity can sign.
  Ready,
  /// A supported platform, but nothing in its store to sign with.
  NoIdentities,
  /// The store could not be read: locked, wedged or refusing.
  KeychainUnavailable,
  /// No signer on this platform: signing is not available at all.
  UnsupportedPlatform,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DialogIdentity {
  id: String,
  label: String,
  issuer: Option<String>,
  /// `YYYY-MM-DD`; the dialog formats it in the app's language.
  expires_on: String,
  /// The smart card or token the key is on, for one the desktop reaches
  /// through its PKCS #11 driver; `None` for the platform store's own.
  token: Option<DialogToken>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DialogToken {
  label: String,
  pin_entry: PinEntry,
  pin_retries: PinRetries,
}

impl From<&OfferedIdentity> for DialogIdentity {
  fn from(OfferedIdentity { identity, provider }: &OfferedIdentity) -> Self {
    Self {
      id: identity.id.clone(),
      label: identity.label.clone(),
      issuer: identity.issuer.clone(),
      expires_on: identity.expires_on.clone(),
      token: match provider {
        Provider::Store => None,
        Provider::Pkcs11(source) => Some(DialogToken {
          label: source.token_label.clone(),
          pin_entry: source.pin_entry,
          pin_retries: source.pin_retries,
        }),
      },
    }
  }
}

/// The picker as the open dialog re-reads it, so a card inserted or removed
/// after the dialog opened shows up without reopening it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialogListing {
  state: DialogState,
  state_message_key: Option<&'static str>,
  identities: Vec<DialogIdentity>,
  driver_notices: Vec<DriverNotice>,
  card_scan: CardScanOutcome,
}

/// How the last card scan went, which `state` does not tell while another
/// certificate can sign.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum CardScanOutcome {
  Read,
  Failed,
}

impl DialogListing {
  fn of(listing: &OfferedListing) -> Self {
    let (state, state_message_key) = listing.state();
    Self {
      state,
      state_message_key,
      identities: listing
        .identities
        .as_ref()
        .map(|offered| offered.iter().map(DialogIdentity::from).collect())
        .unwrap_or_default(),
      driver_notices: listing.driver_notices.clone(),
      card_scan: match listing.token_failure {
        None => CardScanOutcome::Read,
        Some(_) => CardScanOutcome::Failed,
      },
    }
  }
}

/// Where the dialog's certificates come from. The platform store is cheap
/// to read and is read again on every refresh. The cards are scanned only
/// when the dialog opens and when the user asks for a rescan, since a scan
/// starts the PKCS #11 helper, which loads card vendors' modules.
trait CertificateSources {
  async fn store(&self) -> Result<Vec<SigningIdentity>, SigningErrorCode>;
  async fn cards(&self) -> Result<TokenScan, HelperFailure>;
  /// The certificate that signed last on this computer, by its id.
  fn last_used(&self) -> Option<String>;
}

/// Which certificate signed last: its fingerprint alone, which names it to
/// the picker and says nothing about its holder.
const LAST_USED_FILE: &str = "signing-certificate";

fn last_used_preference() -> DevicePreference {
  DevicePreference::in_app_data(LAST_USED_FILE)
}

/// This computer's store and its installed card drivers.
struct InstalledSources;

impl CertificateSources for InstalledSources {
  async fn store(&self) -> Result<Vec<SigningIdentity>, SigningErrorCode> {
    list_identities().await
  }

  async fn cards(&self) -> Result<TokenScan, HelperFailure> {
    crate::pkcs11_signing::scan(
      unix_now(),
      crate::pkcs11_module_setting::chosen_module(),
    )
    .await
  }

  fn last_used(&self) -> Option<String> {
    last_used_preference().read()
  }
}

/// What the last card scan found.
#[derive(Clone, Debug, Default)]
struct CardScan {
  tokens: Vec<TokenIdentity>,
  notices: Vec<DriverNotice>,
  /// The dialog code for cards that could not be listed, if they could not.
  /// `tokens` is then what the last scan that worked found.
  failure: Option<&'static str>,
}

impl CardScan {
  /// A scan that failed says nothing about the cards, so the certificates
  /// `last` found stay offered; signing asks the card itself.
  fn or_tokens_of(self, last: CardScan) -> Self {
    match self.failure {
      None => self,
      Some(_) => Self {
        tokens: last.tokens,
        ..self
      },
    }
  }
}

/// The open dialog's last card scan, with the flow that took it: set when
/// the dialog opens, replaced by a rescan, read by the store's refresh and by
/// the signature, and cleared when the flow ends. `None` while no signing
/// flow runs.
static CARD_SCAN: std::sync::Mutex<Option<FlowCardScan>> = std::sync::Mutex::new(None);
/// Numbers the signing flows, so a scan or a cleanup that outlives its flow
/// cannot touch the next flow's scan.
static NEXT_CARD_SCAN_FLOW: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
struct FlowCardScan {
  flow: u64,
  cards: CardScan,
}

fn current_card_scan() -> CardScan {
  let scan = CARD_SCAN.lock().unwrap_or_else(|e| e.into_inner()).clone();
  scan.map(|scan| scan.cards).unwrap_or_default()
}

/// The flow whose dialog holds the card scan, if a flow runs.
fn card_scan_flow() -> Option<u64> {
  let scan = CARD_SCAN.lock().unwrap_or_else(|e| e.into_inner());
  scan.as_ref().map(|scan| scan.flow)
}

/// Replace `flow`'s scan. A scan that outlived its flow is dropped, even when
/// another flow has started since.
fn remember_card_scan(flow: u64, cards: CardScan) {
  let mut scan = CARD_SCAN.lock().unwrap_or_else(|e| e.into_inner());
  if let Some(current) = scan.as_mut().filter(|current| current.flow == flow) {
    current.cards = cards;
  }
}

/// Holds the flow's card scan, and clears it however the flow ends.
struct CardScanGuard {
  flow: u64,
}

impl CardScanGuard {
  fn start(cards: CardScan) -> Self {
    let flow = NEXT_CARD_SCAN_FLOW.fetch_add(1, Ordering::Relaxed);
    *CARD_SCAN.lock().unwrap_or_else(|e| e.into_inner()) =
      Some(FlowCardScan { flow, cards });
    Self { flow }
  }
}

impl Drop for CardScanGuard {
  fn drop(&mut self) {
    let mut scan = CARD_SCAN.lock().unwrap_or_else(|e| e.into_inner());
    if scan.as_ref().is_some_and(|scan| scan.flow == self.flow) {
      *scan = None;
    }
  }
}

/// Scan the cards once, keeping the driver notices when the helper fails.
async fn scan_cards(sources: &impl CertificateSources) -> CardScan {
  let scan = sources.cards().await.unwrap_or_else(|failure| TokenScan {
    failure: Some(failure),
    ..TokenScan::default()
  });
  let failure = match &scan.failure {
    None => None,
    Some(HelperFailure::Missing) => {
      tracing::warn!(
        "a smart card driver is installed, but this build has no PKCS #11 helper"
      );
      None
    }
    Some(HelperFailure::TimedOut) => {
      tracing::warn!("smart card tokens could not be listed in time");
      Some(CODE_TOKEN_TIMEOUT)
    }
    Some(error @ HelperFailure::Failed(_)) => {
      tracing::warn!(error = %error, "smart card tokens could not be listed");
      Some(CODE_TOKEN_UNREADABLE)
    }
  };
  CardScan {
    tokens: scan.identities,
    notices: scan.notices,
    failure,
  }
}

/// The store as it reads now beside the cards as `cards` found them. It
/// never starts the helper.
async fn refreshed_listing(
  sources: &impl CertificateSources,
  cards: &CardScan,
) -> OfferedListing {
  merge_listing(sources.store().await, cards, sources.last_used().as_deref())
}

/// The store and the cards, both read anew; the scan is returned to be
/// kept for the refreshes and the signature that follow. `last_scan` is asked
/// only once the cards were scanned, so it answers with the newest one kept.
async fn rescanned_listing(
  sources: &impl CertificateSources,
  last_scan: impl FnOnce() -> CardScan,
) -> (OfferedListing, CardScan) {
  let (store, scanned) = tokio::join!(sources.store(), scan_cards(sources));
  let cards = scanned.or_tokens_of(last_scan());
  let last_used = sources.last_used();
  (merge_listing(store, &cards, last_used.as_deref()), cards)
}

/// The picker as the open dialog's three-second refresh reads it: the store
/// anew, the cards as last scanned.
pub async fn dialog_listing() -> DialogListing {
  DialogListing::of(&refreshed_listing(&InstalledSources, &current_card_scan()).await)
}

/// The picker after the dialog's Rescan button scanned the cards again.
pub async fn rescan_dialog_listing() -> DialogListing {
  // The scan belongs to the flow that asked for it; it is dropped if that
  // flow ends while the helper runs.
  let flow = card_scan_flow();
  let (listing, cards) = rescanned_listing(&InstalledSources, current_card_scan).await;
  if let Some(flow) = flow {
    remember_card_scan(flow, cards);
  }
  DialogListing::of(&listing)
}

/// The chosen certificate as it is at the moment of signing. The store is
/// read again, so one removed since the last refresh does not reach the
/// signature. A card's certificate comes from the last scan, with the slot
/// that listed it: the helper looks for it in that slot only.
async fn chosen_identity(
  sources: &impl CertificateSources,
  cards: &CardScan,
  identity_id: &str,
) -> Result<OfferedIdentity, SigningErrorCode> {
  refreshed_listing(sources, cards)
    .await
    .identities?
    .into_iter()
    .find(|offered| offered.identity.id == identity_id)
    .ok_or(SigningErrorCode::KeyNotFound)
}

/// A certificate the picker offers, and who signs with its key.
struct OfferedIdentity {
  identity: SigningIdentity,
  provider: Provider,
}

enum Provider {
  /// The keychain, or the Windows certificate store.
  Store,
  /// A smart card or token, through its vendor's PKCS #11 module.
  Pkcs11(TokenSource),
}

/// The platform store's identities, then each token identity the store does
/// not already hold. A card whose certificate the keychain also shows (a
/// CryptoTokenKit driver beside the PKCS #11 one) signs through the
/// keychain, which owns the PIN prompt for it.
fn merge_identities(
  store: Vec<SigningIdentity>,
  tokens: Vec<TokenIdentity>,
) -> Vec<OfferedIdentity> {
  let mut offered: Vec<OfferedIdentity> = store
    .into_iter()
    .map(|identity| OfferedIdentity {
      identity,
      provider: Provider::Store,
    })
    .collect();
  for token in tokens {
    if offered
      .iter()
      .any(|existing| existing.identity.id == token.identity.id)
    {
      continue;
    }
    offered.push(OfferedIdentity {
      identity: token.identity,
      provider: Provider::Pkcs11(token.source),
    });
  }
  offered
}

/// Everything the dialog renders. The session token is deliberately absent:
/// it stays in Rust for the length of the flow.
struct DialogContent<'a> {
  /// The API asking for the signature, shown so the user sees who asks.
  api_base_url: &'a str,
  document_name: &'a str,
  /// Where the signature will be visible, so consent covers what shows.
  stamp_page_number: Option<i64>,
  identities: &'a [OfferedIdentity],
  /// Drivers the user has to install or update before their card can sign.
  driver_notices: &'a [DriverNotice],
  state: DialogState,
  /// Why the keychain could not be read, for `KeychainUnavailable`.
  state_message_key: Option<&'static str>,
  version_number: i64,
  workspace_name: &'a str,
}

/// Hand the dialog's choice to the waiting flow and take the channel the flow
/// reports back on. `None` when no flow is waiting: a second click, or a
/// dialog that outlived the flow that opened it.
pub fn submit_dialog_choice(
  choice: DialogChoice,
) -> Option<oneshot::Receiver<PdfSignResult>> {
  let bridge = DIALOG_BRIDGE
    .lock()
    .unwrap_or_else(|e| e.into_inner())
    .take()?;
  bridge.choice.send(choice).ok()?;
  Some(bridge.outcome)
}

/// Release a dialog that was closed with the window control rather than with
/// a button, so the flow does not wait out its timeout.
fn cancel_dialog() {
  let bridge = DIALOG_BRIDGE
    .lock()
    .unwrap_or_else(|e| e.into_inner())
    .take();
  if let Some(bridge) = bridge
    && bridge.choice.send(DialogChoice::Cancel).is_err()
  {
    tracing::debug!("PDF signing dialog choice had no waiter");
  }
}

fn reserve_dialog(bridge: DialogBridge) -> Result<(), ()> {
  let mut guard = DIALOG_BRIDGE.lock().unwrap_or_else(|e| e.into_inner());
  if guard.is_some() {
    return Err(());
  }
  *guard = Some(bridge);
  drop(guard);
  Ok(())
}

// --- Wire types ---

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedeemResponse {
  identity: crate::types::DesktopAccountIdentity,
  session_id: String,
  session_token: String,
  api_base_url: String,
  document_name: String,
  version_number: i64,
  workspace_name: String,
  /// 1-based page of the visible stamp; absent or null signs invisibly.
  #[serde(default)]
  stamp_page_number: Option<i64>,
  /// When the session token stops working (RFC 3339). Every wait is capped
  /// by it; absent, the waits keep their own limits.
  #[serde(default)]
  expires_at: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CertificateRequest<'a> {
  session_token: &'a str,
  certificate: String,
  certificate_chain: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CertificateResponse {
  digest_hex: String,
  digest_algorithm: String,
  signature_algorithm: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SignatureRequest<'a> {
  session_token: &'a str,
  signature: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignatureResponse {
  version_number: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CancelRequest<'a> {
  session_token: &'a str,
  reason: &'a str,
}

/// A failed step, and what is left of the session it failed in.
#[derive(Debug)]
struct StepError {
  /// What the dialog tells the user: see [`message_key`].
  code: String,
  /// What happened, in English, for the log only.
  detail: String,
  /// Still open, so the desktop must cancel it if it gives up.
  session_left_open: bool,
  /// Still open with the signature kept: finalizing again may succeed.
  retryable: bool,
}

impl StepError {
  /// A local failure: nothing reached the API, so the session is still open.
  fn local(code: &str, detail: String) -> Self {
    Self {
      code: code.to_string(),
      detail,
      session_left_open: true,
      retryable: false,
    }
  }

  /// The API may or may not have the signature; either way posting it again
  /// is safe, since the API only ever accepts the one it verified first.
  fn retryable(code: String, detail: String) -> Self {
    Self {
      code,
      detail,
      session_left_open: true,
      retryable: true,
    }
  }

  /// The API refused with `code`; `session_left_open` unless the status says
  /// it closed the session itself.
  fn rejected(rejection: ApiRejection, status: reqwest::StatusCode) -> Self {
    Self {
      code: rejection.code,
      detail: rejection.detail,
      session_left_open: !api_closed_session(status),
      retryable: false,
    }
  }

  /// The API answered successfully with a body this build cannot read;
  /// whatever it did, it did.
  fn unreadable(detail: String) -> Self {
    Self {
      code: CODE_RESPONSE_UNREADABLE.to_string(),
      detail,
      session_left_open: false,
      retryable: false,
    }
  }
}

/// How long is left of a session that expires at `expires_at` (RFC 3339), as
/// of `now`; `None` when the API did not say or said something unreadable.
fn session_time_left(
  expires_at: Option<&str>,
  now: chrono::DateTime<chrono::Utc>,
) -> Option<Duration> {
  let expires_at = chrono::DateTime::parse_from_rfc3339(expires_at?).ok()?;
  Some(
    expires_at
      .with_timezone(&chrono::Utc)
      .signed_duration_since(now)
      .to_std()
      .unwrap_or(Duration::ZERO),
  )
}

/// How long the dialog may wait on the user: `limit`, cut so that what the
/// user then starts can still finish inside the session. `None` when too
/// little is left to start anything.
fn wait_window(limit: Duration, time_left: Option<Duration>) -> Option<Duration> {
  match time_left {
    None => Some(limit),
    Some(left) => left
      .checked_sub(EXPIRY_MARGIN)
      .filter(|usable| !usable.is_zero())
      .map(|usable| usable.min(limit)),
  }
}

/// The statuses the API answers with only after closing the session itself:
/// gone, diverged from the base version, or a certificate it will not accept.
/// Anything else (a timeout, a gateway error) leaves the session open for the
/// desktop to cancel.
fn api_closed_session(status: reqwest::StatusCode) -> bool {
  matches!(status.as_u16(), 404 | 409 | 410 | 413 | 422)
}

/// The status the API finalizes with when it kept the session open and the
/// signature with it, for a retry.
fn api_kept_signature(status: reqwest::StatusCode) -> bool {
  status == reqwest::StatusCode::SERVICE_UNAVAILABLE
}

/// Whether `api_base_url` names a loopback host (`localhost`, 127.0.0.0/8,
/// `::1`).
fn is_loopback_api(api_base_url: &str) -> bool {
  let Ok(parsed) = reqwest::Url::parse(api_base_url) else {
    return false;
  };
  let Some(host) = parsed.host_str() else {
    return false;
  };
  let host = host.trim_start_matches('[').trim_end_matches(']');
  host.eq_ignore_ascii_case("localhost")
    || host
      .parse::<std::net::IpAddr>()
      .is_ok_and(|address| address.is_loopback())
}

/// Whether an API origin may ask this desktop for a signature.
///
/// Stricter than opening a document: a signature is produced from whatever
/// digest the API hands over, so a local process that merely listens on the
/// development port must not be able to ask for one. Loopback APIs count
/// only in development builds or once the user approved them explicitly as
/// a self-hosted stella; everything else must be a built-in API or such an
/// approved one.
fn trusted_for_signing(
  api_base_url: &str,
  built_in: &std::collections::HashSet<String>,
  approved_by_user: bool,
  development_build: bool,
) -> bool {
  if approved_by_user {
    return true;
  }
  if is_loopback_api(api_base_url) {
    return development_build;
  }
  built_in.contains(api_base_url)
}

pub async fn api_trusted_for_signing(
  manager: &Mutex<SessionManager>,
  api_base_url: &str,
) -> bool {
  let approved_by_user = manager
    .lock()
    .await
    .is_trusted_self_host_api_base_url(api_base_url);
  trusted_for_signing(
    api_base_url,
    &config::resolve_trusted_api_base_urls(),
    approved_by_user,
    cfg!(debug_assertions),
  )
}

/// Entry point from the deep-link handler.
pub async fn redeem_and_sign(
  manager: Arc<Mutex<SessionManager>>,
  app_handle: AppHandle,
  api_base_url: String,
  handoff_token: String,
  handoff: &crate::updater::HandoffReservation<'static>,
) -> Result<(), crate::handoff::Stop> {
  // The handoff token travels in the request body; a redirect would replay it
  // to another origin, so handoff requests never follow one.
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: None,
  })
  .map_err(|e| format!("stella desktop could not start the signing client: {e}"))?;

  let (redeemed, account) =
    crate::handoff::redeem::<RedeemResponse>(crate::handoff::RedeemOptions {
      app: &app_handle,
      handoff,
      target: crate::handoff::Target::PdfSigning,
      api_base_url: &api_base_url,
      token: &handoff_token,
    })
    .await?;
  crate::deep_link::ensure_handoff_identity(&redeemed.identity, &account.identity)?;
  if !is_safe_session_id(&redeemed.session_id) {
    return Err(String::from("Invalid PDF signing session payload.").into());
  }
  // The API names the origin the session lives on; it only counts if the user
  // already trusts it, exactly as the deep link's own origin had to.
  let session_api_base_url =
    config::normalize_self_host_api_base_url(&redeemed.api_base_url).map_err(
      crate::logging::with_cause_logged("Invalid PDF signing API URL."),
    )?;
  if session_api_base_url != api_base_url {
    return Err(crate::handoff::Failure::AccountMismatch.into());
  }
  if !api_trusted_for_signing(&manager, &session_api_base_url).await {
    return Err(crate::handoff::Failure::UntrustedServer.into());
  }

  let session = SigningSession {
    api_base_url: session_api_base_url,
    client,
    expires: session_time_left(redeemed.expires_at.as_deref(), chrono::Utc::now())
      .map(|left| tokio::time::Instant::now() + left),
    id: redeemed.session_id,
    token: redeemed.session_token,
  };

  // The cards are scanned once here; the dialog's refresh re-reads only the
  // store, and its Rescan button scans the cards again.
  let (listing, cards) = rescanned_listing(&InstalledSources, CardScan::default).await;
  let (state, state_message_key) = listing.state();
  let OfferedListing {
    identities,
    driver_notices,
    ..
  } = listing;
  let identities = identities.unwrap_or_default();

  if let Err(error) =
    crate::deep_link::recheck_handoff_account(&app_handle, &account).await
  {
    session.cancel(REASON_USER_CANCELLED).await;
    return Err(error);
  }

  let (choice_sender, choice_receiver) = oneshot::channel();
  let (outcome_sender, outcome_receiver) = oneshot::channel();
  if reserve_dialog(DialogBridge {
    choice: choice_sender,
    outcome: outcome_receiver,
  })
  .is_err()
  {
    session.cancel(REASON_USER_CANCELLED).await;
    return Err(crate::handoff::Failure::AlreadyOpen.into());
  }
  // Only the flow that holds the dialog keeps a card scan, until it ends.
  let _card_scan = CardScanGuard::start(cards);

  let content = DialogContent {
    api_base_url: &session.api_base_url,
    document_name: &redeemed.document_name,
    identities: &identities,
    driver_notices: &driver_notices,
    stamp_page_number: redeemed.stamp_page_number,
    state,
    state_message_key,
    version_number: redeemed.version_number,
    workspace_name: &redeemed.workspace_name,
  };
  let (window, prompt_owner) = match open_dialog(&app_handle, content, &session) {
    Ok(opened) => opened,
    Err(error) => {
      cancel_dialog();
      session.cancel(REASON_USER_CANCELLED).await;
      return Err(error.into());
    }
  };

  // A session with too little left to sign in still opens the dialog, which
  // then closes at once: the user sees the flow ended rather than nothing.
  let picker_window =
    wait_window(DIALOG_TIMEOUT, session.time_left()).unwrap_or_default();
  let choice = match tokio::time::timeout(picker_window, choice_receiver).await {
    Ok(Ok(choice)) => choice,
    // A dropped sender or an expired dialog both mean nobody chose.
    _ => {
      cancel_dialog();
      DialogChoice::Cancel
    }
  };

  let (identity_id, pin) = match choice {
    DialogChoice::Sign { identity_id, pin } => (identity_id, pin),
    // Nothing has been signed yet, so there is nothing to retry: a stray
    // retry reads as the user walking away.
    DialogChoice::Retry | DialogChoice::Cancel => {
      let reason = match state {
        DialogState::UnsupportedPlatform => REASON_UNSUPPORTED_PLATFORM,
        DialogState::KeychainUnavailable
        | DialogState::NoIdentities
        | DialogState::Ready => REASON_USER_CANCELLED,
      };
      session.cancel(reason).await;
      if outcome_sender.send(PdfSignResult::Cancelled).is_err() {
        tracing::debug!("PDF signing outcome had no waiter");
      }
      best_effort(window.close(), "PDF signing window could not be closed");
      return Ok(());
    }
  };

  // The dialog re-lists while it is open, so the choice may be a card
  // inserted since it opened; and a certificate removed since the last
  // listing must not reach the signature. The store as it is now and the
  // last card scan decide.
  let offered = match chosen_identity(
    &InstalledSources,
    &current_card_scan(),
    &identity_id,
  )
  .await
  {
    Ok(offered) => offered,
    Err(code) => {
      session.cancel(REASON_USER_CANCELLED).await;
      if outcome_sender
        .send(PdfSignResult::failed(code.as_str(), None))
        .is_err()
      {
        tracing::debug!("PDF signing outcome had no waiter");
      }
      // The dialog already shows the failure it was sent.
      return Err(crate::handoff::Stop::Presented(
        "stella desktop could not find the chosen certificate.".into(),
      ));
    }
  };

  if let Err(error) =
    crate::deep_link::recheck_handoff_account(&app_handle, &account).await
  {
    session.cancel(REASON_USER_CANCELLED).await;
    if outcome_sender.send(PdfSignResult::Cancelled).is_err() {
      tracing::debug!("PDF signing outcome had no waiter");
    }
    best_effort(window.close(), "PDF signing window could not be closed");
    return Err(error);
  }

  let digest = match request_digest(&session, &offered.identity).await {
    Ok(digest) => digest,
    Err(error) => {
      report_failure(&session, error, outcome_sender).await;
      return Ok(());
    }
  };
  let (signed, outcome_sender) = match &offered.provider {
    Provider::Store => (
      sign_digest(
        prompt_owner.clone(),
        offered.identity.id.clone(),
        digest,
        offered.identity.key_type,
      )
      .await
      .map_err(SigningStop::Failed),
      outcome_sender,
    ),
    // A dialog closed while the digest was prepared is a user who walked
    // away: the token is not asked, as the store's owner would not ask the
    // store.
    Provider::Pkcs11(_) if prompt_owner.while_open(|_| Ok(())).is_err() => {
      (Err(SigningStop::Cancelled), outcome_sender)
    }
    Provider::Pkcs11(source) => {
      let (signed, outcome_sender) = sign_on_token(TokenSigning {
        session: &session,
        source,
        identity: &offered.identity,
        digest: &digest,
        pin,
        outcome_sender,
      })
      .await;
      // The token signs outside the window's hold (a PIN pad can wait a
      // while), so a dialog closed meanwhile is a user who walked away: the
      // signature is not submitted, as a closed PIN prompt would not be.
      match signed {
        Ok(_) if prompt_owner.while_open(|_| Ok(())).is_err() => {
          (Err(SigningStop::Cancelled), outcome_sender)
        }
        signed => (signed, outcome_sender),
      }
    }
  };
  let signature = match signed {
    Ok(signature) => signature,
    Err(SigningStop::Failed(error)) => {
      report_failure(&session, error, outcome_sender).await;
      return Ok(());
    }
    Err(SigningStop::Cancelled) => {
      session.cancel(REASON_USER_CANCELLED).await;
      if outcome_sender.send(PdfSignResult::Cancelled).is_err() {
        tracing::debug!("PDF signing outcome had no waiter");
      }
      best_effort(window.close(), "PDF signing window could not be closed");
      return Ok(());
    }
  };

  let mut outcome_sender = outcome_sender;
  let mut attempt = 1;
  loop {
    let error = match finalize(&session, &signature).await {
      Ok(version_number) => {
        best_effort(
          last_used_preference().write(&offered.identity.id),
          "the certificate that signed could not be remembered",
        );
        if outcome_sender
          .send(PdfSignResult::Signed { version_number })
          .is_err()
        {
          tracing::debug!("PDF signing outcome had no waiter");
        }
        // The dialog is the receipt: it stays up long enough to be read,
        // then Rust takes it down. A webview cannot close a window it did
        // not open.
        tokio::time::sleep(SIGNED_DIALOG_LINGER).await;
        best_effort(window.close(), "PDF signing window could not be closed");
        return Ok(());
      }
      Err(error) => error,
    };
    if !error.retryable || attempt >= MAX_FINALIZE_ATTEMPTS {
      report_failure(&session, error, outcome_sender).await;
      return Ok(());
    }
    // A retry the session would not live to finish is not offered: the
    // user is told the session ended, and it is closed.
    let Some(retry_window) = wait_window(DIALOG_TIMEOUT, session.time_left()) else {
      tracing::warn!(error = %error.detail, "PDF signing session too close to expiry to retry");
      report_failure(
        &session,
        StepError::local(CODE_SESSION_EXPIRED, error.detail),
        outcome_sender,
      )
      .await;
      return Ok(());
    };

    // The next choice needs a bridge before the dialog learns it may retry,
    // or a quick click would find nothing waiting for it.
    let (choice_sender, choice_receiver) = oneshot::channel();
    let (next_outcome_sender, next_outcome_receiver) = oneshot::channel();
    if reserve_dialog(DialogBridge {
      choice: choice_sender,
      outcome: next_outcome_receiver,
    })
    .is_err()
    {
      report_failure(&session, error, outcome_sender).await;
      return Ok(());
    }
    tracing::warn!(error = %error.detail, attempt, "PDF signing will be retried");
    if outcome_sender
      .send(PdfSignResult::failed(&error.code, Some(retry_window)))
      .is_err()
    {
      tracing::debug!("PDF signing outcome had no waiter");
    }
    outcome_sender = next_outcome_sender;

    match tokio::time::timeout(retry_window, choice_receiver).await {
      Ok(Ok(DialogChoice::Retry)) => attempt += 1,
      Ok(_) => {
        cancel_dialog();
        session.cancel(REASON_USER_CANCELLED).await;
        if outcome_sender.send(PdfSignResult::Cancelled).is_err() {
          tracing::debug!("PDF signing outcome had no waiter");
        }
        best_effort(window.close(), "PDF signing window could not be closed");
        return Ok(());
      }
      // The window ran out: the dialog, told how long it had, already says
      // the session ended, and its remaining button closes it once no flow
      // is waiting.
      Err(_) => {
        cancel_dialog();
        session.cancel(REASON_USER_CANCELLED).await;
        return Ok(());
      }
    }
  }
}

/// End a flow that cannot go on: the session is cancelled if the API left it
/// open, and the dialog keeps the message up with only a way to close it.
async fn report_failure(
  session: &SigningSession,
  error: StepError,
  outcome_sender: oneshot::Sender<PdfSignResult>,
) {
  if error.session_left_open {
    session.cancel(REASON_USER_CANCELLED).await;
  }
  tracing::warn!(code = %error.code, error = %error.detail, "PDF signing failed");
  if outcome_sender
    .send(PdfSignResult::failed(&error.code, None))
    .is_err()
  {
    tracing::debug!("PDF signing outcome had no waiter");
  }
}

struct SigningSession {
  api_base_url: String,
  client: DesktopHttpClient,
  /// When the token stops working, if the API said.
  expires: Option<tokio::time::Instant>,
  id: String,
  token: String,
}

impl SigningSession {
  fn time_left(&self) -> Option<Duration> {
    self
      .expires
      .map(|expires| expires.saturating_duration_since(tokio::time::Instant::now()))
  }

  fn url(&self, suffix: &str) -> String {
    format!(
      "{}/v1/pdf-signing-sessions/{}/{suffix}",
      self.api_base_url, self.id
    )
  }

  /// Best effort: the session is the API's to close, and a cancel that does
  /// not land leaves a row that expires on its own.
  async fn cancel(&self, reason: &str) {
    let result = self
      .client
      .post(self.url("cancel"))
      .json(&CancelRequest {
        session_token: &self.token,
        reason,
      })
      .timeout(CANCEL_TIMEOUT)
      .send()
      .await;
    if let Err(error) = result {
      tracing::warn!(error = %error, "PDF signing session cancellation failed");
    }
  }
}

/// The page picture stored with the document.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentPreview {
  base64: String,
  mime_type: String,
}

impl DocumentPreview {
  /// The picture as the dialog's content policy lets an image load. Only
  /// the type the API stores its pictures in is shown.
  fn into_data_url(self) -> Option<String> {
    use base64::Engine;

    let shown = self.mime_type == PREVIEW_MIME_TYPE
      && self.base64.len() <= PREVIEW_MAX_BASE64_BYTES
      && base64::engine::general_purpose::STANDARD
        .decode(&self.base64)
        .is_ok();
    shown.then(|| format!("data:{PREVIEW_MIME_TYPE};base64,{}", self.base64))
  }
}

#[derive(serde::Deserialize)]
struct PreviewResponse {
  preview: Option<DocumentPreview>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewRequest<'a> {
  session_token: &'a str,
}

/// Fetches the document's first page beside the flow. The dialog never waits
/// for it: without one it keeps the PDF mark.
fn start_document_preview(session: &SigningSession) {
  let (sender, receiver) = oneshot::channel();
  *DIALOG_PREVIEW.lock().unwrap_or_else(|e| e.into_inner()) = Some(receiver);
  let request = session
    .client
    .post(session.url("preview"))
    .json(&PreviewRequest {
      session_token: &session.token,
    })
    .timeout(PREVIEW_TIMEOUT);
  tauri::async_runtime::spawn(async move {
    let response = match request.send().await.and_then(|r| r.error_for_status()) {
      Ok(response) => response.json::<PreviewResponse>().await,
      Err(error) => Err(error),
    };
    match response {
      Ok(PreviewResponse {
        preview: Some(preview),
      }) => {
        if sender.send(preview).is_err() {
          tracing::debug!("PDF signing preview had no waiter");
        }
      }
      Ok(PreviewResponse { preview: None }) => {}
      Err(error) => {
        tracing::warn!(error = %error.without_url(), "PDF signing preview unavailable");
      }
    }
  });
}

/// The open dialog's document preview, once it is there. `None` when the
/// document has no picture or it could not be read.
pub async fn dialog_preview() -> Option<String> {
  let receiver = DIALOG_PREVIEW
    .lock()
    .unwrap_or_else(|e| e.into_inner())
    .take()?;
  receiver.await.ok()?.into_data_url()
}

/// Phase 1: the certificate goes up, the digest to sign comes back.
async fn request_digest(
  session: &SigningSession,
  identity: &SigningIdentity,
) -> Result<[u8; DIGEST_BYTES], StepError> {
  let prepared: CertificateResponse = post(
    &session.client,
    session.url("certificate"),
    &CertificateRequest {
      session_token: &session.token,
      certificate: STANDARD.encode(&identity.certificate_der),
      certificate_chain: identity
        .chain_der
        .iter()
        .map(|der| STANDARD.encode(der))
        .collect(),
    },
  )
  .await?;

  if prepared.digest_algorithm != DIGEST_ALGORITHM {
    return Err(StepError::local(
      SigningErrorCode::UnsupportedAlgorithm.as_str(),
      format!("cannot sign a {} digest", prepared.digest_algorithm),
    ));
  }
  // The API derives the algorithm from the certificate that was just sent, so
  // a disagreement means the two sides read different keys out of it. Signing
  // anyway would produce a PDF that no verifier accepts.
  if prepared.signature_algorithm != identity.key_type.signature_algorithm() {
    return Err(StepError::local(
      SigningErrorCode::UnsupportedAlgorithm.as_str(),
      format!(
        "signs with {}, but the document expects {}",
        identity.key_type.signature_algorithm(),
        prepared.signature_algorithm
      ),
    ));
  }
  decode_digest(&prepared.digest_hex)
}

/// Why a signature was not made.
enum SigningStop {
  Failed(StepError),
  /// The user closed the dialog or let it run out while it asked for a PIN.
  Cancelled,
}

struct TokenSigning<'a> {
  session: &'a SigningSession,
  source: &'a TokenSource,
  identity: &'a SigningIdentity,
  digest: &'a [u8; DIGEST_BYTES],
  pin: Option<Pin>,
  outcome_sender: oneshot::Sender<PdfSignResult>,
}

/// Sign on a smart card or token through its driver. A PIN the token
/// refuses is asked for again in the dialog, for as long as the token takes
/// more attempts and the session lasts; the token, not the dialog, counts
/// them and locks.
async fn sign_on_token(
  signing: TokenSigning<'_>,
) -> (Result<Vec<u8>, SigningStop>, oneshot::Sender<PdfSignResult>) {
  let TokenSigning {
    session,
    source,
    identity,
    digest,
    mut pin,
    mut outcome_sender,
  } = signing;
  loop {
    // Each attempt, a PIN pad's included, ends inside the session: a
    // signature made after it expired could not be submitted.
    let Some(attempt_window) = wait_window(DIALOG_TIMEOUT, session.time_left()) else {
      return (
        Err(SigningStop::Failed(StepError::local(
          CODE_SESSION_EXPIRED,
          "the signing session ended before the token was asked".to_string(),
        ))),
        outcome_sender,
      );
    };
    let failure = match crate::pkcs11_signing::sign(
      source,
      identity,
      digest,
      pin.take(),
      attempt_window,
    )
    .await
    {
      Ok(signature) => return (Ok(signature), outcome_sender),
      Err(failure) => failure,
    };
    let pin_refused = failure.code == SigningErrorCode::PinIncorrect.as_str();
    if !pin_refused || source.pin_entry != PinEntry::Keyboard {
      let error = StepError::local(failure.code, failure.detail);
      return (Err(SigningStop::Failed(error)), outcome_sender);
    }
    let Some(pin_window) = wait_window(DIALOG_TIMEOUT, session.time_left()) else {
      return (
        Err(SigningStop::Failed(StepError::local(
          CODE_SESSION_EXPIRED,
          failure.detail,
        ))),
        outcome_sender,
      );
    };
    let (choice_sender, choice_receiver) = oneshot::channel();
    let (next_outcome_sender, next_outcome_receiver) = oneshot::channel();
    if reserve_dialog(DialogBridge {
      choice: choice_sender,
      outcome: next_outcome_receiver,
    })
    .is_err()
    {
      let error = StepError::local(failure.code, failure.detail);
      return (Err(SigningStop::Failed(error)), outcome_sender);
    }
    tracing::warn!(error = %failure.detail, "the token refused the PIN");
    let rejected = PdfSignResult::PinRejected {
      message_key: message_key(failure.code),
      // A refused PIN leaves the count low at the least.
      pin_retries: failure.pin_retries.unwrap_or(PinRetries::Low),
    };
    if outcome_sender.send(rejected).is_err() {
      tracing::debug!("PDF signing outcome had no waiter");
    }
    outcome_sender = next_outcome_sender;
    match tokio::time::timeout(pin_window, choice_receiver).await {
      Ok(Ok(DialogChoice::Sign {
        identity_id,
        pin: Some(next),
      }))
        if identity_id == identity.id =>
      {
        pin = Some(next)
      }
      _ => {
        cancel_dialog();
        return (Err(SigningStop::Cancelled), outcome_sender);
      }
    }
  }
}

/// Phase 2: the API embeds the signature. Safe to repeat with the same
/// signature: a transient failure keeps the session and the signature on the
/// API's side, and a repeat of a call that already landed answers with the
/// version it made.
async fn finalize(
  session: &SigningSession,
  signature: &[u8],
) -> Result<i64, StepError> {
  let response = session
    .client
    .post(session.url("signature"))
    .json(&SignatureRequest {
      session_token: &session.token,
      signature: STANDARD.encode(signature),
    })
    .timeout(SIGNING_REQUEST_TIMEOUT)
    .send()
    .await
    .map_err(|e| {
      StepError::retryable(CODE_NETWORK_UNREACHABLE.to_string(), e.to_string())
    })?;

  let status = response.status();
  if api_kept_signature(status) {
    let rejection = api_rejection(response, status).await;
    return Err(StepError::retryable(rejection.code, rejection.detail));
  }
  if !status.is_success() {
    return Err(StepError::rejected(
      api_rejection(response, status).await,
      status,
    ));
  }

  response
    .json::<SignatureResponse>()
    .await
    .map(|signed| signed.version_number)
    .map_err(|e| StepError::unreadable(e.to_string()))
}

fn decode_digest(digest_hex: &str) -> Result<[u8; DIGEST_BYTES], StepError> {
  hex::decode(digest_hex)
    .ok()
    .and_then(|bytes| <[u8; DIGEST_BYTES]>::try_from(bytes).ok())
    .ok_or_else(|| {
      StepError::local(
        CODE_RESPONSE_UNREADABLE,
        "unreadable document digest".to_string(),
      )
    })
}

async fn post<Request: serde::Serialize, Response: serde::de::DeserializeOwned>(
  client: &DesktopHttpClient,
  url: String,
  body: &Request,
) -> Result<Response, StepError> {
  let response = client
    .post(url)
    .json(body)
    .timeout(SIGNING_REQUEST_TIMEOUT)
    .send()
    .await
    .map_err(|e| StepError::local(CODE_NETWORK_UNREACHABLE, e.to_string()))?;

  let status = response.status();
  if !status.is_success() {
    return Err(StepError::rejected(
      api_rejection(response, status).await,
      status,
    ));
  }

  response
    .json::<Response>()
    .await
    .map_err(|e| StepError::unreadable(e.to_string()))
}

/// An API refusal: its code for the dialog, its message for the log.
struct ApiRejection {
  code: String,
  detail: String,
}

fn rejection_from(
  body: Option<ErrorResponse>,
  status: reqwest::StatusCode,
) -> ApiRejection {
  let (code, message) = body.map_or((None, None), |body| (body.code, body.message));
  ApiRejection {
    code: code
      .filter(|code| !code.is_empty())
      .unwrap_or_else(|| CODE_REQUEST_FAILED.to_string()),
    detail: format!("{status}: {}", message.unwrap_or_default()),
  }
}

async fn api_rejection(
  response: reqwest::Response,
  status: reqwest::StatusCode,
) -> ApiRejection {
  rejection_from(response.json::<ErrorResponse>().await.ok(), status)
}

/// The certificate store this build signs with. `prompt_owner` is the native
/// handle of the window a PIN prompt should sit on top of, for a store that
/// does not place its own; [`PromptOwner`] keeps that window alive while the
/// store may use it.
fn platform_signer(prompt_owner: Option<isize>) -> Box<dyn Signer> {
  // The keychain places its own prompts.
  #[cfg(target_os = "macos")]
  let signer: Box<dyn Signer> = {
    let _ = prompt_owner;
    Box::new(stella_desktop_macos_signing::KeychainSigner)
  };
  // A smart card's PIN prompt belongs over the dialog that asked for it, not
  // behind it.
  #[cfg(target_os = "windows")]
  let signer: Box<dyn Signer> = Box::new(
    stella_desktop_windows_signing::CertificateStoreSigner::new(prompt_owner),
  );
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  let signer: Box<dyn Signer> = {
    let _ = prompt_owner;
    Box::new(stella_desktop_signing_core::UnsupportedSigner)
  };
  signer
}

/// The dialog's native handle, for a store that parents its PIN prompt.
fn native_handle(window: &tauri::WebviewWindow) -> Option<isize> {
  #[cfg(target_os = "windows")]
  let handle = window.hwnd().ok().map(|hwnd| hwnd.0.addr().cast_signed());
  #[cfg(not(target_os = "windows"))]
  let handle = {
    let _ = window;
    None
  };
  handle
}

/// The store blocks, so both native calls run off the async runtime. A
/// wedged store times out instead of holding the flow open.
async fn list_identities() -> Result<Vec<SigningIdentity>, SigningErrorCode> {
  // Listing never prompts, so it needs no window to parent a prompt to.
  let signer = platform_signer(None);
  let listing = tokio::task::spawn_blocking(move || signer.list_identities());
  match tokio::time::timeout(IDENTITY_LISTING_TIMEOUT, listing).await {
    Ok(Ok(Ok(identities))) => Ok(identities),
    Ok(Ok(Err(error))) => {
      tracing::warn!(error = %error, "signing identities could not be listed");
      Err(error.code())
    }
    Ok(Err(_)) => {
      tracing::warn!("signing identity listing failed");
      Err(SigningErrorCode::KeychainUnavailable)
    }
    Err(_) => {
      tracing::warn!("signing identity listing did not finish");
      Err(SigningErrorCode::KeychainTimeout)
    }
  }
}

/// What the dialog offers to sign with, and what it says about drivers.
struct OfferedListing {
  identities: Result<Vec<OfferedIdentity>, SigningErrorCode>,
  driver_notices: Vec<DriverNotice>,
  /// The dialog code for tokens that could not be listed, if they could not.
  token_failure: Option<&'static str>,
}

impl OfferedListing {
  /// What the dialog shows for this listing. Nothing to offer because the
  /// cards could not be listed is a failed read, not an empty store: the
  /// user may well have a card inserted.
  fn state(&self) -> (DialogState, Option<&'static str>) {
    match &self.identities {
      Ok(identities) if identities.is_empty() => match self.token_failure {
        Some(code) => (DialogState::KeychainUnavailable, Some(message_key(code))),
        None => (DialogState::NoIdentities, None),
      },
      Ok(_) => (DialogState::Ready, None),
      Err(SigningErrorCode::UnsupportedPlatform) => {
        (DialogState::UnsupportedPlatform, None)
      }
      Err(code) => (
        DialogState::KeychainUnavailable,
        Some(message_key(code.as_str())),
      ),
    }
  }
}

/// The store's identities and the cards', merged, with what the dialog
/// should say about drivers. A card scan that failed leaves the store's
/// identities standing and is reported when nothing else can sign; a store
/// that cannot be read is reported unless a card offers something to sign
/// with.
fn merge_listing(
  store: Result<Vec<SigningIdentity>, SigningErrorCode>,
  cards: &CardScan,
  last_used: Option<&str>,
) -> OfferedListing {
  let mut identities = match store {
    Ok(store) => Ok(merge_identities(store, cards.tokens.clone())),
    Err(code) if !cards.tokens.is_empty() => {
      tracing::warn!(
        code = code.as_str(),
        "signing with tokens only: the store could not be read"
      );
      Ok(merge_identities(Vec::new(), cards.tokens.clone()))
    }
    Err(code) => Err(code),
  };
  // The picker offers its first certificate, so the last used one leads; the
  // sort is stable, and the rest keep their order.
  if let Ok(offered) = &mut identities {
    offered.sort_by_key(|offered| Some(offered.identity.id.as_str()) != last_used);
  }
  OfferedListing {
    identities,
    driver_notices: cards.notices.clone(),
    token_failure: cards.failure,
  }
}

/// The dialog stays open for as long as the store may show a prompt over it:
/// a timeout here stops the wait, not the store's call, and closing the
/// dialog meanwhile is deferred until that call returns. A dialog already
/// closed cancels the signature before the store is asked.
async fn sign_digest(
  prompt_owner: PromptOwner,
  identity_id: String,
  digest: [u8; DIGEST_BYTES],
  key_type: SigningKeyType,
) -> Result<Vec<u8>, StepError> {
  let signing = tokio::task::spawn_blocking(move || {
    prompt_owner.sign_digest(platform_signer, &identity_id, &digest, key_type)
  });
  match tokio::time::timeout(SIGNING_TIMEOUT, signing).await {
    Ok(Ok(Ok(signature))) => Ok(signature),
    Ok(Ok(Err(error))) => {
      Err(StepError::local(error.code().as_str(), error.to_string()))
    }
    Ok(Err(error)) => Err(StepError::local(
      SigningErrorCode::SigningFailed.as_str(),
      error.to_string(),
    )),
    Err(_) => Err(StepError::local(
      SigningErrorCode::KeychainTimeout.as_str(),
      format!("no signature from {SIGNING_STORE} in time"),
    )),
  }
}

// --- Dialog ---

fn open_dialog(
  app_handle: &AppHandle,
  content: DialogContent<'_>,
  session: &SigningSession,
) -> Result<(tauri::WebviewWindow, PromptOwner), String> {
  use tauri::Manager;

  // Defensive: a stale window without a reserved bridge should never happen
  // (every exit path closes it), but bail rather than stack a second one.
  if app_handle.get_webview_window(DIALOG_LABEL).is_some() {
    return Err("A PDF signing dialog is already open.".to_string());
  }
  // Only the flow whose window opens here asks for the page, so a dialog
  // never shows another document's.
  start_document_preview(session);

  let listed: Vec<DialogIdentity> = content
    .identities
    .iter()
    .map(DialogIdentity::from)
    .collect();
  // Everything the dialog renders travels in the hash, the session token
  // included in what does not: the webview never sees it. The dialog holds no
  // strings of its own, so its wording rides along and it renders in the
  // language the rest of the app runs in.
  let hash = format!(
    "state={}&store={DIALOG_STORE}&stateMessage={}&apiOrigin={}&stampPage={}&documentName={}&versionNumber={}&workspaceName={}&identities={}&driverNotices={}&strings={}&lang={}&dir={}",
    encode_json(&content.state)?,
    content
      .state_message_key
      .map(percent_encode)
      .unwrap_or_default(),
    percent_encode(content.api_base_url),
    content
      .stamp_page_number
      .map(|page| page.to_string())
      .unwrap_or_default(),
    percent_encode(content.document_name),
    content.version_number,
    percent_encode(content.workspace_name),
    encode_json(&listed)?,
    encode_json(&content.driver_notices)?,
    percent_encode(&crate::i18n::namespace_json("dialog")),
    percent_encode(crate::i18n::active_locale()),
    percent_encode(crate::i18n::text_direction()),
  );

  let builder = crate::app_window::builder(
    app_handle,
    DIALOG_LABEL,
    format!("pdf-sign-dialog.html#{hash}"),
    crate::app_window::WindowKind::App,
  )
  .title(crate::i18n::t("dialog.pdfSignWindowTitle"))
  .inner_size(DIALOG_WIDTH, DIALOG_HEIGHT)
  .resizable(false);
  let builder = crate::window_placement::centered_on_target_screen(
    app_handle,
    builder,
    tauri::LogicalSize::new(DIALOG_WIDTH, DIALOG_HEIGHT),
  );

  #[cfg(target_os = "macos")]
  let builder = builder
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);

  let window = builder
    .build()
    .map_err(|error| format!("failed to open the PDF signing dialog: {error}"))?;

  // A close the store's prompt would outlive waits for the prompt, then
  // closes the dialog; `close` asks again, which the owner now lets through.
  let prompt_owner = PromptOwner::new(native_handle(&window), {
    let window = window.clone();
    move || {
      best_effort(window.close(), "PDF signing window could not be closed");
    }
  });
  let events_owner = prompt_owner.clone();
  // Closing the dialog with the OS window control bypasses the buttons, so
  // release the reserved bridge on destroy. Otherwise the slot stays taken
  // until the timeout and every retry fails as "already open". `close`
  // from the flow comes through the same close request.
  window.on_window_event(move |event| match event {
    tauri::WindowEvent::CloseRequested { api, .. } => {
      if events_owner.request_close() == CloseRequest::Defer {
        api.prevent_close();
      }
    }
    tauri::WindowEvent::Destroyed => {
      events_owner.closed();
      cancel_dialog();
    }
    _ => {}
  });
  best_effort(
    window.set_focus(),
    "PDF signing window could not be focused",
  );
  Ok((window, prompt_owner))
}

fn encode_json<T: serde::Serialize>(value: &T) -> Result<String, String> {
  serde_json::to_string(value)
    .map(|json| percent_encode(&json))
    .map_err(|error| format!("failed to describe the PDF signing dialog: {error}"))
}

/// Percent-encode a string for use in a URL hash parameter.
fn percent_encode(value: &str) -> String {
  const HEX: &[u8; 16] = b"0123456789ABCDEF";

  let mut encoded = String::with_capacity(value.len());
  for byte in value.bytes() {
    match byte {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
        encoded.push(byte as char);
      }
      _ => {
        encoded.push('%');
        encoded.push(char::from(HEX[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX[usize::from(byte & 0x0F)]));
      }
    }
  }
  encoded
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_card_scan_that_outlives_its_flow_leaves_the_next_flow_alone() {
    let scan = |failure| CardScan {
      failure: Some(failure),
      ..CardScan::default()
    };
    let first = CardScanGuard::start(scan("first"));
    let first_flow = card_scan_flow().expect("the first flow holds the scan");
    drop(first);
    let second = CardScanGuard::start(scan("second"));

    // The first flow's rescan finishes after the second flow opened.
    remember_card_scan(first_flow, scan("stale"));
    assert_eq!(current_card_scan().failure, Some("second"));

    // The second flow's own rescan still lands.
    let second_flow = card_scan_flow().expect("the second flow holds the scan");
    remember_card_scan(second_flow, scan("rescanned"));
    assert_eq!(current_card_scan().failure, Some("rescanned"));

    // A guard of an ended flow cannot clear the running one.
    drop(CardScanGuard { flow: first_flow });
    assert_eq!(current_card_scan().failure, Some("rescanned"));
    drop(second);
    assert_eq!(card_scan_flow(), None);
  }

  #[test]
  fn percent_encoding_spells_every_other_byte_as_uppercase_hex() {
    assert_eq!(percent_encode("Az09-._~"), "Az09-._~");
    for character in ['\0', ' ', '%', '/', '\u{7f}', 'é', '€', '😀'] {
      let text = character.to_string();
      let expected: String = text.bytes().map(|byte| format!("%{byte:02X}")).collect();
      assert_eq!(percent_encode(&text), expected);
    }
  }

  #[test]
  fn a_release_build_does_not_let_a_local_api_ask_for_a_signature() {
    let built_in: std::collections::HashSet<String> = [
      "https://api.stll.app".to_string(),
      "http://127.0.0.1:3001".to_string(),
      "http://localhost:3001".to_string(),
    ]
    .into_iter()
    .collect();

    for local in [
      "http://127.0.0.1:3001",
      "http://localhost:3001",
      "http://[::1]:3001",
      "http://127.8.9.10:3001",
    ] {
      // Built in or not, a loopback API needs a development build...
      assert!(
        !trusted_for_signing(local, &built_in, false, false),
        "{local}"
      );
      assert!(
        trusted_for_signing(local, &built_in, false, true),
        "{local}"
      );
      // ...or the user's explicit approval.
      assert!(
        trusted_for_signing(local, &built_in, true, false),
        "{local}"
      );
    }

    assert!(trusted_for_signing(
      "https://api.stll.app",
      &built_in,
      false,
      false
    ));
    assert!(!trusted_for_signing(
      "https://evil.example",
      &built_in,
      false,
      true
    ));
  }

  #[test]
  fn reads_the_stamp_page_from_the_redeemed_session() {
    let base = r#"{"identity":{"userId":"user","organizationId":"org"},"sessionId":"s","sessionToken":"t","apiBaseUrl":"https://api.stll.app","documentName":"d","versionNumber":1,"workspaceName":"w""#;
    let visible: RedeemResponse =
      serde_json::from_str(&format!(r#"{base},"stampPageNumber":3}}"#)).unwrap();
    assert_eq!(visible.stamp_page_number, Some(3));
    let invisible: RedeemResponse =
      serde_json::from_str(&format!(r#"{base},"stampPageNumber":null}}"#)).unwrap();
    assert_eq!(invisible.stamp_page_number, None);
    let older: RedeemResponse = serde_json::from_str(&format!("{base}}}")).unwrap();
    assert_eq!(older.stamp_page_number, None);
  }

  #[test]
  fn the_dialog_shows_only_the_stored_picture_type() {
    let preview = |mime_type: &str, base64: &str| {
      DocumentPreview {
        base64: base64.to_string(),
        mime_type: mime_type.to_string(),
      }
      .into_data_url()
    };

    assert_eq!(
      preview("image/webp", "AAAA").as_deref(),
      Some("data:image/webp;base64,AAAA")
    );
    assert_eq!(preview("image/svg+xml", "AAAA"), None);
    assert_eq!(preview("image/webp", "\" onload=\""), None);
    assert_eq!(
      preview("image/webp", &"A".repeat(PREVIEW_MAX_BASE64_BYTES + 4)),
      None
    );
  }

  #[test]
  fn decodes_a_sha256_digest() {
    let digest = decode_digest(&"ab".repeat(32)).unwrap();

    assert_eq!(digest, [0xAB; DIGEST_BYTES]);
  }

  #[test]
  fn refuses_a_digest_that_is_not_32_bytes_of_hex() {
    for digest_hex in [
      "",
      "ab",
      &"ab".repeat(31),
      &"ab".repeat(33),
      &"zz".repeat(32),
    ] {
      assert!(decode_digest(digest_hex).is_err());
    }
  }

  #[test]
  fn leaves_the_session_open_only_when_the_api_did_not_close_it() {
    for status in [404, 409, 410, 413, 422] {
      assert!(api_closed_session(
        reqwest::StatusCode::from_u16(status).unwrap()
      ));
    }
    for status in [400, 401, 403, 429, 500, 502, 503, 504] {
      assert!(!api_closed_session(
        reqwest::StatusCode::from_u16(status).unwrap()
      ));
    }
  }

  #[test]
  fn only_a_503_means_the_api_kept_the_signature_for_a_retry() {
    assert!(api_kept_signature(reqwest::StatusCode::SERVICE_UNAVAILABLE));
    for status in [200, 400, 404, 409, 422, 500, 502, 504] {
      assert!(!api_kept_signature(
        reqwest::StatusCode::from_u16(status).unwrap()
      ));
    }
  }

  #[test]
  fn a_certificate_label_cannot_break_out_of_the_url_hash() {
    // Subject summaries are whatever the issuer wrote: a label carrying a
    // separator, a fragment marker or a non-ASCII script must not end the
    // parameter it travels in.
    let encoded = encode_json(&[DialogIdentity {
      id: "abc".to_string(),
      label: "Kancelář & Co #2 \"Praha\"".to_string(),
      issuer: Some("CA #1 & Co".to_string()),
      expires_on: "2030-01-31".to_string(),
      token: Some(DialogToken {
        label: "Karta #1 & PIN=?".to_string(),
        pin_entry: PinEntry::Keyboard,
        pin_retries: PinRetries::Normal,
      }),
    }])
    .unwrap();

    assert!(
      encoded
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || "-._~%".contains(ch))
    );
  }

  #[test]
  fn an_identity_reaches_the_dialog_with_its_issuer_and_expiry() {
    assert_eq!(
      serde_json::to_string(&DialogIdentity {
        id: "abc".to_string(),
        label: "Jane Counsel".to_string(),
        issuer: Some("Test Issuing CA".to_string()),
        expires_on: "2030-01-31".to_string(),
        token: None,
      })
      .unwrap(),
      r#"{"id":"abc","label":"Jane Counsel","issuer":"Test Issuing CA","expiresOn":"2030-01-31","token":null}"#
    );
  }

  #[test]
  fn a_token_identity_tells_the_dialog_how_its_pin_is_entered() {
    assert_eq!(
      serde_json::to_string(&DialogToken {
        label: "I.CA card".to_string(),
        pin_entry: PinEntry::PinPad,
        pin_retries: PinRetries::FinalTry,
      })
      .unwrap(),
      r#"{"label":"I.CA card","pinEntry":"pinPad","pinRetries":"finalTry"}"#
    );
  }

  fn identity(certificate: &[u8]) -> SigningIdentity {
    stella_desktop_signing_core::signing_identity(
      certificate.to_vec(),
      "holder",
      Vec::new,
      1_780_272_000,
    )
    .unwrap()
  }

  fn token_identity(certificate: &[u8], module: &str) -> TokenIdentity {
    TokenIdentity {
      identity: identity(certificate),
      source: TokenSource {
        module: std::path::PathBuf::from(module),
        slot: 1,
        token_label: "card".to_string(),
        pin_entry: PinEntry::Keyboard,
        pin_retries: PinRetries::Normal,
      },
    }
  }

  /// A store and cards that count how often each is read.
  #[derive(Default)]
  struct CountingSources {
    store: Vec<SigningIdentity>,
    cards: Vec<TokenIdentity>,
    card_failure: Option<fn() -> HelperFailure>,
    last_used: Option<String>,
    store_reads: std::sync::atomic::AtomicUsize,
    card_scans: std::sync::atomic::AtomicUsize,
  }

  impl CertificateSources for CountingSources {
    async fn store(&self) -> Result<Vec<SigningIdentity>, SigningErrorCode> {
      self
        .store_reads
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
      Ok(self.store.clone())
    }

    async fn cards(&self) -> Result<TokenScan, HelperFailure> {
      self
        .card_scans
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
      Ok(TokenScan {
        identities: self.cards.clone(),
        failure: self.card_failure.map(|failure| failure()),
        ..TokenScan::default()
      })
    }

    fn last_used(&self) -> Option<String> {
      self.last_used.clone()
    }
  }

  impl CountingSources {
    fn card_scans(&self) -> usize {
      self.card_scans.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn store_reads(&self) -> usize {
      self.store_reads.load(std::sync::atomic::Ordering::SeqCst)
    }
  }

  fn offered_ids(listing: &OfferedListing) -> Vec<&str> {
    listing
      .identities
      .as_ref()
      .unwrap()
      .iter()
      .map(|offered| offered.identity.id.as_str())
      .collect()
  }

  #[tokio::test]
  async fn the_refresh_reads_the_store_and_never_starts_the_helper() {
    let sources = CountingSources {
      store: vec![identity(SIGNING)],
      cards: vec![token_identity(EMAIL, "/vendor.dylib")],
      ..CountingSources::default()
    };
    let scanned = CardScan {
      tokens: vec![token_identity(DOCUMENT, "/vendor.dylib")],
      ..CardScan::default()
    };

    let listing = refreshed_listing(&sources, &scanned).await;

    assert_eq!(sources.card_scans(), 0);
    assert_eq!(sources.store_reads(), 1);
    // The cards are offered as the last scan found them.
    assert_eq!(
      offered_ids(&listing),
      vec![
        identity(SIGNING).id.as_str(),
        identity(DOCUMENT).id.as_str()
      ]
    );
  }

  #[tokio::test]
  async fn a_rescan_starts_the_helper_and_offers_what_it_found() {
    let sources = CountingSources {
      store: vec![identity(SIGNING)],
      cards: vec![token_identity(EMAIL, "/vendor.dylib")],
      ..CountingSources::default()
    };

    let last = || CardScan {
      tokens: vec![token_identity(DOCUMENT, "/vendor.dylib")],
      ..CardScan::default()
    };

    let (listing, cards) = rescanned_listing(&sources, last).await;

    // The card that left the reader since is no longer offered.
    assert_eq!(sources.card_scans(), 1);
    assert_eq!(cards.tokens.len(), 1);
    assert_eq!(
      offered_ids(&listing),
      vec![identity(SIGNING).id.as_str(), identity(EMAIL).id.as_str()]
    );
  }

  #[tokio::test]
  async fn a_failed_rescan_says_so_and_keeps_the_cards_found_before() {
    let failures: [fn() -> HelperFailure; 2] = [
      || HelperFailure::TimedOut,
      || HelperFailure::Failed("no answer".to_string()),
    ];
    for failure in failures {
      let sources = CountingSources {
        store: vec![identity(SIGNING)],
        card_failure: Some(failure),
        ..CountingSources::default()
      };
      let last = || CardScan {
        tokens: vec![token_identity(EMAIL, "/vendor.dylib")],
        ..CardScan::default()
      };
      let expected = vec![identity(SIGNING).id, identity(EMAIL).id];

      let (listing, cards) = rescanned_listing(&sources, last).await;

      assert_eq!(offered_ids(&listing), expected);
      let json = serde_json::to_value(DialogListing::of(&listing)).unwrap();
      assert_eq!(json["state"], "ready");
      assert_eq!(json["cardScan"], "failed");
      // The refreshes and the signature that follow still have the card.
      let refreshed = refreshed_listing(&sources, &cards).await;
      assert_eq!(offered_ids(&refreshed), expected);
      assert!(
        chosen_identity(&sources, &cards, &identity(EMAIL).id)
          .await
          .is_ok()
      );
    }
  }

  #[tokio::test]
  async fn the_certificate_used_last_leads_wherever_it_is_kept() {
    let (first, second, card) = (
      identity(SIGNING).id,
      identity(DOCUMENT).id,
      identity(EMAIL).id,
    );
    let cases = [
      (None, [&first, &second, &card]),
      (Some(first.clone()), [&first, &second, &card]),
      (Some(second.clone()), [&second, &first, &card]),
      (Some(card.clone()), [&card, &first, &second]),
      // One no longer here changes nothing.
      (Some("gone".to_string()), [&first, &second, &card]),
    ];
    for (last_used, expected) in cases {
      let sources = CountingSources {
        store: vec![identity(SIGNING), identity(DOCUMENT)],
        cards: vec![token_identity(EMAIL, "/vendor.dylib")],
        last_used,
        ..CountingSources::default()
      };
      let (rescanned, cards) = rescanned_listing(&sources, CardScan::default).await;
      assert_eq!(offered_ids(&rescanned), expected);
      let refreshed = refreshed_listing(&sources, &cards).await;
      assert_eq!(offered_ids(&refreshed), expected);
    }
  }

  #[tokio::test]
  async fn signing_takes_a_card_certificate_from_the_last_scan_with_its_slot() {
    let sources = CountingSources {
      store: vec![identity(SIGNING)],
      ..CountingSources::default()
    };
    let mut card = token_identity(EMAIL, "/vendor.dylib");
    card.source.slot = 7;
    let scanned = CardScan {
      tokens: vec![card],
      ..CardScan::default()
    };

    let chosen = chosen_identity(&sources, &scanned, &identity(EMAIL).id)
      .await
      .unwrap();

    // The helper is not started to find it; the signature goes to the slot
    // that listed it.
    assert_eq!(sources.card_scans(), 0);
    assert!(
      matches!(chosen.provider, Provider::Pkcs11(ref source) if source.slot == 7)
    );
    // A certificate gone from both is not signed with.
    assert!(matches!(
      chosen_identity(&sources, &CardScan::default(), &identity(EMAIL).id).await,
      Err(SigningErrorCode::KeyNotFound)
    ));
  }

  #[test]
  fn a_relisting_reaches_the_dialog_as_its_script_reads_it() {
    let listing =
      merge_listing(Ok(vec![identity(SIGNING)]), &CardScan::default(), None);
    let json = serde_json::to_value(DialogListing::of(&listing)).unwrap();
    assert_eq!(json["state"], "ready");
    assert_eq!(json["stateMessageKey"], serde_json::Value::Null);
    assert_eq!(json["identities"][0]["id"], identity(SIGNING).id.as_str());
    assert_eq!(json["driverNotices"], serde_json::json!([]));
    assert_eq!(json["cardScan"], "read");

    // Cards that could not be scanned, with nothing else to sign with, read
    // as a failure rather than as no certificate.
    let failed = merge_listing(
      Ok(Vec::new()),
      &CardScan {
        failure: Some(CODE_TOKEN_UNREADABLE),
        ..CardScan::default()
      },
      None,
    );
    let json = serde_json::to_value(DialogListing::of(&failed)).unwrap();
    assert_eq!(json["state"], "keychainUnavailable");
    assert_eq!(json["stateMessageKey"], "pdfSignErrors.tokenUnreadable");
  }

  const SIGNING: &[u8] =
    include_bytes!("../crates/signing-core/fixtures/signing-certificate.der");
  const EMAIL: &[u8] =
    include_bytes!("../crates/signing-core/fixtures/client-auth-email-certificate.der");
  const DOCUMENT: &[u8] =
    include_bytes!("../crates/signing-core/fixtures/document-signing-certificate.der");

  #[test]
  fn a_certificate_in_both_the_store_and_a_token_signs_through_the_store() {
    let offered = merge_identities(
      vec![identity(SIGNING)],
      vec![
        token_identity(SIGNING, "/vendor.dylib"),
        token_identity(EMAIL, "/vendor.dylib"),
        // A second driver sees the same card: the first one keeps it.
        token_identity(EMAIL, "/opensc.so"),
        token_identity(DOCUMENT, "/opensc.so"),
      ],
    );

    let summary: Vec<(&str, Option<&std::path::Path>)> = offered
      .iter()
      .map(|offered| {
        (
          offered.identity.id.as_str(),
          match &offered.provider {
            Provider::Store => None,
            Provider::Pkcs11(source) => Some(source.module.as_path()),
          },
        )
      })
      .collect();
    assert_eq!(
      summary,
      vec![
        (identity(SIGNING).id.as_str(), None),
        (
          identity(EMAIL).id.as_str(),
          Some(std::path::Path::new("/vendor.dylib"))
        ),
        (
          identity(DOCUMENT).id.as_str(),
          Some(std::path::Path::new("/opensc.so"))
        ),
      ]
    );
  }

  #[test]
  fn the_dialog_states_serialize_as_the_dialog_reads_them() {
    assert_eq!(
      serde_json::to_string(&DialogState::UnsupportedPlatform).unwrap(),
      "\"unsupportedPlatform\""
    );
    assert_eq!(
      serde_json::to_string(&DialogState::NoIdentities).unwrap(),
      "\"noIdentities\""
    );
    assert_eq!(
      serde_json::to_string(&DialogState::KeychainUnavailable).unwrap(),
      "\"keychainUnavailable\""
    );
    assert_eq!(
      serde_json::to_string(&DialogState::Ready).unwrap(),
      "\"ready\""
    );
  }

  #[test]
  fn the_dialog_response_and_result_match_the_dialog_script() {
    let signed: PdfSignDialogResponse =
      serde_json::from_str(r#"{"action":"sign","identityId":"abc"}"#).unwrap();
    assert!(matches!(
      signed,
      PdfSignDialogResponse::Sign { identity_id, pin: None } if identity_id == "abc"
    ));
    let with_pin: PdfSignDialogResponse =
      serde_json::from_str(r#"{"action":"sign","identityId":"abc","pin":"1234"}"#)
        .unwrap();
    assert!(matches!(
      with_pin,
      PdfSignDialogResponse::Sign { pin: Some(pin), .. } if pin.expose() == "1234"
    ));
    let cancelled: PdfSignDialogResponse =
      serde_json::from_str(r#"{"action":"cancel"}"#).unwrap();
    assert!(matches!(cancelled, PdfSignDialogResponse::Cancel));
    let retried: PdfSignDialogResponse =
      serde_json::from_str(r#"{"action":"retry"}"#).unwrap();
    assert!(matches!(retried, PdfSignDialogResponse::Retry));

    assert_eq!(
      serde_json::to_string(&PdfSignResult::Signed { version_number: 4 }).unwrap(),
      r#"{"status":"signed","versionNumber":4}"#
    );
    assert_eq!(
      serde_json::to_string(&PdfSignResult::Cancelled).unwrap(),
      r#"{"status":"cancelled"}"#
    );
    assert_eq!(
      serde_json::to_string(&PdfSignResult::failed(
        "pdf_signing_finalize_unavailable",
        Some(Duration::from_secs(90)),
      ))
      .unwrap(),
      r#"{"status":"failed","code":"pdf_signing_finalize_unavailable","messageKey":"pdfSignErrors.temporarilyUnavailable","retryWithinMs":90000}"#
    );
    assert_eq!(
      serde_json::to_string(&PdfSignResult::failed("pin_incorrect", None)).unwrap(),
      r#"{"status":"failed","code":"pin_incorrect","messageKey":"pdfSignErrors.pinIncorrect","retryWithinMs":null}"#
    );
    assert_eq!(
      serde_json::to_string(&PdfSignResult::PinRejected {
        message_key: message_key("pin_incorrect"),
        pin_retries: PinRetries::FinalTry,
      })
      .unwrap(),
      r#"{"status":"pinRejected","messageKey":"pdfSignErrors.pinIncorrect","pinRetries":"finalTry"}"#
    );
  }

  /// Every code the desktop can show, from the signer, from itself or from
  /// the API, in the order a reviewer can check against the API's handlers.
  const SHOWN_CODES: &[&str] = &[
    CODE_TOKEN_TIMEOUT,
    CODE_TOKEN_SIGNING_FAILED,
    CODE_TOKEN_UNREADABLE,
    CODE_NETWORK_UNREACHABLE,
    CODE_RESPONSE_UNREADABLE,
    CODE_SESSION_EXPIRED,
    "pdf_signing_session_not_found",
    "pdf_signing_permission_revoked",
    "pdf_signing_base_version_diverged",
    "pdf_signing_certificate_rejected",
    "pdf_signing_certificate_malformed",
    "pdf_signing_certificate_unsupported_key_type",
    "pdf_signing_certificate_not_yet_valid",
    "pdf_signing_certificate_expired",
    "pdf_signing_certificate_key_usage_forbids_signing",
    "pdf_signing_certificate_revoked",
    "pdf_signing_certified_document",
    "pdf_signing_would_break_signatures",
    "pdf_signing_stamp_unrenderable",
    "pdf_signing_stamp_overflow",
    "pdf_signing_stamp_placement",
    "pdf_signing_prepare_failed",
    "pdf_signing_signature_invalid",
    "pdf_signing_certificate_conflict",
    "pdf_signing_certificate_missing",
    "pdf_signing_signature_conflict",
    "pdf_signing_finalize_attempts_exhausted",
    "pdf_signing_digest_mismatch",
    "pdf_signing_finalize_unavailable",
    "pdf_signing_finalize_in_progress",
    "pdf_signing_edit_session_open",
    "pdf_signing_failed",
  ];

  /// The dialog reads a `CertificateStore` variant of a sentence where the
  /// store is not a keychain, so every sentence that names the keychain needs
  /// one, in every language, that does not.
  #[test]
  fn every_sentence_naming_the_keychain_has_certificate_store_wording() {
    crate::i18n::init_en();
    let dialog: serde_json::Map<String, serde_json::Value> =
      serde_json::from_str(&crate::i18n::namespace_json("dialog")).unwrap();
    let text = |key: &str| {
      dialog
        .get(key)
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_lowercase()
    };
    let naming_the_keychain: Vec<&String> = dialog
      .keys()
      .filter(|key| !key.ends_with("CertificateStore"))
      .filter(|key| text(key).contains("keychain"))
      .collect();
    assert!(
      naming_the_keychain.contains(&&"pdfSignErrors.signingFailed".to_string()),
      "{naming_the_keychain:?}"
    );
    for key in naming_the_keychain {
      let variant = format!("{key}CertificateStore");
      assert!(
        !text(&variant).is_empty(),
        "{variant} has no English wording"
      );
      assert!(!text(&variant).contains("keychain"), "{variant}");
      let missing = crate::i18n::locales_missing(&format!("dialog.{variant}"));
      assert!(missing.is_empty(), "{variant} missing in {missing:?}");
    }
  }

  #[test]
  fn every_code_the_dialog_can_show_has_wording_in_every_language() {
    let signer_codes = SigningErrorCode::ALL.iter().map(|code| code.as_str());
    for code in signer_codes.chain(SHOWN_CODES.iter().copied()) {
      let key = message_key(code);
      assert_ne!(key, GENERIC_MESSAGE_KEY, "{code} has no wording of its own");
      let missing = crate::i18n::locales_missing(&format!("dialog.{key}"));
      assert!(missing.is_empty(), "{code}: {key} missing in {missing:?}");
    }
    for key in [GENERIC_MESSAGE_KEY, "pdfSignErrorCode"] {
      let missing = crate::i18n::locales_missing(&format!("dialog.{key}"));
      assert!(missing.is_empty(), "{key} missing in {missing:?}");
    }
  }

  #[test]
  fn an_unknown_api_code_falls_back_to_the_generic_wording() {
    assert_eq!(message_key("rate_limited"), GENERIC_MESSAGE_KEY);
    let rejection = rejection_from(None, reqwest::StatusCode::BAD_GATEWAY);
    assert_eq!(rejection.code, CODE_REQUEST_FAILED);
    assert_eq!(message_key(&rejection.code), GENERIC_MESSAGE_KEY);
    let coded = rejection_from(
      Some(ErrorResponse {
        code: Some("pdf_signing_certificate_revoked".to_string()),
        message: Some("revoked".to_string()),
      }),
      reqwest::StatusCode::UNPROCESSABLE_ENTITY,
    );
    assert_eq!(coded.code, "pdf_signing_certificate_revoked");
  }

  #[test]
  fn reads_how_long_the_session_has_left() {
    let now = chrono::DateTime::parse_from_rfc3339("2026-09-26T12:00:00Z")
      .unwrap()
      .with_timezone(&chrono::Utc);
    assert_eq!(
      session_time_left(Some("2026-09-26T12:10:00.000Z"), now),
      Some(Duration::from_secs(600))
    );
    assert_eq!(
      session_time_left(Some("2026-09-26T11:59:00Z"), now),
      Some(Duration::ZERO)
    );
    assert_eq!(session_time_left(Some("soon"), now), None);
    assert_eq!(session_time_left(None, now), None);
  }

  #[test]
  fn caps_every_wait_by_what_is_left_of_the_session() {
    // Plenty left: the dialog's own limit.
    assert_eq!(
      wait_window(DIALOG_TIMEOUT, Some(Duration::from_secs(600))),
      Some(DIALOG_TIMEOUT)
    );
    // Less left than the limit: what is left, minus the margin a
    // finalization needs.
    assert_eq!(
      wait_window(DIALOG_TIMEOUT, Some(Duration::from_secs(100))),
      Some(Duration::from_secs(70))
    );
    // Too close to the expiry to start anything.
    assert_eq!(wait_window(DIALOG_TIMEOUT, Some(EXPIRY_MARGIN)), None);
    assert_eq!(wait_window(DIALOG_TIMEOUT, Some(Duration::ZERO)), None);
    // The API did not say: the limit alone.
    assert_eq!(wait_window(DIALOG_TIMEOUT, None), Some(DIALOG_TIMEOUT));
  }

  #[test]
  fn reads_the_session_expiry_from_the_redeemed_session() {
    let redeemed: RedeemResponse = serde_json::from_str(
      r#"{"identity":{"userId":"user","organizationId":"org"},"sessionId":"s","sessionToken":"t","apiBaseUrl":"https://api.stll.app","documentName":"d","versionNumber":1,"workspaceName":"w","expiresAt":"2026-09-26T12:10:00.000Z"}"#,
    )
    .unwrap();
    assert_eq!(
      redeemed.expires_at.as_deref(),
      Some("2026-09-26T12:10:00.000Z")
    );
  }
}
