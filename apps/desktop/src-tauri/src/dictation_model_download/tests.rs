//! The resume decision over every response shape, then downloads against a
//! local HTTP server that drops, stalls, trickles or answers the wrong range.

use std::{
  io::Write as _,
  sync::{Arc, Mutex},
};

use tokio::{
  io::{AsyncReadExt, AsyncWriteExt},
  net::{TcpListener, TcpStream},
};

use super::*;
use crate::{harness_archive::tests::TempDir, http_client::HttpClientOptions};

const TOTAL: u64 = 1_000;

#[test]
fn only_a_partial_answer_that_continues_the_part_is_appended() {
  assert_eq!(
    answer(
      400,
      TOTAL,
      StatusCode::PARTIAL_CONTENT,
      Some("bytes 400-999/1000")
    ),
    Answer::Rest
  );
  assert_eq!(
    answer(400, TOTAL, StatusCode::OK, Some("bytes 400-999/1000")),
    Answer::Whole
  );
  for range in [
    None,
    Some("bytes 401-999/1000"),
    Some("bytes 400-998/1000"),
    Some("bytes 400-999/*"),
    Some("bytes 400-999/1001"),
    Some("bytes +400-999/1000"),
    Some("items 400-999/1000"),
    Some("bytes 400-999"),
    Some(""),
  ] {
    assert_eq!(
      answer(400, TOTAL, StatusCode::PARTIAL_CONTENT, range),
      Answer::Restart,
      "{range:?}"
    );
  }
  // Nothing was asked for: a partial answer is no file at all.
  assert_eq!(
    answer(
      0,
      TOTAL,
      StatusCode::PARTIAL_CONTENT,
      Some("bytes 0-999/1000")
    ),
    Answer::Restart
  );
  assert_eq!(
    answer(400, TOTAL, StatusCode::RANGE_NOT_SATISFIABLE, None),
    Answer::Restart
  );
}

/// One component of a generated `Content-Range`, and the number it stands
/// for when it is well formed.
fn spellings(value: u64) -> Vec<(String, Option<u64>)> {
  vec![
    (value.to_string(), Some(value)),
    (format!("0{value}"), Some(value)),
    (format!("+{value}"), None),
    (format!(" {value}"), None),
    (format!("{value}x"), None),
    (String::new(), None),
    ("*".to_string(), None),
  ]
}

// Every status, offset and spelling of the range: the part grows only from
// a 206 whose range, read as numbers, starts at the part and covers the rest
// of the file; a 200 always replaces it; anything else is not appended.
#[test]
fn the_resume_decision_holds_over_every_response_shape() {
  let statuses = [
    StatusCode::OK,
    StatusCode::PARTIAL_CONTENT,
    StatusCode::RANGE_NOT_SATISFIABLE,
    StatusCode::NOT_FOUND,
    StatusCode::FORBIDDEN,
    StatusCode::REQUEST_TIMEOUT,
    StatusCode::TOO_MANY_REQUESTS,
    StatusCode::INTERNAL_SERVER_ERROR,
    StatusCode::SERVICE_UNAVAILABLE,
    StatusCode::MOVED_PERMANENTLY,
  ];
  let mut cases = 0;
  for from in [0, 1, TOTAL / 2, TOTAL - 1] {
    for (start, start_value) in spellings(from).into_iter().chain(spellings(from + 1)) {
      for (end, end_value) in spellings(TOTAL - 1).into_iter().chain(spellings(TOTAL)) {
        for (complete, complete_value) in
          spellings(TOTAL).into_iter().chain(spellings(TOTAL - 1))
        {
          for prefix in ["bytes ", "bytes=", ""] {
            let range = format!("{prefix}{start}-{end}/{complete}");
            for status in statuses {
              cases += 1;
              let continues = prefix == "bytes "
                && start_value == Some(from)
                && end_value == Some(TOTAL - 1)
                && complete_value == Some(TOTAL);
              let expected = match status {
                StatusCode::OK => Answer::Whole,
                StatusCode::PARTIAL_CONTENT if from > 0 && continues => Answer::Rest,
                StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => {
                  Answer::Restart
                }
                status => Answer::Failed(status),
              };
              assert_eq!(
                answer(from, TOTAL, status, Some(&range)),
                expected,
                "{from} {status} {range:?}"
              );
            }
          }
        }
      }
    }
  }
  assert!(cases > 10_000, "{cases}");
}

