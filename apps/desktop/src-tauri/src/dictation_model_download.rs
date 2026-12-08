//! Fetches the speech model into a part file that belongs to one pinned
//! digest. An interrupted download resumes where the part ends with an HTTP
//! range request; the server's answer is used only when it continues the
//! part exactly, and otherwise the file starts again. No byte for
//! [`DownloadPolicy::stall`] fails an attempt, but a slow link that keeps
//! sending is never cut off. The finished part is verified against its
//! digest before the caller moves it into place.

use std::{
  num::NonZeroU32,
  path::{Path, PathBuf},
  time::Duration,
};

use reqwest::{StatusCode, header};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{
  http_client::DesktopHttpClient,
  local_store::{self, OpenMode},
};

/// One pinned file: its URL names an immutable revision.
pub(crate) struct ModelSource<'a> {
  pub url: &'a str,
  pub bytes: u64,
  /// Lowercase hex SHA-256 of the whole file.
  pub sha256: &'a str,
}

/// How long a download waits, and how often it tries again.
#[derive(Debug, Clone, Copy)]
pub(crate) struct DownloadPolicy {
  /// No response or no byte for this long fails the attempt.
  pub stall: Duration,
  /// Attempts in all, each resuming from the part.
  pub attempts: NonZeroU32,
  /// The wait after the first failed attempt, doubling after each one.
  pub backoff: Duration,
}

pub(crate) const POLICY: DownloadPolicy = DownloadPolicy {
  stall: Duration::from_secs(30),
  attempts: NonZeroU32::new(5).expect("five attempts"),
  backoff: Duration::from_secs(2),
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DownloadError {
  /// The request or the body failed in transit.
  Connection(String),
  /// Nothing arrived within the stall timeout.
  Stalled,
  /// The body ended before the whole file.
  EndedEarly,
  /// The server answered a range other than the one that continues the
  /// part; the part was dropped.
  RangeMismatch,
  /// A status another attempt may change: server errors, 408 and 429.
  ServerBusy(StatusCode),
  /// The server refused the file.
  Refused(StatusCode),
  /// The server sent more than the pinned file; the part was dropped.
  TooLarge,
  /// The finished file is not the pinned one; the part was dropped.
  Verification,
  /// The part could not be read or written.
  Storage(String),
}

impl DownloadError {
  /// Whether another attempt, resuming from the part, may succeed.
  const fn retries(&self) -> bool {
    match self {
      Self::Connection(_)
      | Self::Stalled
      | Self::EndedEarly
      | Self::RangeMismatch
      | Self::ServerBusy(_) => true,
      Self::Refused(_) | Self::TooLarge | Self::Verification | Self::Storage(_) => {
        false
      }
    }
  }
}

impl std::fmt::Display for DownloadError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::Connection(cause) => write!(f, "model request failed: {cause}"),
      Self::Stalled => f.write_str("model download stalled"),
      Self::EndedEarly => f.write_str("model download ended early"),
      Self::RangeMismatch => f.write_str("server sent another part of the model"),
      Self::ServerBusy(status) | Self::Refused(status) => {
        write!(f, "model request refused: {status}")
      }
      Self::TooLarge => f.write_str("model is larger than expected"),
      Self::Verification => f.write_str("model failed verification"),
      Self::Storage(cause) => write!(f, "model file failed: {cause}"),
    }
  }
}

/// The part for `target` downloaded from `source`, named for its digest so
/// that a part is never resumed with another revision's bytes.
pub(crate) fn part_path(target: &Path, source: &ModelSource<'_>) -> PathBuf {
  let digest = source.sha256.get(..16).unwrap_or(source.sha256);
  target.with_extension(format!("{digest}.{PART_EXTENSION}"))
}

const PART_EXTENSION: &str = "part";

