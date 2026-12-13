//! Connected desktop presence with an independent, paced wall-clock task.

use std::future::Future;
use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::http_client::{DesktopHttpClient, HttpClientOptions};

const WAKE_CHECK_TICK: Duration = Duration::from_secs(30);

/// Counts the wakes this loop has seen. Other owners that act on a wake (the
/// runner socket reconnects) subscribe here instead of detecting one again.
fn wake_sender() -> &'static tokio::sync::watch::Sender<u64> {
  static WAKES: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();
  WAKES.get_or_init(|| tokio::sync::watch::channel(0).0)
}

pub(crate) fn subscribe_wakes() -> tokio::sync::watch::Receiver<u64> {
  wake_sender().subscribe()
}

pub(crate) fn start(handle: AppHandle) {
  tauri::async_runtime::spawn(run_loop(
    unix_seconds(),
    move || {
      let handle = handle.clone();
      async move { report(&handle).await }
    },
    || async {
      tokio::time::sleep(WAKE_CHECK_TICK).await;
      unix_seconds()
    },
    || wake_sender().send_modify(|wakes| *wakes = wakes.wrapping_add(1)),
  ));
}

fn unix_seconds() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .unwrap_or_default()
    .as_secs()
}

/// `woke` runs on every wake the loop sees, before that tick's report.
pub(super) async fn run_loop<Report, ReportFuture, Tick, TickFuture, Woke>(
  mut now: u64,
  mut report: Report,
  mut tick: Tick,
  mut woke: Woke,
) where
  Report: FnMut() -> ReportFuture,
  ReportFuture: Future<Output = ()>,
  Tick: FnMut() -> TickFuture,
  TickFuture: Future<Output = u64>,
  Woke: FnMut(),
{
  let mut schedule = Schedule::default();
  loop {
    let observed = schedule.observe(now, WAKE_CHECK_TICK);
    if observed.woke {
      woke();
    }
    if observed.due {
      report().await;
    }
    now = tick().await;
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
  report_interval_seconds: u64,
}

fn interval_seconds() -> u64 {
  serde_json::from_str::<Policy>(include_str!(
    "../../../../packages/api-contract/src/desktop-presence-policy.json"
  ))
  .expect("the committed desktop presence policy must be valid")
  .report_interval_seconds
}

#[derive(Default)]
struct Schedule {
  last_attempt: Option<u64>,
  last_tick: Option<u64>,
}

struct Observed {
  /// The wall clock moved more than two ticks since the last one: the
  /// computer slept in between.
  woke: bool,
  /// A presence report is due.
  due: bool,
}

impl Schedule {
  fn observe(&mut self, now: u64, tick: Duration) -> Observed {
    let woke = self
      .last_tick
      .is_some_and(|last| now >= last && now - last > tick.as_secs() * 2);
    self.last_tick = Some(now);
    if !woke
      && self
        .last_attempt
        .is_some_and(|last| now >= last && now - last < interval_seconds())
    {
      return Observed { woke, due: false };
    }
    // Pace attempts rather than successes so an unavailable server cannot
    // turn every wake tick into a retry.
    self.last_attempt = Some(now);
    Observed { woke, due: true }
  }

  #[cfg(test)]
  fn take_due(&mut self, now: u64, tick: Duration) -> bool {
    self.observe(now, tick).due
  }
}

fn read_desktop_id(path: &Path) -> std::io::Result<Option<Uuid>> {
  match std::fs::read(path) {
    Ok(value) => Ok(
      std::str::from_utf8(&value)
        .ok()
        .and_then(|value| Uuid::parse_str(value.trim()).ok()),
    ),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(error) => Err(error),
  }
}

fn load_desktop_id(path: &Path) -> std::io::Result<Uuid> {
  load_desktop_id_with(path, |_| {})
}

/// The installation id presence reports; the runner socket names it too.
pub(crate) fn desktop_id() -> std::io::Result<Uuid> {
  let root = crate::app_data::system_data_dir().ok_or_else(|| {
    std::io::Error::new(std::io::ErrorKind::NotFound, "no data directory")
  })?;
  load_desktop_id(&desktop_id_path(&root))
}

fn desktop_id_path(root: &Path) -> std::path::PathBuf {
  root
    .join(crate::config::APP_DATA_DIR_NAME)
    .join("desktop-presence-id")
}

fn load_desktop_id_with(
  path: &Path,
  before_publish: impl FnOnce(&Path),
) -> std::io::Result<Uuid> {
  if let Some(id) = read_desktop_id(path)? {
    return Ok(id);
  }
  let parent = path.parent().expect("desktop presence data directory");
  crate::local_store::create_private_dir(parent)?;
  let id = Uuid::new_v4();
  let staged = parent.join(format!(".desktop-presence-id-{id}.tmp"));
  let mut file =
    crate::local_store::open_private(crate::local_store::OpenMode::CreateNew, &staged)?;
  let result = (|| {
    file.write_all(id.to_string().as_bytes())?;
    file.sync_all()?;
    // Close before publication so Windows can rename and remove the temporary file.
    drop(file);
    before_publish(&staged);
    match crate::local_store::link_private(&staged, path) {
      Ok(()) => Ok(id),
      Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
        // Lock a stable sibling, not the inode replaced by the repair's rename.
        // Never remove the lock file: all concurrent repairs must lock the same inode.
        let repair_lock = crate::local_store::open_private(
          crate::local_store::OpenMode::Lock,
          &path.with_extension("lock"),
        )?;
        repair_lock.lock()?;
        if let Some(winner) = read_desktop_id(path)? {
          return Ok(winner);
        }
        crate::local_store::rename_private(&staged, path)?;
        Ok(id)
      }
      Err(error) => Err(error),
    }
  })();
  if let Err(error) = std::fs::remove_file(&staged)
    && error.kind() != std::io::ErrorKind::NotFound
  {
    tracing::warn!(%error, "desktop presence temporary identity cleanup failed");
  }
  result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
  desktop_id: String,
  version: &'a str,
  protocol: u32,
  /// The computer's name, so its owner can tell linked computers apart.
  #[serde(skip_serializing_if = "Option::is_none")]
  device_name: Option<&'a str>,
}

