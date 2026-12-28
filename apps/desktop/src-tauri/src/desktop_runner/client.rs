//! The runner socket: one outbound WebSocket to the API, `hello`/`welcome`,
//! command handling, resending what the API has not acknowledged, and when
//! to reconnect.
//!
//! One task owns the socket. Harness hosts journal what runs produce through
//! [`RunSink`]s into the shared journal, which numbers each message, whether
//! or not a socket is up; the socket sends what the journal hands it while
//! connected and resends the journal's outbox after each `welcome`.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use tokio::{
  sync::{mpsc, watch},
  time::Instant,
};
use tokio_tungstenite::{
  WebSocketStream,
  tungstenite::{
    self, Message,
    protocol::{
      CloseFrame, Role, WebSocketConfig, frame::coding::CloseCode as WireCloseCode,
    },
  },
};
use uuid::Uuid;

use super::harness::{
  FolderAnswer, FolderDiffAnswer, Forwarded, HarnessHost, HarnessReports, JournaledRun,
  RunSink, ServedAccount,
};
use super::journal::{
  AccountReports, Change, Decision, Journal, RunRecord, SharedJournal, run_of, seq_of,
};
use super::state::{Backoff, RunnerState};
use crate::device_proof::DeviceKey;
use crate::http_client::{DesktopHttpClient, UpgradeError};
use crate::runner_protocol::{
  ActiveRun, CloseCode, DESKTOP_ID_HEADER, DesktopCapability, DesktopMessage,
  HELLO_TIMEOUT, HarnessReport, HarnessStatus, Hello, LinkedFolderReport,
  LinkedFoldersStatus, MAX_FRAME_BYTES, PATH, PING_INTERVAL, POLICY_VIOLATION_CODE,
  PROTOCOL, RunRef, RunRejected, RunStartCommand, ServerMessage, SiteGrantsRevision,
  UNACCEPTED_RUN, Welcome,
};

/// How long a connection waits for the first probes before its hello.
const FIRST_REPORTS_WAIT: Duration = Duration::from_secs(20);

/// How long a stopped runner may take to close its socket: a send the API does
/// not read never ends, and what comes after the runner waits for it.
const CLOSE_LIMIT: Duration = Duration::from_secs(1);

/// `hello` lists at most this many runs; the contract refuses more.
const MAX_ACTIVE_RUNS: usize = 64;

type Socket = WebSocketStream<reqwest::Upgraded>;

/// What a connection attempt authenticates with.
pub(crate) struct Authorized {
  pub(crate) api_base_url: String,
  pub(crate) bearer: zeroize::Zeroizing<String>,
  pub(crate) device_key: DeviceKey,
  /// Names the account the journal belongs to.
  pub(crate) namespace: String,
  /// Held until the upgrade completes, so the bearer is not rotated while
  /// the handshake still uses it.
  #[allow(dead_code, reason = "held only to be dropped after the handshake")]
  pub(crate) lease: Option<Box<dyn Send>>,
}

pub(crate) trait RunnerAuth: Send + Sync + 'static {
  /// The account to connect as, or `None` when it is not linked.
  fn authorize(&self) -> BoxFuture<'_, Result<Option<Authorized>, String>>;
  /// The API refused this computer or its account: whether agents may still
  /// work here is worth asking now.
  fn refused(&self) {}
}

/// Opens the journal of one account. Runs on a blocking thread: opening may
/// wait for the keychain.
pub(crate) trait JournalOpener: Send + Sync + 'static {
  fn open(&self, namespace: &str) -> Journal;
}

