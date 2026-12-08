//! The proxies macOS routes a URL through, read the way CFNetwork's own
//! clients read them: automatic proxy discovery when the network settings
//! turn it on, then the current settings asked for the proxies of one URL,
//! with an auto-config script (by URL or inline) run for that URL.

use std::{
  cell::Cell,
  ffi::c_void,
  ptr::NonNull,
  sync::{Mutex, PoisonError, TryLockError},
  time::{Duration, Instant},
};

use objc2_core_foundation::{
  CFArray, CFDictionary, CFError, CFNumber, CFRetained, CFRunLoop, CFRunLoopRunResult,
  CFRunLoopSource, CFStreamClientContext, CFString, CFType, CFURL,
};

use crate::system_proxy::{
  Hop, ProxyProtocol, SystemRoute, UnsupportedProxy, proxy_at,
};

/// The longest an auto-config script may take to download and run before the
/// URL connects directly.
const AUTO_CONFIG_TIMEOUT: Duration = Duration::from_secs(10);
/// How often a lookup checks whether the script ahead of it has finished.
const AUTO_CONFIG_LOCK_POLL: Duration = Duration::from_millis(10);
/// A run loop mode of our own, so running it handles only the script run.
const AUTO_CONFIG_RUN_LOOP_MODE: &str = "app.stll.desktop.proxy-auto-config";

/// Where automatic proxy discovery looks for a script: the `wpad` host in
/// the network's own search domains, as the resolver qualifies a bare name.
/// DHCP-announced script locations are not read.
const DISCOVERY_SCRIPT_URL: &str = "http://wpad/wpad.dat";
/// The network settings key that turns automatic proxy discovery on.
const DISCOVERY_ENABLED_KEY: &str = "ProxyAutoDiscoveryEnable";
/// After discovery finds no script, later lookups skip it for this long
/// instead of waiting for it again for every new host.
const DISCOVERY_RETRY: Duration = Duration::from_secs(60);

static DISCOVERY_FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// CFNetwork runs auto-config scripts in a JavaScript context that is not
/// safe to enter from two threads at once.
static AUTO_CONFIG_RUNS: Mutex<()> = Mutex::new(());

type AutoConfigCallback = unsafe extern "C" fn(
  client: *mut c_void,
  proxies: *const CFArray,
  error: *const CFError,
);

#[link(name = "CFNetwork", kind = "framework")]
unsafe extern "C" {
  static kCFProxyTypeKey: &'static CFString;
  static kCFProxyHostNameKey: &'static CFString;
  static kCFProxyPortNumberKey: &'static CFString;
  static kCFProxyAutoConfigurationURLKey: &'static CFString;
  static kCFProxyAutoConfigurationJavaScriptKey: &'static CFString;
  static kCFProxyTypeNone: &'static CFString;
  static kCFProxyTypeHTTP: &'static CFString;
  static kCFProxyTypeHTTPS: &'static CFString;
  static kCFProxyTypeSOCKS: &'static CFString;
  static kCFProxyTypeFTP: &'static CFString;
  static kCFProxyTypeAutoConfigurationURL: &'static CFString;
  static kCFProxyTypeAutoConfigurationJavaScript: &'static CFString;

  fn CFNetworkCopySystemProxySettings() -> Option<NonNull<CFDictionary>>;
  fn CFNetworkCopyProxiesForURL(
    url: &CFURL,
    proxy_settings: &CFDictionary,
  ) -> Option<NonNull<CFArray>>;
  fn CFNetworkCopyProxiesForAutoConfigurationScript(
    script: &CFString,
    target_url: &CFURL,
    error: *mut *mut CFError,
  ) -> Option<NonNull<CFArray>>;
  fn CFNetworkExecuteProxyAutoConfigurationURL(
    script_url: &CFURL,
    target_url: &CFURL,
    callback: AutoConfigCallback,
    client_context: *mut CFStreamClientContext,
  ) -> Option<NonNull<CFRunLoopSource>>;
}

