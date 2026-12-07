//! The proxies the operating system routes a URL through, in the order it
//! lists them: on macOS the network settings, automatic proxy discovery and
//! the auto-config script they name; on Windows the Internet Options
//! settings (auto-detection, an auto-config script, a manual proxy) and then
//! the machine-wide WinHTTP proxy.
//!
//! HTTP proxies (HTTPS destinations tunnelled with `CONNECT`), proxies
//! reached over TLS and SOCKS 4 and 5 proxies are routes the desktop takes.
//! FTP proxies and proxy types this code does not know are listed as
//! [`UnsupportedProxy`] so the caller can say so; proxy credentials the system
//! stores are not read, so a proxy that asks for them refuses the connection.

use std::{
  collections::HashMap,
  sync::{
    Mutex, PoisonError,
    atomic::{AtomicUsize, Ordering},
    mpsc,
  },
};

/// The protocol the desktop speaks to a proxy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProxyProtocol {
  /// Plain HTTP; an HTTPS destination is tunnelled with `CONNECT`.
  Http,
  /// HTTP over TLS to the proxy itself.
  Https,
  /// SOCKS 4: the destination's address is looked up on this machine.
  Socks4,
  /// SOCKS 5: the proxy looks up the destination's name.
  Socks5,
}

impl ProxyProtocol {
  /// The port a proxy of this protocol listens on when none is named.
  const fn default_port(self) -> u16 {
    match self {
      Self::Http => 80,
      Self::Https => 443,
      Self::Socks4 | Self::Socks5 => 1080,
    }
  }

  /// The scheme an HTTP client names this protocol with in a proxy URL.
  const fn url_scheme(self) -> &'static str {
    match self {
      Self::Http => "http",
      Self::Https => "https",
      Self::Socks4 => "socks4",
      // The proxy resolves the name, as the system's own SOCKS 5 client does.
      Self::Socks5 => "socks5h",
    }
  }

  /// The protocol Windows speaks to a SOCKS entry of its proxy settings or
  /// of an auto-config answer. WinINet, which owns those settings, speaks
  /// SOCKS 4 to an entry that states no version, and a WinHTTP auto-proxy
  /// answer names one SOCKS scheme for every version.
  pub(crate) const fn windows_socks(version: SocksVersion) -> Self {
    match version {
      SocksVersion::Four | SocksVersion::Unstated => Self::Socks4,
      SocksVersion::Five => Self::Socks5,
    }
  }
}

/// The SOCKS version a proxy entry states. An entry that says only `SOCKS`
/// states none; the platform whose settings hold it decides what is spoken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SocksVersion {
  Four,
  Five,
  Unstated,
}

/// A proxy the desktop can connect through.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Proxy {
  pub protocol: ProxyProtocol,
  pub host: String,
  pub port: u16,
}

impl Proxy {
  /// The proxy as a URL an HTTP client connects to.
  pub fn url(&self) -> String {
    let Self {
      protocol,
      host,
      port,
    } = self;
    let scheme = protocol.url_scheme();
    if host.contains(':') {
      format!("{scheme}://[{host}]:{port}")
    } else {
      format!("{scheme}://{host}:{port}")
    }
  }
}

/// A proxy the system names that the desktop cannot connect through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnsupportedProxy {
  /// An FTP proxy, which carries only `ftp://` URLs.
  Ftp,
  /// A proxy type this code does not know, as the system names it.
  Other(String),
}

/// One entry of the list the system routes a destination through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hop {
  /// Connect without a proxy.
  Direct,
  Proxy(Proxy),
  Unsupported(UnsupportedProxy),
}

/// How the system routes a destination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemRoute {
  Direct,
  /// The entries to try in order: each proxy, and a direct connection only
  /// where the list names one. A list that starts with a proxy.
  Listed(Vec<Hop>),
  /// The system names an auto-config script that failed or ran out of time
  /// and nothing else answers: the route is not known.
  Undetermined,
}

impl SystemRoute {
  /// The route a list gives: direct when it is empty or starts with a direct
  /// connection.
  pub(crate) fn of_hops(hops: Vec<Hop>) -> Self {
    match hops.first() {
      None | Some(Hop::Direct) => Self::Direct,
      Some(Hop::Proxy(_) | Hop::Unsupported(_)) => Self::Listed(hops),
    }
  }

