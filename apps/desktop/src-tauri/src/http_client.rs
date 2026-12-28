//! Desktop HTTP identity, TLS and proxy routing have one owner. Clippy
//! rejects raw clients outside this module, including constructors reached
//! through imports or aliases, and the WebSocket and updater constructors
//! that would pick their own proxy: the runner socket is upgraded from a
//! desktop client here, and the updater's client is configured here.

#![allow(
  clippy::disallowed_types,
  reason = "the desktop HTTP owner constructs identified clients; callers use DesktopHttpClient"
)]

use std::{
  collections::HashMap,
  sync::{
    Arc, LazyLock, Mutex, OnceLock, PoisonError,
    atomic::{AtomicBool, Ordering},
  },
  time::{Duration, Instant},
};

const DESKTOP_HTTP_USER_AGENT: &str = "stella-desktop";
const LOCAL_CLIENT_IDENTITY_HEADER: &str = "x-stella-local-client";
const LOCAL_CLIENT_IDENTITY: &str = concat!("desktop/", env!("CARGO_PKG_VERSION"));
/// Every client, with or without a total timeout, gives up opening a
/// connection after this long, so no request waits on an unreachable host
/// forever.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the proxy the system chose for a destination is reused. Choosing
/// can mean fetching and running an auto-config script; a network change,
/// such as a VPN connecting, reaches new connections within this long, or
/// twice this long where Windows auto-detection found nothing just before.
const PROXY_ROUTE_TTL: Duration = Duration::from_secs(60);
/// How long a listed proxy may take to accept a connection before the next
/// entry of the list is taken instead. A proxy that did not is skipped for
/// `PROXY_ROUTE_TTL`.
const PROXY_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// The variables reqwest reads a proxy from. When one is set, the
/// environment is the whole proxy configuration, as before system routing.
const PROXY_ENVIRONMENT: [&str; 6] = [
  "ALL_PROXY",
  "all_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
];

static SYSTEM_PROXY_ROUTES: LazyLock<Arc<ProxyRoutes>> = LazyLock::new(|| {
  let reachability = Reachability::new(Box::new(accepts_connections), PROXY_ROUTE_TTL);
  Arc::new(ProxyRoutes::new(
    Box::new(move |destination| {
      let route = system_proxy_for(destination, &reachability);
      if route == Route::Blocked {
        noticing_blocked_route();
      }
      route
    }),
    PROXY_ROUTE_TTL,
  ))
});

/// What a destination the system's settings block tells the user, once per
/// lookup rather than per request, so they can be told what to change.
static BLOCKED_ROUTE_NOTICE: BlockedRouteNotice = BlockedRouteNotice::new();

/// Sets what a blocked destination tells the user; the first caller wins.
/// A destination blocked before it was set is told to it once, now.
pub(crate) fn on_blocked_route(notice: impl Fn() + Send + Sync + 'static) {
  BLOCKED_ROUTE_NOTICE.set(Box::new(notice));
}

fn noticing_blocked_route() {
  BLOCKED_ROUTE_NOTICE.blocked();
}

/// The notice for blocked destinations, set once the app can show one. A
/// destination blocked before that (a crash report sent before the app's
/// setup, say) is kept, since its cached route may hold off the next lookup
/// for a while, and told to the notice once it is set.
struct BlockedRouteNotice {
  notice: OnceLock<Box<dyn Fn() + Send + Sync>>,
  blocked_before: AtomicBool,
}

impl BlockedRouteNotice {
  const fn new() -> Self {
    Self {
      notice: OnceLock::new(),
      blocked_before: AtomicBool::new(false),
    }
  }

  fn set(&self, notice: Box<dyn Fn() + Send + Sync>) {
    if self.notice.set(notice).is_err() {
      tracing::warn!("a blocked-route notice was already set; keeping the first");
      return;
    }
    self.tell_blocked_before();
  }

  fn blocked(&self) {
    if let Some(notice) = self.notice.get() {
      notice();
      return;
    }
    self.blocked_before.store(true, Ordering::Release);
    // The notice may have been set since it was read: whichever side takes
    // the flag tells it.
    self.tell_blocked_before();
  }

  /// Tell the notice, once set, of a destination blocked before it was.
  fn tell_blocked_before(&self) {
    if let Some(notice) = self.notice.get()
      && self.blocked_before.swap(false, Ordering::AcqRel)
    {
      notice();
    }
  }
}

/// The TLS provider of every desktop connection: aws-lc-rs, which offers the
/// hybrid X25519MLKEM768 key share first.
pub(crate) fn tls_provider() -> rustls::crypto::CryptoProvider {
  rustls::crypto::aws_lc_rs::default_provider()
}

/// Makes `tls_provider` the process default before any client exists:
/// reqwest builds every client, the updater's included, on that default.
pub(crate) fn install_tls_provider() {
  if tls_provider().install_default().is_err() {
    tracing::error!("a TLS provider was installed before the desktop's own");
  }
}

/// Routes a client's connections the way every desktop connection is
/// routed: through the proxy the environment names when it names one
/// (reqwest reads it when no proxy is added), otherwise through the proxy
/// the system picks for each destination.
fn with_desktop_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
  with_proxy_decision(
    builder,
    environment_names_a_proxy(std::env::var_os),
    &SYSTEM_PROXY_ROUTES,
  )
}

fn with_proxy_decision(
  builder: reqwest::ClientBuilder,
  environment_names_a_proxy: bool,
  routes: &Arc<ProxyRoutes>,
) -> reqwest::ClientBuilder {
  if environment_names_a_proxy {
    builder
  } else {
    builder.proxy(Arc::clone(routes).into_proxy())
  }
}

/// The updater, whose checks and downloads take the desktop's proxy
/// decision for each destination.
pub(crate) fn updater_builder<R: tauri::Runtime>(
  handle: &tauri::AppHandle<R>,
) -> tauri_plugin_updater::UpdaterBuilder {
  #[allow(
    clippy::disallowed_methods,
    reason = "the HTTP owner configures the updater's client"
  )]
  let builder = tauri_plugin_updater::UpdaterExt::updater_builder(handle);
  builder.configure_client(with_desktop_proxy)
}