/// Parts beside `keep` that no pinned file resumes any more: an older
/// revision's, or one named before parts carried their digest.
pub(crate) fn remove_other_parts(keep: &Path) {
  let (Some(directory), Some(kept)) = (keep.parent(), keep.file_name()) else {
    return;
  };
  let entries = match std::fs::read_dir(directory) {
    Ok(entries) => entries,
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
    Err(error) => {
      tracing::warn!(%error, "speech model folder could not be read for old parts");
      return;
    }
  };
  for entry in entries.flatten() {
    let path = entry.path();
    let stale = entry.file_name() != kept
      && path
        .extension()
        .is_some_and(|extension| extension == PART_EXTENSION)
      && entry.file_type().is_ok_and(|kind| kind.is_file());
    if stale && let Err(error) = std::fs::remove_file(&path) {
      tracing::warn!(%error, "old speech model part could not be removed");
    }
  }
}

/// What a response to a request for the file from byte `from` holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Answer {
  /// The rest of the file after the part: append it.
  Rest,
  /// The whole file: write it over the part.
  Whole,
  /// Any other part of the file, or a range the server cannot serve: drop
  /// the part and ask for the whole file.
  Restart,
  Failed(StatusCode),
}

/// Reads the server's answer to a request that asked for the file from
/// `from` (with a `Range` header only when `from` is past the start).
fn answer(
  from: u64,
  total: u64,
  status: StatusCode,
  content_range: Option<&str>,
) -> Answer {
  match status {
    StatusCode::OK => Answer::Whole,
    StatusCode::PARTIAL_CONTENT
      if from > 0
        && content_range.is_some_and(|range| continues(range, from, total)) =>
    {
      Answer::Rest
    }
    StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => Answer::Restart,
    status => Answer::Failed(status),
  }
}

/// Whether `content_range` is `bytes {from}-{total - 1}/{total}`, the one
/// range that continues the part to the end of the file.
fn continues(content_range: &str, from: u64, total: u64) -> bool {
  let Some((span, complete)) = content_range
    .strip_prefix("bytes ")
    .and_then(|range| range.split_once('/'))
  else {
    return false;
  };
  let Some((start, end)) = span.split_once('-') else {
    return false;
  };
  decimal(start) == Some(from)
    && decimal(end) == total.checked_sub(1)
    && decimal(complete) == Some(total)
}

/// Digits only: `u64::from_str` would also take a leading `+`.
fn decimal(text: &str) -> Option<u64> {
  if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
    return None;
  }
  text.parse().ok()
}

fn failed_status(status: StatusCode) -> DownloadError {
  if status.is_server_error()
    || status == StatusCode::REQUEST_TIMEOUT
    || status == StatusCode::TOO_MANY_REQUESTS
  {
    DownloadError::ServerBusy(status)
  } else {
    DownloadError::Refused(status)
  }
}

/// Downloads `source` into `partial`, resuming what it holds, and verifies
/// it. `progress` hears the length of the file so far, from where the part
/// resumes; it goes back to zero when the file starts again.
pub(crate) async fn fetch(
  client: &DesktopHttpClient,
  source: &ModelSource<'_>,
  partial: &Path,
  policy: DownloadPolicy,
  mut progress: impl FnMut(u64),
) -> Result<(), DownloadError> {
  let mut failures = 0_u32;
  loop {
    let mut from = part_length(partial)?;
    if from > source.bytes {
      remove_part(partial)?;
      from = 0;
    }
    progress(from);
    let outcome = if from == source.bytes {
      Ok(())
    } else {
      attempt(AttemptOptions {
        client,
        source,
        partial,
        from,
        stall: policy.stall,
        progress: &mut progress,
      })
      .await
    };
    match outcome {
      Ok(()) => return verify(source, partial).await,
      Err(error) if error.retries() => {
        failures += 1;
        if failures >= policy.attempts.get() {
          return Err(error);
        }
        tracing::warn!(%error, failures, "speech model download attempt failed");
        tokio::time::sleep(policy.backoff.saturating_mul(1 << (failures - 1).min(16)))
          .await;
      }
      Err(error) => return Err(error),
    }
  }
}

struct AttemptOptions<'a, P> {
  client: &'a DesktopHttpClient,
  source: &'a ModelSource<'a>,
  partial: &'a Path,
  from: u64,
  stall: Duration,
  progress: &'a mut P,
}

