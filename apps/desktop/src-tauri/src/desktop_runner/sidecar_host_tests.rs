//! The harness host end to end, with nothing of ours mocked: the real runner
//! over a local gateway socket, the real journal, the real supervisor and a
//! real holder process (the supervisor tests' stand-in, which re-executes
//! this test binary). Only the managed CLIs and the ChatGPT connection are
//! fakes, since neither may run here.

use std::{
  path::PathBuf,
  sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
  },
  time::Duration,
};

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use super::harness::{
  Forwarded, HarnessHost, HarnessReports, JournaledRun, RunSink, ServedAccount,
};
use super::journal::{Decision, SharedJournal};
use super::lifecycle::{self, Agents, Computer, Phase, StartedRunner};
use super::lifecycle_tests::on;
use super::quit::QUIT_LIMIT;
use super::sidecar_host::{
  HarnessCredentials, HostSettings, InstallSettled, InstalledHarness, LinkedFolderLook,
  LinkedFolderLooks, LocalHarnesses, SidecarHarnessHost, held_for,
  linked_folder_within, skill_folders_within,
};
use super::state::RunnerState;
use super::tests::{ACCOUNT, Connection, Gateway, Setup};
use crate::feature_gate::AgentAccess;
use crate::harness_sidecar::tests::{Fixture, NEVER_COOLED, is_running};
use crate::harness_sidecar::{
  HarnessLaunchSettings, HarnessSidecar, Shutdown, SkillFolderRef,
};
use crate::local_linked_folders::LinkedFolderRefusal;
use crate::runner_protocol::{
  ApprovalDecision, Harness, HarnessReport, LinkedFolderReport, MissingHarness,
  RejectReason, RunAnswer, RunApproval, RunInput, RunSiteGrants, RunStart,
  RunTokenRefresh,
};

const WAIT: Duration = Duration::from_secs(10);
const VERSION: &str = "0.50.0";
/// A folder the member linked, which the fakes find in their root.
const LINKED_FOLDER_ID: &str = "0192f3a0-6b1c-7d2e-8f30-0000000000d1";
/// A linked folder whose volume is not mounted.
const OFFLINE_FOLDER_ID: &str = "0192f3a0-6b1c-7d2e-8f30-0000000000d2";
/// The approval request id the stand-in holder asks with.
const REQUEST_ID: &str = "6f1c2d1e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
/// A `run.input` id; the stand-in holder's harness takes every input.
const INPUT_ID: &str = "0192f3a0-6b1c-7d2e-8f30-0000000000c3";
/// The stand-in's scenarios, each a model the probe reports.
const MODELS: &[&str] = &[
  "gpt-test",
  "wait",
  "background-wait",
  "interruptible",
  "approve",
  "ask",
  "needs-login",
  "crash",
  "flood-later",
];

/// Codex installed at `VERSION`, optionally on a credential that records
/// every process it authorizes; Claude Code not installed.
struct FakeHarnesses {
  root: PathBuf,
  /// What each read of the credentials finds; a test may change it.
  credentials: Arc<Mutex<Option<HarnessCredentials>>>,
  /// What the host asked to hear when an install ends.
  settled: Arc<Mutex<Option<InstallSettled>>>,
  /// Whether the member linked any folder; a report of them reaches the API
  /// on its own, between the messages other tests wait for.
  folders_linked: bool,
  claude_code: Arc<Mutex<Option<ClaudeRelease>>>,
}

/// An installed Claude Code release.
#[derive(Clone)]
struct ClaudeRelease {
  /// How many hold it in place.
  held: Arc<tokio::sync::watch::Sender<usize>>,
  /// Runs whenever the host looks for it.
  looked_for: Arc<dyn Fn() + Send + Sync>,
  /// Runs whenever the host lets go of it.
  let_go: Arc<dyn Fn() + Send + Sync>,
}

struct LetGo(Arc<dyn Fn() + Send + Sync>);

impl Drop for LetGo {
  fn drop(&mut self) {
    (self.0)();
  }
}

impl LocalHarnesses for FakeHarnesses {
  fn installed(&self, harness: Harness) -> Option<InstalledHarness> {
    if harness == Harness::ClaudeCode {
      let release = self.claude_code.lock().unwrap().clone()?;
      (release.looked_for)();
      release.held.send_modify(|held| *held += 1);
      return Some(InstalledHarness {
        version: "2.1.300".to_owned(),
        executable: self.root.join("harness/claude"),
        config_dir: self.root.join("harness-home/claude"),
        tool_path: Vec::new(),
        lease: Box::new((Held(release.held), LetGo(release.let_go))),
      });
    }
    (harness == Harness::Codex).then(|| InstalledHarness {
      version: VERSION.to_owned(),
      executable: self.root.join("harness/codex"),
      config_dir: self.root.join("harness-home/codex"),
      tool_path: vec![self.root.join("harness/bun/1.4.4/package/bin")],
      lease: Box::new(()),
    })
  }

  fn credentials(&self, harness: Harness) -> BoxFuture<'_, Option<HarnessCredentials>> {
    let credentials = (harness == Harness::Codex)
      .then(|| self.credentials.lock().unwrap().clone())
      .flatten();
    Box::pin(async move { credentials })
  }

  fn on_install_settled(&self, settled: InstallSettled) {
    *self.settled.lock().unwrap() = Some(settled);
  }

  fn skill_folders(&self) -> Vec<SkillFolderRef> {
    vec![SkillFolderRef {
      name: "fixture-skill".to_owned(),
      path: self.root.join("skills/fixture-skill").display().to_string(),
    }]
  }

  fn linked_folder(&self, id: uuid::Uuid) -> Result<PathBuf, LinkedFolderRefusal> {
    match id.to_string().as_str() {
      LINKED_FOLDER_ID => Ok(self.root.join("member/Lease dispute")),
      OFFLINE_FOLDER_ID => Err(LinkedFolderRefusal::Offline),
      _ => Err(LinkedFolderRefusal::Unlinked),
    }
  }

  fn linked_folder_reports(&self) -> Vec<LinkedFolderReport> {
    if !self.folders_linked {
      return Vec::new();
    }
    serde_json::from_value(json!([
      { "id": LINKED_FOLDER_ID, "name": "Lease dispute", "state": "available" },
      { "id": OFFLINE_FOLDER_ID, "name": "Archive", "state": "offline" },
    ]))
    .unwrap()
  }
}

/// Harnesses whose skill folders answer only once `release` fires.
struct HungFolders {
  release: Mutex<std::sync::mpsc::Receiver<()>>,
  /// How many looks at the linked folders began.
  looks: AtomicUsize,
}

impl LocalHarnesses for HungFolders {
  fn installed(&self, _harness: Harness) -> Option<InstalledHarness> {
    None
  }

  fn credentials(
    &self,
    _harness: Harness,
  ) -> BoxFuture<'_, Option<HarnessCredentials>> {
    Box::pin(async { None })
  }

  fn on_install_settled(&self, _settled: InstallSettled) {}

  fn linked_folder(&self, _id: uuid::Uuid) -> Result<PathBuf, LinkedFolderRefusal> {
    let _released = self.release.lock().unwrap().recv();
    Ok(PathBuf::from("/late"))
  }

  fn linked_folder_reports(&self) -> Vec<LinkedFolderReport> {
    self.looks.fetch_add(1, Ordering::SeqCst);
    let _released = self.release.lock().unwrap().recv();
    Vec::new()
  }

  fn skill_folders(&self) -> Vec<SkillFolderRef> {
    let _released = self.release.lock().unwrap().recv();
    vec![SkillFolderRef {
      name: "late".to_owned(),
      path: "/late".to_owned(),
    }]
  }
}

#[test]
fn a_skill_folder_read_that_hangs_leaves_the_run_without_skills_in_time() {
  let (release, released) = std::sync::mpsc::channel();
  let harnesses = Arc::new(HungFolders {
    release: Mutex::new(released),
    looks: AtomicUsize::new(0),
  });

  assert!(skill_folders_within(Duration::from_millis(20), harnesses).is_empty());

  // Lets the stuck reader end.
  release.send(()).unwrap();
}

/// Every process id a credential authorized, and how many grants are held.
struct Grants {
  authorized: Mutex<Vec<u32>>,
  held: Arc<tokio::sync::watch::Sender<usize>>,
}

impl Default for Grants {
  fn default() -> Self {
    Self {
      authorized: Mutex::default(),
      held: Arc::new(tokio::sync::watch::channel(0).0),
    }
  }
}

impl Grants {
  /// Returns once no grant is held, or fails after `WAIT`.
  async fn all_released(&self, what: &str) {
    let mut held = self.held.subscribe();
    // A bool, so the watch borrow drops with the statement.
    let released = matches!(
      tokio::time::timeout(WAIT, held.wait_for(|held| *held == 0)).await,
      Ok(Ok(_))
    );
    assert!(released, "timed out: {what}");
  }
}

struct Held(Arc<tokio::sync::watch::Sender<usize>>);

impl Drop for Held {
  fn drop(&mut self) {
    self.0.send_modify(|held| *held -= 1);
  }
}