  /// One proxy, or a direct connection.
  pub(crate) fn of_proxy(proxy: Option<Proxy>) -> Self {
    proxy.map_or(Self::Direct, |proxy| Self::Listed(vec![Hop::Proxy(proxy)]))
  }
}

/// The route an auto-config answer gives. `None` for an answer without
/// entries, which WinHTTP can report as a success though the script named
/// nothing to connect through: the lookup failed, and the settings after
/// the script answer instead of a direct connection.
pub(crate) fn auto_config_route(hops: Vec<Hop>) -> Option<SystemRoute> {
  (!hops.is_empty()).then(|| SystemRoute::of_hops(hops))
}

/// Lookups waiting for an answer another thread delivers, by the context
/// number each one passed. The answering side reads its answer only while
/// the lookup still waits, holding the lock the waiting side takes to give
/// up; so once `give_up` returns, no answer is being read from that
/// lookup's handle and it can be closed.
pub(crate) struct PendingLookups<T> {
  waiting: Mutex<Option<HashMap<usize, mpsc::SyncSender<T>>>>,
  next: AtomicUsize,
}

impl<T> PendingLookups<T> {
  pub(crate) const fn new() -> Self {
    Self {
      waiting: Mutex::new(None),
      next: AtomicUsize::new(1),
    }
  }

  fn waiting<R>(
    &self,
    change: impl FnOnce(&mut HashMap<usize, mpsc::SyncSender<T>>) -> R,
  ) -> R {
    let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
    change(waiting.get_or_insert_with(HashMap::new))
  }

  /// Registers a lookup; its answer arrives on the receiver.
  pub(crate) fn start(&self) -> (usize, mpsc::Receiver<T>) {
    let context = self.next.fetch_add(1, Ordering::Relaxed);
    let (answer, answered) = mpsc::sync_channel(1);
    self.waiting(|waiting| waiting.insert(context, answer));
    (context, answered)
  }

  /// The lookup no longer waits; an answer being read finishes first.
  pub(crate) fn give_up(&self, context: usize) {
    self.waiting(|waiting| waiting.remove(&context));
  }

  /// Reads and delivers the answer for `context` if that lookup still
  /// waits; `read` is not called for a lookup that gave up.
  pub(crate) fn answer(&self, context: usize, read: impl FnOnce() -> T) {
    self.waiting(|waiting| {
      if let Some(answer) = waiting.remove(&context) {
        // The receiver lives until `give_up`, which waits for this lock.
        let _undelivered = answer.try_send(read());
      }
    });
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

/// How the system routes `url`. Resolution can block for as long as
/// discovering, fetching and running an auto-config script takes, bounded by
/// a timeout; callers cache the answer per host and reach this machine
/// directly without asking.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub fn system_proxy_for(url: &url::Url) -> SystemRoute {
  // Only HTTP and HTTPS destinations with a host are routed.
  let (Some(_), Some(host)) = (TargetScheme::of(url.scheme()), url.host_str()) else {
    return SystemRoute::Direct;
  };
  #[cfg(target_os = "macos")]
  {
    let _ = host;
    crate::system_proxy_macos::proxy_for(url)
  }
  #[cfg(target_os = "windows")]
  {
    crate::windows_system_proxy::proxy_for(url, host)
  }
}

/// The proxy a WinHTTP or Internet Options proxy list names for `scheme`.
/// The list holds entries separated by semicolons or whitespace, each either
/// `host[:port]` for every scheme or `scheme=host[:port]` for one. A
/// scheme's own entry wins over a shared one, which wins over a `socks=`
/// entry (a SOCKS entry whose version is its server scheme's, else
/// unstated); among equals the first wins.
pub(crate) fn proxy_from_list(list: &str, scheme: TargetScheme) -> Option<Proxy> {
  let mut shared = None;
  let mut socks = None;
  for entry in list
    .split(|character: char| character == ';' || character.is_whitespace())
    .filter(|entry| !entry.is_empty())
  {
    match entry.split_once('=') {
      Some((name, server)) => {
        if name.eq_ignore_ascii_case(scheme.name()) {
          if let Some(proxy) = parse_server(server, ServerScheme::Http) {
            return Some(proxy);
          }
        } else if name.eq_ignore_ascii_case("socks") && socks.is_none() {
          socks = parse_server(server, ServerScheme::Socks(SocksVersion::Unstated));
        }
      }
      None => {
        if shared.is_none() {
          shared = parse_server(entry, ServerScheme::Http);
        }
      }
    }
  }
  shared.or(socks)
}

/// One `[scheme://]host[:port]` server of the `scheme` its entry implies
/// unless it names its own; the protocol's usual port when none is given.
fn parse_server(server: &str, scheme: ServerScheme) -> Option<Proxy> {
  let (scheme, server) = match server.split_once("://") {
    Some((named, rest)) => (ServerScheme::named(named)?, rest),
    None => (scheme, server),
  };
  let protocol = scheme.protocol();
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
    None => protocol.default_port(),
  };
  proxy_at(protocol, host, port)
}

