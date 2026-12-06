//! The proxy the operating system routes a URL through: on macOS the network
//! settings and the auto-config script they name, on Windows the Internet
//! Options settings (auto-detection, an auto-config script, a manual proxy)
//! and then the machine-wide WinHTTP proxy. Only HTTP proxies are returned;
//! a SOCKS or FTP entry is skipped as if the system had not listed it.

/// A proxy spoken to over plain HTTP, which tunnels HTTPS with `CONNECT`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HttpProxy {
  pub host: String,
  pub port: u16,
}

impl HttpProxy {
  /// The proxy as a URL an HTTP client connects to.
  pub fn url(&self) -> String {
    let Self { host, port } = self;
    if host.contains(':') {
      format!("http://[{host}]:{port}")
    } else {
      format!("http://{host}:{port}")
    }
  }
}

/// The scheme of a destination, which picks the proxy where the system names
/// one per scheme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TargetScheme {
  Http,
  Https,
}

impl TargetScheme {
  pub(crate) fn of(scheme: &str) -> Option<Self> {
    match scheme {
      "http" => Some(Self::Http),
      "https" => Some(Self::Https),
      _ => None,
    }
  }

  fn name(self) -> &'static str {
    match self {
      Self::Http => "http",
      Self::Https => "https",
    }
  }
}

/// The proxy the system routes `url` through, or `None` to connect directly.
/// Loopback destinations always connect directly. Resolution can block for as
/// long as fetching and running an auto-config script takes, bounded by a
/// timeout; callers cache the answer per host.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub fn system_proxy_for(url: &url::Url) -> Option<HttpProxy> {
  let host = url.host_str()?;
  if TargetScheme::of(url.scheme()).is_none() || is_loopback(host) {
    return None;
  }
  #[cfg(target_os = "macos")]
  {
    crate::system_proxy_macos::proxy_for(url)
  }
  #[cfg(target_os = "windows")]
  {
    crate::windows_system_proxy::proxy_for(url, host)
  }
}

fn is_loopback(host: &str) -> bool {
  let host = host.trim_start_matches('[').trim_end_matches(']');
  let lower = host.to_ascii_lowercase();
  lower == "localhost"
    || lower.ends_with(".localhost")
    || host
      .parse::<std::net::IpAddr>()
      .is_ok_and(|address| address.is_loopback())
}

/// The proxy a WinHTTP proxy list names for `scheme`. The list holds entries
/// separated by semicolons or whitespace, each either `host[:port]` for every
/// scheme or `scheme=host[:port]` for one; a scheme's own entry wins over a
/// shared one, and among equals the first wins.
pub(crate) fn proxy_from_list(list: &str, scheme: TargetScheme) -> Option<HttpProxy> {
  let mut shared = None;
  for entry in list
    .split(|character: char| character == ';' || character.is_whitespace())
    .filter(|entry| !entry.is_empty())
  {
    match entry.split_once('=') {
      Some((name, server)) => {
        if name.eq_ignore_ascii_case(scheme.name())
          && let Some(proxy) = parse_server(server)
        {
          return Some(proxy);
        }
      }
      None => {
        if shared.is_none() {
          shared = parse_server(entry);
        }
      }
    }
  }
  shared
}

/// One `[http://]host[:port]` server; port 80 when none is given. A server
/// with another scheme (`socks://`, `https://`) is not an HTTP proxy.
fn parse_server(server: &str) -> Option<HttpProxy> {
  let server = match server.split_once("://") {
    Some((scheme, rest)) if scheme.eq_ignore_ascii_case("http") => rest,
    Some(_) => return None,
    None => server,
  };
  let server = server.trim_end_matches('/');
  let (host, port) = if let Some(bracketed) = server.strip_prefix('[') {
    let (host, rest) = bracketed.split_once(']')?;
    match rest {
      "" => (host, None),
      _ => (host, Some(rest.strip_prefix(':')?)),
    }
  } else {
    match server.split_once(':') {
      Some((host, port)) => (host, Some(port)),
      None => (server, None),
    }
  };
  let port = match port {
    Some(port) => port.parse::<u16>().ok().filter(|port| *port != 0)?,
    None => 80,
  };
  let valid = !host.is_empty()
    && host.chars().all(|character| {
      character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | ':')
    });
  valid.then(|| HttpProxy {
    host: host.to_owned(),
    port,
  })
}

/// Whether a WinHTTP bypass list sends `host` directly. Entries are separated
/// by semicolons, commas or whitespace; `<local>` matches a host name without
/// a dot, and `*` in an entry matches any run of characters.
pub(crate) fn bypassed(bypass: &str, host: &str) -> bool {
  let host = host.to_ascii_lowercase();
  bypass
    .split(|character: char| {
      character == ';' || character == ',' || character.is_whitespace()
    })
    .filter(|entry| !entry.is_empty())
    .any(|entry| {
      if entry.eq_ignore_ascii_case("<local>") {
        return !host.contains('.') && !host.contains(':');
      }
      let pattern = entry.split_once("://").map_or(entry, |(_, rest)| rest);
      wildcard_match(&pattern.to_ascii_lowercase(), &host)
    })
}

