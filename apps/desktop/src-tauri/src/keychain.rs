//! OS keychain storage for desktop edit session tokens.
//!
//! Each session token is stored as a separate keychain entry under the
//! build profile's service name, keyed by `session:<sessionId>`. This keeps
//! tokens out of the JSON session store on disk without letting development
//! builds claim production entries.

use std::{
  collections::HashMap,
  error::Error as StdError,
  fmt,
  sync::{Mutex, OnceLock},
};

use crate::config::KEYCHAIN_SERVICE_NAME;
use crate::logging::with_cause_logged;
use keyring_core::{Entry, Error};

const ACCOUNT_CONNECTION_KEY: &str = "account:connection:v1";
const LEGACY_REGISTRY_ACCOUNT_KEY: &str = "registry:account:v1";
const ACCOUNT_EXPIRED_KEY: &str = "account:expired:v1";
const ACCOUNT_DEVICE_KEY: &str = "account:device-key:pkcs8:v1";
const ACCOUNT_ROTATION_KEY: &str = "account:rotation:v1";
const ACCOUNT_KEYS_TO_DELETE: [&str; 4] = [
  LEGACY_REGISTRY_ACCOUNT_KEY,
  ACCOUNT_ROTATION_KEY,
  ACCOUNT_EXPIRED_KEY,
  ACCOUNT_CONNECTION_KEY,
];

fn delete_named_credential(key: &str) -> Result<(), String> {
  match named_entry(key)?.delete_credential() {
    Ok(()) | Err(Error::NoEntry) => Ok(()),
    Err(_) => Err("Could not remove desktop account from Keychain".to_string()),
  }
}

fn delete_account_keys(
  mut delete: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
  let mut failure = None;
  // Retain the owner for a retry if any other deletion failed. The
  // device key has already been removed by device_proof::unlink.
  for key in ACCOUNT_KEYS_TO_DELETE {
    if key == ACCOUNT_CONNECTION_KEY && failure.is_some() {
      break;
    }
    if let Err(error) = delete(key)
      && failure.is_none()
    {
      failure = Some(error);
    }
  }
  failure.map_or(Ok(()), Err)
}

// Migration cleanup only: a failure here must never block the current
// account record from being read or written.
fn delete_legacy_registry_account() {
  if let Err(error) = delete_named_credential(LEGACY_REGISTRY_ACCOUNT_KEY) {
    tracing::warn!(error = %error, "legacy registry account cleanup failed");
  }
}

pub async fn delete_account_connection() -> Result<(), String> {
  tokio::task::spawn_blocking(|| delete_account_keys(delete_named_credential))
    .await
    .map_err(with_cause_logged("Account Keychain task failed"))?
}

pub async fn store_account_connection(value: String) -> Result<(), String> {
  tokio::task::spawn_blocking(move || {
    delete_legacy_registry_account();
    named_entry(ACCOUNT_CONNECTION_KEY)?
      .set_password(&value)
      .map_err(with_cause_logged(
        "Could not save desktop account in Keychain",
      ))
  })
  .await
  .map_err(with_cause_logged("Account Keychain task failed"))?
}

/// Reads the linked account payload synchronously for headless CLI modes.
pub(crate) fn get_account_connection_sync() -> Result<Option<String>, String> {
  match named_entry(ACCOUNT_CONNECTION_KEY)?.get_password() {
    Ok(value) => Ok(Some(value)),
    Err(Error::NoEntry) => Ok(None),
    Err(_) => Err("Account Keychain read failed".to_string()),
  }
}

fn local_mcp_consent_key(namespace: &str) -> String {
  format!("local-mcp:consent:v1:{namespace}")
}

/// Reads the per-account local MCP consent JSON stored directly in the OS
/// Keychain (preventing on-disk ciphertext rollback).
pub(crate) fn get_local_mcp_consent(namespace: &str) -> Result<Option<String>, String> {
  match named_entry(&local_mcp_consent_key(namespace))?.get_password() {
    Ok(value) => Ok(Some(value)),
    Err(Error::NoEntry) => Ok(None),
    Err(_) => Err("Local MCP Keychain read failed".to_string()),
  }
}