#[derive(Debug, Clone)]
pub(crate) struct RunnerTiming {
  pub(crate) connect_timeout: Duration,
  /// After `hello`, how long to wait for `welcome`.
  pub(crate) welcome_timeout: Duration,
  /// No frame, ping included, for this long: the socket is gone.
  pub(crate) silence_timeout: Duration,
  pub(crate) backoff_base: Duration,
  /// The longest wait between attempts to reach the API.
  pub(crate) backoff_cap: Duration,
  /// The longest wait after the API refused this account agents.
  pub(crate) refused_backoff_cap: Duration,
  /// Between checks for a linked account while there is none.
  pub(crate) signed_out_retry: Duration,
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const RECONNECT_CAP: Duration = Duration::from_secs(60);

// Once the API answers again, a computer that waited out the longest backoff
// is back before a run started meanwhile is given up as not reached.
const _: () = assert!(
  RECONNECT_CAP.as_millis() + CONNECT_TIMEOUT.as_millis() + HELLO_TIMEOUT.as_millis()
    < UNACCEPTED_RUN.as_millis()
);

impl Default for RunnerTiming {
  fn default() -> Self {
    Self {
      connect_timeout: CONNECT_TIMEOUT,
      welcome_timeout: HELLO_TIMEOUT,
      silence_timeout: PING_INTERVAL * 3,
      backoff_base: Duration::from_secs(1),
      backoff_cap: RECONNECT_CAP,
      refused_backoff_cap: Duration::from_secs(5 * 60),
      signed_out_retry: Duration::from_secs(60),
    }
  }
}

pub(crate) struct RunnerConfig {
  pub(crate) desktop_id: Uuid,
  pub(crate) app_version: String,
  pub(crate) timing: RunnerTiming,
  /// Uniform in `[0, 1)`, for backoff jitter.
  pub(crate) random: fn() -> f64,
}

pub(crate) struct RunnerParts {
  pub(crate) config: RunnerConfig,
  pub(crate) auth: Arc<dyn RunnerAuth>,
  pub(crate) journals: Arc<dyn JournalOpener>,
  /// Outlives the runner, so hosts journal while no runner runs.
  pub(crate) journal: Arc<SharedJournal>,
  pub(crate) host: Arc<dyn HarnessHost>,
  pub(crate) reports: Arc<dyn HarnessReports>,
  pub(crate) state: Arc<watch::Sender<RunnerState>>,
  /// Changes on every wake the presence loop sees.
  pub(crate) wakes: watch::Receiver<u64>,
  /// `true` stops the runner.
  pub(crate) stop: watch::Receiver<bool>,
}

/// Why a connection ended, which decides what happens next.
#[derive(Debug, PartialEq)]
pub(super) enum Ended {
  Stopped,
  SignedOut,
  /// The credential no longer authorizes this desktop; it must link again.
  CredentialRevoked,
  /// The API does not serve agents to this account now.
  Refused,
  Woke,
  GoingAway {
    after: Option<Duration>,
  },
  UpgradeRequired {
    minimum: Option<u32>,
    current: Option<u32>,
  },
  Replaced,
  /// The API asked us to wait before trying again (e.g. 429/503 Retry-After).
  RetryAfter(Duration),
  Failed,
}

/// What the API said before closing.
#[derive(Default)]
struct Notices {
  upgrade: Option<(u32, u32)>,
  reconnect_after: Option<Duration>,
}

enum Waited {
  Elapsed,
  Woke,
  Stopped,
}

pub(crate) struct Runner {
  config: RunnerConfig,
  auth: Arc<dyn RunnerAuth>,
  journals: Arc<dyn JournalOpener>,
  host: Arc<dyn HarnessHost>,
  reports: Arc<dyn HarnessReports>,
  state: Arc<watch::Sender<RunnerState>>,
  wakes: watch::Receiver<u64>,
  wakes_closed: bool,
  /// The account the runner last connected for.
  namespace: String,
  stop: watch::Receiver<bool>,
  journal: Arc<SharedJournal>,
  /// What the journal took since this runner started, to send while a
  /// socket is up; dropped otherwise, since `welcome` resends the outbox.
  live: mpsc::UnboundedReceiver<DesktopMessage>,
  /// Per run, the last position the current socket sent.
  sent: HashMap<String, u32>,
  /// The expiry of the newest MCP token each run was handed.
  tokens: HashMap<String, chrono::DateTime<chrono::Utc>>,
  /// The newest website approval set each run was handed.
  site_grants: HashMap<String, SiteGrantsRevision>,
  backoff: Backoff,
  /// Changes when a harness report may have changed.
  report_changes: Option<watch::Receiver<u64>>,
  /// The reports the API last received, in `hello` or `harness.status`.
  sent_reports: Vec<HarnessReport>,
  /// The linked folders the API last received, in `hello` or
  /// `linked_folders.status`.
  sent_linked_folders: Vec<LinkedFolderReport>,
}

impl Runner {
  pub(crate) fn new(parts: RunnerParts) -> Self {
    let (live_tx, live) = mpsc::unbounded_channel();
    parts.journal.set_live(live_tx);
    let backoff = Backoff::new(
      parts.config.timing.backoff_base,
      parts.config.timing.backoff_cap,
    );
    let report_changes = parts.reports.changes();
    Self {
      report_changes,
      sent_reports: Vec::new(),
      sent_linked_folders: Vec::new(),
      config: parts.config,
      auth: parts.auth,
      journals: parts.journals,
      host: parts.host,
      reports: parts.reports,
      state: parts.state,
      wakes: parts.wakes,
      wakes_closed: false,
      namespace: String::new(),
      stop: parts.stop,
      journal: parts.journal,
      live,
      sent: HashMap::new(),
      tokens: HashMap::new(),
      site_grants: HashMap::new(),
      backoff,
    }
  }

  /// Connect and stay connected until stopped, replaced, or told to update.
  pub(crate) async fn run(mut self) {
    loop {
      if self.stopping() {
        break;
      }
      self.publish(RunnerState::Connecting {
        attempt: self.backoff.attempt().saturating_add(1),
      });
      let delay = match self.connect_once().await {
        Ended::Stopped => break,
        Ended::SignedOut => {
          self.publish(RunnerState::SignedOut);
          self.config.timing.signed_out_retry
        }
        Ended::CredentialRevoked => {
          self.auth.refused();
          self.publish(RunnerState::SignedOut);
          self.config.timing.signed_out_retry
        }
        Ended::Refused => {
          self.auth.refused();
          self.backoff.next_delay_within(
            self.config.timing.refused_backoff_cap,
            (self.config.random)(),
          )
        }
        Ended::Woke => Duration::ZERO,
        Ended::GoingAway { after } => after.unwrap_or_else(|| self.next_delay()),
        Ended::UpgradeRequired { minimum, current } => {
          self.publish(RunnerState::UpgradeRequired {
            minimum_protocol: minimum,
            current_protocol: current,
          });
          self.park().await;
          break;
        }
        Ended::Replaced => {
          self.publish(RunnerState::Replaced);
          self.park().await;
          break;
        }
        Ended::RetryAfter(wait) => wait,
        Ended::Failed => self.next_delay(),
      };
      let signed_out = *self.state.borrow() == RunnerState::SignedOut;
      if !signed_out {
        self.publish(RunnerState::Retrying {
          attempt: self.backoff.attempt(),
          retry_in_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
        });
      }
      match self.wait(delay).await {
        Waited::Elapsed | Waited::Woke => {}
        Waited::Stopped => break,
      }
    }
    self.publish(RunnerState::Off);
  }

  fn publish(&self, state: RunnerState) {
    self.state.send_if_modified(|current| {
      if *current == state {
        return false;
      }
      *current = state;
      true
    });
  }

