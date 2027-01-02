//! The runner against a local WebSocket server that behaves as the API
//! gateway does (`apps/api/src/lib/desktop-runner/gateway.db.test.ts` drives
//! the other side the same way): the real client, journal and frame limits,
//! over a real socket.

use std::{
  collections::HashMap,
  path::PathBuf,
  sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
  },
  time::Duration,
};

use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use serde_json::{Value, json};
use tokio::{
  io::{AsyncReadExt, AsyncWriteExt},
  net::{TcpListener, TcpStream},
  sync::watch,
  task::JoinHandle,
};
use tokio_tungstenite::{
  WebSocketStream,
  tungstenite::{
    Message,
    handshake::server::{ErrorResponse, Request, Response},
    http::HeaderMap,
    protocol::{CloseFrame, frame::coding::CloseCode as WireCloseCode},
  },
};
use uuid::Uuid;

use super::client::{
  Authorized, Ended, JournalOpener, Runner, RunnerAuth, RunnerConfig, RunnerParts,
  RunnerTiming, until_stopped,
};
use super::harness::{
  EmitError, FolderAnswer, FolderDiffAnswer, Forwarded, HarnessHost, HarnessReports,
  NoHarnessReports, NotForwarded, RunOutput, RunSink, UnavailableHarnessHost,
};
use super::journal::{AccountReports, Journal, JournalBacking, SharedJournal};
use super::lifecycle_tests::go_by;
use super::state::RunnerState;
use crate::device_proof::DeviceKey;
use crate::runner_protocol::{
  ApprovalKind, CompletionRunStart, DESKTOP_ID_HEADER, FolderDiffOutcome,
  FolderRestoreOutcome, Harness, HarnessReport, MAX_FRAME_BYTES, PATH, PROTOCOL,
  RejectReason, RunAnswer, RunApproval, RunInput, RunOutcome, RunSessionLost,
  RunSiteGrants, RunStart, RunTokenRefresh, SessionLossReason,
};

const WAIT: Duration = Duration::from_secs(10);
const BEARER: &str = "stella_desktop_fixture_bearer";
const RUN: &str = "0192f3a0-6b1c-7d2e-8f30-0000000000a1";

pub(super) fn timing() -> RunnerTiming {
  RunnerTiming {
    connect_timeout: Duration::from_secs(5),
    welcome_timeout: Duration::from_secs(5),
    silence_timeout: Duration::from_secs(30),
    backoff_base: Duration::from_millis(20),
    backoff_cap: Duration::from_millis(80),
    refused_backoff_cap: Duration::from_millis(80),
    signed_out_retry: Duration::from_millis(50),
  }
}

/// A gateway as the desktop sees it: accepts upgrades, records each one.
pub(super) struct Gateway {
  listener: TcpListener,
}

pub(super) struct Connection {
  socket: WebSocketStream<TcpStream>,
  headers: HeaderMap,
  path: String,
}

impl Gateway {
  pub(super) async fn bind() -> Self {
    Self {
      listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
    }
  }

  fn base_url(&self) -> String {
    format!("http://{}", self.listener.local_addr().unwrap())
  }

  #[allow(
    clippy::result_large_err,
    reason = "tungstenite fixes the handshake callback's error type"
  )]
  pub(super) async fn accept(&self) -> Connection {
    let (stream, _) = tokio::time::timeout(WAIT, self.listener.accept())
      .await
      .expect("the runner connects")
      .unwrap();
    let seen = Arc::new(Mutex::new(None));
    let record = Arc::clone(&seen);
    let socket = tokio_tungstenite::accept_hdr_async(
      stream,
      move |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        *record.lock().unwrap() =
          Some((request.headers().clone(), request.uri().path().to_owned()));
        Ok(response)
      },
    )
    .await
    .unwrap();
    let (headers, path) = seen.lock().unwrap().take().unwrap();
    Connection {
      socket,
      headers,
      path,
    }
  }

  /// Answer the next upgrade with `status` instead.
  async fn refuse_with(&self, status: u16, extra_headers: &str, body: &str) {
    let (mut stream, _) = tokio::time::timeout(WAIT, self.listener.accept())
      .await
      .expect("the runner connects")
      .unwrap();
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
      request.push(stream.read_u8().await.unwrap());
    }
    let length = body.len();
    stream
      .write_all(
        format!(
          "HTTP/1.1 {status} Refused\r\ncontent-length: {length}\r\n{extra_headers}\r\n{body}"
        )
        .as_bytes(),
      )
      .await
      .unwrap();
  }

  /// No upgrade arrives within `quiet`.
  async fn stays_quiet(&self, quiet: Duration) {
    assert!(
      tokio::time::timeout(quiet, self.listener.accept())
        .await
        .is_err(),
      "the runner reconnected"
    );
  }
}

impl Connection {
  /// The next text frame, as JSON.
  pub(super) async fn receive(&mut self) -> Value {
    loop {
      let frame = tokio::time::timeout(WAIT, self.socket.next())
        .await
        .expect("the runner sends a frame")
        .expect("the socket is open")
        .unwrap();
      match frame {
        Message::Text(text) => return serde_json::from_str(&text).unwrap(),
        Message::Ping(_) | Message::Pong(_) => {}
        other => panic!("unexpected frame {other:?}"),
      }
    }
  }

  pub(super) async fn receive_type(&mut self, kind: &str) -> Value {
    let message = self.receive().await;
    assert_eq!(message["type"], kind, "{message}");
    message
  }

  pub(super) async fn send(&mut self, message: Value) {
    self
      .socket
      .send(Message::text(message.to_string()))
      .await
      .unwrap();
  }

  pub(super) async fn hello(&mut self) -> Value {
    self.receive_type("hello").await
  }

  pub(super) async fn welcome(&mut self, resume: &[(&str, u32)]) {
    let resume: Vec<Value> = resume
      .iter()
      .map(|(run_id, ack_seq)| json!({"runId": run_id, "ackSeq": ack_seq}))
      .collect();
    self
      .send(json!({"type": "welcome", "protocol": PROTOCOL, "resume": resume}))
      .await;
  }

  pub(super) async fn welcome_with_capabilities(
    &mut self,
    resume: &[(&str, u32)],
    capabilities: &[&str],
  ) {
    let resume: Vec<Value> = resume
      .iter()
      .map(|(run_id, ack_seq)| json!({"runId": run_id, "ackSeq": ack_seq}))
      .collect();
    self
      .send(json!({
        "type": "welcome",
        "protocol": PROTOCOL,
        "resume": resume,
        "capabilities": capabilities,
      }))
      .await;
  }