/// The contract's bound (`DESKTOP_DEVICE_NAME_MAX_LENGTH`), in UTF-16 units
/// as the API counts them.
const DEVICE_NAME_MAX_UTF16: usize = 64;

/// A name the contract accepts: control characters dropped, trimmed and cut
/// to the bound on a character boundary; none when nothing is left.
fn sanitize_device_name(raw: &str) -> Option<String> {
  let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
  let mut name = String::new();
  let mut units = 0;
  for c in cleaned.trim().chars() {
    units += c.len_utf16();
    if units > DEVICE_NAME_MAX_UTF16 {
      break;
    }
    name.push(c);
  }
  let name = name.trim_end().to_owned();
  (!name.is_empty()).then_some(name)
}

/// The name the operating system shows for this computer: macOS's Computer
/// Name (System Settings > General > Sharing), Windows' computer name.
#[cfg_attr(
  not(target_os = "macos"),
  allow(
    clippy::unused_async,
    reason = "only macOS asks a process for the name"
  )
)]
async fn device_name() -> Option<String> {
  #[cfg(target_os = "macos")]
  {
    let output = tokio::time::timeout(
      Duration::from_secs(2),
      tokio::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
      return None;
    }
    sanitize_device_name(&String::from_utf8_lossy(&output.stdout))
  }
  #[cfg(target_os = "windows")]
  {
    sanitize_device_name(&std::env::var("COMPUTERNAME").ok()?)
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    None
  }
}

/// The server's answer to a report: the newest release it read from the
/// updater's own feed, if it could.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportAnswer {
  latest_version: Option<String>,
}

fn request(
  client: &DesktopHttpClient,
  account: &crate::account::AccountRequest,
  report: &Report<'_>,
) -> Result<crate::http_client::DeviceProofRequest, String> {
  let builder = client
    .post(format!("{}/v1/desktop/presence", account.api_base_url))
    .json(report);
  crate::http_client::device_proof_request(
    builder,
    &account.device_key,
    Some(&account.credential.key),
    None,
  )
}

