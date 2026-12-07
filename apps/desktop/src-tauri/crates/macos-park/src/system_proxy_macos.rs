//! The proxy macOS routes a URL through, read the way CFNetwork's own clients
//! read it: the current network settings, asked for the proxies of one URL,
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

use crate::system_proxy::{HttpProxy, SystemRoute};

/// The longest an auto-config script may take to download and run before the
/// URL connects directly.
const AUTO_CONFIG_TIMEOUT: Duration = Duration::from_secs(10);
/// How often a lookup checks whether the script ahead of it has finished.
const AUTO_CONFIG_LOCK_POLL: Duration = Duration::from_millis(10);
/// A run loop mode of our own, so running it handles only the script run.
const AUTO_CONFIG_RUN_LOOP_MODE: &str = "app.stll.desktop.proxy-auto-config";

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
      auto_config_url: kCFProxyTypeAutoConfigurationURL,
      auto_config_script: kCFProxyTypeAutoConfigurationJavaScript,
    }
  }
}

/// One entry of a CFNetwork proxy list.
enum Entry {
  Direct,
  Proxy(HttpProxy),
  ScriptUrl(CFRetained<CFURL>),
  Script(CFRetained<CFString>),
  /// SOCKS, FTP, or an entry missing a field: not a route this client takes.
  Unusable,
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
  // SAFETY: Both arguments are live CoreFoundation objects; the returned
  // array follows the Create rule.
  let Some(proxies) = (unsafe { CFNetworkCopyProxiesForURL(&target, &settings) })
  else {
    return SystemRoute::Undetermined;
  };
  // SAFETY: The array follows the Create rule; this takes that reference.
  let proxies = unsafe { CFRetained::from_raw(proxies) };
  first_route(&proxies, &target, true)
}

/// The first route in a proxy list this client can take; a direct connection
/// when no entry is usable. An auto-config entry is run for `target` when
/// `run_scripts` is set; a failed run moves on to the next entry, and when
/// none answers after one failed, the route is undetermined.
fn first_route(proxies: &CFArray, target: &CFURL, run_scripts: bool) -> SystemRoute {
  let names = names();
  // SAFETY: Every element of a CFArray is a CoreFoundation object.
  let proxies = unsafe { proxies.cast_unchecked::<CFType>() };
  let mut script_failed = false;
  for index in 0..proxies.len() {
    let Some(entry) = proxies.get(index) else {
      continue;
    };
    let resolved = match entry_of(&entry, &names) {
      Entry::Direct => return SystemRoute::Direct,
      Entry::Proxy(proxy) => return SystemRoute::Proxy(proxy),
      Entry::ScriptUrl(script_url) if run_scripts => {
        run_script_url(&script_url, target)
      }
      Entry::Script(script) if run_scripts => run_script(&script, target),
      Entry::ScriptUrl(_) | Entry::Script(_) | Entry::Unusable => continue,
    };
    match resolved {
      Some(resolved) => return first_route(&resolved, target, false),
      None => script_failed = true,
    }
  }
  if script_failed {
    SystemRoute::Undetermined
  } else {
    SystemRoute::Direct
  }
}

fn entry_of(entry: &CFType, names: &Names) -> Entry {
  let Some(entry) = entry.downcast_ref::<CFDictionary>() else {
    return Entry::Unusable;
  };
  // SAFETY: CFNetwork describes a proxy with a dictionary keyed by strings.
  let entry = unsafe { entry.cast_unchecked::<CFString, CFType>() };
  let field = |key: &CFString| entry.get(key);
  let Some(kind) = field(names.kind).and_then(|kind| kind.downcast::<CFString>().ok())
  else {
    return Entry::Unusable;
  };
  let kind: &CFString = &kind;
  if kind == names.direct {
    Entry::Direct
  } else if kind == names.http || kind == names.https {
    let host = field(names.host)
      .and_then(|host| host.downcast::<CFString>().ok())
      .map(|host| host.to_string())
      .filter(|host| !host.is_empty());
    let port = field(names.port)
      .and_then(|port| port.downcast::<CFNumber>().ok())
      .and_then(|port| port.as_i32())
      .and_then(|port| u16::try_from(port).ok())
      .filter(|port| *port != 0);
    match (host, port) {
      (Some(host), Some(port)) => Entry::Proxy(HttpProxy { host, port }),
      _ => Entry::Unusable,
    }
  } else if kind == names.auto_config_url {
    field(names.script_url)
      .and_then(|url| url.downcast::<CFURL>().ok())
      .map_or(Entry::Unusable, Entry::ScriptUrl)
  } else if kind == names.auto_config_script {
    field(names.script)
      .and_then(|script| script.downcast::<CFString>().ok())
      .map_or(Entry::Unusable, Entry::Script)
  } else {
    Entry::Unusable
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
fn run_script_url(script_url: &CFURL, target: &CFURL) -> Option<CFRetained<CFArray>> {
  let deadline = Instant::now() + AUTO_CONFIG_TIMEOUT;
  // One script runs at a time; waiting for the one ahead spends this
  // lookup's own budget, so queued lookups never stack their timeouts.
  let running = loop {
    match AUTO_CONFIG_RUNS.try_lock() {
      Ok(running) => break running,
      Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
      Err(TryLockError::WouldBlock) => {
        if Instant::now() >= deadline {
          return None;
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
  }?;
  // SAFETY: The source follows the Create rule; this takes that reference.
  let source = unsafe { CFRetained::from_raw(source) };
  let run_loop = CFRunLoop::current()?;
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
  outcome
}