  fn next_delay(&mut self) -> Duration {
    self.backoff.next_delay((self.config.random)())
  }

  fn stopping(&self) -> bool {
    *self.stop.borrow()
  }

  /// Resolves when the presence loop reports a wake.
  async fn next_wake(wakes: &mut watch::Receiver<u64>, closed: &mut bool) {
    if *closed || wakes.changed().await.is_err() {
      *closed = true;
      std::future::pending::<()>().await;
    }
  }

  /// Resolves once the runner is told to stop, or its owner is gone.
  async fn next_stop(stop: &mut watch::Receiver<bool>) {
    drop(stop.wait_for(|stopped| *stopped).await);
  }

  /// Resolves when a harness report may have changed.
  async fn next_report_change(changes: &mut Option<watch::Receiver<u64>>) {
    let changed = match changes.as_mut() {
      Some(receiver) => receiver.changed().await.is_ok(),
      None => false,
    };
    if !changed {
      *changes = None;
      std::future::pending::<()>().await;
    }
  }

  /// Wait out `delay`, still journaling what hosts produce.
  async fn wait(&mut self, delay: Duration) -> Waited {
    let deadline = tokio::time::sleep(delay);
    tokio::pin!(deadline);
    loop {
      tokio::select! {
        () = &mut deadline => return Waited::Elapsed,
        () = Self::next_wake(&mut self.wakes, &mut self.wakes_closed) => return Waited::Woke,
        () = Self::next_stop(&mut self.stop) => return Waited::Stopped,
        Some(_journaled) = self.live.recv() => {
          // Nothing to send to without a socket; the journal keeps it.
        }
      }
    }
  }

  /// Stay closed until stopped, still journaling what hosts produce.
  async fn park(&mut self) {
    loop {
      tokio::select! {
        () = Self::next_stop(&mut self.stop) => return,
        Some(_journaled) = self.live.recv() => {}
      }
    }
  }

  fn account_reports(&self) -> AccountReports {
    AccountReports::new(self.namespace.clone(), Arc::clone(&self.journal))
  }

  async fn ensure_journal(&mut self, namespace: &str) {
    if self.journal.holds_namespace(namespace) {
      return;
    }
    let opener = Arc::clone(&self.journals);
    let owned = namespace.to_owned();
    let journal = match tokio::task::spawn_blocking(move || opener.open(&owned)).await {
      Ok(journal) => journal,
      Err(_join) => {
        tracing::warn!("desktop runner journal could not be opened");
        Journal::open(super::journal::JournalBacking::Memory, now_ms())
      }
    };
    self.tokens.clear();
    self.site_grants.clear();
    self.journal.replace(namespace.to_owned(), journal);
  }

  /// The account to connect as, with its journal open and the host told
  /// which API it serves.
  async fn authorized(&mut self) -> Result<Authorized, Ended> {
    let authorized = match self.auth.authorize().await {
      Ok(Some(authorized)) => authorized,
      Ok(None) => return Err(Ended::SignedOut),
      Err(_unavailable) => {
        tracing::warn!("desktop runner account unavailable");
        return Err(Ended::Failed);
      }
    };
    self.ensure_journal(&authorized.namespace).await;
    self.namespace.clone_from(&authorized.namespace);
    self.host.connecting(ServedAccount {
      namespace: &authorized.namespace,
      api_base_url: &authorized.api_base_url,
    });
    Ok(authorized)
  }

  async fn connect_once(&mut self) -> Ended {
    let mut authorized = match self.authorized().await {
      Ok(authorized) => authorized,
      Err(ended) => return ended,
    };
    if !self.reports.settled() {
      // The probes need the host `connecting` started, but the account's
      // lease is not held while they run: every other account request
      // would wait on it. The connection authorizes again afterwards.
      drop(authorized);
      if !self.wait_for_first_reports().await {
        return Ended::Stopped;
      }
      authorized = match self.authorized().await {
        Ok(authorized) => authorized,
        Err(ended) => return ended,
      };
    }
    self.reattach();
    let (url, headers) = match upgrade_request(&authorized, self.config.desktop_id) {
      Ok(request) => request,
      Err(_invalid) => {
        tracing::warn!("desktop runner upgrade request could not be built");
        return Ended::Failed;
      }
    };
    // The socket is a desktop request upgraded: it carries the desktop
    // identity and reaches the API through the proxy every request to it
    // takes.
    let client = match DesktopHttpClient::new_for_upgrades() {
      Ok(client) => client,
      Err(_client) => {
        tracing::warn!("desktop runner connection client could not be built");
        return Ended::Failed;
      }
    };
    let connect = async {
      let upgraded = client.upgrade_to_websocket(url, headers).await?;
      Ok::<_, UpgradeError>(
        WebSocketStream::from_raw_socket(upgraded, Role::Client, Some(socket_config()))
          .await,
      )
    };
    let connect = tokio::time::timeout(self.config.timing.connect_timeout, connect);
    tokio::pin!(connect);
    let connected = loop {
      tokio::select! {
        connected = &mut connect => break connected,
        () = Self::next_stop(&mut self.stop) => return Ended::Stopped,
        Some(_journaled) = self.live.recv() => {
          // Listed in `hello` and resent after `welcome`.
        }
      }
    };
    // The handshake is done with the bearer; a rotation may proceed.
    drop(authorized);
    let mut socket = match connected {
      Ok(Ok(socket)) => {
        // Before `hello`: once the API heard of this socket, an ending counts
        // on it.
        self.publish(RunnerState::Resuming);
        socket
      }
      Ok(Err(error)) => {
        log_connect_error(&error);
        return match error {
          UpgradeError::Refused {
            status,
            body,
            retry_after,
          } => {
            match crate::server_answer::classify_bytes(status, &HeaderMap::new(), &body)
            {
              crate::server_answer::ServerAnswer::CredentialRefused => {
                Ended::CredentialRevoked
              }
              crate::server_answer::ServerAnswer::Forbidden => Ended::Refused,
              crate::server_answer::ServerAnswer::RateLimited { .. }
              | crate::server_answer::ServerAnswer::Retryable { .. }
              | crate::server_answer::ServerAnswer::DeviceProofRefused
              | crate::server_answer::ServerAnswer::Rejected { .. } => {
                retry_after.map_or(Ended::Failed, Ended::RetryAfter)
              }
            }
          }
          UpgradeError::Request(_) | UpgradeError::Unaccepted => Ended::Failed,
        };
      }
      Err(_elapsed) => {
        tracing::warn!("desktop runner connection timed out");
        return Ended::Failed;
      }
    };
    let stop = self.stop.clone();
    until_stopped(stop, self.converse(&mut socket)).await
  }

