//! What a document session shows and stores as it is edited, saved, finished,
//! taken over and reopened. Read only through the window's snapshot and the
//! stored form, so the tests hold whatever the session keeps in memory.

use super::*;

/// Holds its last checkpoint: nothing to save.
const SAVED: &str = "idle-0";
/// Was opened from a version and never saved.
const NEVER_SAVED: &str = "idle-1";
const EDIT: &[u8] = b"edited document";
const LATER_EDIT: &[u8] = b"document edited again";
const CHANGED_WHILE_FINALIZING: &str = "The file changed while stella desktop was finalizing. Your local copy was preserved.";

#[derive(Clone, Debug, PartialEq, Eq)]
struct Shown {
  status: SessionStatus,
  finishing: bool,
  taken_over: bool,
  error: Option<String>,
}

const fn shows(status: SessionStatus) -> Shown {
  Shown {
    status,
    finishing: false,
    taken_over: false,
    error: None,
  }
}

impl Shown {
  fn finishing(self) -> Self {
    Self {
      finishing: true,
      ..self
    }
  }

  fn error(self, message: &str) -> Self {
    Self {
      error: Some(message.into()),
      ..self
    }
  }

  fn taken_over(self) -> Self {
    Self {
      taken_over: true,
      ..self
    }
  }
}

struct Bench {
  manager: Arc<Mutex<SessionManager>>,
  fs: Arc<CountingFileSystem>,
  costs: Arc<SessionCosts>,
  root: PathBuf,
  revision: std::sync::atomic::AtomicU64,
}

impl Drop for Bench {
  fn drop(&mut self) {
    if self.root.exists() {
      std::fs::remove_dir_all(&self.root).unwrap();
    }
  }
}

fn stop_timers(session: &mut DesktopSession) {
  for timer in [
    session.checkpoint_timer.take(),
    session.open_probe_timer.take(),
  ]
  .into_iter()
  .flatten()
  {
    timer.abort();
  }
}

fn uploaded(sent: &[u8], now: &[u8]) -> CheckpointResult {
  CheckpointResult::Uploaded {
    next_sha: hash_bytes(sent),
    current_sha: hash_bytes(now),
    checkpointed_at: "2026-01-01T00:00:00Z".into(),
    rotated_token: None,
  }
}

fn unchanged(bytes: &[u8]) -> CheckpointResult {
  CheckpointResult::Unchanged {
    sha: hash_bytes(bytes),
  }
}

impl Bench {
  async fn new() -> Self {
    let (manager, fs, costs) = idle_test_manager();
    let root = manager
      .lock()
      .await
      .store_path
      .parent()
      .unwrap()
      .to_path_buf();
    Self {
      manager,
      fs,
      costs,
      root,
      revision: std::sync::atomic::AtomicU64::new(2),
    }
  }

  async fn path(&self, id: &str) -> String {
    self.manager.lock().await.sessions[id].file_path.clone()
  }

  /// What the window shows; the store always holds the same.
  async fn shown(&self, id: &str) -> Shown {
    let mgr = self.manager.lock().await;
    let snapshot = mgr.sessions[id].to_snapshot();
    let stored = mgr.sessions[id].to_persisted();
    drop(mgr);
    let shown = Shown {
      status: snapshot.status,
      finishing: snapshot.pending_finalize,
      taken_over: snapshot.takeover_detected,
      error: snapshot.last_error,
    };
    assert_eq!(
      shown,
      Shown {
        status: stored.status,
        finishing: stored.pending_finalize,
        taken_over: stored.takeover_detected,
        error: stored.last_error,
      }
    );
    shown
  }

  async fn is_open(&self, id: &str) -> bool {
    self.manager.lock().await.session_exists(id)
  }

  /// The file changes on disk, before any event says so.
  async fn write(&self, id: &str, bytes: &[u8]) {
    let revision = self
      .revision
      .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    self.fs.put(&self.path(id).await, bytes, revision);
  }

  async fn event(&self, id: &str, changed_file: &str) {
    let name = self.manager.lock().await.sessions[id].file_name.clone();
    handle_filesystem_event(Arc::clone(&self.manager), id, Some(changed_file), &name)
      .await;
    // Each test drives the save itself instead of waiting for the debounce.
    if let Some(session) = self.manager.lock().await.sessions.get_mut(id) {
      stop_timers(session);
    }
  }