/// Whether a `101` answer completes this handshake (RFC 6455, 4.1): it
/// upgrades the connection to `websocket`, proves it read the key with the
/// exact accept value, and selects no subprotocol or extension, since the
/// handshake asks for none.
fn accepts_handshake(headers: &reqwest::header::HeaderMap, accept: &str) -> bool {
  use reqwest::header::{
    CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_PROTOCOL,
    UPGRADE,
  };
  let text = |name| {
    headers
      .get_all(name)
      .iter()
      .filter_map(|value| value.to_str().ok())
      .collect::<Vec<_>>()
  };
  let upgrades = text(UPGRADE)
    .iter()
    .any(|value| value.trim().eq_ignore_ascii_case("websocket"));
  let connection_upgrades = text(CONNECTION)
    .iter()
    .flat_map(|value| value.split(','))
    .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
  let accepted =
    matches!(text(SEC_WEBSOCKET_ACCEPT).as_slice(), [value] if *value == accept);
  upgrades
    && connection_upgrades
    && accepted
    && !headers.contains_key(SEC_WEBSOCKET_PROTOCOL)
    && !headers.contains_key(SEC_WEBSOCKET_EXTENSIONS)
}

/// Why a WebSocket handshake did not open a socket.
const MAX_UPGRADE_REFUSAL_BYTES: usize = 16 * 1024;

#[derive(Debug)]
pub(crate) enum UpgradeError {
  /// The request did not complete: no connection, a proxy that refused the
  /// tunnel, TLS, or a timeout.
  Request(reqwest::Error),
  /// The server answered without switching protocols.
  Refused {
    status: reqwest::StatusCode,
    body: Vec<u8>,
    retry_after: Option<Duration>,
  },
  /// The server switched protocols without answering this handshake's key.
  Unaccepted,
}

#[derive(Default)]
pub struct HttpClientOptions {
  /// The whole request, body included. Without one, the caller bounds the
  /// request itself (a per-request timeout, or a stall timeout on a body
  /// whose transfer time depends on the link).
  pub timeout: Option<Duration>,
  pub redirect: reqwest::redirect::Policy,
}

// No Default, Deref, or raw-client conversion: a client can only be created
// with the desktop identity, including in test and fallback paths.
#[derive(Clone)]
pub struct DesktopHttpClient(reqwest::Client);

impl DesktopHttpClient {
  pub fn new(options: HttpClientOptions) -> reqwest::Result<Self> {
    Self::build(options, true)
  }

  /// Like `new`, without the `Referer` reqwest sets on a redirect: for a
  /// fetch whose URL may carry a signed query that a redirect target must not
  /// be sent.
  pub fn new_without_referer(options: HttpClientOptions) -> reqwest::Result<Self> {
    Self::build(options, false)
  }

  /// A client for WebSocket upgrades: HTTP/1.1 only, since an upgrade
  /// cannot ride an HTTP/2 connection, and no total timeout, since the
  /// socket stays open.
  pub(crate) fn new_for_upgrades() -> reqwest::Result<Self> {
    with_desktop_proxy(Self::upgrade_builder())
      .build()
      .map(Self)
  }

  fn upgrade_builder() -> reqwest::ClientBuilder {
    Self::builder(
      HttpClientOptions {
        timeout: None,
        redirect: reqwest::redirect::Policy::none(),
      },
      true,
    )
    .http1_only()
  }

  /// Opens a WebSocket to `url` (`http` or `https`), sending `headers` with
  /// the handshake; the connection takes the proxy this client picks for
  /// `url`, as any request does.
  pub(crate) async fn upgrade_to_websocket(
    &self,
    url: reqwest::Url,
    headers: reqwest::header::HeaderMap,
  ) -> Result<reqwest::Upgraded, UpgradeError> {
    use reqwest::header::{
      CONNECTION, HeaderValue, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE,
    };
    use tokio_tungstenite::tungstenite::handshake::{
      client::generate_key, derive_accept_key,
    };
    let key = generate_key();
    let mut response = self
      .0
      .get(url)
      .headers(headers)
      .header(CONNECTION, HeaderValue::from_static("Upgrade"))
      .header(UPGRADE, HeaderValue::from_static("websocket"))
      .header(SEC_WEBSOCKET_VERSION, HeaderValue::from_static("13"))
      .header(SEC_WEBSOCKET_KEY, key.as_str())
      .send()
      .await
      .map_err(UpgradeError::Request)?;
    let status = response.status();
    if status != reqwest::StatusCode::SWITCHING_PROTOCOLS {
      let retry_after = crate::server_answer::parse_retry_after(response.headers());
      let mut body = Vec::new();
      while let Ok(Some(chunk)) = response.chunk().await {
        let remaining = MAX_UPGRADE_REFUSAL_BYTES.saturating_sub(body.len());
        if remaining == 0 {
          break;
        }
        body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
      }
      return Err(UpgradeError::Refused {
        status,
        body,
        retry_after,
      });
    }
    if !accepts_handshake(response.headers(), &derive_accept_key(key.as_bytes())) {
      return Err(UpgradeError::Unaccepted);
    }
    response.upgrade().await.map_err(UpgradeError::Request)
  }

  /// Like `new`, without proxies from the environment: for tests whose
  /// server is a local listener.
  #[cfg(test)]
  pub fn new_direct(options: HttpClientOptions) -> reqwest::Result<Self> {
    Self::builder(options, true).no_proxy().build().map(Self)
  }

  /// Like `new`, with proxies from `routes` instead of the system's.
  #[cfg(test)]
  fn new_with_routes(
    options: HttpClientOptions,
    routes: &Arc<ProxyRoutes>,
  ) -> reqwest::Result<Self> {
    with_proxy_decision(Self::builder(options, true), false, routes)
      .build()
      .map(Self)
  }

  /// Like `new_for_upgrades`, with proxies from `routes` instead of the
  /// system's.
  #[cfg(test)]
  fn new_for_upgrades_with_routes(routes: &Arc<ProxyRoutes>) -> reqwest::Result<Self> {
    with_proxy_decision(Self::upgrade_builder(), false, routes)
      .build()
      .map(Self)
  }

  fn build(options: HttpClientOptions, referer: bool) -> reqwest::Result<Self> {
    with_desktop_proxy(Self::builder(options, referer))
      .build()
      .map(Self)
  }

