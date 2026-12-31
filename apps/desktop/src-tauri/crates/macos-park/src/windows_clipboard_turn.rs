//! Asks the program that filled the Windows clipboard whether it is free.

use std::{
  ptr,
  time::{Duration, Instant},
};

use windows_sys::Win32::{
  Foundation::{ERROR_TIMEOUT, GetLastError, HWND, SetLastError},
  System::{
    DataExchange::{GetClipboardOwner, GetClipboardSequenceNumber},
    Threading::GetCurrentProcessId,
  },
  UI::WindowsAndMessaging::{
    GetWindowThreadProcessId, SMTO_NORMAL, SendMessageTimeoutW, WM_NULL,
  },
};

use crate::clipboard_turn::{ClipboardTurn, ClipboardTurns, Contents, CopySource};

struct SystemClipboard;

fn is_own_window(window: HWND) -> bool {
  let mut process_id = 0;
  // SAFETY: Windows checks the opaque handle; the output is live stack storage.
  let thread_id = unsafe { GetWindowThreadProcessId(window, &raw mut process_id) };
  // SAFETY: The query takes nothing.
  thread_id != 0 && process_id == unsafe { GetCurrentProcessId() }
}

impl CopySource for SystemClipboard {
  fn contents(&self) -> Contents {
    // SAFETY: Both queries take nothing and need no open clipboard.
    let (owner, sequence) =
      unsafe { (GetClipboardOwner(), GetClipboardSequenceNumber()) };
    Contents {
      owner: owner as usize,
      sequence,
    }
  }

  fn answers(&self, owner: usize, limit: Duration) -> bool {
    let owner = owner as HWND;
    if is_own_window(owner) {
      return true;
    }
    let asked = Instant::now();
    let limit_ms = u32::try_from(limit.as_millis()).unwrap_or(u32::MAX);
    // SAFETY: WM_NULL carries no pointers and does nothing in the receiver. A
    // handle destroyed meanwhile makes the call fail. The null result pointer
    // is documented as optional.
    let (answered, error) = unsafe {
      SetLastError(0);
      let answered = SendMessageTimeoutW(
        owner,
        WM_NULL,
        0,
        0,
        SMTO_NORMAL,
        limit_ms,
        ptr::null_mut(),
      );
      (answered != 0, GetLastError())
    };
    // Any other failure means the window ended or cannot be asked.
    answered || (error != ERROR_TIMEOUT && asked.elapsed() < limit)
  }
}

/// Give an outstanding OleFlushClipboard a chance to finish without
/// borrowing the history watcher's turn or holding the clipboard open.
pub(crate) fn can_snapshot() -> bool {
  let current = SystemClipboard.contents();
  current.owner == 0
    || SystemClipboard.answers(current.owner, Duration::from_millis(150))
}

impl ClipboardTurns {
  /// Waits, with the clipboard closed, until the newest clip can be read.
  /// Blocks the calling thread, for a silent program up to its limit.
  pub fn wait(&mut self) -> ClipboardTurn {
    self.wait_for(&SystemClipboard)
  }
}

#[cfg(test)]
mod tests {
  use std::{
    io::{BufRead, BufReader},
    process::{Child, ChildStderr, Command, Stdio},
    slice, thread,
  };