  async fn edit(&self, id: &str, bytes: &[u8]) {
    self.write(id, bytes).await;
    self.event(id, &format!("{id}.docx")).await;
  }

  async fn delete(&self, id: &str) {
    let path = self.path(id).await;
    self.fs.files.lock().unwrap().remove(Path::new(&path));
  }

  async fn begin_checkpoint(&self, id: &str) -> Option<SyncCheckpointInput> {
    self.manager.lock().await.prepare_checkpoint(id).await
  }

  async fn end_checkpoint(
    &self,
    input: &SyncCheckpointInput,
    result: CheckpointResult,
  ) -> bool {
    self
      .manager
      .lock()
      .await
      .apply_checkpoint(
        &input.session_id,
        input.fingerprint.clone(),
        input.generation,
        result,
      )
      .await
  }

  async fn begin_finalize(&self, id: &str) -> Option<FinalizeInput> {
    self.manager.lock().await.prepare_finalize(id).await
  }

  async fn end_finalize(&self, input: &FinalizeInput, result: FinalizeResult) -> bool {
    self
      .manager
      .lock()
      .await
      .apply_finalize(
        &input.session_id,
        input.pending_finalize,
        input.generation,
        result,
      )
      .await
  }

  async fn finish(&self, id: &str) -> bool {
    self.manager.lock().await.finish_session(id)
  }

  async fn retry(&self, id: &str) -> bool {
    self.manager.lock().await.retry_session_now(id)
  }

  async fn take_over(&self, id: &str) {
    self
      .manager
      .lock()
      .await
      .mark_session_taken_over(id, "moved")
      .await;
  }

  async fn close_remotely(&self, id: &str) -> RemoteClose {
    self
      .manager
      .lock()
      .await
      .close_remote_session_public(id, RemoteEnd::Closed)
      .await
  }

  async fn start_finalize(&self, id: &str) -> FinalizeInput {
    assert!(self.finish(id).await);
    self.begin_finalize(id).await.unwrap()
  }

  /// No request starts while one is on its way, and the attempt shows nothing.
  async fn assert_busy(&self, id: &str) {
    let before = self.shown(id).await;
    assert!(self.begin_checkpoint(id).await.is_none());
    assert!(self.begin_finalize(id).await.is_none());
    assert_eq!(self.shown(id).await, before);
  }
}

#[tokio::test]
async fn a_checkpoint_stores_the_edit_and_leaves_the_session_ready() {
  let bench = Bench::new().await;
  for id in [SAVED, NEVER_SAVED] {
    bench.edit(id, EDIT).await;
    assert_eq!(bench.shown(id).await, shows(SessionStatus::Ready));
    let input = bench.begin_checkpoint(id).await.unwrap();
    assert_eq!(bench.shown(id).await, shows(SessionStatus::Ready));
    bench.assert_busy(id).await;
    assert!(
      !bench
        .manager
        .lock()
        .await
        .accept_probed_takeover(id, "token", "moved")
        .await
    );

    assert!(bench.end_checkpoint(&input, uploaded(EDIT, EDIT)).await);
    assert_eq!(bench.shown(id).await, shows(SessionStatus::Ready));
    assert_eq!(
      bench.manager.lock().await.sessions[id].last_checkpoint_sha,
      Some(hash_bytes(EDIT))
    );
    assert!(bench.begin_checkpoint(id).await.is_none());
  }
}

#[tokio::test]
async fn an_edit_during_an_upload_is_saved_next() {
  // The event alone says so, or the bytes read after the upload do.
  for event in [true, false] {
    let bench = Bench::new().await;
    bench.edit(SAVED, EDIT).await;
    let input = bench.begin_checkpoint(SAVED).await.unwrap();
    let now = if event { EDIT } else { LATER_EDIT };
    if event {
      bench.edit(SAVED, now).await;
    } else {
      bench.write(SAVED, now).await;
    }
    assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));

    assert!(!bench.end_checkpoint(&input, uploaded(EDIT, now)).await);
    assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Syncing));
    let next = bench.begin_checkpoint(SAVED).await.unwrap();
    assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Syncing));
    assert!(bench.end_checkpoint(&next, unchanged(now)).await);
    assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));
  }
}