/// A server scheme a Windows proxy list names (`scheme://host`), or the one
/// its entry implies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServerScheme {
  Http,
  Https,
  Socks(SocksVersion),
}

impl ServerScheme {
  fn named(scheme: &str) -> Option<Self> {
    match scheme.to_ascii_lowercase().as_str() {
      "http" => Some(Self::Http),
      "https" => Some(Self::Https),
      "socks" => Some(Self::Socks(SocksVersion::Unstated)),
      "socks4" => Some(Self::Socks(SocksVersion::Four)),
      "socks5" => Some(Self::Socks(SocksVersion::Five)),
      _ => None,
    }
  }

  const fn protocol(self) -> ProxyProtocol {
    match self {
      Self::Http => ProxyProtocol::Http,
      Self::Https => ProxyProtocol::Https,
      Self::Socks(version) => ProxyProtocol::windows_socks(version),
    }
  }
}

/// A proxy at `host` and `port`, when the host is a plausible name or
/// address and the port is not zero.
pub(crate) fn proxy_at(
  protocol: ProxyProtocol,
  host: &str,
  port: u16,
) -> Option<Proxy> {
  let valid = !host.is_empty()
    && port != 0
    && host.chars().all(|character| {
      character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | ':')
    });
  valid.then(|| Proxy {
    protocol,
    host: host.to_owned(),
    port,
  })
}

/// The protocol WinHTTP names a proxy of an auto-proxy answer with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WinHttpScheme {
  Http,
  Https,
  Socks,
  Ftp,
  Other(i32),
}