/// The keys and proxy types CFNetwork describes a proxy with.
struct Names {
  kind: &'static CFString,
  host: &'static CFString,
  port: &'static CFString,
  script_url: &'static CFString,
  script: &'static CFString,
  direct: &'static CFString,
  http: &'static CFString,
  https: &'static CFString,
  socks: &'static CFString,
  ftp: &'static CFString,
  auto_config_url: &'static CFString,
  auto_config_script: &'static CFString,
}

fn names() -> Names {
  // SAFETY: CFNetwork exports these as immutable constant strings that live
  // for the whole process.
  unsafe {
    Names {
      kind: kCFProxyTypeKey,
      host: kCFProxyHostNameKey,
      port: kCFProxyPortNumberKey,
      script_url: kCFProxyAutoConfigurationURLKey,
      script: kCFProxyAutoConfigurationJavaScriptKey,
      direct: kCFProxyTypeNone,
      http: kCFProxyTypeHTTP,
      https: kCFProxyTypeHTTPS,
      socks: kCFProxyTypeSOCKS,
      ftp: kCFProxyTypeFTP,
      auto_config_url: kCFProxyTypeAutoConfigurationURL,
      auto_config_script: kCFProxyTypeAutoConfigurationJavaScript,
    }
  }
}

/// The type CFNetwork names a proxy list entry with, one per
/// `kCFProxyType*` constant it exports.
enum ProxyType {
  Direct,
  Http,
  Https,
  /// CFNetwork names no SOCKS version.
  Socks,
  Ftp,
  AutoConfigUrl,
  AutoConfigScript,
  /// A type this code does not know, as CFNetwork names it.
  Other(String),
}

impl ProxyType {
  fn of(kind: &CFString, names: &Names) -> Self {
    [
      (names.direct, Self::Direct),
      (names.http, Self::Http),
      (names.https, Self::Https),
      (names.socks, Self::Socks),
      (names.ftp, Self::Ftp),
      (names.auto_config_url, Self::AutoConfigUrl),
      (names.auto_config_script, Self::AutoConfigScript),
    ]
    .into_iter()
    .find_map(|(name, proxy_type)| (kind == name).then_some(proxy_type))
    .unwrap_or_else(|| Self::Other(kind.to_string()))
  }
}

/// One entry of a CFNetwork proxy list.
enum Entry {
  Hop(Hop),
  ScriptUrl(CFRetained<CFURL>),
  Script(CFRetained<CFString>),
  /// An entry missing a field: no route at all.
  Malformed,
}

/// Where automatic proxy discovery looks, when it last found nothing, and
/// the lock and budget its script run takes.
struct Discovery<'a> {
  script_url: &'a str,
  failed_at: &'a Mutex<Option<Instant>>,
  runs: &'a Mutex<()>,
  timeout: Duration,
}

/// Why a script at a URL gave no answer.
#[derive(Debug, PartialEq, Eq)]
enum ScriptRunFailure {
  /// The script ahead of this one held the lock for this run's whole
  /// budget: nothing was fetched, so nothing is known about the script.
  Busy,
  /// The script was fetched and run, or tried, without an answer.
  Failed,
}

impl Discovery<'_> {
  fn recently_failed(&self) -> bool {
    self
      .failed_at
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .is_some_and(|failed_at| failed_at.elapsed() < DISCOVERY_RETRY)
  }

  fn failed(&self) {
    *self
      .failed_at
      .lock()
      .unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
  }
}

pub(crate) fn proxy_for(url: &url::Url) -> SystemRoute {
  let Some(target) = CFURL::from_string(None, &CFString::from_str(url.as_str()), None)
  else {
    return SystemRoute::Undetermined;
  };
  // SAFETY: The call takes no arguments and returns a dictionary the caller
  // owns, or null.
  let Some(settings) = (unsafe { CFNetworkCopySystemProxySettings() }) else {
    return SystemRoute::Undetermined;
  };
  // SAFETY: The settings follow the Create rule; this takes that reference.
  let settings = unsafe { CFRetained::from_raw(settings) };
  route_for(
    &target,
    &settings,
    &Discovery {
      script_url: DISCOVERY_SCRIPT_URL,
      failed_at: &DISCOVERY_FAILED_AT,
      runs: &AUTO_CONFIG_RUNS,
      timeout: AUTO_CONFIG_TIMEOUT,
    },
  )
}

