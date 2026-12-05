//! Desktop HTTP identity and TLS have one owner. Clippy rejects raw clients
//! outside this module, including constructors reached through imports or
//! aliases.

#![allow(
  clippy::disallowed_types,
  reason = "the desktop HTTP owner constructs identified clients; callers use DesktopHttpClient"
)]

use std::time::Duration;

const DESKTOP_HTTP_USER_AGENT: &str = "stella-desktop";
const LOCAL_CLIENT_IDENTITY_HEADER: &str = "x-stella-local-client";
const LOCAL_CLIENT_IDENTITY: &str = concat!("desktop/", env!("CARGO_PKG_VERSION"));
/// Every client, with or without a total timeout, gives up opening a
/// connection after this long, so no request waits on an unreachable host
/// forever.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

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

  fn build(options: HttpClientOptions, referer: bool) -> reqwest::Result<Self> {
    Self::builder(options, referer).build().map(Self)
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