async fn report(handle: &AppHandle) {
  let state = handle.state::<crate::account::AccountState>();
  let account = match crate::account::request_account(&state).await {
    Ok(Some(account)) => account,
    Ok(None) => return,
    Err(_) => {
      tracing::warn!("desktop presence account unavailable");
      return;
    }
  };
  let Some(root) = crate::app_data::system_data_dir() else {
    tracing::warn!("desktop presence has no data directory");
    return;
  };
  let Ok(id) = load_desktop_id(&desktop_id_path(&root)) else {
    tracing::warn!("desktop presence identity unavailable");
    return;
  };
  let Ok(client) = DesktopHttpClient::new(HttpClientOptions {
    timeout: Some(Duration::from_secs(10)),
    redirect: reqwest::redirect::Policy::none(),
  }) else {
    tracing::warn!("desktop presence HTTP client unavailable");
    return;
  };
  let version = handle.package_info().version.to_string();
  let device_name = device_name().await;
  let Ok(request) = request(
    &client,
    &account,
    &Report {
      desktop_id: id.to_string(),
      version: &version,
      protocol: crate::handoff::PROTOCOL_VERSION,
      device_name: device_name.as_deref(),
    },
  ) else {
    tracing::warn!("desktop presence device proof unavailable");
    return;
  };
  let result = request.send().await;
  match result {
    Ok(response) if response.status().is_success() => {
      match response.json::<ReportAnswer>().await {
        Ok(answer) => {
          if let Some(latest) = answer.latest_version {
            crate::updater::release_announced(handle, &latest);
          }
        }
        Err(_) => tracing::warn!("desktop presence answer unreadable"),
      }
    }
    Ok(response) => {
      tracing::warn!(status = %response.status(), "desktop presence report refused")
    }
    Err(_) => tracing::warn!("desktop presence report unavailable"),
  }
}

#[cfg(test)]
#[allow(
  clippy::disallowed_methods,
  reason = "tests construct local file fixtures"
)]
mod tests {
  use super::*;

  #[test]
  fn the_report_answer_names_the_newest_release_or_none() {
    let answer: ReportAnswer = serde_json::from_str(include_str!(
      "../../../../packages/api-contract/src/desktop-presence-answer.fixture.json"
    ))
    .expect("the committed answer fixture parses");
    assert_eq!(answer.latest_version.as_deref(), Some("0.9.91"));
    let unknown: ReportAnswer =
      serde_json::from_str(r#"{"reported":true,"latestVersion":null}"#)
        .expect("an answer without a release parses");
    assert_eq!(unknown.latest_version, None);
  }

  #[test]
  fn attempts_are_paced_across_sleep_clock_reversal_and_failure() {
    let mut schedule = Schedule::default();
    let interval = interval_seconds();
    let tick = Duration::from_secs(30);
    assert!(schedule.take_due(1_000, tick));
    // Failure does not reset the attempt time.
    for elapsed in (30..interval).step_by(30) {
      assert!(!schedule.take_due(1_000 + elapsed, tick));
    }
    assert!(schedule.take_due(1_000 + interval, tick));
    assert!(schedule.take_due(1_000 + 24 * 60 * 60, tick));
    assert!(schedule.take_due(900, tick));
    assert!(!schedule.take_due(930, tick));
    assert!(schedule.take_due(1_020, tick));
    assert!(!schedule.take_due(1_050, tick));
  }

  #[test]
  fn only_a_clock_jump_over_two_ticks_is_a_wake() {
    let mut schedule = Schedule::default();
    let tick = Duration::from_secs(30);
    assert!(!schedule.observe(1_000, tick).woke);
    assert!(!schedule.observe(1_030, tick).woke);
    assert!(!schedule.observe(1_090, tick).woke);
    assert!(schedule.observe(1_151, tick).woke);
    // A clock set backwards is not a wake.
    assert!(!schedule.observe(900, tick).woke);
  }

  #[tokio::test]
  async fn the_loop_reports_each_wake_it_sees_and_no_steady_tick() {
    let (woke, mut wakes) = tokio::sync::mpsc::unbounded_channel::<u64>();
    // Each tick the loop waits for is a oneshot the test answers, in order.
    let (asks, mut asked) =
      tokio::sync::mpsc::unbounded_channel::<tokio::sync::oneshot::Sender<u64>>();
    let (reports, mut reported) = tokio::sync::mpsc::unbounded_channel::<()>();
    let now = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(1_000));
    let seen = std::sync::Arc::clone(&now);
    let presence = tokio::spawn(run_loop(
      1_000,
      move || {
        reports.send(()).unwrap();
        std::future::ready(())
      },
      move || {
        let (answer, answered) = tokio::sync::oneshot::channel();
        asks.send(answer).unwrap();
        let now = std::sync::Arc::clone(&now);
        async move {
          let tick = answered.await.unwrap();
          now.store(tick, std::sync::atomic::Ordering::SeqCst);
          tick
        }
      },
      move || {
        woke
          .send(seen.load(std::sync::atomic::Ordering::SeqCst))
          .unwrap();
      },
    ));
    // The startup report comes first; every report is a point the loop passed.
    reported.recv().await.unwrap();
    for tick in [1_030, 1_060, 1_060 + 121] {
      asked.recv().await.unwrap().send(tick).unwrap();
    }
    let wake = tokio::time::timeout(Duration::from_secs(5), wakes.recv())
      .await
      .expect("the wake is reported")
      .unwrap();
    assert_eq!(wake, 1_060 + 121);
    assert!(wakes.try_recv().is_err(), "a steady tick is not a wake");
    presence.abort();
  }

