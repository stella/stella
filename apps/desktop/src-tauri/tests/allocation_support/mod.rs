use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::Duration;

const SIZES: [usize; 2] = [64 * 1024, 640 * 1024];

// This registry is the surface of the allocation harness. No exemptions.
const HOT_PATHS: &[&str] = &["clipboard", "session_gate", "session_upload"];

/// Runs `test` for each payload size. Only this hands out [`Profiles`], so no
/// test can count before the census and the setup.
pub fn run(test: impl Fn(usize, &Profiles)) {
  census();
  create_wait_table();
  for size in SIZES {
    test(size, &Profiles { size });
  }
}

/// `parking_lot` keeps one table of waiting threads for the whole process and
/// creates it at the first wait; tokio's idle workers share it. Without this
/// wait, a worker that a warm-up started creates it once it goes idle, which on
/// a slow machine is after a profile has started.
pub fn create_wait_table() {
  let lock = parking_lot::Mutex::new(());
  parking_lot::Condvar::new().wait_for(&mut lock.lock(), Duration::ZERO);
}

fn census() {
  // The profiler counts every thread. The standard harness runs a test beside
  // its own thread, whose allocations would count too.
  assert_eq!(
    std::thread::current().name(),
    Some("main"),
    "an allocation test sets `harness = false` in Cargo.toml"
  );
  let tests = std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests"))
    .unwrap()
    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
    .filter_map(|name| {
      name
        .strip_prefix("allocation_")?
        .strip_suffix(".rs")
        .map(str::to_owned)
    })
    .collect::<BTreeSet<_>>();
  let registered = HOT_PATHS
    .iter()
    .map(|path| path.to_string())
    .collect::<BTreeSet<_>>();
  assert_eq!(
    tests, registered,
    "every registered hot path must have an allocation test"
  );
  let locked_parking_lot = |package: &str| {
    let name = format!("name = \"{package}\"");
    include_str!("../../Cargo.lock")
      .split("[[package]]")
      .find(|entry| entry.lines().any(|line| line == name))?
      .lines()
      .find(|line| line.contains("\"parking_lot"))
  };
  assert_eq!(
    locked_parking_lot("stella-desktop"),
    locked_parking_lot("tokio"),
    "set `parking_lot` in the dev-dependencies to the version tokio uses"
  );
}

pub struct Profiles {
  size: usize,
}

impl Profiles {
  /// Counts the allocations of every thread from here on.
  pub fn start(&self) -> Profile {
    let origins = std::env::temp_dir()
      .join(format!("stella-allocations-{}.json", std::process::id()));
    Profile {
      size: self.size,
      _profiler: dhat::Profiler::builder()
        .testing()
        .file_name(&origins)
        .trim_backtraces(None)
        .build(),
      origins,
    }
  }
}

pub struct Profile {
  size: usize,
  _profiler: dhat::Profiler,
  origins: PathBuf,
}

impl Profile {
  /// Checks what was counted so far. A failure names the thread and the
  /// backtrace of every counted block; dhat writes them just after the count, so
  /// a block another thread allocates in between is listed too.
  pub fn check(
    &self,
    expected: &str,
    holds: impl FnOnce(&dhat::HeapStats) -> bool,
  ) -> dhat::HeapStats {
    let stats = dhat::HeapStats::get();
    let as_expected = holds(&stats);
    // On a failure dhat writes its profile before it formats the message.
    dhat::assert!(
      as_expected,
      "payload of {} bytes: expected {expected}, got {stats:?}\n{}",
      self.size,
      self.take_origins()
    );
    stats
  }

  /// Never panics, so an unreadable profile cannot hide the failed check.
  fn take_origins(&self) -> String {
    let read = || -> std::io::Result<serde_json::Value> {
      let profile = std::fs::read(&self.origins)?;
      std::fs::remove_file(&self.origins)?;
      Ok(serde_json::from_slice(&profile)?)
    };
    match read().map(|profile| describe(&profile)) {
      Ok(origins) if origins.is_empty() => "dhat's profile lists no block".to_owned(),
      Ok(origins) => origins,
      Err(error) => format!("dhat's profile could not be read: {error}"),
    }
  }
}

/// dhat's profile as text: `pps` are the places that allocated, and their `fs`
/// are indices into the frames of `ftbl`.
fn describe(profile: &serde_json::Value) -> String {
  let list = |value: &serde_json::Value| value.as_array().cloned().unwrap_or_default();
  let frame_names = list(&profile["ftbl"]);
  list(&profile["pps"])
    .iter()
    .map(|place| {
      let frames = list(&place["fs"])
        .iter()
        .filter_map(|frame| {
          let index = usize::try_from(frame.as_u64()?).ok()?;
          frame_names.get(index)?.as_str()
        })
        .collect::<Vec<_>>();
      let passes = |start: &str| frames.iter().any(|frame| frame.contains(start));
      // dhat records no thread name, so the frame a thread starts with tells.
      let thread = if passes("std::rt::lang_start") {
        "the main thread"
      } else if passes("::thread_start") {
        "another thread"
      } else {
        "a thread its backtrace does not show"
      };
      let caller = frames
        .iter()
        .rposition(|frame| {
          frame.contains("__rust_alloc") || frame.contains("__rust_realloc")
        })
        .map_or(0, |allocator| allocator + 1);
      format!(
        "{} blocks, {} bytes, allocated by {thread}:\n  {}\n",
        place["tbk"],
        place["tb"],
        frames[caller..].join("\n  ")
      )
    })
    .collect()
}