#[tokio::test]
async fn an_edit_during_a_check_that_found_nothing_is_checked_next() {
  let bench = Bench::new().await;
  bench.write(SAVED, b"unchanged document").await;
  let input = bench.begin_checkpoint(SAVED).await.unwrap();
  bench.edit(SAVED, EDIT).await;
  assert!(
    !bench
      .end_checkpoint(&input, unchanged(b"unchanged document"))
      .await
  );
  assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));
  assert!(bench.begin_checkpoint(SAVED).await.is_some());
}

/// Announces an edit while the save owner reads the file for the first time.
struct EditedWhileRead {
  files: Arc<CountingFileSystem>,
  manager: std::sync::Weak<Mutex<SessionManager>>,
  edited: std::sync::atomic::AtomicBool,
}

impl SessionFileSystem for EditedWhileRead {
  fn fingerprint(&self, path: &Path) -> std::io::Result<FileFingerprint> {
    self.files.fingerprint(path)
  }

  fn read<'a>(
    &'a self,
    path: &'a Path,
  ) -> futures_util::future::BoxFuture<'a, std::io::Result<Vec<u8>>> {
    Box::pin(async move {
      if !self.edited.swap(true, std::sync::atomic::Ordering::Relaxed) {
        let manager = self.manager.upgrade().unwrap();
        let name = format!("{SAVED}.docx");
        handle_filesystem_event(Arc::clone(&manager), SAVED, Some(&name), &name).await;
        stop_timers(manager.lock().await.sessions.get_mut(SAVED).unwrap());
      }
      self.files.read(path).await
    })
  }
}

#[tokio::test]
async fn the_save_owner_checks_again_at_once_after_an_edit_during_its_check() {
  use std::sync::atomic::Ordering;
  let bench = Bench::new().await;
  bench.write(SAVED, b"unchanged document").await;
  bench.manager.lock().await.file_system = Arc::new(EditedWhileRead {
    files: Arc::clone(&bench.fs),
    manager: Arc::downgrade(&bench.manager),
    edited: std::sync::atomic::AtomicBool::new(false),
  });
  retry_session(Arc::clone(&bench.manager), SAVED).await;
  assert_eq!(bench.fs.reads.load(Ordering::Relaxed), 2);
  assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));
  retry_session(Arc::clone(&bench.manager), SAVED).await;
  assert_eq!(bench.fs.reads.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn a_failed_checkpoint_shows_the_error_until_a_retry_saves() {
  for finishing in [false, true] {
    for refused in [false, true] {
      for edited in [false, true] {
        let bench = Bench::new().await;
        bench.edit(SAVED, EDIT).await;
        if finishing {
          assert!(bench.finish(SAVED).await);
        }
        let input = bench.begin_checkpoint(SAVED).await.unwrap();
        // An edit while the save runs also takes a finish back.
        if edited {
          bench.edit(SAVED, LATER_EDIT).await;
        }
        let finishing = finishing && !edited;
        let as_asked = |shown: Shown| {
          if finishing { shown.finishing() } else { shown }
        };
        let result = if refused {
          CheckpointResult::Refused("offline".into())
        } else {
          CheckpointResult::Error("offline".into())
        };
        assert!(!bench.end_checkpoint(&input, result).await);
        assert_eq!(
          bench.shown(SAVED).await,
          as_asked(shows(SessionStatus::Error)).error("offline")
        );

        // A retry clears the message at once; the status follows the save,
        // except that a finish says again what it waits for.
        assert!(bench.retry(SAVED).await);
        assert_eq!(
          bench.shown(SAVED).await,
          as_asked(shows(if finishing {
            SessionStatus::Finalizing
          } else {
            SessionStatus::Error
          }))
        );
        let next = bench.begin_checkpoint(SAVED).await.unwrap();
        assert!(bench.end_checkpoint(&next, uploaded(EDIT, EDIT)).await);
        assert_eq!(
          bench.shown(SAVED).await,
          as_asked(shows(if finishing {
            SessionStatus::Finalizing
          } else {
            SessionStatus::Ready
          }))
        );
      }
    }
  }
}

#[tokio::test]
async fn an_unreadable_file_is_reported_once() {
  let bench = Bench::new().await;
  bench.delete(SAVED).await;
  assert!(bench.begin_checkpoint(SAVED).await.is_none());
  let shown = bench.shown(SAVED).await;
  assert_eq!(shown.status, SessionStatus::Error);
  assert!(
    shown
      .error
      .as_ref()
      .unwrap()
      .starts_with("Failed to read file: ")
  );
  let writes = bench
    .costs
    .writes
    .load(std::sync::atomic::Ordering::Relaxed);
  assert!(bench.begin_checkpoint(SAVED).await.is_none());
  assert_eq!(bench.shown(SAVED).await, shown);
  assert_eq!(
    bench
      .costs
      .writes
      .load(std::sync::atomic::Ordering::Relaxed),
    writes
  );

  bench.write(SAVED, b"unchanged document").await;
  let input = bench.begin_checkpoint(SAVED).await.unwrap();
  assert!(
    bench
      .end_checkpoint(&input, unchanged(b"unchanged document"))
      .await
  );
  assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));
}

