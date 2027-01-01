//! Device possession proofs use one key per Keychain account lifecycle. The
//! server names the algorithm of a new key: ML-DSA-65 (FIPS 204, RFC 9964)
//! unless its operator chose ES256. A linked key of either kind keeps signing
//! until that link ends, so an update never breaks it.
use aws_lc_rs::signature::{KeyPair as _, ML_DSA_65_SIGNING, PqdsaKeyPair};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
  rand::SystemRandom,
  signature::{ECDSA_P256_SHA256_FIXED_SIGNING, KeyPair as _},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;

use crate::logging::{json_cause_logged, with_cause_logged};

pub(crate) const RECONNECT: &str =
  "Desktop device key is unavailable; disconnect and reconnect the desktop account";

/// A device key's algorithm, by its JOSE name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub(crate) enum KeyAlgorithm {
  #[serde(rename = "ML-DSA-65")]
  MlDsa65,
  #[serde(rename = "ES256")]
  Es256,
}

impl KeyAlgorithm {
  fn name(self) -> &'static str {
    match self {
      Self::MlDsa65 => "ML-DSA-65",
      Self::Es256 => "ES256",
    }
  }
}

#[derive(Clone, Default)]
pub(crate) struct DeviceKey(Option<Arc<SigningKey>>);

#[expect(
  clippy::disallowed_types,
  reason = "external-protocol: RFC 9449 DPoP proofs of links the stella API holds for a P-256 key"
)]
enum SigningKey {
  MlDsa65(PqdsaKeyPair),
  P256(ring::signature::EcdsaKeyPair),
}

// RFC 7638 hashes the members in this order, without `alg` for an EC key.
#[derive(Serialize)]
#[serde(untagged)]
enum PublicJwk {
  MlDsa65 {
    alg: &'static str,
    kty: &'static str,
    #[serde(rename = "pub")]
    public: String,
  },
  P256 {
    crv: &'static str,
    kty: &'static str,
    x: String,
    y: String,
  },
}

impl SigningKey {
  fn algorithm(&self) -> KeyAlgorithm {
    match self {
      Self::MlDsa65(_) => KeyAlgorithm::MlDsa65,
      Self::P256(_) => KeyAlgorithm::Es256,
    }
  }

  fn public_jwk(&self) -> PublicJwk {
    match self {
      Self::MlDsa65(key) => PublicJwk::MlDsa65 {
        alg: KeyAlgorithm::MlDsa65.name(),
        kty: "AKP",
        public: URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),
      },
      Self::P256(key) => {
        let public = key.public_key().as_ref();
        PublicJwk::P256 {
          crv: "P-256",
          kty: "EC",
          x: URL_SAFE_NO_PAD.encode(&public[1..33]),
          y: URL_SAFE_NO_PAD.encode(&public[33..65]),
        }
      }
    }
  }

  fn sign(&self, message: &[u8]) -> Result<Vec<u8>, String> {
    match self {
      Self::MlDsa65(key) => {
        let mut signature = vec![0; key.algorithm().signature_len()];
        let length = key
          .sign(message, &mut signature)
          .map_err(with_cause_logged("Could not sign desktop device proof"))?;
        signature.truncate(length);
        Ok(signature)
      }
      Self::P256(key) => key
        .sign(&SystemRandom::new(), message)
        .map(|signature| signature.as_ref().to_vec())
        .map_err(with_cause_logged("Could not sign desktop device proof")),
    }
  }
}

