//! The proxies Windows routes a URL through, in the order the system's own
//! clients apply them: the user's Internet Options (auto-detection and an
//! auto-config script, run by WinHTTP for this URL; then a manual proxy and
//! its bypass list), then the machine-wide WinHTTP proxy (`netsh winhttp`).
//! An auto-config answer, including "connect directly", is final and keeps
//! every entry in order; a failed detection or script run falls through to
//! the manual and machine proxies.

use std::{
  collections::HashMap,
  ffi::c_void,
  sync::{
    Mutex, PoisonError,
    atomic::{AtomicUsize, Ordering},
    mpsc,
  },
  time::{Duration, Instant},
};

use windows_sys::{
  Win32::{
    Foundation::{ERROR_IO_PENDING, GetLastError, GlobalFree},
    Networking::WinHttp::{
      ERROR_WINHTTP_AUTODETECTION_FAILED, ERROR_WINHTTP_LOGIN_FAILURE,
      ERROR_WINHTTP_TIMEOUT, WINHTTP_ACCESS_TYPE_NAMED_PROXY,
      WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_ASYNC_RESULT,
      WINHTTP_AUTO_DETECT_TYPE_DHCP, WINHTTP_AUTO_DETECT_TYPE_DNS_A,
      WINHTTP_AUTOPROXY_AUTO_DETECT, WINHTTP_AUTOPROXY_CONFIG_URL,
      WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_CALLBACK_FLAG_GETPROXYFORURL_COMPLETE,
      WINHTTP_CALLBACK_FLAG_REQUEST_ERROR,
      WINHTTP_CALLBACK_STATUS_GETPROXYFORURL_COMPLETE,
      WINHTTP_CALLBACK_STATUS_REQUEST_ERROR, WINHTTP_CURRENT_USER_IE_PROXY_CONFIG,
      WINHTTP_FLAG_ASYNC, WINHTTP_INTERNET_SCHEME_FTP, WINHTTP_INTERNET_SCHEME_HTTP,
      WINHTTP_INTERNET_SCHEME_HTTPS, WINHTTP_INTERNET_SCHEME_SOCKS, WINHTTP_PROXY_INFO,
      WINHTTP_PROXY_RESULT, WinHttpCloseHandle, WinHttpCreateProxyResolver,
      WinHttpFreeProxyResult, WinHttpGetDefaultProxyConfiguration,
      WinHttpGetIEProxyConfigForCurrentUser, WinHttpGetProxyForUrlEx,
      WinHttpGetProxyResult, WinHttpOpen, WinHttpSetStatusCallback, WinHttpSetTimeouts,
    },
  },
  core::PWSTR,
};

use crate::system_proxy::{
  Hop, Proxy, SystemRoute, TargetScheme, WinHttpScheme, bypassed, proxy_from_list,
  winhttp_hop,
};

/// Each step of fetching an auto-config script (name lookup, connect, send,
/// receive) gives up after this long.
const AUTO_CONFIG_STEP_TIMEOUT_MS: i32 = 5_000;
/// A whole auto-proxy lookup (detection, fetching and running the script)
/// gives up after this long.
const AUTO_PROXY_TIMEOUT: Duration = Duration::from_secs(10);
/// After auto-detection finds no script on the network, later lookups skip it
/// for this long instead of waiting for it again for every new host. Kept no
/// longer than the lifetime callers give a route, so a network that starts
/// offering a script is found within two route lifetimes.
const AUTO_DETECT_RETRY: Duration = Duration::from_secs(60);

static AUTO_DETECT_FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// Lookups waiting for WinHTTP's answer, by the context number each passed;
/// a lookup that gave up is gone, so a late answer reaches nobody.
static WAITING_LOOKUPS: Mutex<Option<HashMap<usize, mpsc::SyncSender<LookupOutcome>>>> =
  Mutex::new(None);
static NEXT_LOOKUP: AtomicUsize = AtomicUsize::new(1);

/// How a lookup ended: the script's entries, or a WinHTTP error code.
type LookupOutcome = Result<Vec<Hop>, u32>;

/// The user's Internet Options proxy settings.
struct UserSettings {
  auto_detect: bool,
  script_url: Option<String>,
  proxy: Option<String>,
  bypass: Option<String>,
}

/// What WinHTTP's auto-proxy lookup answered for one URL.
enum AutoProxy {
  /// The script's entries, in its order.
  Listed(Vec<Hop>),
  /// Nothing to run, or detection found no script on the network.
  NoAnswer,
  /// A script to run that could not be fetched or run.
  Failed,
}