#[tokio::test]
async fn a_finish_waits_for_the_save_it_needs() {
  let bench = Bench::new().await;
  assert!(bench.finish(SAVED).await);
  assert_eq!(
    bench.shown(SAVED).await,
    shows(SessionStatus::Finalizing).finishing()
  );
  assert!(bench.begin_checkpoint(SAVED).await.is_none());

  assert!(bench.finish(NEVER_SAVED).await);
  assert_eq!(
    bench.shown(NEVER_SAVED).await,
    shows(SessionStatus::Syncing).finishing()
  );
  assert!(bench.begin_finalize(NEVER_SAVED).await.is_none());
  assert_eq!(
    bench.shown(NEVER_SAVED).await,
    shows(SessionStatus::Syncing).finishing()
  );
  let input = bench.begin_checkpoint(NEVER_SAVED).await.unwrap();
  let bytes = b"unchanged document";
  assert!(bench.end_checkpoint(&input, uploaded(bytes, bytes)).await);

  for id in [SAVED, NEVER_SAVED] {
    assert_eq!(
      bench.shown(id).await,
      shows(SessionStatus::Finalizing).finishing()
    );
    let input = bench.begin_finalize(id).await.unwrap();
    assert!(input.pending_finalize);
    assert_eq!(
      bench.shown(id).await,
      shows(SessionStatus::Finalizing).finishing()
    );
    bench.assert_busy(id).await;
  }
}

#[tokio::test]
async fn a_finish_asked_for_during_a_checkpoint_follows_it() {
  for edited in [false, true] {
    let bench = Bench::new().await;
    bench.edit(SAVED, EDIT).await;
    let input = bench.begin_checkpoint(SAVED).await.unwrap();
    if edited {
      bench.edit(SAVED, EDIT).await;
    }
    assert!(bench.finish(SAVED).await);
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Finalizing).finishing()
    );
    assert_eq!(
      bench.end_checkpoint(&input, uploaded(EDIT, EDIT)).await,
      !edited
    );
    assert_eq!(
      bench.shown(SAVED).await,
      shows(if edited {
        SessionStatus::Syncing
      } else {
        SessionStatus::Finalizing
      })
      .finishing()
    );
  }
}

#[tokio::test]
async fn an_edit_takes_back_a_finish_not_yet_sent() {
  let bench = Bench::new().await;
  for (id, status) in [
    (SAVED, SessionStatus::Ready),
    (NEVER_SAVED, SessionStatus::Syncing),
  ] {
    assert!(bench.finish(id).await);
    bench.edit(id, EDIT).await;
    assert_eq!(bench.shown(id).await, shows(status));
    assert!(bench.begin_checkpoint(id).await.is_some());
  }
}

#[tokio::test]
async fn an_editor_lock_takes_back_a_finish_that_failed() {
  let bench = Bench::new().await;
  let lock = format!(".~lock.{SAVED}.docx#");
  bench.event(SAVED, &lock).await;
  assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));

  let input = bench.start_finalize(SAVED).await;
  assert!(
    !bench
      .end_finalize(&input, FinalizeResult::Error("offline".into()))
      .await
  );
  assert_eq!(
    bench.shown(SAVED).await,
    shows(SessionStatus::Error).finishing().error("offline")
  );
  bench.event(SAVED, &lock).await;
  // The message stays until the next save answers.
  assert_eq!(
    bench.shown(SAVED).await,
    shows(SessionStatus::Ready).error("offline")
  );
}

