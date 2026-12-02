//! Ported from screenpipe's crates/screenpipe-a11y/src/tree/macos.rs at commit 892199f7 (MIT, see NOTICE).

/// Reduce a loaded page URL to its canonical host before crossing the OS
/// capture boundary. The explicit authority delimiter rules out partial
/// input that the WHATWG parser would otherwise repair.
pub(crate) fn page_host(value: &str) -> Option<String> {
  let (scheme, authority) = value.split_once("://")?;
  if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
    || authority.starts_with(['/', '\\'])
    || value.trim() != value
    || value.chars().any(char::is_control)
  {
    return None;
  }
  let url = tauri::Url::parse(value).ok()?;
  let host = url.host_str()?.trim_end_matches('.');
  (!host.is_empty()
    && host.len() <= 253
    && host.bytes().all(|byte| {
      byte.is_ascii_lowercase()
        || byte.is_ascii_digit()
        || matches!(byte, b'.' | b'-' | b'_' | b'[' | b']' | b':')
    }))
  .then(|| host.to_owned())
}

#[cfg(any(test, target_os = "windows"))]
pub(crate) fn wide_page_host(value: &[u16]) -> Option<String> {
  const MAX_UTF16_UNITS: usize = 16_384;
  if value.len() > MAX_UTF16_UNITS {
    return None;
  }
  page_host(&String::from_utf16(value).ok()?)
}

#[cfg(test)]
mod tests {
  use super::{page_host, wide_page_host};

  #[test]
  fn loaded_page_reduces_to_canonical_host() {
    assert_eq!(
      page_host("HTTPS://name:secret@bücher.invalid.:8443/detail?q=private#section")
        .as_deref(),
      Some("xn--bcher-kva.invalid"),
    );
    assert_eq!(page_host("http://[::1]:8080/").as_deref(), Some("[::1]"));
  }

  #[test]
  fn document_values_in_utf16_use_the_same_web_url_boundary() {
    let utf16 = |value: &str| value.encode_utf16().collect::<Vec<_>>();
    assert_eq!(
      wide_page_host(&utf16("https://bücher.invalid:8080/path?query#fragment"))
        .as_deref(),
      Some("xn--bcher-kva.invalid"),
    );
    assert_eq!(wide_page_host(&utf16("search pending invoices")), None);
    assert_eq!(wide_page_host(&[0xD800]), None);
  }

  #[test]
  fn non_web_urls_and_partial_input_are_ignored() {
    for value in [
      "file:///Matters/Notes.docx",
      "about:blank",
      "chrome://settings",
      "meet.google.com",
      "find pending invoices",
      "https:",
      "https://",
      "https:meet.google.com",
      "https:///meet.google.com",
      "https://	meet.google.com",
    ] {
      assert_eq!(page_host(value), None, "{value}");
    }
  }
}
