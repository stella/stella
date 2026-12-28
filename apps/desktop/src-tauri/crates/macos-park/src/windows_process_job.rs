//! A named Windows job object around one process and everything it starts.
//!
//! The kernel puts every process a contained process starts into the job, so
//! ending the job reaches the ones whose parent already exited and never a
//! process that was not started from inside. Nothing is found by process id
//! when the job is ended: an id can name another process by then.
//!
//! The contained process holds the only lasting handle to its job. The name
//! therefore exists exactly as long as that process does, also after the
//! program that made the job is gone, and closing it ends nothing.
//!
//! `JOB_OBJECT_LIMIT_BREAKAWAY_OK` stays set: without it, Windows refuses to
//! start a child program that asks to run on its own
//! (`CREATE_BREAKAWAY_FROM_JOB`), which an agent may need. On macOS, a program
//! that starts its own session (`setsid`) leaves the process group and is left
//! alone the same way (`packages/agent-engine/src/harness/process-tree.ts`).
//! Ending the job therefore confirms only that every process still in the job
//! has ended, not any process that broke away.
//!
//! Every call returns owned values; no native handle leaves this module.

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
  DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_FILE_NOT_FOUND, HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
  AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
  JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
  OpenJobObjectW, QueryInformationJobObject, SetInformationJobObject,
  TerminateJobObject,
};
use windows_sys::Win32::System::SystemServices::{
  JOB_OBJECT_QUERY, JOB_OBJECT_TERMINATE,
};
use windows_sys::Win32::System::Threading::{
  GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE, PROCESS_SET_QUOTA,
  PROCESS_TERMINATE,
};

/// How often an ending job is asked whether a process is left in it.
const ENDING_POLL: Duration = Duration::from_millis(20);

/// Puts the process `pid` into the job called `name`. The caller holds the
/// process's own handle (a child it has not waited for), so the id is its.
/// Processes it started before this call stay outside.
pub fn contain_process(name: &str, pid: u32) -> std::io::Result<()> {
  let wide = wide(name);
  // SAFETY: `wide` is NUL-terminated and outlives the call; no attributes
  // are passed, so the job gets the default ones.
  let job = owned(unsafe { CreateJobObjectW(std::ptr::null(), wide.as_ptr()) })?;
  let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
  // SAFETY: `limits` is the structure this class names, of the size passed.
  succeeded(unsafe {
    SetInformationJobObject(
      job.as_raw_handle(),
      JobObjectExtendedLimitInformation,
      (&raw const limits).cast(),
      size_of(&limits)?,
    )
  })?;
  // SAFETY: the call takes no pointers; its handle is closed on drop.
  let process = owned(unsafe {
    OpenProcess(
      PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_DUP_HANDLE,
      0,
      pid,
    )
  })?;
  // SAFETY: both handles are live for the call.
  succeeded(unsafe {
    AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle())
  })?;
  let mut kept: HANDLE = std::ptr::null_mut();
  // SAFETY: all handles are live for the call. `kept` receives a handle that
  // belongs to the contained process, which closes it when it ends.
  succeeded(unsafe {
    DuplicateHandle(
      GetCurrentProcess(),
      job.as_raw_handle(),
      process.as_raw_handle(),
      &raw mut kept,
      0,
      0,
      DUPLICATE_SAME_ACCESS,
    )
  })
}

/// Ends every process still in the job called `name` and waits up to `limit`
/// until none remains in it (processes that broke away from the job are
/// outside its scope). `false` when there is no such job: the process it was
/// made for is gone, or was never contained.
pub fn end_contained(name: &str, limit: Duration) -> std::io::Result<bool> {
  let Some(job) = open(name)? else {
    return Ok(false);
  };
  // SAFETY: `job` is a live handle opened with the right to end it.
  succeeded(unsafe { TerminateJobObject(job.as_raw_handle(), 1) })?;
  let deadline = Instant::now() + limit;
  while accounting(&job)?.ActiveProcesses > 0 {
    if Instant::now() >= deadline {
      return Err(std::io::ErrorKind::TimedOut.into());
    }
    std::thread::sleep(ENDING_POLL);
  }
  Ok(true)
}

fn open(name: &str) -> std::io::Result<Option<OwnedHandle>> {
  let wide = wide(name);
  // SAFETY: `wide` is NUL-terminated and outlives the call.
  let opened = owned(unsafe {
    OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, 0, wide.as_ptr())
  });
  match opened {
    Ok(job) => Ok(Some(job)),
    Err(error) if error.raw_os_error() == i32::try_from(ERROR_FILE_NOT_FOUND).ok() => {
      Ok(None)
    }
    Err(error) => Err(error),
  }
}