fn chatgpt_credentials(grants: &Arc<Grants>) -> HarnessCredentials {
  let grants = Arc::clone(grants);
  HarnessCredentials {
    settings: HarnessLaunchSettings {
      config_overrides: vec!["model_provider=\"openai_chatgpt_plan\"".to_owned()],
      environment: [(
        "STELLA_CODEX_TOKEN_BROKER".to_owned(),
        "/broker/s".to_owned(),
      )]
      .into_iter()
      .collect(),
      removed_environment: vec!["OPENAI_API_KEY".to_owned()],
      client_name: Some("Stella".to_owned()),
      process_grant: true,
    },
    grant: Some(Arc::new(move |pid| {
      grants.authorized.lock().unwrap().push(pid);
      grants.held.send_modify(|held| *held += 1);
      Box::new(Held(Arc::clone(&grants.held))) as Box<dyn Send + Sync>
    })),
  }
}

/// A host on a stand-in holder, and the probe answer it reads.
struct Place {
  fixture: Fixture,
  settled: Arc<Mutex<Option<InstallSettled>>>,
  claude_code: Arc<Mutex<Option<ClaudeRelease>>>,
}

impl Place {
  fn new() -> Self {
    let place = Self {
      fixture: Fixture::new(),
      settled: Arc::default(),
      claude_code: Arc::default(),
    };
    place.probe_answers(&ready());
    place
  }

  /// What the next probe of Codex answers.
  fn probe_answers(&self, outcome: &Value) {
    std::fs::write(
      self.fixture.log().with_file_name("probe-codex.json"),
      outcome.to_string(),
    )
    .unwrap();
  }

  fn host(
    &self,
    credentials: Option<HarnessCredentials>,
    probe_interval: Duration,
  ) -> SidecarHarnessHost {
    self.host_with(credentials, probe_interval, false)
  }

  /// A host that reports a linked folder when `folders_linked`.
  fn host_with(
    &self,
    credentials: Option<HarnessCredentials>,
    probe_interval: Duration,
    folders_linked: bool,
  ) -> SidecarHarnessHost {
    self.build_host(
      Arc::new(Mutex::new(credentials)),
      probe_interval,
      folders_linked,
    )
  }

  /// A host whose credentials are read from `credentials` each time.
  fn host_reading(
    &self,
    credentials: Arc<Mutex<Option<HarnessCredentials>>>,
    probe_interval: Duration,
  ) -> SidecarHarnessHost {
    self.build_host(credentials, probe_interval, false)
  }

  fn build_host(
    &self,
    credentials: Arc<Mutex<Option<HarnessCredentials>>>,
    probe_interval: Duration,
    folders_linked: bool,
  ) -> SidecarHarnessHost {
    SidecarHarnessHost::new(
      HostSettings {
        sidecar: self.fixture.settings_for("1.4.0", self.fixture.stand_in()),
        workspaces: self.workspaces(),
        unreadable: vec![self.fixture.root.join("home/.ssh")],
        probe_interval,
      },
      Arc::new(FakeHarnesses {
        root: self.fixture.root.clone(),
        credentials,
        settled: Arc::clone(&self.settled),
        folders_linked,
        claude_code: Arc::clone(&self.claude_code),
      }),
      Arc::new(SharedJournal::default()),
    )
  }

  /// An install of a managed CLI ends, as the installer reports it.
  fn install_settles(&self) {
    let settled = self
      .settled
      .lock()
      .unwrap()
      .clone()
      .expect("the host watches installs once it serves a runner");
    settled();
  }

  fn holders(&self) -> PathBuf {
    self.fixture.holders()
  }

  fn workspaces(&self) -> PathBuf {
    self.fixture.root.join("runs")
  }

  /// Every message the holder read, of one type.
  fn received(&self, kind: &str) -> Vec<Value> {
    self
      .fixture
      .received()
      .into_iter()
      .filter(|message| message["type"] == kind)
      .collect()
  }

  /// The holder seqs the host acked for a run, in order.
  fn acks(&self, run_id: &str) -> Vec<u64> {
    self
      .received("ack")
      .iter()
      .filter(|ack| ack["runId"] == run_id)
      .map(|ack| ack["seq"].as_u64().unwrap())
      .collect()
  }
}

fn ready() -> Value {
  let models: Vec<Value> = MODELS
    .iter()
    .map(|id| {
      json!({ "id": id, "label": id, "isDefault": false, "reasoningEfforts": ["low", "high"] })
    })
    .collect();
  json!({
    "type": "ready",
    "version": VERSION,
    "capabilities": ["approvals", "interrupt"],
    // This desktop cannot sandbox the harness.
    "approvalModes": ["ask", "auto"],
    "models": models,
  })
}

fn setup(host: &SidecarHarnessHost) -> Setup {
  let mut setup = Setup::new(Arc::new(host.clone()) as Arc<dyn HarnessHost>);
  setup.reports = Arc::new(host.clone()) as Arc<dyn HarnessReports>;
  setup
}

fn run_id() -> String {
  uuid::Uuid::new_v4().to_string()
}

fn run_start(run_id: &str, model: &str) -> Value {
  json!({
    "type": "run.start",
    "runId": run_id,
    "folderId": run_id,
    "harness": "codex",
    "harnessVersion": VERSION,
    "model": model,
    "reasoningEffort": "high",
    "harnessSessionId": null,
    "instructions": "Summarize the matter.",
    "messages": [{"role": "user", "content": "Summarize the matter."}],
    "policy": {
      "network": "open",
      "fs": "workspace",
      "approvals": "auto",
      "browserSiteGrants": ["https://example.com"],
      "agentPermissions": {
        "granted": [{"type": "web_search"}],
        "offered": ["web_search"],
      },
    },
    "mcp": {
      "serverName": "stella",
      "url": "https://api.example.test/mcp",
      "token": "run-token-1",
      "expiresAt": "2026-10-28T13:00:00.000Z",
    },
  })
}

fn codex_state(report: &Value) -> Option<&str> {
  (report["id"] == "codex").then(|| report["state"].as_str().unwrap_or_default())
}

/// Accept a connection, welcome it with `resume`, and wait until the API
/// knows Codex as `state`, from `hello` or a later `harness.status`.
async fn connect(gateway: &Gateway, resume: &[(&str, u32)], state: &str) -> Connection {
  let mut connection = gateway.accept().await;
  let hello = connection.hello().await;
  connection.welcome(resume).await;
  let known = hello["harnesses"]
    .as_array()
    .unwrap()
    .iter()
    .any(|report| codex_state(report) == Some(state));
  if !known {
    status(&mut connection, state).await;
  }
  connection
}

/// The first `harness.status` that reports Codex as `state`. Reports of
/// other states, left over from an earlier probe, are skipped; the whole
/// wait is bounded by `WAIT`, and any other message fails the test.
async fn status(connection: &mut Connection, state: &str) -> Value {
  let mut last = Value::Null;
  let found = tokio::time::timeout(WAIT, async {
    loop {
      let status = connection.receive_type("harness.status").await;
      if codex_state(&status["harness"]) == Some(state) {
        return status;
      }
      last = status;
    }
  })
  .await;
  found.unwrap_or_else(|_| {
    panic!("Codex never reported {state} within {WAIT:?}; last {last}")
  })
}

/// The run's messages up to and including its `run.finished`.
async fn until_finished(connection: &mut Connection) -> Vec<Value> {
  let mut messages = Vec::new();
  loop {
    let message = connection.receive().await;
    let finished = message["type"] == "run.finished";
    messages.push(message);
    if finished {
      return messages;
    }
  }
}

fn seqs(messages: &[Value]) -> Vec<u64> {
  messages
    .iter()
    .filter_map(|message| message["seq"].as_u64())
    .collect()
}

/// Wait for `condition` over the host's own state, woken by each change the
/// host reports to tests.
async fn host_shows(
  host: &SidecarHarnessHost,
  what: &str,
  condition: impl Fn() -> bool,
) {
  let mut observed = host.observed();
  let shown = tokio::time::timeout(WAIT, async {
    while !condition() {
      observed.changed().await.unwrap();
    }
  })
  .await;
  assert!(shown.is_ok(), "timed out: {what}");
}

/// Wait until Claude Code is reported and the holder has read every end sent
/// for that report: what it reads of a dictation from then on, the test sent.
async fn claude_code_settled(host: &SidecarHarnessHost) {
  host_shows(host, "Claude Code is reported", || {
    host.claude_code_report().is_some()
  })
  .await;
  // Answered after everything sent before it was read.
  host.cool_dictation_and_wait(WAIT).await;
}

/// Wait for a condition the stand-in holder process makes true: it signals
/// only through the files it writes, so its progress is polled.
async fn until(what: &str, condition: impl Fn() -> bool) {
  let deadline = tokio::time::Instant::now() + WAIT; // kit-allow: waits on another process
  while !condition() {
    assert!(tokio::time::Instant::now() < deadline, "timed out: {what}"); // kit-allow: waits on another process
    tokio::time::sleep(Duration::from_millis(20)).await; // kit-allow: polls another process
  }
}

/// A test body on its own runtime, holding the child-process guard.
fn run(body: impl std::future::Future<Output = ()>) {
  let _children = crate::test_child_processes::exclusive();
  tokio::runtime::Builder::new_multi_thread()
    .enable_all()
    .build()
    .unwrap()
    .block_on(body);
}

/// Stop every holder the fixture's host started.
fn stop_holders(place: &Place) {
  tokio::runtime::Builder::new_current_thread()
    .enable_all()
    .build()
    .unwrap()
    .block_on(async {
      let settings = place
        .fixture
        .settings_for("1.4.0", place.fixture.stand_in());
      assert_eq!(
        HarnessSidecar::spawn(settings).shutdown().await,
        Shutdown::Ended
      );
    });
}

