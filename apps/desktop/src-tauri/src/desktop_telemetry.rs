use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
  collections::HashSet,
  sync::{Arc, Mutex},
  time::Duration,
};
use tauri::State;
use tokio::sync::{RwLock, mpsc};

use crate::clipboard_window::ClipboardStartupTrace;
use crate::desktop_crash::{CrashReport, DesktopCrashMonitor};
use crate::http_client::{DesktopHttpClient, HttpClientOptions};
use crate::marker_file::MarkerFile;

const ANALYTICS_CAPTURE_PATH: &str = "capture/";
const DEFAULT_ANALYTICS_HOST: &str = "https://eu.i.posthog.com/";
const ANALYTICS_KEY_PREFIX: &str = "phc_";
const REPORT_QUEUE_CAPACITY: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopTelemetryWindow {
  Main,
  Clipboard,
  ClipboardEditor,
  TakeoverDialog,
  SelfHostConnectDialog,
  PdfSignDialog,
  Activity,
  Onboarding,
  Transcribe,
}

impl DesktopTelemetryWindow {
  fn as_str(self) -> &'static str {
    match self {
      Self::Main => "main",
      Self::Clipboard => "clipboard",
      Self::ClipboardEditor => "clipboardEditor",
      Self::TakeoverDialog => "takeoverDialog",
      Self::SelfHostConnectDialog => "selfHostConnectDialog",
      Self::PdfSignDialog => "pdfSignDialog",
      Self::Activity => "activity",
      Self::Onboarding => "onboarding",
      Self::Transcribe => "transcribe",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopTelemetryOperation {
  Runtime,
  Render,
  AutostartRead,
  AutostartUpdate,
  ClipboardHistoryRead,
  ClipboardHistorySubscribe,
  ClipboardHistoryUpdate,
  ClipboardCopy,
  ClipboardExternalOpen,
  ClipboardEditorRead,
  ClipboardEditorSave,
  ClipboardEditorClose,
  ClipboardWatcherStart,
  ClipboardWatcherRead,
  ClipboardWindowOpen,
  ClipboardWindowHide,
  ClipboardShortcutRegister,
  RegistryConnectionSubscribe,
  ActivityRead,
  ActivitySubscribe,
  ActivityUpdate,
  ShortcutUpdate,
  PermissionsUpdate,
}

impl DesktopTelemetryOperation {
  fn as_str(self) -> &'static str {
    match self {
      Self::Runtime => "runtime",
      Self::Render => "render",
      Self::AutostartRead => "autostartRead",
      Self::AutostartUpdate => "autostartUpdate",
      Self::ClipboardHistoryRead => "clipboardHistoryRead",
      Self::ClipboardHistorySubscribe => "clipboardHistorySubscribe",
      Self::ClipboardHistoryUpdate => "clipboardHistoryUpdate",
      Self::ClipboardCopy => "clipboardCopy",
      Self::ClipboardExternalOpen => "clipboardExternalOpen",
      Self::ClipboardEditorRead => "clipboardEditorRead",
      Self::ClipboardEditorSave => "clipboardEditorSave",
      Self::ClipboardEditorClose => "clipboardEditorClose",
      Self::ClipboardWatcherStart => "clipboardWatcherStart",
      Self::ClipboardWatcherRead => "clipboardWatcherRead",
      Self::ClipboardWindowOpen => "clipboardWindowOpen",
      Self::ClipboardWindowHide => "clipboardWindowHide",
      Self::ClipboardShortcutRegister => "clipboardShortcutRegister",
      Self::RegistryConnectionSubscribe => "registryConnectionSubscribe",
      Self::ActivityRead => "activityRead",
      Self::ActivitySubscribe => "activitySubscribe",
      Self::ActivityUpdate => "activityUpdate",
      Self::ShortcutUpdate => "shortcutUpdate",
      Self::PermissionsUpdate => "permissionsUpdate",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopTelemetryErrorCode {
  UnhandledError,
  UnhandledRejection,
  ReactCaught,
  ReactRecoverable,
  ReactUncaught,
  TypefaceUnavailable,
  InvalidResponse,
  InvokeFailed,
  EventSubscriptionFailed,
  ClipboardUnavailable,
  WatcherUnavailable,
  LockPoisoned,
  FormatReadFailed,
  PersistenceFailed,
  WindowUnavailable,
  WindowLabelMismatch,
  /// The system declined activating stella for a window people type into.
  ActivationDeclined,
  ShortcutUnavailable,
  UncleanExit,
}

impl DesktopTelemetryErrorCode {
  fn as_str(self) -> &'static str {
    match self {
      Self::UnhandledError => "unhandledError",
      Self::UnhandledRejection => "unhandledRejection",
      Self::ReactCaught => "reactCaught",
      Self::ReactRecoverable => "reactRecoverable",
      Self::ReactUncaught => "reactUncaught",
      Self::TypefaceUnavailable => "typefaceUnavailable",
      Self::InvalidResponse => "invalidResponse",
      Self::InvokeFailed => "invokeFailed",
      Self::EventSubscriptionFailed => "eventSubscriptionFailed",
      Self::ClipboardUnavailable => "clipboardUnavailable",
      Self::WatcherUnavailable => "watcherUnavailable",
      Self::LockPoisoned => "lockPoisoned",
      Self::FormatReadFailed => "formatReadFailed",
      Self::PersistenceFailed => "persistenceFailed",
      Self::WindowUnavailable => "windowUnavailable",
      Self::WindowLabelMismatch => "windowLabelMismatch",
      Self::ActivationDeclined => "activationDeclined",
      Self::ShortcutUnavailable => "shortcutUnavailable",
      Self::UncleanExit => "uncleanExit",
    }
  }
}

/// Which kind of failure this was, as a fixed classification. The only thing
/// about a failure a local-only window reports beyond its code: every value
/// is named here, so it cannot carry content or a digest of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopTelemetryReason {
  /// The window's account binding no longer matches the current account.
  AccountUnavailable,
  /// The local feature is off, or its account is being replaced.
  FeatureUnavailable,
  /// The native side refused the command for this window.
  WindowRefused,
  BillingRequestFailed,
  TypeError,
  ReferenceError,
  RangeError,
  SyntaxError,
  OtherError,
  /// A thrown value or rejection none of the above describes.
  Unclassified,
  ImageExportCleanup,
  HistoryCapture,
  RetentionSweep,
  /// The program that copied did not answer, so its clip was not read.
  CopySourceUnanswered,
}

impl DesktopTelemetryReason {
  fn as_str(self) -> &'static str {
    match self {
      Self::AccountUnavailable => "accountUnavailable",
      Self::FeatureUnavailable => "featureUnavailable",
      Self::WindowRefused => "windowRefused",
      Self::BillingRequestFailed => "billingRequestFailed",
      Self::TypeError => "typeError",
      Self::ReferenceError => "referenceError",
      Self::RangeError => "rangeError",
      Self::SyntaxError => "syntaxError",
      Self::OtherError => "otherError",
      Self::Unclassified => "unclassified",
      Self::ImageExportCleanup => "imageExportCleanup",
      Self::HistoryCapture => "historyCapture",
      Self::RetentionSweep => "retentionSweep",
      Self::CopySourceUnanswered => "copySourceUnanswered",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DesktopErrorReport {
  pub window: DesktopTelemetryWindow,
  pub operation: DesktopTelemetryOperation,
  pub code: DesktopTelemetryErrorCode,
}

const MAX_ERROR_NAME_CHARS: usize = 64;
const MAX_ERROR_MESSAGE_CHARS: usize = 200;
const MAX_ERROR_FRAME_CHARS: usize = 160;
/// Distinct error events kept per process before further reports are dropped.
const MAX_REPORTED_ERRORS: usize = 200;

/// What went wrong, without what the user was working on. The webview redacts
/// before sending; this side is the trust boundary and redacts again, so a
/// report can never carry clipboard text, search terms or document content
/// even if the webview's copy of the rules drifts.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DesktopErrorDetail {
  /// The thrown value's class (`TypeError`), or its type for non-errors.
  pub error_name: String,
  pub message: String,
  /// `function@file:line:col` of the top frame; bundle file names only.
  pub frame: Option<String>,
}

impl DesktopErrorDetail {
  pub(crate) fn sanitized(self) -> Self {
    let error_name = bounded_identifier(&self.error_name, MAX_ERROR_NAME_CHARS)
      .unwrap_or_else(|| "unknown".to_string());
    // Only engine-written messages keep their text; everything else is a
    // digest, computed here when the webview did not already send one.
    let message = if ENGINE_ERROR_CLASSES.contains(&error_name.as_str()) {
      redact_error_message(&self.message)
    } else if is_message_digest(&self.message) {
      self.message
    } else {
      message_digest(&self.message)
    };
    Self {
      error_name,
      message,
      frame: self.frame.as_deref().and_then(sanitized_frame),
    }
  }
}

/// Error classes whose messages the engine writes: they describe code, not
/// data, once quoted spans are redacted. Mirrors the webview allowlist.
const ENGINE_ERROR_CLASSES: [&str; 7] = [
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "DOMException",
];
const MESSAGE_DIGEST_PREFIX: &str = "poly64:";

/// A 64-bit polynomial rolling hash over the UTF-8 bytes (FNV's offset and
/// prime, multiply-add), as 16 hex digits; the webview computes the same.
pub(crate) fn message_digest(message: &str) -> String {
  let mut hash: u64 = 14_695_981_039_346_656_037;
  for byte in message.bytes() {
    hash = hash
      .wrapping_mul(1_099_511_628_211)
      .wrapping_add(u64::from(byte));
  }
  format!("{MESSAGE_DIGEST_PREFIX}{hash:016x}")
}

pub(crate) fn is_message_digest(value: &str) -> bool {
  value
    .strip_prefix(MESSAGE_DIGEST_PREFIX)
    .is_some_and(|hex| hex.len() == 16 && hex.chars().all(|c| c.is_ascii_hexdigit()))
}

/// Keeps a value made only of identifier characters; anything else is not a
/// class name or a frame and is dropped rather than trimmed into one.
fn bounded_identifier(value: &str, max_chars: usize) -> Option<String> {
  let value = value.trim();
  let valid = !value.is_empty()
    && value.chars().count() <= max_chars
    && value
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.'));
  valid.then(|| value.to_string())
}

fn sanitized_frame(frame: &str) -> Option<String> {
  let frame = frame.trim();
  let valid = !frame.is_empty()
    && frame.chars().count() <= MAX_ERROR_FRAME_CHARS
    && frame.chars().all(|c| {
      c.is_ascii_alphanumeric()
        || matches!(c, '_' | '$' | '.' | ':' | '@' | '-' | '<' | '>')
    });
  valid.then(|| frame.to_string())
}

/// Error messages quote the data they choked on (`Unexpected token 'x', "…" is
/// not valid JSON`), so every quoted span becomes `"…"`, except single-quoted
/// code identifiers such as `'item.sourceApp.name'`, which name code, not
/// content. URLs and long unbroken tokens (blobs, base64) are dropped too.
pub(crate) fn redact_error_message(message: &str) -> String {
  let mut output = String::with_capacity(message.len());
  let mut rest = message;
  while let Some(start) = rest.find(['"', '\'', '`']) {
    let quote = rest[start..].chars().next().unwrap_or('"');
    output.push_str(&rest[..start]);
    let after = &rest[start + quote.len_utf8()..];
    let Some(end) = after.find(quote) else {
      // An unterminated quote: everything after it is content.
      output.push_str("\"…\"");
      rest = "";
      break;
    };
    let quoted = &after[..end];
    let is_code_identifier = quote == '\''
      && !quoted.is_empty()
      && quoted
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.' | '[' | ']'));
    if is_code_identifier {
      output.push('\'');
      output.push_str(quoted);
      output.push('\'');
    } else {
      output.push_str("\"…\"");
    }
    rest = &after[end + quote.len_utf8()..];
  }
  output.push_str(rest);
  let collapsed = output
    .split_whitespace()
    .map(|token| {
      if token.starts_with("http://") || token.starts_with("https://") {
        "<url>"
      } else if token.chars().count() > 48 {
        "…"
      } else {
        token
      }
    })
    .collect::<Vec<_>>()
    .join(" ");
  let mut bounded: String = collapsed.chars().take(MAX_ERROR_MESSAGE_CHARS).collect();
  if bounded.chars().count() < collapsed.chars().count() {
    bounded.push('…');
  }
  bounded
}

/// A webview error report: the allowlisted classification plus optional
/// redacted detail.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DesktopFrontendErrorReport {
  pub window: DesktopTelemetryWindow,
  pub operation: DesktopTelemetryOperation,
  pub code: DesktopTelemetryErrorCode,
  #[serde(default)]
  pub detail: Option<DesktopErrorDetail>,
  #[serde(default)]
  pub reason: Option<DesktopTelemetryReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DesktopErrorEvent {
  report: DesktopErrorReport,
  detail: Option<DesktopErrorDetail>,
  reason: Option<DesktopTelemetryReason>,
}

/// Startup phases measured on the clipboard path. Spans carry durations and
/// counts only: never clipboard content, source-app identities, or search text.
// The `Clipboard` prefix is the wire namespace shared with the frontend
// contract and mirrors `DesktopTelemetryOperation`; other windows will add
// unprefixed spans, so the shared prefix is intentional, not redundant.
#[allow(clippy::enum_variant_names)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopTelemetrySpan {
  /// Keychain read or key creation inside clipboard initialization.
  ClipboardKeychainRead,
  /// Encrypted history file read, decryption, and parsing.
  ClipboardStoreLoad,
  /// Whole initialization: the blocking load off the mutex plus install.
  ClipboardInitialize,
  /// Show request until the WebView window builder returned.
  ClipboardWindowCreate,
  /// Show request until the page finished loading and the window was shown.
  ClipboardPageLoad,
  /// Show request until an existing window was shown and focused.
  ClipboardWindowShow,
  /// Navigation start until the React shell committed.
  ClipboardShellCommit,
  /// Time the first snapshot command waited for the manager mutex.
  ClipboardSnapshotLockWait,
  /// Time the first snapshot command spent pruning and cloning history.
  ClipboardSnapshotBuild,
  /// Frontend round trip of the first snapshot request.
  ClipboardSnapshotRequest,
  /// Navigation start until the first frame after a snapshot was applied.
  ClipboardFirstPaint,
  /// Navigation start until a snapshot with settled persistence was applied.
  ClipboardHistoryReady,
  /// Window focus after a reopen until the next painted frame.
  ClipboardReopenPaint,
  /// Edit request until the editor window read its clip: a created window
  /// (first open) or a reused one (reopen).
  ClipboardEditorOpen,
}

impl DesktopTelemetrySpan {
  fn as_str(self) -> &'static str {
    match self {
      Self::ClipboardKeychainRead => "clipboardKeychainRead",
      Self::ClipboardStoreLoad => "clipboardStoreLoad",
      Self::ClipboardInitialize => "clipboardInitialize",
      Self::ClipboardWindowCreate => "clipboardWindowCreate",
      Self::ClipboardPageLoad => "clipboardPageLoad",
      Self::ClipboardWindowShow => "clipboardWindowShow",
      Self::ClipboardShellCommit => "clipboardShellCommit",
      Self::ClipboardSnapshotLockWait => "clipboardSnapshotLockWait",
      Self::ClipboardSnapshotBuild => "clipboardSnapshotBuild",
      Self::ClipboardSnapshotRequest => "clipboardSnapshotRequest",
      Self::ClipboardFirstPaint => "clipboardFirstPaint",
      Self::ClipboardHistoryReady => "clipboardHistoryReady",
      Self::ClipboardReopenPaint => "clipboardReopenPaint",
      Self::ClipboardEditorOpen => "clipboardEditorOpen",
    }
  }
}

/// How the clipboard window came to be shown. Each kind has its own startup
/// profile and is analyzed separately.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardOpenKind {
  /// Revealed while the process started.
  Launch,
  /// Window created on demand by an already running process.
  FirstOpen,
  /// Window created hidden ahead of its first open.
  Prepared,
  /// Existing hidden window shown again.
  Reopen,
}