/// Persists the per-account local MCP consent JSON in the OS Keychain.
pub(crate) fn set_local_mcp_consent(
  namespace: &str,
  value: &str,
) -> Result<(), String> {
  named_entry(&local_mcp_consent_key(namespace))?
    .set_password(value)
    .map_err(with_cause_logged(
      "Could not save local MCP settings in Keychain",
    ))
}

/// Removes the per-account local MCP consent and token from the OS Keychain.
pub(crate) fn delete_local_mcp_consent(namespace: &str) -> Result<(), String> {
  match named_entry(&local_mcp_consent_key(namespace))?.delete_credential() {
    Ok(()) | Err(Error::NoEntry) => Ok(()),
    Err(_) => Err("Could not remove local MCP settings from Keychain".to_string()),
  }
}

pub async fn get_account_connection() -> Result<Option<String>, String> {
  let read = tokio::task::spawn_blocking(|| {
    delete_legacy_registry_account();
    match named_entry(ACCOUNT_CONNECTION_KEY)?.get_password() {
      Ok(value) => Ok(Some(value)),
      Err(Error::NoEntry) => Ok(None),
      Err(_) => Err("Account Keychain read failed".to_string()),
    }
  });
  tokio::time::timeout(std::time::Duration::from_secs(5), read)
    .await
    .map_err(with_cause_logged("Account Keychain read timed out"))?
    .map_err(with_cause_logged("Account Keychain task failed"))?
}

#[derive(Debug)]
pub struct KeychainReadUnavailable;

impl fmt::Display for KeychainReadUnavailable {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.write_str("keychain read unavailable")
  }
}

impl StdError for KeychainReadUnavailable {}

static KEYRING_INIT: OnceLock<()> = OnceLock::new();
static KEYRING_INIT_LOCK: Mutex<()> = Mutex::new(());

fn entry_key(session_id: &str) -> String {
  format!("session:{session_id}")
}

fn entry(session_id: &str) -> Result<Entry, String> {
  ensure_default_store()?;
  Entry::new(KEYCHAIN_SERVICE_NAME, &entry_key(session_id))
    .map_err(|e| format!("keychain entry error: {e}"))
}

fn named_entry(key: &str) -> Result<Entry, String> {
  ensure_default_store()?;
  Entry::new(KEYCHAIN_SERVICE_NAME, key)
    .map_err(|e| format!("keychain entry error: {e}"))
}

fn ensure_default_store() -> Result<(), String> {
  if KEYRING_INIT.get().is_some() {
    return Ok(());
  }

  let _guard = KEYRING_INIT_LOCK
    .lock()
    .map_err(with_cause_logged("keychain init lock poisoned"))?;
  if KEYRING_INIT.get().is_some() {
    return Ok(());
  }

  set_default_store()?;
  KEYRING_INIT
    .set(())
    .map_err(|()| "keychain store was initialized twice".to_string())
}

fn set_default_store() -> Result<(), String> {
  let config = HashMap::new();
  platform_store::set_default(&config).map_err(|e| format!("keychain store error: {e}"))
}

/// Tests keep credentials in memory. Their build does not contain the way to
/// the keychain of the person running them, so no test has to avoid it.
#[cfg(any(test, feature = "allocation-tests"))]
#[expect(
  clippy::disallowed_methods,
  reason = "this module chooses the credential store"
)]
mod platform_store {
  use std::collections::HashMap;

  pub(super) fn set_default(_config: &HashMap<&str, &str>) -> keyring_core::Result<()> {
    keyring_core::set_default_store(keyring_core::mock::Store::new()?);
    Ok(())
  }
}

#[cfg(all(feature = "allocation-tests", not(debug_assertions)))]
compile_error!("allocation-tests keeps credentials in memory only");

#[cfg(not(any(test, feature = "allocation-tests")))]
#[cfg_attr(
  any(target_os = "linux", target_os = "macos", target_os = "windows"),
  expect(
    clippy::disallowed_methods,
    reason = "this module chooses the credential store"
  )
)]
mod platform_store {
  use std::collections::HashMap;

  #[cfg(target_os = "macos")]
  pub(super) fn set_default(config: &HashMap<&str, &str>) -> keyring_core::Result<()> {
    keyring_core::set_default_store(
      apple_native_keyring_store::keychain::Store::new_with_configuration(config)?,
    );
    Ok(())
  }

