//! Ported from screenpipe's crates/screenpipe-a11y/tests/e2e_tree_walker.rs at commit 892199f7 (MIT, see NOTICE).

use std::{
  fs, io,
  path::{Path, PathBuf},
  process::{self, Child},
  sync::mpsc,
  thread,
  time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use stella_desktop_macos::{FocusedWindowDetails, capture_activity_window};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use windows as platform;

const WAIT: Duration = Duration::from_secs(8);
const READ_BUDGET: Duration = Duration::from_secs(2);
const CAPTIONS: [&str; 2] = ["Vltava lease review", "Svitava filing index"];

pub fn run() -> Result<(), String> {
  let mut args = std::env::args_os().skip(1);
  #[cfg(target_os = "windows")]
  if args.next().is_some_and(|arg| arg == "--fixture") {
    let path = PathBuf::from(args.next().ok_or("Missing fixture directory")?);
    let caption = args.next().ok_or("Missing fixture caption")?;
    return platform::fixture(&path, &caption);
  }
  #[cfg(target_os = "macos")]
  let mode = args.next();
  #[cfg(target_os = "macos")]
  let denied = mode
    .as_deref()
    .is_some_and(|arg| arg == "--expect-ax-denied");
  #[cfg(target_os = "windows")]
  let denied = false;
  #[cfg(target_os = "macos")]
  platform::log_session();
  #[cfg(target_os = "macos")]
  if stella_desktop_macos::accessibility_trusted() == denied {
    return Err(if denied {
      "macOS prerequisite missing: AXIsProcessTrusted must be false for the denial run"
        .into()
    } else {
      "macOS prerequisite missing: AXIsProcessTrusted is false in the Activity capture binary".into()
    });
  }

  let scratch = Scratch::new().map_err(|error| error.to_string())?;
  let launcher = platform::Launcher::new(&scratch.0)?;
  let first = Fixture::launch(&launcher, &scratch.0, 0)?;
  first.activate(None)?;
  if denied {
    if read(first.target.pid, true)? != Some(FocusedWindowDetails::default()) {
      return Err("Untrusted Activity capture returned window metadata".into());
    }
    first.confirm_foreground()?;
    return Ok(());
  }
  first.assert_caption()?;
  let second = Fixture::launch(&launcher, &scratch.0, 1)?;
  #[cfg(target_os = "macos")]
  {
    // macOS 14+ refuses programmatic activation here, so the background
    // launch comes forward through a click like every later switch.
    second.activate(Some(&first))?;
    first.activate(Some(&second))?;
  }
  for (previous, next) in [(&first, &second), (&second, &first), (&first, &second)] {
    next.activate(Some(previous))?;
    next.assert_caption()?;
    #[cfg(target_os = "windows")]
    assert_blank(read(previous.target.pid, true)?)?;
  }
  if read(second.target.pid, false)? != Some(FocusedWindowDetails::default()) {
    return Err("Activity capture did not suppress the foreground fixture caption with title consent off".into());
  }
  second.confirm_foreground()?;
  second.send("close")?;
  wait_for(WAIT, || {
    fs::remove_file(second.directory.join("closed")).ok()
  })
  .ok_or("Activity fixture did not acknowledge window closure")?;
  assert_blank(read(second.target.pid, true)?)?;
  first.activate(Some(&second))?;
  first.assert_caption()?;
  #[cfg(target_os = "macos")]
  if mode
    .as_deref()
    .is_some_and(|arg| arg == "--verify-ax-denial")
  {
    drop(second);
    drop(first);
    platform::verify_denial(&scratch.0)?;
  }
  Ok(())
}

fn assert_blank(details: Option<FocusedWindowDetails>) -> Result<(), String> {
  if details.is_none_or(|value| value == FocusedWindowDetails::default()) {
    Ok(())
  } else {
    Err(
      "Activity capture returned metadata for a suppressed or unavailable fixture"
        .into(),
    )
  }
}

fn read(
  pid: u32,
  titles_allowed: bool,
) -> Result<Option<FocusedWindowDetails>, String> {
  let (send, receive) = mpsc::sync_channel(1);
  thread::spawn(move || {
    let start = Instant::now();
    let result =
      capture_activity_window(i64::from(pid), titles_allowed, false, |_, _| true);
    let _delivery = send.send((result, start.elapsed()));
  });
  let (result, elapsed) =
    receive
      .recv_timeout(READ_BUDGET)
      .map_err(|error| match error {
        mpsc::RecvTimeoutError::Timeout => {
          "Activity capture exceeded its two-second read budget"
        }
        mpsc::RecvTimeoutError::Disconnected => {
          "Activity capture worker exited without a result"
        }
      })?;
  println!(
    "Activity capture took {:.1} ms",
    elapsed.as_secs_f64() * 1_000.0
  );
  Ok(result)
}

fn wait_for<T>(timeout: Duration, mut check: impl FnMut() -> Option<T>) -> Option<T> {
  let start = Instant::now();
  while start.elapsed() < timeout {
    if let Some(value) = check() {
      return Some(value);
    }
    thread::sleep(Duration::from_millis(20));
  }
  None
}

struct Scratch(PathBuf);

impl Scratch {
  fn new() -> io::Result<Self> {
    let clock = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap_or_default();
    let path = std::env::temp_dir().join(format!(
      "stella-activity-{}-{}",
      process::id(),
      clock.as_nanos()
    ));
    fs::create_dir(&path)?;
    Ok(Self(path))
  }
}

impl Drop for Scratch {
  fn drop(&mut self) {
    let _cleanup = fs::remove_dir_all(&self.0);
  }
}

struct Fixture {
  directory: PathBuf,
  caption: &'static str,
  child: Child,
  target: platform::Target,
}

impl Fixture {
  fn launch(
    launcher: &platform::Launcher,
    root: &Path,
    index: usize,
  ) -> Result<Self, String> {
    let directory = root.join(index.to_string());
    fs::create_dir(&directory).map_err(|error| error.to_string())?;
    let caption = CAPTIONS[index];
    let mut child = launcher
      .spawn(&directory, caption, index == 0)
      .map_err(|error| error.to_string())?;
    let Some(target) = wait_for(WAIT, || platform::ready(&directory)) else {
      platform::stop(&mut child, &directory);
      return Err(platform::READY_REQUIRED.into());
    };
    Ok(Self {
      directory,
      caption,
      child,
      target,
    })
  }

  fn send(&self, command: &str) -> Result<(), String> {
    let pending = self.directory.join("pending");
    let request = self.directory.join("request");
    wait_for(WAIT, || (!request.exists()).then_some(()))
      .ok_or("Activity fixture did not consume its previous command")?;
    fs::write(&pending, command)
      .and_then(|()| fs::rename(pending, request))
      .map_err(|error| error.to_string())
  }

  #[cfg(target_os = "windows")]
  fn activate(&self, previous: Option<&Self>) -> Result<(), String> {
    if let Some(previous) =
      previous.filter(|fixture| platform::is_foreground(fixture.target))
    {
      previous.send(&format!("yield {}", self.target.pid))?;
      wait_for(WAIT, || {
        fs::remove_file(previous.directory.join("yielded")).ok()
      })
      .ok_or(platform::FOREGROUND_REQUIRED)?;
    }
    self.send("focus")?;
    wait_for(WAIT, || {
      (platform::is_foreground(self.target)
        && fs::remove_file(self.directory.join("focused")).is_ok())
      .then_some(())
    })
    .ok_or_else(|| platform::FOREGROUND_REQUIRED.into())
  }

  fn confirm_foreground(&self) -> Result<(), String> {
    wait_for(WAIT, || platform::is_foreground(self.target).then_some(()))
      .ok_or_else(|| platform::FOREGROUND_REQUIRED.into())
  }

  fn assert_caption(&self) -> Result<(), String> {
    self.confirm_foreground()?;
    let start = Instant::now();
    let details = read(self.target.pid, true)?;
    if !platform::is_foreground(self.target) {
      return Err(platform::FOREGROUND_REQUIRED.into());
    }
    println!(
      "Activity capture and owner verification took {:.1} ms",
      start.elapsed().as_secs_f64() * 1_000.0
    );
    if details
      .as_ref()
      .and_then(|value| value.window_title.as_deref())
      != Some(self.caption)
    {
      return Err(format!(
        "Activity capture did not return synthetic caption {:?} for its foreground owner",
        self.caption
      ));
    }
    Ok(())
  }
}

impl Drop for Fixture {
  fn drop(&mut self) {
    platform::stop(&mut self.child, &self.directory);
  }
}