#[test]
fn only_transient_statuses_are_tried_again() {
  for (status, retries) in [
    (StatusCode::INTERNAL_SERVER_ERROR, true),
    (StatusCode::BAD_GATEWAY, true),
    (StatusCode::SERVICE_UNAVAILABLE, true),
    (StatusCode::REQUEST_TIMEOUT, true),
    (StatusCode::TOO_MANY_REQUESTS, true),
    (StatusCode::NOT_FOUND, false),
    (StatusCode::FORBIDDEN, false),
    (StatusCode::GONE, false),
  ] {
    assert_eq!(failed_status(status).retries(), retries, "{status}");
  }
  for error in [
    DownloadError::TooLarge,
    DownloadError::Verification,
    DownloadError::Storage("disk full".into()),
  ] {
    assert!(!error.retries(), "{error}");
  }
  for error in [
    DownloadError::Stalled,
    DownloadError::EndedEarly,
    DownloadError::RangeMismatch,
    DownloadError::Connection("reset".into()),
  ] {
    assert!(error.retries(), "{error}");
  }
}

#[test]
fn a_part_is_named_for_its_digest_and_other_parts_are_removed() {
  let dir = TempDir::new();
  let target = dir.path().join("model.gguf");
  let source = ModelSource {
    url: "https://models.example/model.gguf",
    bytes: TOTAL,
    sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59",
  };
  let part = part_path(&target, &source);
  assert_eq!(part, dir.path().join("model.007a59761e925877.part"));
  for name in [
    "model.007a59761e925877.part",
    "model.part",
    "model.0000.part",
    "notes.txt",
  ] {
    write_part(&dir.path().join(name), b"x");
  }
  remove_other_parts(&part);
  let mut left: Vec<String> = std::fs::read_dir(dir.path())
    .unwrap()
    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
    .collect();
  left.sort();
  assert_eq!(left, ["model.007a59761e925877.part", "notes.txt"]);
}

/// How the test server answers one request.
#[derive(Debug, Clone, Copy)]
enum Reply {
  /// The range asked for, or the whole file; `cut` ends the body early.
  Honest(Option<Cut>),
  /// The whole file with 200, whatever was asked.
  IgnoresRange,
  /// A 206 that starts one byte past the part.
  WrongRange,
  /// The body in `pieces` writes, `pause` apart.
  Slow { pieces: usize, pause: Duration },
}

#[derive(Debug, Clone, Copy)]
enum Cut {
  /// Closes the connection after this many body bytes.
  CloseAfter(usize),
  /// Sends this many body bytes, then nothing while keeping it open.
  StallAfter(usize),
}

struct Server {
  url: String,
  /// The offset each request asked to resume from; `None` without a range.
  asked: Arc<Mutex<Vec<Option<u64>>>>,
}

impl Server {
  fn asked(&self) -> Vec<Option<u64>> {
    self.asked.lock().unwrap().clone()
  }
}

/// Answers one connection per reply, in order, then accepts no more.
async fn serve(content: Arc<[u8]>, replies: Vec<Reply>) -> Server {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let url = format!("http://{}/model.gguf", listener.local_addr().unwrap());
  let asked = Arc::new(Mutex::new(Vec::new()));
  let log = Arc::clone(&asked);
  tokio::spawn(async move {
    for reply in replies {
      let Ok((stream, _)) = listener.accept().await else {
        return;
      };
      let content = Arc::clone(&content);
      let log = Arc::clone(&log);
      tokio::spawn(async move { respond(stream, &content, reply, &log).await });
    }
  });
  Server { url, asked }
}

async fn respond(
  mut stream: TcpStream,
  content: &[u8],
  reply: Reply,
  log: &Mutex<Vec<Option<u64>>>,
) {
  let Some(from) = read_request(&mut stream).await else {
    return;
  };
  log.lock().unwrap().push(from);
  let total = content.len();
  let start = match (reply, from) {
    (Reply::IgnoresRange, _) | (_, None) => None,
    (Reply::WrongRange, Some(from)) => Some(usize::try_from(from).unwrap() + 1),
    (_, Some(from)) => Some(usize::try_from(from).unwrap()),
  };
  let body = &content[start.unwrap_or(0)..];
  let head = match start {
    None => format!(
      "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
      body.len()
    ),
    Some(start) => format!(
      "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{total}\r\nConnection: close\r\n\r\n",
      body.len(),
      total - 1
    ),
  };
  if stream.write_all(head.as_bytes()).await.is_err() {
    return;
  }
  match reply {
    Reply::Honest(Some(Cut::CloseAfter(sent))) => {
      if stream.write_all(&body[..sent]).await.is_ok() {
        crate::logging::best_effort(stream.shutdown().await, "test server close");
      }
    }
    Reply::Honest(Some(Cut::StallAfter(sent))) => {
      if stream.write_all(&body[..sent]).await.is_ok() && stream.flush().await.is_ok() {
        std::future::pending::<()>().await;
      }
    }
    Reply::Slow { pieces, pause } => {
      for piece in body.chunks(body.len().div_ceil(pieces)) {
        if stream.write_all(piece).await.is_err() || stream.flush().await.is_err() {
          return;
        }
        tokio::time::sleep(pause).await; // kit-allow: paces a real socket; the client under test measures real stalls
      }
    }
    Reply::Honest(None) | Reply::IgnoresRange | Reply::WrongRange => {
      crate::logging::best_effort(stream.write_all(body).await, "test server body");
    }
  }
}