  async fn close(&mut self, code: u16, reason: &'static str) {
    self
      .socket
      .close(Some(CloseFrame {
        code: WireCloseCode::from(code),
        reason: reason.into(),
      }))
      .await
      .unwrap();
  }

  /// The runner went away; the close code it sent, if any.
  pub(super) async fn closed(&mut self) -> Option<u16> {
    loop {
      match tokio::time::timeout(WAIT, self.socket.next())
        .await
        .expect("the runner closes")
      {
        Some(Ok(Message::Close(frame))) => {
          return frame.map(|frame| u16::from(frame.code));
        }
        Some(Ok(_)) => {}
        Some(Err(_)) | None => return None,
      }
    }
  }
}

fn run_start(run_id: &str, expires_at: &str) -> Value {
  json!({
    "type": "run.start",
    "runId": run_id,
    "folderId": run_id,
    "harness": "codex",
    "harnessVersion": "0.50.0",
    "model": "gpt-5-codex",
    "harnessSessionId": null,
    "instructions": "Summarize the matter.",
    "messages": [{"role": "user", "content": "Summarize the matter."}],
    "policy": {"network": "open", "fs": "workspace", "approvals": "ask"},
    "mcp": {
      "serverName": "stella",
      "url": "https://api.example.test/mcp",
      "token": "run-token-1",
      "expiresAt": expires_at,
    },
  })
}

fn text_chunk(delta: &str) -> RunOutput {
  RunOutput::Event(
    serde_json::from_value(json!({
      "type": "TEXT_MESSAGE_CONTENT",
      "messageId": "message-1",
      "delta": delta,
    }))
    .unwrap(),
  )
}

/// Records every call and keeps each run's sink for the test to emit through.
/// While `refusing`, it takes no run command, as a busy or absent holder.
#[derive(Default)]
struct RecordingHost {
  calls: Mutex<Vec<String>>,
  sinks: Mutex<HashMap<String, RunSink>>,
  refusing: AtomicBool,
  disk_full: AtomicBool,
}

impl RecordingHost {
  fn calls(&self) -> Vec<String> {
    self.calls.lock().unwrap().clone()
  }

  fn sink(&self, run_id: &str) -> RunSink {
    self.sinks.lock().unwrap()[run_id].clone()
  }

  fn record(&self, call: String) {
    self.calls.lock().unwrap().push(call);
  }

  fn take(&self, command: String) -> Forwarded {
    if self.refusing.load(Ordering::SeqCst) {
      self.record(format!("refused {command}"));
      return Err(NotForwarded);
    }
    self.record(command);
    Ok(())
  }
}

impl HarnessHost for RecordingHost {
  fn check_storage(&self) -> Result<(), RejectReason> {
    if self.disk_full.load(Ordering::SeqCst) {
      return Err(RejectReason::DiskFull);
    }
    Ok(())
  }

  fn sidecar_version(&self) -> String {
    "1.2.3".to_owned()
  }

  fn start(&self, start: RunStart, sink: RunSink) -> Result<(), RejectReason> {
    self.record(format!("start {}", start.run_id));
    self.sinks.lock().unwrap().insert(start.run_id, sink);
    Ok(())
  }

  fn start_completion(
    &self,
    start: CompletionRunStart,
    sink: RunSink,
  ) -> Result<(), RejectReason> {
    self.record(format!("completion {}", start.run_id));
    self.sinks.lock().unwrap().insert(start.run_id, sink);
    Ok(())
  }

  fn input(&self, input: RunInput) -> Forwarded {
    self.take(format!("input {}", input.input_id))
  }

  fn approval(&self, approval: RunApproval) -> Forwarded {
    self.take(format!("approval {}", approval.request_id))
  }

  fn answer(&self, answer: RunAnswer) -> Forwarded {
    // The answers themselves may be secret; the host is shown only to take them.
    let questions: Vec<&str> = answer.answers.question_ids().collect();
    self.take(format!(
      "answer {} {}",
      answer.request_id,
      questions.join(",")
    ))
  }

  fn site_grants(&self, grants: RunSiteGrants) -> Forwarded {
    self.take(format!(
      "site grants {} {}",
      String::from(grants.revision),
      grants.origins.join(",")
    ))
  }

  fn interrupt(&self, run_id: &str) -> Forwarded {
    self.take(format!("interrupt {run_id}"))
  }

  fn cancel(&self, run_id: &str) -> Forwarded {
    self.take(format!("cancel {run_id}"))
  }

  fn stop_background(&self, run_id: &str) -> Forwarded {
    self.take(format!("stop background {run_id}"))
  }

  fn token(&self, refresh: RunTokenRefresh) -> Forwarded {
    self.take(format!("token {}", refresh.expires_at))
  }
}

/// The account every fixture runner serves unless a test names another.
pub(super) const ACCOUNT: &str = "fixture-account";

struct FixtureAuth {
  base_url: String,
  device_key: DeviceKey,
  signed_in: bool,
  account: String,
  refusals: watch::Sender<usize>,
}

impl RunnerAuth for FixtureAuth {
  fn authorize(&self) -> BoxFuture<'_, Result<Option<Authorized>, String>> {
    Box::pin(async move {
      Ok(self.signed_in.then(|| Authorized {
        api_base_url: self.base_url.clone(),
        bearer: zeroize::Zeroizing::new(BEARER.to_owned()),
        device_key: self.device_key.clone(),
        namespace: self.account.clone(),
        lease: None,
      }))
    })
  }

  fn refused(&self) {
    self.refusals.send_modify(|refusals| *refusals += 1);
  }
}

/// An encrypted journal in a directory the test owns, so a second runner
/// reads what the first wrote.
struct DirectoryJournals(PathBuf);

impl JournalOpener for DirectoryJournals {
  fn open(&self, namespace: &str) -> Journal {
    Journal::open(
      JournalBacking::Encrypted {
        directory: self.0.join(namespace),
        key: [9; 32],
      },
      super::client::now_ms(),
    )
  }
}

pub(super) struct Started {
  pub(super) state: watch::Receiver<RunnerState>,
  pub(super) stop: watch::Sender<bool>,
  wake: watch::Sender<u64>,
  pub(super) task: JoinHandle<()>,
}

impl Started {
  async fn reaches(&mut self, wanted: impl Fn(&RunnerState) -> bool) -> RunnerState {
    tokio::time::timeout(WAIT, self.state.wait_for(|state| wanted(state)))
      .await
      .expect("the runner reaches the state")
      .unwrap()
      .clone()
  }

  pub(super) async fn stop(self) {
    self.stop.send_replace(true);
    tokio::time::timeout(WAIT, self.task)
      .await
      .expect("the runner stops")
      .unwrap();
  }
}