/// How `settings` route `target`. When they turn automatic discovery on, a
/// script it finds answers for every destination; when it finds none, the
/// rest of the settings (an auto-config script, manual proxies) answer.
fn route_for(
  target: &CFURL,
  settings: &CFDictionary,
  discovery: &Discovery<'_>,
) -> SystemRoute {
  if discovery_enabled(settings) && !discovery.recently_failed() {
    let script_url =
      CFURL::from_string(None, &CFString::from_str(discovery.script_url), None);
    let answer = script_url
      .ok_or(ScriptRunFailure::Failed)
      .and_then(|script_url| {
        run_script_url(&script_url, target, discovery.runs, discovery.timeout)
      });
    match answer {
      Ok(proxies) => return route_of(&proxies, target, false),
      // Discovery never ran: the next lookup tries it again.
      Err(ScriptRunFailure::Busy) => {}
      Err(ScriptRunFailure::Failed) => discovery.failed(),
    }
  }
  // SAFETY: Both arguments are live CoreFoundation objects; the returned
  // array follows the Create rule.
  let Some(proxies) = (unsafe { CFNetworkCopyProxiesForURL(target, settings) }) else {
    return SystemRoute::Undetermined;
  };
  // SAFETY: The array follows the Create rule; this takes that reference.
  let proxies = unsafe { CFRetained::from_raw(proxies) };
  route_of(&proxies, target, true)
}

/// Whether the settings turn automatic proxy discovery on.
fn discovery_enabled(settings: &CFDictionary) -> bool {
  // SAFETY: The proxy settings are a dictionary keyed by strings.
  let settings = unsafe { settings.cast_unchecked::<CFString, CFType>() };
  settings
    .get(&CFString::from_static_str(DISCOVERY_ENABLED_KEY))
    .and_then(|enabled| enabled.downcast::<CFNumber>().ok())
    .and_then(|enabled| enabled.as_i32())
    .is_some_and(|enabled| enabled != 0)
}

/// The entries of a proxy list in order. An auto-config entry is run for
/// `target` when `run_scripts` is set, and its answer is final: the entries
/// after it (CFNetwork lists a direct connection there) are only for a
/// script that fails. A failed run adds nothing, and when nothing else is
/// listed after one failed, the route is undetermined.
fn route_of(proxies: &CFArray, target: &CFURL, run_scripts: bool) -> SystemRoute {
  let names = names();
  // SAFETY: Every element of a CFArray is a CoreFoundation object.
  let proxies = unsafe { proxies.cast_unchecked::<CFType>() };
  let mut hops = Vec::new();
  let mut script_failed = false;
  for index in 0..proxies.len() {
    let Some(entry) = proxies.get(index) else {
      continue;
    };
    let answer = match entry_of(&entry, &names) {
      Entry::Hop(hop) => {
        hops.push(hop);
        continue;
      }
      Entry::ScriptUrl(script_url) if run_scripts => {
        run_script_url(&script_url, target, &AUTO_CONFIG_RUNS, AUTO_CONFIG_TIMEOUT).ok()
      }
      Entry::Script(script) if run_scripts => run_script(&script, target),
      // A script's answer names no further script; nothing to take.
      Entry::ScriptUrl(_) | Entry::Script(_) | Entry::Malformed => continue,
    };
    match answer.map(|answer| route_of(&answer, target, false)) {
      Some(SystemRoute::Listed(listed)) => {
        hops.extend(listed);
        return SystemRoute::of_hops(hops);
      }
      Some(SystemRoute::Direct) => {
        hops.push(Hop::Direct);
        return SystemRoute::of_hops(hops);
      }
      Some(SystemRoute::Undetermined) | None => script_failed = true,
    }
  }
  if hops.is_empty() && script_failed {
    SystemRoute::Undetermined
  } else {
    SystemRoute::of_hops(hops)
  }
}