impl DeviceKey {
  #[expect(
    clippy::disallowed_types,
    reason = "external-protocol: RFC 9449 DPoP proofs of links the stella API holds for a P-256 key"
  )]
  pub(crate) fn from_pkcs8(value: &[u8]) -> Result<Self, String> {
    // PKCS8 names its algorithm, so a key reads as one type or as neither.
    let key = match PqdsaKeyPair::from_pkcs8(&ML_DSA_65_SIGNING, value) {
      Ok(key) => SigningKey::MlDsa65(key),
      Err(_) => ring::signature::EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_FIXED_SIGNING,
        value,
        &SystemRandom::new(),
      )
      .map(SigningKey::P256)
      .map_err(with_cause_logged(RECONNECT))?,
    };
    Ok(Self(Some(Arc::new(key))))
  }

  #[expect(
    clippy::disallowed_types,
    reason = "external-protocol: RFC 9449 DPoP key for a server whose operator chose ES256"
  )]
  pub(crate) fn generate(
    algorithm: KeyAlgorithm,
  ) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    const FAILED: &str = "Could not create desktop device key";
    match algorithm {
      KeyAlgorithm::MlDsa65 => PqdsaKeyPair::generate(&ML_DSA_65_SIGNING)
        .and_then(|key| key.to_pkcs8v1())
        .map(|key| zeroize::Zeroizing::new(key.as_ref().to_vec()))
        .map_err(with_cause_logged(FAILED)),
      KeyAlgorithm::Es256 => ring::signature::EcdsaKeyPair::generate_pkcs8(
        &ECDSA_P256_SHA256_FIXED_SIGNING,
        &SystemRandom::new(),
      )
      .map(|key| zeroize::Zeroizing::new(key.as_ref().to_vec()))
      .map_err(with_cause_logged(FAILED)),
    }
  }

  fn signing_key(&self) -> Result<&SigningKey, String> {
    Ok(self.0.as_deref().ok_or(RECONNECT)?)
  }

  pub(crate) fn algorithm(&self) -> Option<KeyAlgorithm> {
    self.0.as_deref().map(SigningKey::algorithm)
  }

  pub(crate) fn thumbprint(&self) -> Result<String, String> {
    let canonical = serde_json::to_vec(&self.signing_key()?.public_jwk())
      .map_err(json_cause_logged("Could not encode desktop device key"))?;
    Ok(URL_SAFE_NO_PAD.encode(Sha256::digest(canonical)))
  }

  pub(crate) fn proof(
    &self,
    request: &reqwest::Request,
    bearer: Option<&str>,
    nonce: Option<&str>,
  ) -> Result<String, String> {
    let key = self.signing_key()?;
    let header = serde_json::json!({
      "typ":"dpop+jwt", "alg":key.algorithm().name(), "jwk":key.public_jwk()
    });
    let mut url = request.url().clone();
    url.set_query(None);
    url.set_fragment(None);
    let mut payload = serde_json::json!({
      "htm":request.method().as_str(), "htu":url.as_str(),
      "iat":chrono::Utc::now().timestamp(), "jti":uuid::Uuid::new_v4().to_string()
    });
    if let Some(bearer) = bearer {
      payload["ath"] = URL_SAFE_NO_PAD
        .encode(Sha256::digest(bearer.as_bytes()))
        .into();
    }
    if let Some(nonce) = nonce {
      payload["nonce"] = nonce.into();
    }
    let encode = |value: &serde_json::Value| {
      serde_json::to_vec(value)
        .map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
        .map_err(json_cause_logged("Could not encode desktop device proof"))
    };
    let signing_input = format!("{}.{}", encode(&header)?, encode(&payload)?);
    let signature = key.sign(signing_input.as_bytes())?;
    Ok(format!(
      "{signing_input}.{}",
      URL_SAFE_NO_PAD.encode(signature)
    ))
  }

  #[cfg(test)]
  pub(crate) fn fixture() -> Self {
    Self::from_pkcs8(&Self::generate(KeyAlgorithm::MlDsa65).unwrap()).unwrap()
  }
}

trait DeviceKeyStorage {
  async fn load(&self) -> Result<Option<zeroize::Zeroizing<String>>, String>;
  async fn save(&mut self, value: zeroize::Zeroizing<String>) -> Result<(), String>;
  async fn clear(&mut self) -> Result<(), String>;
}

