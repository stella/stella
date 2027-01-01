//! The supervisor against a stand-in holder: this test binary, started again
//! through a shell script as the one ignored test `stand_in_holder`, which
//! serves the protocol on a real Unix socket. Spawning detached, connecting,
//! reconnecting, resuming, draining and shutdown run for real without Bun or
//! a harness CLI. The TypeScript holder itself is tested against the same
//! protocol fixtures in `packages/agent-engine`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::net::UnixListener;
use tokio::net::unix::OwnedWriteHalf;
use tokio::sync::{Mutex, mpsc};

use super::protocol::{ProbeFailure, ProbedModel};
use super::*;
use crate::runner_protocol::{
  FsPolicy, HarnessCapability, McpBinding, McpToken, NetworkPolicy, ReasoningEffort,
  RunPolicy,
};

const WAIT: Duration = Duration::from_secs(10);
const REQUEST_ID: &str = "6f1c2d1e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const VERSION: &str = "1.4.0";
const STAND_IN_TEST: &str = "harness_sidecar::tests::stand_in_holder";

pub(crate) struct Fixture {
  pub(crate) root: PathBuf,
}

impl Fixture {
  pub(crate) fn new() -> Self {
    // The fixture's root is also its socket folder: short and private.
    let id = uuid::Uuid::new_v4().simple().to_string();
    let root = std::env::temp_dir().join(format!("sh-{}", &id[..8]));
    fs::create_dir_all(&root).unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    let script = root.join("stand-in");
    let exe = std::env::current_exe().unwrap();
    fs::write(
      &script,
      format!(
        "#!/bin/sh\nSTAND_IN_PARENT={} STAND_IN_DIR=\"$2\" STAND_IN_ENDPOINT=\"$4\" exec \"{}\" --exact {STAND_IN_TEST} --ignored --test-threads=1\n",
        std::process::id(),
        exe.display()
      ),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    Self { root }
  }

  pub(crate) fn holders(&self) -> PathBuf {
    self.root.join("holders")
  }

  pub(crate) fn log(&self) -> PathBuf {
    self.root.join("stand-in.log")
  }

  /// The socket of a holder version.
  fn endpoint(&self, version: &str) -> PathBuf {
    endpoint::socket_path(&self.root, version).unwrap()
  }

  fn endpoint_of(&self, holder_dir: &Path) -> PathBuf {
    self.endpoint(&holder_dir.file_name().unwrap().to_string_lossy())
  }

  /// Where a holder said it listens, else where this fixture puts it.
  fn recorded_or_computed(&self, holder_dir: &Path) -> PathBuf {
    fs::read_to_string(holder_dir.join(endpoint::ENDPOINT_FILE))
      .map_or_else(|_missing| self.endpoint_of(holder_dir), PathBuf::from)
  }

  /// A private socket folder below the fixture.
  fn socket_dir(&self, name: &str) -> PathBuf {
    let dir = self.root.join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    dir
  }

  fn sidecar_with_sockets_in(&self, socket_dir: PathBuf) -> HarnessSidecar {
    let mut settings = self.settings_for(VERSION, self.stand_in());
    settings.socket_dir = Some(socket_dir);
    HarnessSidecar::spawn(settings)
  }

  pub(crate) fn settings_for(
    &self,
    version: &str,
    launch: SidecarLaunch,
  ) -> SidecarSettings {
    SidecarSettings {
      launch: launch.env("FAKE_SIDECAR_LOG", self.log()),
      holder_root: self.holders(),
      socket_dir: Some(self.root.clone()),
      sidecar_version: version.to_owned(),
      app_version: "1.4.0".to_owned(),
      api_origin: "https://api.example.test".to_owned(),
      hello_timeout: Duration::from_secs(5),
      start_timeout: Duration::from_secs(10),
      shutdown_grace: Duration::from_secs(5),
      orphan_grace: Duration::ZERO,
      backoff: ReconnectBackoff {
        initial: Duration::from_millis(20),
        max: Duration::from_millis(100),
      },
      retired_dirs: Vec::new(),
    }
  }

  pub(crate) fn stand_in(&self) -> SidecarLaunch {
    SidecarLaunch::program(self.root.join("stand-in"), Vec::new())
  }

  fn sidecar_at(&self, version: &str) -> HarnessSidecar {
    HarnessSidecar::spawn(self.settings_for(version, self.stand_in()))
  }

  fn sidecar(&self) -> HarnessSidecar {
    self.sidecar_at(VERSION)
  }

  /// Replace the supervisor's connection to the holder of `version` with
  /// another one, as a dropped link does; keep the stream to keep it open.
  pub(crate) fn replace_holder_connection(
    &self,
    version: &str,
  ) -> std::os::unix::net::UnixStream {
    let dir = self.holders().join(version);
    let mut intruder =
      std::os::unix::net::UnixStream::connect(self.endpoint(version)).unwrap();
    let hello = json!({
      "type": "hello",
      "protocol": SIDECAR_PROTOCOL,
      "secret": read_secret(&dir).unwrap().0,
      "appVersion": "1.4.0",
      "apiOrigin": "https://api.example.test",
      "resume": [],
    });
    writeln!(intruder, "{hello}").unwrap();
    intruder
  }

  /// Every line a stand-in read, parsed.
  pub(crate) fn received(&self) -> Vec<Value> {
    fs::read_to_string(self.log())
      .unwrap_or_default()
      .lines()
      .filter_map(|line| serde_json::from_str(line).ok())
      .collect()
  }

  pub(crate) fn starts(&self) -> usize {
    fs::read_to_string(self.log())
      .unwrap_or_default()
      .lines()
      .filter(|line| line.starts_with("started "))
      .count()
  }

  /// The process id of the stand-in that started last.
  pub(crate) fn last_process(&self) -> Option<rustix::process::Pid> {
    fs::read_to_string(self.log())
      .unwrap_or_default()
      .lines()
      .rev()
      .find_map(|line| line.strip_prefix("process ")?.parse().ok())
      .and_then(rustix::process::Pid::from_raw)
  }

  /// The connections the holder of `version` accepted and has not yet seen
  /// close.
  fn connections(&self, version: &str) -> usize {
    let log = fs::read_to_string(self.log()).unwrap_or_default();
    let count = |marker: String| log.lines().filter(|line| *line == marker).count();
    count(format!("connected {version}"))
      .saturating_sub(count(format!("disconnected {version}")))
  }

  /// Wait until the holder of `version` saw every connection to it close, as
  /// it does once a dropped supervisor is gone: the next supervisor then
  /// meets the holder alone, as after an app restart, and never races the
  /// old one for it.
  pub(crate) async fn until_released(&self, version: &str) {
    let what = format!("the {version} holder saw its connections close");
    until(&what, || self.connections(version) == 0).await;
  }
}

impl Drop for Fixture {
  /// Stop every stand-in still running: holders outlive their supervisor.
  fn drop(&mut self) {
    for entry in fs::read_dir(self.holders()).into_iter().flatten().flatten() {
      let dir = entry.path();
      let Some(secret) = read_secret(&dir) else {
        continue;
      };
      if let Ok(mut socket) =
        std::os::unix::net::UnixStream::connect(self.recorded_or_computed(&dir))
      {
        let hello = json!({
          "type": "hello",
          "protocol": SIDECAR_PROTOCOL,
          "secret": secret.0,
          "appVersion": "1.4.0",
          "apiOrigin": "https://api.example.test",
          "resume": [],
        });
        let _written = writeln!(socket, "{hello}\n{}", json!({ "type": "shutdown" }));
      }
    }
    let _removed = fs::remove_dir_all(&self.root);
  }
}

/// Runs a test body on its own runtime while holding the child-process guard.
fn with_children(body: impl std::future::Future<Output = ()>) {
  let _children = crate::test_child_processes::exclusive();
  tokio::runtime::Builder::new_multi_thread()
    .enable_all()
    .build()
    .unwrap()
    .block_on(body);
}

fn run_start(model: &str) -> SidecarRunStart {
  SidecarRunStart {
    run_id: uuid::Uuid::new_v4().to_string(),
    thread_id: "thread-1".to_owned(),
    harness: Harness::Codex,
    executable: "/data/harness/codex/0.165.0/codex".to_owned(),
    config_dir: "/data/harness-home/codex".to_owned(),
    launch: HarnessLaunchSettings::default(),
    workspace_dir: "/data/runs/1".to_owned(),
    cache_dir: "/data/agent-package-cache".to_owned(),
    unreadable_paths: vec!["/data/runs".to_owned(), "/data".to_owned()],
    step_output_dir: "/data/runs/1.step-outputs".to_owned(),
    model: model.to_owned(),
    reasoning_effort: None,
    instructions: String::new(),
    messages: vec![
      json!({ "role": "user", "content": "Find the lease decision." })
        .as_object()
        .unwrap()
        .clone(),
    ],
    attachments: Vec::new(),
    skill_folders: Vec::new(),
    tool_path: Vec::new(),
    session: SidecarRunSession::Fresh,
    policy: RunPolicy {
      network: NetworkPolicy::Open,
      allowed_domains: None,
      fs: FsPolicy::Workspace,
      approvals: ApprovalMode::FullAuto,
      browser_site_grants: Vec::new(),
      agent_permissions: None,
    },
    mcp: McpBinding {
      server_name: "stella".to_owned(),
      url: "https://api.example.test/mcp".to_owned(),
      token: McpToken("run-token-1".to_owned()),
      expires_at: "2026-10-28T12:00:00.000Z".to_owned(),
    },
  }
}

async fn delivery(
  outputs: &mut mpsc::UnboundedReceiver<SidecarDelivery>,
) -> SidecarDelivery {
  tokio::time::timeout(WAIT, outputs.recv())
    .await
    .expect("the run reported in time")
    .expect("the run channel stays open until it finishes")
}

async fn next(
  outputs: &mut mpsc::UnboundedReceiver<SidecarDelivery>,
) -> SidecarRunOutput {
  delivery(outputs).await.output
}

/// Every delivery up to the run's end.
async fn deliveries(
  outputs: &mut mpsc::UnboundedReceiver<SidecarDelivery>,
) -> Vec<SidecarDelivery> {
  let mut all = Vec::new();
  loop {
    let delivered = delivery(outputs).await;
    let finished = matches!(delivered.output, SidecarRunOutput::Finished { .. });
    all.push(delivered);
    if finished {
      return all;
    }
  }
}

async fn finish(
  outputs: &mut mpsc::UnboundedReceiver<SidecarDelivery>,
) -> Vec<SidecarRunOutput> {
  deliveries(outputs)
    .await
    .into_iter()
    .map(|delivered| delivered.output)
    .collect()
}

fn holder_seqs(delivered: &[SidecarDelivery]) -> Vec<Option<u32>> {
  delivered
    .iter()
    .map(|delivered| delivered.holder_seq.map(NonZeroU32::get))
    .collect()
}

fn started(run_id: &str) -> SidecarRunOutput {
  SidecarRunOutput::Event(
    json!({ "type": "RUN_STARTED", "runId": run_id })
      .as_object()
      .unwrap()
      .clone(),
  )
}

/// The background count a watcher heard next.
fn background_count(report: Option<KeptReport>) -> BackgroundTasks {
  match report {
    Some(KeptReport::Background(tasks)) => tasks,
    other => panic!("expected a background count, heard {other:?}"),
  }
}

fn ended(outcome: RunOutcome) -> SidecarRunOutput {
  SidecarRunOutput::Finished {
    outcome,
    harness_session_id: None,
    harness_boundary: None,
    harness_session_lost: None,
  }
}

fn seq(value: u32) -> NonZeroU32 {
  NonZeroU32::new(value).unwrap()
}

/// Wait for a condition another process makes true.
async fn until(what: &str, condition: impl Fn() -> bool) {
  let deadline = tokio::time::Instant::now() + WAIT; // kit-allow: waits on another process
  poll(|| {
    if condition() {
      return true;
    }
    assert!(tokio::time::Instant::now() < deadline, "timed out: {what}"); // kit-allow: waits on another process
    false
  })
  .await;
}

/// Wait for a condition another process makes true, however long it takes.
async fn poll(condition: impl Fn() -> bool) {
  while !condition() {
    tokio::time::sleep(Duration::from_millis(20)).await; // kit-allow: polls another process
  }
}

#[test]
fn a_run_streams_its_outputs_in_order_and_finishes() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("gpt-test");
    let run_id = start.run_id.clone();
    let mut outputs = sidecar.start_run(start).unwrap();
    assert_eq!(
      finish(&mut outputs).await,
      vec![
        started(&run_id),
        SidecarRunOutput::ApprovalRequest {
          request_id: REQUEST_ID.to_owned(),
          kind: ApprovalKind::Command,
          summary: "Deletes a file".to_owned(),
        },
        SidecarRunOutput::Finished {
          outcome: RunOutcome::Completed,
          harness_session_id: Some("thread-a".to_owned()),
          harness_boundary: Some("turn-1".to_owned()),
          harness_session_lost: None,
        },
      ]
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let received = fixture.received();
  let hello = &received[0];
  assert_eq!(hello["type"], "hello");
  assert_eq!(hello["protocol"], SIDECAR_PROTOCOL);
  assert_eq!(hello["appVersion"], "1.4.0");
  assert_eq!(hello["apiOrigin"], "https://api.example.test");
  assert_eq!(hello["resume"], json!([]));
  assert!(HolderSecret::parse(hello["secret"].as_str().unwrap()).is_some());
  assert_eq!(received[1]["type"], "run.start");
  assert_eq!(received.last().unwrap(), &json!({ "type": "shutdown" }));
}

#[test]
fn probes_answer_with_the_holder_report() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let outcome = sidecar
      .probe(HarnessProbe {
        request_id: REQUEST_ID.to_owned(),
        harness: Harness::Codex,
        executable: "/data/harness/codex/0.165.0/codex".to_owned(),
        config_dir: "/data/harness-home/codex".to_owned(),
        launch: HarnessLaunchSettings::default(),
      })
      .await;
    assert_eq!(
      outcome,
      Ok(ProbeOutcome::NeedsLogin {
        version: "0.165.0".to_owned()
      })
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn commands_for_a_run_reach_the_holder() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = sidecar.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    sidecar
      .token(RunTokenRefresh {
        run_id: run_id.clone(),
        token: McpToken("run-token-2".to_owned()),
        expires_at: "2026-10-28T13:00:00.000Z".to_owned(),
      })
      .unwrap();
    sidecar
      .approval(RunApproval {
        run_id: run_id.clone(),
        request_id: REQUEST_ID.to_owned(),
        decision: crate::runner_protocol::ApprovalDecision::Deny,
      })
      .unwrap();
    sidecar
      .answer(RunAnswer {
        run_id: run_id.clone(),
        request_id: REQUEST_ID.to_owned(),
        answers: crate::runner_protocol::QuestionAnswers::try_from(
          std::collections::BTreeMap::from([(
            "law".to_owned(),
            vec!["Czech".to_owned()],
          )]),
        )
        .unwrap(),
      })
      .unwrap();
    sidecar
      .site_grants(crate::runner_protocol::RunSiteGrants {
        run_id: run_id.clone(),
        revision: crate::runner_protocol::SiteGrantsRevision::try_from(
          "0192f3a0-6b1c-7d2e-8f30-0000000000f1".to_owned(),
        )
        .unwrap(),
        origins: vec!["https://fixture-library.test".to_owned()],
      })
      .unwrap();
    sidecar.interrupt(&run_id).unwrap();
    sidecar.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut outputs).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    sidecar.ack(&run_id, seq(2)).unwrap();
    assert_eq!(sidecar.held_runs().await, Ok(Vec::new()));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let types: Vec<Value> = fixture
    .received()
    .iter()
    .map(|message| message["type"].clone())
    .collect();
  assert_eq!(
    types,
    vec![
      "hello",
      "run.start",
      "run.token",
      "run.approval",
      "run.answer",
      "run.site_grants",
      "run.interrupt",
      "run.cancel",
      "ack",
      "shutdown"
    ]
  );
}