fn entry_of(entry: &CFType, names: &Names) -> Entry {
  let Some(entry) = entry.downcast_ref::<CFDictionary>() else {
    return Entry::Malformed;
  };
  // SAFETY: CFNetwork describes a proxy with a dictionary keyed by strings.
  let entry = unsafe { entry.cast_unchecked::<CFString, CFType>() };
  let field = |key: &CFString| entry.get(key);
  let Some(kind) = field(names.kind).and_then(|kind| kind.downcast::<CFString>().ok())
  else {
    return Entry::Malformed;
  };
  let kind: &CFString = &kind;
  let server = |protocol: ProxyProtocol| {
    let host = field(names.host)
      .and_then(|host| host.downcast::<CFString>().ok())
      .map(|host| host.to_string())
      .filter(|host| !host.is_empty());
    let port = field(names.port)
      .and_then(|port| port.downcast::<CFNumber>().ok())
      .and_then(|port| port.as_i32())
      .and_then(|port| u16::try_from(port).ok())
      .filter(|port| *port != 0);
    host
      .zip(port)
      .and_then(|(host, port)| proxy_at(protocol, &host, port))
      .map_or(Entry::Malformed, |proxy| Entry::Hop(Hop::Proxy(proxy)))
  };
  match ProxyType::of(kind, names) {
    ProxyType::Direct => Entry::Hop(Hop::Direct),
    // Both are plain HTTP proxies: `HTTPS` names the proxy for HTTPS
    // destinations, which it reaches with `CONNECT`.
    ProxyType::Http | ProxyType::Https => server(ProxyProtocol::Http),
    // CFNetwork, whose settings these are, speaks SOCKS 5 to a SOCKS proxy.
    ProxyType::Socks => server(ProxyProtocol::Socks5),
    ProxyType::Ftp => Entry::Hop(Hop::Unsupported(UnsupportedProxy::Ftp)),
    ProxyType::AutoConfigUrl => field(names.script_url)
      .and_then(|url| url.downcast::<CFURL>().ok())
      .map_or(Entry::Malformed, Entry::ScriptUrl),
    ProxyType::AutoConfigScript => field(names.script)
      .and_then(|script| script.downcast::<CFString>().ok())
      .map_or(Entry::Malformed, Entry::Script),
    ProxyType::Other(kind) => {
      Entry::Hop(Hop::Unsupported(UnsupportedProxy::Other(kind)))
    }
  }
}

/// Runs an inline auto-config script for `target`.
fn run_script(script: &CFString, target: &CFURL) -> Option<CFRetained<CFArray>> {
  let running = AUTO_CONFIG_RUNS
    .lock()
    .unwrap_or_else(PoisonError::into_inner);
  // SAFETY: Both arguments are live CoreFoundation objects and a null error
  // pointer asks for no error object; the array follows the Create rule.
  let proxies = unsafe {
    CFNetworkCopyProxiesForAutoConfigurationScript(script, target, std::ptr::null_mut())
  };
  drop(running);
  // SAFETY: The array follows the Create rule; this takes that reference.
  proxies.map(|proxies| unsafe { CFRetained::from_raw(proxies) })
}

/// Where a script run reports back; it lives on the stack of
/// `run_script_url` until its source is off the run loop.
struct ScriptRun {
  outcome: Cell<Option<Option<CFRetained<CFArray>>>>,
}

unsafe extern "C" fn script_finished(
  client: *mut c_void,
  proxies: *const CFArray,
  _error: *const CFError,
) {
  // SAFETY: `client` is the `ScriptRun` that `run_script_url` passed in and
  // keeps alive until the source that calls this is off the run loop; the
  // callback runs on that run loop's thread.
  let run = unsafe { &*client.cast::<ScriptRun>() };
  let proxies = NonNull::new(proxies.cast_mut()).map(|proxies| {
    // SAFETY: CFNetwork lends the list for the duration of the callback;
    // retaining it keeps it past the return.
    unsafe { CFRetained::retain(proxies) }
  });
  run.outcome.set(Some(proxies));
}

