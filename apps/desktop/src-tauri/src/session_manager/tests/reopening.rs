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

async fn reopen(local: &[u8], editor_state: EditorState) -> Reopened {
  crate::i18n::init_en();
  let sandbox =
    std::env::temp_dir().join(format!("desktop-reopen-{}", uuid::Uuid::new_v4()));
  let account = account();
  let mut manager = test_manager();
  manager.account_owner = Some(AccountOwner::for_account(&account));
  manager.store_path = sandbox.join("sessions.json");
  manager.edit_root = sandbox.join("editing");
  manager.open_file_probe = Arc::new(FixedOpenFileProbe(editor_state));

  let earlier_path = PathBuf::from(
    manager
      .write_managed_copy(EARLIER_ID, "Contract.docx", local)
      .await
      .unwrap(),
  );
  let key = session_key("matter", "entity", "property");
  let mut stored = persisted_session_for_test(EARLIER_ID);
  stored.account_owner = manager.account_owner.clone();
  stored.download_sha = Some(hash_bytes(DOWNLOAD));
  stored.editor_state = editor_state;
  stored.file_name = "Contract.docx".into();
  stored.file_path = earlier_path.to_string_lossy().into_owned();
  stored.key.clone_from(&key);
  stored.last_local_sha = hash_bytes(local);
  manager.sessions.insert(
    EARLIER_ID.into(),
    desktop_session_for_test(stored, "earlier-token"),
  );
  manager.session_ids_by_key.insert(key, EARLIER_ID.into());

  let opened = manager
    .open_file(OpenDocument {
      account: &account,
      request: reopened_request(),
      prefetched_buffer: CURRENT.to_vec(),
    })
    .await
    .unwrap();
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
    (404, None, "Editing ended in stella"),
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
    let (shown, told) = mgr.notices.lock().unwrap()[0].clone();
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
    (401, "desktop_edit_session_token_expired"),
    (503, "unavailable"),
  ] {
    let body = serde_json::json!({ "code": code, "message": "refused" });
    let (manager, path) = save_answered(status, body).await;
    let mgr = manager.lock().await;
    assert!(mgr.sessions.contains_key("idle-0"), "{status}");
    assert_eq!(std::fs::read(path).unwrap(), LOCAL_EDIT);
    std::fs::remove_dir_all(mgr.store_path.parent().unwrap()).unwrap();
  }
}