pub(super) struct Setup {
  pub(super) host: Arc<dyn HarnessHost>,
  pub(super) reports: Arc<dyn HarnessReports>,
  pub(super) journal_dir: PathBuf,
  pub(super) timing: RunnerTiming,
  pub(super) device_key: DeviceKey,
  pub(super) desktop_id: Uuid,
  pub(super) signed_in: bool,
  pub(super) account: String,
  /// How often a runner heard that the API refused it.
  pub(super) refusals: watch::Sender<usize>,
  /// Shared by every runner this setup starts, as the app shares it.
  pub(super) journal: Arc<SharedJournal>,
}

impl Setup {
  pub(super) fn new(host: Arc<dyn HarnessHost>) -> Self {
    Self {
      host,
      reports: Arc::new(NoHarnessReports),
      journal_dir: std::env::temp_dir()
        .join(format!("stella-runner-test-{}", Uuid::new_v4())),
      timing: timing(),
      device_key: DeviceKey::fixture(),
      desktop_id: Uuid::new_v4(),
      signed_in: true,
      account: ACCOUNT.to_owned(),
      refusals: watch::channel(0).0,
      journal: Arc::new(SharedJournal::default()),
    }
  }

  pub(super) fn start(&self, gateway: &Gateway) -> Started {
    let state = Arc::new(watch::channel(RunnerState::Off).0);
    let observed = state.subscribe();
    let (stop, stopped) = watch::channel(false);
    let (wake, wakes) = watch::channel(0);
    let runner = Runner::new(RunnerParts {
      config: RunnerConfig {
        desktop_id: self.desktop_id,
        app_version: "1.4.0".to_owned(),
        timing: self.timing.clone(),
        random: || 0.5,
      },
      auth: Arc::new(FixtureAuth {
        base_url: gateway.base_url(),
        device_key: self.device_key.clone(),
        signed_in: self.signed_in,
        account: self.account.clone(),
        refusals: self.refusals.clone(),
      }),
      journals: Arc::new(DirectoryJournals(self.journal_dir.clone())),
      journal: Arc::clone(&self.journal),
      host: Arc::clone(&self.host),
      reports: Arc::clone(&self.reports),
      state,
      wakes,
      stop: stopped,
    });
    Started {
      state: observed,
      stop,
      wake,
      task: tokio::spawn(runner.run()),
    }
  }
}

impl Drop for Setup {
  fn drop(&mut self) {
    let _cleanup = std::fs::remove_dir_all(&self.journal_dir);
  }
}

#[tokio::test]
async fn the_upgrade_carries_bearer_fresh_device_proof_and_installation_and_hello_lists_harnesses()
 {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut proofs = Vec::new();
  for _ in 0..2 {
    let mut connection = gateway.accept().await;
    assert_eq!(connection.path, PATH);
    assert_eq!(
      connection.headers["authorization"],
      format!("Bearer {BEARER}")
    );
    assert_eq!(
      connection.headers[DESKTOP_ID_HEADER],
      setup.desktop_id.to_string()
    );
    assert_eq!(connection.headers["user-agent"], "stella-desktop");
    assert!(
      connection.headers["x-stella-local-client"]
        .to_str()
        .unwrap()
        .starts_with("desktop/")
    );
    let proof = connection.headers["dpop"].to_str().unwrap().to_owned();
    // The proof names the public URL the API checks: GET, path only.
    let mut checked = reqwest::Request::new(
      reqwest::Method::GET,
      format!("{}{PATH}", gateway.base_url()).parse().unwrap(),
    );
    checked.headers_mut().insert("dpop", proof.parse().unwrap());
    checked
      .headers_mut()
      .insert("authorization", connection.headers["authorization"].clone());
    crate::device_proof::tests::verify_request(
      &checked,
      &setup.device_key.thumbprint().unwrap(),
      Some(BEARER),
      None,
    );
    proofs.push(proof);

    let hello = connection.hello().await;
    assert_eq!(hello["protocol"], PROTOCOL);
    assert_eq!(hello["appVersion"], "1.4.0");
    assert_eq!(hello["activeRuns"], json!([]));
    let reported: Vec<HarnessReport> =
      serde_json::from_value(hello["harnesses"].clone()).unwrap();
    assert_eq!(reported.len(), Harness::ALL.len());
    assert!(
      reported
        .iter()
        .all(|report| matches!(report, HarnessReport::NotInstalled(_)))
    );
    connection.welcome(&[]).await;
    runner
      .reaches(|state| *state == RunnerState::Connected)
      .await;
    connection.close(1011, "internal_error").await;
  }
  assert_ne!(proofs[0], proofs[1], "every connection signs a new proof");
  runner.stop().await;
}

fn completion_start(run_id: &str) -> Value {
  json!({
    "type": "run.start",
    "kind": "completion",
    "runId": run_id,
    "harness": "codex",
    "harnessVersion": "0.172.0",
    "model": "gpt-test",
    "reasoningEffort": null,
    "instructions": "Answer with the JSON the schema describes.",
    "messages": [{"role": "user", "content": "Suggest a title for the thread."}],
    "outputSchema": {"type": "object"},
    "policy": {"network": "closed", "fs": "none"},
  })
}

#[tokio::test]
async fn disk_pressure_refuses_only_new_runs_and_preserves_journal_decisions() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let mut setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection
    .welcome_with_capabilities(
      &[],
      &[crate::runner_protocol::SERVER_CAP_DISK_FULL_REJECTION],
    )
    .await;
  let completion = Uuid::new_v4().to_string();
  let starts = [
    run_start(RUN, "2026-10-28T13:00:00.000Z"),
    completion_start(&completion),
  ];
  host.disk_full.store(true, Ordering::SeqCst);
  for start in &starts {
    connection.send(start.clone()).await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.rejected", "runId": start["runId"], "reason": "disk_full"})
    );
  }
  assert!(host.calls().is_empty());
  runner.stop().await;

  // An older server that sends no `disk_full_rejection` capability receives
  // `at_capacity` for the same journaled disk-full refusal.
  host.disk_full.store(false, Ordering::SeqCst);
  setup.journal = Arc::new(SharedJournal::default());
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  assert_eq!(connection.hello().await["activeRuns"], json!([]));
  connection.welcome(&[]).await;
  for start in starts {
    connection.send(start).await;
    assert_eq!(connection.receive().await["reason"], "at_capacity");
  }
  let fresh = Uuid::new_v4().to_string();
  for full in [false, true] {
    host.disk_full.store(full, Ordering::SeqCst);
    connection.send(completion_start(&fresh)).await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.accepted", "runId": fresh})
    );
  }
  assert_eq!(host.calls(), vec![format!("completion {fresh}")]);
  runner.stop().await;
}