/// One entry of a WinHTTP auto-proxy answer as the desktop takes it. An
/// entry that is not a proxy is a direct connection (a `DIRECT` entry, or a
/// bypass-list match); `None` for a proxy entry without a usable server.
pub(crate) fn winhttp_hop(
  proxy: bool,
  bypass: bool,
  scheme: WinHttpScheme,
  host: &str,
  port: u16,
) -> Option<Hop> {
  if bypass || !proxy {
    return Some(Hop::Direct);
  }
  let protocol = match scheme {
    WinHttpScheme::Http => ProxyProtocol::Http,
    WinHttpScheme::Https => ProxyProtocol::Https,
    WinHttpScheme::Socks => ProxyProtocol::windows_socks(SocksVersion::Unstated),
    WinHttpScheme::Ftp => return Some(Hop::Unsupported(UnsupportedProxy::Ftp)),
    WinHttpScheme::Other(scheme) => {
      return Some(Hop::Unsupported(UnsupportedProxy::Other(format!(
        "WinHTTP scheme {scheme}"
      ))));
    }
  };
  proxy_at(protocol, host, port).map(Hop::Proxy)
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

  fn proxy(protocol: ProxyProtocol, host: &str, port: u16) -> Option<Proxy> {
    Some(Proxy {
      protocol,
      host: host.to_owned(),
      port,
    })
  }

  fn http(host: &str, port: u16) -> Option<Proxy> {
    proxy(ProxyProtocol::Http, host, port)
  }

  #[test]
  fn a_shared_list_entry_serves_every_scheme() {
    for scheme in [TargetScheme::Http, TargetScheme::Https] {
      assert_eq!(
        proxy_from_list("proxy.corp.test:3128", scheme),
        http("proxy.corp.test", 3128)
      );
    }
    assert_eq!(
      proxy_from_list("http://proxy.corp.test/", TargetScheme::Https),
      http("proxy.corp.test", 80)
    );
  }

  #[test]
  fn a_scheme_entry_wins_over_a_shared_one() {
    let list = "fallback.test:8000;https=secure.test:8443 http=plain.test:8080";
    assert_eq!(
      proxy_from_list(list, TargetScheme::Https),
      http("secure.test", 8443)
    );
    assert_eq!(
      proxy_from_list(list, TargetScheme::Http),
      http("plain.test", 8080)
    );
    assert_eq!(
      proxy_from_list("ftp=ftp.test:21", TargetScheme::Https),
      None
    );
  }

  #[test]
  fn a_socks_entry_serves_schemes_without_their_own() {
    let list = "ftp=ftp.test:21;socks=socks.test";
    assert_eq!(
      proxy_from_list(list, TargetScheme::Https),
      proxy(ProxyProtocol::Socks4, "socks.test", 1080)
    );
    assert_eq!(
      proxy_from_list("socks=socks5://socks.test:9050", TargetScheme::Http),
      proxy(ProxyProtocol::Socks5, "socks.test", 9050)
    );
    // The scheme's own entry and a shared one both win over it.
    assert_eq!(
      proxy_from_list(
        "socks=socks.test:1080;https=secure.test:8443",
        TargetScheme::Https
      ),
      http("secure.test", 8443)
    );
    assert_eq!(
      proxy_from_list(
        "socks=socks.test:1080 shared.test:3128",
        TargetScheme::Https
      ),
      http("shared.test", 3128)
    );
  }

  #[test]
  fn a_server_scheme_picks_the_protocol_and_its_port() {
    assert_eq!(
      proxy_from_list("socks5://socks.test;http.test:8080", TargetScheme::Https),
      proxy(ProxyProtocol::Socks5, "socks.test", 1080)
    );
    assert_eq!(
      proxy_from_list("https://tls.test", TargetScheme::Https),
      proxy(ProxyProtocol::Https, "tls.test", 443)
    );
    assert_eq!(
      proxy_from_list("gopher://old.test:70;http.test:8080", TargetScheme::Https),
      http("http.test", 8080)
    );
    for list in ["", "  ;; ", "host.test:0", "host.test:http", "a/b:8080"] {
      assert_eq!(proxy_from_list(list, TargetScheme::Https), None, "{list}");
    }
  }

  #[test]
  fn a_socks_entry_speaks_the_version_it_states_and_windows_reads_the_rest() {
    for (list, protocol) in [
      ("socks=socks.test", ProxyProtocol::Socks4),
      ("socks=socks://socks.test", ProxyProtocol::Socks4),
      ("socks=socks4://socks.test", ProxyProtocol::Socks4),
      ("socks=SOCKS5://socks.test", ProxyProtocol::Socks5),
      ("socks://socks.test", ProxyProtocol::Socks4),
      ("socks4://socks.test", ProxyProtocol::Socks4),
      ("socks5://socks.test", ProxyProtocol::Socks5),
    ] {
      assert_eq!(
        proxy_from_list(list, TargetScheme::Https),
        proxy(protocol, "socks.test", 1080),
        "{list}"
      );
    }
    for (version, protocol) in [
      (SocksVersion::Four, ProxyProtocol::Socks4),
      (SocksVersion::Five, ProxyProtocol::Socks5),
      (SocksVersion::Unstated, ProxyProtocol::Socks4),
    ] {
      assert_eq!(
        ProxyProtocol::windows_socks(version),
        protocol,
        "{version:?}"
      );
    }
  }

  #[test]
  fn proxy_urls_name_the_protocol_and_bracket_ipv6_hosts() {
    let parsed = proxy_from_list("[fd00::1]:3128", TargetScheme::Https);
    assert_eq!(parsed, http("fd00::1", 3128));
    assert_eq!(parsed.unwrap().url(), "http://[fd00::1]:3128");
    for (protocol, url) in [
      (ProxyProtocol::Http, "http://proxy.test:8080"),
      (ProxyProtocol::Https, "https://proxy.test:8080"),
      (ProxyProtocol::Socks4, "socks4://proxy.test:8080"),
      (ProxyProtocol::Socks5, "socks5h://proxy.test:8080"),
    ] {
      assert_eq!(proxy(protocol, "proxy.test", 8080).unwrap().url(), url);
    }
  }

  #[test]
  fn auto_proxy_entries_keep_their_kind() {
    let entry =
      |proxy, bypass, scheme, host| winhttp_hop(proxy, bypass, scheme, host, 8080);
    assert_eq!(
      entry(true, false, WinHttpScheme::Http, "first.test"),
      http("first.test", 8080).map(Hop::Proxy)
    );
    assert_eq!(
      entry(true, false, WinHttpScheme::Https, "tls.test"),
      proxy(ProxyProtocol::Https, "tls.test", 8080).map(Hop::Proxy)
    );
    assert_eq!(
      entry(true, false, WinHttpScheme::Socks, "socks.test"),
      proxy(ProxyProtocol::Socks4, "socks.test", 8080).map(Hop::Proxy)
    );
    assert_eq!(
      entry(false, true, WinHttpScheme::Http, ""),
      Some(Hop::Direct)
    );
    assert_eq!(
      entry(true, false, WinHttpScheme::Ftp, "ftp.test"),
      Some(Hop::Unsupported(UnsupportedProxy::Ftp))
    );
    assert_eq!(
      entry(true, false, WinHttpScheme::Other(9), "odd.test"),
      Some(Hop::Unsupported(UnsupportedProxy::Other(
        "WinHTTP scheme 9".to_owned()
      )))
    );
    // An entry that is not a proxy is the script's DIRECT.
    assert_eq!(
      entry(false, false, WinHttpScheme::Http, ""),
      Some(Hop::Direct)
    );
    assert_eq!(entry(true, false, WinHttpScheme::Http, ""), None);
    assert_eq!(
      winhttp_hop(true, false, WinHttpScheme::Http, "zero.test", 0),
      None
    );
  }

  #[test]
  fn a_list_that_starts_direct_is_direct() {
    let first = Hop::Proxy(http("first.test", 8080).unwrap());
    assert_eq!(SystemRoute::of_hops(Vec::new()), SystemRoute::Direct);
    assert_eq!(
      SystemRoute::of_hops(vec![Hop::Direct, first.clone()]),
      SystemRoute::Direct
    );
    assert_eq!(
      SystemRoute::of_hops(vec![first.clone(), Hop::Direct]),
      SystemRoute::Listed(vec![first.clone(), Hop::Direct])
    );
    assert_eq!(SystemRoute::of_proxy(None), SystemRoute::Direct);
    assert_eq!(
      SystemRoute::of_proxy(http("first.test", 8080)),
      SystemRoute::Listed(vec![first])
    );
  }

  #[test]
  fn an_auto_config_answer_without_entries_is_a_failed_lookup() {
    let first = Hop::Proxy(http("first.test", 8080).unwrap());
    assert_eq!(auto_config_route(Vec::new()), None);
    assert_eq!(
      auto_config_route(vec![Hop::Direct]),
      Some(SystemRoute::Direct)
    );
    assert_eq!(
      auto_config_route(vec![first.clone(), Hop::Direct]),
      Some(SystemRoute::Listed(vec![first, Hop::Direct]))
    );
  }

  #[test]
  fn an_answer_for_a_lookup_that_gave_up_is_never_read() {
    let lookups = PendingLookups::<u32>::new();
    let (context, answered) = lookups.start();
    lookups.give_up(context);
    lookups.answer(context, || panic!("read after the lookup gave up"));
    assert!(answered.try_recv().is_err());
    // A lookup that still waits gets its answer.
    let (context, answered) = lookups.start();
    lookups.answer(context, || 7);
    assert_eq!(answered.try_recv(), Ok(7));
  }

  #[test]
  fn giving_up_waits_for_an_answer_being_read() {
    let lookups = std::sync::Arc::new(PendingLookups::<u32>::new());
    let (context, answered) = lookups.start();
    let (reading, read_started) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let (order, events) = mpsc::channel();
    let answering = {
      let lookups = std::sync::Arc::clone(&lookups);
      let order = order.clone();
      std::thread::spawn(move || {
        lookups.answer(context, || {
          reading.send(()).unwrap();
          released.recv().unwrap();
          order.send("read").unwrap();
          7
        });
      })
    };
    read_started.recv().unwrap();
    let giving_up = {
      let lookups = std::sync::Arc::clone(&lookups);
      std::thread::spawn(move || {
        lookups.give_up(context);
        order.send("gave up").unwrap();
      })
    };
    release.send(()).unwrap();
    answering.join().unwrap();
    giving_up.join().unwrap();
    assert_eq!(events.iter().collect::<Vec<_>>(), ["read", "gave up"]);
    assert_eq!(answered.try_recv(), Ok(7));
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
  fn wildcards_match_any_run_of_characters() {
    assert!(wildcard_match("*", ""));
    assert!(wildcard_match("a*c*e", "abcde"));
    assert!(wildcard_match("*.test", "a.b.test"));
    assert!(!wildcard_match("*.test", "test"));
    assert!(!wildcard_match("a*c", "abd"));
  }
}
