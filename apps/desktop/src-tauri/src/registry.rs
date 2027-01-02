use std::sync::OnceLock;
use std::time::Duration;
use tauri::{State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

#[cfg(test)]
use crate::account::LinkedAccount;
use crate::account::{self, AccountState};
use crate::http_client::{DesktopHttpClient, HttpClientOptions};
use crate::logging::{json_cause_logged, request_cause_logged, with_cause_logged};

const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_COPY_BYTES: usize = 32_768;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// What a request answers when the server was not reached. Windows classify
/// these texts through `fixtures/native-refusals.json`.
const REQUEST_UNANSWERED: &str = "Registry search is unavailable";
const RESPONSE_CUT_OFF: &str = "Registry response failed";
/// The HTTP client could not be built: a fault on this computer, so its text
/// stays out of that fixture and the failure is reported.
const CLIENT_NOT_BUILT: &str = "Registry client could not start";
// One client keeps the connection pool alive across interactive searches.
fn registry_client() -> Result<&'static DesktopHttpClient, String> {
  static CLIENT: OnceLock<DesktopHttpClient> = OnceLock::new();
  if let Some(client) = CLIENT.get() {
    return Ok(client);
  }
  let client = DesktopHttpClient::new(HttpClientOptions {
    redirect: reqwest::redirect::Policy::none(),
    timeout: Some(REQUEST_TIMEOUT),
  })
  .map_err(request_cause_logged(CLIENT_NOT_BUILT))?;
  Ok(CLIENT.get_or_init(|| client))
}

fn company_format_url(
  web_origin: &str,
  registry: &str,
  id: &str,
) -> Result<String, String> {
  if registry.is_empty() || registry.len() > 64 || id.is_empty() || id.len() > 64 {
    return Err("Invalid company format request".into());
  }
  let mut url = reqwest::Url::parse(web_origin)
    .map_err(with_cause_logged("Invalid stella web origin"))?;
  url
    .path_segments_mut()
    .map_err(|()| "Invalid stella web origin")?
    .extend(["knowledge", "company-formats", registry, id]);
  Ok(url.into())
}

fn require_registry(window: &WebviewWindow) -> Result<(), String> {
  if window.label() != crate::clipboard_window::CLIPBOARD_WINDOW_LABEL {
    return Err("registry command is not available in this window".into());
  }
  Ok(())
}

#[tauri::command]
pub fn registry_copy(
  window: WebviewWindow,
  text: String,
  html: String,
) -> Result<(), String> {
  require_registry(&window)?;
  if text.is_empty()
    || text.len() > MAX_COPY_BYTES
    || html.is_empty()
    || html.len() > MAX_COPY_BYTES
  {
    return Err("Registry result is too large to copy".into());
  }
  crate::clipboard::write_text_and_html(text, html)
    .map_err(with_cause_logged("Could not copy registry result"))?;
  crate::clipboard_window::hide(&window)
}

pub fn not_connected() -> String {
  "Desktop account is not connected".into()
}

pub fn role_forbidden() -> String {
  crate::account::role_forbidden_error()
}

pub fn rate_limited() -> String {
  "Registry requests are rate limited".into()
}

// No caller-supplied URL, method, headers, or generic HTTP command is exposed.
pub(crate) struct RegistryRequestAuth<'a> {
  pub api_base_url: &'a str,
  pub credential_key: &'a str,
  pub device_key: &'a crate::device_proof::DeviceKey,
}

pub async fn request(
  auth: RegistryRequestAuth<'_>,
  body: serde_json::Value,
) -> Result<serde_json::Value, String> {
  request_path(auth, "request", body).await
}

pub(crate) async fn renewal_request(
  auth: RegistryRequestAuth<'_>,
  body: serde_json::Value,
) -> Result<serde_json::Value, String> {
  request_path(auth, "renew", body).await
}