#[tokio::test]
async fn a_finalize_that_missed_an_edit_keeps_the_session_open() {
  for result in [
    FinalizeResult::Finalized { version_number: 2 },
    FinalizeResult::NoChanges,
  ] {
    let bench = Bench::new().await;
    let input = bench.start_finalize(SAVED).await;
    bench.edit(SAVED, EDIT).await;
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Finalizing).finishing()
    );
    assert!(!bench.end_finalize(&input, result).await);
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Error).error(CHANGED_WHILE_FINALIZING)
    );
    let input = bench.begin_checkpoint(SAVED).await.unwrap();
    assert!(bench.end_checkpoint(&input, uploaded(EDIT, EDIT)).await);
    assert_eq!(bench.shown(SAVED).await, shows(SessionStatus::Ready));
  }
}

#[tokio::test]
async fn a_failed_finalize_stays_asked_for() {
  for edited in [false, true] {
    let bench = Bench::new().await;
    let input = bench.start_finalize(SAVED).await;
    if edited {
      bench.edit(SAVED, EDIT).await;
    }
    assert!(
      !bench
        .end_finalize(&input, FinalizeResult::Error("offline".into()))
        .await
    );
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Error).finishing().error("offline")
    );
    assert!(bench.retry(SAVED).await);
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Finalizing).finishing()
    );
    // Only an edit needs another save before the finish.
    assert_eq!(bench.begin_checkpoint(SAVED).await.is_some(), edited);
  }
}

#[tokio::test]
async fn a_finalize_saves_first_what_the_checkpoint_lacks() {
  for asked in [false, true] {
    let bench = Bench::new().await;
    if asked {
      assert!(bench.finish(SAVED).await);
    }
    bench.write(SAVED, EDIT).await;
    assert!(bench.begin_finalize(SAVED).await.is_none());
    assert_eq!(
      bench.shown(SAVED).await,
      shows(SessionStatus::Syncing).finishing()
    );
    assert!(bench.begin_checkpoint(SAVED).await.is_some());
  }
}

#[tokio::test]
async fn a_finalize_waits_for_an_unanswered_upload() {
  let bench = Bench::new().await;
  let path = PathBuf::from(bench.path(SAVED).await);
  crate::local_store::create_private_dir(path.parent().unwrap()).unwrap();
  UnansweredUpload::beside(&path, "token")
    .keep(b"unchanged document".to_vec())
    .await
    .unwrap();
  assert!(bench.finish(SAVED).await);
  assert!(bench.begin_finalize(SAVED).await.is_none());
  assert_eq!(
    bench.shown(SAVED).await,
    shows(SessionStatus::Syncing).finishing()
  );
  assert!(bench.begin_checkpoint(SAVED).await.is_some());
}

#[tokio::test]
async fn a_finalize_of_an_unreadable_file_shows_the_error() {
  let bench = Bench::new().await;
  assert!(bench.finish(SAVED).await);
  bench.delete(SAVED).await;
  assert!(bench.begin_finalize(SAVED).await.is_none());
  let shown = bench.shown(SAVED).await;
  assert_eq!(shown.status, SessionStatus::Error);
  assert!(shown.finishing);
  assert!(
    shown
      .error
      .unwrap()
      .starts_with("Failed to read file before finalize: ")
  );
}