  fn builder(options: HttpClientOptions, referer: bool) -> reqwest::ClientBuilder {
    #[allow(
      clippy::disallowed_methods,
      reason = "construct the identified desktop client"
    )]
    let mut builder = reqwest::Client::builder()
      .user_agent(DESKTOP_HTTP_USER_AGENT)
      .default_headers(reqwest::header::HeaderMap::from_iter([(
        reqwest::header::HeaderName::from_static(LOCAL_CLIENT_IDENTITY_HEADER),
        reqwest::header::HeaderValue::from_static(LOCAL_CLIENT_IDENTITY),
      )]))
      .redirect(options.redirect)
      .referer(referer)
      .connect_timeout(CONNECT_TIMEOUT)
      // Application retry owners rebuild possession proofs for each attempt.
      .retry(reqwest::retry::never());
    if let Some(timeout) = options.timeout {
      builder = builder.timeout(timeout);
    }
    builder
  }

  pub fn get(&self, url: impl reqwest::IntoUrl) -> reqwest::RequestBuilder {
    self.0.get(url)
  }

  pub fn put(&self, url: impl reqwest::IntoUrl) -> reqwest::RequestBuilder {
    self.0.put(url)
  }

  pub fn post(&self, url: impl reqwest::IntoUrl) -> reqwest::RequestBuilder {
    self.0.post(url)
  }

  pub fn delete(&self, url: impl reqwest::IntoUrl) -> reqwest::RequestBuilder {
    self.0.delete(url)
  }

  #[cfg(test)]
  pub fn request(
    &self,
    method: reqwest::Method,
    url: impl reqwest::IntoUrl,
  ) -> reqwest::RequestBuilder {
    self.0.request(method, url)
  }
}

fn environment_names_a_proxy(
  read: impl Fn(&'static str) -> Option<std::ffi::OsString>,
) -> bool {
  PROXY_ENVIRONMENT
    .into_iter()
    .any(|name| read(name).is_some_and(|value| !value.is_empty()))
}

/// What the system answered for a destination.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Route {
  /// Connect through this proxy, or directly when `None`.
  Known(Option<reqwest::Url>),
  /// The system could not say, such as when its auto-config script failed
  /// or ran out of time.
  Undetermined,
  /// The system lists only proxies the desktop cannot connect through and
  /// no direct connection: requests fail rather than go around the list.
  Blocked,
}

/// A proxy address no connection can be opened to. A destination routed
/// `Blocked` is sent there, since reqwest can only pick a proxy or a direct
/// connection, so its requests fail at once.
const REFUSING_PROXY: &str = "http://127.0.0.1:0";

fn refusing_proxy() -> Option<reqwest::Url> {
  reqwest::Url::parse(REFUSING_PROXY).ok()
}

type ProxyResolver = Box<dyn Fn(&reqwest::Url) -> Route + Send + Sync>;

/// The proxy each destination (scheme, host and port) is reached through,
/// as `resolve` chooses it, kept for `ttl`. reqwest asks for every new
/// connection; only the first ask per destination in a `ttl` resolves, and
/// asks that arrive while it resolves wait for its answer. An undetermined
/// answer connects directly the asks that waited for it and is never kept:
/// the next ask looks again.
struct ProxyRoutes {
  resolve: ProxyResolver,
  ttl: Duration,
  routes: Mutex<HashMap<String, Arc<RouteSlot>>>,
}

/// One destination's route, locked while it is being chosen.
type RouteSlot = Mutex<Option<(Instant, Route)>>;

impl ProxyRoutes {
  fn new(resolve: ProxyResolver, ttl: Duration) -> Self {
    Self {
      resolve,
      ttl,
      routes: Mutex::new(HashMap::new()),
    }
  }

  fn into_proxy(self: Arc<Self>) -> reqwest::Proxy {
    reqwest::Proxy::custom(move |destination| self.proxy_for(destination))
  }

  fn proxy_for(&self, destination: &reqwest::Url) -> Option<reqwest::Url> {
    // This machine is always reached directly: system proxies exclude it,
    // and a local service's traffic never leaves the machine.
    if is_loopback(destination) {
      return None;
    }
    let asked_at = Instant::now();
    let key = destination.as_str();
    let slot = {
      let mut routes = self.routes.lock().unwrap_or_else(PoisonError::into_inner);
      if let Some(slot) = routes.get(key) {
        Arc::clone(slot)
      } else {
        // Routes nobody is choosing that have expired go; a slot another
        // ask holds stays until that ask is done with it.
        routes.retain(|_, slot| {
          Arc::strong_count(slot) > 1
            || slot
              .try_lock()
              .ok()
              .and_then(|route| route.as_ref().map(|(resolved_at, _)| *resolved_at))
              .is_some_and(|resolved_at| resolved_at.elapsed() < self.ttl)
        });
        let slot = Arc::new(RouteSlot::new(None));
        routes.insert(key.to_owned(), Arc::clone(&slot));
        slot
      }
    };
    // A kept route answers without waiting.
    if let Ok(route) = slot.try_lock()
      && let Some(proxy) = self.answer(route.as_ref(), asked_at)
    {
      return proxy;
    }
    // Waiting for another ask's lookup and running one both block, so both
    // happen off the runtime's workers.
    blocking_on_runtime(|| {
      let mut route = slot.lock().unwrap_or_else(PoisonError::into_inner);
      if let Some(proxy) = self.answer(route.as_ref(), asked_at) {
        return proxy;
      }
      let resolved = (self.resolve)(destination);
      *route = Some((Instant::now(), resolved.clone()));
      drop(route);
      match resolved {
        Route::Known(proxy) => proxy,
        Route::Undetermined => None,
        Route::Blocked => refusing_proxy(),
      }
    })
  }

  /// What a recorded route answers an ask made at `asked_at`: a known route
  /// until it expires; an undetermined one only to asks that were waiting
  /// for that lookup.
  fn answer(
    &self,
    route: Option<&(Instant, Route)>,
    asked_at: Instant,
  ) -> Option<Option<reqwest::Url>> {
    match route? {
      (resolved_at, Route::Known(proxy)) if resolved_at.elapsed() < self.ttl => {
        Some(proxy.clone())
      }
      (resolved_at, Route::Blocked) if resolved_at.elapsed() < self.ttl => {
        Some(refusing_proxy())
      }
      (resolved_at, Route::Undetermined) if *resolved_at >= asked_at => Some(None),
      _ => None,
    }
  }
}

/// Whether `destination` names this machine: a loopback address or a
/// `localhost` name.
fn is_loopback(destination: &reqwest::Url) -> bool {
  let Some(host) = destination.host_str() else {
    return false;
  };
  let host = host.trim_start_matches('[').trim_end_matches(']');
  if let Ok(address) = host.parse::<std::net::IpAddr>() {
    return address.is_loopback();
  }
  let name = host.trim_end_matches('.');
  name.eq_ignore_ascii_case("localhost")
    || name
      .len()
      .checked_sub(".localhost".len())
      .and_then(|start| name.get(start..))
      .is_some_and(|suffix| suffix.eq_ignore_ascii_case(".localhost"))
}

/// Runs blocking `work` from an async context: on a multi-thread runtime
/// the worker hands its other tasks off first, so waiting on an auto-config
/// script stalls only the request that needs it.
fn blocking_on_runtime<T>(work: impl FnOnce() -> T) -> T {
  match tokio::runtime::Handle::try_current() {
    Ok(runtime)
      if runtime.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread =>
    {
      tokio::task::block_in_place(work)
    }
    _ => work(),
  }
}

