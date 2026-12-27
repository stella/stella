//! Opening a document again after stella ended the earlier edit and began a new
//! one, because a newer version is current by then.

use super::*;

const DOWNLOAD: &[u8] = b"version 1";
const LOCAL_EDIT: &[u8] = b"version 1 with changes that never arrived";
const CURRENT: &[u8] = b"version 2";
const EARLIER_ID: &str = "11111111-1111-4111-8111-111111111111";
const NEXT_ID: &str = "22222222-2222-4222-8222-222222222222";

fn account() -> crate::account::LinkedAccount {
  crate::account::LinkedAccount {
    api_base_url: "https://api.example.test".into(),
    web_origin: "https://example.test".into(),
    account: LinkedAccountSnapshot {
      email: "desktop@example.test".into(),
      name: None,
      verified_at: "2026-01-01T00:00:00Z".into(),
    },
    identity: DesktopAccountIdentity {
      user_id: "user".into(),
      organization_id: "organization".into(),
    },
    credential: DesktopAccountCredential {
      key: "fixture".into(),
      expires_at: "2099-01-01T00:00:00Z".into(),
    },
    device_key: crate::device_proof::DeviceKey::fixture(),
  }
}

/// The server's answer as it is sent, not as this build would write it.
fn reopened_request() -> OpenFileRequest {
  serde_json::from_value(serde_json::json!({
    "apiBaseUrl": "https://api.example.test",
    "entityId": "entity",
    "linkedAccount": null,
    "propertyId": "property",
    "workspaceId": "matter",
    "remoteSession": {
      "baseVersionNumber": 2,
      "newerVersionNumber": null,
      "downloadUrl": "https://files.example.test/current",
      "fileName": "Contract.docx",
      "fileType": "docx",
      "heldSuggestions": [],
      "lastCheckpointAt": null,
      "resumedFromCheckpoint": false,
      "sessionId": NEXT_ID,
      "sessionToken": "next-token",
      "tookOverExistingSession": false,
    },
  }))
  .unwrap()
}

struct Reopened {
  manager: SessionManager,
  sandbox: PathBuf,
  earlier_path: PathBuf,
  next_path: PathBuf,
}

/// The app with one earlier copy of the document on the computer.
struct Earlier {
  manager: SessionManager,
  sandbox: PathBuf,
  path: PathBuf,
  stored: PersistedDesktopSession,
}

async fn earlier(local: &[u8], editor_state: EditorState) -> Earlier {
  crate::i18n::init_en();
  let sandbox =
    std::env::temp_dir().join(format!("desktop-reopen-{}", uuid::Uuid::new_v4()));
  let mut manager = test_manager();
  manager.account_owner = Some(AccountOwner::for_account(&account()));
  manager.store_path = sandbox.join("sessions.json");
  manager.edit_root = sandbox.join("editing");
  manager.open_file_probe = Arc::new(FixedOpenFileProbe(editor_state));
  let path = PathBuf::from(
    manager
      .write_managed_copy("Contract.docx", local)
      .await
      .unwrap(),
  );
  let mut stored = persisted_session_for_test(EARLIER_ID);
  stored.account_owner = manager.account_owner.clone();
  stored.download_sha = Some(hash_bytes(DOWNLOAD));
  stored.editor_state = editor_state;
  stored.file_name = "Contract.docx".into();
  stored.file_path = path.to_string_lossy().into_owned();
  stored.key = session_key("matter", "entity", "property");
  stored.last_checkpoint_at = None;
  stored.last_local_sha = hash_bytes(local);
  Earlier {
    manager,
    sandbox,
    path,
    stored,
  }
}

fn go_on_with(manager: &mut SessionManager, stored: PersistedDesktopSession) {
  manager
    .session_ids_by_key
    .insert(stored.key.clone(), stored.id.clone());
  manager.sessions.insert(
    stored.id.clone(),
    desktop_session_for_test(stored, "earlier-token"),
  );
}

async fn open(
  manager: &mut SessionManager,
  request: OpenFileRequest,
) -> Result<OpenFileResponse, String> {
  manager
    .open_file(OpenDocument {
      account: &account(),
      request,
      prefetched_buffer: CURRENT.to_vec(),
    })
    .await
}