#[tokio::test]
async fn a_remote_close_ends_the_session_unless_a_finalize_decides() {
  let bench = Bench::new().await;
  bench.edit(SAVED, EDIT).await;
  let input = bench.begin_checkpoint(SAVED).await.unwrap();
  assert_eq!(bench.close_remotely(SAVED).await, RemoteClose::Closed);
  assert!(!bench.is_open(SAVED).await);
  assert!(!bench.end_checkpoint(&input, uploaded(EDIT, EDIT)).await);
  drop(bench);

  for edited in [false, true] {
    for result in [
      FinalizeResult::Finalized { version_number: 2 },
      FinalizeResult::NoChanges,
      FinalizeResult::Error("offline".into()),
      FinalizeResult::SessionClosed(RemoteEnd::Closed),
    ] {
      let bench = Bench::new().await;
      let input = bench.start_finalize(SAVED).await;
      if edited {
        bench.edit(SAVED, EDIT).await;
      }
      assert_eq!(
        bench.close_remotely(SAVED).await,
        RemoteClose::AwaitingFinalize
      );
      assert_eq!(
        bench.shown(SAVED).await,
        shows(SessionStatus::Finalizing).finishing()
      );
      bench.end_finalize(&input, result).await;
      assert!(!bench.is_open(SAVED).await);
      assert_eq!(bench.manager.lock().await.sessions.len(), 4);
    }
  }
}

#[derive(Clone, Copy, Debug)]
enum Before {
  Idle,
  Failed,
  Finishing,
  Saving,
  Finalizing,
  TakenOver,
}

/// Requests a session sent before something else happened to it.
#[derive(Default)]
struct Sent {
  checkpoint: Option<SyncCheckpointInput>,
  finalize: Option<FinalizeInput>,
}

impl Before {
  async fn reach(self, bench: &Bench) -> Sent {
    let mut sent = Sent::default();
    match self {
      Self::Idle => {}
      Self::Failed => {
        bench.edit(SAVED, EDIT).await;
        assert!(bench.finish(SAVED).await);
        let input = bench.begin_checkpoint(SAVED).await.unwrap();
        bench
          .end_checkpoint(&input, CheckpointResult::Error("offline".into()))
          .await;
      }
      Self::Finishing => assert!(bench.finish(SAVED).await),
      Self::Saving => {
        bench.edit(SAVED, EDIT).await;
        sent.checkpoint = bench.begin_checkpoint(SAVED).await;
        assert!(sent.checkpoint.is_some());
        bench.edit(SAVED, LATER_EDIT).await;
      }
      Self::Finalizing => {
        sent.finalize = Some(bench.start_finalize(SAVED).await);
        bench.edit(SAVED, EDIT).await;
      }
      Self::TakenOver => bench.take_over(SAVED).await,
    }
    sent
  }
}

impl Sent {
  /// Their answers arrive after all, and no longer count.
  async fn answer_late(self, bench: &Bench) {
    let before = bench.shown(SAVED).await;
    if let Some(input) = self.checkpoint {
      assert!(!bench.end_checkpoint(&input, uploaded(EDIT, EDIT)).await);
    }
    if let Some(input) = self.finalize {
      let result = FinalizeResult::Finalized { version_number: 2 };
      assert!(!bench.end_finalize(&input, result).await);
    }
    assert_eq!(bench.shown(SAVED).await, before);
  }
}

#[tokio::test]
async fn a_session_taken_over_rests_until_it_is_reopened() {
  for before in [
    Before::Idle,
    Before::Failed,
    Before::Finishing,
    Before::Saving,
    Before::Finalizing,
  ] {
    let bench = Bench::new().await;
    let sent = before.reach(&bench).await;
    bench.take_over(SAVED).await;
    let moved = shows(SessionStatus::Error).taken_over().error("moved");
    assert_eq!(bench.shown(SAVED).await, moved, "{before:?}");
    sent.answer_late(&bench).await;
    assert!(!bench.finish(SAVED).await);
    assert!(!bench.retry(SAVED).await);
    bench.edit(SAVED, LATER_EDIT).await;
    bench.assert_busy(SAVED).await;
    retry_session(Arc::clone(&bench.manager), SAVED).await;
    assert_eq!(bench.shown(SAVED).await, moved, "{before:?}");
    let watched = bench.manager.lock().await.session_ids_needing_watchers();
    assert!(!watched.contains(&SAVED.to_string()));
    assert_eq!(watched.len(), 4);
  }
}

