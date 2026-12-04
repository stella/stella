//! Host syntax for local site rules and selected draft evidence.

/// Whether a value is already a canonical HTTP(S) host.
pub(crate) fn is_canonical_host(value: &str) -> bool {
  value.len() <= 253
    && !value.ends_with('.')
    && value.bytes().all(|byte| {
      byte.is_ascii_lowercase()
        || byte.is_ascii_digit()
        || matches!(byte, b'.' | b'-' | b'_' | b'[' | b']' | b':')
    })
    && tauri::Url::parse(&format!("https://{value}/"))
      .is_ok_and(|url| url.host_str() == Some(value))
}