#[test]
fn a_run_streams_through_the_runner_in_its_own_order_and_acks_the_holder_once_journaled()
 {
  let place = Place::new();
  let id = run_id();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    connection.send(run_start(&id, "gpt-test")).await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.accepted", "runId": id})
    );
    let messages = until_finished(&mut connection).await;
    assert_eq!(seqs(&messages), vec![1, 2, 3]);
    assert_eq!(messages[0]["chunk"]["type"], "RUN_STARTED");
    assert_eq!(messages[1]["type"], "run.approval_request");
    assert_eq!(messages[1]["requestId"], REQUEST_ID);
    assert_eq!(messages[2]["outcome"], "completed");
    assert_eq!(messages[2]["harnessSessionId"], "thread-a");
    until("the holder was acked through its last seq", || {
      place.acks(&id).last() == Some(&3)
    })
    .await;
    // The next turn of the chat works in the same folder.
    assert!(place.workspaces().join(&id).is_dir());
    runner.stop().await;
  });
  stop_holders(&place);
  let start = place.received("run.start").remove(0);
  assert_eq!(start["runId"], id.as_str());
  assert_eq!(start["threadId"], id.as_str());
  assert_eq!(
    start["executable"],
    place.fixture.root.join("harness/codex").to_str().unwrap()
  );
  assert_eq!(
    start["configDir"],
    place
      .fixture
      .root
      .join("harness-home/codex")
      .to_str()
      .unwrap()
  );
  assert_eq!(
    start["workspaceDir"],
    place.workspaces().join(&id).to_str().unwrap()
  );
  // The chat's own cache, beside its folder, never one other chats share.
  let cache = place.workspaces().join(format!("{id}.cache"));
  assert_eq!(start["cacheDir"], cache.to_str().unwrap());
  assert!(cache.is_dir());
  // No chat's folder or cache is readable but for the run's own, which
  // the harness re-opens; the app's own paths follow.
  assert_eq!(
    start["unreadablePaths"],
    json!([
      place.workspaces().to_str().unwrap(),
      place.fixture.root.join("home/.ssh").to_str().unwrap(),
    ])
  );
  let chats = std::path::Path::new(start["unreadablePaths"][0].as_str().unwrap());
  assert!(place.workspaces().join(&id).starts_with(chats));
  assert!(cache.starts_with(chats));
  assert_eq!(
    start["toolPath"],
    json!([place
      .fixture
      .root
      .join("harness/bun/1.4.4/package/bin")
      .to_str()
      .unwrap()])
  );
  assert_eq!(
    start["skillFolders"],
    json!([{
      "name": "fixture-skill",
      "path": place.fixture.root.join("skills/fixture-skill").to_str().unwrap(),
    }])
  );
  assert_eq!(
    start["policy"],
    json!({
      "network": "open",
      "fs": "workspace",
      "approvals": "auto",
      "browserSiteGrants": ["https://example.com"],
      "agentPermissions": {
        "granted": [{"type": "web_search"}],
        "offered": ["web_search"],
      },
    })
  );
  assert_eq!(start["reasoningEffort"], "high");
  assert_eq!(start["launch"]["processGrant"], false);
}

#[test]
fn the_linked_folders_reach_the_api_by_name_and_state_only() {
  let place = Place::new();
  run(async {
    let host = place.host_with(None, Duration::from_secs(3600), true);
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let _connection = connect(&gateway, &[], "ready").await;
    host_shows(&host, "the host looked at the linked folders", || {
      host.linked_folders().len() == 2
    })
    .await;
    assert_eq!(
      serde_json::to_value(host.linked_folders()).unwrap(),
      json!([
        { "id": LINKED_FOLDER_ID, "name": "Lease dispute", "state": "available" },
        { "id": OFFLINE_FOLDER_ID, "name": "Archive", "state": "offline" },
      ])
    );
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn a_linked_folder_that_hangs_counts_as_offline_in_time() {
  let (release, released) = std::sync::mpsc::channel();
  let harnesses = Arc::new(HungFolders {
    release: Mutex::new(released),
    looks: AtomicUsize::new(0),
  });

  assert_eq!(
    linked_folder_within(Duration::from_millis(20), harnesses, uuid::Uuid::new_v4()),
    Err(LinkedFolderRefusal::Offline)
  );

  release.send(()).unwrap();
}

#[test]
fn a_look_at_the_linked_folders_that_hangs_is_the_only_one_until_it_ends() {
  let (release, released) = std::sync::mpsc::channel();
  let hung = Arc::new(HungFolders {
    release: Mutex::new(released),
    looks: AtomicUsize::new(0),
  });
  let harnesses: Arc<dyn LocalHarnesses> = Arc::<HungFolders>::clone(&hung);
  run(async move {
    let mut looks = LinkedFolderLooks::default();
    let budget = Duration::from_millis(20);

    assert_eq!(
      looks.look(&harnesses, budget).await,
      LinkedFolderLook::Pending
    );
    // The next beat waits on the same look instead of starting another.
    assert_eq!(
      looks.look(&harnesses, budget).await,
      LinkedFolderLook::Pending
    );
    assert_eq!(
      looks.look(&harnesses, budget).await,
      LinkedFolderLook::Pending
    );

    release.send(()).unwrap();
    assert_eq!(
      looks.look(&harnesses, WAIT).await,
      LinkedFolderLook::LateReports(Vec::new())
    );
    assert_eq!(hung.looks.load(Ordering::SeqCst), 1);

    // With none in flight, the next look is a new one.
    release.send(()).unwrap();
    assert_eq!(
      looks.look(&harnesses, WAIT).await,
      LinkedFolderLook::Reports(Vec::new())
    );
    assert_eq!(hung.looks.load(Ordering::SeqCst), 2);
  });
}

/// Every entry under `dir` by relative path, with each file's bytes.
fn tree_of(
  dir: &std::path::Path,
) -> std::collections::BTreeMap<PathBuf, Option<Vec<u8>>> {
  let mut tree = std::collections::BTreeMap::new();
  let mut pending = vec![dir.to_path_buf()];
  while let Some(at) = pending.pop() {
    for entry in std::fs::read_dir(&at).unwrap().flatten() {
      let path = entry.path();
      let relative = path.strip_prefix(dir).unwrap().to_path_buf();
      if entry.file_type().unwrap().is_dir() {
        tree.insert(relative, None);
        pending.push(path);
      } else {
        tree.insert(relative, Some(std::fs::read(&path).unwrap()));
      }
    }
  }
  tree
}

#[test]
fn a_run_in_a_linked_folder_works_there_and_keeps_its_cache_and_step_outputs_beside_the_chat_folder()
 {
  let place = Place::new();
  let id = run_id();
  // The member's own folder, with their work in it.
  let member = place.fixture.root.join("member");
  let linked = member.join("Lease dispute");
  std::fs::create_dir_all(linked.join("drafts")).unwrap();
  std::fs::write(linked.join("drafts/lease.md"), "The first draft.\n").unwrap();
  let before = tree_of(&member);
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    let mut start = run_start(&id, "gpt-test");
    start["linkedFolderId"] = json!(LINKED_FOLDER_ID);
    connection.send(start).await;
    assert_eq!(
      connection.receive().await,
      json!({"type": "run.accepted", "runId": id})
    );
    let messages = until_finished(&mut connection).await;
    assert_eq!(messages.last().unwrap()["outcome"], "completed");
    runner.stop().await;
  });
  stop_holders(&place);
  let start = place.received("run.start").remove(0);
  assert_eq!(start["workspaceDir"], linked.to_str().unwrap());
  let cache = place.workspaces().join(format!("{id}.cache"));
  assert_eq!(start["cacheDir"], cache.to_str().unwrap());
  assert!(cache.is_dir());
  // The run's step outputs are spooled in stella's runs folder, where the
  // app drains what a run hands over, and nothing is written in or beside
  // the member's.
  let store = place.workspaces().join(format!("{id}.step-outputs"));
  assert_eq!(start["stepOutputDir"], store.to_str().unwrap());
  assert_eq!(tree_of(&member), before);
}

#[test]
fn runs_the_harness_cannot_take_are_refused_before_the_holder_sees_them() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_millis(100));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    let mut older = run_start(&run_id(), "gpt-test");
    older["harnessVersion"] = json!("0.49.0");
    let mut claude = run_start(&run_id(), "gpt-test");
    claude["harness"] = json!("claude-code");
    let mut unsandboxed = run_start(&run_id(), "gpt-test");
    unsandboxed["policy"]["approvals"] = json!("full_auto");
    let mut offline = run_start(&run_id(), "gpt-test");
    offline["linkedFolderId"] = json!(OFFLINE_FOLDER_ID);
    let mut unlinked = run_start(&run_id(), "gpt-test");
    unlinked["linkedFolderId"] = json!(run_id());
    let mut unoffered_effort = run_start(&run_id(), "gpt-test");
    unoffered_effort["reasoningEffort"] = json!("max");
    // This harness reports no `fork`: resuming the whole session instead
    // would hand it turns the chat no longer holds.
    let mut fork = run_start(&run_id(), "gpt-test");
    fork["harnessSessionId"] = json!("thread-old");
    fork["harnessForkBoundary"] = json!("019a5e1c-7f3d-7c2a-9b4e-2f6d8a1c3e5b");
    let mut sessionless_fork = run_start(&run_id(), "gpt-test");
    sessionless_fork["harnessForkBoundary"] =
      json!("019a5e1c-7f3d-7c2a-9b4e-2f6d8a1c3e5b");
    // A lost session names none, so one that names a session is no run.
    let mut lost_with_session = run_start(&run_id(), "gpt-test");
    lost_with_session["harnessSessionId"] = json!("thread-old");
    lost_with_session["harnessSessionLost"] = json!("session_not_saved");
    // This harness reports no `network_policy`: a limited network is never
    // handed to it.
    let mut closed = run_start(&run_id(), "gpt-test");
    closed["policy"]["network"] = json!("closed");
    let mut allowlist = run_start(&run_id(), "gpt-test");
    allowlist["policy"]["network"] = json!("allowlist");
    allowlist["policy"]["allowedDomains"] = json!(["registry.npmjs.org"]);
    let mut ask = run_start(&run_id(), "gpt-test");
    ask["policy"]["network"] = json!("ask");
    ask["policy"]["allowedDomains"] = json!([]);
    ask["policy"]["approvals"] = json!("ask");
    // At auto the harness's own review could approve a host, so an ask
    // network never runs there, whatever the harness reports.
    let mut ask_at_auto = ask.clone();
    ask_at_auto["runId"] = json!(run_id());
    ask_at_auto["policy"]["approvals"] = json!("auto");
    let cases = [
      (closed, "network_policy_unsupported"),
      (allowlist, "network_policy_unsupported"),
      (ask, "network_policy_unsupported"),
      (ask_at_auto, "policy_unsupported"),
      (run_start(&run_id(), "gpt-unknown"), "model_unavailable"),
      (unoffered_effort, "model_unavailable"),
      (older, "harness_version_unavailable"),
      (claude, "harness_not_installed"),
      (unsandboxed, "policy_unsupported"),
      (offline, "folder_offline"),
      (unlinked, "folder_unlinked"),
      (fork, "harness_unsupported"),
      (sessionless_fork, "unknown_run"),
      (lost_with_session, "unknown_run"),
    ];
    for (start, reason) in cases {
      connection.send(start.clone()).await;
      assert_eq!(
        connection.receive().await,
        json!({"type": "run.rejected", "runId": start["runId"], "reason": reason})
      );
    }
    for (outcome, state, reason) in [
      (
        json!({ "type": "needs_login", "version": VERSION }),
        "needs_login",
        "harness_needs_login",
      ),
      (
        json!({ "type": "limit_until", "version": VERSION, "resetsAt": "2026-10-28T14:00:00Z" }),
        "limit_until",
        "harness_limited",
      ),
      (
        json!({ "type": "unsupported", "version": VERSION, "recommendedVersion": null }),
        "unsupported",
        "harness_unsupported",
      ),
      (
        json!({ "type": "failed", "reason": "harness_unavailable", "message": "exited" }),
        "unavailable",
        "harness_unavailable",
      ),
    ] {
      place.probe_answers(&outcome);
      // A later probe changes the report, and the API hears of it before
      // the run arrives.
      status(&mut connection, state).await;
      let start = run_start(&run_id(), "gpt-test");
      connection.send(start.clone()).await;
      assert_eq!(
        connection.receive().await,
        json!({"type": "run.rejected", "runId": start["runId"], "reason": reason})
      );
    }
    runner.stop().await;
  });
  stop_holders(&place);
  assert!(place.received("run.start").is_empty());
}