struct KeychainStorage;
impl DeviceKeyStorage for KeychainStorage {
  async fn load(&self) -> Result<Option<zeroize::Zeroizing<String>>, String> {
    crate::keychain::get_account_device_key()
      .await
      .map(|value| value.map(zeroize::Zeroizing::new))
  }
  async fn save(&mut self, value: zeroize::Zeroizing<String>) -> Result<(), String> {
    crate::keychain::store_account_device_key(value).await
  }
  async fn clear(&mut self) -> Result<(), String> {
    crate::keychain::delete_account_device_key().await
  }
}

fn decode_key(value: &str) -> Result<DeviceKey, String> {
  #[expect(
    clippy::map_err_ignore,
    reason = "the decode error quotes a byte of the stored private key"
  )]
  let bytes = zeroize::Zeroizing::new(
    URL_SAFE_NO_PAD
      .decode(value.as_bytes())
      .map_err(|_| RECONNECT)?,
  );
  DeviceKey::from_pkcs8(&bytes)
}

async fn required_from(storage: &impl DeviceKeyStorage) -> Result<DeviceKey, String> {
  let value = storage.load().await?.ok_or(RECONNECT)?;
  decode_key(&value)
}

pub(crate) async fn required() -> Result<DeviceKey, String> {
  required_from(&KeychainStorage).await
}

// The caller holds the account request lease. A staged key remains durable
// after a browser/opening failure and is reused by the next attempt, unless
// the server now wants another algorithm. A linked key always stays.
async fn prepare_with(
  storage: &mut impl DeviceKeyStorage,
  has_link: bool,
  algorithm: KeyAlgorithm,
) -> Result<DeviceKey, String> {
  if let Some(value) = storage.load().await? {
    match decode_key(&value) {
      Ok(key) if has_link || key.algorithm() == Some(algorithm) => return Ok(key),
      Ok(_) => storage.clear().await?,
      Err(error) if has_link => return Err(error),
      Err(_) => storage.clear().await?,
    }
  }
  if has_link {
    return Err(RECONNECT.into());
  }
  let bytes = DeviceKey::generate(algorithm)?;
  let key = DeviceKey::from_pkcs8(&bytes)?;
  storage
    .save(zeroize::Zeroizing::new(URL_SAFE_NO_PAD.encode(&bytes)))
    .await?;
  Ok(key)
}

pub(crate) async fn prepare(
  has_link: bool,
  algorithm: KeyAlgorithm,
) -> Result<DeviceKey, String> {
  prepare_with(&mut KeychainStorage, has_link, algorithm).await
}

/// A device key for switching to another account. Each account lifecycle has
/// its own key, so a switch signs with a new one and keeps it in memory until
/// the member confirms and the current link, with its key, has ended.
#[derive(Clone)]
pub(crate) struct FreshDeviceKey {
  key: DeviceKey,
  pkcs8: zeroize::Zeroizing<Vec<u8>>,
}

impl FreshDeviceKey {
  pub(crate) fn generate(algorithm: KeyAlgorithm) -> Result<Self, String> {
    let pkcs8 = DeviceKey::generate(algorithm)?;
    Ok(Self {
      key: DeviceKey::from_pkcs8(&pkcs8)?,
      pkcs8,
    })
  }

  pub(crate) fn key(&self) -> &DeviceKey {
    &self.key
  }

  /// Stores the key as this device's key. The caller has ended the previous
  /// link and holds the account request lease.
  pub(crate) async fn adopt(&self) -> Result<(), String> {
    adopt_with(&mut KeychainStorage, self).await
  }
}

async fn adopt_with(
  storage: &mut impl DeviceKeyStorage,
  fresh: &FreshDeviceKey,
) -> Result<(), String> {
  storage
    .save(zeroize::Zeroizing::new(
      URL_SAFE_NO_PAD.encode(&*fresh.pkcs8),
    ))
    .await
}