#[test]
fn a_command_over_the_line_limit_is_refused_and_the_session_stays_up() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = sidecar.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    // The most a valid answer may hold is still far over one line.
    let answers = crate::runner_protocol::QuestionAnswers::try_from(
      (0..crate::runner_protocol::MAX_ANSWERED_QUESTIONS)
        .map(|question| {
          let answer = "x".repeat(crate::runner_protocol::MAX_ANSWER_LENGTH);
          (
            format!("q{question}"),
            vec![answer; crate::runner_protocol::MAX_ANSWERS_PER_QUESTION],
          )
        })
        .collect::<std::collections::BTreeMap<_, _>>(),
    )
    .unwrap();
    assert_eq!(
      sidecar.answer(RunAnswer {
        run_id: run_id.clone(),
        request_id: REQUEST_ID.to_owned(),
        answers,
      }),
      Err(SidecarUnavailable::TooLarge)
    );
    let mut oversized = run_start("gpt-test");
    oversized.instructions = "x".repeat(MAX_LINE_BYTES);
    assert!(matches!(
      sidecar.start_run(oversized),
      Err(SidecarUnavailable::TooLarge)
    ));
    sidecar.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut outputs).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let types: Vec<Value> = fixture
    .received()
    .iter()
    .map(|message| message["type"].clone())
    .collect();
  assert_eq!(types, vec!["hello", "run.start", "run.cancel", "shutdown"]);
  assert_eq!(fixture.starts(), 1);
}

