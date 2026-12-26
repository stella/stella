use std::{
  fs, io,
  path::{Path, PathBuf},
  process::{Child, Command, Stdio},
  time::Duration,
};

use objc2::rc::Retained;
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_core_foundation::{CFRunLoop, CGPoint, kCFRunLoopDefaultMode};
use objc2_core_graphics::{
  CGEvent, CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventType,
  CGMouseButton, CGPreflightPostEventAccess,
};

use super::{Fixture, wait_for};

/// Window x origins, side by side so a click on one never lands on the other.
const FIRST_WINDOW_X: &str = "120";
const SECOND_WINDOW_X: &str = "560";

pub const READY_REQUIRED: &str =
  "macOS prerequisite missing: AppKit did not start the Activity fixture window";
pub const FOREGROUND_REQUIRED: &str = "macOS prerequisite missing: NSWorkspace did not confirm the foreground Activity fixture PID and key window";

#[derive(Clone, Copy)]
pub struct Target {
  pub pid: u32,
}

pub struct Launcher {
  first: PathBuf,
  second: PathBuf,
}

impl Launcher {
  pub fn new(root: &Path) -> Result<Self, String> {
    let first = root.join("Stella Activity Fixture A.app");
    let second = root.join("Stella Activity Fixture B.app");
    let first_binary = prepare_bundle(&first, "org.stella.activity.fixture-a")?;
    let second_binary = prepare_bundle(&second, "org.stella.activity.fixture-b")?;
    let source = root.join("fixture.swift");
    fs::write(&source, include_bytes!("fixture.swift"))
      .map_err(|error| error.to_string())?;
    let status = Command::new("xcrun")
      .arg("swiftc")
      .arg("-warnings-as-errors")
      .arg(source)
      .arg("-o")
      .arg(&first_binary)
      .status()
      .map_err(|error| error.to_string())?;
    if !status.success() {
      return Err("Could not compile the AppKit Activity fixture".into());
    }
    fs::copy(first_binary, second_binary).map_err(|error| error.to_string())?;
    Ok(Self { first, second })
  }

  pub fn spawn(
    &self,
    directory: &Path,
    caption: &str,
    first: bool,
  ) -> io::Result<Child> {
    let mut launch = Command::new("open");
    launch.args(["-n", "-W"]);
    if !first {
      // A foreground launch while the first fixture is active can leave no
      // app active. The harness clicks the new fixture's window instead.
      launch.arg("-g");
    }
    launch
      .arg("-a")
      .arg(if first { &self.first } else { &self.second })
      .arg("--args")
      .arg(directory)
      .arg(caption)
      .arg(if first {
        FIRST_WINDOW_X
      } else {
        SECOND_WINDOW_X
      })
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .spawn()
  }
}

pub fn ready(directory: &Path) -> Option<Target> {
  let pid = fs::read_to_string(directory.join("ready"))
    .ok()?
    .parse()
    .ok()?;
  Some(Target { pid })
}

/// NSWorkspace updates `frontmostApplication` from notifications delivered
/// on the main run loop, which this command-line harness does not otherwise
/// run: without draining it, the value stays at its first read.
fn frontmost_application() -> Option<Retained<NSRunningApplication>> {
  // SAFETY: the run loop mode constant is an immutable CoreFoundation static,
  // valid for the life of the process.
  let default = unsafe { kCFRunLoopDefaultMode };
  CFRunLoop::run_in_mode(default, 0.0, false);
  NSWorkspace::sharedWorkspace().frontmostApplication()
}

pub fn is_foreground(target: Target) -> bool {
  frontmost_application()
    .is_some_and(|app| u32::try_from(app.processIdentifier()) == Ok(target.pid))
}