#[test]
fn approvals_answers_interrupts_and_cancels_reach_the_harness_and_its_end_comes_back() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;

    let approved = run_id();
    connection.send(run_start(&approved, "approve")).await;
    connection.receive_type("run.accepted").await;
    connection.receive_type("run.event").await;
    let request = connection.receive_type("run.approval_request").await;
    connection
      .send(json!({
        "type": "run.approval",
        "runId": approved,
        "requestId": request["requestId"],
        "decision": "approve_for_session",
      }))
      .await;
    let rest = until_finished(&mut connection).await;
    assert_eq!(rest[0]["chunk"]["delta"], "approve_for_session");
    assert_eq!(rest[1]["outcome"], "completed");
    assert_eq!(seqs(&rest), vec![3, 4]);

    // A question's answers reach the holder, which goes on with the run.
    let asked = run_id();
    let request_id = "0192f3a0-6b1c-7d2e-8f30-0000000000d2";
    connection.send(run_start(&asked, "ask")).await;
    connection.receive_type("run.accepted").await;
    connection.receive_type("run.event").await;
    connection
      .send(json!({
        "type": "run.answer",
        "runId": asked,
        "requestId": request_id,
        "answers": {"tone": ["Formal"]},
      }))
      .await;
    let rest = until_finished(&mut connection).await;
    assert_eq!(rest[0]["chunk"]["delta"], request_id);
    assert_eq!(rest[1]["outcome"], "completed");

    for (model, command, outcome) in [
      ("interruptible", "run.interrupt", "interrupted"),
      ("wait", "run.cancel", "cancelled"),
    ] {
      let id = run_id();
      connection.send(run_start(&id, model)).await;
      connection.receive_type("run.accepted").await;
      connection.receive_type("run.event").await;
      connection.send(json!({"type": command, "runId": id})).await;
      let finished = connection.receive_type("run.finished").await;
      assert_eq!(finished["outcome"], outcome);
      assert_eq!(finished["seq"], 2);
    }
    runner.stop().await;
  });
  let answers = place.received("run.answer");
  assert_eq!(answers.len(), 1);
  assert_eq!(
    answers[0]["requestId"],
    "0192f3a0-6b1c-7d2e-8f30-0000000000d2"
  );
  assert_eq!(answers[0]["answers"], json!({"tone": ["Formal"]}));
  stop_holders(&place);
}

#[test]
fn a_holder_that_dies_ends_its_runs_failed_and_input_reaches_the_holder() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;

    let waiting = run_id();
    connection.send(run_start(&waiting, "wait")).await;
    connection.receive_type("run.accepted").await;
    connection.receive_type("run.event").await;
    connection
      .send(json!({
        "type": "run.input",
        "runId": waiting,
        "inputId": INPUT_ID,
        "message": {"role": "user", "content": "And the appeal?"},
      }))
      .await;
    // The holder answers on the run's stream whether its harness took it.
    let answered = connection.receive_type("run.event").await;
    assert_eq!(answered["seq"], 2);
    assert_eq!(answered["chunk"]["type"], "CUSTOM");
    assert_eq!(answered["chunk"]["name"], "stella.run-input");
    assert_eq!(
      answered["chunk"]["value"],
      json!({"inputId": INPUT_ID, "status": "accepted"})
    );

    let crashed = run_id();
    connection.send(run_start(&crashed, "crash")).await;
    connection.receive_type("run.accepted").await;
    // Both runs end failed: the one that crashed the holder, and the one
    // it held. Neither end came from the holder, so no ack names it.
    let mut ends = Vec::new();
    while ends.len() < 2 {
      let message = connection.receive().await;
      if message["type"] == "run.finished" {
        ends.push((
          message["runId"].as_str().unwrap().to_owned(),
          message["seq"].clone(),
          message["outcome"].clone(),
        ));
      }
    }
    ends.sort_by(|left, right| left.0.cmp(&right.0));
    let mut expected = vec![
      (waiting.clone(), json!(3), json!("failed")),
      (crashed.clone(), json!(2), json!("failed")),
    ];
    expected.sort_by(|left, right| left.0.cmp(&right.0));
    assert_eq!(ends, expected);
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn a_changed_probe_reaches_the_api_and_a_run_that_needs_a_login_probes_again() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    let probes = place.received("harness.probe").len();
    place.probe_answers(&json!({ "type": "needs_login", "version": VERSION }));
    let id = run_id();
    connection.send(run_start(&id, "needs-login")).await;
    connection.receive_type("run.accepted").await;
    let messages = until_finished(&mut connection).await;
    assert_eq!(messages.last().unwrap()["outcome"], "needs_login");
    let changed = status(&mut connection, "needs_login").await;
    assert_eq!(changed["harness"]["version"], VERSION);
    assert!(place.received("harness.probe").len() > probes);
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn an_install_that_ends_is_probed_and_reported_without_waiting_for_the_interval() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    // The CLI now answers differently, as an update would make it.
    place.probe_answers(&json!({ "type": "needs_login", "version": VERSION }));
    place.install_settles();
    let changed = status(&mut connection, "needs_login").await;
    assert_eq!(changed["harness"]["version"], VERSION);
    runner.stop().await;
  });
  stop_holders(&place);
}

/// A process can still warm up once its release was let go, as after a cleanup
/// that was skipped meanwhile, so the holder hears of every end.
#[test]
fn ending_the_waiting_claude_code_reaches_the_holder_without_a_held_release() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let _connection = connect(&gateway, &[], "ready").await;
    claude_code_settled(&host).await;
    for _end in 0..2 {
      let before = place.received("dictation.cool").len();
      host.cool_dictation();
      until("the holder is told to end it", || {
        place.received("dictation.cool").len() > before
      })
      .await;
    }
    runner.stop().await;
  });
  stop_holders(&place);
}

/// When the waiting Claude Code is ended, next to a start of one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ended {
  Before,
  /// While it is checked whether one is wanted, after what it checks was read.
  InTheCheck,
  /// After the check, before the start is sent.
  AfterTheCheck,
  AfterTheStart,
}