#[tokio::test]
async fn disk_pressure_still_answers_when_the_journal_cannot_store_the_refusal() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  host.disk_full.store(true, Ordering::SeqCst);
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  // A file in place of the account directory makes the write fail even as root.
  crate::local_store::create_private_dir(&setup.journal_dir).unwrap();
  crate::local_store::write_private_atomic(&setup.journal_dir.join(ACCOUNT), b"")
    .unwrap();
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection.send(completion_start(RUN)).await;
  assert_eq!(
    connection.receive().await,
    json!({"type": "run.rejected", "runId": RUN, "reason": "at_capacity"})
  );
  assert!(setup.journal.get(RUN).is_none());
  assert!(host.calls().is_empty());
  runner.stop().await;
}

#[tokio::test]
async fn a_completion_reaches_its_host_once_and_a_host_without_completions_refuses_it()
{
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  for _ in 0..2 {
    connection.send(completion_start(RUN)).await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.accepted", "runId": RUN})
    );
  }
  assert_eq!(host.calls(), vec![format!("completion {RUN}")]);
  runner.stop().await;

  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection.send(completion_start(RUN)).await;
  assert_eq!(
    connection.receive().await,
    json!({"type": "run.rejected", "runId": RUN, "reason": "harness_unsupported"})
  );
  runner.stop().await;
}

#[tokio::test]
async fn without_a_harness_a_run_is_refused_as_not_installed_and_the_refusal_is_repeated()
 {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  for _ in 0..2 {
    connection
      .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
      .await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.rejected", "runId": RUN, "reason": "harness_not_installed"})
    );
  }
  runner.stop().await;
  // A refused run is never held, so the next hello does not list it.
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  assert_eq!(connection.hello().await["activeRuns"], json!([]));
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  assert_eq!(
    connection.receive().await["reason"],
    "harness_not_installed"
  );
  runner.stop().await;
}

#[tokio::test]
async fn unacknowledged_messages_are_resent_from_welcome_resume_across_reconnects_and_restarts()
 {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  assert_eq!(
    connection.receive().await,
    json!({"type": "run.accepted", "runId": RUN})
  );
  let sink = host.sink(RUN);
  for (expected, delta) in [(1, "One"), (2, "Two"), (3, "Three")] {
    assert_eq!(sink.emit(text_chunk(delta)).unwrap().get(), expected);
    let event = connection.receive_type("run.event").await;
    assert_eq!(event["seq"], expected);
    assert_eq!(event["chunk"]["delta"], delta);
  }
  connection
    .send(json!({"type": "ack", "runId": RUN, "seq": 1}))
    .await;
  connection.close(1011, "internal_error").await;

  // Produced while disconnected: journaled, sent after the next welcome.
  assert_eq!(sink.emit(text_chunk("Four")).unwrap().get(), 4);

  let mut connection = gateway.accept().await;
  assert_eq!(
    connection.hello().await["activeRuns"],
    json!([{"runId": RUN, "lastSeq": 4}])
  );
  // The API stored through 2 even though only 1 was acknowledged.
  connection.welcome(&[(RUN, 2)]).await;
  for seq in [3, 4] {
    assert_eq!(connection.receive_type("run.event").await["seq"], seq);
  }
  runner.stop().await;

  // A restart reads the journal: still unacknowledged, still resent.
  let restarted_host = Arc::new(RecordingHost::default());
  let restarted = Setup {
    host: Arc::clone(&restarted_host) as Arc<dyn HarnessHost>,
    reports: Arc::new(NoHarnessReports),
    journal_dir: setup.journal_dir.clone(),
    timing: timing(),
    device_key: setup.device_key.clone(),
    desktop_id: setup.desktop_id,
    signed_in: true,
    account: ACCOUNT.to_owned(),
    refusals: watch::channel(0).0,
    // A new app process opens the journal from disk again.
    journal: Arc::new(SharedJournal::default()),
  };
  let runner = restarted.start(&gateway);
  let mut connection = gateway.accept().await;
  assert_eq!(
    connection.hello().await["activeRuns"],
    json!([{"runId": RUN, "lastSeq": 4}])
  );
  connection.welcome(&[(RUN, 3)]).await;
  let resent = connection.receive_type("run.event").await;
  assert_eq!(
    (resent["seq"].clone(), resent["chunk"]["delta"].clone()),
    (json!(4), json!("Four"))
  );
  // The held run's start is not resent by the API; one that is gets the
  // journaled answer without reaching the new host.
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  assert_eq!(connection.receive().await["type"], "run.accepted");
  assert!(restarted_host.calls().is_empty());
  runner.stop().await;
}

#[tokio::test]
async fn a_finished_run_is_forgotten_once_acknowledged_and_a_run_welcome_omits_is_dropped()
 {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  let finished = "0192f3a0-6b1c-7d2e-8f30-0000000000b1";
  for run_id in [finished, RUN] {
    connection
      .send(run_start(run_id, "2026-10-28T13:00:00.000Z"))
      .await;
    connection.receive_type("run.accepted").await;
  }
  let done = host.sink(finished);
  let request_id = "0192f3a0-6b1c-7d2e-8f30-0000000000f1";
  assert_eq!(
    done
      .emit(RunOutput::ApprovalRequest {
        request_id: request_id.to_owned(),
        kind: ApprovalKind::Command,
        summary: "Run the test suite".to_owned(),
      })
      .unwrap()
      .get(),
    1
  );
  assert_eq!(
    connection.receive().await,
    json!({
      "type": "run.approval_request",
      "runId": finished,
      "seq": 1,
      "requestId": request_id,
      "kind": "command",
      "summary": "Run the test suite",
    })
  );
  assert_eq!(
    done
      .emit(RunOutput::Finished {
        outcome: RunOutcome::Completed,
        harness_session_id: Some("session-1".to_owned()),
        harness_boundary: Some("turn-1".to_owned()),
        harness_session_lost: None,
      })
      .unwrap()
      .get(),
    2
  );
  let finished_message = connection.receive_type("run.finished").await;
  assert_eq!(finished_message["harnessSessionId"], "session-1");
  assert_eq!(finished_message["harnessBoundary"], "turn-1");
  // Nothing follows the final message.
  assert_eq!(done.emit(text_chunk("late")), Err(EmitError::RunClosed));
  connection
    .send(json!({"type": "ack", "runId": finished, "seq": 2}))
    .await;
  host.sink(RUN).emit(text_chunk("Working")).unwrap();
  connection.receive_type("run.event").await;
  connection.close(1011, "internal_error").await;

  let mut connection = gateway.accept().await;
  assert_eq!(
    connection.hello().await["activeRuns"],
    json!([{"runId": RUN, "lastSeq": 1}])
  );
  // The API no longer holds the run: it is stopped and forgotten.
  connection.welcome(&[]).await;
  connection.close(1011, "internal_error").await;
  let mut connection = gateway.accept().await;
  assert_eq!(connection.hello().await["activeRuns"], json!([]));
  assert!(host.calls().contains(&format!("cancel {RUN}")));
  assert_eq!(
    host.sink(RUN).emit(text_chunk("gone")),
    Err(EmitError::RunClosed)
  );
  runner.stop().await;
}