fn accounting(
  job: &OwnedHandle,
) -> std::io::Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION> {
  let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
  let size = size_of(&accounting)?;
  // SAFETY: `accounting` is writable and is the structure this class names,
  // of the size passed; the returned length is not asked for.
  succeeded(unsafe {
    QueryInformationJobObject(
      job.as_raw_handle(),
      JobObjectBasicAccountingInformation,
      (&raw mut accounting).cast(),
      size,
      std::ptr::null_mut(),
    )
  })?;
  Ok(accounting)
}

fn wide(name: &str) -> Vec<u16> {
  name.encode_utf16().chain(std::iter::once(0)).collect()
}

fn size_of<T>(value: &T) -> std::io::Result<u32> {
  u32::try_from(std::mem::size_of_val(value)).map_err(std::io::Error::other)
}

fn succeeded(result: windows_sys::core::BOOL) -> std::io::Result<()> {
  if result == 0 {
    return Err(std::io::Error::last_os_error());
  }
  Ok(())
}

/// Takes ownership of a handle a call just returned, or its error.
fn owned(handle: HANDLE) -> std::io::Result<OwnedHandle> {
  if handle.is_null() {
    return Err(std::io::Error::last_os_error());
  }
  // SAFETY: the call returned a live handle nothing else owns.
  Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

#[cfg(test)]
mod tests {
  use std::io::Write as _;
  use std::process::{Child, Command, Stdio};

  use super::*;

  const LIMIT: Duration = Duration::from_secs(30);

  /// A shell that starts nothing until it is told to, like a holder before
  /// its first run.
  fn shell() -> Child {
    Command::new("cmd") // kit-allow: the processes a job holds are the subject
      .args(["/d", "/q", "/k", "prompt $s"])
      .stdin(Stdio::piped())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .spawn()
      .expect("start a shell")
  }

  fn tell(shell: &mut Child, line: &str) {
    let stdin = shell.stdin.as_mut().expect("the shell's input is piped");
    writeln!(stdin, "{line}\r").expect("tell the shell");
  }

  fn until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + LIMIT; // kit-allow: waits on another process
    while !condition() {
      assert!(Instant::now() < deadline, "timed out: {what}"); // kit-allow: waits on another process
      std::thread::sleep(ENDING_POLL); // kit-allow: polls another process
    }
  }

  /// The processes ever put into the job, and the ones that still run.
  fn processes(job: &OwnedHandle) -> (u32, u32) {
    let counted = accounting(job).expect("count the job's processes");
    (counted.TotalProcesses, counted.ActiveProcesses)
  }

  #[test]
  fn ending_a_process_job_ends_orphans_inside_it_and_nothing_outside() {
    let name = format!("Local\\stella-process-job-test-{}", std::process::id());
    let mut inside = shell();
    let mut outside = shell();
    contain_process(&name, inside.id()).expect("contain the shell");
    // An inner shell starts a long process and exits: an orphan no chain of
    // parents leads to.
    tell(&mut inside, "cmd /d /c start /b ping -n 600 127.0.0.1");
    until("the inner shell left its process behind", || {
      let job = open(&name)
        .expect("open the job")
        .expect("the job is found by its name again");
      let (ever, running) = processes(&job);
      ever >= 3 && running < ever
    });

    assert!(end_contained(&name, LIMIT).expect("end the job"));
    // It answered only once no process, the orphan included, was left.
    inside.wait().expect("the contained shell ended");
    assert!(
      outside.try_wait().expect("ask the shell outside").is_none(),
      "a process outside the job goes on"
    );
    // The name went with the process that held it.
    assert!(!end_contained(&name, LIMIT).expect("ask for the ended job"));
    outside.kill().expect("end the shell outside");
    outside.wait().expect("the shell outside ended");
  }

  #[test]
  fn a_process_job_ends_nothing_when_its_process_exits_by_itself() {
    let name = format!("Local\\stella-process-job-exit-{}", std::process::id());
    let mut inside = shell();
    contain_process(&name, inside.id()).expect("contain the shell");
    let job = open(&name).expect("open the job").expect("the job exists");
    tell(&mut inside, "start /b ping -n 600 127.0.0.1");
    until("a process runs beside the shell", || processes(&job).1 >= 2);
    tell(&mut inside, "exit");
    inside.wait().expect("the shell exited");
    assert!(processes(&job).1 >= 1, "what the shell started goes on");
    // SAFETY: `job` is a live handle opened with the right to end it.
    succeeded(unsafe { TerminateJobObject(job.as_raw_handle(), 1) })
      .expect("end what is left");
  }
}