#[test]
fn a_burst_nobody_has_read_yet_ends_nothing_and_stalls_nothing() {
  let fixture = Fixture::new();
  let start = run_start("flood");
  with_children(async {
    let sidecar = fixture.sidecar();
    // Nothing reads this run while the holder sends its burst.
    let mut flooded = sidecar.start_run(start).unwrap();
    let mut after = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert_eq!(finish(&mut after).await.len(), 3);
    let probed = tokio::time::timeout(
      WAIT,
      sidecar.probe(HarnessProbe {
        request_id: REQUEST_ID.to_owned(),
        harness: Harness::Codex,
        executable: "/data/harness/codex/0.165.0/codex".to_owned(),
        config_dir: "/data/harness-home/codex".to_owned(),
        launch: HarnessLaunchSettings::default(),
      }),
    )
    .await
    .expect("a probe is answered while a run's outputs wait");
    assert!(probed.is_ok());
    // All of it waits for the reader, in order.
    for seq in 1..=300_u32 {
      let delivered = delivery(&mut flooded).await;
      assert_eq!(delivered.holder_seq.map(NonZeroU32::get), Some(seq));
      assert!(matches!(delivered.output, SidecarRunOutput::Event(_)));
    }
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  assert!(
    fixture
      .received()
      .iter()
      .all(|message| message["type"] != "run.cancel")
  );
}

#[test]
fn runs_outlive_the_supervisor_and_resume_in_the_next_one() {
  let fixture = Fixture::new();
  with_children(async {
    let first = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = first.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    // What an update's relaunch or a crash does: the handle goes, nothing is
    // sent.
    drop(first);
    // The holder still answers once the old supervisor let go.
    fixture.until_released(VERSION).await;
    assert!(fixture.endpoint(VERSION).exists());

    let second = fixture.sidecar();
    assert_eq!(
      second.held_runs().await,
      Ok(vec![HeldRun {
        run_id: run_id.clone(),
        harness: Harness::Codex,
        last_seq: 1,
      }])
    );
    let mut resumed = second.resume_run(&run_id, 1).await.unwrap();
    assert_eq!(
      second.resume_run(&run_id, 1).await.err(),
      Some(ResumeError::AlreadyClaimed)
    );
    second.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut resumed).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    second.ack(&run_id, seq(2)).unwrap();
    assert_eq!(second.held_runs().await, Ok(Vec::new()));
    assert_eq!(
      second.resume_run(&run_id, 0).await.err(),
      Some(ResumeError::UnknownRun)
    );
    assert_eq!(second.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(
    fixture.starts(),
    1,
    "the second supervisor started no holder"
  );
  let resumes: Vec<Value> = fixture
    .received()
    .into_iter()
    .filter(|message| message["type"] == "resume")
    .collect();
  assert_eq!(resumes.len(), 1);
  assert_eq!(resumes[0]["afterSeq"], 1);
}

#[test]
fn a_dropped_connection_resumes_after_the_last_delivered_message() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = sidecar.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    // Another connection replaces this one; the supervisor reconnects and
    // resumes after `seq` 1, so nothing arrives twice.
    let dir = fixture.holders().join(VERSION);
    let mut intruder =
      std::os::unix::net::UnixStream::connect(fixture.endpoint(VERSION)).unwrap();
    let hello = json!({
      "type": "hello",
      "protocol": SIDECAR_PROTOCOL,
      "secret": read_secret(&dir).unwrap().0,
      "appVersion": "1.4.0",
      "apiOrigin": "https://api.example.test",
      "resume": [],
    });
    writeln!(intruder, "{hello}").unwrap();
    until("the supervisor reconnected", || {
      fixture
        .received()
        .iter()
        .filter(|message| message["type"] == "hello")
        .count()
        >= 3
    })
    .await;
    sidecar.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut outputs).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let hellos: Vec<Value> = fixture
    .received()
    .into_iter()
    .filter(|message| message["type"] == "hello")
    .collect();
  assert_eq!(hellos[2]["resume"][0]["afterSeq"], 1);
}

#[test]
fn a_reconnected_holder_is_handed_the_newest_website_approvals_again_and_never_an_older_set()
 {
  let fixture = Fixture::new();
  let grants =
    |revision: &str, origins: &[&str]| crate::runner_protocol::RunSiteGrants {
      run_id: String::new(),
      revision: crate::runner_protocol::SiteGrantsRevision::try_from(
        revision.to_owned(),
      )
      .unwrap(),
      origins: origins.iter().map(|origin| (*origin).to_owned()).collect(),
    };
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = sidecar.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    let newest = crate::runner_protocol::RunSiteGrants {
      run_id: run_id.clone(),
      ..grants("0192f3a0-6b1c-7d2e-8f30-0000000000f2", &[])
    };
    sidecar.site_grants(newest).unwrap();
    // An older set arriving late goes nowhere.
    sidecar
      .site_grants(crate::runner_protocol::RunSiteGrants {
        run_id: run_id.clone(),
        ..grants(
          "0192f3a0-6b1c-7d2e-8f30-0000000000f1",
          &["https://fixture-library.test"],
        )
      })
      .unwrap();
    until("the holder got the website approvals", || {
      fixture
        .received()
        .iter()
        .any(|message| message["type"] == "run.site_grants")
    })
    .await;
    // The connection is replaced: the run goes on, and its holder is handed
    // the newest set again, since a write may have been lost with it.
    let _intruder = fixture.replace_holder_connection(VERSION);
    until("the holder got the website approvals again", || {
      fixture
        .received()
        .iter()
        .filter(|message| message["type"] == "run.site_grants")
        .count()
        >= 2
    })
    .await;
    sidecar.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut outputs).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let sent: Vec<Value> = fixture
    .received()
    .into_iter()
    .filter(|message| message["type"] == "run.site_grants")
    .collect();
  assert_eq!(sent.len(), 2);
  assert!(sent.iter().all(|message| {
    message["revision"] == "0192f3a0-6b1c-7d2e-8f30-0000000000f2"
      && message["origins"] == json!([])
  }));
}

#[test]
fn a_restore_outlives_a_dropped_connection_and_is_asked_again_on_the_next() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let restoring = {
      let sidecar = sidecar.clone();
      tokio::spawn(async move {
        sidecar
          .restore_folder(SidecarFolderRestore {
            request_id: REQUEST_ID.to_owned(),
            workspace_dir: "/tmp/stand-in-folder".to_owned(),
            run_id: uuid::Uuid::new_v4().to_string(),
          })
          .await
      })
    };
    until("the holder got the restore", || {
      fixture
        .received()
        .iter()
        .any(|message| message["type"] == "folder.restore")
    })
    .await;
    // Another connection replaces this one while the holder still writes
    // the folder: the restore waits through the reconnect, is asked again
    // by the same request, and ends with the holder's answer.
    let _intruder = fixture.replace_holder_connection(VERSION);
    let answered = tokio::time::timeout(WAIT, restoring)
      .await
      .unwrap()
      .unwrap();
    assert_eq!(answered, Ok(RestoreOutcome::Restored));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let asked: Vec<Value> = fixture
    .received()
    .into_iter()
    .filter(|message| message["type"] == "folder.restore")
    .collect();
  assert_eq!(asked.len(), 2);
  assert!(
    asked
      .iter()
      .all(|message| message["requestId"] == REQUEST_ID)
  );
}

#[test]
fn a_restore_outlives_a_link_that_broke_and_is_asked_again_on_the_next() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let restore = |request_id: &str| SidecarFolderRestore {
      request_id: request_id.to_owned(),
      workspace_dir: "/tmp/stand-in-folder".to_owned(),
      run_id: uuid::Uuid::new_v4().to_string(),
    };
    let restoring = {
      let sidecar = sidecar.clone();
      let first = restore(REQUEST_ID);
      tokio::spawn(async move { sidecar.restore_folder(first).await })
    };
    until("the holder got the restore", || {
      fixture
        .received()
        .iter()
        .any(|message| message["type"] == "folder.restore")
    })
    .await;
    // The holder breaks the protocol: its runs fail and its link is dropped
    // with no reconnect, but the restore it may still be writing stays.
    let mut broken = sidecar.start_run(run_start("garbage")).unwrap();
    assert_eq!(finish(&mut broken).await, vec![ended(RunOutcome::Failed)]);
    // The next call that needs the holder connects again, and the connection
    // asks for the pending restore again by the same request.
    let later = {
      let sidecar = sidecar.clone();
      let next = restore("7a2d3e4f-5b6c-4d7e-8f90-a1b2c3d4e5f6");
      tokio::spawn(async move { sidecar.restore_folder(next).await })
    };
    let answered = tokio::time::timeout(WAIT, restoring)
      .await
      .unwrap()
      .unwrap();
    assert_eq!(answered, Ok(RestoreOutcome::Restored));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
    // The later restore was asked once and the stand-in never answers a first
    // ask; stopping the supervisor ends it.
    assert!(
      tokio::time::timeout(WAIT, later)
        .await
        .unwrap()
        .unwrap()
        .is_err()
    );
  });
  let asked: Vec<Value> = fixture
    .received()
    .into_iter()
    .filter(|message| {
      message["type"] == "folder.restore" && message["requestId"] == REQUEST_ID
    })
    .collect();
  assert_eq!(asked.len(), 2);
}

#[test]
fn a_new_version_drains_the_old_holder_and_removes_its_folder() {
  let fixture = Fixture::new();
  with_children(async {
    let old = fixture.sidecar_at("1.3.0");
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = old.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    drop(old);
    fixture.until_released("1.3.0").await;

    let new = fixture.sidecar();
    assert_eq!(
      new.held_runs().await.map(|held| held.len()),
      Ok(1),
      "the old holder's run is listed"
    );
    let mut fresh = new.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut fresh).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    let mut resumed = new.resume_run(&run_id, 1).await.unwrap();
    new.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut resumed).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    new.ack(&run_id, seq(2)).unwrap();
    let old_dir = fixture.holders().join("1.3.0");
    until("the drained holder's folder is removed", || {
      !old_dir.exists()
    })
    .await;
    assert!(fixture.endpoint(VERSION).exists());
    assert_eq!(new.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fixture.starts(), 2);
  assert!(
    fixture
      .received()
      .iter()
      .any(|message| message["type"] == "drain")
  );
}

#[test]
fn a_holder_that_dies_fails_its_runs_and_the_next_run_starts_a_new_one() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut crashed = sidecar.start_run(run_start("crash")).unwrap();
    let delivered = deliveries(&mut crashed).await;
    assert_eq!(
      delivered.last().map(|delivered| &delivered.output),
      Some(&ended(RunOutcome::Failed))
    );
    // The holder numbered what it sent; the made-up end has no number.
    assert_eq!(holder_seqs(&delivered), vec![Some(1), None]);
    let mut after = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut after).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fixture.starts(), 2, "a new holder was started");
}