#[tokio::test]
async fn duplicate_commands_reach_the_host_once_also_after_a_restart_and_only_a_newer_token_follows()
 {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  let input = json!({
    "type": "run.input",
    "runId": RUN,
    "inputId": "0192f3a0-6b1c-7d2e-8f30-0000000000c1",
    "message": {"role": "user", "content": "Also check the dates."},
  });
  let approval = json!({
    "type": "run.approval",
    "runId": RUN,
    "requestId": "0192f3a0-6b1c-7d2e-8f30-0000000000d1",
    "decision": "approve",
  });
  let answer = json!({
    "type": "run.answer",
    "runId": RUN,
    "requestId": "0192f3a0-6b1c-7d2e-8f30-0000000000d2",
    "answers": {"tone": ["Formal"], "passphrase": ["open sesame"]},
  });
  let token = |expires_at: &str| json!({"type": "run.token", "runId": RUN, "token": "run-token-2", "expiresAt": expires_at});
  for _ in 0..2 {
    connection
      .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
      .await;
    connection.receive_type("run.accepted").await;
    connection.send(input.clone()).await;
    connection.send(approval.clone()).await;
    connection.send(answer.clone()).await;
    connection
      .send(json!({"type": "run.interrupt", "runId": RUN}))
      .await;
  }
  connection.send(token("2026-10-28T13:15:00.000Z")).await;
  connection.send(token("2026-10-28T13:10:00.000Z")).await;
  connection.send(token("2026-10-28T13:15:00.000Z")).await;
  // The start's own token is the oldest; neither older nor equal follows.
  connection.send(token("2026-10-28T12:00:00.000Z")).await;
  // A command for a run this desktop does not hold changes nothing.
  connection
    .send(
      json!({"type": "run.cancel", "runId": "0192f3a0-6b1c-7d2e-8f30-0000000000e1"}),
    )
    .await;
  // Answered in order, so everything before it was handled.
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  assert_eq!(
    host.calls(),
    [
      format!("start {RUN}"),
      "input 0192f3a0-6b1c-7d2e-8f30-0000000000c1".to_owned(),
      "approval 0192f3a0-6b1c-7d2e-8f30-0000000000d1".to_owned(),
      "answer 0192f3a0-6b1c-7d2e-8f30-0000000000d2 passphrase,tone".to_owned(),
      format!("interrupt {RUN}"),
      "token 2026-10-28T13:15:00.000Z".to_owned(),
    ]
  );
  runner.stop().await;

  let restarted_host = Arc::new(RecordingHost::default());
  let restarted = Setup {
    host: Arc::clone(&restarted_host) as Arc<dyn HarnessHost>,
    reports: Arc::new(NoHarnessReports),
    journal_dir: setup.journal_dir.clone(),
    timing: timing(),
    device_key: setup.device_key.clone(),
    desktop_id: setup.desktop_id,
    signed_in: true,
    account: ACCOUNT.to_owned(),
    refusals: watch::channel(0).0,
    // A new app process opens the journal from disk again.
    journal: Arc::new(SharedJournal::default()),
  };
  let runner = restarted.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[(RUN, 0)]).await;
  // The API replays its queue on a new socket.
  connection.send(input).await;
  connection.send(approval).await;
  connection.send(answer).await;
  connection
    .send(json!({"type": "run.interrupt", "runId": RUN}))
    .await;
  connection
    .send(json!({"type": "run.cancel", "runId": RUN}))
    .await;
  connection
    .send(json!({"type": "run.cancel", "runId": RUN}))
    .await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  assert_eq!(restarted_host.calls(), [format!("cancel {RUN}")]);
  runner.stop().await;
}

#[tokio::test]
async fn only_a_newer_website_approval_set_reaches_the_host_and_a_restart_hands_the_newest_again()
 {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  let grants = |revision: &str, origins: &[&str]| {
    json!({
      "type": "run.site_grants",
      "runId": RUN,
      "revision": revision,
      "origins": origins,
    })
  };
  let first = grants(
    "0192f3a0-6b1c-7d2e-8f30-0000000000f1",
    &["https://fixture-library.test"],
  );
  let newest = grants("0192f3a0-6b1c-7d2e-8f30-0000000000f2", &[]);
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  connection.send(first.clone()).await;
  connection.send(first.clone()).await;
  connection.send(newest.clone()).await;
  // A run this desktop does not hold is sent nothing.
  connection
    .send(json!({
      "type": "run.site_grants",
      "runId": "0192f3a0-6b1c-7d2e-8f30-0000000000e1",
      "revision": "0192f3a0-6b1c-7d2e-8f30-0000000000f3",
      "origins": [],
    }))
    .await;
  // Answered in order, so everything before it was handled.
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  assert_eq!(
    host.calls(),
    [
      format!("start {RUN}"),
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f1 https://fixture-library.test"
        .to_owned(),
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f2 ".to_owned(),
    ]
  );
  runner.stop().await;

  let restarted_host = Arc::new(RecordingHost::default());
  let restarted = Setup {
    host: Arc::clone(&restarted_host) as Arc<dyn HarnessHost>,
    reports: Arc::new(NoHarnessReports),
    journal_dir: setup.journal_dir.clone(),
    timing: timing(),
    device_key: setup.device_key.clone(),
    desktop_id: setup.desktop_id,
    signed_in: true,
    account: ACCOUNT.to_owned(),
    refusals: watch::channel(0).0,
    // A new app process opens the journal from disk again.
    journal: Arc::new(SharedJournal::default()),
  };
  let runner = restarted.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[(RUN, 0)]).await;
  // The API replays the run's sets on a new socket. Nothing is journaled,
  // so the newest goes on again (the holder keeps the newer of two), and
  // an older one never follows it.
  connection.send(first).await;
  connection.send(newest).await;
  let later = grants(
    "0192f3a0-6b1c-7d2e-8f30-0000000000f4",
    &["https://fixture-archive.test"],
  );
  connection.send(later.clone()).await;
  connection.send(later).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  assert_eq!(
    restarted_host.calls(),
    [
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f1 https://fixture-library.test"
        .to_owned(),
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f2 ".to_owned(),
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f4 https://fixture-archive.test"
        .to_owned(),
    ]
  );
  runner.stop().await;
}

