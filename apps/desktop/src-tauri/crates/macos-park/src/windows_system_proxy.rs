//! The proxy Windows routes a URL through, in the order the system's own
//! clients apply it: the user's Internet Options (auto-detection and an
//! auto-config script, run by WinHTTP for this URL; then a manual proxy and
//! its bypass list), then the machine-wide WinHTTP proxy (`netsh winhttp`).
//! An auto-config answer, including "connect directly", is final; a failed
//! detection or script run falls through to the manual and machine proxies.

use std::{
  ffi::c_void,
  sync::{Mutex, PoisonError},
  time::{Duration, Instant},
};

use windows_sys::{
  Win32::{
    Foundation::{GetLastError, GlobalFree},
    Networking::WinHttp::{
      ERROR_WINHTTP_AUTODETECTION_FAILED, ERROR_WINHTTP_LOGIN_FAILURE,
      WINHTTP_ACCESS_TYPE_NAMED_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY,
      WINHTTP_AUTO_DETECT_TYPE_DHCP, WINHTTP_AUTO_DETECT_TYPE_DNS_A,
      WINHTTP_AUTOPROXY_AUTO_DETECT, WINHTTP_AUTOPROXY_CONFIG_URL,
      WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_CURRENT_USER_IE_PROXY_CONFIG,
      WINHTTP_PROXY_INFO, WinHttpCloseHandle, WinHttpGetDefaultProxyConfiguration,
      WinHttpGetIEProxyConfigForCurrentUser, WinHttpGetProxyForUrl, WinHttpOpen,
      WinHttpSetTimeouts,
    },
  },
  core::PWSTR,
};

use crate::system_proxy::{
  HttpProxy, SystemRoute, TargetScheme, bypassed, proxy_from_list,
};

/// Each step of fetching an auto-config script (name lookup, connect, send,
/// receive) gives up after this long.
const AUTO_CONFIG_STEP_TIMEOUT_MS: i32 = 5_000;
/// After auto-detection finds no script on the network, later lookups skip it
/// for this long instead of waiting for it again for every new host. Kept no
/// longer than the lifetime callers give a route, so a network that starts
/// offering a script is found within two route lifetimes.
const AUTO_DETECT_RETRY: Duration = Duration::from_secs(60);

static AUTO_DETECT_FAILED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// The user's Internet Options proxy settings.
struct UserSettings {
  auto_detect: bool,
  script_url: Option<String>,
  proxy: Option<String>,
  bypass: Option<String>,
}

/// What WinHTTP's auto-proxy lookup answered for one URL.
enum AutoProxy {
  Direct,
  Proxies(String),
  /// Nothing to run, or detection found no script on the network.
  NoAnswer,
  /// A script to run that could not be fetched or run.
  Failed,
}

/// A failed auto-config script falls back to the manual proxy, then the
/// machine-wide one; with neither, the route is undetermined.
pub(crate) fn proxy_for(url: &url::Url, host: &str) -> SystemRoute {
  let route =
    |proxy: Option<HttpProxy>| proxy.map_or(SystemRoute::Direct, SystemRoute::Proxy);
  let Some(scheme) = TargetScheme::of(url.scheme()) else {
    return SystemRoute::Direct;
  };
  let mut script_failed = false;
  if let Some(user) = user_settings() {
    match auto_proxy(url.as_str(), &user) {
      AutoProxy::Direct => return SystemRoute::Direct,
      AutoProxy::Proxies(list) => return route(proxy_from_list(&list, scheme)),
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
) -> Option<HttpProxy> {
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
    let mut info = WINHTTP_PROXY_INFO::default();
    // SAFETY: The session is open, `url` and the script URL are
    // null-terminated UTF-16 strings that outlive the call, and both
    // structures are live locals.
    let found = unsafe {
      WinHttpGetProxyForUrl(session.0, url.as_ptr(), &raw mut options, &raw mut info)
    };
    if found != 0 {
      let proxies = take_string(info.lpszProxy);
      drop(take_string(info.lpszProxyBypass));
      return match (info.dwAccessType, proxies) {
        (WINHTTP_ACCESS_TYPE_NAMED_PROXY, Some(proxies)) => AutoProxy::Proxies(proxies),
        _ => AutoProxy::Direct,
      };
    }
    // SAFETY: Reads this thread's last error, set by the failed call above.
    let error = unsafe { GetLastError() };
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

/// A WinHTTP session that only runs auto-proxy lookups; closed on drop.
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
        0,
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
  // SAFETY: WinHTTP allocated the string with GlobalAlloc for the caller to
  // free once; nothing reads it after this.
  unsafe { GlobalFree(value.cast()) };
  Some(text).filter(|text| !text.trim().is_empty())
}

fn wide(text: &str) -> Vec<u16> {
  text.encode_utf16().chain(std::iter::once(0)).collect()
}
