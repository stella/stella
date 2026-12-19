use crate::{
  account::{AccountRequest, AccountState, request_account},
  clipboard::ClipboardAppState,
  i18n::t,
  local_window::ClipboardCaller,
  pin_transport::{self, Change},
  types::DesktopAccountIdentity,
};
use aes_gcm::{
  Aes256Gcm, Key, Nonce,
  aead::{Aead, Generate, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use zeroize::Zeroizing;

const FAILED: &str = "pin sync unavailable";
const MAX_PACKET: usize = 65_536;

struct Publication {
  group_ids: Vec<String>,
  revision: u32,
}

#[tauri::command]
pub async fn clipboard_publish_pins(
  caller: ClipboardCaller,
  app: AppHandle,
  state: State<'_, ClipboardAppState>,
  expected_identity: DesktopAccountIdentity,
  expected_server: String,
  group_ids: Vec<String>,
  revision: u32,
) -> Result<(), &'static str> {
  let accounts = app.state::<AccountState>();
  sync_pins(
    &caller,
    &app,
    &state,
    &accounts,
    expected_identity,
    expected_server,
    Some(Publication {
      group_ids,
      revision,
    }),
  )
  .await
}

#[tauri::command]
pub async fn clipboard_remove_pins(
  caller: ClipboardCaller,
  app: AppHandle,
  state: State<'_, ClipboardAppState>,
  accounts: State<'_, AccountState>,
  expected_identity: DesktopAccountIdentity,
  expected_server: String,
) -> Result<(), &'static str> {
  sync_pins(
    &caller,
    &app,
    &state,
    &accounts,
    expected_identity,
    expected_server,
    None,
  )
  .await
}

#[tauri::command]
pub async fn clipboard_receive_pins(
  _caller: ClipboardCaller,
  accounts: State<'_, AccountState>,
  expected_identity: DesktopAccountIdentity,
  expected_server: String,
) -> Result<pin_transport::Snapshot, &'static str> {
  let account = linked_account(&accounts, &expected_identity, &expected_server).await?;
  pin_transport::receive(&account)
    .await
    .map_err(|_error| FAILED)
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

async fn sync_pins(
  caller: &ClipboardCaller,
  app: &AppHandle,
  state: &ClipboardAppState,
  accounts: &AccountState,
  expected: DesktopAccountIdentity,
  server: String,
  selection: Option<Publication>,
) -> Result<(), &'static str> {
  let linked = || linked_account(accounts, &expected, &server);
  let email = linked().await?.account.email.clone();
  let prompt = if let Some(selected) = &selection {
    let names = state
      .lock()
      .map_err(|_error| FAILED)?
      .pin_group_names(caller, &selected.group_ids, selected.revision)
      .ok_or(FAILED)?;
    format!(
      "{}\n{}\n\n{}",
      t("clipboard.pinSync.nativeConfirm"),
      t("clipboard.pinSync.snapshot"),
      names
        .iter()
        .map(|name| format!("{name:?}"))
        .collect::<Vec<_>>()
        .join("\n")
    )
  } else {
    t("clipboard.pinSync.removeDescription").to_string()
  };
  let (tx, rx) = tokio::sync::oneshot::channel();
  app
    .dialog()
    .message(format!("{email}\n{server}\n\n{prompt}"))
    .buttons(MessageDialogButtons::OkCancel)
    .show(move |approved| {
      let _result = tx.send(approved);
    });
  if !rx.await.unwrap_or(false) {
    return Err(FAILED);
  }
  // Acquire the account lease again after confirmation, and check the
  // revision under the same lock as the final membership projection.
  let account = linked().await?;
  let Some(selected) = selection else {
    return pin_transport::submit(&account, Change::Remove)
      .await
      .map_err(|_error| FAILED);
  };
  let bytes = state
    .lock()
    .map_err(|_error| FAILED)?
    .pin_bytes(caller, &selected.group_ids, selected.revision)
    .ok_or(FAILED)?;
  let (packet, code) = seal(&bytes, &expected)?;
  drop(bytes);
  pin_transport::submit(&account, packet)
    .await
    .map_err(|_error| FAILED)?;
  drop(account);
  // A native sheet keeps the key out of the webview, IPC and system clipboard.
  app
    .dialog()
    .message(format!(
      "{}\n\n{}",
      t("clipboard.pinSync.codeHelp"),
      code
        .as_bytes()
        .chunks(8)
        .map(|part| std::str::from_utf8(part).map_err(|_error| FAILED))
        .collect::<Result<Vec<_>, _>>()?
        .join(" ")
    ))
    .title(t("clipboard.pinSync.codeTitle"))
    .show(|_| {});
  Ok(())
}

fn seal(
  bytes: &[u8],
  owner: &DesktopAccountIdentity,
) -> Result<(Change, Zeroizing<String>), &'static str> {
  let key = Zeroizing::new(<[u8; 32]>::from(Key::<Aes256Gcm>::generate()));
  let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_error| FAILED)?;
  let nonce = Nonce::generate();
  let aad =
    serde_json::to_vec(&("stella-pins-v2", &owner.user_id, &owner.organization_id))
      .map_err(|_error| FAILED)?;
  let encrypted = cipher
    .encrypt(
      &nonce,
      Payload {
        msg: bytes,
        aad: &aad,
      },
    )
    .map_err(|_error| FAILED)?;
  let mut combined = nonce.to_vec();
  combined.extend_from_slice(&encrypted);
  if combined.len() > MAX_PACKET {
    return Err(FAILED);
  }
  Ok((
    Change::Replace {
      ciphertext: STANDARD.encode(combined),
    },
    Zeroizing::new(hex::encode(&key[..])),
  ))
}
