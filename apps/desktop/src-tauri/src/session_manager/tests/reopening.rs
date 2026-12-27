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
    if editor_state != EditorState::Closed {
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
  std::fs::remove_dir_all(sandbox).unwrap();
}