  #[test]
  fn a_short_wake_reports_before_the_normal_interval() {
    let mut schedule = Schedule::default();
    let tick = Duration::from_secs(30);
    assert!(interval_seconds() > 121);
    assert!(schedule.take_due(1_000, tick));
    assert!(!schedule.take_due(1_060, tick));
    assert!(schedule.take_due(1_121, tick));
    assert!(!schedule.take_due(1_151, tick));
  }

  #[tokio::test]
  async fn report_uses_account_bearer_and_only_the_presence_contract_fields() {
    let account = crate::account::AccountRequest::fixture(
      serde_json::from_value(serde_json::json!({
        "apiBaseUrl": "https://api.example.test",
        "webOrigin": "https://web.example.test",
        "identity": {"userId": "user_fixture", "organizationId": "org_fixture"},
        "account": {"email": "desktop@example.test", "name": null, "verifiedAt": "2026-10-05T00:00:00Z"},
        "credential": {"key": "account-key", "expiresAt": "2026-10-06T00:00:00Z"}
      }))
      .unwrap(),
    )
    .await;
    let client = DesktopHttpClient::new(HttpClientOptions::default()).unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
      "../../../../packages/api-contract/src/desktop-presence-request.fixture.json"
    ))
    .unwrap();
    assert_eq!(fixture.as_object().unwrap().len(), 4);
    assert_eq!(fixture["protocol"], crate::handoff::PROTOCOL_VERSION);
    let id = Uuid::parse_str(fixture["desktopId"].as_str().unwrap()).unwrap();
    let req = request(
      &client,
      &account,
      &Report {
        desktop_id: id.to_string(),
        version: fixture["version"].as_str().unwrap(),
        protocol: crate::handoff::PROTOCOL_VERSION,
        device_name: fixture["deviceName"].as_str(),
      },
    )
    .unwrap()
    .build();
    assert_eq!(req.method(), reqwest::Method::POST);
    assert_eq!(
      req.url().as_str(),
      "https://api.example.test/v1/desktop/presence"
    );
    assert_eq!(req.headers()["authorization"], "Bearer account-key");
    crate::device_proof::tests::verify_request(
      &req,
      &account.device_key.thumbprint().unwrap(),
      Some("account-key"),
      None,
    );
    drop(account);
    let body: serde_json::Value =
      serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
    assert_eq!(body, fixture);
  }

  #[test]
  fn device_names_are_cut_to_what_the_contract_accepts() {
    assert_eq!(
      sanitize_device_name("  Example Laptop\n").as_deref(),
      Some("Example Laptop")
    );
    assert_eq!(
      sanitize_device_name("Exam\u{0007}ple").as_deref(),
      Some("Example")
    );
    assert_eq!(sanitize_device_name(" \t\n"), None);
    assert_eq!(sanitize_device_name(""), None);
    let long = sanitize_device_name(&"é".repeat(80)).unwrap();
    assert_eq!(long.encode_utf16().count(), DEVICE_NAME_MAX_UTF16);
    // A character outside the Basic Multilingual Plane is never split.
    let astral = sanitize_device_name(&format!("{}😀", "a".repeat(63))).unwrap();
    assert_eq!(astral, "a".repeat(63));
  }

  fn identity_test_path() -> std::path::PathBuf {
    std::env::temp_dir()
      .join(Uuid::new_v4().to_string())
      .join("desktop-presence-id")
  }

  #[test]
  fn missing_identity_is_created_and_remains_stable() {
    let path = identity_test_path();
    let id = load_desktop_id_with(&path, |staged| {
      assert!(!path.exists());
      assert!(read_desktop_id(staged).unwrap().is_some());
    })
    .unwrap();
    assert_eq!(id.get_version_num(), 4);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), id.to_string());
    assert_eq!(load_desktop_id(&path).unwrap(), id);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  #[test]
  fn valid_identity_is_preserved_without_rewriting() {
    let path = identity_test_path();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let id = Uuid::new_v4();
    let contents = format!(" {id}\n");
    std::fs::write(&path, &contents).unwrap();
    assert_eq!(load_desktop_id(&path).unwrap(), id);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  fn assert_identity_is_repaired(contents: &[u8]) {
    let path = identity_test_path();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, contents).unwrap();
    let id = load_desktop_id_with(&path, |staged| {
      // Until publication, only the complete temporary file contains the new id.
      assert_eq!(std::fs::read(&path).unwrap(), contents);
      let staged_id =
        Uuid::parse_str(&std::fs::read_to_string(staged).unwrap()).unwrap();
      assert_eq!(staged_id.get_version_num(), 4);
    })
    .unwrap();
    assert_eq!(id.get_version_num(), 4);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), id.to_string());
    assert_eq!(load_desktop_id(&path).unwrap(), id);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
  }

  #[test]
  fn empty_identity_is_repaired_atomically() {
    assert_identity_is_repaired(b"");
  }

  #[test]
  fn garbage_and_partial_identities_are_repaired_atomically() {
    for contents in [b"invalid".as_slice(), b"11111111-1111-", b"\xff\xfe"] {
      assert_identity_is_repaired(contents);
    }
  }

  fn assert_concurrent_identity(initial: Option<&[u8]>) {
    for winner_first in [true, false] {
      let path = identity_test_path();
      if let Some(contents) = initial {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, contents).unwrap();
      }
      let ready = std::sync::Barrier::new(2);
      let (published_tx, published_rx) = std::sync::mpsc::channel();
      let (winner, (loser_candidate, loser)) = std::thread::scope(|scope| {
        let path = &path;
        let ready = &ready;
        let run_winner = move || {
          let id = load_desktop_id_with(path, |staged| {
            assert!(read_desktop_id(path).unwrap().is_none());
            assert!(read_desktop_id(staged).unwrap().is_some());
            ready.wait();
          })
          .unwrap();
          published_tx.send(id).unwrap();
          id
        };
        let run_loser = move || {
          let mut candidate = Uuid::nil();
          let id = load_desktop_id_with(path, |staged| {
            assert!(read_desktop_id(path).unwrap().is_none());
            candidate = read_desktop_id(staged).unwrap().unwrap();
            ready.wait();
            let winner = published_rx.recv().unwrap();
            assert_eq!(read_desktop_id(path).unwrap(), Some(winner));
          })
          .unwrap();
          (candidate, id)
        };
        let (winner, loser) = if winner_first {
          let winner = scope.spawn(run_winner);
          let loser = scope.spawn(run_loser);
          (winner, loser)
        } else {
          let loser = scope.spawn(run_loser);
          let winner = scope.spawn(run_winner);
          (winner, loser)
        };
        (winner.join().unwrap(), loser.join().unwrap())
      });
      assert_ne!(winner, loser_candidate);
      assert_eq!(winner, loser);
      assert_eq!(load_desktop_id(&path).unwrap(), winner);
      assert_eq!(std::fs::read_to_string(&path).unwrap(), winner.to_string());
      std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
  }

  #[test]
  fn concurrent_first_runs_keep_the_already_exists_winner() {
    assert_concurrent_identity(None);
  }

  #[test]
  fn concurrent_repairs_keep_the_first_valid_identity() {
    for contents in [b"".as_slice(), b"invalid"] {
      assert_concurrent_identity(Some(contents));
    }
  }
}