#[tokio::test]
async fn a_website_approval_set_the_host_refused_never_follows_a_newer_one_it_took() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  let grants = |revision: &str, origins: &[&str]| {
    json!({
      "type": "run.site_grants",
      "runId": RUN,
      "revision": revision,
      "origins": origins,
    })
  };
  let allowed = grants(
    "0192f3a0-6b1c-7d2e-8f30-0000000000f1",
    &["https://fixture-library.test"],
  );
  let revoked = grants("0192f3a0-6b1c-7d2e-8f30-0000000000f2", &[]);
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  // The holder is busy for the older set and back for the newer one.
  host.refusing.store(true, Ordering::SeqCst);
  connection.send(allowed.clone()).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  host.refusing.store(false, Ordering::SeqCst);
  connection.send(revoked.clone()).await;
  // The API replays both in order; the revoked website stays revoked.
  connection.send(allowed).await;
  connection.send(revoked).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  // The older set was offered once, while the host refused; once it took
  // the newer one, the replayed older set goes nowhere.
  assert_eq!(
    host.calls(),
    [
      format!("start {RUN}"),
      "refused site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f1 https://fixture-library.test"
        .to_owned(),
      "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f2 ".to_owned(),
    ]
  );
  runner.stop().await;
}

#[tokio::test]
async fn a_command_the_host_did_not_take_reaches_it_when_the_api_resends_it() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  let commands = [
    json!({
      "type": "run.input",
      "runId": RUN,
      "inputId": "0192f3a0-6b1c-7d2e-8f30-0000000000c1",
      "message": {"role": "user", "content": "Also check the dates."},
    }),
    json!({
      "type": "run.approval",
      "runId": RUN,
      "requestId": "0192f3a0-6b1c-7d2e-8f30-0000000000d1",
      "decision": "approve",
    }),
    json!({
      "type": "run.answer",
      "runId": RUN,
      "requestId": "0192f3a0-6b1c-7d2e-8f30-0000000000d2",
      "answers": {"tone": ["Formal"]},
    }),
    json!({
      "type": "run.site_grants",
      "runId": RUN,
      "revision": "0192f3a0-6b1c-7d2e-8f30-0000000000f1",
      "origins": ["https://fixture-library.test"],
    }),
    json!({"type": "run.interrupt", "runId": RUN}),
    json!({"type": "run.cancel", "runId": RUN}),
  ];
  let names = [
    "input 0192f3a0-6b1c-7d2e-8f30-0000000000c1".to_owned(),
    "approval 0192f3a0-6b1c-7d2e-8f30-0000000000d1".to_owned(),
    "answer 0192f3a0-6b1c-7d2e-8f30-0000000000d2 tone".to_owned(),
    "site grants 0192f3a0-6b1c-7d2e-8f30-0000000000f1 https://fixture-library.test"
      .to_owned(),
    format!("interrupt {RUN}"),
    format!("cancel {RUN}"),
  ];
  // The holder is busy: no command is taken, so none is recorded as handled.
  host.refusing.store(true, Ordering::SeqCst);
  for command in &commands {
    connection.send(command.clone()).await;
  }
  // Answered in order, so everything before it was handled.
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  // The holder is back; the API resends its queue on the next socket.
  host.refusing.store(false, Ordering::SeqCst);
  connection.close(1011, "internal_error").await;
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[(RUN, 0)]).await;
  for _ in 0..2 {
    for command in &commands {
      connection.send(command.clone()).await;
    }
  }
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  let mut expected = vec![format!("start {RUN}")];
  expected.extend(names.iter().map(|name| format!("refused {name}")));
  expected.extend(names.iter().cloned());
  assert_eq!(host.calls(), expected);
  runner.stop().await;
}

#[tokio::test]
async fn upgrade_required_is_surfaced_and_never_reconnects() {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection
    .send(
      json!({"type": "upgrade_required", "minimumProtocol": 2, "currentProtocol": 3}),
    )
    .await;
  connection.close(4001, "upgrade_required").await;
  assert_eq!(
    runner
      .reaches(|state| matches!(state, RunnerState::UpgradeRequired { .. }))
      .await,
    RunnerState::UpgradeRequired {
      minimum_protocol: Some(2),
      current_protocol: Some(3),
    }
  );
  gateway.stays_quiet(Duration::from_millis(400)).await;
  runner.stop().await;
}

#[tokio::test]
async fn a_replaced_socket_stays_closed_and_a_wake_does_not_reopen_it() {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  runner
    .reaches(|state| *state == RunnerState::Connected)
    .await;
  connection.close(4002, "superseded").await;
  runner
    .reaches(|state| *state == RunnerState::Replaced)
    .await;
  runner.wake.send_replace(1);
  gateway.stays_quiet(Duration::from_millis(400)).await;
  runner.stop().await;
}

#[tokio::test]
async fn a_revoked_credential_signs_the_runner_out_instead_of_backing_off() {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  runner
    .reaches(|state| *state == RunnerState::Connected)
    .await;
  connection.close(4008, "credential_revoked").await;
  runner
    .reaches(|state| *state == RunnerState::SignedOut)
    .await;
  assert_eq!(*setup.refusals.borrow(), 1);
  runner.stop().await;
}

#[tokio::test]
async fn an_api_that_refuses_the_account_has_the_decision_asked_for_and_a_failing_one_has_not()
 {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let runner = setup.start(&gateway);
  let mut refusals = 0;
  let server_refusal = format!(
    r#"{{"message":"{}"}}"#,
    crate::account::credential_refused_message()
  );
  let cases: [(u16, &str, &str, bool); 5] = [
    (403, "", "", true),
    (503, "", "", false),
    (401, "", "", false),
    (401, "", &server_refusal, true),
    (429, "retry-after: 1\r\n", "", false),
  ];
  for (status, headers, body, refuses) in cases {
    gateway.refuse_with(status, headers, body).await;
    // The next attempt comes only after this one was dealt with.
    let mut connection = gateway.accept().await;
    refusals += usize::from(refuses);
    assert_eq!(*setup.refusals.borrow(), refusals, "HTTP {status}");
    connection.hello().await;
    connection.close(1011, "internal_error").await;
  }
  let mut connection = gateway.accept().await;
  assert_eq!(*setup.refusals.borrow(), refusals);
  connection.hello().await;
  connection.close(4009, "feature_disabled").await;
  gateway.accept().await;
  assert_eq!(*setup.refusals.borrow(), refusals + 1);
  runner.stop().await;
}

