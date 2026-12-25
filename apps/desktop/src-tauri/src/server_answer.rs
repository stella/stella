//! Shared classification of HTTP error answers from stella's desktop account
//! endpoints (`registry`, `feature_access`, `desktop_runner`, `handoff`).
//!
//! Only the server's own 401 credential refusal (`{"message":"Reconnect desktop
//! to your account"}`, with no error `code`) ends local agents and the linked
//! account. `503`, `429`, a proxy's `401` (HTML, empty, or unrecognized body),
//! timeouts, and missing network never end agents and are retried, honoring
//! `Retry-After` within `[RETRY_AFTER_FLOOR, RETRY_AFTER_CAP]`.

use std::time::Duration;

use reqwest::StatusCode;
use reqwest::header::{HeaderMap, RETRY_AFTER};

/// Minimum wait honored from a `Retry-After` header so a `"0"` never spins.
pub(crate) const RETRY_AFTER_FLOOR: Duration = Duration::from_secs(1);

/// Maximum wait honored from a `Retry-After` header so a misbehaving server or
/// proxy cannot stall reconnection indefinitely (matches the runner backoff cap).
pub(crate) const RETRY_AFTER_CAP: Duration = Duration::from_secs(5 * 60);

/// Parses a numeric `Retry-After` header in seconds and clamps it to
/// `[RETRY_AFTER_FLOOR, RETRY_AFTER_CAP]`. Non-numeric or missing values return
/// `None` so callers fall back to their own backoff.
pub(crate) fn parse_retry_after(headers: &HeaderMap) -> Option<Duration> {
  let raw = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
  let seconds = raw.parse::<u64>().ok()?;
  Some(Duration::from_secs(seconds).clamp(RETRY_AFTER_FLOOR, RETRY_AFTER_CAP))
}

/// Whether an account endpoint's 401 JSON body refuses the credential itself,
/// in the server's own words. A refused device proof carries a `code`, and
/// intermediaries can answer 401 with their own body.
pub(crate) fn refuses_credential(answer: &serde_json::Value) -> bool {
  let said = |field: &str| answer.get(field).and_then(serde_json::Value::as_str);
  said("code").is_none()
    && said("message") == Some(crate::account::credential_refused_message().as_str())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ServerAnswer {
  /// The server's own 401 credential refusal; ends agents and the link.
  CredentialRefused,
  /// A 401 with a desktop device-proof error code; keeps the link.
  DeviceProofRefused,
  /// 403 Forbidden (role or feature disabled); keeps the link.
  Forbidden,
  /// 429 Too Many Requests; retryable, honoring bounded `Retry-After`.
  RateLimited { retry_after: Option<Duration> },
  /// 503, other 5xx, 408, or a proxy/unrecognized 401; retryable.
  Retryable {
    status: StatusCode,
    retry_after: Option<Duration>,
  },
  /// Any other non-retryable 4xx response.
  Rejected { status: StatusCode },
}

pub(crate) fn classify(
  status: StatusCode,
  headers: &HeaderMap,
  body: Option<&serde_json::Value>,
) -> ServerAnswer {
  let retry_after = parse_retry_after(headers);
  if status == StatusCode::UNAUTHORIZED {
    if let Some(value) = body {
      if refuses_credential(value) {
        return ServerAnswer::CredentialRefused;
      }
      if matches!(
        value.get("code").and_then(serde_json::Value::as_str),
        Some(
          "desktop_proof_expired"
            | "desktop_proof_invalid"
            | "desktop_proof_replayed"
            | "desktop_device_mismatch"
        )
      ) {
        return ServerAnswer::DeviceProofRefused;
      }
    }
    return ServerAnswer::Retryable {
      status,
      retry_after,
    };
  }
  if status == StatusCode::FORBIDDEN {
    return ServerAnswer::Forbidden;
  }
  if status == StatusCode::TOO_MANY_REQUESTS {
    return ServerAnswer::RateLimited { retry_after };
  }
  if status == StatusCode::REQUEST_TIMEOUT || status.is_server_error() {
    return ServerAnswer::Retryable {
      status,
      retry_after,
    };
  }
  ServerAnswer::Rejected { status }
}

pub(crate) fn classify_bytes(
  status: StatusCode,
  headers: &HeaderMap,
  body: &[u8],
) -> ServerAnswer {
  let parsed = serde_json::from_slice::<serde_json::Value>(body).ok();
  classify(status, headers, parsed.as_ref())
}

#[cfg(test)]
mod tests {
  use super::*;
  use reqwest::header::HeaderValue;
  use serde_json::json;

  fn headers_with_retry_after(value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(RETRY_AFTER, HeaderValue::from_str(value).unwrap());
    headers
  }

  #[test]
  fn only_the_servers_own_401_body_refuses_the_credential() {
    let empty = HeaderMap::new();
    let refusal = json!({"message": crate::account::credential_refused_message()});
    assert_eq!(
      classify(StatusCode::UNAUTHORIZED, &empty, Some(&refusal)),
      ServerAnswer::CredentialRefused
    );
    // A proxy 401 with no body, HTML, or another message is retryable.
    assert_eq!(
      classify_bytes(StatusCode::UNAUTHORIZED, &empty, b""),
      ServerAnswer::Retryable {
        status: StatusCode::UNAUTHORIZED,
        retry_after: None,
      }
    );
    assert_eq!(
      classify_bytes(StatusCode::UNAUTHORIZED, &empty, b"<html>Proxy Auth</html>"),
      ServerAnswer::Retryable {
        status: StatusCode::UNAUTHORIZED,
        retry_after: None,
      }
    );
    let proof_err = json!({"code": "desktop_proof_expired", "message": "expired"});
    assert_eq!(
      classify(StatusCode::UNAUTHORIZED, &empty, Some(&proof_err)),
      ServerAnswer::DeviceProofRefused
    );
  }

  #[test]
  fn rate_limit_and_server_errors_are_retryable_and_bound_retry_after() {
    assert_eq!(
      classify(
        StatusCode::TOO_MANY_REQUESTS,
        &headers_with_retry_after("12"),
        None,
      ),
      ServerAnswer::RateLimited {
        retry_after: Some(Duration::from_secs(12)),
      }
    );
    assert_eq!(
      classify(
        StatusCode::TOO_MANY_REQUESTS,
        &headers_with_retry_after("0"),
        None,
      ),
      ServerAnswer::RateLimited {
        retry_after: Some(RETRY_AFTER_FLOOR),
      }
    );
    assert_eq!(
      classify(
        StatusCode::TOO_MANY_REQUESTS,
        &headers_with_retry_after("86400"),
        None,
      ),
      ServerAnswer::RateLimited {
        retry_after: Some(RETRY_AFTER_CAP),
      }
    );
    assert_eq!(
      classify(
        StatusCode::SERVICE_UNAVAILABLE,
        &headers_with_retry_after("not-a-number"),
        None,
      ),
      ServerAnswer::Retryable {
        status: StatusCode::SERVICE_UNAVAILABLE,
        retry_after: None,
      }
    );
  }
}