  /// Everything said on one socket, from `hello` on.
  async fn converse(&mut self, socket: &mut Socket) -> Ended {
    // Reports from here on are newer than the ones `hello` carries.
    if let Some(changes) = self.report_changes.as_mut() {
      changes.borrow_and_update();
    }
    let hello = self.hello();
    self.sent_reports.clone_from(&hello.harnesses);
    self.sent_linked_folders.clone_from(&hello.linked_folders);
    let hello = DesktopMessage::Hello(hello);
    if send(socket, &hello).await.is_err() {
      return Ended::Failed;
    }
    let mut notices = Notices::default();
    match self.await_welcome(socket, &mut notices).await {
      Ok(welcome) => {
        if self.resume(socket, welcome).await.is_err() {
          return Ended::Failed;
        }
      }
      Err(ended) => return ended,
    }
    self.backoff.reset();
    self.publish(RunnerState::Connected);
    self.serve(socket, notices).await
  }

  /// Wait, up to `FIRST_REPORTS_WAIT`, until every installed harness has
  /// been probed, so the hello says what each can do. Runs the API sent
  /// while the computer was away then start on a known report instead of
  /// being refused as not installed.
  /// Resolves `false` when the runner is told to stop meanwhile: a slow
  /// probe never holds up turning local agents off or on again.
  async fn wait_for_first_reports(&mut self) -> bool {
    let Some(mut changes) = self.reports.changes() else {
      return true;
    };
    let reports = &self.reports;
    let settled = async {
      while !reports.settled() {
        if changes.changed().await.is_err() {
          return;
        }
      }
    };
    tokio::select! {
      waited = tokio::time::timeout(FIRST_REPORTS_WAIT, settled) => {
        if waited.is_err() {
          tracing::info!("desktop runner connects before every harness was probed");
        }
        true
      }
      () = Self::next_stop(&mut self.stop) => false,
    }
  }

  fn hello(&self) -> Hello {
    let mut active_runs: Vec<ActiveRun> = self
      .journal
      .records()
      .iter()
      .filter(|record| record.is_held())
      .map(|record| ActiveRun {
        run_id: record.run_id().to_owned(),
        last_seq: record.last_seq(),
      })
      .collect();
    if active_runs.len() > MAX_ACTIVE_RUNS {
      tracing::warn!(
        held = active_runs.len(),
        "desktop runner holds more runs than hello lists"
      );
      active_runs.truncate(MAX_ACTIVE_RUNS);
    }
    Hello {
      protocol: PROTOCOL,
      app_version: self.config.app_version.clone(),
      sidecar_version: self.host.sidecar_version(),
      harnesses: self.reports.reports(),
      active_runs,
      linked_folders: self.reports.linked_folders(),
      capabilities: DesktopCapability::ALL.to_vec(),
    }
  }

  /// Hand the host every run the journal holds as running, so it can pick
  /// up the ones it does not run yet from where the journal stops.
  fn reattach(&self) {
    let runs: Vec<JournaledRun> = self
      .journal
      .records()
      .into_iter()
      .filter(|record| record.decision == Decision::Accepted && !record.finished())
      .map(|record| JournaledRun {
        sink: RunSink::new(record.run_id().to_owned(), Arc::clone(&self.journal)),
        source_seq: record.source_seq(),
        run_id: record.run_id().to_owned(),
      })
      .collect();
    if !runs.is_empty() {
      self.host.reattach(runs);
    }
  }

  /// Send each harness report that changed since the API last received it,
  /// and the linked folders when they changed.
  async fn send_changed_reports(&mut self, socket: &mut Socket) -> Result<(), ()> {
    let reports = self.reports.reports();
    for report in &reports {
      if !self.sent_reports.contains(report) {
        let status = DesktopMessage::HarnessStatus(HarnessStatus {
          harness: report.clone(),
        });
        send(socket, &status).await?;
      }
    }
    self.sent_reports = reports;
    let folders = self.reports.linked_folders();
    if folders != self.sent_linked_folders {
      let status = DesktopMessage::LinkedFoldersStatus(LinkedFoldersStatus {
        folders: folders.clone(),
      });
      send(socket, &status).await?;
      self.sent_linked_folders = folders;
    }
    Ok(())
  }