impl ClipboardOpenKind {
  fn as_str(self) -> &'static str {
    match self {
      Self::Launch => "launch",
      Self::FirstOpen => "firstOpen",
      Self::Prepared => "prepared",
      Self::Reopen => "reopen",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopTimingReport {
  pub window: DesktopTelemetryWindow,
  pub span: DesktopTelemetrySpan,
  pub duration: Duration,
  pub open_kind: Option<ClipboardOpenKind>,
  pub item_count: Option<usize>,
  pub payload_bytes: Option<usize>,
}

/// Timing the frontend may submit. Only the duration crosses the IPC boundary;
/// the native side attaches the open kind from its own startup trace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DesktopFrontendTimingReport {
  pub window: DesktopTelemetryWindow,
  pub span: DesktopTelemetrySpan,
  pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
enum NativeTelemetryEventName {
  #[serde(rename = "$exception")]
  Error,
  #[serde(rename = "desktop_timing")]
  Timing,
  #[serde(rename = "desktopCrashed")]
  Crash,
}

#[derive(Debug, Clone)]
enum DesktopTelemetryEvent {
  Error(DesktopErrorEvent),
  Timing(DesktopTimingReport),
  Crash(CrashReport),
}

const INITIAL_REPORTING_GENERATION: u64 = 0;
const TELEMETRY_OPT_OUT_MARKER: &str = "desktop-telemetry-disabled";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReportingPreference {
  Enabled,
  Disabled,
}

struct ReportingGate {
  preference: ReportingPreference,
  generation: u64,
}

struct QueuedTelemetryEvent {
  generation: u64,
  event: DesktopTelemetryEvent,
}

impl QueuedTelemetryEvent {
  fn can_send(&self, gate: &ReportingGate) -> bool {
    gate.preference == ReportingPreference::Enabled
      && gate.generation == self.generation
  }
}

fn reporting_gate(opt_out: &MarkerFile) -> ReportingGate {
  let preference = match opt_out.read_state() {
    Ok(false) => ReportingPreference::Enabled,
    Ok(true) => ReportingPreference::Disabled,
    Err(_) => {
      tracing::warn!("desktop telemetry preference unavailable; reporting disabled");
      ReportingPreference::Disabled
    }
  };
  ReportingGate {
    preference,
    generation: INITIAL_REPORTING_GENERATION,
  }
}

#[derive(Clone)]
pub struct DesktopTelemetry {
  reported: Arc<Mutex<HashSet<DesktopErrorEvent>>>,
  sender: Option<mpsc::Sender<QueuedTelemetryEvent>>,
  gate: Arc<RwLock<ReportingGate>>,
  opt_out: Arc<MarkerFile>,
}

struct AnalyticsSinkConfig {
  endpoint: Url,
  key: String,
  process_id: String,
}

impl DesktopTelemetry {
  pub fn start() -> Self {
    let reported = Arc::new(Mutex::new(HashSet::new()));
    let opt_out = Arc::new(MarkerFile::in_app_data(TELEMETRY_OPT_OUT_MARKER));
    let gate = Arc::new(RwLock::new(reporting_gate(&opt_out)));
    let Some(config) = AnalyticsSinkConfig::resolve() else {
      return Self {
        reported,
        sender: None,
        gate,
        opt_out,
      };
    };
    let (sender, receiver) = mpsc::channel(REPORT_QUEUE_CAPACITY);
    tauri::async_runtime::spawn(run_observability_worker(
      config,
      receiver,
      Arc::clone(&gate),
    ));
    Self {
      reported,
      sender: Some(sender),
      gate,
      opt_out,
    }
  }

  pub fn is_enabled(&self) -> bool {
    self.sender.is_some()
      && self
        .gate
        .try_read()
        .is_ok_and(|gate| gate.preference == ReportingPreference::Enabled)
  }

  pub fn capture_startup_crash(&self, report: CrashReport) {
    self.enqueue_with_generation(
      DesktopTelemetryEvent::Crash(report),
      Some(INITIAL_REPORTING_GENERATION),
    );
  }

  async fn set_reporting(
    &self,
    enabled: bool,
    monitor: &DesktopCrashMonitor,
  ) -> Result<bool, String> {
    // An in-flight request holds a read lease. Once this write completes,
    // no old request remains, and queued generations cannot be replayed.
    let mut gate = self.gate.write().await;
    if enabled {
      self.opt_out.clear()?;
    } else {
      self.opt_out.set()?;
    }
    gate.preference = if enabled {
      ReportingPreference::Enabled
    } else {
      ReportingPreference::Disabled
    };
    gate.generation = gate
      .generation
      .checked_add(1)
      .expect("telemetry generation exhausted");
    monitor.set_reporting(enabled && self.sender.is_some());
    if !enabled && let Ok(mut reported) = self.reported.lock() {
      reported.clear();
    }
    // Released only once the crash monitor and the reported set follow the
    // new preference, so no request observes a half-applied change.
    drop(gate);
    Ok(enabled)
  }

  pub fn capture(&self, report: DesktopErrorReport) {
    self.capture_event(DesktopErrorEvent {
      report,
      detail: None,
      reason: None,
    });
  }

  /// A native failure whose report is shared by several call sites.
  pub fn capture_with_reason(
    &self,
    report: DesktopErrorReport,
    reason: DesktopTelemetryReason,
  ) {
    self.capture_event(DesktopErrorEvent {
      report,
      detail: None,
      reason: Some(reason),
    });
  }

  /// Local-only views (clipboard, activity) may report classifications, never
  /// free-form content or content-derived digests. The native caller, not the
  /// payload, owns this rule: `detail` is dropped for them, and `reason` stays
  /// because its type only holds fixed classifications.
  pub fn capture_frontend(
    &self,
    mut report: DesktopFrontendErrorReport,
    caller_label: &str,
  ) {
    match caller_label {
      "clipboard" => {
        report.window = DesktopTelemetryWindow::Clipboard;
        report.detail = None;
      }
      "clipboard-editor" => {
        report.window = DesktopTelemetryWindow::ClipboardEditor;
        report.detail = None;
      }
      crate::activity_window::ACTIVITY_WINDOW_LABEL => {
        report.window = DesktopTelemetryWindow::Activity;
        report.detail = None;
      }
      // The panel shows the transcript, so its reports carry codes only.
      crate::dictation_preview::PREVIEW_WINDOW_LABEL => {
        report.window = DesktopTelemetryWindow::Main;
        report.detail = None;
      }
      crate::onboarding::ONBOARDING_WINDOW_LABEL => {
        report.window = DesktopTelemetryWindow::Onboarding;
      }
      crate::accessibility_guide::GUIDE_WINDOW_LABEL => {
        report.window = DesktopTelemetryWindow::Onboarding;
      }
      // A transcript is a client's words; a report never carries them.
      crate::transcribe_recording::TRANSCRIBE_WINDOW_LABEL => {
        report.window = DesktopTelemetryWindow::Transcribe;
        report.detail = None;
      }
      // The document and the certificate in it name people.
      crate::pdf_signing::DIALOG_LABEL => {
        report.window = DesktopTelemetryWindow::PdfSignDialog;
        report.detail = None;
      }
      // Its question names the account and the server.
      "selfhost-connect-dialog" => {
        report.window = DesktopTelemetryWindow::SelfHostConnectDialog;
        report.detail = None;
      }
      // Its question names the document and the person who asks.
      "takeover-dialog" => {
        report.window = DesktopTelemetryWindow::TakeoverDialog;
        report.detail = None;
      }
      _ => {}
    }
    self.capture_event(DesktopErrorEvent {
      report: DesktopErrorReport {
        window: report.window,
        operation: report.operation,
        code: report.code,
      },
      detail: report.detail.map(DesktopErrorDetail::sanitized),
      reason: report.reason,
    });
  }

  fn capture_event(&self, event: DesktopErrorEvent) {
    if !self.is_enabled() {
      return;
    }
    // Each distinct failure reports once per process; the cap stops a
    // rejection loop with a changing message from flooding the sink.
    let is_new = self.reported.lock().is_ok_and(|mut reported| {
      reported.len() < MAX_REPORTED_ERRORS && reported.insert(event.clone())
    });
    if !is_new {
      return;
    }

    let detail = event.detail.as_ref();
    tracing::error!(
      window = ?event.report.window,
      operation = ?event.report.operation,
      code = ?event.report.code,
      reason = event.reason.map(DesktopTelemetryReason::as_str),
      error_name = detail.map(|detail| detail.error_name.as_str()),
      error_message = detail.map(|detail| detail.message.as_str()),
      error_frame = detail.and_then(|detail| detail.frame.as_deref()),
      "desktop operation failed"
    );
    self.enqueue(DesktopTelemetryEvent::Error(event));
  }

  pub fn capture_timing(&self, report: DesktopTimingReport) {
    tracing::info!(
      window = ?report.window,
      span = ?report.span,
      duration_ms = report.duration.as_millis(),
      open_kind = ?report.open_kind,
      item_count = report.item_count,
      payload_bytes = report.payload_bytes,
      "desktop timing"
    );
    self.enqueue(DesktopTelemetryEvent::Timing(report));
  }

  fn enqueue(&self, event: DesktopTelemetryEvent) {
    self.enqueue_with_generation(event, None);
  }

  fn enqueue_with_generation(
    &self,
    event: DesktopTelemetryEvent,
    expected: Option<u64>,
  ) {
    let Ok(gate) = self.gate.try_read() else {
      return;
    };
    if gate.preference == ReportingPreference::Disabled
      || expected.is_some_and(|generation| generation != gate.generation)
    {
      return;
    }
    let Some(sender) = &self.sender else {
      return;
    };
    if sender
      .try_send(QueuedTelemetryEvent {
        generation: gate.generation,
        event,
      })
      .is_err()
    {
      tracing::warn!("desktop telemetry queue is unavailable");
    }
  }
}

impl AnalyticsSinkConfig {
  fn resolve() -> Option<Self> {
    #[cfg(debug_assertions)]
    std::env::var_os("STELLA_DESKTOP_TELEMETRY_LOCAL_DEBUG")?;

    let key = std::env::var("VITE_POSTHOG_KEY")
      .ok()
      .or_else(|| option_env!("VITE_POSTHOG_KEY").map(str::to_string))?;
    if key == ANALYTICS_KEY_PREFIX
      || !key.starts_with(ANALYTICS_KEY_PREFIX)
      || key.len() > 256
    {
      return None;
    }

    let host = std::env::var("VITE_POSTHOG_HOST")
      .ok()
      .or_else(|| option_env!("VITE_POSTHOG_HOST").map(str::to_string))
      .unwrap_or_else(|| DEFAULT_ANALYTICS_HOST.to_string());
    let mut host = Url::parse(&host).ok()?;
    let local_debug = cfg!(debug_assertions)
      && std::env::var_os("STELLA_DESKTOP_TELEMETRY_LOCAL_DEBUG").is_some();
    if (host.scheme() != "https" && !(local_debug && host.scheme() == "http"))
      || host.username() != ""
      || host.password().is_some()
      || host.query().is_some()
      || host.fragment().is_some()
    {
      return None;
    }
    if !host.path().ends_with('/') {
      host.set_path(&format!("{}/", host.path()));
    }
    let endpoint = host.join(ANALYTICS_CAPTURE_PATH).ok()?;
    Some(Self {
      endpoint,
      key,
      process_id: uuid::Uuid::new_v4().to_string(),
    })
  }
}

fn analytics_error_payload(
  config: &AnalyticsSinkConfig,
  event: &DesktopErrorEvent,
) -> Value {
  let window = event.report.window.as_str();
  let operation = event.report.operation.as_str();
  let code = event.report.code.as_str();
  let detail = event.detail.as_ref();
  // One issue per failure, not per classification: two different rejections
  // under `runtime/unhandledRejection` must not collapse into one group.
  let mut fingerprint = format!("desktop:{window}:{operation}:{code}");
  if let Some(detail) = detail {
    fingerprint.push(':');
    fingerprint.push_str(&detail.error_name);
    if let Some(frame) = &detail.frame {
      fingerprint.push(':');
      fingerprint.push_str(frame);
    }
    // Two string rejections share a class and have no frame; the message
    // digest keeps them apart without carrying text.
    fingerprint.push(':');
    fingerprint.push_str(&message_digest(&detail.message));
  } else if let Some(reason) = event.reason {
    // Without detail, the reason is what keeps two failures apart.
    fingerprint.push(':');
    fingerprint.push_str(reason.as_str());
  }
  json!({
    "api_key": config.key,
    "event": NativeTelemetryEventName::Error,
    "properties": {
      "$exception_fingerprint": fingerprint,
      "$exception_list": [{
        "type": detail.map_or(code, |detail| detail.error_name.as_str()),
        "value": detail.map_or("", |detail| detail.message.as_str()),
      }],
      "$exception_type": code,
      "$process_person_profile": false,
      "app_commit": option_env!("STELLA_COMMIT_SHA"),
      "app_version": env!("CARGO_PKG_VERSION"),
      "desktop_window": window,
      "distinct_id": config.process_id,
      "error_frame": detail.and_then(|detail| detail.frame.as_deref()),
      "error_name": detail.map(|detail| detail.error_name.as_str()),
      "failure_reason": event.reason.map(DesktopTelemetryReason::as_str),
      "operation": operation,
      "os": std::env::consts::OS,
      "service_name": "stella-desktop",
    }
  })
}

fn analytics_timing_payload(
  config: &AnalyticsSinkConfig,
  report: DesktopTimingReport,
) -> Value {
  json!({
    "api_key": config.key,
    "event": NativeTelemetryEventName::Timing,
    "properties": {
      "$process_person_profile": false,
      "app_commit": option_env!("STELLA_COMMIT_SHA"),
      "app_version": env!("CARGO_PKG_VERSION"),
      "desktop_window": report.window.as_str(),
      "distinct_id": config.process_id,
      "duration_ms": u64::try_from(report.duration.as_millis()).unwrap_or(u64::MAX),
      "item_count": report.item_count,
      "open_kind": report.open_kind.map(ClipboardOpenKind::as_str),
      // Splits latency spans by platform: fixes like clipboard window
      // parking are platform-specific, and their effect must be readable
      // per OS.
      "os": std::env::consts::OS,
      "payload_bytes": report.payload_bytes,
      "service_name": "stella-desktop",
      "span": report.span.as_str(),
    }
  })
}

fn analytics_crash_payload(config: &AnalyticsSinkConfig, report: CrashReport) -> Value {
  let diagnostic = json!(report);
  json!({
    "api_key": config.key,
    "event": NativeTelemetryEventName::Crash,
    "properties": {
      "$process_person_profile": false,
      "app_commit": option_env!("STELLA_COMMIT_SHA"),
      "app_version": env!("CARGO_PKG_VERSION"),
      "desktop_window": DesktopTelemetryWindow::Main.as_str(),
      "operation": DesktopTelemetryOperation::Runtime.as_str(),
      "code": DesktopTelemetryErrorCode::UncleanExit.as_str(),
      "distinct_id": config.process_id,
      "os": std::env::consts::OS,
      "service_name": "stella-desktop",
      "kind": diagnostic["kind"],
      "panic": diagnostic.get("panic"),
      "native": diagnostic.get("native"),
    }
  })
}

fn analytics_payload(
  config: &AnalyticsSinkConfig,
  event: DesktopTelemetryEvent,
) -> Value {
  let mut payload = match event {
    DesktopTelemetryEvent::Error(event) => analytics_error_payload(config, &event),
    DesktopTelemetryEvent::Timing(report) => analytics_timing_payload(config, report),
    DesktopTelemetryEvent::Crash(report) => analytics_crash_payload(config, report),
  };
  // PostHog replaces a null IP with the request IP; a constant address
  // prevents that fallback for every event at the transport boundary.
  payload["properties"]["$ip"] = Value::String("0.0.0.0".to_string());
  payload["properties"]["$geoip_disable"] = Value::Bool(true);
  payload
}

async fn run_observability_worker(
  config: AnalyticsSinkConfig,
  mut receiver: mpsc::Receiver<QueuedTelemetryEvent>,
  gate: Arc<RwLock<ReportingGate>>,
) {
  let Ok(client) = DesktopHttpClient::new(HttpClientOptions {
    timeout: Some(REQUEST_TIMEOUT),
    ..Default::default()
  }) else {
    tracing::warn!("desktop telemetry client could not start");
    return;
  };
  while let Some(queued) = receiver.recv().await {
    let reporting = gate.read().await;
    if !queued.can_send(&reporting) {
      continue;
    }
    let status = client
      .post(config.endpoint.clone())
      .json(&analytics_payload(&config, queued.event))
      .send()
      .await
      .map(|response| response.status());
    match status {
      Ok(status) if status.is_success() => {}
      Ok(status) => tracing::warn!(
        status = status.as_u16(),
        "desktop telemetry delivery was rejected"
      ),
      Err(_) => tracing::warn!("desktop telemetry delivery failed"),
    }
  }
}

#[tauri::command]
pub async fn get_desktop_telemetry_enabled(
  telemetry: State<'_, DesktopTelemetry>,
) -> Result<bool, String> {
  Ok(telemetry.gate.read().await.preference == ReportingPreference::Enabled)
}

#[tauri::command]
pub async fn set_desktop_telemetry_enabled(
  enabled: bool,
  telemetry: State<'_, DesktopTelemetry>,
  monitor: State<'_, DesktopCrashMonitor>,
) -> Result<bool, String> {
  telemetry.set_reporting(enabled, &monitor).await
}

#[tauri::command]
pub fn desktop_report_error(
  report: DesktopFrontendErrorReport,
  telemetry: State<'_, DesktopTelemetry>,
  window: tauri::WebviewWindow,
) {
  telemetry.capture_frontend(report, window.label());
}

#[tauri::command]
pub fn desktop_report_timing(
  report: DesktopFrontendTimingReport,
  telemetry: State<'_, DesktopTelemetry>,
  startup: State<'_, ClipboardStartupTrace>,
) {
  // The startup trace holds the kind the window was created with, so it only
  // labels the initial-open spans. It tells a focus paint apart by itself:
  // only the first one can be anything but a reopen.
  let open_kind = match (report.window, report.span) {
    (DesktopTelemetryWindow::Clipboard, DesktopTelemetrySpan::ClipboardReopenPaint) => {
      let Some(open_kind) = startup.focus_paint_kind() else {
        return;
      };
      Some(open_kind)
    }
    // Nobody waited for a page that loaded hidden.
    (DesktopTelemetryWindow::Clipboard, _)
      if startup.open_kind() == Some(ClipboardOpenKind::Prepared) =>
    {
      return;
    }
    (DesktopTelemetryWindow::Clipboard, _) => startup.open_kind(),
    (
      DesktopTelemetryWindow::Main
      | DesktopTelemetryWindow::ClipboardEditor
      | DesktopTelemetryWindow::TakeoverDialog
      | DesktopTelemetryWindow::SelfHostConnectDialog
      | DesktopTelemetryWindow::PdfSignDialog
      | DesktopTelemetryWindow::Activity
      | DesktopTelemetryWindow::Onboarding
      | DesktopTelemetryWindow::Transcribe,
      _,
    ) => None,
  };
  telemetry.capture_timing(DesktopTimingReport {
    window: report.window,
    span: report.span,
    duration: Duration::from_millis(report.duration_ms),
    open_kind,
    item_count: None,
    payload_bytes: None,
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  #[derive(Deserialize)]
  #[serde(rename_all = "camelCase")]
  struct FrontendTelemetryContract {
    native_events: Vec<NativeTelemetryEventName>,
    windows: Vec<DesktopTelemetryWindow>,
    operations: Vec<DesktopTelemetryOperation>,
    error_codes: Vec<DesktopTelemetryErrorCode>,
    reasons: Vec<DesktopTelemetryReason>,
    spans: Vec<DesktopTelemetrySpan>,
  }

  fn config() -> AnalyticsSinkConfig {
    AnalyticsSinkConfig {
      endpoint: Url::parse("https://example.com/capture/").unwrap(),
      key: "phc_test".to_string(),
      process_id: "process-test".to_string(),
    }
  }

  fn report() -> DesktopErrorReport {
    DesktopErrorReport {
      window: DesktopTelemetryWindow::Clipboard,
      operation: DesktopTelemetryOperation::ClipboardHistoryRead,
      code: DesktopTelemetryErrorCode::InvalidResponse,
    }
  }

  #[test]
  fn native_event_contract_includes_crashes_and_payload_is_allowlisted() {
    let contract: FrontendTelemetryContract = serde_json::from_str(include_str!(
      "../../fixtures/desktop-telemetry-contract.json"
    ))
    .unwrap();
    let reports = [
      analytics_payload(&config(), DesktopTelemetryEvent::Error(event(None))),
      analytics_payload(
        &config(),
        DesktopTelemetryEvent::Timing(DesktopTimingReport {
          window: DesktopTelemetryWindow::Main,
          span: DesktopTelemetrySpan::ClipboardInitialize,
          duration: Duration::ZERO,
          open_kind: None,
          item_count: None,
          payload_bytes: None,
        }),
      ),
      analytics_payload(
        &config(),
        DesktopTelemetryEvent::Crash(CrashReport::Unknown),
      ),
    ];
    for payload in &reports {
      let properties = payload["properties"].as_object().unwrap();
      assert_eq!(properties.get("$ip"), Some(&json!("0.0.0.0")));
      assert_eq!(properties.get("$geoip_disable"), Some(&Value::Bool(true)));
    }
    let names = contract
      .native_events
      .iter()
      .map(|name| serde_json::to_value(name).unwrap())
      .collect::<Vec<_>>();
    assert_eq!(
      names,
      reports
        .iter()
        .map(|payload| payload["event"].clone())
        .collect::<Vec<_>>()
    );
    let properties = reports[2]["properties"].as_object().unwrap();
    let keys = properties
      .keys()
      .map(String::as_str)
      .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
      keys,
      [
        "$process_person_profile",
        "$ip",
        "$geoip_disable",
        "app_commit",
        "app_version",
        "code",
        "desktop_window",
        "distinct_id",
        "kind",
        "native",
        "operation",
        "os",
        "panic",
        "service_name"
      ]
      .into_iter()
      .collect()
    );
    assert_eq!(properties["kind"], "unknown");
    assert_eq!(properties["code"], "uncleanExit");
  }

  fn all_event_kinds() -> [DesktopTelemetryEvent; 3] {
    [
      DesktopTelemetryEvent::Error(event(None)),
      DesktopTelemetryEvent::Timing(DesktopTimingReport {
        window: DesktopTelemetryWindow::Main,
        span: DesktopTelemetrySpan::ClipboardInitialize,
        duration: Duration::ZERO,
        open_kind: None,
        item_count: None,
        payload_bytes: None,
      }),
      DesktopTelemetryEvent::Crash(CrashReport::Unknown),
    ]
  }

  #[tokio::test]
  async fn opt_out_persists_blocks_every_event_and_prevents_old_queue_replay() {
    let directory =
      std::env::temp_dir().join(format!("stella-telemetry-{}", uuid::Uuid::new_v4()));
    let preference = Arc::new(MarkerFile::at(directory.join("reporting-disabled")));
    let gate = Arc::new(RwLock::new(reporting_gate(&preference)));
    assert_eq!(gate.read().await.preference, ReportingPreference::Enabled);
    let (sender, mut receiver) = mpsc::channel(REPORT_QUEUE_CAPACITY);
    let telemetry = DesktopTelemetry {
      reported: Arc::new(Mutex::new(HashSet::new())),
      sender: Some(sender),
      gate: Arc::clone(&gate),
      opt_out: Arc::clone(&preference),
    };
    let monitor = DesktopCrashMonitor::at(directory.join("desktop-run.json"));
    let names = all_event_kinds()
      .into_iter()
      .map(|event| analytics_payload(&config(), event)["event"].clone())
      .collect::<Vec<_>>();
    let contract: FrontendTelemetryContract = serde_json::from_str(include_str!(
      "../../fixtures/desktop-telemetry-contract.json"
    ))
    .unwrap();
    assert_eq!(
      names,
      contract
        .native_events
        .iter()
        .map(|name| serde_json::to_value(name).unwrap())
        .collect::<Vec<_>>()
    );
    for event in all_event_kinds() {
      telemetry.enqueue(event);
    }
    let before_opt_out = (0..all_event_kinds().len())
      .map(|_| receiver.try_recv().unwrap())
      .collect::<Vec<_>>();
    assert!(
      before_opt_out
        .iter()
        .all(|event| event.can_send(&gate.try_read().unwrap()))
    );
    telemetry.set_reporting(false, &monitor).await.unwrap();
    assert_eq!(
      reporting_gate(&preference).preference,
      ReportingPreference::Disabled
    );
    for event in all_event_kinds() {
      telemetry.enqueue(event);
    }
    assert!(receiver.try_recv().is_err());
    assert!(
      before_opt_out
        .iter()
        .all(|event| !event.can_send(&gate.try_read().unwrap()))
    );
    telemetry.set_reporting(true, &monitor).await.unwrap();
    assert_eq!(
      reporting_gate(&preference).preference,
      ReportingPreference::Enabled
    );
    assert!(
      before_opt_out
        .iter()
        .all(|event| !event.can_send(&gate.try_read().unwrap()))
    );
    // A startup summary may finish reading after an off/on transition.
    // It belongs to the discarded startup generation, never the new one.
    telemetry.capture_startup_crash(CrashReport::Unknown);
    assert!(receiver.try_recv().is_err());
    for event in all_event_kinds() {
      telemetry.enqueue(event);
    }
    for _ in all_event_kinds() {
      assert!(
        receiver
          .try_recv()
          .unwrap()
          .can_send(&gate.try_read().unwrap())
      );
    }
    std::fs::remove_dir(directory).unwrap();
  }

  #[test]
  fn unreadable_preferences_disable_reporting() {
    let directory =
      std::env::temp_dir().join(format!("stella-telemetry-{}", uuid::Uuid::new_v4()));
    crate::local_store::create_private_dir(&directory).unwrap();
    assert_eq!(
      reporting_gate(&MarkerFile::at(directory.clone())).preference,
      ReportingPreference::Disabled
    );
    std::fs::remove_dir(directory).unwrap();
  }

  #[test]
  fn report_rejects_unknown_content_fields() {
    let value = json!({
      "window": "clipboard",
      "operation": "clipboardHistoryRead",
      "code": "invalidResponse",
      "clipboardText": "must never be accepted",
    });

    assert!(serde_json::from_value::<DesktopErrorReport>(value).is_err());
  }

  fn event(detail: Option<DesktopErrorDetail>) -> DesktopErrorEvent {
    DesktopErrorEvent {
      report: report(),
      detail,
      reason: None,
    }
  }

  #[test]
  fn payload_contains_only_allowlisted_diagnostics() {
    let payload = analytics_error_payload(&config(), &event(None));
    let properties = payload["properties"].as_object().unwrap();

    assert_eq!(payload["event"], "$exception");
    assert_eq!(properties["desktop_window"], "clipboard");
    assert_eq!(properties["operation"], "clipboardHistoryRead");
    assert_eq!(properties["$exception_type"], "invalidResponse");
    assert_eq!(properties["$exception_list"][0]["type"], "invalidResponse");
    assert!(!properties.contains_key("clipboardText"));
    assert!(!properties.contains_key("message"));
    assert!(!properties.contains_key("stack"));
  }

  #[test]
  fn detail_names_the_failure_and_splits_the_fingerprint() {
    let detail = DesktopErrorDetail {
      error_name: "TypeError".to_string(),
      message: "undefined is not an object (evaluating 'item.sourceApp.name')"
        .to_string(),
      frame: Some("renderCard@index-3f2a.js:12:34".to_string()),
    };

    let payload = analytics_error_payload(&config(), &event(Some(detail)));
    let properties = payload["properties"].as_object().unwrap();

    assert_eq!(properties["$exception_list"][0]["type"], "TypeError");
    assert_eq!(
      properties["$exception_list"][0]["value"],
      "undefined is not an object (evaluating 'item.sourceApp.name')"
    );
    assert_eq!(properties["error_name"], "TypeError");
    assert_eq!(properties["error_frame"], "renderCard@index-3f2a.js:12:34");
    let digest =
      message_digest("undefined is not an object (evaluating 'item.sourceApp.name')");
    assert_eq!(
      properties["$exception_fingerprint"],
      format!(
        "desktop:clipboard:clipboardHistoryRead:invalidResponse:TypeError:renderCard@index-3f2a.js:12:34:{digest}"
      )
    );
    // Classification stays the type PostHog filters on.
    assert_eq!(properties["$exception_type"], "invalidResponse");
  }

  #[test]
  fn detail_and_frontend_reports_reject_unknown_fields() {
    let detail = json!({
      "errorName": "TypeError",
      "message": "boom",
      "frame": null,
      "stack": "must never be accepted",
    });
    assert!(serde_json::from_value::<DesktopErrorDetail>(detail).is_err());

    let report = json!({
      "window": "clipboard",
      "operation": "runtime",
      "code": "unhandledRejection",
      "detail": { "errorName": "TypeError", "message": "boom", "frame": null },
      "plainText": "must never be accepted",
    });
    assert!(serde_json::from_value::<DesktopFrontendErrorReport>(report).is_err());
  }

  #[test]
  fn redaction_keeps_the_shape_of_a_message_and_drops_its_content() {
    assert_eq!(
      redact_error_message(
        r#"Unexpected token 'a', "Article 12 of the lease agreement" is not valid JSON"#
      ),
      r#"Unexpected token 'a', "…" is not valid JSON"#
    );
    assert_eq!(
      redact_error_message(
        "undefined is not an object (evaluating 'item.sourceApp.name')"
      ),
      "undefined is not an object (evaluating 'item.sourceApp.name')"
    );
    assert_eq!(
      redact_error_message("Cannot read 'tajná poznámka' from `notes`"),
      r#"Cannot read "…" from "…""#
    );
    assert_eq!(
      redact_error_message(
        "Load failed https://example.org/contracts/42?token=abc now"
      ),
      "Load failed <url> now"
    );
    assert_eq!(
      redact_error_message(&format!("blob {} rejected", "A".repeat(80))),
      "blob … rejected"
    );
    assert_eq!(
      redact_error_message("unterminated \"quote text"),
      "unterminated \"…\""
    );
    let long = redact_error_message(&"word ".repeat(100));
    assert_eq!(long.chars().count(), MAX_ERROR_MESSAGE_CHARS + 1);
    assert!(long.ends_with('…'));
  }

  #[test]
  fn sanitized_detail_rejects_names_and_frames_that_are_not_identifiers() {
    let detail = DesktopErrorDetail {
      error_name: "Type Error; DROP".to_string(),
      message: "x".to_string(),
      frame: Some("fn@index.js:1:2 \"quoted\"".to_string()),
    }
    .sanitized();

    assert_eq!(detail.error_name, "unknown");
    assert_eq!(detail.frame, None);
    let string_rejection = DesktopErrorDetail {
      error_name: "string".to_string(),
      message: "clipboard item no longer exists".to_string(),
      frame: Some("@index-3f2a.js:9:1".to_string()),
    }
    .sanitized();
    assert_eq!(
      string_rejection.frame.as_deref(),
      Some("@index-3f2a.js:9:1")
    );
    // A message the engine did not write never survives as text.
    assert_eq!(
      string_rejection.message,
      message_digest("clipboard item no longer exists")
    );
  }

  #[test]
  fn only_engine_error_messages_keep_their_text() {
    // Same vector as the webview test, so both sides agree on the digest.
    assert_eq!(message_digest("a"), "poly64:af63bd4c8601b840");
    let sanitize = |error_name: &str, message: &str| {
      DesktopErrorDetail {
        error_name: error_name.to_string(),
        message: message.to_string(),
        frame: None,
      }
      .sanitized()
      .message
    };

    assert_eq!(
      sanitize("TypeError", "null is not an object (evaluating 'a.b')"),
      "null is not an object (evaluating 'a.b')"
    );
    assert_eq!(
      sanitize("Error", "Attorney client notes"),
      message_digest("Attorney client notes")
    );
    assert_eq!(
      sanitize("object.copy", "clipboard write failed"),
      message_digest("clipboard write failed")
    );
    // A digest the webview already computed passes through unchanged.
    assert_eq!(
      sanitize("string", "poly64:af63bd4c8601b840"),
      "poly64:af63bd4c8601b840"
    );
    assert_eq!(
      sanitize("string", "poly64:not-a-digest"),
      message_digest("poly64:not-a-digest")
    );
  }

  #[test]
  fn distinct_details_report_separately_and_the_cap_holds() {
    let telemetry = DesktopTelemetry {
      reported: Arc::new(Mutex::new(HashSet::new())),
      sender: Some(mpsc::channel(REPORT_QUEUE_CAPACITY).0),
      gate: Arc::new(RwLock::new(ReportingGate {
        preference: ReportingPreference::Enabled,
        generation: INITIAL_REPORTING_GENERATION,
      })),
      opt_out: Arc::new(MarkerFile::at(
        std::env::temp_dir().join(format!("stella-opt-out-{}", uuid::Uuid::new_v4())),
      )),
    };
    let detail = |message: &str| {
      Some(DesktopErrorDetail {
        error_name: "TypeError".to_string(),
        message: message.to_string(),
        frame: None,
      })
    };

    telemetry.capture_event(event(detail("first")));
    telemetry.capture_event(event(detail("second")));
    telemetry.capture_event(event(detail("first")));
    assert_eq!(telemetry.reported.lock().unwrap().len(), 2);

    for index in 0..MAX_REPORTED_ERRORS {
      telemetry.capture_event(event(detail(&format!("flood {index}"))));
    }
    assert_eq!(
      telemetry.reported.lock().unwrap().len(),
      MAX_REPORTED_ERRORS
    );
  }

  #[test]
  fn a_reason_tells_two_detailless_reports_apart() {
    let reported = |reason| {
      analytics_error_payload(
        &config(),
        &DesktopErrorEvent {
          reason: Some(reason),
          ..event(None)
        },
      )
    };
    let refused = reported(DesktopTelemetryReason::AccountUnavailable);
    let failed = reported(DesktopTelemetryReason::BillingRequestFailed);

    assert_eq!(
      refused["properties"]["failure_reason"],
      "accountUnavailable"
    );
    assert_eq!(
      refused["properties"]["$exception_fingerprint"],
      "desktop:clipboard:clipboardHistoryRead:invalidResponse:accountUnavailable"
    );
    assert_ne!(
      refused["properties"]["$exception_fingerprint"],
      failed["properties"]["$exception_fingerprint"]
    );
    // A report with detail keeps the fingerprint its issue already has.
    let detailed = analytics_error_payload(
      &config(),
      &DesktopErrorEvent {
        reason: Some(DesktopTelemetryReason::TypeError),
        ..event(Some(DesktopErrorDetail {
          error_name: "TypeError".to_string(),
          message: "boom".to_string(),
          frame: None,
        }))
      },
    );
    assert_eq!(
      detailed["properties"]["$exception_fingerprint"],
      format!(
        "desktop:clipboard:clipboardHistoryRead:invalidResponse:TypeError:{}",
        message_digest("boom")
      )
    );
  }

  #[test]
  fn a_reason_outside_the_closed_set_is_rejected() {
    for reason in ["Sensitive clipboard text", "sha256:abcdef", "TypeError"] {
      let value = json!({
        "window": "clipboard",
        "operation": "runtime",
        "code": "unhandledError",
        "reason": reason,
      });
      assert!(serde_json::from_value::<DesktopFrontendErrorReport>(value).is_err());
    }
  }

  #[test]
  fn local_only_error_reports_cannot_export_details_or_claim_another_window() {
    for (caller_label, expected_window) in [
      ("clipboard", DesktopTelemetryWindow::Clipboard),
      ("clipboard-editor", DesktopTelemetryWindow::ClipboardEditor),
      ("activity", DesktopTelemetryWindow::Activity),
      ("dictation-preview", DesktopTelemetryWindow::Main),
      ("pdf-sign-dialog", DesktopTelemetryWindow::PdfSignDialog),
      (
        "selfhost-connect-dialog",
        DesktopTelemetryWindow::SelfHostConnectDialog,
      ),
      ("takeover-dialog", DesktopTelemetryWindow::TakeoverDialog),
    ] {
      for error_name in ["TypeError", "Error", "secret_identifier"] {
        let (sender, mut receiver) = mpsc::channel(1);
        let telemetry = DesktopTelemetry {
          reported: Arc::new(Mutex::new(HashSet::new())),
          sender: Some(sender),
          gate: Arc::new(RwLock::new(ReportingGate {
            preference: ReportingPreference::Enabled,
            generation: INITIAL_REPORTING_GENERATION,
          })),
          opt_out: Arc::new(MarkerFile::at(
            std::env::temp_dir()
              .join(format!("stella-opt-out-{}", uuid::Uuid::new_v4())),
          )),
        };
        telemetry.capture_frontend(
          DesktopFrontendErrorReport {
            window: DesktopTelemetryWindow::Main,
            operation: DesktopTelemetryOperation::Runtime,
            code: DesktopTelemetryErrorCode::UnhandledError,
            detail: Some(DesktopErrorDetail {
              error_name: error_name.to_string(),
              message: "sensitive clipboard text without quotes".to_string(),
              frame: Some("sensitive_identifier@index.js:1:1".to_string()),
            }),
            reason: Some(DesktopTelemetryReason::AccountUnavailable),
          },
          caller_label,
        );
        let DesktopTelemetryEvent::Error(event) = receiver.try_recv().unwrap().event
        else {
          panic!("expected an error classification");
        };
        assert_eq!(event.report.window, expected_window);
        assert_eq!(event.detail, None);
        assert_eq!(
          event.reason,
          Some(DesktopTelemetryReason::AccountUnavailable)
        );
      }
    }
  }

  #[test]
  fn non_error_metadata_cannot_deserialize_as_a_report() {
    for field in ["plainText", "html", "query", "sourceApp", "groupName"] {
      let mut value = serde_json::to_value(report()).unwrap();
      value
        .as_object_mut()
        .unwrap()
        .insert(field.to_string(), json!("private"));
      assert!(serde_json::from_value::<DesktopErrorReport>(value).is_err());
    }
  }

  #[test]
  fn frontend_telemetry_contract_deserializes_in_native_code() {
    let contract: FrontendTelemetryContract = serde_json::from_str(include_str!(
      "../../fixtures/desktop-telemetry-contract.json"
    ))
    .unwrap();

    for window in contract.windows {
      assert_eq!(
        serde_json::to_value(window).unwrap(),
        json!(window.as_str())
      );
    }
    for operation in contract.operations {
      assert_eq!(
        serde_json::to_value(operation).unwrap(),
        json!(operation.as_str())
      );
    }
    for error_code in contract.error_codes {
      assert_eq!(
        serde_json::to_value(error_code).unwrap(),
        json!(error_code.as_str())
      );
    }
    for reason in contract.reasons {
      assert_eq!(
        serde_json::to_value(reason).unwrap(),
        json!(reason.as_str())
      );
    }
    for span in contract.spans {
      assert_eq!(serde_json::to_value(span).unwrap(), json!(span.as_str()));
    }
  }

  #[test]
  fn frontend_timing_report_rejects_content_fields() {
    let value = json!({
      "window": "clipboard",
      "span": "clipboardFirstPaint",
      "durationMs": 12,
      "plainText": "must never be accepted",
    });

    assert!(serde_json::from_value::<DesktopFrontendTimingReport>(value).is_err());
  }

  #[test]
  fn timing_payload_contains_only_allowlisted_diagnostics() {
    let payload = analytics_timing_payload(
      &config(),
      DesktopTimingReport {
        window: DesktopTelemetryWindow::Clipboard,
        span: DesktopTelemetrySpan::ClipboardSnapshotBuild,
        duration: Duration::from_millis(7),
        open_kind: Some(ClipboardOpenKind::FirstOpen),
        item_count: Some(3),
        payload_bytes: Some(4096),
      },
    );
    let properties = payload["properties"].as_object().unwrap();

    assert_eq!(payload["event"], "desktop_timing");
    assert_eq!(properties["span"], "clipboardSnapshotBuild");
    assert_eq!(properties["duration_ms"], 7);
    assert_eq!(properties["open_kind"], "firstOpen");
    assert_eq!(properties["item_count"], 3);
    assert_eq!(properties["payload_bytes"], 4096);
    assert_eq!(properties["$process_person_profile"], false);
    assert_eq!(properties["os"], std::env::consts::OS);
    let allowed = [
      "$process_person_profile",
      "app_commit",
      "app_version",
      "desktop_window",
      "distinct_id",
      "duration_ms",
      "item_count",
      "open_kind",
      "os",
      "payload_bytes",
      "service_name",
      "span",
    ];
    for key in properties.keys() {
      assert!(allowed.contains(&key.as_str()), "unexpected property {key}");
    }
  }
}
