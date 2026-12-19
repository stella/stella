//! Receives only a sealed packet or an explicit removal.
use crate::{
  account::AccountRequest,
  http_client::{DesktopHttpClient, HttpClientOptions, device_proof_request},
};
use serde::Serialize;
use std::time::Duration;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Change {
  Replace { ciphertext: String },
  Remove,
}

pub(crate) async fn submit(account: &AccountRequest, change: Change) -> Result<(), ()> {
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
    if bytes.len() + chunk.len() > 1024 {
      return Err(());
    }
    bytes.extend_from_slice(&chunk);
  }
  let receipt: serde_json::Value =
    serde_json::from_slice(&bytes).map_err(|_error| ())?;
  (receipt["saved"] == true).then_some(()).ok_or(())
}