/// Ending it decides over a start that was checked before: the start is not
/// sent, or the end follows it. Either way nothing holds the release.
#[test]
fn a_claude_code_ended_while_one_starts_does_not_wait() {
  const IDLE: Duration = Duration::from_secs(300);
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let _connection = connect(&gateway, &[], "ready").await;
    claude_code_settled(&host).await;

    for ended in [
      Ended::Before,
      Ended::InTheCheck,
      Ended::AfterTheCheck,
      Ended::AfterTheStart,
    ] {
      let held = Arc::new(tokio::sync::watch::channel(0).0);
      let ending = host.clone();
      *place.claude_code.lock().unwrap() = Some(ClaudeRelease {
        held: Arc::clone(&held),
        looked_for: Arc::new(move || {
          if ended == Ended::AfterTheCheck {
            ending.cool_dictation();
          }
        }),
        let_go: Arc::new(|| {}),
      });
      let sent = || {
        place
          .fixture
          .received()
          .iter()
          .filter_map(|message| match message["type"].as_str() {
            Some("dictation.warm") => Some("warm"),
            Some("dictation.cool") => Some("cool"),
            _ => None,
          })
          .collect::<Vec<_>>()
      };
      let before = sent().len();

      if ended == Ended::Before {
        host.cool_dictation();
      }
      host.warm_dictation(IDLE, || {
        if ended == Ended::InTheCheck {
          host.cool_dictation();
        }
        Some("account-a".to_owned())
      });
      if ended == Ended::AfterTheStart {
        host.cool_dictation();
      }

      let (expected, holds): (&[&str], usize) = match ended {
        Ended::Before => (&["cool", "warm"], 1),
        Ended::InTheCheck | Ended::AfterTheCheck => (&["cool"], 0),
        Ended::AfterTheStart => (&["warm", "cool"], 0),
      };
      assert_eq!(*held.borrow(), holds, "{ended:?}");
      // Answered after everything sent before it was read.
      *place.claude_code.lock().unwrap() = None;
      host.cool_dictation_and_wait(WAIT).await;
      assert_eq!(sent()[before..sent().len() - 1], *expected, "{ended:?}");
      assert_eq!(*held.borrow(), 0, "{ended:?}");
    }
    runner.stop().await;
  });
  stop_holders(&place);
}

/// A process that could not be told to end still runs from its release.
#[test]
fn a_claude_code_that_could_not_be_told_to_end_keeps_its_release() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let held = Arc::new(tokio::sync::watch::channel(0).0);
    *place.claude_code.lock().unwrap() = Some(ClaudeRelease {
      held: Arc::clone(&held),
      looked_for: Arc::new(|| {}),
      let_go: Arc::new(|| {}),
    });
    let (sidecar, supervisor) = HarnessSidecar::stalled(1);
    host.connect_to(sidecar);
    host.warm_dictation(Duration::from_secs(300), || Some("account-a".to_owned()));
    assert_eq!(*held.borrow(), 1);

    host.cool_dictation_and_wait(WAIT).await;
    assert_eq!(*held.borrow(), 1, "the start still fills the queue");

    drop(supervisor);
    host.cool_dictation();
    assert_eq!(*held.borrow(), 0, "nothing runs without a supervisor");
  });
}

/// Whoever reads that Claude Code can be used starts one for it, so the end an
/// earlier report asks for must be on its way before that report can be read.
#[test]
fn a_report_that_ends_the_waiting_claude_code_is_shown_only_after_the_end_was_sent() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let held = Arc::new(tokio::sync::watch::channel(0).0);
    let readable_at_the_end = Arc::new(Mutex::new(Vec::new()));
    let (ending, noted) = (host.clone(), Arc::clone(&readable_at_the_end));
    *place.claude_code.lock().unwrap() = Some(ClaudeRelease {
      held: Arc::clone(&held),
      looked_for: Arc::new(|| {}),
      let_go: Arc::new(move || {
        noted.lock().unwrap().push(ending.reports_can_be_read());
      }),
    });
    // Room for the start and the end.
    let (sidecar, _supervisor) = HarnessSidecar::stalled(2);
    host.connect_to(sidecar);
    host.warm_dictation(Duration::from_secs(300), || Some("account-a".to_owned()));
    assert_eq!(*held.borrow(), 1);

    host.store_report(
      Harness::ClaudeCode,
      HarnessReport::NotInstalled(MissingHarness {
        id: Harness::ClaudeCode,
      }),
    );
    assert_eq!(*held.borrow(), 0, "the process was told to end");
    assert_eq!(*readable_at_the_end.lock().unwrap(), [false]);
    assert!(host.claude_code_report().is_some());
  });
}

/// A removal goes on without an answer, and not before it was given time.
#[test]
fn the_exit_of_the_waiting_claude_code_is_waited_for_only_so_long() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let _connection = connect(&gateway, &[], "ready").await;
    claude_code_settled(&host).await;
    let before = place.received("dictation.cool").len();
    std::fs::write(place.fixture.root.join(NEVER_COOLED), "").unwrap();
    tokio::select! {
      biased;
      () = host.cool_dictation_and_wait(WAIT) => {
        panic!("the wait ended without an answer");
      }
      () = until("the holder is told to end it", || {
        place.received("dictation.cool").len() > before
      }) => {}
    }
    let waited = host.cool_dictation_and_wait(Duration::from_millis(50));
    tokio::time::timeout(WAIT, waited)
      .await
      .expect("the wait is bounded");
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn a_ready_harness_stays_ready_through_one_failed_probe_and_the_next_decides() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let _connection = connect(&gateway, &[], "ready").await;
    let failed = json!({
      "type": "failed",
      "reason": "harness_unavailable",
      "message": "the CLI did not answer in time",
    });
    place.probe_answers(&failed);
    let probes = place.received("harness.probe").len();
    place.install_settles();
    until("the failed probe", || {
      place.received("harness.probe").len() > probes
    })
    .await;
    // One failed probe keeps the harness ready.
    host_shows(&host, "the probe's outcome", || {
      host.kept_through_failure(Harness::Codex)
    })
    .await;
    assert!(matches!(
      host.reports().iter().find(|report| codex_report(report)),
      Some(HarnessReport::Ready(_))
    ));
    // The next failed probe decides.
    place.install_settles();
    host_shows(&host, "the second failed probe", || {
      matches!(
        host.reports().iter().find(|report| codex_report(report)),
        Some(HarnessReport::Unavailable(_))
      )
    })
    .await;
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn a_ready_report_kept_through_a_failed_probe_starts_runs_with_the_fresh_credentials() {
  let place = Place::new();
  let grants = Arc::new(Grants::default());
  let credentials = Arc::new(Mutex::new(Some(chatgpt_credentials(&grants))));
  let id = run_id();
  run(async {
    let host = place.host_reading(Arc::clone(&credentials), Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    // A sign-in since the last probe: the credentials changed.
    credentials
      .lock()
      .unwrap()
      .as_mut()
      .unwrap()
      .settings
      .environment
      .insert(
        "STELLA_CODEX_TOKEN_BROKER".to_owned(),
        "/broker/signed-in-again".to_owned(),
      );
    place.probe_answers(&json!({
      "type": "failed",
      "reason": "harness_unavailable",
      "message": "the CLI did not answer in time",
    }));
    place.install_settles();
    host_shows(&host, "the probe's outcome", || {
      host.kept_through_failure(Harness::Codex)
    })
    .await;
    connection.send(run_start(&id, "gpt-test")).await;
    connection.receive_type("run.accepted").await;
    until_finished(&mut connection).await;
    runner.stop().await;
  });
  stop_holders(&place);
  let start = place.received("run.start").remove(0);
  assert_eq!(
    start["launch"]["environment"],
    json!({ "STELLA_CODEX_TOKEN_BROKER": "/broker/signed-in-again" })
  );
}

fn codex_report(report: &HarnessReport) -> bool {
  serde_json::to_value(report).is_ok_and(|value| value["id"] == "codex")
}

#[test]
fn a_harness_process_runs_only_once_its_credential_authorized_it() {
  let place = Place::new();
  let grants = Arc::new(Grants::default());
  let id = run_id();
  run(async {
    let host = place.host(
      Some(chatgpt_credentials(&grants)),
      Duration::from_secs(3600),
    );
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    // The probe's process was authorized before it answered.
    assert_eq!(grants.authorized.lock().unwrap().len(), 1);
    connection.send(run_start(&id, "gpt-test")).await;
    connection.receive_type("run.accepted").await;
    let messages = until_finished(&mut connection).await;
    assert_eq!(seqs(&messages), vec![1, 2, 3]);
    assert_eq!(grants.authorized.lock().unwrap().len(), 2);
    grants.all_released("the run's grant was released").await;
    runner.stop().await;
  });
  stop_holders(&place);
  let start = place.received("run.start").remove(0);
  assert_eq!(start["launch"]["processGrant"], true);
  assert_eq!(start["launch"]["clientName"], "Stella");
  assert_eq!(
    start["launch"]["configOverrides"],
    json!(["model_provider=\"openai_chatgpt_plan\""])
  );
  assert_eq!(
    start["launch"]["environment"],
    json!({ "STELLA_CODEX_TOKEN_BROKER": "/broker/s" })
  );
  let granted: Vec<Value> = place.received("harness.process_granted");
  assert_eq!(granted.len(), 2);
  assert_eq!(granted[1]["id"], id.as_str());
  // Both reports named the stand-in holder's own process.
  let authorized = grants.authorized.lock().unwrap().clone();
  assert_eq!(authorized[0], authorized[1]);
}

#[test]
fn a_burst_during_a_runner_outage_is_journaled_whole_and_resent() {
  let place = Place::new();
  let id = run_id();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    connection.send(run_start(&id, "flood-later")).await;
    connection.receive_type("run.accepted").await;
    assert_eq!(connection.receive_type("run.event").await["seq"], 1);
    until("the holder was acked for the event", || {
      place.acks(&id) == vec![1]
    })
    .await;
    runner.stop().await;

    // With no runner and no socket, the harness produces a burst.
    host
      .approval(RunApproval {
        run_id: id.clone(),
        request_id: REQUEST_ID.to_owned(),
        decision: ApprovalDecision::Approve,
      })
      .unwrap();
    // What the stand-in sends on the approval.
    let flooded: u64 = 300;
    until(
      "the journal took every output and the holder was acked for it",
      || place.acks(&id).last() == Some(&(flooded + 1)),
    )
    .await;
    // Each ack follows the journal: it never names a position the journal
    // does not hold yet.
    let journaled = setup.journal.get(&id).unwrap();
    assert_eq!(u64::from(journaled.last_seq()), flooded + 1);
    assert_eq!(u64::from(journaled.source_seq()), flooded + 1);
    let acks = place.acks(&id);
    assert!(acks.windows(2).all(|pair| pair[0] < pair[1]), "{acks:?}");

    let runner = setup.start(&gateway);
    let mut connection = gateway.accept().await;
    let hello = connection.hello().await;
    assert_eq!(
      hello["activeRuns"],
      json!([{"runId": id, "lastSeq": flooded + 1}])
    );
    connection.welcome(&[(id.as_str(), 1)]).await;
    let mut seqs = Vec::new();
    while seqs.len() < usize::try_from(flooded).unwrap() {
      let message = connection.receive().await;
      if message["type"] == "run.event" {
        assert_eq!(message["chunk"]["delta"], "more");
        seqs.push(message["seq"].as_u64().unwrap());
      }
    }
    assert_eq!(seqs, (2..=flooded + 1).collect::<Vec<_>>());
    connection
      .send(json!({"type": "run.cancel", "runId": id}))
      .await;
    let finished = connection.receive_type("run.finished").await;
    assert_eq!(finished["seq"], flooded + 2);
    assert_eq!(finished["outcome"], "cancelled");
    runner.stop().await;
  });
  stop_holders(&place);
  // Only the API's cancel reached the holder: the outage cancelled nothing.
  let cancels = place
    .received("run.cancel")
    .into_iter()
    .filter(|cancel| cancel["runId"] == id.as_str())
    .count();
  assert_eq!(cancels, 1);
}