async fn unlink_with(
  storage: &mut impl DeviceKeyStorage,
  clear_account: impl std::future::Future<Output = Result<(), String>>,
) -> Result<(), String> {
  // Preserve the account marker until the device key is gone, so a restart
  // still offers the reconnect path that retries cleanup.
  storage.clear().await?;
  clear_account.await
}

pub(crate) async fn unlink(
  clear_account: impl std::future::Future<Output = Result<(), String>>,
) -> Result<(), String> {
  unlink_with(&mut KeychainStorage, clear_account).await
}

#[cfg(test)]
pub(crate) mod tests {
  use super::*;
  use crate::http_client::{
    DesktopHttpClient, HttpClientOptions, device_proof_request,
  };
  use aws_lc_rs::signature::ML_DSA_65;
  use ring::signature::ECDSA_P256_SHA256_FIXED;

  #[derive(Default)]
  struct MemoryStorage {
    value: Option<zeroize::Zeroizing<String>>,
    writes: usize,
    fail_read: bool,
    fail_save: bool,
    fail_clear: bool,
  }
  impl DeviceKeyStorage for MemoryStorage {
    async fn load(&self) -> Result<Option<zeroize::Zeroizing<String>>, String> {
      if self.fail_read {
        return Err("Storage read failed".into());
      }
      Ok(self.value.clone())
    }
    async fn save(&mut self, value: zeroize::Zeroizing<String>) -> Result<(), String> {
      if self.fail_save {
        return Err("Storage save failed".into());
      }
      self.value = Some(value);
      self.writes += 1;
      Ok(())
    }
    async fn clear(&mut self) -> Result<(), String> {
      if self.fail_clear {
        return Err("Storage delete failed".into());
      }
      self.value = None;
      Ok(())
    }
  }

  #[tokio::test]
  async fn a_staged_key_survives_retries_and_credential_updates_until_explicit_unlink()
  {
    let mut storage = MemoryStorage::default();
    let original = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap()
      .thumbprint()
      .unwrap();
    for has_link in [false, true, true, false] {
      let key = prepare_with(&mut storage, has_link, KeyAlgorithm::MlDsa65)
        .await
        .unwrap();
      assert_eq!(key.thumbprint().unwrap(), original);
      assert_eq!(
        required_from(&storage).await.unwrap().thumbprint().unwrap(),
        original
      );
    }
    assert_eq!(storage.writes, 1);
    storage.clear().await.unwrap();
    assert!(required_from(&storage).await.is_err());
    let replacement = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap();
    assert_ne!(replacement.thumbprint().unwrap(), original);
    assert_eq!(storage.writes, 2);
  }

  #[tokio::test]
  async fn a_switch_key_becomes_the_device_key_only_once_adopted() {
    let mut storage = MemoryStorage::default();
    let current = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap()
      .thumbprint()
      .unwrap();
    let fresh = FreshDeviceKey::generate(KeyAlgorithm::MlDsa65).unwrap();
    let switched = fresh.key().thumbprint().unwrap();
    assert_ne!(switched, current);
    assert_eq!(
      required_from(&storage).await.unwrap().thumbprint().unwrap(),
      current,
      "a switch key in memory leaves the stored key in place"
    );
    adopt_with(&mut storage, &fresh).await.unwrap();
    assert_eq!(
      required_from(&storage).await.unwrap().thumbprint().unwrap(),
      switched
    );
  }