async fn request_path(
  auth: RegistryRequestAuth<'_>,
  path: &str,
  body: serde_json::Value,
) -> Result<serde_json::Value, String> {
  let client = registry_client()?;
  let builder = client
    .post(format!("{}/v1/desktop-registry/{path}", auth.api_base_url))
    .json(&body);
  let mut response = crate::http_client::device_proof_request(
    builder,
    auth.device_key,
    Some(auth.credential_key),
    None,
  )?
  .send()
  .await
  .map_err(request_cause_logged(REQUEST_UNANSWERED))?;
  let status = response.status();
  let headers = response.headers().clone();
  let mut bytes = Vec::new();
  while let Some(chunk) = response
    .chunk()
    .await
    .map_err(request_cause_logged(RESPONSE_CUT_OFF))?
  {
    if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
      return Err("Registry response is too large".into());
    }
    bytes.extend_from_slice(&chunk);
  }
  if status.is_success() {
    return serde_json::from_slice(&bytes)
      .map_err(json_cause_logged("Registry response is invalid"));
  }
  match crate::server_answer::classify_bytes(status, &headers, &bytes) {
    crate::server_answer::ServerAnswer::CredentialRefused => Err(not_connected()),
    crate::server_answer::ServerAnswer::DeviceProofRefused => {
      Err("Desktop account proof was refused".into())
    }
    crate::server_answer::ServerAnswer::Forbidden => {
      tracing::warn!(target: crate::logging::TRAIL_TARGET, event = "registry.forbidden", status = 403_u16);
      Err(role_forbidden())
    }
    crate::server_answer::ServerAnswer::RateLimited { .. } => Err(rate_limited()),
    crate::server_answer::ServerAnswer::Retryable {
      status: reqwest::StatusCode::UNAUTHORIZED,
      ..
    } => Err("Registry authorization failed".into()),
    crate::server_answer::ServerAnswer::Retryable { .. }
    | crate::server_answer::ServerAnswer::Rejected { .. } => {
      Err("Registry request failed".into())
    }
  }
}

#[tauri::command]
pub async fn registry_open_company_format(
  app: tauri::AppHandle,
  window: WebviewWindow,
  account: State<'_, AccountState>,
  registry: String,
  id: String,
) -> Result<(), String> {
  require_registry(&window)?;
  let web_origin = account::current(&account)
    .await?
    .ok_or_else(not_connected)?
    .web_origin;
  let url = company_format_url(&web_origin, &registry, &id)?;
  app
    .opener()
    .open_url(url, None::<&str>)
    .map_err(with_cause_logged(
      "Could not open company specification formats",
    ))?;
  crate::clipboard_window::hide(&window)
}

// The registry can be the first window to discover a missing device key.
// Record it before offering the same Reconnect action as Settings.
fn registry_connection_failure(
  error: String,
  observe: impl FnOnce(account::LinkObservation),
) -> Result<serde_json::Value, String> {
  if error != crate::device_proof::RECONNECT {
    return Err(error);
  }
  observe(account::LinkObservation::DeviceProofLost);
  Ok(serde_json::json!({"status":"reconnectRequired"}))
}

#[tauri::command]
pub async fn registry_get_state(
  app: tauri::AppHandle,
  state: State<'_, AccountState>,
  window: WebviewWindow,
) -> Result<serde_json::Value, String> {
  require_registry(&window)?;
  let saved = match account::request_account(&state).await {
    Ok(Some(saved)) => saved,
    Ok(None) => {
      return Ok(
        serde_json::json!({"status": if account::expired(&state).await? { "expired" } else { "disconnected" }}),
      );
    }
    Err(error) => {
      return registry_connection_failure(error, |event| {
        account::observe_link(&app, event)
      });
    }
  };
  let config =
    match request_current(&app, &state, &saved, serde_json::json!({"type":"config"}))
      .await
    {
      Ok(config) => config,
      Err(error) if error == not_connected() => {
        return Ok(serde_json::json!({"status":"disconnected"}));
      }
      Err(error) => return Err(error),
    };
  let registries = config
    .get("registries")
    .and_then(serde_json::Value::as_array)
    .ok_or("Invalid registry configuration")?;
  let default_registry_id = config
    .get("defaultRegistryId")
    .filter(|value| value.is_null() || value.is_string())
    .ok_or("Invalid registry configuration")?;
  let connected = serde_json::json!({"status":"connected", "accountLabel":saved.account.email, "expiresAt":saved.credential.expires_at, "registries":registries, "defaultRegistryId":default_registry_id});
  drop(saved);
  Ok(connected)
}

/// Only a decoded credential refusal ends the link; proof and role refusals keep it.
async fn request_linked(
  state: &AccountState,
  saved: &account::AccountRequest,
  body: serde_json::Value,
) -> Result<serde_json::Value, String> {
  let result = request(saved.request_auth(), body).await;
  if result
    .as_ref()
    .is_err_and(|error| *error == not_connected())
  {
    account::invalidate(state, saved).await?;
  }
  result
}