/// One entry of the list the system routes a destination through, as the
/// desktop takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Listed {
  Direct,
  Proxy(reqwest::Url),
  /// A proxy the desktop cannot connect through, named for the log.
  Unsupported(String),
}

/// The route a list gives: its first entry the desktop can take, in order.
/// A proxy that is not the last such entry is taken only when it accepts a
/// connection, so an unreachable one gives way to the next; the last is
/// taken as it is, so a list that never names a direct connection is never
/// left for one. A list of only unsupported proxies is blocked: it names no
/// route the desktop can take, and no direct connection either.
fn choose_route(listed: &[Listed], reachability: &Reachability) -> Route {
  let mut usable = listed
    .iter()
    .filter(|entry| match entry {
      Listed::Unsupported(form) => {
        tracing::warn!(
          form = %form,
          "the system lists a proxy the desktop cannot connect through; skipping it"
        );
        false
      }
      Listed::Direct | Listed::Proxy(_) => true,
    })
    .peekable();
  while let Some(entry) = usable.next() {
    match entry {
      Listed::Direct => return Route::Known(None),
      Listed::Proxy(proxy) => {
        if usable.peek().is_none() || reachability.reachable(proxy) {
          return Route::Known(Some(proxy.clone()));
        }
      }
      Listed::Unsupported(_) => {}
    }
  }
  tracing::warn!(
    "the system lists no proxy the desktop can connect through and no direct connection; requests to this destination fail until the proxy settings name a supported proxy or DIRECT"
  );
  Route::Blocked
}

/// Whether listed proxies accept connections, remembering for `ttl` the
/// ones that did not.
struct Reachability {
  probe: Box<dyn Fn(&reqwest::Url) -> bool + Send + Sync>,
  ttl: Duration,
  unreachable: Mutex<HashMap<reqwest::Url, Instant>>,
}

impl Reachability {
  fn new(
    probe: Box<dyn Fn(&reqwest::Url) -> bool + Send + Sync>,
    ttl: Duration,
  ) -> Self {
    Self {
      probe,
      ttl,
      unreachable: Mutex::new(HashMap::new()),
    }
  }

  fn reachable(&self, proxy: &reqwest::Url) -> bool {
    let recently_unreachable = self
      .unreachable
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .get(proxy)
      .is_some_and(|failed_at| failed_at.elapsed() < self.ttl);
    if recently_unreachable {
      return false;
    }
    let reachable = (self.probe)(proxy);
    let mut unreachable = self
      .unreachable
      .lock()
      .unwrap_or_else(PoisonError::into_inner);
    unreachable.retain(|_, failed_at| failed_at.elapsed() < self.ttl);
    if reachable {
      unreachable.remove(proxy);
    } else {
      tracing::warn!(
        "a listed proxy did not accept a connection; taking the next entry"
      );
      unreachable.insert(proxy.clone(), Instant::now());
    }
    reachable
  }
}

/// Whether `proxy` accepts a TCP connection within `PROXY_PROBE_TIMEOUT`,
/// one budget for looking up its name and trying each of its addresses.
fn accepts_connections(proxy: &reqwest::Url) -> bool {
  use std::net::ToSocketAddrs;
  let deadline = Instant::now() + PROXY_PROBE_TIMEOUT;
  let (Some(host), Some(port)) = (proxy.host_str(), proxy.port_or_known_default())
  else {
    return false;
  };
  let host = host
    .trim_start_matches('[')
    .trim_end_matches(']')
    .to_owned();
  // The name lookup has no timeout of its own; a lookup that outlives the
  // budget finishes on its own thread, unheard.
  let (found, lookup) = std::sync::mpsc::channel();
  std::thread::spawn(move || {
    let addresses = (host.as_str(), port)
      .to_socket_addrs()
      .map(Iterator::collect::<Vec<_>>);
    let _unheard = found.send(addresses);
  });
  let Ok(Ok(addresses)) = lookup.recv_timeout(PROXY_PROBE_TIMEOUT) else {
    return false;
  };
  let time_left = || deadline.saturating_duration_since(Instant::now());
  connects_before(&addresses, time_left, |address, timeout| {
    std::net::TcpStream::connect_timeout(address, timeout).is_ok()
  })
}

/// Whether one of `addresses` accepts a connection while the budget lasts:
/// each attempt gets only the time left, and none starts once it is spent.
fn connects_before(
  addresses: &[std::net::SocketAddr],
  time_left: impl Fn() -> Duration,
  mut connect: impl FnMut(&std::net::SocketAddr, Duration) -> bool,
) -> bool {
  addresses.iter().any(|address| {
    let left = time_left();
    !left.is_zero() && connect(address, left)
  })
}

/// The proxy the operating system routes `destination` through: its proxy
/// settings, automatic discovery and auto-config script and, on Windows,
/// the machine-wide WinHTTP proxy.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn system_proxy_for(destination: &reqwest::Url, reachability: &Reachability) -> Route {
  use stella_desktop_macos::{Hop, SystemRoute, UnsupportedProxy};
  let hops = match stella_desktop_macos::system_proxy_for(destination) {
    SystemRoute::Direct => return Route::Known(None),
    SystemRoute::Listed(hops) => hops,
    SystemRoute::Undetermined => {
      tracing::warn!(
        "the system proxy auto-config gave no answer; connecting directly and asking again next time"
      );
      return Route::Undetermined;
    }
  };
  let listed: Vec<Listed> = hops
    .into_iter()
    .map(|hop| match hop {
      Hop::Direct => Listed::Direct,
      Hop::Proxy(proxy) => reqwest::Url::parse(&proxy.url()).map_or_else(
        |error| Listed::Unsupported(format!("an address that is not a URL ({error})")),
        Listed::Proxy,
      ),
      Hop::Unsupported(UnsupportedProxy::Ftp) => Listed::Unsupported("FTP".to_owned()),
      Hop::Unsupported(UnsupportedProxy::Other(kind)) => Listed::Unsupported(kind),
    })
    .collect();
  choose_route(&listed, reachability)
}

/// Elsewhere the environment is the only proxy configuration reqwest reads.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_proxy_for(
  _destination: &reqwest::Url,
  _reachability: &Reachability,
) -> Route {
  Route::Known(None)
}

// Building consumes the unsigned builder; callers cannot change method or URL
// after signing, and every send/retry constructs a fresh proof.
pub(crate) struct DeviceProofRequest {
  client: reqwest::Client,
  request: reqwest::Request,
}
impl DeviceProofRequest {
  pub(crate) async fn send(self) -> reqwest::Result<reqwest::Response> {
    self.client.execute(self.request).await
  }
  #[cfg(test)]
  pub(crate) fn build(self) -> reqwest::Request {
    self.request
  }
}