/// Downloads and runs the auto-config script at `script_url` for `target`, on
/// this thread's run loop in a mode of its own, for at most
/// `AUTO_CONFIG_TIMEOUT` including the wait for a script another lookup runs.
fn run_script_url(
  script_url: &CFURL,
  target: &CFURL,
  runs: &Mutex<()>,
  timeout: Duration,
) -> Result<CFRetained<CFArray>, ScriptRunFailure> {
  let deadline = Instant::now() + timeout;
  // One script runs at a time; waiting for the one ahead spends this
  // lookup's own budget, so queued lookups never stack their timeouts.
  let running = loop {
    match runs.try_lock() {
      Ok(running) => break running,
      Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
      Err(TryLockError::WouldBlock) => {
        if Instant::now() >= deadline {
          return Err(ScriptRunFailure::Busy);
        }
        std::thread::sleep(AUTO_CONFIG_LOCK_POLL);
      }
    }
  };
  let run = ScriptRun {
    outcome: Cell::new(None),
  };
  let mut context = CFStreamClientContext {
    version: 0,
    info: (&raw const run).cast_mut().cast(),
    retain: None,
    release: None,
    copyDescription: None,
  };
  // SAFETY: Both URLs are live; the context names `run`, which outlives the
  // source on the run loop (it is removed and invalidated below before `run`
  // goes out of scope); the returned source follows the Create rule.
  let source = unsafe {
    CFNetworkExecuteProxyAutoConfigurationURL(
      script_url,
      target,
      script_finished,
      &raw mut context,
    )
  }
  .ok_or(ScriptRunFailure::Failed)?;
  // SAFETY: The source follows the Create rule; this takes that reference.
  let source = unsafe { CFRetained::from_raw(source) };
  let run_loop = CFRunLoop::current().ok_or(ScriptRunFailure::Failed)?;
  let mode = CFString::from_static_str(AUTO_CONFIG_RUN_LOOP_MODE);
  run_loop.add_source(Some(&*source), Some(&*mode));
  let outcome = loop {
    if let Some(outcome) = run.outcome.take() {
      break outcome;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
      break None;
    }
    let result = CFRunLoop::run_in_mode(Some(&*mode), remaining.as_secs_f64(), true);
    // Finished: nothing is left on the mode to wait for.
    if result == CFRunLoopRunResult::Finished {
      break run.outcome.take().flatten();
    }
  };
  run_loop.remove_source(Some(&*source), Some(&*mode));
  source.invalidate();
  drop(running);
  outcome.ok_or(ScriptRunFailure::Failed)
}