  #[expect(
    clippy::disallowed_types,
    reason = "external-protocol: the P-256 key an earlier app linked with"
  )]
  fn p256_key() -> zeroize::Zeroizing<String> {
    let pkcs8 = ring::signature::EcdsaKeyPair::generate_pkcs8(
      &ECDSA_P256_SHA256_FIXED_SIGNING,
      &SystemRandom::new(),
    )
    .unwrap();
    zeroize::Zeroizing::new(URL_SAFE_NO_PAD.encode(pkcs8.as_ref()))
  }

  #[tokio::test]
  async fn a_linked_p256_key_keeps_signing_and_an_unlinked_one_is_replaced() {
    let mut storage = MemoryStorage {
      value: Some(p256_key()),
      ..MemoryStorage::default()
    };
    let linked = required_from(&storage).await.unwrap();
    let jkt = linked.thumbprint().unwrap();
    let client = DesktopHttpClient::new(HttpClientOptions::default()).unwrap();
    let proof_algorithm = |key: &DeviceKey| {
      let request = device_proof_request(
        client.post("https://example.test/v1/desktop"),
        key,
        Some("account"),
        None,
      )
      .unwrap()
      .build();
      verify_request(&request, &key.thumbprint().unwrap(), Some("account"), None);
      let proof = request.headers()["dpop"].to_str().unwrap();
      let header = URL_SAFE_NO_PAD
        .decode(proof.split('.').next().unwrap())
        .unwrap();
      serde_json::from_slice::<serde_json::Value>(&header).unwrap()["alg"].clone()
    };
    assert_eq!(proof_algorithm(&linked), "ES256");

    let kept = prepare_with(&mut storage, true, KeyAlgorithm::MlDsa65)
      .await
      .unwrap();
    assert_eq!(kept.thumbprint().unwrap(), jkt);
    assert_eq!(storage.writes, 0);

    let first = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap();
    assert_eq!(proof_algorithm(&first), "ML-DSA-65");
    assert_ne!(first.thumbprint().unwrap(), jkt);
    assert_eq!(storage.writes, 1);
  }

  #[tokio::test]
  async fn a_new_link_signs_with_the_algorithm_the_server_named() {
    let mut storage = MemoryStorage::default();
    for (named, writes) in [
      (KeyAlgorithm::Es256, 1),
      (KeyAlgorithm::Es256, 1),
      (KeyAlgorithm::MlDsa65, 2),
      (KeyAlgorithm::MlDsa65, 2),
    ] {
      let key = prepare_with(&mut storage, false, named).await.unwrap();
      assert_eq!(key.algorithm(), Some(named));
      assert_eq!(storage.writes, writes);
      let fresh = FreshDeviceKey::generate(named).unwrap();
      assert_eq!(fresh.key().algorithm(), Some(named));
    }
    // A linked key outlives a change of the server's setting.
    let linked = prepare_with(&mut storage, true, KeyAlgorithm::Es256)
      .await
      .unwrap();
    assert_eq!(linked.algorithm(), Some(KeyAlgorithm::MlDsa65));
    assert_eq!(storage.writes, 2);
  }

  #[tokio::test]
  async fn an_unreadable_staged_key_is_replaced_before_the_first_connection() {
    let mut storage = MemoryStorage {
      value: Some(zeroize::Zeroizing::new("aW52YWxpZA".into())),
      ..MemoryStorage::default()
    };
    let key = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap();
    let thumbprint = key.thumbprint().unwrap();
    assert_eq!(storage.writes, 1);
    assert_eq!(
      required_from(&storage).await.unwrap().thumbprint().unwrap(),
      thumbprint
    );
    assert_eq!(
      prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
        .await
        .unwrap()
        .thumbprint()
        .unwrap(),
      thumbprint
    );
    assert_eq!(storage.writes, 1);
  }

  #[tokio::test]
  async fn an_existing_link_never_creates_a_missing_or_corrupt_device_key() {
    for value in [None, Some("invalid"), Some("aW52YWxpZA")] {
      let mut storage = MemoryStorage {
        value: value.map(|value| zeroize::Zeroizing::new(value.into())),
        ..MemoryStorage::default()
      };
      assert_eq!(
        prepare_with(&mut storage, true, KeyAlgorithm::MlDsa65)
          .await
          .err()
          .unwrap(),
        RECONNECT
      );
      assert_eq!(required_from(&storage).await.err().unwrap(), RECONNECT);
      assert_eq!(storage.writes, 0);
    }
  }

  #[tokio::test]
  async fn storage_failures_leave_no_advertised_key_and_preserve_the_durable_key() {
    let mut storage = MemoryStorage {
      fail_read: true,
      ..MemoryStorage::default()
    };
    assert_eq!(
      prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
        .await
        .err()
        .unwrap(),
      "Storage read failed"
    );
    assert_eq!(storage.writes, 0);
    storage.fail_read = false;
    storage.fail_save = true;
    assert_eq!(
      prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
        .await
        .err()
        .unwrap(),
      "Storage save failed"
    );
    assert!(storage.value.is_none());
    storage.fail_save = false;
    let original = prepare_with(&mut storage, false, KeyAlgorithm::MlDsa65)
      .await
      .unwrap()
      .thumbprint()
      .unwrap();
    storage.fail_clear = true;
    assert_eq!(storage.clear().await.unwrap_err(), "Storage delete failed");
    assert_eq!(
      required_from(&storage).await.unwrap().thumbprint().unwrap(),
      original
    );
  }

  #[tokio::test]
  async fn failed_device_key_deletion_keeps_reconnect_retryable_after_restart() {
    let mut account = Some("saved account");
    let mut storage = MemoryStorage {
      value: Some(zeroize::Zeroizing::new("unreadable key".into())),
      fail_clear: true,
      ..MemoryStorage::default()
    };
    assert_eq!(required_from(&storage).await.err().unwrap(), RECONNECT);
    assert_eq!(
      unlink_with(&mut storage, async {
        account = None;
        Ok(())
      })
      .await
      .unwrap_err(),
      "Storage delete failed"
    );

    // Restart from persisted records after the storage failure has cleared.
    let mut restarted_account = account;
    let mut restarted = MemoryStorage {
      value: storage.value,
      ..MemoryStorage::default()
    };
    assert!(restarted_account.is_some());
    assert_eq!(
      prepare_with(
        &mut restarted,
        restarted_account.is_some(),
        KeyAlgorithm::MlDsa65
      )
      .await
      .err()
      .unwrap(),
      RECONNECT
    );
    unlink_with(&mut restarted, async {
      restarted_account = None;
      Ok(())
    })
    .await
    .unwrap();
    assert!(restarted_account.is_none());
    let reconnected = prepare_with(
      &mut restarted,
      restarted_account.is_some(),
      KeyAlgorithm::MlDsa65,
    )
    .await
    .unwrap();
    assert_eq!(
      required_from(&restarted)
        .await
        .unwrap()
        .thumbprint()
        .unwrap(),
      reconnected.thumbprint().unwrap()
    );
    assert_eq!(restarted.writes, 1);
  }

  #[expect(
    clippy::disallowed_types,
    reason = "external-protocol: checks RFC 9449 DPoP proofs as the stella API does"
  )]
  pub(crate) fn verify_request(
    request: &reqwest::Request,
    expected_jkt: &str,
    bearer: Option<&str>,
    nonce: Option<&str>,
  ) -> serde_json::Value {
    let proof = request.headers()["dpop"].to_str().unwrap();
    let parts: Vec<_> = proof.split('.').collect();
    assert_eq!(parts.len(), 3);
    let decode = |value: &str| URL_SAFE_NO_PAD.decode(value).unwrap();
    let header: serde_json::Value = serde_json::from_slice(&decode(parts[0])).unwrap();
    let claims: serde_json::Value = serde_json::from_slice(&decode(parts[1])).unwrap();
    assert_eq!(header["typ"], "dpop+jwt");
    let jwk = &header["jwk"];
    let member = |name: &str| jwk[name].as_str().unwrap();
    let message = format!("{}.{}", parts[0], parts[1]);
    let signature = decode(parts[2]);
    let canonical = match header["alg"].as_str().unwrap() {
      "ML-DSA-65" => {
        assert_eq!(jwk.as_object().unwrap().len(), 3);
        aws_lc_rs::signature::UnparsedPublicKey::new(&ML_DSA_65, decode(member("pub")))
          .verify(message.as_bytes(), &signature)
          .unwrap();
        format!(
          "{{\"alg\":\"ML-DSA-65\",\"kty\":\"AKP\",\"pub\":\"{}\"}}",
          member("pub")
        )
      }
      "ES256" => {
        assert_eq!(jwk.as_object().unwrap().len(), 4);
        let mut public = vec![4];
        public.extend(decode(member("x")));
        public.extend(decode(member("y")));
        ring::signature::UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
          .verify(message.as_bytes(), &signature)
          .unwrap();
        format!(
          "{{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"{}\",\"y\":\"{}\"}}",
          member("x"),
          member("y")
        )
      }
      other => panic!("unexpected proof algorithm {other}"),
    };
    assert_eq!(
      URL_SAFE_NO_PAD.encode(Sha256::digest(canonical)),
      expected_jkt
    );
    assert_eq!(claims["htm"], request.method().as_str());
    let mut url = request.url().clone();
    url.set_query(None);
    url.set_fragment(None);
    assert_eq!(claims["htu"], url.as_str());
    assert!(claims["iat"].as_i64().is_some());
    assert_eq!(
      uuid::Uuid::parse_str(claims["jti"].as_str().unwrap())
        .unwrap()
        .get_version_num(),
      4
    );
    match bearer {
      Some(bearer) => {
        assert_eq!(
          claims["ath"],
          URL_SAFE_NO_PAD.encode(Sha256::digest(bearer.as_bytes()))
        );
        assert_eq!(
          request.headers()["authorization"].to_str().unwrap(),
          format!("Bearer {bearer}")
        );
      }
      None => {
        assert!(claims.get("ath").is_none());
        assert!(request.headers().get("authorization").is_none());
      }
    }
    assert_eq!(
      claims.get("nonce").and_then(serde_json::Value::as_str),
      nonce
    );
    claims
  }

  #[test]
  fn every_request_has_a_fresh_signed_proof_bound_to_its_url_method_bearer_and_nonce() {
    let key = DeviceKey::fixture();
    let jkt = key.thumbprint().unwrap();
    let client = DesktopHttpClient::new(HttpClientOptions::default()).unwrap();
    let mut ids = std::collections::HashSet::new();
    for method in [
      reqwest::Method::GET,
      reqwest::Method::POST,
      reqwest::Method::DELETE,
    ] {
      for (bearer, nonce) in [
        (None, Some("correlation")),
        (Some("account-1"), Some("correlation")),
        (Some("account-2"), None),
      ] {
        for _ in 0..4 {
          let before = chrono::Utc::now().timestamp();
          let request = device_proof_request(
            client.request(
              method.clone(),
              "https://example.test:8443/v1/desktop?search=value#fragment",
            ),
            &key,
            bearer,
            nonce,
          )
          .unwrap()
          .build();
          let after = chrono::Utc::now().timestamp();
          let claims = verify_request(&request, &jkt, bearer, nonce);
          assert!(
            (before.min(after)..=before.max(after))
              .contains(&claims["iat"].as_i64().unwrap())
          );
          assert!(ids.insert(claims["jti"].as_str().unwrap().to_owned()));
        }
      }
    }
  }

  #[test]
  fn a_restored_key_keeps_its_thumbprint_and_an_empty_runtime_key_cannot_sign() {
    let bytes = DeviceKey::generate(KeyAlgorithm::MlDsa65).unwrap();
    let key = DeviceKey::from_pkcs8(&bytes).unwrap();
    let restored = DeviceKey::from_pkcs8(&bytes).unwrap();
    assert_eq!(key.thumbprint().unwrap(), restored.thumbprint().unwrap());
    let client = DesktopHttpClient::new(HttpClientOptions::default()).unwrap();
    assert_eq!(
      device_proof_request(
        client.post("https://example.test"),
        &DeviceKey::default(),
        Some("key"),
        None
      )
      .err()
      .unwrap(),
      RECONNECT
    );
  }
}