/// One request: the rest of the file appended to the part, or the whole file
/// over it.
async fn attempt<P: FnMut(u64)>(
  AttemptOptions {
    client,
    source,
    partial,
    from,
    stall,
    progress,
  }: AttemptOptions<'_, P>,
) -> Result<(), DownloadError> {
  let mut request = client.get(source.url);
  if from > 0 {
    request = request.header(header::RANGE, format!("bytes={from}-"));
  }
  let mut response = tokio::time::timeout(stall, request.send())
    .await
    .map_err(|_elapsed| DownloadError::Stalled)?
    .map_err(|error| DownloadError::Connection(error.to_string()))?;
  let content_range = response
    .headers()
    .get(header::CONTENT_RANGE)
    .and_then(|value| value.to_str().ok());
  let (mode, mut received) =
    match answer(from, source.bytes, response.status(), content_range) {
      Answer::Rest => (OpenMode::Append, from),
      Answer::Whole => {
        remove_part(partial)?;
        progress(0);
        (OpenMode::CreateNew, 0)
      }
      Answer::Restart => {
        remove_part(partial)?;
        return Err(DownloadError::RangeMismatch);
      }
      Answer::Failed(status) => return Err(failed_status(status)),
    };
  let mut file = tokio::fs::File::from_std(
    local_store::open_private(mode, partial)
      .map_err(|error| DownloadError::Storage(error.to_string()))?,
  );
  let streamed: Result<(), DownloadError> = async {
    loop {
      let chunk = tokio::time::timeout(stall, response.chunk())
        .await
        .map_err(|_elapsed| DownloadError::Stalled)?
        .map_err(|error| DownloadError::Connection(error.to_string()))?;
      let Some(chunk) = chunk else {
        return Ok(());
      };
      received += chunk.len() as u64;
      if received > source.bytes {
        return Err(DownloadError::TooLarge);
      }
      file
        .write_all(&chunk)
        .await
        .map_err(|error| DownloadError::Storage(error.to_string()))?;
      progress(received);
    }
  }
  .await;
  // What arrived is on disk before the next attempt measures the part, and
  // the handle is closed, not only flushed, before the part is hashed or
  // renamed.
  let flushed = file.flush().await;
  drop(file.into_std().await);
  flushed.map_err(|error| DownloadError::Storage(error.to_string()))?;
  match streamed {
    Ok(()) if received == source.bytes => Ok(()),
    Ok(()) => Err(DownloadError::EndedEarly),
    Err(DownloadError::TooLarge) => {
      remove_part(partial)?;
      Err(DownloadError::TooLarge)
    }
    Err(error) => Err(error),
  }
}

/// The part's length; zero when there is none.
fn part_length(partial: &Path) -> Result<u64, DownloadError> {
  match std::fs::symlink_metadata(partial) {
    Ok(metadata) if metadata.is_file() => Ok(metadata.len()),
    Ok(_) => Err(DownloadError::Storage(
      "the model part is not a file".to_string(),
    )),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(0),
    Err(error) => Err(DownloadError::Storage(error.to_string())),
  }
}

fn remove_part(partial: &Path) -> Result<(), DownloadError> {
  match std::fs::remove_file(partial) {
    Ok(()) => Ok(()),
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(error) => Err(DownloadError::Storage(error.to_string())),
  }
}

/// Reads the finished part back from disk; one that is not the pinned file
/// is dropped, so the next download starts afresh.
async fn verify(source: &ModelSource<'_>, partial: &Path) -> Result<(), DownloadError> {
  let path = partial.to_path_buf();
  let digest = tokio::task::spawn_blocking(move || digest_of(&path))
    .await
    .map_err(|error| DownloadError::Storage(error.to_string()))??;
  if digest == source.sha256 {
    return Ok(());
  }
  remove_part(partial)?;
  Err(DownloadError::Verification)
}

fn digest_of(path: &Path) -> Result<String, DownloadError> {
  use std::io::Read;
  let mut file = local_store::open_private(OpenMode::Read, path)
    .map_err(|error| DownloadError::Storage(error.to_string()))?;
  let mut digest = Sha256::new();
  let mut buffer = vec![0_u8; 1 << 20];
  loop {
    let read = file
      .read(&mut buffer)
      .map_err(|error| DownloadError::Storage(error.to_string()))?;
    if read == 0 {
      break;
    }
    digest.update(&buffer[..read]);
  }
  Ok(hex(&digest.finalize()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
  bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests;