  use windows_sys::Win32::{
    System::{
      DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard,
        SetClipboardData,
      },
      Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock},
    },
    UI::WindowsAndMessaging::{CreateWindowExW, HWND_MESSAGE},
  };

  use super::*;

  const UNICODE_TEXT: u32 = 13;
  const TEXT: &str = "The tenant returns the keys.";
  const PROGRAM: &str = "windows_clipboard_turn::tests::program_that_copies";
  const PROGRAM_ROLE: &str = "STELLA_CLIPBOARD_TEST_PROGRAM";
  const ANNOUNCED: &str = "announced";
  const FINISHED: &str = "finished";
  const REFUSED: &str = "refused";
  /// The pause and the attempts of .NET's `Clipboard.SetDataObject`.
  const PAUSE: Duration = Duration::from_millis(100);
  const ATTEMPTS: usize = 11;

  fn open(window: HWND) -> bool {
    (0..ATTEMPTS).any(|attempt| {
      if attempt > 0 {
        thread::sleep(PAUSE); // kit-allow: polls the clipboard another program holds
      }
      // SAFETY: Windows checks the handle, which is this thread's or null.
      unsafe { OpenClipboard(window) != 0 }
    })
  }

  fn close() {
    // SAFETY: The call takes nothing and fails unless this thread opened it.
    assert!(unsafe { CloseClipboard() } != 0);
  }

  /// Hands over the text the window has announced. The clipboard is open.
  fn render_text() {
    let units: Vec<u16> = TEXT.encode_utf16().chain([0]).collect();
    // SAFETY: The block holds every unit, is written while locked, and
    // belongs to the system once SetClipboardData took it.
    unsafe {
      let block = GlobalAlloc(GMEM_MOVEABLE, size_of_val(units.as_slice()));
      let start = GlobalLock(block).cast::<u16>();
      assert!(!start.is_null());
      ptr::copy_nonoverlapping(units.as_ptr(), start, units.len());
      GlobalUnlock(block);
      assert!(!SetClipboardData(UNICODE_TEXT, block).is_null());
    }
  }

  /// Not a test by itself: the other program, in a process of its own. It
  /// announces text, answers nobody, and then needs the clipboard to finish.
  #[test]
  #[ignore = "started by the test below"]
  fn program_that_copies() {
    if std::env::var_os(PROGRAM_ROLE).is_none() {
      return;
    }
    let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
    // SAFETY: The class name is NUL-terminated and lives through the call.
    // This thread owns the window until the process ends.
    let window = unsafe {
      CreateWindowExW(
        0,
        class.as_ptr(),
        ptr::null(),
        0,
        0,
        0,
        0,
        0,
        HWND_MESSAGE,
        ptr::null_mut(),
        ptr::null_mut(),
        ptr::null(),
      )
    };
    assert!(!window.is_null());
    assert!(open(window));
    // SAFETY: This thread holds the clipboard open for its window. A null
    // handle announces a format without its content.
    unsafe {
      assert!(EmptyClipboard() != 0);
      SetClipboardData(UNICODE_TEXT, ptr::null_mut());
    }
    close();
    eprintln!("{ANNOUNCED}");
    thread::sleep(PAUSE * 3); // kit-allow: the stand-in program is silent for longer than one attempt
    if open(window) {
      render_text();
      close();
      eprintln!("{FINISHED}");
    } else {
      eprintln!("{REFUSED}");
    }
  }

  struct Program {
    process: Child,
    says: BufReader<ChildStderr>,
  }

  impl Program {
    /// Starts the program and returns once its text is announced.
    fn start() -> Self {
      // kit-allow: the clipboard is lent between programs, so the owner is a real one
      let mut process = Command::new(std::env::current_exe().unwrap())
        .args([PROGRAM, "--exact", "--ignored", "--nocapture"])
        .env(PROGRAM_ROLE, "1")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
      let says = BufReader::new(process.stderr.take().unwrap());
      let mut program = Self { process, says };
      assert_eq!(program.next_line(), ANNOUNCED);
      program
    }

    fn next_line(&mut self) -> String {
      let mut line = String::new();
      self.says.read_line(&mut line).unwrap();
      line.trim_end().to_string()
    }

    fn ends_with(mut self, word: &str) {
      assert_eq!(self.next_line(), word);
      assert!(self.process.wait().unwrap().success());
    }
  }

  /// The read itself, with nothing before it.
  fn read_text() -> Option<String> {
    assert!(open(ptr::null_mut()));
    // SAFETY: The clipboard is open on this thread until the text is copied
    // out; the block is read within its size while locked.
    let text = unsafe {
      let block = GetClipboardData(UNICODE_TEXT);
      if block.is_null() {
        None
      } else {
        let start = GlobalLock(block).cast::<u16>().cast_const();
        assert!(!start.is_null());
        let units = slice::from_raw_parts(start, GlobalSize(block) / 2);
        let text = units.split(|unit| *unit == 0).next().unwrap_or_default();
        let text = String::from_utf16(text).unwrap();
        GlobalUnlock(block);
        Some(text)
      }
    };
    close();
    text
  }

  // One test: every step uses the one clipboard this computer has.
  #[test]
  fn a_program_finishes_its_copy_before_the_clip_is_read() {
    // Without the wait the read keeps the clipboard open on a silent program,
    // whose copy then fails.
    let program = Program::start();
    assert_eq!(read_text(), None);
    program.ends_with(REFUSED);

    let mut turns = ClipboardTurns::default();
    let program = Program::start();
    assert_eq!(turns.wait(), ClipboardTurn::Ready { replaced: false });
    assert_eq!(read_text().as_deref(), Some(TEXT));
    program.ends_with(FINISHED);
    assert_eq!(turns.wait(), ClipboardTurn::AlreadyRead);
    assert_eq!(turns.take_missed(), 0);
  }
}