#[test]
fn a_holder_that_dies_reports_its_background_work_ended() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut counts = sidecar.watch_background().unwrap();
    let mut crashed = sidecar.start_run(run_start("background-crash")).unwrap();
    let _delivered = deliveries(&mut crashed).await;
    let reported = background_count(counts.recv().await);
    assert_eq!(reported.count, 2);
    // The holder's kept processes went with it: nothing keeps showing them.
    let ended = background_count(counts.recv().await);
    assert_eq!(
      (ended.run_id.as_str(), ended.count),
      (reported.run_id.as_str(), 0)
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_stop_of_background_work_reaches_the_holder_that_reported_it() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut counts = sidecar.watch_background().unwrap();
    let start = run_start("background-wait");
    let run_id = start.run_id.clone();
    let mut waiting = sidecar.start_run(start).unwrap();
    let _event = next(&mut waiting).await;
    assert_eq!(background_count(counts.recv().await).count, 2);
    // A run no holder reported work of is asked of none.
    sidecar
      .stop_background("0192f3a0-6b1c-7d2e-8f30-0000000000c3".to_owned())
      .unwrap();
    sidecar.stop_background(run_id.clone()).unwrap();
    let ended = background_count(counts.recv().await);
    assert_eq!((ended.run_id, ended.count), (run_id, 0));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_background_count_reported_before_the_watcher_reaches_it() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut waiting = sidecar.start_run(run_start("background-wait")).unwrap();
    // The holder reported the count before this event, on the same line.
    let _event = next(&mut waiting).await;
    let mut counts = sidecar.watch_background().unwrap();
    let reported = background_count(counts.recv().await);
    assert_eq!(reported.count, 2);
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_session_a_kept_process_lost_after_its_run_finished_reaches_a_later_watcher() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("session-lost-late");
    let run_id = start.run_id.clone();
    let mut run = sidecar.start_run(start).unwrap();
    assert!(matches!(
      finish(&mut run).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    // Reported after the run finished, before anything watched: held for
    // the watcher that comes.
    let mut reports = sidecar.watch_background().unwrap();
    assert_eq!(
      reports.recv().await,
      Some(KeptReport::SessionLost(RunSessionLost {
        run_id,
        reason: SessionLossReason::SessionNotSaved,
      }))
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

/// Whose dictations these are.
const OWNER: &str = "account-a";

fn dictation_warm() -> DictationWarm {
  DictationWarm {
    harness: Harness::ClaudeCode,
    executable: "/data/harness/claude/2.1.300/claude".to_owned(),
    config_dir: "/data/harness-home/claude".to_owned(),
    launch: HarnessLaunchSettings::default(),
    owner: OWNER.to_owned(),
    idle_ms: 300_000,
  }
}

/// Beside the log, has a stand-in say nothing once a process should have ended.
pub(crate) const NEVER_COOLED: &str = "never-cooled";
/// Beside the log, has a stand-in refuse to end a process.
const COOL_REFUSED: &str = "cool-refused";

fn dictated(transcript: &str) -> DictatedJson {
  DictatedJson(json!({ "transcript": transcript }))
}

#[test]
fn a_dictation_is_answered_by_the_holder_that_was_warmed_for_it() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    // Nothing was warmed, so no holder is started for a dictation that waits.
    assert_eq!(
      sidecar
        .clean_up_dictation(OWNER.to_owned(), dictated("před schůzkou"))
        .await,
      Err(ProbeError::SidecarDown)
    );
    assert_eq!(fixture.starts(), 0);

    sidecar.warm_dictation(dictation_warm()).unwrap();
    assert_eq!(
      sidecar
        .clean_up_dictation(OWNER.to_owned(), dictated("po schůzce"))
        .await,
      Ok(DictationOutcome::Cleaned {
        segments: DictatedJson(json!([
          { "type": "text", "text": "po schůzce", "bold": false }
        ])),
      })
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_dictation_the_holder_refuses_or_dies_under_is_not_waited_for() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    for transcript in ["stand-in: refuse", "stand-in: exit"] {
      sidecar.warm_dictation(dictation_warm()).unwrap();
      assert_eq!(
        tokio::time::timeout(
          WAIT,
          sidecar.clean_up_dictation(OWNER.to_owned(), dictated(transcript)),
        )
        .await,
        Ok(Err(ProbeError::SidecarDown)),
        "{transcript}"
      );
      // The holder read it: an answer without one would look the same.
      assert!(
        fixture.received().iter().any(|message| {
          message["type"] == "dictation.clean_up"
            && message["request"]["transcript"] == transcript
        }),
        "{transcript}"
      );
    }
    assert_eq!(fixture.starts(), 1);
    // That holder is gone, so the next dictation starts another one.
    sidecar.warm_dictation(dictation_warm()).unwrap();
    assert!(matches!(
      sidecar
        .clean_up_dictation(OWNER.to_owned(), dictated("po schůzce"))
        .await,
      Ok(DictationOutcome::Cleaned { .. })
    ));
    assert_eq!(fixture.starts(), 2);
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_dictation_nobody_waits_for_any_more_is_cancelled_in_the_holder() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    sidecar.warm_dictation(dictation_warm()).unwrap();
    let sent = |kind: &str| {
      fixture
        .received()
        .into_iter()
        .find(|message| message["type"] == kind)
        .map(|message| message["requestId"].clone())
    };
    tokio::select! {
      answered = sidecar.clean_up_dictation(
        OWNER.to_owned(),
        dictated("stand-in: hold"),
      ) => {
        panic!("a held dictation was answered: {answered:?}");
      }
      () = until("the holder took the dictation", || {
        sent("dictation.clean_up").is_some()
      }) => {}
    }
    until("the holder was told to cancel it", || {
      sent("dictation.cancel").is_some()
    })
    .await;
    assert_eq!(sent("dictation.cancel"), sent("dictation.clean_up"));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_cancelled_dictation_goes_to_the_holder_that_has_it_not_to_the_current_one() {
  const OLDER: &str = "1.3.0";
  let fixture = Fixture::new();
  with_children(async {
    let older_log = fixture.root.join("older.log");
    let mut settings = fixture.settings_for(OLDER, fixture.stand_in());
    settings.launch = fixture.stand_in().env("FAKE_SIDECAR_LOG", &older_log);
    let older = HarnessSidecar::spawn(settings);
    // A run keeps the older holder there while it drains.
    let mut outputs = older.start_run(run_start("wait")).unwrap();
    next(&mut outputs).await;
    drop(older);

    let (_controls, receiver) = mpsc::channel(1);
    let mut supervisor =
      Supervisor::new(fixture.settings_for(VERSION, fixture.stand_in()), receiver);
    supervisor.discover().await;
    let current = supervisor.current().await.unwrap();
    let holder = fixture.holders().join(OLDER);
    assert_ne!(current, holder);
    assert_eq!(supervisor.links.len(), 2);

    let line = |message: &HostMessage| {
      HostLine::encode(message).unwrap_or_else(|error| panic!("{error:?}"))
    };
    let dictation = DictationRef {
      request_id: REQUEST_ID.to_owned(),
    };
    let (reply, _answer) = oneshot::channel();
    supervisor
      .dictations
      .insert(REQUEST_ID.to_owned(), (holder, reply));
    supervisor
      .cancel_dictation(
        REQUEST_ID,
        &line(&HostMessage::DictationCancel(dictation.clone())),
      )
      .await;
    // Sent after it to the current holder, so that one has read all it got.
    supervisor
      .write(&current, &HostMessage::DictationCool(dictation))
      .await;

    let cancels = |log: &Path| {
      fs::read_to_string(log)
        .unwrap_or_default()
        .matches("\"dictation.cancel\"")
        .count()
    };
    until("the older holder was told to cancel it", || {
      cancels(&older_log) == 1
    })
    .await;
    until("the current holder read what it was sent", || {
      fixture
        .received()
        .iter()
        .any(|message| message["type"] == "dictation.cool")
    })
    .await;
    assert_eq!(cancels(&fixture.log()), 0);
  });
}

#[test]
fn only_an_end_somebody_waits_for_is_remembered() {
  let fixture = Fixture::new();
  with_children(async {
    let (_controls, receiver) = mpsc::channel(1);
    let mut supervisor =
      Supervisor::new(fixture.settings_for(VERSION, fixture.stand_in()), receiver);
    supervisor.current().await.unwrap();
    let line = HostLine::encode(&HostMessage::DictationCool(DictationRef {
      request_id: REQUEST_ID.to_owned(),
    }))
    .unwrap_or_else(|error| panic!("{error:?}"));
    let remembered = |supervisor: &Supervisor| {
      let mut ids: Vec<_> = supervisor.dictations_ending.keys().cloned().collect();
      ids.sort();
      ids
    };

    supervisor
      .cool_dictation("nobody".to_owned(), &line, None)
      .await;
    assert_eq!(remembered(&supervisor), [""; 0]);

    let (ended, gave_up) = oneshot::channel();
    supervisor
      .cool_dictation("gave-up".to_owned(), &line, Some(ended))
      .await;
    drop(gave_up);
    let (ended, _waits) = oneshot::channel();
    supervisor
      .cool_dictation("waits".to_owned(), &line, Some(ended))
      .await;
    assert_eq!(remembered(&supervisor), ["waits"]);
  });
}

#[test]
fn ending_the_waiting_claude_code_is_answered_or_given_up_with_its_holder() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let cool = || {
      let (ended, exited) = oneshot::channel();
      sidecar.cool_dictation(Some(ended)).unwrap();
      exited
    };
    let exited = async || tokio::time::timeout(WAIT, cool()).await;
    // Without a holder there is no process to wait for.
    assert!(matches!(exited().await, Ok(Err(_))));
    assert_eq!(fixture.starts(), 0);

    sidecar.warm_dictation(dictation_warm()).unwrap();
    assert!(matches!(exited().await, Ok(Ok(()))));

    let refused = fixture.root.join(COOL_REFUSED);
    fs::write(&refused, "").unwrap();
    assert!(matches!(exited().await, Ok(Err(_))));
    fs::remove_file(refused).unwrap();

    fs::write(fixture.root.join(NEVER_COOLED), "").unwrap();
    let waiting = cool();
    assert_eq!(
      sidecar
        .clean_up_dictation(OWNER.to_owned(), dictated("stand-in: exit"))
        .await,
      Err(ProbeError::SidecarDown)
    );
    assert!(matches!(
      tokio::time::timeout(WAIT, waiting).await,
      Ok(Err(_))
    ));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_run_start_the_holder_finds_invalid_fails_that_run_and_no_other() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut running = sidecar.start_run(start).unwrap();
    let _first = next(&mut running).await;
    let mut refused = sidecar.start_run(run_start("refuse-invalid")).unwrap();
    assert_eq!(finish(&mut refused).await, vec![ended(RunOutcome::Failed)]);
    let mut after = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut after).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    sidecar.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut running).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_run_start_the_holder_refuses_without_naming_it_still_ends_the_run() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut refused = sidecar.start_run(run_start("refuse-unnamed")).unwrap();
    assert_eq!(finish(&mut refused).await, vec![ended(RunOutcome::Failed)]);
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_line_that_breaks_the_protocol_fails_the_held_runs() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut waiting = sidecar.start_run(run_start("wait")).unwrap();
    let mut broken = sidecar.start_run(run_start("garbage")).unwrap();
    assert_eq!(finish(&mut broken).await, vec![ended(RunOutcome::Failed)]);
    let waited = finish(&mut waiting).await;
    assert_eq!(waited.last(), Some(&ended(RunOutcome::Failed)));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn shutdown_stops_the_runs_the_holder_and_the_supervisor() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut held = sidecar.start_run(start).unwrap();
    assert_eq!(next(&mut held).await, started(&run_id));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
    assert_eq!(finish(&mut held).await, vec![ended(RunOutcome::Cancelled)]);
    assert_eq!(
      sidecar.start_run(run_start("gpt-test")).err(),
      Some(SidecarUnavailable::Stopped)
    );
  });
  assert_eq!(fixture.starts(), 1);
  assert!(!fixture.endpoint(VERSION).exists());
}