#[tokio::test]
async fn a_run_the_api_dropped_stays_held_until_its_stop_was_taken() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  connection.close(1011, "internal_error").await;

  host.refusing.store(true, Ordering::SeqCst);
  for _ in 0..2 {
    let mut connection = gateway.accept().await;
    assert_eq!(
      connection.hello().await["activeRuns"],
      json!([{"runId": RUN, "lastSeq": 0}])
    );
    connection.welcome(&[]).await;
    connection.closed().await;
  }
  host.refusing.store(false, Ordering::SeqCst);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection.close(1011, "internal_error").await;
  let mut connection = gateway.accept().await;
  assert_eq!(connection.hello().await["activeRuns"], json!([]));
  let refused = format!("refused cancel {RUN}");
  assert_eq!(
    host.calls(),
    [
      format!("start {RUN}"),
      refused.clone(),
      refused,
      format!("cancel {RUN}")
    ]
  );
  runner.stop().await;
}

#[tokio::test]
async fn going_away_waits_the_delay_the_api_asked_for() {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(json!({"type": "reconnect", "afterMs": 600}))
    .await;
  connection.close(1001, "going_away").await;
  assert_eq!(
    runner
      .reaches(|state| matches!(state, RunnerState::Retrying { .. }))
      .await,
    RunnerState::Retrying {
      attempt: 0,
      retry_in_ms: 600
    }
  );
  // Well past the backoff the other codes would use.
  gateway.stays_quiet(Duration::from_millis(400)).await;
  let mut connection = gateway.accept().await;
  connection.hello().await;
  runner.stop().await;
}

#[tokio::test]
async fn other_closes_back_off_with_growing_delays_and_a_wake_reconnects_at_once() {
  let gateway = Gateway::bind().await;
  let mut setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  setup.timing.backoff_base = Duration::from_millis(40);
  setup.timing.backoff_cap = Duration::from_secs(60);
  let mut runner = setup.start(&gateway);
  let mut delays = Vec::new();
  for _ in 0..3 {
    let mut connection = gateway.accept().await;
    connection.hello().await;
    // No welcome: the failure counts against the backoff.
    connection.close(4004, "sequence_gap").await;
    let RunnerState::Retrying { retry_in_ms, .. } = runner
      .reaches(|state| matches!(state, RunnerState::Retrying { .. }))
      .await
    else {
      unreachable!()
    };
    delays.push(retry_in_ms);
  }
  // Equal jitter at 0.5: three quarters of 40, 80, 160 ms.
  assert_eq!(delays, [30, 60, 120]);

  // A long backoff is cut short by a wake.
  setup.timing.backoff_base = Duration::from_secs(60);
  runner.stop().await;
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.close(1011, "internal_error").await;
  runner
    .reaches(|state| matches!(state, RunnerState::Retrying { .. }))
    .await;
  gateway.stays_quiet(Duration::from_millis(200)).await;
  runner.wake.send_replace(1);
  let mut connection = gateway.accept().await;
  connection.hello().await;

  // On a live socket, a wake drops it and connects again right away.
  connection.welcome(&[]).await;
  runner
    .reaches(|state| *state == RunnerState::Connected)
    .await;
  runner.wake.send_replace(2);
  assert_eq!(connection.closed().await, Some(1001));
  let mut connection = gateway.accept().await;
  connection.hello().await;
  runner.stop().await;
}

#[tokio::test]
async fn frames_over_the_limit_are_refused_both_ways() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;

  // An output whose frame would pass the limit is refused before it is
  // journaled, and takes no position.
  let sink = host.sink(RUN);
  let oversized = "x".repeat(MAX_FRAME_BYTES);
  assert_eq!(sink.emit(text_chunk(&oversized)), Err(EmitError::TooLarge));
  assert_eq!(sink.emit(text_chunk("fits")).unwrap().get(), 1);
  assert_eq!(connection.receive_type("run.event").await["seq"], 1);

  // A frame from the API over the limit drops the socket: the runner stops
  // reading at the frame header, so the write may fail midway.
  let _partial = connection
    .socket
    .send(Message::text("x".repeat(MAX_FRAME_BYTES + 1)))
    .await;
  runner
    .reaches(|state| matches!(state, RunnerState::Retrying { .. }))
    .await;
  let mut connection = gateway.accept().await;
  assert_eq!(
    connection.hello().await["activeRuns"],
    json!([{"runId": RUN, "lastSeq": 1}])
  );
  runner.stop().await;
}

#[tokio::test]
async fn no_welcome_in_time_closes_the_socket_and_retries() {
  let gateway = Gateway::bind().await;
  let mut setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  setup.timing.welcome_timeout = Duration::from_millis(200);
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  assert_eq!(connection.closed().await, Some(1000));
  runner
    .reaches(|state| matches!(state, RunnerState::Retrying { .. }))
    .await;
  let mut connection = gateway.accept().await;
  connection.hello().await;
  runner.stop().await;
}

#[tokio::test]
async fn without_an_account_the_runner_waits_signed_out_and_never_connects() {
  let gateway = Gateway::bind().await;
  let mut setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  setup.signed_in = false;
  let mut runner = setup.start(&gateway);
  runner
    .reaches(|state| *state == RunnerState::SignedOut)
    .await;
  gateway.stays_quiet(Duration::from_millis(200)).await;
  runner.stop().await;
}

#[tokio::test]
async fn stopping_closes_the_socket_normally_and_reports_off() {
  let gateway = Gateway::bind().await;
  let setup = Setup::new(Arc::new(UnavailableHarnessHost::new("1.4.0".to_owned())));
  let mut runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  runner
    .reaches(|state| *state == RunnerState::Connected)
    .await;
  let mut state = runner.state.clone();
  runner.stop().await;
  assert_eq!(connection.closed().await, Some(1000));
  assert_eq!(*state.borrow_and_update(), RunnerState::Off);
}

/// A conversation that never ends is what an API that reads nothing leaves: the
/// send in it waits for ever, however much the socket's buffers take.
#[tokio::test(start_paused = true)]
async fn a_conversation_that_hangs_ends_with_the_runner_and_not_before() {
  let (stop, stopped) = watch::channel(false);
  let hanging = tokio::spawn(until_stopped(stopped, std::future::pending()));
  go_by(Duration::from_secs(3600)).await;
  assert!(!hanging.is_finished());
  stop.send_replace(true);
  assert_eq!(hanging.await.unwrap(), Ended::Stopped);

  // One that ends by itself says how, also once the runner is stopped.
  let (_stop, stopped) = watch::channel(true);
  assert_eq!(
    until_stopped(stopped, async { Ended::Woke }).await,
    Ended::Woke
  );
}