/// A failed auto-config script falls back to the manual proxy, then the
/// machine-wide one; with neither, the route is undetermined.
pub(crate) fn proxy_for(url: &url::Url, host: &str) -> SystemRoute {
  let route = SystemRoute::of_proxy;
  let Some(scheme) = TargetScheme::of(url.scheme()) else {
    return SystemRoute::Direct;
  };
  let mut script_failed = false;
  if let Some(user) = user_settings() {
    match auto_proxy(url.as_str(), &user) {
      AutoProxy::Listed(hops) => return SystemRoute::of_hops(hops),
      AutoProxy::NoAnswer => {}
      AutoProxy::Failed => script_failed = true,
    }
    if let Some(proxy) = user.proxy.as_deref() {
      return route(listed_proxy(proxy, user.bypass.as_deref(), host, scheme));
    }
  }
  if let Some((proxy, bypass)) = machine_settings() {
    return route(listed_proxy(&proxy, bypass.as_deref(), host, scheme));
  }
  if script_failed {
    SystemRoute::Undetermined
  } else {
    SystemRoute::Direct
  }
}

fn listed_proxy(
  proxy: &str,
  bypass: Option<&str>,
  host: &str,
  scheme: TargetScheme,
) -> Option<Proxy> {
  if bypass.is_some_and(|bypass| bypassed(bypass, host)) {
    return None;
  }
  proxy_from_list(proxy, scheme)
}

fn user_settings() -> Option<UserSettings> {
  let mut settings = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
  // SAFETY: The out-pointer is a live local the call fills.
  if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&raw mut settings) } == 0 {
    return None;
  }
  Some(UserSettings {
    auto_detect: settings.fAutoDetect != 0,
    script_url: take_string(settings.lpszAutoConfigUrl),
    proxy: take_string(settings.lpszProxy),
    bypass: take_string(settings.lpszProxyBypass),
  })
}

/// The machine-wide WinHTTP proxy and its bypass list, when one is set.
fn machine_settings() -> Option<(String, Option<String>)> {
  let mut info = WINHTTP_PROXY_INFO::default();
  // SAFETY: The out-pointer is a live local the call fills.
  if unsafe { WinHttpGetDefaultProxyConfiguration(&raw mut info) } == 0 {
    return None;
  }
  let proxy = take_string(info.lpszProxy);
  let bypass = take_string(info.lpszProxyBypass);
  if info.dwAccessType != WINHTTP_ACCESS_TYPE_NAMED_PROXY {
    return None;
  }
  Some((proxy?, bypass))
}

fn auto_proxy(url: &str, user: &UserSettings) -> AutoProxy {
  let auto_detect = user.auto_detect && !auto_detect_recently_failed();
  if !auto_detect && user.script_url.is_none() {
    return AutoProxy::NoAnswer;
  }
  let Some(session) = Session::open() else {
    return AutoProxy::Failed;
  };
  let url = wide(url);
  let script_url = user.script_url.as_deref().map(wide);
  let mut flags = 0;
  let mut detect_flags = 0;
  if auto_detect {
    flags |= WINHTTP_AUTOPROXY_AUTO_DETECT;
    detect_flags = WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
  }
  if script_url.is_some() {
    flags |= WINHTTP_AUTOPROXY_CONFIG_URL;
  }
  let mut options = WINHTTP_AUTOPROXY_OPTIONS {
    dwFlags: flags,
    dwAutoDetectFlags: detect_flags,
    lpszAutoConfigUrl: script_url
      .as_ref()
      .map_or(std::ptr::null(), |url| url.as_ptr()),
    lpvReserved: std::ptr::null_mut(),
    dwReserved: 0,
    fAutoLogonIfChallenged: 0,
  };
  // A script server that asks for credentials gets the user's Windows logon
  // on a second try, as Microsoft recommends, never on the first.
  for auto_logon in [0, 1] {
    options.fAutoLogonIfChallenged = auto_logon;
    let error = match lookup(&session, &url, &options) {
      Ok(hops) => return AutoProxy::Listed(hops),
      Err(error) => error,
    };
    // Detection alone that finds no script is an answer: there is none.
    if error == ERROR_WINHTTP_AUTODETECTION_FAILED && script_url.is_none() {
      remember_auto_detect_failed();
      return AutoProxy::NoAnswer;
    }
    if error != ERROR_WINHTTP_LOGIN_FAILURE {
      break;
    }
  }
  AutoProxy::Failed
}

