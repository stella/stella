use std::{
  fs, io,
  path::{Path, PathBuf},
  process::{Child, Command, Stdio},
  time::Duration,
};

use objc2_app_kit::NSWorkspace;

pub const READY_REQUIRED: &str =
  "macOS prerequisite missing: AppKit did not start the Activity fixture window";
pub const FOREGROUND_REQUIRED: &str = "macOS prerequisite missing: NSWorkspace did not confirm the foreground Activity fixture PID and key window";

#[derive(Clone, Copy)]
pub struct Target {
  pub pid: u32,
}

pub struct Launcher(PathBuf);

impl Launcher {
  pub fn new(root: &Path) -> Result<Self, String> {
    let app = root.join("Stella Activity Fixture.app");
    let binary = prepare_bundle(&app, "org.stella.activity.window-fixture")?;
    let source = root.join("fixture.swift");
    fs::write(&source, include_bytes!("fixture.swift"))
      .map_err(|error| error.to_string())?;
    let status = Command::new("xcrun")
      .arg("swiftc")
      .arg(source)
      .arg("-o")
      .arg(binary)
      .status()
      .map_err(|error| error.to_string())?;
    if !status.success() {
      return Err("Could not compile the AppKit Activity fixture".into());
    }
    Ok(Self(app))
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
      launch.arg("-g");
    }
    launch
      .arg("-a")
      .arg(&self.0)
      .arg("--args")
      .arg(directory)
      .arg(caption)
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

pub fn is_foreground(target: Target) -> bool {
  NSWorkspace::sharedWorkspace()
    .frontmostApplication()
    .is_some_and(|app| u32::try_from(app.processIdentifier()) == Ok(target.pid))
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
  let Some(status) =
    super::wait_for(Duration::from_secs(40), || child.try_wait().transpose())
  else {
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
  if let Ok(timings) = fs::read_to_string(log) {
    print!("{timings}");
  }
  Ok(())
}