  /// Send a message the journal took while connected, unless this socket
  /// sent it already with the outbox `welcome` asked for.
  async fn send_live(
    &mut self,
    socket: &mut Socket,
    message: &DesktopMessage,
  ) -> Result<(), ()> {
    let Some(seq) = seq_of(message) else {
      return send(socket, message).await;
    };
    let Some(run_id) = run_of(message) else {
      return Ok(());
    };
    let sent = self.sent.entry(run_id.to_owned()).or_default();
    if seq <= *sent {
      return Ok(());
    }
    *sent = seq;
    send(socket, message).await
  }

  async fn await_welcome(
    &mut self,
    socket: &mut Socket,
    notices: &mut Notices,
  ) -> Result<Welcome, Ended> {
    let deadline = tokio::time::sleep(self.config.timing.welcome_timeout);
    tokio::pin!(deadline);
    loop {
      tokio::select! {
        () = &mut deadline => {
          tracing::warn!("desktop runner received no welcome");
          close(socket, WireCloseCode::Normal).await;
          return Err(Ended::Failed);
        }
        frame = socket.next() => match frame {
          Some(Ok(Message::Text(text))) => match parse(&text) {
            Some(ServerMessage::Welcome(welcome)) => return Ok(welcome),
            Some(other) => {
              if !notices.note(&other) {
                // The API sends nothing else before `welcome`.
                close(socket, WireCloseCode::Protocol).await;
                return Err(Ended::Failed);
              }
            }
            None => {
              close(socket, WireCloseCode::Protocol).await;
              return Err(Ended::Failed);
            }
          },
          Some(Ok(Message::Close(frame))) => return Err(closed(frame.as_ref(), notices)),
          Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {
            if socket.flush().await.is_err() {
              return Err(Ended::Failed);
            }
          }
          Some(Ok(Message::Binary(_))) => {
            close(socket, WireCloseCode::Unsupported).await;
            return Err(Ended::Failed);
          }
          Some(Err(error)) => return Err(read_failed(socket, &error).await),
          None => return Err(Ended::Failed),
        },
        Some(_journaled) = self.live.recv() => {
          // Sent with the rest of the outbox once `welcome` says where from.
        }
        () = Self::next_stop(&mut self.stop) => {
          close(socket, WireCloseCode::Normal).await;
          return Err(Ended::Stopped);
        }
      }
    }
  }

  /// Trim what the API stored, forget runs it no longer holds, and resend
  /// the rest in position order.
  async fn resume(&mut self, socket: &mut Socket, welcome: Welcome) -> Result<(), ()> {
    let resume: HashMap<String, u32> = welcome
      .resume
      .into_iter()
      .map(|point| (point.run_id, point.ack_seq))
      .collect();
    // Whatever the journal took so far is resent from its outbox below;
    // what it takes from here on comes through `live`.
    while self.live.try_recv().is_ok() {}
    self.sent.clear();
    let held: Vec<RunRecord> = self
      .journal
      .records()
      .into_iter()
      .filter(RunRecord::is_held)
      .collect();
    let mut resend = Vec::new();
    let mut stop_refused = false;
    for record in held {
      let run_id = record.run_id().to_owned();
      let Some(&ack_seq) = resume.get(&run_id) else {
        // The API dropped the run: stop it here too and forget it. Nothing
        // resends this stop, so a run whose stop the host did not take stays
        // held, and the next connection stops it.
        if !record.cancelled && !record.finished() && self.host.cancel(&run_id).is_err()
        {
          stop_refused = true;
          continue;
        }
        self.tokens.remove(&run_id);
        self.site_grants.remove(&run_id);
        self.forget(&run_id);
        continue;
      };
      let kept = self
        .journal
        .update(&run_id, |record| {
          record.acknowledge(ack_seq);
          if record.is_done() {
            (Change::Forget, None)
          } else {
            (
              Change::Store,
              Some((
                record.outbox().cloned().collect::<Vec<_>>(),
                record.last_seq(),
              )),
            )
          }
        })
        .map_err(log_journal_error)?;
      if let Some(Some((outbox, last_seq))) = kept {
        resend.extend(outbox);
        self.sent.insert(run_id, last_seq);
      }
    }
    for message in resend {
      send(socket, &message).await?;
    }
    // The API forgot every background count at `hello`; the live ones
    // count again.
    for message in self.journal.background_reports() {
      send(socket, &message).await?;
    }
    // After the runs: a loss the API cannot apply before the run's finish.
    for message in self.journal.session_loss_reports() {
      send(socket, &message).await?;
    }
    if stop_refused {
      // Closed rather than dropped, so what was sent above arrives.
      close(socket, WireCloseCode::Error).await;
      return Err(());
    }
    Ok(())
  }

  async fn serve(&mut self, socket: &mut Socket, mut notices: Notices) -> Ended {
    let silence = tokio::time::sleep(self.config.timing.silence_timeout);
    tokio::pin!(silence);
    loop {
      tokio::select! {
        frame = socket.next() => {
          silence.as_mut().reset(Instant::now() + self.config.timing.silence_timeout);
          match frame {
            Some(Ok(Message::Text(text))) => {
              let Some(message) = parse(&text) else {
                close(socket, WireCloseCode::Protocol).await;
                return Ended::Failed;
              };
              if notices.note(&message) {
                continue;
              }
              if self.handle(socket, message).await.is_err() {
                close(socket, WireCloseCode::Error).await;
                return Ended::Failed;
              }
            }
            Some(Ok(Message::Close(frame))) => return closed(frame.as_ref(), &notices),
            Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {
              if socket.flush().await.is_err() {
                return Ended::Failed;
              }
            }
            Some(Ok(Message::Binary(_))) => {
              close(socket, WireCloseCode::Unsupported).await;
              return Ended::Failed;
            }
            Some(Err(error)) => return read_failed(socket, &error).await,
            None => return Ended::Failed,
          }
        }
        Some(message) = self.live.recv() => {
          if self.send_live(socket, &message).await.is_err() {
            return Ended::Failed;
          }
        }
        () = Self::next_report_change(&mut self.report_changes) => {
          if self.send_changed_reports(socket).await.is_err() {
            return Ended::Failed;
          }
        }
        () = &mut silence => {
          tracing::warn!("desktop runner socket went silent");
          return Ended::Failed;
        }
        () = Self::next_wake(&mut self.wakes, &mut self.wakes_closed) => {
          // After a sleep the socket is most likely gone; start over now.
          close(socket, WireCloseCode::Away).await;
          return Ended::Woke;
        }
        () = Self::next_stop(&mut self.stop) => {
          close(socket, WireCloseCode::Normal).await;
          return Ended::Stopped;
        }
      }
    }
  }