  #[cfg(target_os = "windows")]
  pub(super) fn set_default(config: &HashMap<&str, &str>) -> keyring_core::Result<()> {
    keyring_core::set_default_store(
      windows_native_keyring_store::Store::new_with_configuration(config)?,
    );
    Ok(())
  }

  #[cfg(target_os = "linux")]
  pub(super) fn set_default(config: &HashMap<&str, &str>) -> keyring_core::Result<()> {
    keyring_core::set_default_store(
      zbus_secret_service_keyring_store::Store::new_with_configuration(config)?,
    );
    Ok(())
  }

  #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
  pub(super) fn set_default(_config: &HashMap<&str, &str>) -> keyring_core::Result<()> {
    Err(keyring_core::Error::NotSupportedByStore(
      "stella desktop keychain is only supported on Linux, macOS, and Windows"
        .to_string(),
    ))
  }
}

/// Store a session token in the OS keychain.
pub fn store_token(session_id: &str, token: &str) -> Result<(), String> {
  entry(session_id)?
    .set_password(token)
    .map_err(|e| format!("keychain store error: {e}"))
}

/// Retrieve a session token without letting a blocked keychain call wedge the
/// caller. Platform keychain reads can stall on user authorization (e.g. when
/// the binary changed and the OS re-prompts); the read runs on a blocking
/// thread and is abandoned after `timeout` so callers holding the session
/// manager lock stay responsive.
pub async fn get_token_with_timeout(
  session_id: &str,
  timeout: std::time::Duration,
) -> Result<Option<String>, KeychainReadUnavailable> {
  let id = session_id.to_string();
  let read = tokio::task::spawn_blocking(move || match entry(&id) {
    Ok(e) => match e.get_password() {
      Ok(token) => Ok(Some(token)),
      Err(Error::NoEntry) => Ok(None),
      Err(e) => {
        tracing::warn!(session_id = %id, error = %e, "keychain read failed");
        Err(KeychainReadUnavailable)
      }
    },
    Err(e) => {
      tracing::warn!(session_id = %id, error = %e, "keychain entry creation failed");
      Err(KeychainReadUnavailable)
    }
  });
  match tokio::time::timeout(timeout, read).await {
    Ok(Ok(result)) => result,
    Ok(Err(e)) => {
      tracing::warn!(session_id, error = %e, "keychain read task failed");
      Err(KeychainReadUnavailable)
    }
    Err(_) => {
      tracing::warn!(session_id, "keychain read timed out");
      Err(KeychainReadUnavailable)
    }
  }
}

/// Delete a session token from the OS keychain.
/// Silently succeeds if the entry does not exist.
pub fn delete_token(session_id: &str) -> Result<(), String> {
  match entry(session_id)?.delete_credential() {
    Ok(()) | Err(Error::NoEntry) => Ok(()),
    Err(error) => Err(format!("keychain delete failed: {error}")),
  }
}

