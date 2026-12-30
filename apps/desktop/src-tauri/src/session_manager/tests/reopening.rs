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
      organization_name: None,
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

/// One edit can leave a second copy while its first still waits for the editor.
#[tokio::test]
async fn the_notice_is_kept_on_the_copy_it_was_given_for() {
  let Earlier {
    mut manager,
    sandbox,
    path,
    stored,
  } = earlier(LOCAL_EDIT, EditorState::Attached).await;
  let mut first = stored.clone();
  first.file_path = manager
    .write_managed_copy("Contract.docx", LOCAL_EDIT)
    .await
    .unwrap();
  manager.retired_sessions.push(
    RetiredSession::plan(
      first,
      CheckpointLanding::Unconfirmed,
      &manager.quarantine_root(),
    )
    .unwrap(),
  );
  go_on_with(&mut manager, stored);
  open(&mut manager, reopened_request()).await.unwrap();

  assert_eq!(kept_notices(&manager), ["Earlier edits kept"]);
  let noticed: Vec<_> = manager
    .retired_sessions
    .iter()
    .map(|record| match &record.copy {
      CopyRetirement::Pending { source, .. } => (*source == path, record.notice),
      copy => panic!("The copy did not wait for its editor: {copy:?}"),
    })
    .collect();
  assert_eq!(
    noticed,
    [(false, KeptNotice::Due), (true, KeptNotice::Given)]
  );
  std::fs::remove_dir_all(sandbox).unwrap();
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

/// The editor may have the copy open, so nothing moves it: whatever the editor
/// saves next lands where the app and a restart look for it.
#[tokio::test]
async fn a_renamed_document_goes_on_under_the_name_its_editor_knows() {
  let mut refusals = 0;
  let mut openings = 0;
  for allowed in 0..8 {
    let Earlier {
      mut manager,
      sandbox,
      path,
      stored,
    } = earlier(LOCAL_EDIT, EditorState::Attached).await;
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
        assert!(opened.already_open);
        assert_eq!(Path::new(&opened.file_path), path);
      }
      Err(_) => refusals += 1,
    }
    let known = session_store::load_session_store(&manager.store_path)
      .await
      .sessions;
    let [session] = known.as_slice() else {
      panic!("{allowed} writes: {known:?}");
    };
    assert_eq!(Path::new(&session.file_path), path);
    let running = &manager.sessions[EARLIER_ID];
    assert_eq!(Path::new(&running.file_path), path);
    assert_eq!(running.file_name, "Contract.docx");
    assert_eq!(std::fs::read(&path).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
  assert!(refusals > 0 && openings > 0, "{refusals} {openings}");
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
  let stale = manager
    .accept_probed_end(EARLIER_ID, "earlier-token", revoked)
    .await;
  assert!(stale == RemoteClose::Outdated, "the listener goes on");
  assert!(manager.sessions.contains_key(EARLIER_ID));

  let current = manager
    .accept_probed_end(EARLIER_ID, "next-token", revoked)
    .await;
  assert!(current == RemoteClose::Closed);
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

#[tokio::test]
async fn a_copy_shares_its_place_with_no_other_document_or_edit_of_its_name() {
  for entity_id in ["entity", "another document"] {
    let Earlier {
      mut manager,
      sandbox,
      path,
      stored,
    } = earlier(LOCAL_EDIT, EditorState::Attached).await;
    go_on_with(&mut manager, stored);
    let mut request = reopened_request();
    request.entity_id = entity_id.into();
    let opened = open(&mut manager, request).await.unwrap();

    assert!(!opened.already_open);
    let next = Path::new(&opened.file_path);
    assert_eq!(next.file_name(), path.file_name());
    assert_ne!(next.parent(), path.parent(), "{entity_id}");
    assert_eq!(std::fs::read(next).unwrap(), CURRENT);
    assert_eq!(std::fs::read(&path).unwrap(), LOCAL_EDIT, "{entity_id}");
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// Releases before this one gave a reopened copy the document's new name.
#[tokio::test]
async fn a_copy_an_earlier_release_renamed_still_opens() {
  for document_name in ["Agreement.docx", "Renamed again.docx"] {
    let Earlier {
      mut manager,
      sandbox,
      path,
      mut stored,
    } = earlier(LOCAL_EDIT, EditorState::Closed).await;
    let renamed = path.with_file_name("Agreement.docx");
    std::fs::rename(&path, &renamed).unwrap();
    stored.file_name = "Agreement.docx".into();
    stored.file_path = renamed.to_string_lossy().into_owned();
    go_on_with(&mut manager, stored);
    let mut request = reopened_request();
    request.remote_session.session_id = EARLIER_ID.into();
    request.remote_session.file_name = document_name.into();
    let opened = open(&mut manager, request).await.unwrap();

    assert!(opened.already_open);
    assert_eq!(Path::new(&opened.file_path), renamed);
    assert_eq!(std::fs::read(&renamed).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// Nothing is left to keep unless the editor writes the document again.
#[tokio::test]
async fn a_missing_copy_is_promised_only_once_it_is_kept() {
  for returns in [false, true] {
    let Earlier {
      mut manager,
      sandbox,
      path,
      stored,
    } = earlier(LOCAL_EDIT, EditorState::Attached).await;
    go_on_with(&mut manager, stored);
    std::fs::remove_file(&path).unwrap();
    manager
      .close_remote_session(EARLIER_ID, RemoteEnd::Closed)
      .await;
    assert!(kept_notices(&manager).is_empty());
    assert_eq!(manager.notices.lock().unwrap().len(), 1);

    if returns {
      crate::local_store::write_private_atomic(&path, LOCAL_EDIT).unwrap();
    }
    manager.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    // Only a file missing twice in a row is given up.
    for _ in 0..2 {
      manager
        .retry_retired_sessions(RetirementPass::ObserveEditors)
        .await
        .unwrap();
    }
    assert_eq!(listed(&manager).len(), usize::from(returns));
    assert_eq!(kept_notices(&manager).len(), usize::from(returns));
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
  // The same edit may hold a newer save, which the copy must not replace.
  for session_id in [NEXT_ID, EARLIER_ID] {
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
    request.remote_session.session_id = session_id.into();
    request.remote_session.last_checkpoint_at = Some("2026-01-02T00:00:00Z".into());
    // No file system takes a name this long.
    request.remote_session.file_name = format!("{}.docx", "a".repeat(400));
    assert!(open(&mut manager, request).await.is_err());
    assert!(
      manager.sessions.is_empty(),
      "{session_id}: the copy may not be uploaded"
    );
    assert!(manager.unconfirmed_sessions.contains_key(EARLIER_ID));
    assert_eq!(std::fs::read(path).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

#[tokio::test]
async fn an_edit_from_an_older_version_says_which_one_is_current() {
  for (session_id, already_open) in [(EARLIER_ID, true), (NEXT_ID, false)] {
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(DOWNLOAD, EditorState::Closed).await;
    go_on_with(&mut manager, stored);
    let mut request = reopened_request();
    request.remote_session.session_id = session_id.into();
    request.remote_session.newer_version_number = Some(3);
    let opened = open(&mut manager, request).await.unwrap();
    assert_eq!(opened.already_open, already_open);
    let notices = manager.notices.lock().unwrap().clone();
    let named = notices
      .iter()
      .filter(|(_, body)| body.contains("version 3 is now current"));
    assert_eq!(named.count(), 1, "{notices:?}");
    std::fs::remove_dir_all(sandbox).unwrap();
  }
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

type Answer = (u16, &'static str);

/// What a server before this release says of an edit that has ended, whether or
/// not its document is still there.
const OLDER_SERVER_ENDED: Answer =
  (404, r#"{"message":"Desktop edit session not found."}"#);

/// What the app is doing when it learns of the edit's end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
  Waiting,
  Saving,
  Finishing,
}

struct AfterStep {
  manager: Arc<Mutex<SessionManager>>,
  root: PathBuf,
  asked: Vec<&'static str>,
}

/// Takes one step with a server that refuses it with `refusal` and answers the
/// status question with `status`. `reopened`: the document is opened again
/// while that question is on its way.
async fn step_refused(
  step: Step,
  refusal: Answer,
  status: Answer,
  reopened: bool,
) -> AfterStep {
  use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
  };
  let (manager, fs, _) = idle_test_manager();
  let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
  let answer = |name: &'static str, (code, body): Answer| {
    let asked = Arc::clone(&asked);
    move || {
      asked.lock().unwrap().push(name);
      (StatusCode::from_u16(code).unwrap(), body)
    }
  };
  let save = answer("save", refusal);
  let finish = answer("finish", refusal);
  let status = answer("status", status);
  let opener = Arc::clone(&manager);
  let router = Router::new()
    .route(
      "/v1/desktop-edit-sessions/{id}/checkpoint",
      // An answer before the whole document is read would cut the upload off.
      post(move |_: axum::body::Bytes| async move { save() }),
    )
    .route(
      "/v1/desktop-edit-sessions/{id}/finalize",
      post(move |_: axum::body::Bytes| async move { finish() }),
    )
    .route(
      "/v1/desktop-edit-sessions/{id}/status",
      get(move || async move {
        if reopened {
          let mut remote = reopened_request().remote_session;
          remote.session_id = "idle-0".into();
          let mut mgr = opener.lock().await;
          mgr.sessions.get_mut("idle-0").unwrap().reopen(&remote);
          drop(mgr);
        }
        status()
      }),
    );
  let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let base_url = format!("http://{}", listener.local_addr().unwrap());
  let server = tokio::spawn(async move {
    axum::serve(listener, router).await.unwrap();
  });

  let root = {
    let mut mgr = manager.lock().await;
    mgr.open_file_probe = Arc::new(FixedOpenFileProbe(EditorState::Closed));
    let session = mgr.sessions.get_mut("idle-0").unwrap();
    session.api_base_url = base_url;
    session.editor_state = EditorState::Closed;
    let path = PathBuf::from(&session.file_path);
    crate::local_store::create_private_dir(path.parent().unwrap()).unwrap();
    crate::local_store::write_private_atomic(&path, LOCAL_EDIT).unwrap();
    let observed = fs.put(&session.file_path, LOCAL_EDIT, 2);
    if step != Step::Saving {
      session.last_checkpoint_sha = Some(hash_bytes(LOCAL_EDIT));
      session.last_local_sha = hash_bytes(LOCAL_EDIT);
      session.last_observed_file = Some(observed);
    }
    if step == Step::Finishing {
      session.phase.ask_to_finish(true);
    }
    mgr.store_path.parent().unwrap().to_path_buf()
  };
  if step == Step::Waiting {
    crate::sse::follow_remote_status(&manager, "idle-0").await;
  } else {
    retry_session(Arc::clone(&manager), "idle-0").await;
  }
  server.abort();
  let asked = asked.lock().unwrap().clone();
  AfterStep {
    manager,
    root,
    asked,
  }
}

#[tokio::test]
async fn an_edit_an_older_server_has_ended_leaves_the_list_and_keeps_its_copy() {
  let closed = (
    409,
    r#"{"message":"Desktop edit session is already closed."}"#,
  );
  for (step, refusal, asked) in [
    (Step::Waiting, OLDER_SERVER_ENDED, vec!["status"]),
    (Step::Saving, OLDER_SERVER_ENDED, vec!["save", "status"]),
    (Step::Saving, closed, vec!["save", "status"]),
    (
      Step::Finishing,
      OLDER_SERVER_ENDED,
      vec!["finish", "status"],
    ),
    (Step::Finishing, closed, vec!["finish", "status"]),
  ] {
    let after = step_refused(step, refusal, OLDER_SERVER_ENDED, false).await;
    assert_eq!(after.asked, asked, "{step:?}");
    let mgr = after.manager.lock().await;
    assert!(!mgr.sessions.contains_key("idle-0"), "{step:?} {refusal:?}");
    assert_eq!(kept_notices(&mgr), ["Editing ended in stella"], "{step:?}");
    assert_eq!(mgr.notices.lock().unwrap().len(), 1, "{step:?}");
    let kept = mgr
      .retired_sessions
      .iter()
      .find_map(|record| match &record.copy {
        CopyRetirement::Quarantined { path, .. } => Some(path.clone()),
        _ => None,
      })
      .expect("the copy is set aside");
    drop(mgr);
    assert_eq!(std::fs::read(kept).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(after.root).unwrap();
  }
}

#[tokio::test]
async fn an_answer_that_is_not_stellas_ends_no_edit() {
  for status in [
    (404, r#"{"message":"Not Found"}"#),
    (404, ""),
    (404, "<body>404 Not Found</body>"),
    (
      404,
      r#"{"code":"NOT_FOUND","message":"Desktop edit session not found."}"#,
    ),
    (502, r#"{"message":"Desktop edit session not found."}"#),
    (200, r#"{"status":"open"}"#),
  ] {
    for (step, asked) in [
      (Step::Waiting, vec!["status"]),
      (Step::Saving, vec!["save", "status"]),
      (Step::Finishing, vec!["finish", "status"]),
    ] {
      let after = step_refused(step, OLDER_SERVER_ENDED, status, false).await;
      assert_eq!(after.asked, asked, "{step:?} {status:?}");
      let mgr = after.manager.lock().await;
      let session = &mgr.sessions["idle-0"];
      assert_eq!(std::fs::read(&session.file_path).unwrap(), LOCAL_EDIT);
      drop(mgr);
      std::fs::remove_dir_all(after.root).unwrap();
    }
  }
}

#[tokio::test]
async fn an_older_servers_answer_about_an_earlier_opening_ends_no_edit() {
  for step in [Step::Waiting, Step::Saving, Step::Finishing] {
    let after = step_refused(step, OLDER_SERVER_ENDED, OLDER_SERVER_ENDED, true).await;
    let mgr = after.manager.lock().await;
    let session = &mgr.sessions["idle-0"];
    assert_eq!(session.last_error, None, "{step:?}");
    assert_eq!(std::fs::read(&session.file_path).unwrap(), LOCAL_EDIT);
    drop(mgr);
    std::fs::remove_dir_all(after.root).unwrap();
  }
}

const TAKEN_OVER: Answer = (
  409,
  r#"{"code":"desktop_edit_session_taken_over","message":"moved"}"#,
);

#[tokio::test]
async fn an_edit_gets_one_listener_and_keeps_it() {
  let Earlier {
    mut manager,
    sandbox,
    stored,
    ..
  } = earlier(LOCAL_EDIT, EditorState::Closed).await;
  go_on_with(&mut manager, stored);
  let manager = Arc::new(Mutex::new(manager));
  // Held to the end: the listener waits for it, so it never connects.
  let mut mgr = manager.lock().await;
  mgr.ensure_sse_listener(&manager, EARLIER_ID);
  let started = mgr.sessions[EARLIER_ID].sse_listener.as_ref();
  let started = started.expect("the session holds its listener").id();
  tokio::task::yield_now().await;
  mgr.ensure_sse_listener(&manager, EARLIER_ID);
  let session = mgr.sessions.get_mut(EARLIER_ID).unwrap();
  let listener = session.sse_listener.take().unwrap();
  assert_eq!(listener.id(), started);
  assert!(!listener.is_finished(), "it goes on listening");
  listener.abort();
  assert!(listener.await.unwrap_err().is_cancelled());
  drop(mgr);
  std::fs::remove_dir_all(sandbox).unwrap();
}

/// The listener stops with the edit whose end it reports, and must first store
/// that end: the next start reads it from there.
#[tokio::test]
async fn an_end_the_listener_hears_of_is_stored_before_it_stops() {
  use axum::{Router, body::Body, http::StatusCode, routing::get};
  use futures_util::StreamExt;
  let refused = (404, "");
  let nothing = (200, "");
  for (events, status, taken_over) in [
    (refused, OLDER_SERVER_ENDED, false),
    (refused, TAKEN_OVER, true),
    (
      (200, "data: {\"type\":\"session-closed\",\"data\":{}}\n\n"),
      nothing,
      false,
    ),
    (
      (
        200,
        "data: {\"type\":\"session-taken-over\",\"data\":{\"message\":\"moved\"}}\n\n",
      ),
      nothing,
      true,
    ),
  ] {
    // An answered stream stays open after its event, as stella's does.
    let answer = |(code, body): Answer| {
      get(move || async move {
        let first = futures_util::stream::iter([Ok::<_, std::io::Error>(body)]);
        let body = if code == 200 {
          Body::from_stream(first.chain(futures_util::stream::pending()))
        } else {
          Body::from(body)
        };
        (StatusCode::from_u16(code).unwrap(), body)
      })
    };
    let router = Router::new()
      .route("/v1/desktop-edit-sessions/{id}/events", answer(events))
      .route("/v1/desktop-edit-sessions/{id}/status", answer(status));
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move {
      axum::serve(socket, router).await.unwrap();
    });
    let Earlier {
      mut manager,
      sandbox,
      stored,
      ..
    } = earlier(LOCAL_EDIT, EditorState::Closed).await;
    go_on_with(&mut manager, stored);
    manager.sessions.get_mut(EARLIER_ID).unwrap().api_base_url = base_url;
    let manager = Arc::new(Mutex::new(manager));
    // The session holds the listener's own handle, as in the app: ending the
    // session decides by it whether to stop that task. Stopped or finished, the
    // task lets go of `ending`.
    let (ending, ended) = tokio::sync::oneshot::channel::<()>();
    let listener = crate::sse::follow_events(Arc::clone(&manager), EARLIER_ID.into());
    let mut mgr = manager.lock().await;
    mgr.sessions.get_mut(EARLIER_ID).unwrap().sse_listener =
      Some(tokio::spawn(async move {
        let _ending = ending;
        listener.await;
      }));
    drop(mgr);
    tokio::time::timeout(Duration::from_secs(30), ended)
      .await
      .expect("the listener stops")
      .expect_err("nothing is sent");
    server.abort();

    let mut mgr = manager.lock().await;
    assert_eq!(
      mgr.notices.lock().unwrap().len(),
      1,
      "{events:?} {status:?}"
    );
    let on_disk = session_store::load_session_store(&mgr.store_path).await;
    if taken_over {
      assert!(on_disk.sessions[0].takeover_detected, "{events:?}");
      assert!(on_disk.retired_sessions.is_empty(), "{events:?}");
      // A finalize may have asked for the status while the listener heard of it.
      mgr
        .accept_probed_takeover(EARLIER_ID, "earlier-token", "moved")
        .await;
      assert_eq!(mgr.notices.lock().unwrap().len(), 1, "{events:?}");
    } else {
      assert!(on_disk.sessions.is_empty(), "{events:?}");
      assert!(
        matches!(
          on_disk.retired_sessions[0].copy,
          CopyRetirement::Quarantined { .. }
        ),
        "{events:?}"
      );
      assert_eq!(listed(&mgr), ["Contract.docx"], "{events:?}");
    }
    drop(mgr);
    std::fs::remove_dir_all(sandbox).unwrap();
  }
}

/// The save whose reply was lost may be what moved the edit, so a refusal
/// without a reason and a "taken over" status do not end it. Sent once more,
/// it is recognised.
#[tokio::test]
async fn a_lost_reply_is_not_read_as_a_takeover() {
  use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
  };
  let stored_save = r#"{"checkpointedAt":"2026-01-01T00:00:00Z","noop":true,"rotatedSessionToken":"recovered"}"#;
  let mut saves = [(409, r#"{"message":"busy"}"#), (200, stored_save)].into_iter();
  let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
  let (saved, probed) = (Arc::clone(&asked), Arc::clone(&asked));
  let save = move || {
    saved.lock().unwrap().push("save");
    let (code, body) = saves.next().expect("an expected save");
    (
      StatusCode::from_u16(code).unwrap(),
      [("content-type", "application/json")],
      body,
    )
  };
  let router = Router::new()
    .route(
      "/v1/desktop-edit-sessions/{id}/checkpoint",
      post({
        let save = Arc::new(std::sync::Mutex::new(save));
        move |_: axum::body::Bytes| async move { (save.lock().unwrap())() }
      }),
    )
    .route(
      "/v1/desktop-edit-sessions/{id}/status",
      get(move || async move {
        probed.lock().unwrap().push("status");
        let (code, body) = TAKEN_OVER;
        (StatusCode::from_u16(code).unwrap(), body)
      }),
    );
  let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let base_url = format!("http://{}", socket.local_addr().unwrap());
  let server = tokio::spawn(async move {
    axum::serve(socket, router).await.unwrap();
  });
  let Earlier {
    mut manager,
    sandbox,
    path,
    stored,
  } = earlier(LOCAL_EDIT, EditorState::Closed).await;
  UnansweredUpload::beside(&path, "earlier-token")
    .keep(LOCAL_EDIT.to_vec())
    .await
    .unwrap();
  go_on_with(&mut manager, stored);
  manager.sessions.get_mut(EARLIER_ID).unwrap().api_base_url = base_url;
  let manager = Arc::new(Mutex::new(manager));

  retry_session(Arc::clone(&manager), EARLIER_ID).await;
  let mgr = manager.lock().await;
  assert!(!mgr.sessions[EARLIER_ID].phase.taken_over());
  drop(mgr);
  assert_eq!(std::fs::read(&path).unwrap(), LOCAL_EDIT);
  retry_session(Arc::clone(&manager), EARLIER_ID).await;
  server.abort();
  let mgr = manager.lock().await;
  let session = &mgr.sessions[EARLIER_ID];
  assert_eq!(session.last_error, None);
  assert_eq!(session.session_token, "recovered");
  assert_eq!(session.last_checkpoint_sha, Some(hash_bytes(LOCAL_EDIT)));
  assert_eq!(*asked.lock().unwrap(), ["save", "status", "save"]);
  drop(mgr);
  std::fs::remove_dir_all(sandbox).unwrap();
}