#[test]
fn a_holder_that_cannot_start_fails_runs_and_probes() {
  let fixture = Fixture::new();
  with_children(async {
    let missing = SidecarLaunch::program(fixture.root.join("missing"), Vec::new());
    let sidecar = HarnessSidecar::spawn(fixture.settings_for(VERSION, missing));
    let mut outputs = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert_eq!(finish(&mut outputs).await, vec![ended(RunOutcome::Failed)]);
    let probe = sidecar
      .probe(HarnessProbe {
        request_id: REQUEST_ID.to_owned(),
        harness: Harness::Codex,
        executable: "/x".to_owned(),
        config_dir: "/y".to_owned(),
        launch: HarnessLaunchSettings::default(),
      })
      .await;
    assert_eq!(probe, Err(ProbeError::SidecarDown));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
}

#[test]
fn a_holder_folder_other_users_can_reach_is_refused() {
  let fixture = Fixture::new();
  let dir = fixture.holders().join(VERSION);
  fs::create_dir_all(&dir).unwrap();
  fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut outputs = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert_eq!(finish(&mut outputs).await, vec![ended(RunOutcome::Failed)]);
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fixture.starts(), 0);
}

/// Starts a run against settings whose socket folder is `socket_dir`.
fn run_with_socket_dir(
  fixture: &Fixture,
  socket_dir: PathBuf,
) -> Vec<SidecarRunOutput> {
  let mut outputs = Vec::new();
  with_children(async {
    let mut settings = fixture.settings_for(VERSION, fixture.stand_in());
    settings.socket_dir = Some(socket_dir);
    let sidecar = HarnessSidecar::spawn(settings);
    let mut run = sidecar.start_run(run_start("gpt-test")).unwrap();
    outputs = finish(&mut run).await;
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  outputs
}

#[test]
fn a_holder_is_found_where_it_recorded_its_endpoint_after_the_runtime_folder_moved() {
  let fixture = Fixture::new();
  let first_dir = fixture.socket_dir("run-a");
  let second_dir = fixture.socket_dir("run-b");
  with_children(async {
    let first = fixture.sidecar_with_sockets_in(first_dir.clone());
    let start = run_start("wait");
    let run_id = start.run_id.clone();
    let mut outputs = first.start_run(start).unwrap();
    assert_eq!(next(&mut outputs).await, started(&run_id));
    drop(first);
    fixture.until_released(VERSION).await;

    // The next launch's environment names another runtime folder.
    let second = fixture.sidecar_with_sockets_in(second_dir.clone());
    assert_eq!(
      second.held_runs().await,
      Ok(vec![HeldRun {
        run_id: run_id.clone(),
        harness: Harness::Codex,
        last_seq: 1,
      }])
    );
    let mut resumed = second.resume_run(&run_id, 1).await.unwrap();
    second.cancel(&run_id).unwrap();
    assert_eq!(
      finish(&mut resumed).await,
      vec![ended(RunOutcome::Cancelled)]
    );
    assert_eq!(second.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fixture.starts(), 1, "no second holder was started");
  assert!(
    !endpoint::socket_path(&second_dir, VERSION)
      .unwrap()
      .exists()
  );
  assert!(
    !fixture
      .holders()
      .join(VERSION)
      .join(endpoint::ENDPOINT_FILE)
      .exists()
  );
}

#[test]
fn a_recorded_endpoint_nothing_answers_on_is_dropped_for_a_fresh_holder() {
  let fixture = Fixture::new();
  let dir = fixture.holders().join(VERSION);
  fs::create_dir_all(&dir).unwrap();
  fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
  let stale = endpoint::socket_path(&fixture.socket_dir("gone"), VERSION).unwrap();
  let record = dir.join(endpoint::ENDPOINT_FILE);
  fs::write(&record, stale.as_os_str().as_encoded_bytes()).unwrap();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut outputs = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut outputs).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    assert_eq!(
      PathBuf::from(fs::read_to_string(&record).unwrap()),
      fixture.endpoint(VERSION),
      "the fresh holder recorded its own endpoint"
    );
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fixture.starts(), 1);
}

#[test]
fn a_socket_folder_other_users_can_reach_is_refused() {
  let fixture = Fixture::new();
  let open = fixture.root.join("sockets");
  fs::create_dir_all(&open).unwrap();
  fs::set_permissions(&open, fs::Permissions::from_mode(0o755)).unwrap();
  assert_eq!(
    run_with_socket_dir(&fixture, open),
    vec![ended(RunOutcome::Failed)]
  );
  assert_eq!(fixture.starts(), 0);
}

#[test]
fn a_socket_path_over_the_platform_limit_is_never_used() {
  let fixture = Fixture::new();
  let long = fixture.root.join("d".repeat(endpoint::SUN_PATH_BYTES));
  fs::create_dir_all(&long).unwrap();
  fs::set_permissions(&long, fs::Permissions::from_mode(0o700)).unwrap();
  assert!(matches!(
    endpoint::socket_path(&long, VERSION),
    Err(EndpointError::TooLong { .. })
  ));
  assert_eq!(
    run_with_socket_dir(&fixture, long),
    vec![ended(RunOutcome::Failed)]
  );
  assert_eq!(fixture.starts(), 0);
}

#[test]
fn a_bundled_holder_runs_from_a_private_copy_in_its_version_folder() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = HarnessSidecar::spawn(
      fixture.settings_for(VERSION, fixture.stand_in().per_version_copy()),
    );
    let mut outputs = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut outputs).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  let dir = fixture.holders().join(VERSION);
  let copy = dir.join(BUNDLED_NAME);
  assert_eq!(
    fs::read(&copy).unwrap(),
    fs::read(fixture.root.join("stand-in")).unwrap()
  );
  assert_eq!(
    fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
    0o700
  );
  assert_eq!(
    fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
    0o700
  );
}

#[test]
fn a_stale_copy_of_the_same_size_is_replaced_before_a_holder_starts() {
  let fixture = Fixture::new();
  let bundled = fs::read(fixture.root.join("stand-in")).unwrap();
  // A rebuild under the same version: same length, other bytes, and a copy
  // that would fail the run if it were started.
  let mut stale = b"#!/bin/sh\nexit 3\n".to_vec();
  stale.resize(bundled.len(), b'#');
  let dir = fixture.holders().join(VERSION);
  for folder in [fixture.holders(), dir.clone()] {
    fs::create_dir_all(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
  }
  let copy = dir.join(BUNDLED_NAME);
  fs::write(&copy, &stale).unwrap();
  fs::set_permissions(&copy, fs::Permissions::from_mode(0o700)).unwrap();
  with_children(async {
    let sidecar = HarnessSidecar::spawn(
      fixture.settings_for(VERSION, fixture.stand_in().per_version_copy()),
    );
    let mut outputs = sidecar.start_run(run_start("gpt-test")).unwrap();
    assert!(matches!(
      finish(&mut outputs).await.last(),
      Some(SidecarRunOutput::Finished {
        outcome: RunOutcome::Completed,
        ..
      })
    ));
    assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
  });
  assert_eq!(fs::read(&copy).unwrap(), bundled);
}

#[test]
fn the_bundled_sidecar_sits_beside_the_app_executable() {
  let launch = SidecarLaunch::bundled(Path::new(
    "/Applications/stella.app/Contents/MacOS/stella-desktop",
  ))
  .unwrap();
  assert_eq!(
    launch.program,
    PathBuf::from("/Applications/stella.app/Contents/MacOS/stella-agent-sidecar")
  );
  assert_eq!(launch.install, Install::PerVersionCopy);
  let source = SidecarLaunch::from_source(PathBuf::from("bun"));
  assert_eq!(source.install, Install::InPlace);
  assert!(
    PathBuf::from(&source.args[0])
      .ends_with("packages/agent-engine/src/sidecar/main.ts")
  );
}

#[test]
fn reconnect_delays_double_up_to_the_maximum() {
  let backoff = ReconnectBackoff::DEFAULT;
  assert_eq!(backoff.delay(0), Duration::from_millis(100));
  assert_eq!(backoff.delay(1), Duration::from_millis(200));
  assert_eq!(backoff.delay(3), Duration::from_millis(800));
  assert_eq!(backoff.delay(40), Duration::from_secs(2));
}

#[test]
fn probe_outcomes_become_runner_reports() {
  let ready = ProbeOutcome::Ready {
    version: "0.165.0".to_owned(),
    capabilities: vec![HarnessCapability::Approvals, HarnessCapability::Approvals],
    approval_modes: vec![ApprovalMode::FullAuto, ApprovalMode::FullAuto],
    models: vec![
      ProbedModel {
        id: "gpt-test".to_owned(),
        label: "GPT Test".to_owned(),
        is_default: true,
        reasoning_efforts: vec![
          ReasoningEffort::High,
          ReasoningEffort::Low,
          ReasoningEffort::High,
        ],
      },
      ProbedModel {
        id: "gpt-test".to_owned(),
        label: "Again".to_owned(),
        is_default: false,
        reasoning_efforts: Vec::new(),
      },
    ],
  };
  assert_eq!(
    harness_report(Harness::Codex, &ready),
    HarnessReport::Ready(ReadyHarness {
      id: Harness::Codex,
      version: "0.165.0".to_owned(),
      capabilities: vec![HarnessCapability::Approvals],
      approval_modes: vec![ApprovalMode::Ask, ApprovalMode::FullAuto],
      models: vec![HarnessModel {
        id: "gpt-test".to_owned(),
        label: "GPT Test".to_owned(),
        is_default: true,
        reasoning_efforts: vec![ReasoningEffort::Low, ReasoningEffort::High],
      }],
    })
  );
  let no_models = ProbeOutcome::Ready {
    version: "0.165.0".to_owned(),
    capabilities: Vec::new(),
    approval_modes: Vec::new(),
    models: Vec::new(),
  };
  assert_eq!(
    harness_report(Harness::Codex, &no_models),
    HarnessReport::Unsupported(UnsupportedHarness {
      id: Harness::Codex,
      version: Some("0.165.0".to_owned()),
    })
  );
  assert_eq!(
    harness_report(
      Harness::Codex,
      &ProbeOutcome::NeedsLogin {
        version: "0.165.0".to_owned()
      }
    ),
    HarnessReport::NeedsLogin(SignedOutHarness {
      id: Harness::Codex,
      version: "0.165.0".to_owned(),
    })
  );
  assert_eq!(
    harness_report(
      Harness::Codex,
      &ProbeOutcome::Unsupported {
        version: "0.150.0".to_owned(),
        recommended_version: Some("0.164.0".to_owned()),
      }
    ),
    HarnessReport::Unsupported(UnsupportedHarness {
      id: Harness::Codex,
      version: Some("0.150.0".to_owned()),
    })
  );
  assert_eq!(
    harness_report(
      Harness::ClaudeCode,
      &ProbeOutcome::LimitUntil {
        version: "2.1.309".to_owned(),
        resets_at: "2026-10-28T14:00:00Z".to_owned(),
      }
    ),
    HarnessReport::LimitUntil(LimitedHarness {
      id: Harness::ClaudeCode,
      version: "2.1.309".to_owned(),
      resets_at: "2026-10-28T14:00:00Z".to_owned(),
    })
  );
  assert_eq!(
    harness_report(
      Harness::ClaudeCode,
      &ProbeOutcome::Failed {
        reason: ProbeFailure::Unsupported,
        message: "no adapter".to_owned(),
      }
    ),
    HarnessReport::Unsupported(UnsupportedHarness {
      id: Harness::ClaudeCode,
      version: None,
    })
  );
  // A harness that failed is not called unsupported: it may run next time.
  for (reason, unavailable) in [
    (
      ProbeFailure::HarnessUnavailable,
      HarnessUnavailableReason::HarnessFailed,
    ),
    (
      ProbeFailure::ProtocolViolation,
      HarnessUnavailableReason::UnexpectedAnswer,
    ),
  ] {
    assert_eq!(
      harness_report(
        Harness::Codex,
        &ProbeOutcome::Failed {
          reason,
          message: "the harness exited".to_owned(),
        }
      ),
      HarnessReport::Unavailable(UnavailableHarness {
        id: Harness::Codex,
        reason: unavailable,
      })
    );
  }
}

#[test]
fn a_run_the_holder_cannot_take_is_refused_for_its_own_reason() {
  assert_eq!(
    SidecarUnavailable::TooLarge.reject_reason(),
    RejectReason::RunTooLarge
  );
  for capacity in [SidecarUnavailable::Busy, SidecarUnavailable::Stopped] {
    assert_eq!(capacity.reject_reason(), RejectReason::AtCapacity);
  }
}

/// The stand-in holder process. The other tests start it through the
/// script in their fixture, which names its folder, its socket and the test
/// process; run without them, as in a full test run, it returns at once.
#[test]
#[ignore = "the stand-in holder process the other tests start"]
fn stand_in_holder() {
  let (Some(dir), Some(endpoint), Some(log), Ok(parent)) = (
    std::env::var_os("STAND_IN_DIR"),
    std::env::var_os("STAND_IN_ENDPOINT"),
    std::env::var_os("FAKE_SIDECAR_LOG"),
    std::env::var("STAND_IN_PARENT"),
  ) else {
    return;
  };
  let log = PathBuf::from(log);
  stand_in::append(&log, &format!("process {}", std::process::id()));
  let root = log.parent().unwrap().to_path_buf();
  let parent = rustix::process::Pid::from_raw(parent.parse().unwrap());
  tokio::runtime::Builder::new_current_thread()
    .enable_all()
    .build()
    .unwrap()
    .block_on(async {
      tokio::spawn(stand_in::serve(
        PathBuf::from(dir),
        PathBuf::from(endpoint),
        log,
      ));
      // The test is over, however it ended, once its folder is removed or its
      // process died and left this one to another parent. A test killed
      // midway asks no stand-in to stop.
      poll(|| !root.exists() || rustix::process::getppid() != parent).await;
      std::process::exit(0);
    });
}

#[test]
fn a_stand_in_exits_once_its_fixture_is_gone() {
  let fixture = Fixture::new();
  with_children(async {
    let sidecar = fixture.sidecar();
    let mut outputs = sidecar.start_run(run_start("wait")).unwrap();
    next(&mut outputs).await;
    let process = fixture.last_process().unwrap();
    fs::remove_dir_all(&fixture.root).unwrap();
    until("the stand-in exited", || !is_running(process)).await;
  });
}

#[test]
fn a_stand_in_exits_once_the_process_that_started_it_is_gone() {
  let fixture = Fixture::new();
  let launcher = fixture.root.join("orphaning");
  fs::write(&launcher, "#!/bin/sh\n\"${0%/*}/stand-in\" \"$@\" &\n").unwrap();
  fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755)).unwrap();
  with_children(async {
    let sidecar = HarnessSidecar::spawn(
      fixture.settings_for(VERSION, SidecarLaunch::program(launcher, Vec::new())),
    );
    let _outputs = sidecar.start_run(run_start("wait")).unwrap();
    until("the stand-in started", || fixture.last_process().is_some()).await;
    let process = fixture.last_process().unwrap();
    until("the orphaned stand-in exited", || !is_running(process)).await;
  });
}