#[tokio::test]
async fn an_answer_can_say_the_session_was_taken_over() {
  let moved = shows(SessionStatus::Error).taken_over().error("moved");

  let bench = Bench::new().await;
  bench.edit(SAVED, EDIT).await;
  let input = bench.begin_checkpoint(SAVED).await.unwrap();
  assert!(bench.finish(SAVED).await);
  assert!(
    !bench
      .end_checkpoint(&input, CheckpointResult::TakenOver("moved".into()))
      .await
  );
  assert_eq!(bench.shown(SAVED).await, moved);
  drop(bench);

  let bench = Bench::new().await;
  let input = bench.start_finalize(SAVED).await;
  assert_eq!(
    bench.close_remotely(SAVED).await,
    RemoteClose::AwaitingFinalize
  );
  assert!(
    !bench
      .end_finalize(&input, FinalizeResult::TakenOver("moved".into()))
      .await
  );
  assert_eq!(bench.shown(SAVED).await, moved);
}

#[tokio::test]
async fn a_reopened_session_starts_over() {
  for before in [
    Before::Idle,
    Before::Failed,
    Before::Finishing,
    Before::Saving,
    Before::Finalizing,
    Before::TakenOver,
  ] {
    let bench = Bench::new().await;
    let sent = before.reach(&bench).await;
    bench
      .manager
      .lock()
      .await
      .sessions
      .get_mut(SAVED)
      .unwrap()
      .reopen(&OpenFileRemoteSession {
        base_version_number: 1,
        download_url: "https://api.example.com/download".into(),
        file_type: DesktopEditFileType::Docx,
        file_name: format!("{SAVED}.docx"),
        last_checkpoint_at: None,
        newer_version_number: None,
        resumed_from_checkpoint: false,
        session_id: SAVED.into(),
        session_token: "token".into(),
        took_over_existing_session: false,
      });
    let ready = shows(SessionStatus::Ready);
    assert_eq!(bench.shown(SAVED).await, ready, "{before:?}");
    sent.answer_late(&bench).await;
    // Nothing is on its way any more, so the next edit is saved.
    bench.edit(SAVED, LATER_EDIT).await;
    let input = bench.begin_checkpoint(SAVED).await.unwrap();
    let result = uploaded(LATER_EDIT, LATER_EDIT);
    assert!(bench.end_checkpoint(&input, result).await);
    assert_eq!(bench.shown(SAVED).await, ready, "{before:?}");
  }
}

/// The app stops at any moment, so every state it stores is one it starts with.
#[tokio::test]
async fn a_restart_keeps_every_state_a_session_is_stored_in() {
  crate::i18n::init_en();
  let mut states = Vec::new();
  for status in [
    SessionStatus::Opening,
    SessionStatus::Ready,
    SessionStatus::Syncing,
    SessionStatus::Finalizing,
    SessionStatus::Error,
  ] {
    for finishing in [false, true] {
      for error in [None, Some("offline".to_string())] {
        states.push(Shown {
          status,
          finishing,
          taken_over: false,
          error,
        });
      }
    }
  }
  states.push(shows(SessionStatus::Error).taken_over().error("moved"));

  let root =
    std::env::temp_dir().join(format!("stella-restart-{}", uuid::Uuid::new_v4()));
  let mut manager = test_manager();
  manager.store_path = root.join("sessions.json");
  manager.edit_root = root.join("editing");
  for (n, state) in states.iter().enumerate() {
    let mut stored = persisted_session_for_test(&format!("stored-{n:02}"));
    stored.status = state.status;
    stored.pending_finalize = state.finishing;
    stored.takeover_detected = state.taken_over;
    stored.last_error.clone_from(&state.error);
    manager
      .unconfirmed_sessions
      .insert(stored.id.clone(), stored);
  }
  manager.persist_sessions_result().await.unwrap();
  let before = std::fs::read(&manager.store_path).unwrap();
  manager
    .initialize_with_tokens(Some(AccountOwner::fixture("account")), |_| async {
      Ok(Some("token".into()))
    })
    .await
    .unwrap();
  assert_eq!(manager.sessions.len(), states.len());
  assert!(manager.retired_sessions.is_empty());
  let after = std::fs::read(&manager.store_path).unwrap();
  let parse = |bytes: &[u8]| -> serde_json::Value {
    let mut store: serde_json::Value = serde_json::from_slice(bytes).unwrap();
    store["sessions"].take()
  };
  assert_eq!(parse(&after), parse(&before));
  std::fs::remove_dir_all(root).unwrap();
}
