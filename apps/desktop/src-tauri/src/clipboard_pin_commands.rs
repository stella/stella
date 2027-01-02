use crate::{
  account::{AccountRequest, AccountState, request_account},
  clipboard::{
    ClipboardAppState, HISTORY_EVENT,
    cloud::{Group, MAX_PACKET, Owner, Selection, Status},
  },
  local_window::ClipboardCaller,
  logging::best_effort,
  pin_transport::{self, Change, Packet},
  types::DesktopAccountIdentity,
};
use aes_gcm::{
  Aes256Gcm, Nonce,
  aead::{Aead, Generate, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use zeroize::Zeroizing;

const FAILED: &str = "pin sync unavailable";
const CHANGED: &str = "clipboard-pin-sync-changed";
const REFRESH: Duration = Duration::from_secs(60);
const COALESCE: Duration = Duration::from_millis(750);

fn owner_of(account: &AccountRequest) -> Owner {
  Owner {
    server: account.web_origin.clone(),
    user: account.identity.user_id.clone(),
    organization: account.identity.organization_id.clone(),
  }
}

async fn linked_account(
  accounts: &AccountState,
  expected: &DesktopAccountIdentity,
  server: &str,
) -> Result<AccountRequest, &'static str> {
  let account = request_account(accounts)
    .await
    .map_err(|_error| FAILED)?
    .ok_or(FAILED)?;
  if account.identity.user_id != expected.user_id
    || account.identity.organization_id != expected.organization_id
    || account.web_origin != server
  {
    return Err(FAILED);
  }
  Ok(account)
}

#[tauri::command]
pub async fn clipboard_pin_sync_status(
  _caller: ClipboardCaller,
  state: State<'_, ClipboardAppState>,
  accounts: State<'_, AccountState>,
  expected_identity: DesktopAccountIdentity,
  expected_server: String,
) -> Result<Selection, &'static str> {
  let account = linked_account(&accounts, &expected_identity, &expected_server).await?;
  Ok(
    state
      .lock()
      .map_err(|_error| FAILED)?
      .selection(&owner_of(&account)),
  )
}

#[tauri::command]
pub async fn clipboard_set_pin_sync(
  _caller: ClipboardCaller,
  app: AppHandle,
  expected_identity: DesktopAccountIdentity,
  expected_server: String,
  enabled: bool,
  group_ids: Vec<String>,
  previous_group_ids: Vec<String>,
) -> Result<Selection, &'static str> {
  let accounts = app.state::<AccountState>();
  let state = app.state::<ClipboardAppState>();
  let account = linked_account(&accounts, &expected_identity, &expected_server).await?;
  let owner = owner_of(&account);
  let mut manager = state.lock().map_err(|_error| FAILED)?;
  manager
    .configure_cloud(owner.clone(), enabled, &previous_group_ids, &group_ids)
    .map_err(|()| FAILED)?;
  let selection = manager.selection(&owner);
  drop(manager);
  // Hold the account lease through the selection commit.
  drop(account);
  Ok(selection)
}

pub(crate) fn start(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let state = app.state::<ClipboardAppState>();
    let wake = match state.lock() {
      Ok(manager) => manager.cloud_wake.clone(),
      Err(_error) => return,
    };
    loop {
      let enabled = state
        .lock()
        .is_ok_and(|manager| manager.cloud_owner().is_some());
      if enabled {
        tokio::select! {
          () = wake.notified() => tokio::time::sleep(COALESCE).await,
          () = tokio::time::sleep(REFRESH) => {}
        }
      } else {
        wake.notified().await;
        tokio::time::sleep(COALESCE).await;
      }
      let Some((owner, generation)) = state.lock().ok().and_then(|manager| {
        manager
          .cloud_owner()
          .cloned()
          .map(|owner| (owner, manager.cloud_generation))
      }) else {
        continue;
      };
      let status = synchronize(&app, &state, &owner)
        .await
        .unwrap_or(Status::Failed);
      if let Ok(mut manager) = state.lock()
        && manager.cloud_owner() == Some(&owner)
        && manager.cloud_generation == generation
        && manager.cloud_status != status
      {
        manager.cloud_status = status;
        drop(manager);
        best_effort(app.emit(CHANGED, ()), "cloud sync status was not announced");
      }
    }
  });
}

