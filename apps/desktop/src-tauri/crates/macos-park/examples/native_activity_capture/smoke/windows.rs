use std::{
  ffi::OsStr,
  fs, io,
  os::windows::ffi::OsStrExt,
  path::Path,
  process::{self, Child, Command, Stdio},
  ptr, thread,
  time::{Duration, Instant},
};

use windows_sys::Win32::UI::WindowsAndMessaging::{
  AllowSetForegroundWindow, CreateWindowExW, DestroyWindow, DispatchMessageW,
  GetForegroundWindow, GetWindowThreadProcessId, MSG, PM_REMOVE, PeekMessageW,
  SW_SHOWNOACTIVATE, SetForegroundWindow, ShowWindow, TranslateMessage,
  WS_OVERLAPPEDWINDOW,
};

pub const READY_REQUIRED: &str =
  "Windows prerequisite missing: the runner could not create the Activity fixture HWND";
pub const FOREGROUND_REQUIRED: &str = "Windows prerequisite missing: GetForegroundWindow did not confirm the Activity fixture HWND and PID";

#[derive(Clone, Copy)]
pub struct Target {
  pub pid: u32,
  hwnd: usize,
}

pub struct Launcher;

impl Launcher {
  #[allow(
    clippy::unnecessary_wraps,
    reason = "the macOS launcher compiles its fixture"
  )]
  pub fn new(_root: &Path) -> Result<Self, String> {
    Ok(Self)
  }

  pub fn spawn(
    &self,
    directory: &Path,
    caption: &str,
    _first: bool,
  ) -> io::Result<Child> {
    Command::new(std::env::current_exe()?)
      .arg("--fixture")
      .arg(directory)
      .arg(caption)
      .stderr(Stdio::null())
      .spawn()
  }
}

pub fn ready(directory: &Path) -> Option<Target> {
  let value = fs::read_to_string(directory.join("ready")).ok()?;
  let (pid, hwnd) = value.split_once(' ')?;
  Some(Target {
    pid: pid.parse().ok()?,
    hwnd: hwnd.parse().ok()?,
  })
}

pub fn is_foreground(target: Target) -> bool {
  let mut pid = 0;
  // SAFETY: The handles are borrowed, and the PID output is valid for this call.
  unsafe {
    let hwnd = GetForegroundWindow();
    !hwnd.is_null()
      && hwnd as usize == target.hwnd
      && GetWindowThreadProcessId(hwnd, &raw mut pid) != 0
      && pid == target.pid
  }
}

pub fn stop(child: &mut Child, _directory: &Path) {
  let _kill = child.kill();
  let _exit = child.wait();
}

pub fn fixture(directory: &Path, caption: &OsStr) -> Result<(), String> {
  let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
  let caption: Vec<u16> = caption.encode_wide().chain([0]).collect();
  // SAFETY: The predefined class and the caption are NUL-terminated and live
  // through window creation. This thread owns the new top-level window.
  let hwnd = unsafe {
    CreateWindowExW(
      0,
      class.as_ptr(),
      caption.as_ptr(),
      WS_OVERLAPPEDWINDOW,
      120,
      120,
      360,
      160,
      ptr::null_mut(),
      ptr::null_mut(),
      ptr::null_mut(),
      ptr::null(),
    )
  };
  if hwnd.is_null() {
    return Err(READY_REQUIRED.into());
  }
  // SAFETY: This thread created the window and still owns it.
  unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
  let pid = process::id();
  let result = run_window(
    directory,
    Target {
      pid,
      hwnd: hwnd as usize,
    },
  );
  // SAFETY: This thread owns the window and no longer dispatches messages.
  unsafe { DestroyWindow(hwnd) };
  if result? {
    signal(directory, "closed", "")?;
  }
  Ok(())
}

fn run_window(directory: &Path, target: Target) -> Result<bool, String> {
  signal(
    directory,
    "ready",
    &format!("{} {}", target.pid, target.hwnd),
  )?;
  let request = directory.join("request");
  let mut message = MSG::default();
  let mut pending_focus = false;
  let until = Instant::now() + Duration::from_secs(90);
  while Instant::now() < until && directory.is_dir() {
    // SAFETY: PeekMessage writes to an initialized MSG on the window's thread;
    // only messages returned by the OS are passed back for dispatch.
    unsafe {
      while PeekMessageW(&raw mut message, ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
        TranslateMessage(&raw const message);
        DispatchMessageW(&raw const message);
      }
    }
    if let Ok(command) = fs::read_to_string(&request) {
      fs::remove_file(&request).map_err(|error| error.to_string())?;
      if command == "close" {
        return Ok(true);
      }
      if command == "focus" {
        // SAFETY: The handle is the fixture window owned by this thread.
        unsafe { SetForegroundWindow(target.hwnd as _) };
        pending_focus = true;
      } else if let Some(pid) = command
        .strip_prefix("yield ")
        .and_then(|value| value.parse().ok())
      {
        // SAFETY: The scalar PID is supplied by the harness for its other fixture.
        unsafe { AllowSetForegroundWindow(pid) };
        signal(directory, "yielded", "")?;
      }
    }
    if pending_focus && is_foreground(target) {
      signal(directory, "focused", "")?;
      pending_focus = false;
    }
    thread::sleep(Duration::from_millis(10));
  }
  Ok(false)
}

fn signal(directory: &Path, name: &str, value: &str) -> Result<(), String> {
  let staging = directory.join("signal");
  fs::write(&staging, value)
    .and_then(|()| fs::rename(staging, directory.join(name)))
    .map_err(|error| error.to_string())
}