/// The first app: start a run and see its first event journaled, then go
/// (the runtime and every task on it end, as when the process exits). The
/// journal stays in `journal_dir`.
fn first_app(
  place: &Place,
  journal_dir: &std::path::Path,
  id: &str,
  credentials: Option<HarnessCredentials>,
) {
  run(async {
    let host = place.host(credentials, Duration::from_secs(3600));
    let mut setup = setup(&host);
    let own = std::mem::replace(&mut setup.journal_dir, journal_dir.to_path_buf());
    let _unused = std::fs::remove_dir_all(own);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    connection.send(run_start(id, "wait")).await;
    connection.receive_type("run.accepted").await;
    let event = connection.receive_type("run.event").await;
    assert_eq!(event["seq"], 1);
    until("the holder was acked for the event", || {
      place.acks(id) == vec![1]
    })
    .await;
    runner.stop().await;
    // The journal outlives this app; the test removes it at the end.
    setup.journal_dir = place.fixture.root.join("no-journal");
  });
}

/// A journal folder the test removes at its end.
fn journal_dir(place: &Place) -> PathBuf {
  place.fixture.root.join("journal")
}

#[test]
fn a_restarted_app_resumes_a_held_run_after_its_journal_without_a_repeat_or_a_gap() {
  let place = Place::new();
  let grants = Arc::new(Grants::default());
  let id = run_id();
  let journal = journal_dir(&place);
  first_app(&place, &journal, &id, Some(chatgpt_credentials(&grants)));
  let granted_for_run = || {
    place
      .received("harness.process_granted")
      .iter()
      .filter(|granted| granted["id"] == id.as_str())
      .count()
  };
  assert_eq!(granted_for_run(), 1);
  let run_process = *grants.authorized.lock().unwrap().last().unwrap();
  // A restarted app has a broker of its own that trusts nothing the first
  // one authorized: it must authorize the kept run's process itself.
  let restarted = Arc::new(Grants::default());
  run(async {
    let host = place.host(
      Some(chatgpt_credentials(&restarted)),
      Duration::from_secs(3600),
    );
    let mut setup = setup(&host);
    let own = std::mem::replace(&mut setup.journal_dir, journal.clone());
    let _unused = std::fs::remove_dir_all(own);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = gateway.accept().await;
    let hello = connection.hello().await;
    assert_eq!(hello["activeRuns"], json!([{"runId": id, "lastSeq": 1}]));
    connection.welcome(&[(id.as_str(), 1)]).await;
    // The resumed holder reports the run's process again, and the new app
    // authorizes it.
    until("the resumed run's process was authorized again", || {
      granted_for_run() == 2
    })
    .await;
    assert_eq!(
      restarted.authorized.lock().unwrap().last(),
      Some(&run_process),
      "the restarted app's own credential authorized the run's process"
    );
    assert!(*restarted.held.borrow() >= 1);
    connection
      .send(json!({"type": "run.cancel", "runId": id}))
      .await;
    let mut messages = Vec::new();
    loop {
      let message = connection.receive().await;
      if message["type"] == "harness.status" {
        continue;
      }
      let finished = message["type"] == "run.finished";
      messages.push(message);
      if finished {
        break;
      }
    }
    assert_eq!(seqs(&messages), vec![2]);
    assert_eq!(messages[0]["outcome"], "cancelled");
    until("the holder was acked through the end", || {
      place.acks(&id) == vec![1, 2]
    })
    .await;
    restarted
      .all_released("the resumed run's grant was released")
      .await;
    runner.stop().await;
  });
  stop_holders(&place);
  let resumes = place.received("resume");
  assert_eq!(resumes.len(), 1);
  assert_eq!(resumes[0]["afterSeq"], 1);
  assert_eq!(
    place.fixture.starts(),
    1,
    "the second app started no holder"
  );
}

#[test]
fn a_restarted_app_ends_a_journaled_run_the_holder_no_longer_has_as_failed() {
  let place = Place::new();
  let id = run_id();
  let journal = journal_dir(&place);
  first_app(&place, &journal, &id, None);
  // The holder goes away with its runs while no app runs.
  stop_holders(&place);
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let mut setup = setup(&host);
    let own = std::mem::replace(&mut setup.journal_dir, journal.clone());
    let _unused = std::fs::remove_dir_all(own);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = gateway.accept().await;
    connection.hello().await;
    connection.welcome(&[(id.as_str(), 1)]).await;
    let finished = loop {
      let message = connection.receive().await;
      if message["type"] == "run.finished" {
        break message;
      }
    };
    assert_eq!(finished["seq"], 2);
    assert_eq!(finished["outcome"], "failed");
    runner.stop().await;
  });
  stop_holders(&place);
}

#[test]
fn a_restore_asked_again_by_a_new_socket_while_it_runs_ends_restored_on_that_socket() {
  let place = Place::new();
  run(async {
    let host = place.host(None, Duration::from_secs(3600));
    let setup = setup(&host);
    let gateway = Gateway::bind().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    let restore_id = run_id();
    let restore = json!({
      "type": "folder.restore",
      "restoreId": restore_id,
      "folderId": run_id(),
      "runId": run_id(),
    });
    connection.send(restore.clone()).await;
    until("the holder was asked to restore", || {
      place.received("folder.restore").len() == 1
    })
    .await;

    // The socket drops while the holder still writes the folder; the API
    // sends the same restore on the next socket. It is the restore already
    // going, not another one: no refusal, and the holder is not asked again.
    runner.stop().await;
    let runner = setup.start(&gateway);
    let mut connection = connect(&gateway, &[], "ready").await;
    connection.send(restore).await;
    host_shows(&host, "the host was handed the resend", || {
      host.restores_asked() == 2
    })
    .await;
    assert_eq!(place.received("folder.restore").len(), 1);

    // The holder's link drops too; the supervisor asks it again by the same
    // request, and its answer goes out on the socket that is up now.
    let _intruder = place.fixture.replace_holder_connection("1.4.0");
    let answered = loop {
      let message = connection.receive().await;
      if message["type"] == "folder.restored" {
        break message;
      }
    };
    assert_eq!(
      answered,
      json!({"type": "folder.restored", "restoreId": restore_id, "outcome": "restored"})
    );
    runner.stop().await;
  });
  stop_holders(&place);
  let asked = place.received("folder.restore");
  assert_eq!(asked.len(), 2);
  assert_eq!(asked[0]["requestId"], asked[1]["requestId"]);
}

/// The computer of one app, on a real host, runner and holder, for the owner
/// under test. Its member's account decision is the test's to change.
struct Desk {
  host: SidecarHarnessHost,
  setup: Mutex<Setup>,
  gateway: Arc<Gateway>,
  holder_root: PathBuf,
  access: Mutex<AgentAccess>,
  state: Mutex<Option<tokio::sync::watch::Receiver<RunnerState>>>,
}

impl Computer for Arc<Desk> {
  fn access(&self) -> AgentAccess {
    self.access.lock().unwrap().clone()
  }

  fn left_for(&self) -> Option<String> {
    held_for(&self.holder_root)
  }