pub(crate) async fn request_current(
  app: &tauri::AppHandle,
  state: &AccountState,
  saved: &account::AccountRequest,
  body: serde_json::Value,
) -> Result<serde_json::Value, String> {
  let result = request_linked(state, saved, body).await;
  if result.as_ref().is_err_and(|error| {
    *error == not_connected() || *error == account::keychain_clear_failed()
  }) {
    account::notify(app, account::AccountNotice::AccountChanged);
  }
  result
}

#[tauri::command]
pub async fn registry_search(
  app: tauri::AppHandle,
  state: State<'_, AccountState>,
  window: WebviewWindow,
  registry: String,
  query: String,
) -> Result<serde_json::Value, String> {
  require_registry(&window)?;
  if registry.len() > 64 || query.trim().is_empty() || query.chars().count() > 256 {
    return Err("Invalid registry search".into());
  }
  let saved = account::foreground_account(&state)
    .await?
    .ok_or_else(not_connected)?;
  request_current(
    &app,
    &state,
    &saved,
    serde_json::json!({"type":"search", "registry":registry, "query":query}),
  )
  .await
}

#[tauri::command]
pub async fn registry_format(
  app: tauri::AppHandle,
  state: State<'_, AccountState>,
  window: WebviewWindow,
  registry: String,
  id: String,
  format_id: Option<String>,
) -> Result<serde_json::Value, String> {
  require_registry(&window)?;
  if registry.len() > 64
    || id.is_empty()
    || id.len() > 64
    || format_id.as_ref().is_some_and(|id| id.len() > 64)
  {
    return Err("Invalid registry format request".into());
  }
  let saved = account::foreground_account(&state)
    .await?
    .ok_or_else(not_connected)?;
  request_current(&app, &state, &saved, serde_json::json!({"type":"format", "registry":registry, "id":id, "formatId":format_id})).await
}