/// A holder process that keeps its socket and answers nothing, until this
/// drops.
pub(crate) struct Frozen(rustix::process::Pid);

impl Frozen {
  pub(crate) fn new(process: rustix::process::Pid) -> Self {
    rustix::process::kill_process(process, rustix::process::Signal::STOP).unwrap();
    Self(process)
  }
}

impl Drop for Frozen {
  fn drop(&mut self) {
    // One that was ended has nothing left to wake.
    let _woken = rustix::process::kill_process(self.0, rustix::process::Signal::CONT);
  }
}

#[test]
fn a_holder_that_does_not_answer_is_ended_as_a_process_and_no_other_process_is() {
  for left_by_an_earlier_app in [false, true] {
    let fixture = Fixture::new();
    // Older than the holder, so an id taken from anywhere else would show.
    let mut bystander = std::process::Command::new("sleep") // kit-allow: a real process that must survive
      .arg("600")
      .spawn()
      .unwrap();
    with_children(async {
      let impatient = || {
        let mut settings = fixture.settings_for(VERSION, fixture.stand_in());
        settings.shutdown_grace = Duration::from_millis(200);
        HarnessSidecar::spawn(settings)
      };
      let mut sidecar = impatient();
      let mut outputs = sidecar.start_run(run_start("wait")).unwrap();
      next(&mut outputs).await;
      let process = fixture.last_process().unwrap();
      if left_by_an_earlier_app {
        drop(sidecar);
        fixture.until_released(VERSION).await;
        sidecar = impatient();
      }
      let _frozen = Frozen::new(process);
      assert_eq!(sidecar.shutdown().await, Shutdown::Ended);
      until("the holder's process ended", || !is_running(process)).await;
      if !left_by_an_earlier_app {
        assert_eq!(next(&mut outputs).await, ended(RunOutcome::Failed));
      }
    });
    assert!(bystander.try_wait().unwrap().is_none(), "it still runs");
    bystander.kill().unwrap();
    bystander.wait().unwrap();
  }
}