/// Reads one request's head; the offset its `Range: bytes=N-` asks for.
async fn read_request(stream: &mut TcpStream) -> Option<Option<u64>> {
  let mut head = Vec::new();
  let mut buffer = [0_u8; 1024];
  while !head.ends_with(b"\r\n\r\n") {
    let read = stream.read(&mut buffer).await.ok()?;
    if read == 0 {
      return None;
    }
    head.extend_from_slice(&buffer[..read]);
  }
  let head = String::from_utf8(head).ok()?;
  Some(head.lines().find_map(|line| {
    let (name, value) = line.split_once(':')?;
    if !name.eq_ignore_ascii_case("range") {
      return None;
    }
    value
      .trim()
      .strip_prefix("bytes=")?
      .strip_suffix('-')?
      .parse()
      .ok()
  }))
}

fn content(bytes: usize) -> Arc<[u8]> {
  (0..bytes)
    .map(|index| u8::try_from(index * 31 % 251).unwrap())
    .collect()
}

fn digest(bytes: &[u8]) -> String {
  hex(&Sha256::digest(bytes))
}

fn write_part(path: &Path, bytes: &[u8]) {
  local_store::open_private(OpenMode::CreateNew, path)
    .unwrap()
    .write_all(bytes)
    .unwrap();
}

fn policy(stall: Duration, attempts: u32) -> DownloadPolicy {
  DownloadPolicy {
    stall,
    attempts: NonZeroU32::new(attempts).unwrap(),
    backoff: Duration::from_millis(10),
  }
}

/// A test without a stall in it waits long enough never to time out.
const NO_STALL: Duration = Duration::from_secs(30);
const BYTES: usize = 64 * 1024;

struct Run {
  result: Result<(), DownloadError>,
  progress: Vec<u64>,
  /// What the part holds afterwards; `None` once it is gone.
  part: Option<Vec<u8>>,
}

async fn run(
  server: &Server,
  body: &[u8],
  dir: &TempDir,
  policy: DownloadPolicy,
) -> Run {
  let client = DesktopHttpClient::new(HttpClientOptions {
    timeout: None,
    redirect: reqwest::redirect::Policy::limited(5),
  })
  .unwrap();
  let sha256 = digest(body);
  let source = ModelSource {
    url: &server.url,
    bytes: body.len() as u64,
    sha256: &sha256,
  };
  let partial = dir.path().join("model.part");
  let mut progress = Vec::new();
  let result = fetch(&client, &source, &partial, policy, |received| {
    progress.push(received);
  })
  .await;
  Run {
    result,
    progress,
    part: std::fs::read(&partial).ok(),
  }
}

#[tokio::test]
async fn a_dropped_connection_resumes_where_the_part_ends() {
  let body = content(BYTES);
  let server = serve(
    Arc::clone(&body),
    vec![
      Reply::Honest(Some(Cut::CloseAfter(20_000))),
      Reply::Honest(None),
    ],
  )
  .await;
  let dir = TempDir::new();

  let run = run(&server, &body, &dir, policy(NO_STALL, 3)).await;

  assert_eq!(run.result, Ok(()));
  assert_eq!(run.part.as_deref(), Some(&body[..]));
  assert_eq!(server.asked(), [None, Some(20_000)]);
  // Progress starts at zero, resumes from the part and never goes back.
  assert_eq!(run.progress.first(), Some(&0));
  assert!(run.progress.contains(&20_000));
  assert!(run.progress.is_sorted(), "{:?}", run.progress);
  assert_eq!(run.progress.last(), Some(&(BYTES as u64)));
}