pub(crate) fn device_proof_request(
  builder: reqwest::RequestBuilder,
  key: &crate::device_proof::DeviceKey,
  bearer: Option<&str>,
  nonce: Option<&str>,
) -> Result<DeviceProofRequest, String> {
  let builder = match bearer {
    Some(bearer) => builder.bearer_auth(bearer),
    None => builder,
  };
  let (client, request) = builder.build_split();
  let mut request = request.map_err(crate::logging::request_cause_logged(
    "Could not build desktop account request",
  ))?;
  let proof = key.proof(&request, bearer, nonce)?;
  request.headers_mut().insert(
    "DPoP",
    proof.parse().map_err(crate::logging::with_cause_logged(
      "Could not encode desktop device proof",
    ))?,
  );
  Ok(DeviceProofRequest { client, request })
}

pub(crate) fn unsigned_request(
  builder: reqwest::RequestBuilder,
) -> Result<DeviceProofRequest, String> {
  let (client, request) = builder.build_split();
  Ok(DeviceProofRequest {
    client,
    request: request.map_err(crate::logging::request_cause_logged(
      "Could not build desktop request",
    ))?,
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use axum::{Router, http::HeaderMap, routing::any};

  #[tokio::test]
  async fn every_client_configuration_sends_the_desktop_identity() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let router = Router::new().route(
      "/",
      any(|headers: HeaderMap| async move {
        headers
          .get("user-agent")
          .and_then(|value| value.to_str().ok())
          .unwrap_or_default()
          .to_owned()
      }),
    );
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    for timeout in [
      None,
      Some(Duration::from_secs(3)),
      Some(Duration::from_secs(30)),
    ] {
      for redirect in [
        reqwest::redirect::Policy::none(),
        reqwest::redirect::Policy::default(),
      ] {
        let client =
          DesktopHttpClient::new_direct(HttpClientOptions { timeout, redirect })
            .unwrap();
        for request in [client.get(&url), client.post(&url)] {
          let response = request.send().await.unwrap();
          assert_eq!(response.text().await.unwrap(), DESKTOP_HTTP_USER_AGENT);
        }
      }
    }
    server.abort();
  }

  fn counting_resolver(
    lookups: &Arc<std::sync::atomic::AtomicUsize>,
    route: impl Fn(&reqwest::Url) -> Option<reqwest::Url> + Send + Sync + 'static,
  ) -> ProxyResolver {
    counting_route_resolver(lookups, move |destination| {
      Route::Known(route(destination))
    })
  }

  fn counting_route_resolver(
    lookups: &Arc<std::sync::atomic::AtomicUsize>,
    route: impl Fn(&reqwest::Url) -> Route + Send + Sync + 'static,
  ) -> ProxyResolver {
    let lookups = Arc::clone(lookups);
    Box::new(move |destination| {
      lookups.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
      route(destination)
    })
  }

  /// A resolver whose lookups answer `route` only once the returned sender
  /// releases them, one release per lookup.
  fn gated_resolver(
    lookups: &Arc<std::sync::atomic::AtomicUsize>,
    route: Route,
  ) -> (ProxyResolver, std::sync::mpsc::Sender<()>) {
    let (release, released) = std::sync::mpsc::channel::<()>();
    let released = Mutex::new(released);
    let resolver = counting_route_resolver(lookups, move |_| {
      released
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .recv()
        .unwrap();
      route.clone()
    });
    (resolver, release)
  }

  /// Starts `count` asks for `destination` and returns once every one has
  /// taken hold of the destination's route, so all of them asked before
  /// the first lookup can answer.
  fn concurrent_asks(
    routes: &Arc<ProxyRoutes>,
    destination: &reqwest::Url,
    count: usize,
  ) -> Vec<std::thread::JoinHandle<Option<reqwest::Url>>> {
    let asks = (0..count)
      .map(|_| {
        let routes = Arc::clone(routes);
        let destination = destination.clone();
        std::thread::spawn(move || routes.proxy_for(&destination))
      })
      .collect();
    while routes
      .routes
      .lock()
      .unwrap_or_else(PoisonError::into_inner)
      .get(destination.as_str())
      .map_or(0, Arc::strong_count)
      < count + 1
    {
      std::thread::yield_now();
    }
    asks
  }

  #[test]
  fn an_undetermined_route_connects_directly_and_is_asked_again() {
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (resolver, release) = gated_resolver(&lookups, Route::Undetermined);
    let routes = Arc::new(ProxyRoutes::new(resolver, Duration::from_secs(60)));
    let destination = reqwest::Url::parse("https://api.stll.app").unwrap();
    // Asks waiting on one lookup share its answer.
    let asks = concurrent_asks(&routes, &destination, 4);
    release.send(()).unwrap();
    for ask in asks {
      assert_eq!(ask.join().unwrap(), None);
    }
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
    // A later ask looks again instead of reusing it.
    release.send(()).unwrap();
    assert_eq!(routes.proxy_for(&destination), None);
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 2);
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
  async fn requests_take_the_proxy_chosen_for_their_destination() {
    // A forward proxy answers with the request target it was sent: the full
    // URL when a client proxies through it, only the path when it is the
    // destination itself.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let router =
      Router::new().fallback(|uri: axum::http::Uri| async move { uri.to_string() });
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let proxy = reqwest::Url::parse(&origin).unwrap();
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let routes = Arc::new(ProxyRoutes::new(
      counting_resolver(&lookups, move |destination| {
        (destination.host_str() == Some("proxied.invalid")).then(|| proxy.clone())
      }),
      Duration::from_secs(60),
    ));
    let client = DesktopHttpClient::new_with_routes(
      HttpClientOptions {
        timeout: Some(Duration::from_secs(10)),
        redirect: reqwest::redirect::Policy::none(),
      },
      &routes,
    )
    .unwrap();
    for path in ["/first", "/second"] {
      let url = format!("http://proxied.invalid{path}");
      let response = client.get(&url).send().await.unwrap();
      assert_eq!(response.text().await.unwrap(), url);
    }
    let response = client.get(format!("{origin}/direct")).send().await.unwrap();
    assert_eq!(response.text().await.unwrap(), "/direct");
    // One lookup for the proxied destination, though reqwest asks on every
    // request; the loopback origin is reached directly without one.
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
    server.abort();
  }

  #[test]
  fn this_machine_is_reached_directly_without_a_lookup() {
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let proxy = reqwest::Url::parse("http://proxy.invalid:8080").unwrap();
    let routes = ProxyRoutes::new(
      counting_resolver(&lookups, move |_| Some(proxy.clone())),
      Duration::from_secs(60),
    );
    for local in [
      "http://127.0.0.1:4177/upload",
      "http://127.8.9.10/",
      "http://[::1]:9000/",
      "http://localhost:3000/",
      "https://LocalHost./",
      "http://runner.localhost/",
    ] {
      let destination = reqwest::Url::parse(local).unwrap();
      assert_eq!(routes.proxy_for(&destination), None, "{local}");
    }
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 0);
    // A name that only contains the word is not this machine.
    let remote = reqwest::Url::parse("https://localhost.example.com/").unwrap();
    assert!(routes.proxy_for(&remote).is_some());
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
  }

  #[test]
  fn asks_for_a_destination_being_chosen_wait_for_that_answer() {
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (resolver, release) = gated_resolver(&lookups, Route::Known(None));
    let routes = Arc::new(ProxyRoutes::new(resolver, Duration::from_secs(60)));
    let destination = reqwest::Url::parse("https://api.stll.app").unwrap();
    let asks = concurrent_asks(&routes, &destination, 8);
    release.send(()).unwrap();
    for ask in asks {
      assert_eq!(ask.join().unwrap(), None);
    }
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
    // Another destination is chosen on its own.
    let other = reqwest::Url::parse("https://other.stll.app").unwrap();
    release.send(()).unwrap();
    assert_eq!(routes.proxy_for(&other), None);
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 2);
  }

  #[test]
  fn an_expired_route_is_chosen_again() {
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let routes =
      ProxyRoutes::new(counting_resolver(&lookups, |_| None), Duration::ZERO);
    let destination = reqwest::Url::parse("https://api.stll.app").unwrap();
    assert_eq!(routes.proxy_for(&destination), None);
    assert_eq!(routes.proxy_for(&destination), None);
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 2);
  }

  #[test]
  fn a_proxy_named_in_the_environment_replaces_system_routing() {
    let reading = |set: &'static str, value: &'static str| {
      move |name: &str| (name == set).then(|| std::ffi::OsString::from(value))
    };
    assert!(environment_names_a_proxy(reading(
      "https_proxy",
      "http://proxy.test:3128"
    )));
    assert!(environment_names_a_proxy(reading(
      "ALL_PROXY",
      "http://proxy.test:3128"
    )));
    assert!(!environment_names_a_proxy(reading("HTTPS_PROXY", "")));
    assert!(!environment_names_a_proxy(reading("NO_PROXY", "*")));
  }

  /// The key exchange groups `client` offers a TLS listener, in order.
  async fn offered_groups(client: &DesktopHttpClient) -> Vec<rustls::NamedGroup> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let url = format!("https://{address}/");
    let accepting = listener.try_clone().unwrap();
    let server = std::thread::spawn(move || {
      let (mut stream, _) = accepting.accept().unwrap();
      stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
      let mut acceptor = rustls::server::Acceptor::default();
      loop {
        let read = acceptor.read_tls(&mut stream).unwrap();
        assert_ne!(read, 0, "no ClientHello reached the listener");
        if let Some(accepted) = acceptor.accept().unwrap() {
          return accepted.client_hello().named_groups().map(<[_]>::to_vec);
        }
      }
    });
    // The server reads the ClientHello and hangs up.
    assert!(client.get(&url).send().await.is_err());
    // A client that failed before reaching the listener would leave the
    // server blocked in accept; this empty connection then fails it instead.
    // Otherwise it waits unaccepted in the backlog of the still-open listener.
    drop(std::net::TcpStream::connect(address).unwrap());
    server.join().unwrap().unwrap()
  }

  #[tokio::test]
  async fn clients_offer_post_quantum_key_exchange_first() {
    install_tls_provider();
    let request_client = DesktopHttpClient::new_direct(HttpClientOptions {
      timeout: Some(Duration::from_secs(10)),
      redirect: reqwest::redirect::Policy::none(),
    })
    .unwrap();
    // The runner socket's client.
    let upgrade_client =
      DesktopHttpClient::new_for_upgrades_with_routes(&direct_routes()).unwrap();
    for client in [request_client, upgrade_client] {
      let groups = offered_groups(&client).await;
      assert_eq!(
        groups.first(),
        Some(&rustls::NamedGroup::X25519MLKEM768),
        "{groups:?}"
      );
    }
  }

  /// Routes that reach every destination directly, whatever the
  /// environment names.
  fn direct_routes() -> Arc<ProxyRoutes> {
    Arc::new(ProxyRoutes::new(
      Box::new(|_| Route::Known(None)),
      Duration::from_secs(60),
    ))
  }

  /// A listener that is no longer there: connecting to it is refused.
  fn closed_port() -> reqwest::Url {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    reqwest::Url::parse(&format!("http://{address}")).unwrap()
  }

  fn counting_reachability(
    probes: &Arc<std::sync::atomic::AtomicUsize>,
  ) -> Reachability {
    let probes = Arc::clone(probes);
    Reachability::new(
      Box::new(move |proxy| {
        probes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        accepts_connections(proxy)
      }),
      Duration::from_secs(60),
    )
  }

  #[test]
  fn a_listed_route_takes_the_first_proxy_that_accepts_connections() {
    let live = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let live =
      reqwest::Url::parse(&format!("http://{}", live.local_addr().unwrap())).unwrap();
    let dead = closed_port();
    let probes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let reachability = counting_reachability(&probes);
    let proxy = |url: &reqwest::Url| Listed::Proxy(url.clone());
    assert_eq!(
      choose_route(&[proxy(&dead), proxy(&live), Listed::Direct], &reachability),
      Route::Known(Some(live.clone()))
    );
    assert_eq!(probes.load(std::sync::atomic::Ordering::SeqCst), 2);
    // A direct connection only where the list names one.
    assert_eq!(
      choose_route(&[proxy(&dead), Listed::Direct], &reachability),
      Route::Known(None)
    );
    // The last proxy is taken without asking, even one that is down: the
    // connection fails rather than going around it.
    assert_eq!(
      choose_route(&[proxy(&dead)], &reachability),
      Route::Known(Some(dead.clone()))
    );
    // The proxy that did not answer is not asked again for a while.
    assert_eq!(probes.load(std::sync::atomic::Ordering::SeqCst), 2);
  }

  #[test]
  fn proxies_the_desktop_cannot_use_are_skipped() {
    let probes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let reachability = counting_reachability(&probes);
    let socks = reqwest::Url::parse("socks5h://socks.invalid:1080").unwrap();
    assert_eq!(
      choose_route(
        &[
          Listed::Unsupported("FTP".to_owned()),
          Listed::Proxy(socks.clone())
        ],
        &reachability
      ),
      Route::Known(Some(socks))
    );
    assert_eq!(
      choose_route(&[Listed::Unsupported("FTP".to_owned())], &reachability),
      Route::Blocked
    );
    assert_eq!(probes.load(std::sync::atomic::Ordering::SeqCst), 0);
  }

  /// A SOCKS 5 proxy that serves every connection itself: it records the
  /// destination it was asked for and answers HTTP with the request target.
  async fn socks5_proxy(listener: tokio::net::TcpListener) -> (String, u16) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut stream, _) = listener.accept().await.unwrap();
    let mut greeting = [0; 2];
    stream.read_exact(&mut greeting).await.unwrap();
    assert_eq!(greeting[0], 5);
    let mut methods = vec![0; usize::from(greeting[1])];
    stream.read_exact(&mut methods).await.unwrap();
    // No authentication.
    stream.write_all(&[5, 0]).await.unwrap();
    let mut request = [0; 4];
    stream.read_exact(&mut request).await.unwrap();
    assert_eq!(request[..3], [5, 1, 0], "a CONNECT request");
    assert_eq!(request[3], 3, "the destination by name");
    let length = stream.read_u8().await.unwrap();
    let mut name = vec![0; usize::from(length)];
    stream.read_exact(&mut name).await.unwrap();
    let port = stream.read_u16().await.unwrap();
    stream
      .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
      .await
      .unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
      head.push(stream.read_u8().await.unwrap());
    }
    let head = String::from_utf8(head).unwrap();
    let target = head.split(' ').nth(1).unwrap().to_owned();
    let response = format!(
      "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{target}",
      target.len()
    );
    stream.write_all(response.as_bytes()).await.unwrap();
    (String::from_utf8(name).unwrap(), port)
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
  async fn requests_reach_a_socks_proxy_the_system_lists() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy =
      reqwest::Url::parse(&format!("socks5h://{}", listener.local_addr().unwrap()))
        .unwrap();
    let server = tokio::spawn(socks5_proxy(listener));
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let routes = Arc::new(ProxyRoutes::new(
      counting_resolver(&lookups, move |_| Some(proxy.clone())),
      Duration::from_secs(60),
    ));
    let client = DesktopHttpClient::new_with_routes(
      HttpClientOptions {
        timeout: Some(Duration::from_secs(10)),
        redirect: reqwest::redirect::Policy::none(),
      },
      &routes,
    )
    .unwrap();
    let response = client
      .get("http://proxied.invalid:8080/socks")
      .send()
      .await
      .unwrap();
    assert_eq!(response.text().await.unwrap(), "/socks");
    assert_eq!(server.await.unwrap(), ("proxied.invalid".to_owned(), 8080));
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
  async fn the_runner_socket_takes_the_proxy_chosen_for_its_destination() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
      Message,
      handshake::server::{ErrorResponse, Request, Response},
      protocol::Role,
    };
    // A forward proxy that is also the WebSocket server: it records the
    // request target, the full URL when the client proxies through it.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy =
      reqwest::Url::parse(&format!("http://{}", listener.local_addr().unwrap()))
        .unwrap();
    let server = tokio::spawn(async move {
      let (stream, _) = listener.accept().await.unwrap();
      let (seen, target) = std::sync::mpsc::channel();
      #[allow(
        clippy::result_large_err,
        reason = "tungstenite fixes the handshake callback's error type"
      )]
      let record = move |request: &Request,
                         response: Response|
            -> Result<Response, ErrorResponse> {
        seen.send(request.uri().to_string()).unwrap();
        Ok(response)
      };
      let mut socket = tokio_tungstenite::accept_hdr_async(stream, record)
        .await
        .unwrap();
      let echoed = socket.next().await.unwrap().unwrap();
      socket.send(echoed).await.unwrap();
      target.recv().unwrap()
    });
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let routes = Arc::new(ProxyRoutes::new(
      counting_resolver(&lookups, move |destination| {
        (destination.host_str() == Some("runner.invalid")).then(|| proxy.clone())
      }),
      Duration::from_secs(60),
    ));
    let client = DesktopHttpClient::new_for_upgrades_with_routes(&routes).unwrap();
    let url = reqwest::Url::parse("http://runner.invalid/v1/runner").unwrap();
    let upgraded = client
      .upgrade_to_websocket(url.clone(), reqwest::header::HeaderMap::new())
      .await
      .unwrap();
    let mut socket =
      tokio_tungstenite::WebSocketStream::from_raw_socket(upgraded, Role::Client, None)
        .await;
    socket.send(Message::text("hello")).await.unwrap();
    assert_eq!(
      socket.next().await.unwrap().unwrap(),
      Message::text("hello")
    );
    assert_eq!(server.await.unwrap(), url.as_str());
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
  }

  #[tokio::test]
  async fn an_upgrade_the_server_refuses_says_how() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url =
      reqwest::Url::parse(&format!("http://{}/", listener.local_addr().unwrap()))
        .unwrap();
    let router =
      Router::new().fallback(|| async { axum::http::StatusCode::UNAUTHORIZED });
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let client =
      DesktopHttpClient::new_for_upgrades_with_routes(&direct_routes()).unwrap();
    let refused = client
      .upgrade_to_websocket(url, reqwest::header::HeaderMap::new())
      .await;
    assert!(
      matches!(
        refused,
        Err(UpgradeError::Refused {
          status: reqwest::StatusCode::UNAUTHORIZED,
          ..
        })
      ),
      "{refused:?}"
    );
    server.abort();
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
  async fn the_updater_client_takes_the_desktop_proxy_decision() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let router =
      Router::new().fallback(|uri: axum::http::Uri| async move { uri.to_string() });
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let proxy = reqwest::Url::parse(&origin).unwrap();
    let lookups = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let routes = Arc::new(ProxyRoutes::new(
      counting_resolver(&lookups, move |_| Some(proxy.clone())),
      Duration::from_secs(60),
    ));
    // The updater builds its own client and hands its builder over, as
    // `updater_builder` has it do.
    #[allow(
      clippy::disallowed_methods,
      reason = "stands in for the updater's own client"
    )]
    let builder = reqwest::Client::builder();
    let updater_client = with_proxy_decision(builder, false, &routes)
      .build()
      .unwrap();
    let url = "http://downloads.invalid/latest.json";
    let response = updater_client.get(url).send().await.unwrap();
    assert_eq!(response.text().await.unwrap(), url);
    assert_eq!(lookups.load(std::sync::atomic::Ordering::SeqCst), 1);
    server.abort();
  }

  fn handshake_answer(lines: &[(&'static str, &str)]) -> reqwest::header::HeaderMap {
    lines
      .iter()
      .map(|(name, value)| {
        (
          reqwest::header::HeaderName::from_static(name),
          reqwest::header::HeaderValue::from_str(value).unwrap(),
        )
      })
      .collect()
  }

  #[test]
  fn a_handshake_answer_must_complete_the_upgrade_exactly() {
    let accept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";
    let complete = [
      ("upgrade", "WebSocket"),
      ("connection", "keep-alive, Upgrade"),
      ("sec-websocket-accept", accept),
    ];
    assert!(accepts_handshake(&handshake_answer(&complete), accept));
    let mut flipped_case = complete;
    flipped_case[2] = ("sec-websocket-accept", "S3PPLMBITXAQ9KYGZZHZRBK+XOO=");
    let without_connection = [complete[0], complete[2]];
    let with_protocol = [
      complete[0],
      complete[1],
      complete[2],
      ("sec-websocket-protocol", "chat"),
    ];
    let with_extension = [
      complete[0],
      complete[1],
      complete[2],
      ("sec-websocket-extensions", "permessage-deflate"),
    ];
    let without_upgrade = [complete[1], complete[2]];
    for (case, answer) in [
      ("accept in another case", &flipped_case[..]),
      ("no Connection: Upgrade", &without_connection[..]),
      ("an unrequested subprotocol", &with_protocol[..]),
      ("an unrequested extension", &with_extension[..]),
      ("no Upgrade: websocket", &without_upgrade[..]),
    ] {
      assert!(
        !accepts_handshake(&handshake_answer(answer), accept),
        "{case}"
      );
    }
  }

  #[tokio::test]
  async fn an_upgrade_without_connection_upgrade_is_not_accepted() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url =
      reqwest::Url::parse(&format!("http://{}/", listener.local_addr().unwrap()))
        .unwrap();
    let server = tokio::spawn(async move {
      let (mut stream, _) = listener.accept().await.unwrap();
      let mut head = Vec::new();
      while !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await.unwrap());
      }
      let head = String::from_utf8(head).unwrap();
      let key = head
        .lines()
        .find_map(|line| {
          let (name, value) = line.split_once(':')?;
          name
            .eq_ignore_ascii_case("sec-websocket-key")
            .then(|| value.trim().to_owned())
        })
        .unwrap();
      let accept =
        tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
      // Everything but `Connection: Upgrade`.
      let answer = format!(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nsec-websocket-accept: {accept}\r\n\r\n"
      );
      stream.write_all(answer.as_bytes()).await.unwrap();
      stream
    });
    let client =
      DesktopHttpClient::new_for_upgrades_with_routes(&direct_routes()).unwrap();
    let answered = client
      .upgrade_to_websocket(url, reqwest::header::HeaderMap::new())
      .await;
    assert!(
      matches!(answered, Err(UpgradeError::Unaccepted)),
      "{answered:?}"
    );
    drop(server.await.unwrap());
  }

  #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
  async fn a_destination_with_no_usable_listed_route_is_not_reached_directly() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = listener.local_addr().unwrap();
    let router = Router::new().fallback(|| async { "reached" });
    let server = tokio::spawn(async move {
      axum::serve(listener, router).await.unwrap();
    });
    let probes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let reachability = counting_reachability(&probes);
    let routes = Arc::new(ProxyRoutes::new(
      Box::new(move |_| {
        choose_route(&[Listed::Unsupported("FTP".to_owned())], &reachability)
      }),
      Duration::from_secs(60),
    ));
    // A name that resolves to the origin, so a direct connection would
    // reach it.
    let builder = DesktopHttpClient::builder(
      HttpClientOptions {
        timeout: Some(Duration::from_secs(10)),
        redirect: reqwest::redirect::Policy::none(),
      },
      true,
    )
    .resolve("blocked.test", origin);
    let client = DesktopHttpClient(
      with_proxy_decision(builder, false, &routes)
        .build()
        .unwrap(),
    );
    let url = format!("http://blocked.test:{}/", origin.port());
    let failed = client.get(&url).send().await;
    assert!(
      failed.as_ref().is_err_and(reqwest::Error::is_connect),
      "{failed:?}"
    );
    server.abort();
  }

  #[test]
  fn a_proxy_probe_spends_one_budget_across_its_addresses() {
    use std::cell::Cell;
    let addresses: Vec<std::net::SocketAddr> = vec![
      "192.0.2.1:3128".parse().unwrap(),
      "192.0.2.2:3128".parse().unwrap(),
    ];
    // Neither address answers; each attempt spends all the time it is given.
    let left = Cell::new(PROXY_PROBE_TIMEOUT);
    let mut attempts = Vec::new();
    let accepted = connects_before(
      &addresses,
      || left.get(),
      |address, timeout| {
        attempts.push((*address, timeout));
        left.set(left.get().saturating_sub(timeout));
        false
      },
    );
    assert!(!accepted);
    assert_eq!(attempts, [(addresses[0], PROXY_PROBE_TIMEOUT)]);
    // An address that answers within what is left is taken, and is given
    // only what is left.
    let left = Cell::new(PROXY_PROBE_TIMEOUT);
    let mut given = Vec::new();
    assert!(connects_before(
      &addresses,
      || left.get(),
      |_, timeout| {
        given.push(timeout);
        left.set(left.get().saturating_sub(timeout / 2));
        given.len() == 2
      }
    ));
    assert_eq!(given, [PROXY_PROBE_TIMEOUT, PROXY_PROBE_TIMEOUT / 2]);
  }

  #[test]
  fn a_destination_blocked_before_the_notice_is_set_is_told_to_it_once() {
    let notice = BlockedRouteNotice::new();
    let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    notice.blocked();
    notice.blocked();
    let counter = Arc::clone(&told);
    notice.set(Box::new(move || {
      counter.fetch_add(1, Ordering::Relaxed);
    }));
    // Two early lookups are one blocked setting: told once, at set.
    assert_eq!(told.load(Ordering::Relaxed), 1);
    // From then on each blocked lookup tells it; the notice paces itself.
    notice.blocked();
    assert_eq!(told.load(Ordering::Relaxed), 2);
  }

  #[test]
  fn a_notice_set_before_any_block_is_told_nothing_until_one() {
    let notice = BlockedRouteNotice::new();
    let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&told);
    notice.set(Box::new(move || {
      counter.fetch_add(1, Ordering::Relaxed);
    }));
    assert_eq!(told.load(Ordering::Relaxed), 0);
    notice.blocked();
    assert_eq!(told.load(Ordering::Relaxed), 1);
  }
}