pub fn log_session() {
  let version = command_output("sw_vers", &["-productVersion"]);
  let console_user =
    match command_output("stat", &["-f", "%Su", "/dev/console"]).as_deref() {
      Some("root" | "loginwindow" | "") => "no",
      Some(_) => "yes",
      None => "unknown",
    };
  println!(
    "macOS version: {}; console user present: {console_user}",
    version.as_deref().unwrap_or("unknown")
  );
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
  let output = Command::new(program).args(args).output().ok()?;
  output
    .status
    .success()
    .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn frontmost() -> String {
  let front = frontmost_application();
  let bundle = front
    .as_ref()
    .and_then(|app| app.bundleIdentifier())
    .map_or_else(|| "unknown".into(), |bundle| bundle.to_string());
  let pid = front
    .as_ref()
    .and_then(|app| u32::try_from(app.processIdentifier()).ok());
  format!("bundle={bundle}, PID={pid:?}")
}

/// The centre of the fixture's on-screen window, in the global top-left
/// coordinates that CGWindowList reports and mouse events take.
fn window_centre(target: Target) -> Option<CGPoint> {
  let bounds =
    stella_desktop_macos::largest_window_bounds(i32::try_from(target.pid).ok()?)?;
  Some(CGPoint {
    x: bounds.x + bounds.width / 2.0,
    y: bounds.y + bounds.height / 2.0,
  })
}

/// Left mouse presses the session has seen: a count, read without permission.
fn mouse_downs() -> u32 {
  CGEventSource::counter_for_event_type(
    CGEventSourceStateID::CombinedSessionState,
    CGEventType::LeftMouseDown,
  )
}

/// A real left click through the HID event tap. macOS 14+ refuses an app's
/// own activation request without user input, so the switch takes input.
fn click(point: CGPoint) -> Result<(), String> {
  for kind in [
    CGEventType::MouseMoved,
    CGEventType::LeftMouseDown,
    CGEventType::LeftMouseUp,
  ] {
    let event = CGEvent::new_mouse_event(None, kind, point, CGMouseButton::Left)
      .ok_or("macOS prerequisite missing: CoreGraphics did not create a mouse event")?;
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
  }
  Ok(())
}

/// Whether the session took the posted click: event access, the press
/// count since before the click, where the cursor is now, the screen state
/// and the clicks the target fixture itself received.
fn input_state(downs_before: u32, target: &Path) -> String {
  let cursor = CGEvent::new(None).map(|event| CGEvent::location(Some(&event)));
  format!(
    "post-event access {}, left presses {downs_before} -> {}, cursor {cursor:?}, screen {:?}, fixture clicks {:?}",
    CGPreflightPostEventAccess(),
    mouse_downs(),
    stella_desktop_macos::screen_state(),
    fs::read_to_string(target.join("clicked")).ok(),
  )
}

impl Fixture {
  pub(super) fn activate(&self, previous: Option<&Self>) -> Result<(), String> {
    const ATTEMPTS: u8 = 3;
    const ATTEMPT_WAIT: Duration = Duration::from_secs(2);
    let trusted = stella_desktop_macos::accessibility_trusted();
    let mut refused = "the fixture launch did not make its PID frontmost";
    for attempt in 1..=ATTEMPTS {
      let phase = previous.map_or_else(
        || "launch".to_owned(),
        |source| format!("click from fixture PID {}", source.target.pid),
      );
      println!(
        "macOS focus {phase} {attempt}/{ATTEMPTS} to fixture PID {}: frontmost before {}",
        self.target.pid,
        frontmost(),
      );
      let mut downs_before = None;
      if previous.is_some() && !is_foreground(self.target) {
        let Some(point) = wait_for(ATTEMPT_WAIT, || window_centre(self.target)) else {
          refused = "CGWindowList listed no on-screen window for the target fixture";
          continue;
        };
        println!(
          "macOS click target for fixture PID {}: ({:.0}, {:.0})",
          self.target.pid, point.x, point.y
        );
        downs_before = Some(mouse_downs());
        click(point)?;
      }
      let mut was_frontmost = false;
      let confirmed = wait_for(ATTEMPT_WAIT, || {
        if !is_foreground(self.target) {
          return None;
        }
        was_frontmost = true;
        let focused = if trusted {
          i32::try_from(self.target.pid)
            .ok()
            .and_then(stella_desktop_macos::ax_focused_window_title)
            .as_deref()
            == Some(self.caption)
        } else {
          // This launch explicitly asserts that AX is denied, so use the
          // fixture's own key-window acknowledgment for the precondition.
          self.directory.join("focused").is_file()
        };
        (focused && is_foreground(self.target)).then_some(())
      })
      .is_some();
      println!(
        "macOS focus {phase} {attempt}/{ATTEMPTS} to fixture PID {}: frontmost after {}",
        self.target.pid,
        frontmost(),
      );
      if let Some(downs_before) = downs_before {
        println!(
          "macOS click input: {}",
          input_state(downs_before, &self.directory)
        );
      }
      if confirmed {
        return Ok(());
      }
      refused = if was_frontmost {
        if trusted {
          "AXFocusedWindow did not confirm the foreground fixture caption"
        } else {
          "the untrusted fixture did not acknowledge its key window"
        }
      } else if previous.is_some() {
        "NSWorkspace did not confirm the target fixture PID after the click"
      } else {
        "NSWorkspace did not confirm the fixture PID after LaunchServices launch"
      };
    }
    Err(format!(
      "macOS prerequisite missing: {refused} after {ATTEMPTS} attempts"
    ))
  }
}

pub fn stop(child: &mut Child, directory: &Path) {
  // Removing the owned directory tells the fixture's main loop to exit even
  // if it still has a pending request. The child here is only `open -W`.
  let _cleanup = fs::remove_dir_all(directory);
  let _kill = child.kill();
  let _exit = child.wait();
}

fn prepare_bundle(app: &Path, identifier: &str) -> Result<PathBuf, String> {
  let contents = app.join("Contents");
  let binaries = contents.join("MacOS");
  fs::create_dir_all(&binaries).map_err(|error| error.to_string())?;
  let info = include_str!("fixture.plist").replace("FIXTURE_IDENTIFIER", identifier);
  fs::write(contents.join("Info.plist"), info).map_err(|error| error.to_string())?;
  Ok(binaries.join("fixture"))
}

pub fn verify_denial(root: &Path) -> Result<(), String> {
  // Launch the capture executable with its own app identity, outside the
  // workflow shell's accessibility context. Check real trust inside it.
  let app = root.join("Stella Activity Denial.app");
  let binary = prepare_bundle(&app, "org.stella.activity.denial-fixture")?;
  let result = root.join("denial-result");
  let source = std::env::current_exe().map_err(|error| error.to_string())?;
  fs::copy(source, binary).map_err(|error| error.to_string())?;
  let status = Command::new("codesign")
    .args(["--force", "--sign", "-"])
    .arg(&app)
    .output()
    .map_err(|error| error.to_string())?
    .status;
  if !status.success() {
    return Err("Could not sign the macOS Activity denial fixture".into());
  }
  let log = root.join("denial-timings");
  let mut child = Command::new("open")
    .args(["-n", "-W", "-g", "-a"])
    .arg(app)
    .arg("--stdout")
    .arg(&log)
    .args(["--args", "--expect-ax-denied"])
    .arg(&result)
    .spawn()
    .map_err(|error| error.to_string())?;
  let status = wait_for(Duration::from_secs(40), || child.try_wait().transpose());
  if let Ok(diagnostics) = fs::read_to_string(log) {
    print!("{diagnostics}");
  }
  let Some(status) = status else {
    let _kill = child.kill();
    let _exit = child.wait();
    return Err("macOS prerequisite missing: the untrusted Activity test binary did not finish in time".into());
  };
  let status = status.map_err(|error| error.to_string())?;
  if !status.success() {
    return Err(
      "macOS prerequisite missing: cannot launch the untrusted Activity test binary"
        .into(),
    );
  }
  let result = fs::read_to_string(result).map_err(
    |error| format!("macOS prerequisite missing: untrusted Activity test binary produced no result ({error})"),
  )?;
  if !result.is_empty() {
    return Err(result);
  }
  Ok(())
}