/// The same on a real socket. Where its buffers take everything the runner has
/// to send, this stops like any other; the test above does not depend on them.
#[tokio::test]
async fn a_runner_stops_while_the_api_reads_nothing_of_what_it_resends() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let mut setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  // Journaling the outbox below takes a slow computer a while.
  setup.timing.welcome_timeout = Duration::from_secs(120);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  connection.close(1011, "internal_error").await;

  let mut connection = gateway.accept().await;
  connection.hello().await;
  let delta = "x".repeat(MAX_FRAME_BYTES * 3 / 4);
  for _ in 0..4 {
    host.sink(RUN).emit(text_chunk(&delta)).unwrap();
  }
  connection.welcome(&[(RUN, 0)]).await;
  assert_eq!(connection.receive_type("run.event").await["seq"], 1);
  runner.stop().await;
}

#[tokio::test]
async fn a_stop_the_host_did_not_take_holds_back_nothing_of_the_runs_the_api_keeps() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  // One on each side of the run the API keeps, whatever order they are held in.
  let dropped = [
    "0192f3a0-6b1c-7d2e-8f30-000000000001",
    "0192f3a0-6b1c-7d2e-8f30-0000000000ff",
  ];
  for run_id in [dropped[0], RUN, dropped[1]] {
    connection
      .send(run_start(run_id, "2026-10-28T13:00:00.000Z"))
      .await;
    connection.receive_type("run.accepted").await;
  }
  connection.close(1011, "internal_error").await;

  let mut connection = gateway.accept().await;
  connection.hello().await;
  host.sink(RUN).emit(text_chunk("Kept")).unwrap();
  host.refusing.store(true, Ordering::SeqCst);
  connection.welcome(&[(RUN, 0)]).await;
  assert_eq!(
    connection.receive_type("run.event").await["chunk"]["delta"],
    "Kept"
  );
  assert_eq!(connection.closed().await, Some(1011));

  // Both stay held until their stop is taken.
  let mut connection = gateway.accept().await;
  let hello = connection.hello().await;
  assert_eq!(hello["activeRuns"].as_array().unwrap().len(), 3);
  runner.stop().await;
}

#[tokio::test]
async fn a_background_stop_is_answered_only_once_the_work_ended() {
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  let hello = connection.hello().await;
  assert_eq!(
    hello["capabilities"],
    json!(["background_stop", "web_search_permission"])
  );
  connection.welcome(&[]).await;
  let stop = json!({"type": "run.background_stop", "runId": RUN});

  // Nothing of the run is left here, which is the answer.
  connection.send(stop.clone()).await;
  let none = connection.receive_type("run.background").await;
  assert_eq!((&none["runId"], &none["count"]), (&json!(RUN), &json!(0)));
  assert_eq!(host.calls(), Vec::<String>::new());

  let reports = AccountReports::new(ACCOUNT.to_owned(), Arc::clone(&setup.journal));
  reports.background(RUN.to_owned(), 2);
  assert_eq!(connection.receive_type("run.background").await["count"], 2);
  // Asked, and nothing said until the work changes.
  connection.send(stop).await;
  let other = "0192f3a0-6b1c-7d2e-8f30-0000000000c3";
  connection
    .send(json!({"type": "run.background_stop", "runId": other}))
    .await;
  assert_eq!(
    connection.receive_type("run.background").await["runId"],
    other
  );
  assert_eq!(host.calls(), vec![format!("stop background {RUN}")]);
  reports.background(RUN.to_owned(), 0);
  let ended = connection.receive_type("run.background").await;
  assert_eq!((&ended["runId"], &ended["count"]), (&json!(RUN), &json!(0)));
  runner.stop().await;
}

/// Everything one account's agents report, in the order they do.
fn report_everything(reports: &AccountReports, sink: &RunSink) {
  // Refused once another journal is open, which is the point.
  let _recorded = sink.emit(text_chunk("First"));
  reports.background(RUN.to_owned(), 2);
  reports.session_lost(RunSessionLost {
    run_id: RUN.to_owned(),
    reason: SessionLossReason::SessionNotSaved,
  });
  FolderAnswer::new(RUN.to_owned(), reports.clone())
    .send(FolderRestoreOutcome::Restored);
  FolderDiffAnswer::new(RUN.to_owned(), reports.clone())
    .send(FolderDiffOutcome::Failed, None);
}

#[tokio::test]
async fn what_a_runner_reports_stays_with_its_account() {
  const SECOND_RUN: &str = "0192f3a0-6b1c-7d2e-8f30-0000000000b2";
  let gateway = Gateway::bind().await;
  let host = Arc::new(RecordingHost::default());
  let mut setup = Setup::new(Arc::clone(&host) as Arc<dyn HarnessHost>);
  let runner = setup.start(&gateway);
  let mut connection = gateway.accept().await;
  connection.hello().await;
  connection.welcome(&[]).await;
  connection
    .send(run_start(RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  connection.receive_type("run.accepted").await;
  let first = AccountReports::new(ACCOUNT.to_owned(), Arc::clone(&setup.journal));
  let first_sink = host.sink(RUN);
  report_everything(&first, &first_sink);
  for kind in [
    "run.event",
    "run.background",
    "run.session_lost",
    "folder.restored",
    "folder.diffed",
  ] {
    connection.receive_type(kind).await;
  }
  runner.stop().await;

  "second-account".clone_into(&mut setup.account);
  let mut runner = setup.start(&gateway);
  // Late, at every step of the second account's connection.
  report_everything(&first, &first_sink);
  let mut connection = gateway.accept().await;
  let hello = connection.hello().await;
  assert_eq!(hello["activeRuns"], json!([]));
  report_everything(&first, &first_sink);
  connection.welcome(&[]).await;
  runner
    .reaches(|state| *state == RunnerState::Connected)
    .await;
  report_everything(&first, &first_sink);
  // The next messages are the second account's own, and the last of them goes
  // the way the reports above would have gone, after them.
  connection
    .send(run_start(SECOND_RUN, "2026-10-28T13:00:00.000Z"))
    .await;
  assert_eq!(
    connection.receive().await,
    json!({"type": "run.accepted", "runId": SECOND_RUN})
  );
  host.sink(SECOND_RUN).emit(text_chunk("Second")).unwrap();
  let event = connection.receive().await;
  assert_eq!(
    (event["type"].as_str(), event["runId"].as_str()),
    (Some("run.event"), Some(SECOND_RUN))
  );
  runner.stop().await;
  // Nor does anything follow until the socket closes.
  assert!(matches!(
    connection.socket.next().await,
    Some(Ok(Message::Close(_)))
  ));
}