// The member's own default rather than the firm's. An absent `format_id`
// clears it, so the organization default applies to this member again.
#[tauri::command]
pub async fn registry_set_default_format(
  app: tauri::AppHandle,
  state: State<'_, AccountState>,
  window: WebviewWindow,
  registry: String,
  format_id: Option<String>,
) -> Result<serde_json::Value, String> {
  require_registry(&window)?;
  if registry.len() > 64 || format_id.as_ref().is_some_and(|id| id.len() > 64) {
    return Err("Invalid default format request".into());
  }
  let saved = account::foreground_account(&state)
    .await?
    .ok_or_else(not_connected)?;
  request_current(
    &app,
    &state,
    &saved,
    serde_json::json!({"type":"setDefaultFormat", "registry":registry, "formatId":format_id}),
  )
  .await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn an_unanswered_request_has_a_reason_windows_know() {
    let reasons: std::collections::HashMap<String, String> =
      serde_json::from_str(include_str!("../../fixtures/native-refusals.json"))
        .unwrap();
    for message in [REQUEST_UNANSWERED, RESPONSE_CUT_OFF] {
      assert_eq!(
        reasons.get(message).map(String::as_str),
        Some("serverUnreachable")
      );
    }
    assert_eq!(reasons.get(CLIENT_NOT_BUILT), None);
  }

  #[test]
  fn registry_can_discover_the_missing_device_key_before_settings() {
    let mut observed = None;
    let state =
      registry_connection_failure(crate::device_proof::RECONNECT.into(), |event| {
        observed = Some(event)
      })
      .unwrap();
    assert_eq!(observed, Some(account::LinkObservation::DeviceProofLost));
    assert_eq!(state["status"], "reconnectRequired");
    assert!(
      registry_connection_failure("unreadable".into(), |_| panic!("unrelated failure"))
        .is_err()
    );
  }

  #[tokio::test]
  #[ignore = "requires STELLA_DESKTOP_SMOKE_API_URL; runs in desktop transport smoke CI"]
  async fn native_desktop_transport_reaches_api_authentication() {
    let saved = LinkedAccount {
      device_key: crate::device_proof::DeviceKey::fixture(),
      api_base_url: std::env::var("STELLA_DESKTOP_SMOKE_API_URL")
        .expect("set the hosted API origin for the native transport smoke"),
      web_origin: "https://my.stll.app".into(),
      identity: crate::types::DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: crate::types::LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop-smoke@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: crate::types::DesktopAccountCredential {
        // Intentionally invalid: reaching API authentication is the success
        // signal. This smoke needs no account or credential and changes no data.
        key: "stella_dr_transport_smoke".into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
      },
    };
    let saved = account::AccountRequest::fixture(saved).await;
    assert_eq!(
      request(saved.request_auth(), serde_json::json!({"type":"config"}))
        .await
        .unwrap_err(),
      not_connected(),
      "the native request must reach API authentication rather than fail in transit"
    );
    drop(saved);
  }

  #[tokio::test]
  async fn registry_requests_identify_the_desktop_at_the_http_boundary() {
    use axum::{Json, Router, http::HeaderMap, routing::post};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new().route(
      "/v1/desktop-registry/request",
      post(
        |headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
          assert_eq!(headers.get("user-agent").unwrap(), "stella-desktop");
          assert_eq!(
            headers.get("authorization").unwrap(),
            "Bearer stella_dr_fixture"
          );
          Json(body)
        },
      ),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let saved = LinkedAccount {
      device_key: crate::device_proof::DeviceKey::fixture(),
      api_base_url: format!("http://{address}"),
      web_origin: "http://localhost:3000".into(),
      identity: crate::types::DesktopAccountIdentity {
        user_id: "user_fixture".into(),
        organization_id: "org_fixture".into(),
      },
      account: crate::types::LinkedAccountSnapshot {
        organization_name: None,
        email: "desktop@example.test".into(),
        name: None,
        verified_at: chrono::Utc::now().to_rfc3339(),
      },
      credential: crate::types::DesktopAccountCredential {
        key: "stella_dr_fixture".into(),
        expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
      },
    };
    let saved = account::AccountRequest::fixture(saved).await;
    for body in [
      serde_json::json!({"type":"config"}),
      serde_json::json!({"type":"search", "registry":"ares", "query":"fixture"}),
      serde_json::json!({"type":"format", "registry":"ares", "id":"fixture"}),
      serde_json::json!({"type":"setDefaultFormat", "registry":"ares", "formatId":"fixture"}),
      serde_json::json!({"type":"setDefaultFormat", "registry":"ares", "formatId":null}),
      serde_json::json!({"type":"revoke"}),
    ] {
      assert_eq!(
        request(saved.request_auth(), body.clone()).await.unwrap(),
        body
      );
    }
    drop(saved);
    server.abort();
  }

  #[tokio::test]
  async fn only_a_rejected_credential_ends_the_account_link() {
    use axum::{Router, http::StatusCode, routing::post};

    for (case, (status, body, expected, linked)) in [
      (
        StatusCode::UNAUTHORIZED,
        serde_json::json!({"code":"desktop_proof_invalid"}),
        "Desktop account proof was refused".into(),
        true,
      ),
      (
        StatusCode::UNAUTHORIZED,
        serde_json::json!({"message":"Reconnect desktop to your account"}),
        not_connected(),
        false,
      ),
    ]
    .into_iter()
    .enumerate()
    {
      let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
      let address = listener.local_addr().unwrap();
      let router = Router::new().route(
        "/v1/desktop-registry/request",
        post(move || {
          let body = body.clone();
          async move { (status, axum::Json(body)) }
        }),
      );
      let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
      });
      let saved = LinkedAccount {
        device_key: crate::device_proof::DeviceKey::fixture(),
        api_base_url: format!("http://{address}"),
        web_origin: "http://localhost:3000".into(),
        identity: crate::types::DesktopAccountIdentity {
          user_id: "user_fixture".into(),
          organization_id: "org_fixture".into(),
        },
        account: crate::types::LinkedAccountSnapshot {
          organization_name: None,
          email: "desktop@example.test".into(),
          name: None,
          verified_at: chrono::Utc::now().to_rfc3339(),
        },
        credential: crate::types::DesktopAccountCredential {
          key: format!("stella_dr_registry_{case}"),
          expires_at: (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
        },
      };
      let state: AccountState = std::sync::Arc::new(tokio::sync::Mutex::new(
        account::AccountStore::Memory(Some(saved.clone())),
      ));
      let saved = account::AccountRequest::fixture(saved).await;
      assert_eq!(
        request_linked(
          &state,
          &saved,
          serde_json::json!({"type":"search", "registry":"ares", "query":"fixture"}),
        )
        .await
        .unwrap_err(),
        expected
      );
      assert_eq!(account::current(&state).await.unwrap().is_some(), linked);
      server.abort();
    }
  }

  #[test]
  fn company_format_links_stay_on_the_connected_web_origin() {
    assert_eq!(
      company_format_url("http://localhost:3000", "companies-house", "company / 1")
        .unwrap(),
      "http://localhost:3000/knowledge/company-formats/companies-house/company%20%2F%201"
    );
    for (registry, id) in [("", "company"), ("ares", "")] {
      assert!(company_format_url("https://my.stll.app", registry, id).is_err());
    }
  }
}
