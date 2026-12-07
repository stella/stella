//! Desktop HTTP identity and TLS have one owner. Clippy rejects raw clients
//! outside this module, including constructors reached through imports or
//! aliases.

#![allow(
  clippy::disallowed_types,
  reason = "the desktop HTTP owner constructs identified clients; callers use DesktopHttpClient"
)]

use std::{
  collections::HashMap,
  sync::{Arc, LazyLock, Mutex, PoisonError},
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
  Arc::new(ProxyRoutes::new(
    Box::new(system_proxy_for),
    PROXY_ROUTE_TTL,
  ))
});

/// The TLS provider of every desktop connection: aws-lc-rs, which with
/// `prefer-post-quantum` offers the hybrid X25519MLKEM768 key share first.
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

/// The identity every desktop request carries, for the one connection that
/// is not made through reqwest: the runner's WebSocket upgrade.
pub(crate) fn identity_headers()
-> [(reqwest::header::HeaderName, reqwest::header::HeaderValue); 2] {
  [
    (
      reqwest::header::USER_AGENT,
      reqwest::header::HeaderValue::from_static(DESKTOP_HTTP_USER_AGENT),
    ),
    (
      reqwest::header::HeaderName::from_static(LOCAL_CLIENT_IDENTITY_HEADER),
      reqwest::header::HeaderValue::from_static(LOCAL_CLIENT_IDENTITY),
    ),
  ]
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
    routes: Arc<ProxyRoutes>,
  ) -> reqwest::Result<Self> {
    Self::builder(options, true)
      .proxy(routes.into_proxy())
      .build()
      .map(Self)
  }

  fn build(options: HttpClientOptions, referer: bool) -> reqwest::Result<Self> {
    let builder = Self::builder(options, referer);
    let builder = if environment_names_a_proxy(std::env::var_os) {
      // reqwest reads the environment itself when no proxy is added.
      builder
    } else {
      builder.proxy(Arc::clone(&SYSTEM_PROXY_ROUTES).into_proxy())
    };
    builder.build().map(Self)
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

/// The proxy the operating system routes `destination` through: its proxy
/// settings, auto-config script and, on Windows, auto-detection and the
/// machine-wide WinHTTP proxy.
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn system_proxy_for(destination: &reqwest::Url) -> Route {
  match stella_desktop_macos::system_proxy_for(destination) {
    stella_desktop_macos::SystemRoute::Direct => Route::Known(None),
    stella_desktop_macos::SystemRoute::Proxy(proxy) => Route::Known(
      reqwest::Url::parse(&proxy.url())
        .inspect_err(|error| {
          tracing::warn!(%error, "the system proxy is not a URL; connecting directly");
        })
        .ok(),
    ),
    stella_desktop_macos::SystemRoute::Undetermined => {
      tracing::warn!(
        "the system proxy auto-config gave no answer; connecting directly and asking again next time"
      );
      Route::Undetermined
    }
  }
}

/// Elsewhere the environment is the only proxy configuration reqwest reads.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_proxy_for(_destination: &reqwest::Url) -> Route {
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
      routes,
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

  #[tokio::test]
  async fn clients_offer_post_quantum_key_exchange_first() {
    install_tls_provider();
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
    let client = DesktopHttpClient::new_direct(HttpClientOptions {
      timeout: Some(Duration::from_secs(10)),
      redirect: reqwest::redirect::Policy::none(),
    })
    .unwrap();
    // The server reads the ClientHello and hangs up.
    assert!(client.get(&url).send().await.is_err());
    // A client that failed before reaching the listener would leave the
    // server blocked in accept; this empty connection then fails it instead.
    // Otherwise it waits unaccepted in the backlog of the still-open listener.
    drop(std::net::TcpStream::connect(address).unwrap());
    let groups = server.join().unwrap().unwrap();
    assert_eq!(
      groups.first(),
      Some(&rustls::NamedGroup::X25519MLKEM768),
      "{groups:?}"
    );
  }
}