/// Runs one auto-proxy lookup for `url` and returns the script's entries in
/// order, or the WinHTTP error it failed with. WinHTTP copies `url` and
/// `options` during the call; the answer arrives on its own thread.
fn lookup(
  session: &Session,
  url: &[u16],
  options: &WINHTTP_AUTOPROXY_OPTIONS,
) -> Result<Vec<Hop>, u32> {
  let mut resolver = std::ptr::null_mut();
  // SAFETY: The session is open and asynchronous; the out-pointer is a live
  // local the call fills.
  let error = unsafe { WinHttpCreateProxyResolver(session.0, &raw mut resolver) };
  if error != 0 {
    return Err(error);
  }
  let resolver = Handle(resolver);
  // SAFETY: The resolver is open; the callback is a plain function that
  // touches only the resolver it is called for and process-wide state.
  let previous = unsafe {
    WinHttpSetStatusCallback(
      resolver.0,
      Some(lookup_finished),
      WINHTTP_CALLBACK_FLAG_GETPROXYFORURL_COMPLETE
        | WINHTTP_CALLBACK_FLAG_REQUEST_ERROR,
      0,
    )
  };
  // WINHTTP_INVALID_STATUS_CALLBACK: the callback was not installed, so no
  // answer would ever arrive.
  if previous.is_some_and(|previous| previous as usize == usize::MAX) {
    // SAFETY: Reads this thread's last error, set by the failed call above.
    return Err(unsafe { GetLastError() });
  }
  let context = NEXT_LOOKUP.fetch_add(1, Ordering::Relaxed);
  let (finished, outcome) = mpsc::sync_channel(1);
  waiting_lookups(|waiting| waiting.insert(context, finished));
  // SAFETY: The resolver is open, `url` is a null-terminated UTF-16 string
  // and `options` a live structure whose script URL outlives the call.
  let started =
    unsafe { WinHttpGetProxyForUrlEx(resolver.0, url.as_ptr(), options, context) };
  let outcome = if started == ERROR_IO_PENDING {
    outcome
      .recv_timeout(AUTO_PROXY_TIMEOUT)
      .unwrap_or(Err(ERROR_WINHTTP_TIMEOUT))
  } else {
    Err(started)
  };
  waiting_lookups(|waiting| waiting.remove(&context));
  // Closing the resolver cancels a lookup that is still running; its late
  // answer finds nobody waiting.
  drop(resolver);
  outcome
}

fn waiting_lookups<T>(
  change: impl FnOnce(&mut HashMap<usize, mpsc::SyncSender<LookupOutcome>>) -> T,
) -> T {
  let mut waiting = WAITING_LOOKUPS
    .lock()
    .unwrap_or_else(PoisonError::into_inner);
  change(waiting.get_or_insert_with(HashMap::new))
}

/// WinHTTP's notice that a lookup finished or failed. A finished lookup's
/// entries are read here, on the resolver it finished on, and handed with
/// the outcome to the lookup waiting under `context`, if it still waits.
unsafe extern "system" fn lookup_finished(
  resolver: *mut c_void,
  context: usize,
  status: u32,
  information: *mut c_void,
  _information_length: u32,
) {
  let outcome = match status {
    WINHTTP_CALLBACK_STATUS_GETPROXYFORURL_COMPLETE => proxy_result(resolver),
    WINHTTP_CALLBACK_STATUS_REQUEST_ERROR => {
      let error = if information.is_null() {
        ERROR_WINHTTP_TIMEOUT
      } else {
        // SAFETY: With a request error WinHTTP passes a WINHTTP_ASYNC_RESULT
        // that lives for the duration of the callback.
        unsafe { (*information.cast::<WINHTTP_ASYNC_RESULT>()).dwError }
      };
      Err(error)
    }
    _ => return,
  };
  if let Some(waiting) = waiting_lookups(|waiting| waiting.remove(&context)) {
    // A lookup that gave up meanwhile no longer listens.
    let _undelivered = waiting.try_send(outcome);
  }
}