/// The keychain account of each local-only data store's encryption key. Each
/// store has its own key, so losing or resetting one never touches another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalDataKey<'a> {
  ClipboardHistory,
  ActivityTimeline(&'a str),
  /// The desktop runner journal of one account.
  DesktopRunner(&'a str),
  /// The transcripts one account keeps from recordings it transcribed.
  TranscribeHistory(&'a str),
}

impl<'a> LocalDataKey<'a> {
  pub fn account(self) -> std::borrow::Cow<'a, str> {
    match self {
      Self::ClipboardHistory => "clipboard:history:v1".into(),
      Self::ActivityTimeline(namespace) => {
        format!("activity:timeline:v2:{namespace}").into()
      }
      Self::DesktopRunner(namespace) => {
        format!("desktop-runner:journal:v1:{namespace}").into()
      }
      Self::TranscribeHistory(namespace) => {
        format!("transcribe:history:v1:{namespace}").into()
      }
    }
  }
}

pub enum LocalDataKeyLookup {
  Found([u8; 32]),
  Missing,
}

/// Look up a local data store's encryption key. The caller decides whether a
/// missing key may be created: it must not be while encrypted data still
/// depends on the old one.
pub fn get_local_data_key(key: LocalDataKey<'_>) -> Result<LocalDataKeyLookup, String> {
  let key_entry = named_entry(&key.account())?;
  match key_entry.get_secret() {
    Ok(secret) => {
      secret
        .try_into()
        .map(LocalDataKeyLookup::Found)
        .map_err(|secret: Vec<u8>| {
          format!(
            "{} key has an invalid length: {}",
            key.account(),
            secret.len()
          )
        })
    }
    Err(Error::NoEntry) => Ok(LocalDataKeyLookup::Missing),
    Err(e) => Err(format!("keychain read error: {e}")),
  }
}

/// Removes a local data store's key once none of its data is left.
pub fn delete_local_data_key(key: LocalDataKey<'_>) -> Result<(), String> {
  match named_entry(&key.account())?.delete_credential() {
    Ok(()) | Err(Error::NoEntry) => Ok(()),
    Err(error) => Err(format!("keychain delete failed: {error}")),
  }
}

/// Mint and store a fresh local data store key.
pub fn create_local_data_key(key: LocalDataKey<'_>) -> Result<[u8; 32], String> {
  use aes_gcm::{Aes256Gcm, Key, aead::Generate};

  let secret = Key::<Aes256Gcm>::generate();
  named_entry(&key.account())?
    .set_secret(&secret)
    .map_err(|e| format!("keychain store error: {e}"))?;
  Ok(secret.into())
}

/// The ChatGPT sign-in's host identifier: generated once per installation and
/// kept across sign-outs, so later sign-ins report the same host.
const CHATGPT_HOST_ID_KEY: &str = "agent:chatgpt:host-id:v1";
/// The key of the encrypted ChatGPT connection file. Tokens are larger than a
/// Windows credential can hold, so the credential store keeps only this key.
const CHATGPT_CONNECTION_KEY: &str = "agent:chatgpt:connection-key:v1";

pub(crate) fn chatgpt_host_id() -> Result<Option<String>, String> {
  match named_entry(CHATGPT_HOST_ID_KEY)?.get_password() {
    Ok(value) => Ok(Some(value)),
    Err(Error::NoEntry) => Ok(None),
    Err(_) => Err("ChatGPT host Keychain read failed".into()),
  }
}

pub(crate) fn store_chatgpt_host_id(value: &str) -> Result<(), String> {
  named_entry(CHATGPT_HOST_ID_KEY)?
    .set_password(value)
    .map_err(with_cause_logged("Could not save ChatGPT host in Keychain"))
}

pub(crate) fn chatgpt_connection_key() -> Result<Option<[u8; 32]>, String> {
  match named_entry(CHATGPT_CONNECTION_KEY)?.get_secret() {
    Ok(secret) => secret
      .try_into()
      .map(Some)
      .map_err(|_wrong_length: Vec<u8>| "ChatGPT connection key is invalid".into()),
    Err(Error::NoEntry) => Ok(None),
    Err(_) => Err("ChatGPT connection Keychain read failed".into()),
  }
}

pub(crate) fn create_chatgpt_connection_key() -> Result<[u8; 32], String> {
  use aes_gcm::{Aes256Gcm, Key, aead::Generate};

  let secret = Key::<Aes256Gcm>::generate();
  named_entry(CHATGPT_CONNECTION_KEY)?
    .set_secret(&secret)
    .map_err(with_cause_logged(
      "Could not save ChatGPT connection key in Keychain",
    ))?;
  Ok(secret.into())
}

pub async fn get_account_rotation() -> Result<Option<String>, String> {
  let read = tokio::task::spawn_blocking(|| {
    match named_entry(ACCOUNT_ROTATION_KEY)?.get_password() {
      Ok(value) => Ok(Some(value)),
      Err(Error::NoEntry) => Ok(None),
      Err(_) => Err("Account rotation Keychain read failed".into()),
    }
  });
  tokio::time::timeout(std::time::Duration::from_secs(5), read)
    .await
    .map_err(with_cause_logged("Account Keychain read timed out"))?
    .map_err(with_cause_logged("Account Keychain task failed"))?
}

pub async fn set_account_rotation(value: Option<String>) -> Result<(), String> {
  tokio::task::spawn_blocking(move || match value {
    Some(value) => named_entry(ACCOUNT_ROTATION_KEY)?
      .set_password(&value)
      .map_err(with_cause_logged(
        "Could not stage account rotation in Keychain",
      )),
    None => delete_named_credential(ACCOUNT_ROTATION_KEY),
  })
  .await
  .map_err(with_cause_logged("Account Keychain task failed"))?
}

pub async fn account_expired() -> Result<bool, String> {
  tokio::task::spawn_blocking(|| {
    match named_entry(ACCOUNT_EXPIRED_KEY)?.get_password() {
      Ok(_) => Ok(true),
      Err(Error::NoEntry) => Ok(false),
      Err(_) => Err("Account expiry Keychain read failed".into()),
    }
  })
  .await
  .map_err(with_cause_logged("Account Keychain task failed"))?
}

fn mark_account_expired_with(
  write_marker: impl FnOnce() -> Result<(), String>,
  mut delete: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
  write_marker()?;
  // Remove the device identity before the account record. If this fails, the
  // durable expiry marker makes the next read retry cleanup, while the saved
  // account prevents a new link from reusing the old key.
  delete(ACCOUNT_DEVICE_KEY)?;
  let mut failure = None;
  for key in ACCOUNT_KEYS_TO_DELETE
    .into_iter()
    .filter(|key| *key != ACCOUNT_EXPIRED_KEY)
  {
    if let Err(error) = delete(key)
      && failure.is_none()
    {
      failure = Some(error);
    }
  }
  failure.map_or(Ok(()), Err)
}

pub async fn mark_account_expired() -> Result<(), String> {
  tokio::task::spawn_blocking(|| {
    mark_account_expired_with(
      || {
        named_entry(ACCOUNT_EXPIRED_KEY)?
          .set_password("expired")
          .map_err(with_cause_logged(
            "Could not save account expiry in Keychain",
          ))
      },
      delete_named_credential,
    )
  })
  .await
  .map_err(with_cause_logged("Account Keychain task failed"))?
}

pub async fn clear_account_expired() -> Result<(), String> {
  tokio::task::spawn_blocking(|| delete_named_credential(ACCOUNT_EXPIRED_KEY))
    .await
    .map_err(with_cause_logged("Account Keychain task failed"))?
}

pub(crate) fn account_device_key_present() -> Result<bool, String> {
  read_device_key().map(|value| value.map(zeroize::Zeroizing::new).is_some())
}

fn read_device_key() -> Result<Option<String>, String> {
  match named_entry(ACCOUNT_DEVICE_KEY)?.get_password() {
    Ok(value) => Ok(Some(value)),
    Err(Error::NoEntry) => Ok(None),
    Err(_) => Err("Desktop device Keychain read failed".into()),
  }
}

pub(crate) async fn get_account_device_key() -> Result<Option<String>, String> {
  let read = tokio::task::spawn_blocking(read_device_key);
  tokio::time::timeout(std::time::Duration::from_secs(5), read)
    .await
    .map_err(with_cause_logged("Desktop device Keychain read timed out"))?
    .map_err(with_cause_logged("Desktop device Keychain task failed"))?
}

pub(crate) async fn store_account_device_key(
  value: zeroize::Zeroizing<String>,
) -> Result<(), String> {
  tokio::task::spawn_blocking(move || {
    named_entry(ACCOUNT_DEVICE_KEY)?
      .set_password(&value)
      .map_err(with_cause_logged(
        "Could not save desktop device key in Keychain",
      ))
  })
  .await
  .map_err(with_cause_logged("Desktop device Keychain task failed"))?
}

pub(crate) async fn delete_account_device_key() -> Result<(), String> {
  tokio::task::spawn_blocking(|| delete_named_credential(ACCOUNT_DEVICE_KEY))
    .await
    .map_err(with_cause_logged("Desktop device Keychain task failed"))?
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn tests_keep_credentials_in_memory() {
    ensure_default_store().unwrap();
    let store = keyring_core::get_default_store().unwrap();
    assert!(store.as_any().is::<keyring_core::mock::Store>());
  }

  #[tokio::test]
  async fn a_stored_token_is_read_back_and_deleted() {
    let id = uuid::Uuid::new_v4().to_string();
    let read = || get_token_with_timeout(&id, std::time::Duration::from_secs(5));
    assert_eq!(read().await.unwrap(), None);
    store_token(&id, "first").unwrap();
    store_token(&id, "second").unwrap();
    assert_eq!(read().await.unwrap().as_deref(), Some("second"));
    delete_token(&id).unwrap();
    assert_eq!(read().await.unwrap(), None);
    // Deleting what is not there is not a failure.
    delete_token(&id).unwrap();
  }

  #[test]
  fn local_data_keys_keep_their_keychain_accounts() {
    // Existing encrypted stores are found by these names; renaming one
    // strands its data.
    assert_eq!(
      LocalDataKey::ClipboardHistory.account(),
      "clipboard:history:v1"
    );
    assert_eq!(
      LocalDataKey::ActivityTimeline("fixture").account(),
      "activity:timeline:v2:fixture"
    );
    assert_eq!(
      LocalDataKey::DesktopRunner("fixture").account(),
      "desktop-runner:journal:v1:fixture"
    );
    assert_eq!(
      LocalDataKey::TranscribeHistory("fixture").account(),
      "transcribe:history:v1:fixture"
    );
  }

  #[test]
  fn account_cleanup_owns_current_and_released_key_names() {
    let mut deleted = Vec::new();
    delete_account_keys(|key| {
      deleted.push(key.to_string());
      Ok(())
    })
    .unwrap();

    assert_eq!(deleted, ACCOUNT_KEYS_TO_DELETE);
  }

  #[test]
  fn account_cleanup_attempts_the_legacy_key_before_a_current_key_failure() {
    let mut deleted = Vec::new();
    let error = delete_account_keys(|key| {
      deleted.push(key.to_string());
      if key == ACCOUNT_CONNECTION_KEY {
        return Err("current key failure".into());
      }
      Ok(())
    })
    .unwrap_err();

    assert_eq!(error, "current key failure");
    assert_eq!(deleted, ACCOUNT_KEYS_TO_DELETE);
  }
  #[test]
  fn every_failed_key_deletion_keeps_the_owner_until_the_retry_succeeds() {
    for failing in ACCOUNT_KEYS_TO_DELETE {
      let mut stored = ACCOUNT_KEYS_TO_DELETE.to_vec();
      let result = delete_account_keys(|key| {
        if key == failing {
          return Err("unavailable".into());
        }
        stored.retain(|saved| *saved != key);
        Ok(())
      });
      assert!(result.is_err());
      let expected: Vec<_> = ACCOUNT_KEYS_TO_DELETE
        .into_iter()
        .filter(|key| *key == failing || *key == ACCOUNT_CONNECTION_KEY)
        .collect();
      assert_eq!(stored, expected);
      delete_account_keys(|key| {
        stored.retain(|saved| *saved != key);
        Ok(())
      })
      .unwrap();
      assert!(stored.is_empty());
    }
  }

  #[test]
  fn expiry_marker_is_durable_before_secret_cleanup_and_survives_its_failure() {
    let marked = std::cell::Cell::new(false);
    let mut deleted = Vec::new();
    assert!(
      mark_account_expired_with(
        || {
          marked.set(true);
          Ok(())
        },
        |key| {
          assert!(marked.get());
          assert_ne!(key, ACCOUNT_EXPIRED_KEY);
          deleted.push(key.to_string());
          Err("cleanup unavailable".into())
        },
      )
      .is_err()
    );
    assert!(marked.get());
    assert_eq!(deleted, [ACCOUNT_DEVICE_KEY]);
    assert!(
      mark_account_expired_with(
        || Err("marker unavailable".into()),
        |_| panic!("credential must remain until its expiry reason is durable"),
      )
      .is_err()
    );
  }

  #[test]
  fn expiry_removes_the_device_identity_before_account_credentials() {
    let mut deleted = Vec::new();
    mark_account_expired_with(
      || Ok(()),
      |key| {
        deleted.push(key.to_string());
        Ok(())
      },
    )
    .unwrap();

    let expected_after_device = ACCOUNT_KEYS_TO_DELETE
      .into_iter()
      .filter(|key| *key != ACCOUNT_EXPIRED_KEY)
      .map(String::from)
      .collect::<Vec<_>>();
    assert_eq!(
      deleted.first().map(String::as_str),
      Some(ACCOUNT_DEVICE_KEY)
    );
    assert_eq!(&deleted[1..], expected_after_device.as_slice());
  }
}