/// Whether the process is there, as a signal that does nothing finds it.
pub(crate) fn is_running(process: rustix::process::Pid) -> bool {
  rustix::process::test_kill_process(process).is_ok()
}

/// What the stand-in does, by the started run's model:
/// - `gpt-test`: an event, an approval request, then `completed`;
/// - `wait`: an event, then nothing until it is cancelled;
/// - `interruptible`: `wait`, and an interrupt ends it `interrupted`;
/// - `approve`: an event and an approval request; the decision comes back
///   as a text event, then `completed`;
/// - `needs-login`: an event, then `needs_login`;
/// - `flood`: 300 events at once;
/// - `flood-later`: an event, then 300 more on the first approval;
/// - `crash`: an event, then the process exits without cleaning up;
/// - `background-crash`: an event and a background task count of 2, then
///   the process exits without cleaning up;
/// - `background-wait`: a background task count of 2, then an event, then
///   nothing until it is cancelled;
/// - `session-lost-late`: an event and a completed finish, then the session
///   lost by the process the run kept;
/// - `garbage`: a line that is not JSON.
///
/// A launch with `processGrant` first reports the stand-in's own process id
/// and starts only once it is granted; a probe with one answers only then.
/// A probe answers with `probe-<harness>.json` beside the log when there is
/// one, else `needs_login`.
mod stand_in {
  use super::*;

  struct StandInRun {
    harness: Value,
    model: String,
    last: u32,
    finished: bool,
    kept: Vec<(u32, Value)>,
    /// The model of a run that waits for its process grant.
    waiting: Option<String>,
    /// The process reported for a grant, until the run finishes.
    process: Option<u32>,
  }

  struct Connection {
    id: u64,
    writer: OwnedWriteHalf,
    attached: HashSet<String>,
  }

  struct State {
    dir: PathBuf,
    endpoint: PathBuf,
    log: PathBuf,
    secret: String,
    draining: bool,
    runs: HashMap<String, StandInRun>,
    /// Probes that wait for their process grant.
    probes: HashMap<String, Value>,
    /// Folder restores asked once: the first ask is still "writing" and gets
    /// no answer; the same request asked again is answered `restored`.
    restores: HashSet<String>,
    current: Option<Connection>,
  }

  /// Add a line to the log in one write: holders of several versions share
  /// the log, and a line written in pieces can be split by another's.
  pub(super) fn append(log: &Path, line: &str) {
    let mut file = fs::OpenOptions::new()
      .create(true)
      .append(true)
      .open(log)
      .unwrap();
    file.write_all(format!("{line}\n").as_bytes()).unwrap();
  }

  /// Logs a connection's end, however its task ends.
  struct Closed {
    log: PathBuf,
    version: String,
  }

  impl Drop for Closed {
    fn drop(&mut self) {
      append(&self.log, &format!("disconnected {}", self.version));
    }
  }

  pub(super) async fn serve(dir: PathBuf, endpoint: PathBuf, log: PathBuf) {
    let version = dir.file_name().unwrap().to_string_lossy().into_owned();
    append(&log, &format!("started {version}"));
    let _stale = fs::remove_file(&endpoint);
    let listener = UnixListener::bind(&endpoint).unwrap();
    let secret = format!(
      "{}{}",
      uuid::Uuid::new_v4().simple(),
      uuid::Uuid::new_v4().simple()
    );
    fs::write(dir.join(SECRET_FILE), &secret).unwrap();
    fs::write(
      dir.join(endpoint::ENDPOINT_FILE),
      endpoint.as_os_str().as_encoded_bytes(),
    )
    .unwrap();
    let state = Arc::new(Mutex::new(State {
      dir,
      endpoint,
      log: log.clone(),
      secret,
      draining: false,
      runs: HashMap::new(),
      probes: HashMap::new(),
      restores: HashSet::new(),
      current: None,
    }));
    let mut next_id = 0;
    loop {
      let (stream, _address) = listener.accept().await.unwrap();
      next_id += 1;
      append(&log, &format!("connected {version}"));
      let closed = Closed {
        log: log.clone(),
        version: version.clone(),
      };
      tokio::spawn(connection(
        Arc::clone(&state),
        stream,
        next_id,
        version.clone(),
        closed,
      ));
    }
  }

  async fn connection(
    state: Arc<Mutex<State>>,
    stream: tokio::net::UnixStream,
    id: u64,
    version: String,
    _closed: Closed,
  ) {
    let (read, writer) = stream.into_split();
    let mut writer = Some(writer);
    let mut lines = tokio::io::BufReader::new(read).lines();
    while let Ok(Some(line)) = lines.next_line().await {
      let mut held = state.lock().await;
      append(&held.log, &line);
      let Ok(message) = serde_json::from_str::<Value>(&line) else {
        return;
      };
      if let Some(mut writer) = writer.take() {
        if message["type"] != "hello" || message["secret"] != held.secret.as_str() {
          return;
        }
        let runs: Vec<Value> = held
          .runs
          .iter()
          .map(|(run_id, run)| {
            json!({ "runId": run_id, "harness": run.harness, "lastSeq": run.last })
          })
          .collect();
        let mode = if held.draining { "draining" } else { "serving" };
        let hello = json!({
          "type": "hello",
          "protocol": SIDECAR_PROTOCOL,
          "sidecarVersion": version,
          "mode": mode,
          "runs": runs,
        });
        send(&mut writer, &hello).await.unwrap();
        if let Some(mut previous) = held.current.take() {
          let _closed = previous.writer.shutdown().await;
        }
        let mut connection = Connection {
          id,
          writer,
          attached: HashSet::new(),
        };
        for point in message["resume"].as_array().cloned().unwrap_or_default() {
          resume(&held, &mut connection, &point, "hello").await;
        }
        held.current = Some(connection);
        continue;
      }
      if held.current.as_ref().map(|current| current.id) != Some(id) {
        return;
      }
      command(&mut held, &message).await;
      drop(held);
    }
    let mut held = state.lock().await;
    if held.current.as_ref().map(|current| current.id) == Some(id) {
      held.current = None;
    }
  }

  /// Every message the stand-in sends goes through here, as one line.
  async fn send(writer: &mut OwnedWriteHalf, message: &Value) -> std::io::Result<()> {
    writer.write_all(format!("{message}\n").as_bytes()).await
  }

  async fn write(held: &mut State, message: &Value) {
    if let Some(current) = held.current.as_mut() {
      let _written = send(&mut current.writer, message).await;
    }
  }

  /// A line that is not JSON, which ends the connection for the supervisor.
  async fn write_garbage(held: &mut State) {
    if let Some(current) = held.current.as_mut() {
      let _written = current.writer.write_all(b"not json\n").await;
    }
  }

  async fn resume(
    held: &State,
    connection: &mut Connection,
    point: &Value,
    message_type: &str,
  ) {
    let run_id = point["runId"].as_str().unwrap().to_owned();
    let after = point["afterSeq"].as_u64().unwrap();
    let Some(run) = held.runs.get(&run_id) else {
      let rejected = json!({
        "type": "rejected",
        "reason": "unknown_run",
        "messageType": message_type,
        "runId": run_id,
      });
      let _written = send(&mut connection.writer, &rejected).await;
      return;
    };
    for (seq, message) in &run.kept {
      if u64::from(*seq) > after {
        let _written = send(&mut connection.writer, message).await;
      }
    }
    if let Some(pid) = run.process {
      let process = json!({ "type": "harness.process", "id": run_id, "pid": pid });
      let _written = send(&mut connection.writer, &process).await;
    }
    connection.attached.insert(run_id);
  }

  async fn emit(held: &mut State, run_id: &str, mut message: Value) {
    let State { runs, current, .. } = held;
    let run = runs.get_mut(run_id).unwrap();
    run.last += 1;
    message["seq"] = json!(run.last);
    if message["type"] == "run.finished" {
      run.finished = true;
    }
    if message["type"] == "run.finished" {
      run.process = None;
    }
    if let Some(current) = current
      .as_mut()
      .filter(|current| current.attached.contains(run_id))
    {
      let _written = send(&mut current.writer, &message).await;
    }
    run.kept.push((run.last, message));
  }

  /// A run's end; a completed one names where its turn ended, as a holder's
  /// does.
  fn finished(run_id: &str, outcome: &str, session: Option<&str>) -> Value {
    json!({
      "type": "run.finished",
      "runId": run_id,
      "outcome": outcome,
      "harnessSessionId": session,
      "harnessBoundary": (outcome == "completed").then_some("turn-1"),
      "harnessSessionLost": null,
    })
  }

  fn exit(held: &State) -> ! {
    let _socket = fs::remove_file(&held.endpoint);
    let _secret = fs::remove_file(held.dir.join(SECRET_FILE));
    let _record = fs::remove_file(held.dir.join(endpoint::ENDPOINT_FILE));
    std::process::exit(0);
  }