async fn synchronize(
  app: &AppHandle,
  state: &ClipboardAppState,
  owner: &Owner,
) -> Result<Status, ()> {
  // The account lease serializes configuration, sign-out and this exchange.
  // Never hold the history lock across a network request.
  let account = request_account(&app.state::<AccountState>())
    .await
    .map_err(|_error| ())?
    .ok_or(())?;
  if &owner_of(&account) != owner
    || state.lock().map_err(|_error| ())?.cloud_owner() != Some(owner)
  {
    return Err(());
  }
  let snapshot = pin_transport::receive(&account).await?;
  let (expected_ciphertext, remote) = match snapshot.envelope {
    Some(envelope) => {
      let groups = open(&envelope.ciphertext, envelope.key, &account.identity)?;
      (Some(envelope.ciphertext), groups)
    }
    None => (None, Vec::new()),
  };
  let (groups, changed, status) = {
    let mut manager = state.lock().map_err(|_error| ())?;
    manager.recover_submission(expected_ciphertext.as_deref(), &remote)?;
    manager.reconcile(&remote, chrono::Utc::now())?
  };
  if changed {
    best_effort(
      app.emit(HISTORY_EVENT, ()),
      "cloud groups were not announced",
    );
    best_effort(app.emit(CHANGED, ()), "cloud selection was not announced");
  }
  if groups == remote {
    return Ok(status);
  }
  let next = if groups.is_empty() {
    None
  } else {
    let bytes = Zeroizing::new(serde_json::to_vec(&groups).map_err(|_error| ())?);
    let publication = pin_transport::prepare(&account).await?;
    let packet = seal(&bytes, &account.identity, publication)?;
    state
      .lock()
      .map_err(|_error| ())?
      .record_submission(&packet.ciphertext)?;
    Some(packet)
  };
  pin_transport::submit(
    &account,
    Change::Sync {
      expected_ciphertext,
      next,
    },
  )
  .await?;
  state.lock().map_err(|_error| ())?.acknowledge(&groups)?;
  drop(account);
  Ok(status)
}

fn cipher(encoded: String) -> Result<Aes256Gcm, ()> {
  let encoded = Zeroizing::new(encoded);
  let key = Zeroizing::new(hex::decode(encoded.as_bytes()).map_err(|_error| ())?);
  Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_error| ())
}

fn associated_data(owner: &DesktopAccountIdentity) -> Result<Vec<u8>, ()> {
  serde_json::to_vec(&("stella-pins-v2", &owner.user_id, &owner.organization_id))
    .map_err(|_error| ())
}

fn open(
  encoded: &str,
  key: String,
  owner: &DesktopAccountIdentity,
) -> Result<Vec<Group>, ()> {
  let packet = STANDARD.decode(encoded).map_err(|_error| ())?;
  if packet.len() > MAX_PACKET || packet.len() < 29 {
    return Err(());
  }
  let (nonce, msg) = packet.split_at(12);
  let nonce = Nonce::try_from(nonce).map_err(|_error| ())?;
  let bytes = Zeroizing::new(
    cipher(key)?
      .decrypt(
        &nonce,
        Payload {
          msg,
          aad: &associated_data(owner)?,
        },
      )
      .map_err(|_error| ())?,
  );
  let groups: Vec<Group> = serde_json::from_slice(&bytes).map_err(|_error| ())?;
  if groups.is_empty() {
    return Err(());
  }
  Ok(groups)
}

fn seal(
  bytes: &[u8],
  owner: &DesktopAccountIdentity,
  publication: pin_transport::PublicationKey,
) -> Result<Packet, ()> {
  let nonce = Nonce::generate();
  let encrypted = cipher(publication.key)?
    .encrypt(
      &nonce,
      Payload {
        msg: bytes,
        aad: &associated_data(owner)?,
      },
    )
    .map_err(|_error| ())?;
  let mut combined = nonce.to_vec();
  combined.extend_from_slice(&encrypted);
  if combined.len() > MAX_PACKET {
    return Err(());
  }
  Ok(Packet {
    ciphertext: STANDARD.encode(combined),
    salt: publication.salt,
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn cloud_data_is_bound_to_the_linked_member() {
    let mut owner = DesktopAccountIdentity {
      user_id: "member".into(),
      organization_id: "firm".into(),
    };
    let key = "ab".repeat(32);
    let packet = seal(
      br#"[{"name":"Templates","pins":["one"]}]"#,
      &owner,
      pin_transport::PublicationKey {
        key: key.clone(),
        salt: "cd".repeat(32),
      },
    )
    .unwrap();
    let groups = open(&packet.ciphertext, key.clone(), &owner).unwrap();
    assert_eq!(groups.len(), 1);
    owner.organization_id = "other".into();
    assert!(open(&packet.ciphertext, key, &owner).is_err());
  }
}