  fn start(&self, account: &str) -> StartedRunner {
    self.host.open();
    let started = {
      let mut setup = self.setup.lock().unwrap();
      account.clone_into(&mut setup.account);
      setup.start(&self.gateway)
    };
    *self.state.lock().unwrap() = Some(started.state);
    StartedRunner {
      stop: started.stop,
      task: started.task,
    }
  }

  fn end(&self) -> BoxFuture<'_, Shutdown> {
    Box::pin(self.host.end())
  }

  fn telling(&self) -> bool {
    let journal = Arc::clone(&self.setup.lock().unwrap().journal);
    let state = self.state.lock().unwrap();
    state
      .as_ref()
      .is_some_and(|state| lifecycle::telling(&state.borrow(), &journal))
  }

  fn decided(&self, _on: bool) {}
}

/// An app whose agents follow [`Desk::access`].
struct App {
  desk: Arc<Desk>,
  gateway: Arc<Gateway>,
  agents: Arc<Agents>,
  owner: tokio::task::JoinHandle<()>,
}

impl App {
  async fn open(place: &Place) -> Self {
    Self::open_waiting(place, lifecycle::TOLD_LIMIT).await
  }

  /// An app whose endings wait `told_within` for the API.
  async fn open_waiting(place: &Place, told_within: Duration) -> Self {
    let host = place.host(None, Duration::from_secs(3600));
    let mut setup = setup(&host);
    let own = std::mem::replace(&mut setup.journal_dir, journal_dir(place));
    let _unused = std::fs::remove_dir_all(own);
    let gateway = Arc::new(Gateway::bind().await);
    let desk = Arc::new(Desk {
      host,
      setup: Mutex::new(setup),
      gateway: Arc::clone(&gateway),
      holder_root: place.holders(),
      access: Mutex::new(AgentAccess::NotKnown),
      state: Mutex::new(None),
    });
    let agents = Arc::new(Agents::default());
    let orders = agents.orders.subscribe();
    let owned = (Arc::clone(&desk), Arc::clone(&agents));
    let owner = tokio::spawn(async move {
      lifecycle::follow(&owned.0, orders, &owned.1.phase, told_within).await;
    });
    Self {
      desk,
      gateway,
      agents,
      owner,
    }
  }

  fn decide(&self, access: AgentAccess) {
    *self.desk.access.lock().unwrap() = access;
    self.agents.decided();
  }

  async fn shows(&self, wanted: Phase) {
    let mut phases = self.agents.phase.subscribe();
    let shown = tokio::time::timeout(WAIT, phases.wait_for(|phase| *phase == wanted));
    assert!(matches!(shown.await, Ok(Ok(_))), "timed out: {wanted:?}");
  }

  /// Turn the agents on for [`ACCOUNT`] and start a run that never ends by
  /// itself.
  async fn at_work(&self, place: &Place, id: &str, model: &str) -> Connection {
    self.decide(on(ACCOUNT));
    let mut connection = connect(&self.gateway, &[], "ready").await;
    start_working(place, &mut connection, id, model).await;
    connection
  }

  /// The app goes as it does for an update or in a crash: the journal stays
  /// for the next app, and so does what is at work.
  async fn go(self, place: &Place) {
    let Self { desk, owner, .. } = self;
    owner.abort();
    until("the runner stopped", || {
      let state = desk.state.lock().unwrap();
      state
        .as_ref()
        .is_none_or(|state| *state.borrow() == RunnerState::Off)
    })
    .await;
    desk.setup.lock().unwrap().journal_dir = place.fixture.root.join("no-journal");
  }
}

/// Start a run and see its first event journaled.
async fn start_working(
  place: &Place,
  connection: &mut Connection,
  id: &str,
  model: &str,
) {
  connection.send(run_start(id, model)).await;
  until_type(connection, "run.event").await;
  until("the holder was acked for the event", || {
    place.acks(id) == vec![1]
  })
  .await;
}

/// The next message of type `kind`; reports and background counts arrive in
/// between whenever they change.
async fn until_type(connection: &mut Connection, kind: &str) -> Value {
  loop {
    let message = connection.receive().await;
    if message["type"] == kind {
      return message;
    }
    assert_ne!(
      message["type"], "run.rejected",
      "unexpected run.rejected while waiting for {kind}: {message}"
    );
  }
}

/// An app that left a run at work when it went; the holder that runs it.
fn gone_app(place: &Place, id: &str) -> rustix::process::Pid {
  gone_app_with(place, id, None)
}

/// The same with `another` run beside the first.
fn gone_app_with(
  place: &Place,
  id: &str,
  another: Option<&str>,
) -> rustix::process::Pid {
  run(async {
    let app = App::open(place).await;
    let mut connection = app.at_work(place, id, "wait").await;
    if let Some(another) = another {
      start_working(place, &mut connection, another, "wait").await;
    }
    app.go(place).await;
  });
  place.fixture.last_process().unwrap()
}

#[test]
fn agents_turned_off_end_every_run_and_the_api_hears_how_before_the_socket_closes() {
  let place = Place::new();
  run(async {
    let app = App::open(&place).await;
    let mut processes = Vec::new();
    // Off, and on again for the same account: a holder of its own each time.
    for model in ["wait", "background-wait"] {
      let id = run_id();
      let mut connection = app.at_work(&place, &id, model).await;
      let holder = place.fixture.last_process().unwrap();
      assert!(!processes.contains(&holder), "a new start is a new holder");
      assert_eq!(held_for(&place.holders()).as_deref(), Some(ACCOUNT));

      app.decide(AgentAccess::Off);
      let finished = until_type(&mut connection, "run.finished").await;
      assert_eq!(
        (finished["runId"].as_str(), finished["outcome"].as_str()),
        (Some(id.as_str()), Some("cancelled"))
      );
      // The runner waits for this before it goes.
      connection
        .send(json!({"type": "ack", "runId": id, "seq": finished["seq"]}))
        .await;
      connection.closed().await;
      app.shows(Phase::Off).await;
      until("the holder exited", || !is_running(holder)).await;
      assert_eq!(held_for(&place.holders()), None);
      processes.push(holder);
    }
    app.go(&place).await;
  });
}

#[test]
fn an_app_that_starts_with_the_agents_off_ends_what_an_earlier_one_left() {
  let place = Place::new();
  let id = run_id();
  let holder = gone_app(&place, &id);
  run(async {
    let app = App::open(&place).await;
    // Until the decision is read, nothing says the agents are off.
    app.decide(AgentAccess::NotKnown);
    place.fixture.until_released("1.4.0").await;
    assert!(is_running(holder), "the app before left the run at work");
    assert!(place.received("shutdown").is_empty());

    app.decide(AgentAccess::Off);
    until("the earlier app's holder exited", || !is_running(holder)).await;
    assert_eq!(place.fixture.starts(), 1, "nothing was started to end it");
    app.go(&place).await;
  });
}

#[test]
fn a_member_who_quits_with_an_agent_at_work_leaves_none_behind() {
  let place = Place::new();
  run(async {
    let app = App::open(&place).await;
    let id = run_id();
    let mut connection = app.at_work(&place, &id, "wait").await;
    let holder = place.fixture.last_process().unwrap();
    assert_eq!(app.desk.setup.lock().unwrap().journal.at_work(), 1);

    let told = async {
      let finished = until_type(&mut connection, "run.finished").await;
      assert_eq!(finished["outcome"], "cancelled");
      connection
        .send(json!({"type": "ack", "runId": id, "seq": finished["seq"]}))
        .await;
      connection.closed().await;
    };
    let (ended, ()) = tokio::join!(app.agents.end_to_quit(QUIT_LIMIT), told);
    assert_eq!(ended, Shutdown::Ended);
    until("the holder exited", || !is_running(holder)).await;
    assert_eq!(held_for(&place.holders()), None);
    app.go(&place).await;
  });
}

/// "Restart the computer" is what stella says when it cannot end an agent, so
/// no app start after one may bring the agent back.
#[test]
fn after_the_computer_restarted_an_app_brings_no_ended_agent_back() {
  let place = Place::new();
  let id = run_id();
  let holder = gone_app(&place, &id);
  run(async {
    // Every process is gone; what the holder and the app wrote is still there.
    rustix::process::kill_process(holder, rustix::process::Signal::KILL).unwrap();
    until("the holder is gone", || !is_running(holder)).await;
    assert_eq!(held_for(&place.holders()).as_deref(), Some(ACCOUNT));

    let app = App::open(&place).await;
    app.decide(AgentAccess::Off);
    until("the owner found nothing left", || {
      held_for(&place.holders()).is_none()
    })
    .await;
    app.shows(Phase::Off).await;
    assert_eq!(
      place.fixture.starts(),
      1,
      "an app that is off starts nothing"
    );

    // Turned on later, it takes new runs and does not repeat the old one.
    app.decide(on(ACCOUNT));
    let mut connection = app.gateway.accept().await;
    let hello = connection.hello().await;
    assert_eq!(hello["activeRuns"][0]["runId"], id.as_str());
    connection.welcome(&[(id.as_str(), 1)]).await;
    let finished = until_type(&mut connection, "run.finished").await;
    assert_eq!(finished["outcome"], "failed");
    assert_eq!(place.received("run.start").len(), 1, "the run started once");
    app.go(&place).await;
  });
}