  /// Act on one command. `Err` means the socket should be dropped: the
  /// journal could not record something, or a reply could not be sent.
  async fn handle(
    &mut self,
    socket: &mut Socket,
    message: ServerMessage,
  ) -> Result<(), ()> {
    match message {
      // Journaled like a chat run; it holds no MCP token to refresh.
      ServerMessage::RunStart(RunStartCommand::Completion(start)) => {
        let run_id = start.run_id.clone();
        let decision = match self.journal.get(&run_id) {
          // Answered before (maybe before a restart): answer the same again.
          Some(record) => record.decision,
          None => {
            self
              .journal
              .insert(run_id.clone(), Decision::Accepted, now_ms())
              .map_err(log_journal_error)?;
            let sink = RunSink::new(run_id.clone(), Arc::clone(&self.journal));
            let decision = match self.host.start_completion(*start, sink) {
              Ok(()) => Decision::Accepted,
              Err(reason) => Decision::Rejected { reason },
            };
            if decision != Decision::Accepted {
              self
                .journal
                .update(&run_id, |record| {
                  record.decision = decision;
                  (Change::Store, ())
                })
                .map_err(log_journal_error)?;
            }
            decision
          }
        };
        let answer = match decision {
          Decision::Accepted => DesktopMessage::RunAccepted(RunRef { run_id }),
          Decision::Rejected { reason } => {
            DesktopMessage::RunRejected(RunRejected { run_id, reason })
          }
        };
        send(socket, &answer).await
      }
      ServerMessage::RunStart(RunStartCommand::Chat(start)) => {
        let run_id = start.run_id.clone();
        let decision = match self.journal.get(&run_id) {
          // Answered before (maybe before a restart): answer the same again.
          Some(record) => record.decision,
          None => {
            let expires_at = parse_instant(&start.mcp.expires_at);
            // Held as accepted before the host starts, so its first output
            // finds the run in the journal.
            self
              .journal
              .insert(run_id.clone(), Decision::Accepted, now_ms())
              .map_err(log_journal_error)?;
            let sink = RunSink::new(run_id.clone(), Arc::clone(&self.journal));
            let decision = match self.host.start(*start, sink) {
              Ok(()) => Decision::Accepted,
              Err(reason) => Decision::Rejected { reason },
            };
            if decision != Decision::Accepted {
              self
                .journal
                .update(&run_id, |record| {
                  record.decision = decision;
                  (Change::Store, ())
                })
                .map_err(log_journal_error)?;
            }
            if let (Decision::Accepted, Some(expires_at)) = (decision, expires_at) {
              self.tokens.insert(run_id.clone(), expires_at);
            }
            decision
          }
        };
        let answer = match decision {
          Decision::Accepted => DesktopMessage::RunAccepted(RunRef { run_id }),
          Decision::Rejected { reason } => {
            DesktopMessage::RunRejected(RunRejected { run_id, reason })
          }
        };
        send(socket, &answer).await
      }
      ServerMessage::RunInput(input) => {
        let run_id = input.run_id.clone();
        let input_id = input.input_id.clone();
        self.forward_once(
          &run_id,
          |record| record.inputs.contains(&input_id),
          |record| {
            record.inputs.insert(input_id.clone());
          },
          || self.host.input(input),
        )
      }
      ServerMessage::RunApproval(approval) => {
        let run_id = approval.run_id.clone();
        let request_id = approval.request_id.clone();
        self.forward_once(
          &run_id,
          |record| record.approvals.contains(&request_id),
          |record| {
            record.approvals.insert(request_id.clone());
          },
          || self.host.approval(approval),
        )
      }
      ServerMessage::RunAnswer(answer) => {
        let run_id = answer.run_id.clone();
        let request_id = answer.request_id.clone();
        self.forward_once(
          &run_id,
          |record| record.answers.contains(&request_id),
          |record| {
            record.answers.insert(request_id.clone());
          },
          || self.host.answer(answer),
        )
      }
      // Only a newer set goes on: the API replays every set of a run after a
      // reconnect, and an older one must never follow a newer one. Nothing is
      // journaled, so a set the host did not take goes on again then.
      ServerMessage::RunSiteGrants(grants) => {
        if self.accepted(&grants.run_id).is_none() {
          return Ok(());
        }
        if self
          .site_grants
          .get(&grants.run_id)
          .is_some_and(|newest| *newest >= grants.revision)
        {
          return Ok(());
        }
        let run_id = grants.run_id.clone();
        let revision = grants.revision;
        if self.host.site_grants(grants).is_ok() {
          self.site_grants.insert(run_id, revision);
        }
        Ok(())
      }
      ServerMessage::RunInterrupt(RunRef { run_id }) => self.forward_once(
        &run_id,
        |record| record.interrupted,
        |record| record.interrupted = true,
        || self.host.interrupt(&run_id),
      ),
      ServerMessage::RunCancel(RunRef { run_id }) => self.forward_once(
        &run_id,
        |record| record.cancelled,
        |record| record.cancelled = true,
        || self.host.cancel(&run_id),
      ),
      ServerMessage::RunToken(refresh) => {
        if self.accepted(&refresh.run_id).is_none() {
          return Ok(());
        }
        let Some(expires_at) = parse_instant(&refresh.expires_at) else {
          return Ok(());
        };
        if self
          .tokens
          .get(&refresh.run_id)
          .is_some_and(|newest| *newest >= expires_at)
        {
          return Ok(());
        }
        let run_id = refresh.run_id.clone();
        if self.host.token(refresh).is_ok() {
          self.tokens.insert(run_id, expires_at);
        }
        Ok(())
      }
      ServerMessage::Ack(ack) => {
        let done = self
          .journal
          .update(&ack.run_id, |record| {
            record.acknowledge(ack.seq.get());
            if record.is_done() {
              (Change::Forget, true)
            } else {
              (Change::Store, false)
            }
          })
          .map_err(log_journal_error)?;
        if done == Some(true) {
          self.tokens.remove(&ack.run_id);
          self.site_grants.remove(&ack.run_id);
        }
        Ok(())
      }
      ServerMessage::FolderRestore(restore) => {
        let answer =
          FolderAnswer::new(restore.restore_id.clone(), self.account_reports());
        self.host.restore_folder(restore, answer);
        Ok(())
      }
      ServerMessage::FolderDiff(diff) => {
        let answer =
          FolderDiffAnswer::new(diff.request_id.clone(), self.account_reports());
        self.host.diff_folder(diff, answer);
        Ok(())
      }
      ServerMessage::RunBackgroundStop(RunRef { run_id }) => {
        if self.journal.has_background(&run_id) {
          // Answered by the count the holder reports once the work is gone.
          // One the host does not take stays unanswered: the API tells the
          // member that it failed.
          let _taken = self.host.stop_background(&run_id);
        } else {
          // Nothing of the run is left here, so its count is 0.
          self.account_reports().background(run_id, 0);
        }
        Ok(())
      }
      // Answered by the caller; a second `welcome` never comes.
      ServerMessage::Welcome(_)
      | ServerMessage::UpgradeRequired(_)
      | ServerMessage::Reconnect(_) => Err(()),
    }
  }