/// Whether `text` matches `pattern`, where `*` matches any run of characters.
fn wildcard_match(pattern: &str, text: &str) -> bool {
  let pattern = pattern.as_bytes();
  let text = text.as_bytes();
  let (mut p, mut t) = (0, 0);
  // Where the last `*` was, and the text position it is matched up to.
  let mut star: Option<(usize, usize)> = None;
  while t < text.len() {
    if p < pattern.len() && pattern[p] == b'*' {
      star = Some((p, t));
      p += 1;
    } else if p < pattern.len() && pattern[p] == text[t] {
      p += 1;
      t += 1;
    } else if let Some((star_p, star_t)) = star {
      p = star_p + 1;
      t = star_t + 1;
      star = Some((star_p, star_t + 1));
    } else {
      return false;
    }
  }
  pattern[p..].iter().all(|byte| *byte == b'*')
}

#[cfg(test)]
mod tests {
  use super::*;

  fn proxy(host: &str, port: u16) -> Option<HttpProxy> {
    Some(HttpProxy {
      host: host.to_owned(),
      port,
    })
  }

  #[test]
  fn a_shared_list_entry_serves_every_scheme() {
    for scheme in [TargetScheme::Http, TargetScheme::Https] {
      assert_eq!(
        proxy_from_list("proxy.corp.test:3128", scheme),
        proxy("proxy.corp.test", 3128)
      );
    }
    assert_eq!(
      proxy_from_list("http://proxy.corp.test/", TargetScheme::Https),
      proxy("proxy.corp.test", 80)
    );
  }

  #[test]
  fn a_scheme_entry_wins_over_a_shared_one() {
    let list = "fallback.test:8000;https=secure.test:8443 http=plain.test:8080";
    assert_eq!(
      proxy_from_list(list, TargetScheme::Https),
      proxy("secure.test", 8443)
    );
    assert_eq!(
      proxy_from_list(list, TargetScheme::Http),
      proxy("plain.test", 8080)
    );
    assert_eq!(
      proxy_from_list("ftp=ftp.test:21;socks=socks.test:1080", TargetScheme::Https),
      None
    );
  }

  #[test]
  fn an_auto_config_answer_takes_its_first_proxy() {
    assert_eq!(
      proxy_from_list("first.test:8080; second.test:8080", TargetScheme::Https),
      proxy("first.test", 8080)
    );
  }

  #[test]
  fn servers_that_are_not_http_proxies_are_skipped() {
    assert_eq!(
      proxy_from_list(
        "socks5://socks.test:1080;http.test:8080",
        TargetScheme::Https
      ),
      proxy("http.test", 8080)
    );
    for list in ["", "  ;; ", "host.test:0", "host.test:http", "a/b:8080"] {
      assert_eq!(proxy_from_list(list, TargetScheme::Https), None, "{list}");
    }
  }

  #[test]
  fn bracketed_ipv6_proxies_keep_their_brackets_in_the_url() {
    let parsed = proxy_from_list("[fd00::1]:3128", TargetScheme::Https);
    assert_eq!(parsed, proxy("fd00::1", 3128));
    assert_eq!(parsed.unwrap().url(), "http://[fd00::1]:3128");
    assert_eq!(
      proxy("proxy.test", 8080).unwrap().url(),
      "http://proxy.test:8080"
    );
  }

  #[test]
  fn bypass_lists_match_like_internet_options() {
    let bypass = "<local>;*.corp.test, 10.* intranet.example.test";
    for host in [
      "fileserver",
      "wiki.corp.test",
      "WIKI.CORP.TEST",
      "10.1.2.3",
      "intranet.example.test",
    ] {
      assert!(bypassed(bypass, host), "{host}");
    }
    for host in ["api.stll.app", "corp.test.example", "110.1.2.3", "[::2]"] {
      assert!(!bypassed(bypass, host), "{host}");
    }
  }

  #[test]
  fn loopback_destinations_are_recognised() {
    for host in [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "127.8.9.1",
      "[::1]",
    ] {
      assert!(is_loopback(host), "{host}");
    }
    for host in ["localhost.test", "10.0.0.1", "[::2]", "api.stll.app"] {
      assert!(!is_loopback(host), "{host}");
    }
  }

  #[test]
  fn wildcards_match_any_run_of_characters() {
    assert!(wildcard_match("*", ""));
    assert!(wildcard_match("a*c*e", "abcde"));
    assert!(wildcard_match("*.test", "a.b.test"));
    assert!(!wildcard_match("*.test", "test"));
    assert!(!wildcard_match("a*c", "abd"));
  }
}