/// What the person was told about copies that are kept.
fn kept_notices(manager: &SessionManager) -> Vec<String> {
  let notices = manager.notices.lock().unwrap();
  notices
    .iter()
    .filter(|(_, body)| body.contains("Settings › Set-aside edits"))
    .map(|(title, _)| title.clone())
    .collect()
}

async fn reopen(local: &[u8], editor_state: EditorState) -> Reopened {
  let Earlier {
    mut manager,
    sandbox,
    path: earlier_path,
    stored,
  } = earlier(local, editor_state).await;
  go_on_with(&mut manager, stored);

  let opened = open(&mut manager, reopened_request()).await.unwrap();
  assert_eq!(opened.session_id, NEXT_ID);
  assert_eq!(manager.sessions.keys().collect::<Vec<_>>(), [NEXT_ID]);
  Reopened {
    manager,
    sandbox,
    earlier_path,
    next_path: PathBuf::from(opened.file_path),
  }
}

fn listed(manager: &SessionManager) -> Vec<String> {
  manager
    .recovery_snapshot()
    .edits
    .into_iter()
    .map(|edit| edit.file_name)
    .collect()
}

#[tokio::test]
async fn changes_that_never_arrived_stay_beside_the_current_version() {
  for editor_state in [
    EditorState::Closed,
    EditorState::Attached,
    EditorState::Unknown,
  ] {
    let Reopened {
      mut manager,
      sandbox,
      earlier_path,
      next_path,
    } = reopen(LOCAL_EDIT, editor_state).await;
    assert_ne!(next_path, earlier_path);
    assert_eq!(std::fs::read(&next_path).unwrap(), CURRENT);
    assert_eq!(listed(&manager), ["Contract.docx"], "{editor_state:?}");
    let (kept_title, kept_body) = manager.notices.lock().unwrap()[0].clone();
    assert!(kept_body.contains("Settings › Set-aside edits"));
    assert!(kept_body.contains("new version"));
    if editor_state == EditorState::Closed {
      assert_eq!(kept_title, "Edits set aside");
    } else {
      assert_eq!(kept_title, "Earlier edits kept");
      assert!(kept_body.contains("Contract.docx"));
      // An editor may still write to the earlier copy, so it stays in place.
      assert_eq!(std::fs::read(&earlier_path).unwrap(), LOCAL_EDIT);
    }

    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    let kept = manager
      .retired_sessions
      .iter()
      .find_map(|record| match &record.copy {
        CopyRetirement::Quarantined { path, .. } if record.session_id == EARLIER_ID => {
          Some(path.clone())
        }
        _ => None,
      })
      .expect("the earlier copy is set aside");
    assert!(kept.starts_with(manager.quarantine_root()));
    assert_eq!(std::fs::read(kept).unwrap(), LOCAL_EDIT);
    assert_eq!(listed(&manager), ["Contract.docx"], "{editor_state:?}");
    assert_eq!(std::fs::read(&next_path).unwrap(), CURRENT);
    assert_eq!(kept_notices(&manager), [kept_title]);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// The store may stop taking writes at any point of an opening.
#[tokio::test]
async fn a_document_opens_only_when_a_restart_would_know_its_copy() {
  let mut refusals = 0;
  let mut openings = 0;
  for allowed in 0..12 {
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(LOCAL_EDIT, EditorState::Closed).await;
    go_on_with(&mut manager, stored);
    manager.costs.refused_from.set(allowed).unwrap();
    OPENED_PATHS.take();
    let result = open(&mut manager, reopened_request()).await;
    let editors = OPENED_PATHS.take();
    match result {
      Err(_) => {
        refusals += 1;
        assert!(editors.is_empty(), "{allowed} writes: {editors:?}");
      }
      Ok(opened) => {
        openings += 1;
        assert_eq!(editors, [opened.file_path.as_str()]);
        let known = session_store::load_session_store(&manager.store_path)
          .await
          .sessions;
        assert!(
          known
            .iter()
            .any(|s| s.id == NEXT_ID && s.file_path == opened.file_path),
          "{allowed} writes"
        );
      }
    }
    if sandbox.exists() {
      std::fs::remove_dir_all(sandbox).unwrap();
    }
  }
  assert!(refusals > 1 && openings > 1, "{refusals} {openings}");
}

#[tokio::test]
async fn a_renamed_document_never_leaves_its_copy_under_an_unknown_name() {
  let mut refusals = 0;
  let mut openings = 0;
  for allowed in 0..8 {
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(LOCAL_EDIT, EditorState::Closed).await;
    go_on_with(&mut manager, stored);
    manager.persist_sessions_result().await.unwrap();
    manager.costs = Arc::default();
    manager.costs.refused_from.set(allowed).unwrap();
    let mut request = reopened_request();
    request.remote_session.session_id = EARLIER_ID.into();
    request.remote_session.file_name = "Agreement.docx".into();
    match open(&mut manager, request).await {
      Ok(opened) => {
        openings += 1;
        assert!(opened.already_open && opened.file_path.ends_with("Agreement.docx"));
      }
      Err(_) => refusals += 1,
    }
    let known = session_store::load_session_store(&manager.store_path)
      .await
      .sessions;
    let [session] = known.as_slice() else {
      panic!("{allowed} writes: {known:?}");
    };
    assert_eq!(session.file_path, manager.sessions[EARLIER_ID].file_path);
    assert_eq!(std::fs::read(&session.file_path).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
  assert!(refusals > 0 && openings > 0, "{refusals} {openings}");
}

/// The app is about to give the reopened copy the document's new name, and the
/// write that records it is refused.
async fn renaming(refusal: impl FnOnce(PathBuf) -> RefusedWrite) -> Earlier {
  let mut before = earlier(LOCAL_EDIT, EditorState::Closed).await;
  go_on_with(&mut before.manager, before.stored.clone());
  before.manager.persist_sessions_result().await.unwrap();
  let costs = SessionCosts::default();
  // The write before the renaming one still succeeds.
  costs.refused_from.set(1).unwrap();
  assert!(costs.refusal.set(refusal(before.path.clone())).is_ok());
  before.manager.costs = Arc::new(costs);
  before
}

fn renamed_request() -> OpenFileRequest {
  let mut request = reopened_request();
  request.remote_session.session_id = EARLIER_ID.into();
  request.remote_session.file_name = "Agreement.docx".into();
  request
}

async fn stored_paths(manager: &SessionManager) -> Vec<String> {
  session_store::load_session_store(&manager.store_path)
    .await
    .sessions
    .into_iter()
    .map(|session| session.file_path)
    .collect()
}

#[tokio::test]
async fn an_undone_rename_keeps_what_the_editor_saved_meanwhile() {
  let Earlier {
    mut manager,
    sandbox,
    path,
    ..
  } = renaming(RefusedWrite::EditorSaves).await;

  open(&mut manager, renamed_request()).await.unwrap_err();

  let renamed = path.with_file_name("Agreement.docx");
  assert_eq!(std::fs::read(&path).unwrap(), b"saved in the editor");
  assert_eq!(std::fs::read(&renamed).unwrap(), LOCAL_EDIT);
  let tracked = manager.sessions[EARLIER_ID].file_path.clone();
  assert_eq!(tracked, path.to_string_lossy());
  assert_eq!(stored_paths(&manager).await, [tracked.clone()]);

  // Two copies are no reason to refuse the document from then on.
  manager.costs = Arc::default();
  let opened = open(&mut manager, renamed_request()).await.unwrap();
  assert_eq!(opened.file_path, tracked);
  assert_eq!(manager.sessions[EARLIER_ID].file_name, "Contract.docx");
  assert_eq!(std::fs::read(&path).unwrap(), b"saved in the editor");
  assert_eq!(std::fs::read(&renamed).unwrap(), LOCAL_EDIT);
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn a_rename_the_store_already_holds_is_not_undone() {
  let Earlier {
    mut manager,
    sandbox,
    ..
  } = renaming(|_| RefusedWrite::AfterReplacing).await;

  open(&mut manager, renamed_request()).await.unwrap_err();

  let tracked = manager.sessions[EARLIER_ID].file_path.clone();
  assert_eq!(stored_paths(&manager).await, [tracked.clone()]);
  assert_eq!(std::fs::read(&tracked).unwrap(), LOCAL_EDIT);
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn an_answer_about_an_earlier_opening_does_not_end_the_edit() {
  let Earlier {
    mut manager,
    sandbox,
    stored,
    ..
  } = earlier(LOCAL_EDIT, EditorState::Closed).await;
  go_on_with(&mut manager, stored);
  let mut request = reopened_request();
  request.remote_session.session_id = EARLIER_ID.into();
  open(&mut manager, request).await.unwrap();

  let revoked = RemoteEnd::PermissionRevoked;
  manager
    .accept_probed_end(EARLIER_ID, "earlier-token", revoked)
    .await;
  assert!(manager.sessions.contains_key(EARLIER_ID));

  manager
    .accept_probed_end(EARLIER_ID, "next-token", revoked)
    .await;
  assert!(!manager.sessions.contains_key(EARLIER_ID));
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn only_a_document_the_person_still_has_takes_a_new_version() {
  for (end, uploadable) in [
    (RemoteEnd::Closed, true),
    (RemoteEnd::DocumentRemoved, false),
    (RemoteEnd::PermissionRevoked, false),
  ] {
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(LOCAL_EDIT, EditorState::Closed).await;
    go_on_with(&mut manager, stored);
    manager.close_remote_session(EARLIER_ID, end).await;
    let bodies: Vec<String> = manager
      .notices
      .lock()
      .unwrap()
      .iter()
      .map(|(_, body)| body.clone())
      .collect();
    let [body] = bodies.as_slice() else {
      panic!("{end:?}: {bodies:?}");
    };
    assert!(
      body.contains("Settings › Set-aside edits"),
      "{end:?}: {body}"
    );
    assert_eq!(body.contains("new version"), uploadable, "{end:?}: {body}");
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// An editor that saves by renaming hides the document for a moment.
#[tokio::test]
async fn a_copy_that_returns_after_its_editors_save_is_not_replaced() {
  let Earlier {
    mut manager,
    sandbox,
    path,
    stored,
  } = earlier(DOWNLOAD, EditorState::Attached).await;
  go_on_with(&mut manager, stored);
  let hidden = path.with_extension("saving");
  crate::local_store::rename_private(&path, &hidden).unwrap();
  crate::local_store::write_private_atomic(&hidden, LOCAL_EDIT).unwrap();

  let mut request = reopened_request();
  request.remote_session.session_id = EARLIER_ID.into();
  let opened = open(&mut manager, request).await.unwrap();
  assert!(!path.exists());
  crate::local_store::rename_private(&hidden, &path).unwrap();

  assert_eq!(std::fs::read(&opened.file_path).unwrap(), CURRENT);
  assert_eq!(std::fs::read(&path).unwrap(), LOCAL_EDIT);
  assert_eq!(listed(&manager), ["Contract.docx"]);
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn a_failed_opening_leaves_an_unconfirmed_copy_as_it_was() {
  let Earlier {
    mut manager,
    sandbox,
    path,
    stored,
  } = earlier(LOCAL_EDIT, EditorState::Closed).await;
  manager
    .unconfirmed_sessions
    .insert(EARLIER_ID.into(), stored);
  let mut request = reopened_request();
  // No file system takes a name this long.
  request.remote_session.file_name = format!("{}.docx", "a".repeat(400));
  assert!(open(&mut manager, request).await.is_err());
  assert!(
    manager.sessions.is_empty(),
    "no edit goes on without a token"
  );
  assert!(manager.unconfirmed_sessions.contains_key(EARLIER_ID));
  assert_eq!(std::fs::read(path).unwrap(), LOCAL_EDIT);
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn an_ended_edit_tells_once_where_its_copy_is() {
  for editor_state in [EditorState::Closed, EditorState::Attached] {
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(LOCAL_EDIT, editor_state).await;
    go_on_with(&mut manager, stored);
    manager
      .close_remote_session(EARLIER_ID, RemoteEnd::Closed)
      .await;
    // The app may be started again before the editor closes.
    manager.retired_sessions = session_store::load_session_store(&manager.store_path)
      .await
      .retired_sessions;
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    assert!(matches!(
      manager.retired_sessions[0].copy,
      CopyRetirement::Quarantined { .. }
    ));
    assert_eq!(
      kept_notices(&manager),
      ["Editing ended in stella"],
      "{editor_state:?}"
    );
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// The document is as it was downloaded, but a save of other text never got an
/// answer. That text is kept, so the person hears of it.
#[tokio::test]
async fn an_unanswered_save_that_was_undone_is_kept_and_announced() {
  // The store may stop taking writes at any point, and take them again later.
  for allowed in 0..5 {
    let Earlier {
      mut manager,
      sandbox,
      path,
      stored,
    } = earlier(DOWNLOAD, EditorState::Closed).await;
    UnansweredUpload::beside(&path, "earlier-token")
      .keep(LOCAL_EDIT.to_vec())
      .await
      .unwrap();
    go_on_with(&mut manager, stored);
    manager.costs.refused_from.set(allowed).unwrap();
    manager
      .close_remote_session(EARLIER_ID, RemoteEnd::Closed)
      .await;
    manager.costs = Arc::default();
    manager
      .retry_retired_sessions(RetirementPass::ObserveEditors)
      .await
      .unwrap();
    let CopyRetirement::Quarantined { path: kept, .. } =
      &manager.retired_sessions[0].copy
    else {
      panic!("the sent text is kept");
    };
    assert_eq!(std::fs::read(kept).unwrap(), LOCAL_EDIT);
    assert_eq!(kept_notices(&manager), ["Edits set aside"], "{allowed}");
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

#[tokio::test]
async fn an_unchanged_earlier_copy_leaves_nothing_behind() {
  let Reopened {
    manager,
    sandbox,
    earlier_path,
    next_path,
  } = reopen(DOWNLOAD, EditorState::Closed).await;
  assert!(!earlier_path.exists());
  assert_eq!(std::fs::read(next_path).unwrap(), CURRENT);
  assert!(listed(&manager).is_empty());
  let notices = manager.notices.lock().unwrap().clone();
  assert_eq!(
    notices,
    [(
      "Opened in stella desktop".to_string(),
      "Contract.docx is ready to edit. Save normally".to_string()
    )]
  );
  std::fs::remove_dir_all(sandbox).unwrap();
}

/// The keychain could not be read when the app started, so the earlier copy
/// waits without a session while its document is opened again.
async fn reopen_unconfirmed(session_id: &str, checkpointed_since: bool) -> Reopened {
  let Earlier {
    mut manager,
    sandbox,
    path: earlier_path,
    stored,
  } = earlier(LOCAL_EDIT, EditorState::Closed).await;
  manager
    .unconfirmed_sessions
    .insert(EARLIER_ID.into(), stored);

  let mut request = reopened_request();
  request.remote_session.session_id = session_id.into();
  request.remote_session.last_checkpoint_at =
    checkpointed_since.then(|| "2026-01-02T00:00:00Z".into());
  let opened = open(&mut manager, request).await.unwrap();
  assert_eq!(opened.session_id, session_id);
  assert_eq!(manager.sessions.keys().collect::<Vec<_>>(), [session_id]);
  assert!(manager.unconfirmed_sessions.is_empty());
  Reopened {
    manager,
    sandbox,
    earlier_path,
    next_path: PathBuf::from(opened.file_path),
  }
}

#[tokio::test]
async fn an_unconfirmed_copy_goes_on_when_its_edit_opens_again() {
  let Reopened {
    manager,
    sandbox,
    next_path,
    ..
  } = reopen_unconfirmed(EARLIER_ID, false).await;
  assert_eq!(std::fs::read(next_path).unwrap(), LOCAL_EDIT);
  assert_eq!(manager.sessions[EARLIER_ID].session_token, "next-token");
  assert!(listed(&manager).is_empty());
  std::fs::remove_dir_all(sandbox).unwrap();
}

#[tokio::test]
async fn an_unconfirmed_copy_is_set_aside_when_other_content_opens() {
  for (session_id, checkpointed_since) in [(NEXT_ID, false), (EARLIER_ID, true)] {
    let Reopened {
      mut manager,
      sandbox,
      earlier_path,
      next_path,
    } = reopen_unconfirmed(session_id, checkpointed_since).await;
    assert_ne!(next_path, earlier_path);
    assert_eq!(std::fs::read(&next_path).unwrap(), CURRENT);
    assert_eq!(listed(&manager), ["Contract.docx"]);
    // After a restart nobody knows yet whether an editor holds the copy.
    assert_eq!(std::fs::read(&earlier_path).unwrap(), LOCAL_EDIT);

    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    assert_eq!(std::fs::read(next_path).unwrap(), CURRENT);
    assert_eq!(listed(&manager), ["Contract.docx"]);
    let kept = manager
      .retired_sessions
      .iter()
      .find_map(|record| match &record.copy {
        CopyRetirement::Quarantined { path, .. } => Some(path.clone()),
        _ => None,
      })
      .expect("the copy is set aside");
    assert_eq!(std::fs::read(kept).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

#[test]
fn only_a_newer_version_is_named_and_an_older_server_names_none() {
  crate::i18n::init_en();
  let mut answer = serde_json::to_value(reopened_request().remote_session).unwrap();
  answer["newerVersionNumber"] = 3.into();
  let remote: OpenFileRemoteSession = serde_json::from_value(answer.clone()).unwrap();
  let note = newer_version_note(&remote).unwrap();
  assert!(note.contains("version 2") && note.contains("version 3"));

  answer.as_object_mut().unwrap().remove("newerVersionNumber");
  let remote: OpenFileRemoteSession = serde_json::from_value(answer).unwrap();
  assert_eq!(newer_version_note(&remote), None);
}

/// Saves an edit and gives the session stella's answer to it.
async fn save_answered(
  status: u16,
  body: serde_json::Value,
) -> (Arc<Mutex<SessionManager>>, PathBuf) {
  let (manager, fs, _) = idle_test_manager();
  let (base_url, _, server) = upload_server(vec![Some((status, body))]).await;
  let mut mgr = manager.lock().await;
  mgr.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
  let session = mgr.sessions.get_mut("idle-0").unwrap();
  session.api_base_url = base_url;
  session.editor_state = EditorState::Closed;
  let path = PathBuf::from(&session.file_path);
  crate::local_store::create_private_dir(path.parent().unwrap()).unwrap();
  crate::local_store::write_private_atomic(&path, LOCAL_EDIT).unwrap();
  fs.put(&path.to_string_lossy(), LOCAL_EDIT, 2);
  let input = mgr.prepare_checkpoint("idle-0").await.unwrap();
  let client = mgr.http_client.clone();
  let answer = SessionManager::do_sync_checkpoint(&client, fs.as_ref(), &input).await;
  drop(input.upload);
  mgr
    .apply_checkpoint("idle-0", input.fingerprint, input.generation, answer)
    .await;
  drop(mgr);
  server.abort();
  (manager, path)
}

#[tokio::test]
async fn an_edit_that_cannot_go_on_ends_says_why_and_keeps_its_copy() {
  for (status, code, title) in [
    (
      404,
      Some("desktop_edit_session_document_removed"),
      "Document moved or no longer available",
    ),
    (
      404,
      Some("desktop_edit_session_ended"),
      "Editing ended in stella",
    ),
    (
      409,
      Some("desktop_edit_session_ended"),
      "Editing ended in stella",
    ),
    (
      403,
      Some("desktop_edit_session_permission_revoked"),
      "You can no longer edit this document",
    ),
  ] {
    let body = serde_json::json!({ "code": code, "message": "refused" });
    let (manager, _) = save_answered(status, body).await;
    let mgr = manager.lock().await;
    assert!(!mgr.sessions.contains_key("idle-0"), "{title}");
    let notices = mgr.notices.lock().unwrap().clone();
    let [(shown, told)] = notices.as_slice() else {
      panic!("one ending is told once: {notices:?}");
    };
    assert_eq!(shown, title);
    assert!(told.contains("Settings › Set-aside edits"), "{told}");
    let kept = mgr
      .retired_sessions
      .iter()
      .find_map(|record| match &record.copy {
        CopyRetirement::Quarantined { path, .. } => Some(path.clone()),
        _ => None,
      })
      .expect("the copy is set aside");
    assert_eq!(std::fs::read(kept).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(mgr.store_path.parent().unwrap()).unwrap();
  }
}

#[tokio::test]
async fn an_edit_that_opening_again_would_continue_stays_open() {
  for (status, code) in [
    (401, Some("desktop_edit_session_token_expired")),
    (503, Some("unavailable")),
    // Storage that is busy for a moment, and a proxy's own answer.
    (409, None),
    (404, None),
  ] {
    let body = serde_json::json!({ "code": code, "message": "refused" });
    let (manager, path) = save_answered(status, body).await;
    let mgr = manager.lock().await;
    assert!(mgr.sessions.contains_key("idle-0"), "{status}");
    assert_eq!(std::fs::read(path).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(mgr.store_path.parent().unwrap()).unwrap();
  }
}
