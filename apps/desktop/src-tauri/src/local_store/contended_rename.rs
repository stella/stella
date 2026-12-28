//! Windows refuses to rename or remove a file for a moment after it was
//! written: an antivirus scan or the search indexer opens it without delete
//! sharing, and the call fails with an access or sharing error until they let
//! go. Every Windows rename and removal in `local_store` goes through
//! `retrying`, so a store, a published directory and a downloaded model all
//! wait those holders out.

use std::{io, time::Duration};

/// `ERROR_ACCESS_DENIED`: the file is open without delete sharing, or a
/// delete is pending on it.
const ERROR_ACCESS_DENIED: i32 = 5;
/// `ERROR_SHARING_VIOLATION`: another process holds the file open.
const ERROR_SHARING_VIOLATION: i32 = 32;

const ATTEMPTS: u32 = 8;
const FIRST_PAUSE: Duration = Duration::from_millis(25);
const LONGEST_PAUSE: Duration = Duration::from_secs(1);

/// Whether `error` may clear once another process closes the file.
fn contended(error: &io::Error) -> bool {
  matches!(
    error.raw_os_error(),
    Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)
  )
}

/// Runs `rename`, or a removal, until it succeeds, fails for another reason, or has failed
/// contended `ATTEMPTS` times; the pause between attempts doubles from
/// `FIRST_PAUSE` up to `LONGEST_PAUSE`. The last error is returned as the
/// rename gave it.
pub(super) fn retrying(
  mut rename: impl FnMut() -> io::Result<()>,
  mut pause: impl FnMut(Duration),
) -> io::Result<()> {
  let mut wait = FIRST_PAUSE;
  for _ in 1..ATTEMPTS {
    match rename() {
      Err(error) if contended(&error) => {
        pause(wait);
        wait = wait.saturating_mul(2).min(LONGEST_PAUSE);
      }
      outcome => return outcome,
    }
  }
  rename()
}

#[cfg(test)]
mod tests {
  use super::*;

  const ERROR_FILE_NOT_FOUND: i32 = 2;

  struct Run {
    calls: usize,
    pauses: Vec<Duration>,
    outcome: io::Result<()>,
  }

  /// Feeds `results` to the rename one call at a time; once they run out
  /// every further call fails contended.
  fn run(results: Vec<io::Result<()>>) -> Run {
    let mut results = results.into_iter();
    let mut calls = 0_usize;
    let mut pauses = Vec::new();
    let outcome = retrying(
      || {
        calls += 1;
        results
          .next()
          .unwrap_or_else(|| os(ERROR_SHARING_VIOLATION))
      },
      |wait| pauses.push(wait),
    );
    Run {
      calls,
      pauses,
      outcome,
    }
  }

  fn os(code: i32) -> io::Result<()> {
    Err(io::Error::from_raw_os_error(code))
  }

  #[test]
  fn a_rename_that_works_is_not_repeated() {
    let run = run(vec![Ok(())]);
    assert!(run.outcome.is_ok());
    assert_eq!(run.calls, 1);
    assert!(run.pauses.is_empty());
  }

  #[test]
  fn a_held_file_is_waited_out_with_doubling_pauses() {
    let run = run(vec![
      os(ERROR_SHARING_VIOLATION),
      os(ERROR_ACCESS_DENIED),
      os(ERROR_SHARING_VIOLATION),
      Ok(()),
    ]);
    assert!(run.outcome.is_ok());
    assert_eq!(run.calls, 4);
    assert_eq!(
      run.pauses,
      [25, 50, 100].map(Duration::from_millis).to_vec()
    );
  }

  #[test]
  fn a_file_held_for_good_fails_after_bounded_attempts_with_its_error() {
    let run = run(Vec::new());
    let error = run.outcome.unwrap_err();
    assert_eq!(error.raw_os_error(), Some(ERROR_SHARING_VIOLATION));
    assert_eq!(run.calls, 8);
    assert_eq!(
      run.pauses,
      [25, 50, 100, 200, 400, 800, 1000]
        .map(Duration::from_millis)
        .to_vec()
    );
  }

  #[test]
  fn any_other_failure_returns_at_once() {
    let run = run(vec![os(ERROR_FILE_NOT_FOUND), Ok(())]);
    assert_eq!(
      run.outcome.unwrap_err().raw_os_error(),
      Some(ERROR_FILE_NOT_FOUND)
    );
    assert_eq!(run.calls, 1);
    assert!(run.pauses.is_empty());
  }

  #[test]
  fn a_contended_failure_then_another_failure_stops_there() {
    let run = run(vec![os(ERROR_ACCESS_DENIED), os(ERROR_FILE_NOT_FOUND)]);
    assert_eq!(
      run.outcome.unwrap_err().raw_os_error(),
      Some(ERROR_FILE_NOT_FOUND)
    );
    assert_eq!(run.calls, 2);
    assert_eq!(run.pauses, vec![Duration::from_millis(25)]);
  }
}
