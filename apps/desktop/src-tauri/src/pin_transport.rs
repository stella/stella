//! Only sealed packets cross this device-authenticated boundary.
use crate::{
  account::AccountRequest,
  http_client::{DesktopHttpClient, HttpClientOptions, device_proof_request},
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Change {
  Prepare,
  Sync {
    #[serde(rename = "expectedCiphertext")]
    expected_ciphertext: Option<String>,
    next: Option<Packet>,
  },
  Receive,
}

#[derive(Serialize)]
pub(crate) struct Packet {
  pub ciphertext: String,
  pub salt: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublicationKey {
  pub(crate) salt: String,
  pub(crate) key: String,
}

pub(crate) async fn prepare(account: &AccountRequest) -> Result<PublicationKey, ()> {
  exchange(account, Change::Prepare, 512).await
}

pub(crate) async fn submit(account: &AccountRequest, change: Change) -> Result<(), ()> {
  let receipt: serde_json::Value = exchange(account, change, 1024).await?;
  (receipt["saved"] == true).then_some(()).ok_or(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
  user_id: String,
  organization_id: String,
  pub(crate) ciphertext: String,
  pub(crate) key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
  #[serde(deserialize_with = "Deserialize::deserialize")]
  pub(crate) envelope: Option<Envelope>,
}

pub(crate) async fn receive(account: &AccountRequest) -> Result<Snapshot, ()> {
  let snapshot: Snapshot = exchange(account, Change::Receive, 90_000).await?;
  if let Some(owner) = &snapshot.envelope
    && (owner.user_id != account.identity.user_id
      || owner.organization_id != account.identity.organization_id)
  {
    return Err(());
  }
  Ok(snapshot)
}

async fn exchange<T: serde::de::DeserializeOwned>(
  account: &AccountRequest,
  change: Change,
  limit: usize,
) -> Result<T, ()> {
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(Duration::from_secs(15)),
  })
  .map_err(|_error| ())?;
  let request = client
    .post(format!("{}/v1/desktop/pin-sync", account.api_base_url))
    .json(&change);
  let mut response = device_proof_request(
    request,
    &account.device_key,
    Some(&account.credential.key),
    None,
  )
  .map_err(|_error| ())?
  .send()
  .await
  .map_err(|_error| ())?;
  if !response.status().is_success() {
    return Err(());
  }
  let mut bytes = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(|_error| ())? {
    if bytes.len() + chunk.len() > limit {
      return Err(());
    }
    bytes.extend_from_slice(&chunk);
  }
  serde_json::from_slice(&bytes).map_err(|_error| ())
}