  /// A run this desktop accepted and has not finished.
  fn accepted(&self, run_id: &str) -> Option<RunRecord> {
    self
      .journal
      .get(run_id)
      .filter(|record| record.decision == Decision::Accepted && !record.finished())
  }

  /// Hand a command on a running run to the host unless its record holds
  /// it, then record it. The record follows the host taking the command: one
  /// the host could not take stays unrecorded, so the API's next resend (on
  /// the next socket) reaches the host again instead of being dropped as
  /// handled. Recording first would make that loss permanent; the price of
  /// this order is that a command taken just before the app stopped, ahead
  /// of its record, reaches the host once more after a restart, where the
  /// holder refuses a second response to one request, and a second interrupt
  /// or cancel asks for the stop the member already asked for.
  fn forward_once(
    &self,
    run_id: &str,
    handled: impl FnOnce(&RunRecord) -> bool,
    record_handled: impl FnOnce(&mut RunRecord),
    forward: impl FnOnce() -> Forwarded,
  ) -> Result<(), ()> {
    if self.accepted(run_id).is_none_or(|record| handled(&record)) {
      return Ok(());
    }
    if forward().is_err() {
      return Ok(());
    }
    self
      .journal
      .update(run_id, |record| {
        record_handled(record);
        (Change::Store, ())
      })
      .map_err(log_journal_error)?;
    Ok(())
  }