#[test]
fn another_account_starts_only_once_the_first_ones_agents_ended() {
  let place = Place::new();
  let id = run_id();
  let holder = gone_app(&place, &id);
  run(async {
    let app = App::open(&place).await;
    // Linked again to the same account: the run goes on.
    app.decide(on(ACCOUNT));
    let mut connection = app.gateway.accept().await;
    connection.hello().await;
    connection.welcome(&[(id.as_str(), 1)]).await;
    assert!(is_running(holder));

    app.decide(on("another-account"));
    let finished = until_type(&mut connection, "run.finished").await;
    assert_eq!(finished["outcome"], "cancelled");
    connection
      .send(json!({"type": "ack", "runId": id, "seq": finished["seq"]}))
      .await;
    connection.closed().await;
    let mut connection = app.gateway.accept().await;
    until("the first account's holder exited", || !is_running(holder)).await;
    // The other account's journal knows nothing of the first one's run.
    assert_eq!(connection.hello().await["activeRuns"], json!([]));
    assert_eq!(
      held_for(&place.holders()).as_deref(),
      Some("another-account")
    );
    app.decide(AgentAccess::Off);
    until("the other account's holder ended too", || {
      held_for(&place.holders()).is_none()
    })
    .await;
    app.go(&place).await;
  });
}

/// What ends the agents while the runner is on its way to `Connected`.
#[derive(Debug, Clone, Copy)]
enum EndedBy {
  AnotherAccount,
  TurnedOff,
  Quit,
}

/// Where the runner stands when the ending starts.
#[derive(Debug, Clone, Copy)]
enum HeldBack {
  /// Before the welcome, which then names one of the two runs held.
  Welcome,
  /// Amid the resume.
  Resume,
}

/// Longer than any computer takes for the steps below, so none of them
/// depends on how fast it is.
const PATIENT: Duration = Duration::from_secs(120);

/// The host, holding the runner where it stops the run `held`: amid the resume,
/// when that run is one the API dropped.
struct HoldingHost {
  host: SidecarHarnessHost,
  held: String,
  reached: tokio::sync::watch::Sender<bool>,
  goes_on: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl HarnessHost for HoldingHost {
  fn cancel(&self, run_id: &str) -> Forwarded {
    if run_id != self.held {
      return self.host.cancel(run_id);
    }
    self.reached.send_replace(true);
    tokio::task::block_in_place(|| self.goes_on.lock().unwrap().recv_timeout(PATIENT))
      .unwrap();
    Ok(())
  }

  fn sidecar_version(&self) -> String {
    self.host.sidecar_version()
  }

  fn start(&self, start: RunStart, sink: RunSink) -> Result<(), RejectReason> {
    self.host.start(start, sink)
  }

  fn input(&self, input: RunInput) -> Forwarded {
    self.host.input(input)
  }

  fn approval(&self, approval: RunApproval) -> Forwarded {
    self.host.approval(approval)
  }

  fn answer(&self, answer: RunAnswer) -> Forwarded {
    self.host.answer(answer)
  }

  fn site_grants(&self, grants: RunSiteGrants) -> Forwarded {
    self.host.site_grants(grants)
  }

  fn interrupt(&self, run_id: &str) -> Forwarded {
    self.host.interrupt(run_id)
  }

  fn token(&self, refresh: RunTokenRefresh) -> Forwarded {
    self.host.token(refresh)
  }

  fn connecting(&self, account: ServedAccount<'_>) {
    self.host.connecting(account);
  }

  fn reattach(&self, runs: Vec<JournaledRun>) {
    self.host.reattach(runs);
  }
}

/// An app that went on with the runs an earlier one left, and ends them while
/// the runner is `held_back`: the API still hears how the one it keeps ended.
fn the_api_hears_the_end(held_back: HeldBack, ended_by: EndedBy) {
  let place = Place::new();
  let id = run_id();
  let dropped = run_id();
  let holder = match held_back {
    HeldBack::Welcome => gone_app_with(&place, &id, Some(&dropped)),
    HeldBack::Resume => gone_app(&place, &id),
  };
  run(async {
    let app = App::open_waiting(&place, PATIENT).await;
    let (go_on, goes_on) = std::sync::mpsc::channel();
    let (reached, mut amid_resume) = tokio::sync::watch::channel(false);
    let journal = {
      let mut setup = app.desk.setup.lock().unwrap();
      setup.timing.welcome_timeout = PATIENT;
      if matches!(held_back, HeldBack::Resume) {
        setup.host = Arc::new(HoldingHost {
          host: app.desk.host.clone(),
          held: dropped.clone(),
          reached,
          goes_on: Mutex::new(goes_on),
        });
      }
      Arc::clone(&setup.journal)
    };
    app.decide(on(ACCOUNT));
    let mut connection = app.gateway.accept().await;
    connection.hello().await;
    if matches!(held_back, HeldBack::Resume) {
      journal
        .insert(dropped.clone(), Decision::Accepted, 0)
        .unwrap();
      connection.welcome(&[(id.as_str(), 1)]).await;
      tokio::time::timeout(WAIT, amid_resume.wait_for(|reached| *reached))
        .await
        .expect("the runner resumes")
        .unwrap();
    }

    let quit = {
      let agents = Arc::clone(&app.agents);
      match ended_by {
        EndedBy::AnotherAccount => {
          app.decide(on("another-account"));
          None
        }
        EndedBy::TurnedOff => {
          app.decide(AgentAccess::Off);
          None
        }
        EndedBy::Quit => {
          Some(tokio::spawn(
            async move { agents.end_to_quit(PATIENT).await },
          ))
        }
      }
    };
    until("every run's end is journaled", || {
      let ended = |id: &str| journal.get(id).is_some_and(|record| record.finished());
      ended(&id) && (matches!(held_back, HeldBack::Resume) || ended(&dropped))
    })
    .await;
    assert!(app.desk.telling(), "the ending waits for the API");
    assert_eq!(app.desk.setup.lock().unwrap().account, ACCOUNT);

    match held_back {
      HeldBack::Welcome => connection.welcome(&[(id.as_str(), 1)]).await,
      HeldBack::Resume => go_on.send(()).unwrap(),
    }
    let finished = until_type(&mut connection, "run.finished").await;
    assert_eq!(
      (finished["runId"].as_str(), finished["outcome"].as_str()),
      (Some(id.as_str()), Some("cancelled"))
    );
    connection
      .send(json!({"type": "ack", "runId": id, "seq": finished["seq"]}))
      .await;
    assert_eq!(connection.closed().await, Some(1000));
    until("the holder exited", || !is_running(holder)).await;

    if let Some(quit) = quit {
      assert_eq!(quit.await.unwrap(), Shutdown::Ended);
    }
    if matches!(ended_by, EndedBy::AnotherAccount) {
      let mut connection = app.gateway.accept().await;
      // Nothing of the first account's journal is sent under this one.
      assert_eq!(connection.hello().await["activeRuns"], json!([]));
      app.decide(AgentAccess::Off);
    }
    app.shows(Phase::Off).await;
    app.go(&place).await;
  });
}

#[test]
fn an_ending_before_the_welcome_still_tells_the_api_how_each_run_ended() {
  for ended_by in [EndedBy::AnotherAccount, EndedBy::TurnedOff, EndedBy::Quit] {
    the_api_hears_the_end(HeldBack::Welcome, ended_by);
  }
}

#[test]
fn an_ending_during_the_resume_still_tells_the_api_how_each_run_ended() {
  for ended_by in [EndedBy::AnotherAccount, EndedBy::TurnedOff, EndedBy::Quit] {
    the_api_hears_the_end(HeldBack::Resume, ended_by);
  }
}

#[tokio::test(start_paused = true)]
async fn background_work_holds_sleep_once_per_run_until_zero_expiry_or_disconnect() {
  use super::journal::{AccountReports, Journal, JournalBacking};
  use super::lifecycle_tests::go_by;
  use super::sidecar_host::{BACKGROUND_HOLD_LIMIT, relay_background};
  use crate::harness_sidecar::{BackgroundTasks, KeptReport};
  use crate::keep_awake::{KeepAwake, NoSystemInTests};
  use tokio::sync::mpsc;

  let awake = KeepAwake::new(Box::new(NoSystemInTests), Default::default());
  let journal = Arc::new(SharedJournal::default());
  journal.replace(ACCOUNT.to_owned(), Journal::open(JournalBacking::Memory, 0));
  let (live, mut sent) = mpsc::unbounded_channel();
  journal.set_live(live);
  let account = AccountReports::new(ACCOUNT.to_owned(), journal);
  let (holder, reports) = mpsc::unbounded_channel();
  let relay = tokio::spawn(relay_background(account, reports, Arc::clone(&awake)));
  let report = |run_id: &str, count| {
    holder
      .send(KeptReport::Background(BackgroundTasks {
        run_id: run_id.to_owned(),
        count,
      }))
      .unwrap();
  };
  for (id, count, holds) in [
    ("first", 2, 1),
    ("first", 1, 1),
    ("second", 1, 2),
    ("second", 0, 1),
    ("second", 0, 1),
  ] {
    report(id, count);
    sent.recv().await.unwrap();
    assert_eq!(awake.holds(), holds);
  }
  go_by(BACKGROUND_HOLD_LIMIT / 2).await;
  report("first", 1);
  report("third", 1);
  sent.recv().await.unwrap();
  sent.recv().await.unwrap();
  assert_eq!(awake.holds(), 2);
  // Replaying the first count did not prolong it. The third is still live.
  go_by(BACKGROUND_HOLD_LIMIT / 2 + Duration::from_secs(1)).await;
  assert_eq!(awake.holds(), 1);
  drop(holder);
  relay.await.unwrap();
  assert_eq!(awake.holds(), 0);
}