/// The entries of the lookup that finished on `resolver`, in order.
fn proxy_result(resolver: *mut c_void) -> LookupOutcome {
  let mut result = WINHTTP_PROXY_RESULT::default();
  // SAFETY: WinHTTP reports a finished lookup on this resolver, which stays
  // open for the callback; the out-pointer is a live local the call fills.
  let error = unsafe { WinHttpGetProxyResult(resolver, &raw mut result) };
  if error != 0 {
    return Err(error);
  }
  let entries = if result.pEntries.is_null() {
    &[][..]
  } else {
    // SAFETY: WinHTTP filled `cEntries` entries at `pEntries`, which stay
    // valid until the result is freed below.
    unsafe {
      std::slice::from_raw_parts(
        result.pEntries,
        usize::try_from(result.cEntries).unwrap_or(0),
      )
    }
  };
  let hops = entries
    .iter()
    .filter_map(|entry| {
      let scheme = match entry.ProxyScheme {
        WINHTTP_INTERNET_SCHEME_HTTP => WinHttpScheme::Http,
        WINHTTP_INTERNET_SCHEME_HTTPS => WinHttpScheme::Https,
        WINHTTP_INTERNET_SCHEME_SOCKS => WinHttpScheme::Socks,
        WINHTTP_INTERNET_SCHEME_FTP => WinHttpScheme::Ftp,
        other => WinHttpScheme::Other(other),
      };
      let host = read_string(entry.pwszProxy).unwrap_or_default();
      winhttp_hop(
        entry.fProxy != 0,
        entry.fBypass != 0,
        scheme,
        &host,
        entry.ProxyPort,
      )
    })
    .collect();
  // SAFETY: The result was filled above and is freed once; nothing reads it
  // after this.
  unsafe { WinHttpFreeProxyResult(&raw mut result) };
  Ok(hops)
}

fn auto_detect_recently_failed() -> bool {
  AUTO_DETECT_FAILED_AT
    .lock()
    .unwrap_or_else(PoisonError::into_inner)
    .is_some_and(|failed_at| failed_at.elapsed() < AUTO_DETECT_RETRY)
}

fn remember_auto_detect_failed() {
  *AUTO_DETECT_FAILED_AT
    .lock()
    .unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
}

/// A WinHTTP handle, closed on drop.
struct Handle(*mut c_void);

impl Drop for Handle {
  fn drop(&mut self) {
    // SAFETY: The handle is open and closed only here.
    unsafe { WinHttpCloseHandle(self.0) };
  }
}

/// An asynchronous WinHTTP session that only runs auto-proxy lookups;
/// closed on drop.
struct Session(*mut c_void);

impl Session {
  fn open() -> Option<Self> {
    let agent = wide("stella-desktop");
    // SAFETY: The agent is a null-terminated UTF-16 string that outlives the
    // call; null proxy and bypass names go with the no-proxy access type.
    let handle = unsafe {
      WinHttpOpen(
        agent.as_ptr(),
        WINHTTP_ACCESS_TYPE_NO_PROXY,
        std::ptr::null(),
        std::ptr::null(),
        WINHTTP_FLAG_ASYNC,
      )
    };
    if handle.is_null() {
      return None;
    }
    let session = Self(handle);
    let timeout = AUTO_CONFIG_STEP_TIMEOUT_MS;
    // SAFETY: The handle is an open session. A failure keeps WinHTTP's
    // default timeouts, which still end every step.
    unsafe { WinHttpSetTimeouts(session.0, timeout, timeout, timeout, timeout) };
    Some(session)
  }
}

impl Drop for Session {
  fn drop(&mut self) {
    // SAFETY: The handle is open and closed only here.
    unsafe { WinHttpCloseHandle(self.0) };
  }
}

/// A string WinHTTP allocated for the caller, freed after it is copied.
/// `None` for a null or blank string.
fn take_string(value: PWSTR) -> Option<String> {
  let text = read_string(value);
  if !value.is_null() {
    // SAFETY: WinHTTP allocated the string with GlobalAlloc for the caller to
    // free once; nothing reads it after this.
    unsafe { GlobalFree(value.cast()) };
  }
  text
}

/// A null-terminated string WinHTTP owns, copied. `None` for a null or
/// blank string.
fn read_string(value: PWSTR) -> Option<String> {
  if value.is_null() {
    return None;
  }
  let mut length = 0;
  // SAFETY: WinHTTP returns a null-terminated UTF-16 string, so every unit
  // up to and including the terminator is readable.
  while unsafe { *value.add(length) } != 0 {
    length += 1;
  }
  // SAFETY: The `length` units before the terminator were just read.
  let text =
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(value, length) });
  Some(text).filter(|text| !text.trim().is_empty())
}

fn wide(text: &str) -> Vec<u16> {
  text.encode_utf16().chain(std::iter::once(0)).collect()
}