#[tokio::test]
async fn a_server_that_ignores_the_range_rewrites_the_whole_file() {
  let body = content(BYTES);
  let server = serve(Arc::clone(&body), vec![Reply::IgnoresRange]).await;
  let dir = TempDir::new();
  // A part that does not hold the file's bytes: overwritten, not kept.
  write_part(&dir.path().join("model.part"), &[0xff; 5_000]);

  let run = run(&server, &body, &dir, policy(NO_STALL, 1)).await;

  assert_eq!(run.result, Ok(()));
  assert_eq!(run.part.as_deref(), Some(&body[..]));
  assert_eq!(server.asked(), [Some(5_000)]);
  assert_eq!(run.progress[..2], [5_000, 0]);
}

#[tokio::test]
async fn a_range_that_does_not_continue_the_part_starts_again() {
  let body = content(BYTES);
  let server = serve(
    Arc::clone(&body),
    vec![Reply::WrongRange, Reply::Honest(None)],
  )
  .await;
  let dir = TempDir::new();
  write_part(&dir.path().join("model.part"), &body[..5_000]);

  let run = run(&server, &body, &dir, policy(NO_STALL, 2)).await;

  assert_eq!(run.result, Ok(()));
  assert_eq!(run.part.as_deref(), Some(&body[..]));
  assert_eq!(server.asked(), [Some(5_000), None]);
}

#[tokio::test]
async fn a_stalled_transfer_fails_within_the_stall_timeout_and_keeps_the_part() {
  let body = content(BYTES);
  let server = serve(
    Arc::clone(&body),
    vec![
      Reply::Honest(Some(Cut::StallAfter(20_000))),
      Reply::Honest(Some(Cut::StallAfter(0))),
    ],
  )
  .await;
  let dir = TempDir::new();

  let run = run(&server, &body, &dir, policy(Duration::from_millis(500), 2)).await;

  assert_eq!(run.result, Err(DownloadError::Stalled));
  // The second attempt asked for the rest of what the first one kept, and
  // the part stays for the next download.
  let kept = run.part.unwrap();
  assert!(kept.len() <= 20_000);
  assert_eq!(kept, body[..kept.len()]);
  let resumed = (!kept.is_empty()).then_some(kept.len() as u64);
  assert_eq!(server.asked(), [None, resumed]);
}

#[tokio::test]
async fn a_slow_link_that_keeps_sending_is_not_cut_off() {
  let body = content(BYTES);
  let pause = Duration::from_millis(500);
  let server = serve(Arc::clone(&body), vec![Reply::Slow { pieces: 6, pause }]).await;
  let dir = TempDir::new();
  let started = tokio::time::Instant::now(); // kit-allow: proves the transfer outlasted the real stall timeout

  // The whole transfer takes longer than the stall timeout.
  let run = run(&server, &body, &dir, policy(Duration::from_secs(2), 1)).await;

  assert_eq!(run.result, Ok(()));
  assert_eq!(run.part.as_deref(), Some(&body[..]));
  assert!(started.elapsed() > Duration::from_secs(2));
}

#[tokio::test]
async fn a_file_that_is_not_the_pinned_one_is_dropped() {
  let body = content(BYTES);
  let mut altered = body.to_vec();
  altered[BYTES / 2] ^= 1;
  let server = serve(Arc::from(altered), vec![Reply::Honest(None)]).await;
  let dir = TempDir::new();

  let run = run(&server, &body, &dir, policy(NO_STALL, 3)).await;

  assert_eq!(run.result, Err(DownloadError::Verification));
  assert_eq!(run.part, None);
  assert_eq!(server.asked(), [None]);
}

#[tokio::test]
async fn a_body_past_the_pinned_size_is_dropped() {
  let body = content(BYTES);
  let server = serve(Arc::clone(&body), vec![Reply::Honest(None)]).await;
  let dir = TempDir::new();

  let run = run(&server, &body[..BYTES - 1], &dir, policy(NO_STALL, 3)).await;

  assert_eq!(run.result, Err(DownloadError::TooLarge));
  assert_eq!(run.part, None);
}

#[tokio::test]
async fn a_complete_part_is_verified_without_a_request() {
  let body = content(BYTES);
  let server = serve(Arc::clone(&body), Vec::new()).await;
  let dir = TempDir::new();
  write_part(&dir.path().join("model.part"), &body);

  let run = run(&server, &body, &dir, policy(NO_STALL, 1)).await;

  assert_eq!(run.result, Ok(()));
  assert!(server.asked().is_empty());
  assert_eq!(run.progress, [BYTES as u64]);
}