#[cfg(test)]
mod tests {
  use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
      Arc,
      atomic::{AtomicUsize, Ordering},
    },
  };

  use objc2_core_foundation::CFDictionary;

  use super::*;
  use crate::system_proxy::Proxy;

  /// An auto-config script with several entries of each kind.
  const FIXTURE_SCRIPT: &str = r#"function FindProxyForURL(url, host) {
  if (dnsDomainIs(host, ".direct.test")) return "DIRECT";
  return "PROXY first.test:8080; SOCKS socks.test:1080; PROXY second.test:3128; DIRECT";
}"#;

  fn fixture_hops() -> Vec<Hop> {
    let proxy = |protocol, host: &str, port| {
      Hop::Proxy(Proxy {
        protocol,
        host: host.to_owned(),
        port,
      })
    };
    vec![
      proxy(ProxyProtocol::Http, "first.test", 8080),
      proxy(ProxyProtocol::Socks5, "socks.test", 1080),
      proxy(ProxyProtocol::Http, "second.test", 3128),
      Hop::Direct,
    ]
  }

  fn url(url: &str) -> CFRetained<CFURL> {
    CFURL::from_string(None, &CFString::from_str(url), None).unwrap()
  }

  enum Value<'a> {
    Number(i32),
    Text(&'a str),
  }

  fn settings(
    entries: &[(&str, Value<'_>)],
  ) -> CFRetained<CFDictionary<CFString, CFType>> {
    let keys: Vec<_> = entries
      .iter()
      .map(|(key, _)| CFString::from_str(key))
      .collect();
    let values: Vec<CFRetained<CFType>> = entries
      .iter()
      .map(|(_, value)| match value {
        Value::Number(number) => CFRetained::<CFType>::from(CFNumber::new_i32(*number)),
        Value::Text(text) => CFRetained::<CFType>::from(CFString::from_str(text)),
      })
      .collect();
    let keys: Vec<&CFString> = keys.iter().map(|key| &**key).collect();
    let values: Vec<&CFType> = values.iter().map(|value| &**value).collect();
    CFDictionary::from_slices(&keys, &values)
  }

  /// Serves `body` with `status` at every path; counts the requests.
  fn script_server(
    status: &'static str,
    body: &'static str,
  ) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&requests);
    std::thread::spawn(move || {
      for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let mut request = Vec::new();
        let mut buffer = [0; 1024];
        while !request.windows(4).any(|window| window == b"\r\n\r\n") {
          match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => request.extend_from_slice(&buffer[..read]),
          }
        }
        counted.fetch_add(1, Ordering::SeqCst);
        let response = format!(
          "HTTP/1.1 {status}\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
          body.len()
        );
        let _written = stream.write_all(response.as_bytes());
      }
    });
    (format!("http://{address}/wpad.dat"), requests)
  }

  /// Discovery that the settings under test never turn on.
  fn no_discovery<'a>(
    failed_at: &'a Mutex<Option<Instant>>,
    runs: &'a Mutex<()>,
  ) -> Discovery<'a> {
    Discovery {
      script_url: "http://127.0.0.1:9/wpad.dat",
      failed_at,
      runs,
      timeout: AUTO_CONFIG_TIMEOUT,
    }
  }

  #[test]
  fn an_auto_config_script_lists_every_entry_in_order() {
    let script = CFString::from_str(FIXTURE_SCRIPT);
    let target = url("https://api.stll.app/");
    let answer = run_script(&script, &target).unwrap();
    assert_eq!(
      route_of(&answer, &target, false),
      SystemRoute::Listed(fixture_hops())
    );
    let direct = url("https://files.direct.test/");
    let answer = run_script(&script, &direct).unwrap();
    assert_eq!(route_of(&answer, &direct, false), SystemRoute::Direct);
  }

  #[test]
  fn settings_that_name_a_script_route_through_its_answer_alone() {
    let never_failed = Mutex::new(None);
    let runs = Mutex::new(());
    let settings = settings_with_script(FIXTURE_SCRIPT);
    assert_eq!(
      route_for(
        &url("https://api.stll.app/"),
        settings.as_ref(),
        &no_discovery(&never_failed, &runs)
      ),
      SystemRoute::Listed(fixture_hops())
    );
    // A script that never says DIRECT is never followed by a direct
    // connection, though CFNetwork lists one after the script.
    let proxies_only = settings_with_script(
      r#"function FindProxyForURL(url, host) { return "PROXY only.test:8080"; }"#,
    );
    assert_eq!(
      route_for(
        &url("https://api.stll.app/"),
        proxies_only.as_ref(),
        &no_discovery(&never_failed, &runs)
      ),
      SystemRoute::Listed(vec![Hop::Proxy(Proxy {
        protocol: ProxyProtocol::Http,
        host: "only.test".to_owned(),
        port: 8080,
      })])
    );
  }

  fn settings_with_script(script: &str) -> CFRetained<CFDictionary<CFString, CFType>> {
    settings(&[
      ("ProxyAutoConfigEnable", Value::Number(1)),
      ("ProxyAutoConfigJavaScript", Value::Text(script)),
    ])
  }

  #[test]
  fn discovery_takes_the_script_the_network_offers() {
    let (script_url, requests) = script_server("200 OK", FIXTURE_SCRIPT);
    let failed_at = Mutex::new(None);
    let runs = Mutex::new(());
    let discovery = Discovery {
      script_url: &script_url,
      failed_at: &failed_at,
      runs: &runs,
      timeout: AUTO_CONFIG_TIMEOUT,
    };
    let manual = settings(&[
      ("ProxyAutoDiscoveryEnable", Value::Number(1)),
      ("HTTPSEnable", Value::Number(1)),
      ("HTTPSProxy", Value::Text("manual.test")),
      ("HTTPSPort", Value::Number(3128)),
    ]);
    let target = url("https://api.stll.app/");
    assert_eq!(
      route_for(&target, manual.as_ref(), &discovery),
      SystemRoute::Listed(fixture_hops())
    );
    assert!(requests.load(Ordering::SeqCst) >= 1);
    assert!(failed_at.lock().unwrap().is_none());
    // Without discovery the same settings take the manual proxy.
    let manual_only = settings(&[
      ("ProxyAutoDiscoveryEnable", Value::Number(0)),
      ("HTTPSEnable", Value::Number(1)),
      ("HTTPSProxy", Value::Text("manual.test")),
      ("HTTPSPort", Value::Number(3128)),
    ]);
    let before = requests.load(Ordering::SeqCst);
    assert_eq!(
      route_for(&target, manual_only.as_ref(), &discovery),
      SystemRoute::Listed(vec![Hop::Proxy(Proxy {
        protocol: ProxyProtocol::Http,
        host: "manual.test".to_owned(),
        port: 3128,
      })])
    );
    assert_eq!(requests.load(Ordering::SeqCst), before);
  }

  #[test]
  fn discovery_that_finds_no_script_falls_back_and_waits_before_looking_again() {
    let (script_url, requests) = script_server("404 Not Found", "");
    let failed_at = Mutex::new(None);
    let runs = Mutex::new(());
    let discovery = Discovery {
      script_url: &script_url,
      failed_at: &failed_at,
      runs: &runs,
      timeout: AUTO_CONFIG_TIMEOUT,
    };
    let settings = settings(&[
      ("ProxyAutoDiscoveryEnable", Value::Number(1)),
      ("HTTPSEnable", Value::Number(1)),
      ("HTTPSProxy", Value::Text("manual.test")),
      ("HTTPSPort", Value::Number(3128)),
    ]);
    let manual = SystemRoute::Listed(vec![Hop::Proxy(Proxy {
      protocol: ProxyProtocol::Http,
      host: "manual.test".to_owned(),
      port: 3128,
    })]);
    let target = url("https://api.stll.app/");
    assert_eq!(route_for(&target, settings.as_ref(), &discovery), manual);
    let looked = requests.load(Ordering::SeqCst);
    assert!(looked >= 1);
    assert!(failed_at.lock().unwrap().is_some());
    // Another destination does not wait for discovery again.
    assert_eq!(
      route_for(
        &url("https://other.stll.app/"),
        settings.as_ref(),
        &discovery
      ),
      manual
    );
    assert_eq!(requests.load(Ordering::SeqCst), looked);
  }

  #[test]
  fn discovery_that_never_ran_is_tried_again() {
    let (script_url, requests) = script_server("200 OK", FIXTURE_SCRIPT);
    let failed_at = Mutex::new(None);
    // Another script holds the lock for this run's whole budget.
    let runs = Mutex::new(());
    let held = runs.lock().unwrap();
    let busy = Discovery {
      script_url: &script_url,
      failed_at: &failed_at,
      runs: &runs,
      timeout: Duration::ZERO,
    };
    let settings = settings(&[
      ("ProxyAutoDiscoveryEnable", Value::Number(1)),
      ("HTTPSEnable", Value::Number(1)),
      ("HTTPSProxy", Value::Text("manual.test")),
      ("HTTPSPort", Value::Number(3128)),
    ]);
    let target = url("https://api.stll.app/");
    // The lookup falls back to the rest of the settings ...
    assert_eq!(
      route_for(&target, settings.as_ref(), &busy),
      SystemRoute::Listed(vec![Hop::Proxy(Proxy {
        protocol: ProxyProtocol::Http,
        host: "manual.test".to_owned(),
        port: 3128,
      })])
    );
    assert_eq!(requests.load(Ordering::SeqCst), 0);
    // ... without marking discovery as failed, so the next one runs it.
    assert!(failed_at.lock().unwrap().is_none());
    drop(held);
    let free = Discovery {
      script_url: &script_url,
      failed_at: &failed_at,
      runs: &runs,
      timeout: AUTO_CONFIG_TIMEOUT,
    };
    assert_eq!(
      route_for(&target, settings.as_ref(), &free),
      SystemRoute::Listed(fixture_hops())
    );
  }
}