  fn forget(&self, run_id: &str) {
    if let Err(error) = self.journal.remove(run_id) {
      tracing::warn!(error = %error, "desktop runner journal removal failed");
    }
  }
}

fn log_journal_error(error: String) {
  tracing::warn!(error = %error, "desktop runner journal write failed");
}

impl Notices {
  /// Record a notice the API sends ahead of a close; `false` for anything else.
  fn note(&mut self, message: &ServerMessage) -> bool {
    match message {
      ServerMessage::UpgradeRequired(upgrade) => {
        self.upgrade = Some((upgrade.minimum_protocol, upgrade.current_protocol));
        true
      }
      ServerMessage::Reconnect(reconnect) => {
        self.reconnect_after =
          Some(Duration::from_millis(u64::from(reconnect.after_ms)));
        true
      }
      _ => false,
    }
  }
}

fn closed(frame: Option<&CloseFrame>, notices: &Notices) -> Ended {
  let code = frame.map(|frame| u16::from(frame.code));
  match code.and_then(CloseCode::from_code) {
    Some(CloseCode::GoingAway) => Ended::GoingAway {
      after: notices.reconnect_after,
    },
    Some(CloseCode::UpgradeRequired) => Ended::UpgradeRequired {
      minimum: notices.upgrade.map(|(minimum, _)| minimum),
      current: notices.upgrade.map(|(_, current)| current),
    },
    Some(CloseCode::Superseded) => Ended::Replaced,
    Some(CloseCode::CredentialRevoked) => Ended::CredentialRevoked,
    Some(CloseCode::FeatureDisabled) => Ended::Refused,
    None if code == Some(POLICY_VIOLATION_CODE) => {
      // The reason is one of the contract's fixed values.
      let reason = frame.map(|frame| frame.reason.as_str()).unwrap_or_default();
      tracing::warn!(reason, "the API refused a desktop runner frame");
      Ended::Failed
    }
    _ => {
      tracing::info!(code = ?code, "desktop runner socket closed");
      Ended::Failed
    }
  }
}

fn parse(text: &str) -> Option<ServerMessage> {
  serde_json::from_str(text)
    .map_err(|error| {
      // serde would quote the frame it failed on.
      crate::logging::log_json_error(
        &error,
        "desktop runner received an unreadable frame",
      );
    })
    .ok()
}

/// The frame for `message`, or `None` above the frame limit.
pub(super) fn encode(message: &DesktopMessage) -> Option<String> {
  serde_json::to_string(message)
    .ok()
    .filter(|text| text.len() <= MAX_FRAME_BYTES)
}

/// How `conversation` ended. One the runner's stop does not end within
/// [`CLOSE_LIMIT`] is given up: the API reads nothing, so not even the close
/// got through.
pub(super) async fn until_stopped(
  mut stop: watch::Receiver<bool>,
  conversation: impl Future<Output = Ended>,
) -> Ended {
  let overdue = async {
    Runner::next_stop(&mut stop).await;
    tokio::time::sleep(CLOSE_LIMIT).await;
  };
  tokio::select! {
    ended = conversation => ended,
    () = overdue => Ended::Stopped,
  }
}

async fn send(socket: &mut Socket, message: &DesktopMessage) -> Result<(), ()> {
  let Some(text) = encode(message) else {
    // Outputs are measured before they are journaled; a hello never nears it.
    tracing::warn!("desktop runner refused to send a frame over the limit");
    return Err(());
  };
  socket.send(Message::text(text)).await.map_err(|error| {
    log_socket_error(&error);
  })
}

async fn close(socket: &mut Socket, code: WireCloseCode) {
  let frame = CloseFrame {
    code,
    reason: "".into(),
  };
  // The socket is being dropped either way.
  let _closing = socket.close(Some(frame)).await;
}

fn socket_config() -> WebSocketConfig {
  WebSocketConfig::default()
    .max_message_size(Some(MAX_FRAME_BYTES))
    .max_frame_size(Some(MAX_FRAME_BYTES))
}

/// The upgrade request's URL and headers. The DPoP proof is fresh for
/// every attempt and names the API's public URL, path only.
fn upgrade_request(
  authorized: &Authorized,
  desktop_id: Uuid,
) -> Result<(reqwest::Url, HeaderMap), String> {
  let public = format!("{}{PATH}", authorized.api_base_url.trim_end_matches('/'));
  let target = reqwest::Url::parse(&public).map_err(|error| error.to_string())?;
  if !matches!(target.scheme(), "http" | "https") {
    return Err("the API base URL is not http(s)".to_owned());
  }
  let proof = authorized.device_key.proof(
    &reqwest::Request::new(reqwest::Method::GET, target.clone()),
    Some(authorized.bearer.as_str()),
    None,
  )?;
  let mut headers = HeaderMap::new();
  let value =
    |text: &str| HeaderValue::from_str(text).map_err(|error| error.to_string());
  let mut authorization = value(&format!("Bearer {}", authorized.bearer.as_str()))?;
  authorization.set_sensitive(true);
  headers.insert(reqwest::header::AUTHORIZATION, authorization);
  headers.insert(HeaderName::from_static("dpop"), value(&proof)?);
  headers.insert(
    HeaderName::from_static(DESKTOP_ID_HEADER),
    value(&desktop_id.to_string())?,
  );
  Ok((target, headers))
}

/// A read failed; a frame over the limit is answered with 1009 first.
async fn read_failed(socket: &mut Socket, error: &tungstenite::Error) -> Ended {
  log_socket_error(error);
  if matches!(error, tungstenite::Error::Capacity(_)) {
    close(socket, WireCloseCode::Size).await;
  }
  Ended::Failed
}

/// Logs the kind only: the request's URL and headers carry tokens.
fn log_connect_error(error: &UpgradeError) {
  match error {
    UpgradeError::Refused { status, .. } => {
      tracing::warn!(status = %status, "desktop runner socket refused");
    }
    UpgradeError::Unaccepted => {
      tracing::warn!("desktop runner socket upgrade was not accepted");
    }
    UpgradeError::Request(error) => {
      let kind = if error.is_timeout() {
        "timeout"
      } else if error.is_connect() {
        "connect"
      } else {
        "request"
      };
      tracing::warn!(kind, "desktop runner socket could not connect");
    }
  }
}

/// Logs the kind only: frames and URLs may carry run data or tokens.
fn log_socket_error(error: &tungstenite::Error) {
  let kind = match error {
    tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
      "closed"
    }
    tungstenite::Error::Io(_) => "io",
    tungstenite::Error::Tls(_) => "tls",
    tungstenite::Error::Capacity(_) => "capacity",
    tungstenite::Error::Protocol(_) => "protocol",
    tungstenite::Error::WriteBufferFull(_) => "write_buffer_full",
    tungstenite::Error::Utf8(_) => "utf8",
    tungstenite::Error::AttackAttempt => "attack_attempt",
    tungstenite::Error::Url(_) => "url",
    tungstenite::Error::Http(_) => "http",
    tungstenite::Error::HttpFormat(_) => "http_format",
  };
  tracing::warn!(kind, "desktop runner socket failed");
}

fn parse_instant(value: &str) -> Option<chrono::DateTime<chrono::Utc>> {
  chrono::DateTime::parse_from_rfc3339(value)
    .ok()
    .map(|instant| instant.with_timezone(&chrono::Utc))
}

pub(crate) fn now_ms() -> i64 {
  chrono::Utc::now().timestamp_millis()
}