  /// Run the scenario the run's model names.
  async fn begin(held: &mut State, run_id: &str, model: &str) {
    let event = json!({
      "type": "run.event",
      "runId": run_id,
      "chunk": { "type": "RUN_STARTED", "runId": run_id },
    });
    let request = json!({
      "type": "run.approval_request",
      "runId": run_id,
      "requestId": REQUEST_ID,
      "kind": "command",
      "summary": "Deletes a file",
    });
    match model {
      "garbage" => write_garbage(held).await,
      "wait" | "interruptible" | "flood-later" | "ask" => {
        emit(held, run_id, event).await
      }
      "flood" => {
        for _ in 0..300 {
          emit(held, run_id, event.clone()).await;
        }
      }
      "approve" => {
        emit(held, run_id, event).await;
        emit(held, run_id, request).await;
      }
      "needs-login" => {
        emit(held, run_id, event).await;
        emit(held, run_id, finished(run_id, "needs_login", None)).await;
      }
      "crash" => {
        emit(held, run_id, event).await;
        std::process::exit(3);
      }
      "background-wait" => {
        let count = json!({ "type": "background.tasks", "runId": run_id, "count": 2 });
        write(held, &count).await;
        emit(held, run_id, event).await;
      }
      "background-crash" => {
        emit(held, run_id, event).await;
        let count = json!({ "type": "background.tasks", "runId": run_id, "count": 2 });
        write(held, &count).await;
        std::process::exit(3);
      }
      "session-lost-late" => {
        emit(held, run_id, event).await;
        emit(
          held,
          run_id,
          finished(run_id, "completed", Some("thread-a")),
        )
        .await;
        let lost = json!({
          "type": "run.session_lost",
          "runId": run_id,
          "reason": "session_not_saved",
        });
        write(held, &lost).await;
      }
      _ => {
        emit(held, run_id, event).await;
        emit(held, run_id, request).await;
        emit(
          held,
          run_id,
          finished(run_id, "completed", Some("thread-a")),
        )
        .await;
      }
    }
  }

  async fn probed(held: &mut State, message: &Value) {
    let harness = message["harness"].as_str().unwrap_or_default();
    let configured = held.log.with_file_name(format!("probe-{harness}.json"));
    let outcome = fs::read_to_string(configured)
      .ok()
      .and_then(|text| serde_json::from_str::<Value>(&text).ok())
      .unwrap_or_else(|| json!({ "type": "needs_login", "version": "0.165.0" }));
    let probed = json!({
      "type": "harness.probed",
      "requestId": message["requestId"],
      "harness": harness,
      "outcome": outcome,
    });
    write(held, &probed).await;
  }

  async fn report_process(held: &mut State, id: &str) {
    let process =
      json!({ "type": "harness.process", "id": id, "pid": std::process::id() });
    write(held, &process).await;
  }

  async fn command(held: &mut State, message: &Value) {
    let run_id = message["runId"].as_str().unwrap_or_default().to_owned();
    let grant = message["launch"]["processGrant"] == true;
    match message["type"].as_str().unwrap_or_default() {
      "run.start" => {
        let model = message["model"].as_str().unwrap_or_default().to_owned();
        if matches!(model.as_str(), "refuse-invalid" | "refuse-unnamed") {
          let rejected = json!({
            "type": "rejected",
            "reason": "invalid",
            "messageType": "run.start",
            "runId": (model == "refuse-invalid").then_some(run_id.as_str()),
          });
          write(held, &rejected).await;
          return;
        }
        held.runs.insert(
          run_id.clone(),
          StandInRun {
            harness: message["harness"].clone(),
            model: model.clone(),
            last: 0,
            finished: false,
            kept: Vec::new(),
            waiting: grant.then(|| model.clone()),
            process: grant.then(std::process::id),
          },
        );
        if let Some(current) = held.current.as_mut() {
          current.attached.insert(run_id.clone());
        }
        if grant {
          report_process(held, &run_id).await;
        } else {
          begin(held, &run_id, &model).await;
        }
      }
      "harness.process_granted" => {
        let id = message["id"].as_str().unwrap_or_default().to_owned();
        if let Some(probe) = held.probes.remove(&id) {
          probed(held, &probe).await;
        }
        let waiting = held.runs.get_mut(&id).and_then(|run| run.waiting.take());
        if let Some(model) = waiting {
          begin(held, &id, &model).await;
        }
      }
      "run.approval" => {
        if held
          .runs
          .get(&run_id)
          .is_some_and(|run| !run.finished && run.model == "approve")
        {
          let decided = json!({
            "type": "run.event",
            "runId": run_id,
            "chunk": { "type": "TEXT_MESSAGE_CONTENT", "delta": message["decision"] },
          });
          emit(held, &run_id, decided).await;
          emit(
            held,
            &run_id,
            finished(&run_id, "completed", Some("thread-a")),
          )
          .await;
        }
        if held
          .runs
          .get(&run_id)
          .is_some_and(|run| !run.finished && run.model == "flood-later")
        {
          let event = json!({
            "type": "run.event",
            "runId": run_id,
            "chunk": { "type": "TEXT_MESSAGE_CONTENT", "delta": "more" },
          });
          for _ in 0..300 {
            emit(held, &run_id, event.clone()).await;
          }
        }
      }
      "run.input" => {
        // A running turn takes every message it is steered with.
        if held.runs.get(&run_id).is_some_and(|run| !run.finished) {
          let taken = json!({
            "type": "run.event",
            "runId": run_id,
            "chunk": {
              "type": "CUSTOM",
              "name": "stella.run-input",
              "value": { "inputId": message["inputId"], "status": "accepted" },
            },
          });
          emit(held, &run_id, taken).await;
        }
      }
      "run.answer" => {
        // A run that asked a question goes on with the request it answers.
        if held
          .runs
          .get(&run_id)
          .is_some_and(|run| !run.finished && run.model == "ask")
        {
          let answered = json!({
            "type": "run.event",
            "runId": run_id,
            "chunk": { "type": "TEXT_MESSAGE_CONTENT", "delta": message["requestId"] },
          });
          emit(held, &run_id, answered).await;
          emit(
            held,
            &run_id,
            finished(&run_id, "completed", Some("thread-a")),
          )
          .await;
        }
      }
      "run.interrupt" => {
        if held
          .runs
          .get(&run_id)
          .is_some_and(|run| !run.finished && run.model == "interruptible")
        {
          emit(held, &run_id, finished(&run_id, "interrupted", None)).await;
        }
      }
      "run.cancel" => {
        if held.runs.get(&run_id).is_some_and(|run| !run.finished) {
          emit(held, &run_id, finished(&run_id, "cancelled", None)).await;
        }
      }
      "background.stop" => {
        let count = json!({ "type": "background.tasks", "runId": run_id, "count": 0 });
        write(held, &count).await;
      }
      "folder.restore" => {
        let request_id = message["requestId"].as_str().unwrap_or_default().to_owned();
        if !held.restores.insert(request_id.clone()) {
          let restored = json!({
            "type": "folder.restored",
            "requestId": request_id,
            "outcome": "restored",
          });
          write(held, &restored).await;
        }
      }
      "dictation.cool" => {
        if held.log.with_file_name(COOL_REFUSED).exists() {
          let rejected = json!({
            "type": "rejected",
            "reason": "invalid",
            "messageType": "dictation.cool",
            "runId": null,
          });
          write(held, &rejected).await;
        } else if !held.log.with_file_name(NEVER_COOLED).exists() {
          let cooled = json!({
            "type": "dictation.cooled",
            "requestId": message["requestId"],
          });
          write(held, &cooled).await;
        }
      }
      "dictation.clean_up" => {
        let transcript = &message["request"]["transcript"];
        match transcript.as_str().unwrap_or_default() {
          "stand-in: hold" => {}
          "stand-in: exit" => exit(held),
          "stand-in: refuse" => {
            let rejected = json!({
              "type": "rejected",
              "reason": "invalid",
              "messageType": "dictation.clean_up",
              "runId": null,
            });
            write(held, &rejected).await;
          }
          _ => {
            let cleaned = json!({
              "type": "dictation.cleaned",
              "requestId": message["requestId"],
              "outcome": {
                "type": "cleaned",
                "segments": [{ "type": "text", "text": transcript, "bold": false }],
              },
            });
            write(held, &cleaned).await;
          }
        }
      }
      "harness.probe" => {
        if grant {
          let request_id = message["requestId"].as_str().unwrap_or_default().to_owned();
          held.probes.insert(request_id.clone(), message.clone());
          report_process(held, &request_id).await;
        } else {
          probed(held, message).await;
        }
      }
      "ack" => {
        let through = message["seq"].as_u64().unwrap_or_default();
        if let Some(run) = held.runs.get_mut(&run_id) {
          run.kept.retain(|(seq, _message)| u64::from(*seq) > through);
          if run.finished && run.kept.is_empty() {
            held.runs.remove(&run_id);
          }
        }
        if held.draining && held.runs.is_empty() {
          exit(held);
        }
      }
      "resume" => {
        if let Some(mut current) = held.current.take() {
          resume(held, &mut current, message, "resume").await;
          held.current = Some(current);
        }
      }
      "drain" => {
        held.draining = true;
        if held.runs.is_empty() {
          exit(held);
        }
      }
      "shutdown" => {
        let running: Vec<String> = held
          .runs
          .iter()
          .filter(|(_run_id, run)| !run.finished)
          .map(|(run_id, _run)| run_id.clone())
          .collect();
        for run_id in running {
          emit(held, &run_id, finished(&run_id, "cancelled", None)).await;
        }
        exit(held);
      }
      _ => {}
    }
  }
}
