//! Delayed CF_UNICODETEXT. The engine opens the clipboard on its worker.
//! A dedicated message-only window remains responsive while the engine
//! waits for another process to request the text.

#[cfg(target_os = "windows")]
pub use native::*;

const UNICODE: u32 = 13;
const BITMAP: u32 = 2;
const DIB: u32 = 8;
const PALETTE: u32 = 9;
const DIB_V5: u32 = 17;

#[derive(Debug, PartialEq, Eq)]
enum Format {
  Memory,
  Synthesized,
  Unsupported,
}

const ZERO_DWORD: [u8; 4] = 0u32.to_le_bytes();

// Restored user copies always carry device-only history and cloud exclusions
// (replacing any prior value of those control formats) when non-empty.
fn device_only_restore_entries<'a>(
  original: &'a [(u32, Vec<u8>)],
  exclusions: &[u32],
) -> Vec<(u32, &'a [u8])> {
  if original.is_empty() {
    return Vec::new();
  }
  original
    .iter()
    .filter(|(id, _)| !exclusions.contains(id))
    .map(|(id, bytes)| (*id, bytes.as_slice()))
    .chain(exclusions.iter().map(|&id| (id, ZERO_DWORD.as_slice())))
    .collect()
}

// EnumClipboardFormats lists the source before its automatic conversions.
// A DIB can reproduce a following bitmap or palette. Never assume that
// for a standalone handle, or dereference a GDI or private handle.
// https://learn.microsoft.com/windows/win32/dataxchg/clipboard-formats
fn format_kind(id: u32, earlier_dib: bool) -> Format {
  match id {
    BITMAP | PALETTE if earlier_dib => Format::Synthesized,
    // Text, SYLK, DIF, TIFF, OEM text, DIB, pen, RIFF, WAVE, Unicode,
    // HDROP, locale, DIBV5, display text, registered HGLOBAL formats.
    1 | 4..=7 | DIB | 10..=12 | UNICODE | 15 | 16 | DIB_V5 | 0x81 | 0xc000..=0xffff => {
      Format::Memory
    }
    _ => Format::Unsupported,
  }
}

fn try_open(mut attempt: impl FnMut() -> bool, mut wait: impl FnMut()) -> bool {
  for _ in 0..20 {
    if attempt() {
      return true;
    }
    wait();
  }
  attempt()
}

// Use the sequence *after* CloseClipboard. The same owner can publish
// another delayed item before Windows advances the sequence, so distinguish
// consecutive writes with a serial. Supported Windows targets are 64-bit.
// Negative tokens cannot collide with external clipboard sequence numbers.
fn closed_generation<T>(
  opened: T,
  serial: u32,
  sequence: impl FnOnce() -> u32,
) -> (isize, bool) {
  drop(opened);
  let sequence = sequence();
  let high = (serial & 0x7fff_ffff) as u64;
  let count = !((high << 32 | u64::from(sequence)) as isize);
  (count, sequence != 0)
}

// While our HWND owns the clipboard, WM_RENDERFORMAT and subsequent
// CF_TEXT / CF_OEMTEXT synthesis can each advance the physical sequence.
// The window receives WM_DESTROYCLIPBOARD when ownership changes.
fn logical_count(
  owned: Option<isize>,
  owner_matches: bool,
  actual: u32,
) -> Option<isize> {
  if actual == 0 {
    None
  } else if owner_matches {
    owned
  } else {
    Some(actual as isize)
  }
}

// WM_RENDERALLFORMATS can itself spend 200 ms opening the clipboard.
// Wait for destruction, but never let a stalled owner hold up exit forever.
fn close_owner(
  send_close: impl FnOnce(u32) -> bool,
  destroyed: impl FnOnce() -> bool,
) -> bool {
  send_close(500) && destroyed()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Render {
  Requested,
  Exit,
}

impl Render {
  fn signal<T>(self, read: &std::sync::OnceLock<T>, now: impl FnOnce() -> T) {
    if self == Self::Requested {
      read.get_or_init(now);
    }
  }
}

#[cfg(target_os = "windows")]
mod native {
  use super::*;
  use std::{
    ptr,
    sync::{
      Arc, Mutex, OnceLock,
      atomic::{AtomicBool, AtomicU32, Ordering},
      mpsc,
    },
    thread,
    time::{Duration, Instant},
  };
  use windows_sys::Win32::{
    Foundation::{
      GetLastError, GlobalFree, HGLOBAL, HWND, LPARAM, LRESULT, SetLastError, WPARAM,
    },
    System::{
      DataExchange::{
        CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
        GetClipboardOwner, GetClipboardSequenceNumber, IsClipboardFormatAvailable,
        OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
      },
      LibraryLoader::GetModuleHandleW,
      Memory::{
        GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
      },
    },
    UI::WindowsAndMessaging::{
      CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, HWND_MESSAGE,
      MSG, PostQuitMessage, RegisterClassW, SMTO_BLOCK, SendMessageTimeoutW, WM_CLOSE,
      WM_DESTROY, WM_DESTROYCLIPBOARD, WM_RENDERALLFORMATS, WM_RENDERFORMAT, WNDCLASSW,
      WNDPROC,
    },
  };

  pub const MONITOR_EXCLUSION: &str = "ExcludeClipboardContentFromMonitorProcessing";
  pub const HISTORY_CONTROL: &str = "CanIncludeInClipboardHistory";
  pub const CLOUD_CONTROL: &str = "CanUploadToCloudClipboard";

  #[derive(Debug, PartialEq, Eq)]
  pub enum WriteError {
    Busy,
    Preparation,
    Replaced,
    AlreadyRead,
    Cleared(isize),
  }

  pub struct Snapshot(Vec<(u32, Vec<u8>)>);

  struct Publication {
    generation: Option<isize>,
    delayed: Option<Delayed>,
  }

  static OWNER: OnceLock<Option<usize>> = OnceLock::new();
  static CLOSED: AtomicBool = AtomicBool::new(false);
  static PUBLICATION: Mutex<Option<Publication>> = Mutex::new(None);

  fn start_window(name: &'static str, callback: WNDPROC) -> Option<usize> {
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
      .name("stella-paste".into())
      .spawn(move || {
        let class: Vec<_> = name.encode_utf16().chain([0]).collect();
        // SAFETY: The class name lives through registration and creation;
        // the callback is static. No user pointer crosses the message loop.
        unsafe {
          let instance = GetModuleHandleW(ptr::null());
          let registration = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class.as_ptr(),
            lpfnWndProc: callback,
            ..Default::default()
          };
          if RegisterClassW(&registration) == 0 {
            return;
          }
          let hwnd = CreateWindowExW(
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
            instance,
            ptr::null(),
          );
          if hwnd.is_null() || send.send(hwnd as usize).is_err() {
            return;
          }
          let mut message = MSG::default();
          while GetMessageW(&raw mut message, ptr::null_mut(), 0, 0) > 0 {
            DispatchMessageW(&raw const message);
          }
        }
      })
      .ok()?;
    receive.recv().ok()
  }

  fn window() -> Option<HWND> {
    let owner =
      OWNER.get_or_init(|| start_window("stella.dictation.paste", Some(procedure)));
    owner
      .filter(|_| !CLOSED.load(Ordering::Acquire))
      .map(|value| value as HWND)
  }

  #[test]
  fn message_window_answers_without_taking_clipboard_ownership() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
      SMTO_NORMAL, UnregisterClassW, WM_NULL,
    };

    // A separate class and procedure leave process-wide clipboard state alone.
    unsafe extern "system" fn test_procedure(
      hwnd: HWND,
      message: u32,
      w: WPARAM,
      l: LPARAM,
    ) -> LRESULT {
      if message == WM_DESTROY {
        // SAFETY: Only this isolated message loop exits.
        unsafe { PostQuitMessage(0) };
        return 0;
      }
      // SAFETY: Forward unmodified parameters supplied by the window manager.
      unsafe { DefWindowProcW(hwnd, message, w, l) }
    }
    const CLASS: &str = "stella.dictation.paste.test";
    let hwnd = start_window(CLASS, Some(test_procedure))
      .expect("message-only test window") as HWND;
    // SAFETY: WM_NULL has no payload. Windows validates the handle and
    // accepts a null result pointer. This never opens the clipboard.
    let answered = unsafe {
      SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_NORMAL, 2000, ptr::null_mut())
    };
    assert!(send_close(hwnd, 2000));
    let class: Vec<_> = CLASS.encode_utf16().chain([0]).collect();
    // SAFETY: WM_CLOSE destroyed the only window registered for this class.
    let removed =
      unsafe { UnregisterClassW(class.as_ptr(), GetModuleHandleW(ptr::null())) };
    assert_ne!(removed, 0);
    assert_ne!(answered, 0);
  }

  unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
  ) -> LRESULT {
    match message {
      WM_RENDERFORMAT if w == UNICODE as usize => {
        // The requesting process already holds OpenClipboard.
        render(hwnd, Render::Requested);
      }
      WM_RENDERALLFORMATS => {
        if let Some(_opened) = Opened::new(hwnd) {
          render(hwnd, Render::Exit);
        }
      }
      WM_DESTROYCLIPBOARD => {
        if let Ok(mut publication) = PUBLICATION.lock() {
          *publication = None;
        }
      }
      WM_DESTROY => {
        CLOSED.store(true, Ordering::Release);
        if let Ok(mut publication) = PUBLICATION.lock() {
          *publication = None;
        }
        // SAFETY: Only this window's message loop exits.
        unsafe { PostQuitMessage(0) };
      }
      // SAFETY: Forward unmodified parameters supplied by the window manager.
      _ => return unsafe { DefWindowProcW(hwnd, message, w, l) },
    }
    0
  }

  struct Opened;

  impl Opened {
    fn new(hwnd: HWND) -> Option<Self> {
      try_open(
        // SAFETY: OpenClipboard accepts a window handle or NULL for reading.
        || unsafe { OpenClipboard(hwnd) != 0 },
        || thread::sleep(Duration::from_millis(10)),
      )
      .then(|| Self)
    }
  }

  impl Drop for Opened {
    fn drop(&mut self) {
      // SAFETY: The guard is local to the thread that opened the clipboard.
      unsafe { CloseClipboard() };
    }
  }

  pub fn change_count() -> Option<isize> {
    let publication = PUBLICATION.lock().ok()?;
    // SAFETY: Both are read-only queries without pointer arguments.
    let (owner, actual) =
      unsafe { (GetClipboardOwner(), GetClipboardSequenceNumber()) };
    logical_count(
      publication.as_ref().and_then(|item| item.generation),
      OWNER.get() == Some(&Some(owner as usize)),
      actual,
    )
  }

  pub fn snapshot(
    expected: isize,
    mut cap: usize,
    deadline: Instant,
  ) -> Option<Snapshot> {
    if Instant::now() >= deadline
      || !crate::windows_clipboard_turn::can_snapshot()
      || Instant::now() >= deadline
    {
      return None;
    }
    let _opened = Opened::new(ptr::null_mut())?;
    if change_count()? != expected {
      return None;
    }
    let mut formats = Vec::new();
    let mut dib = false;
    let mut id = 0;
    loop {
      // GetClipboardData can outlive our caller when an external renderer
      // stalls. Release the clipboard before asking for another format.
      if Instant::now() >= deadline {
        return None;
      }
      // SAFETY: The clipboard is open. Zero with no error ends enumeration.
      unsafe {
        SetLastError(0);
        id = EnumClipboardFormats(id);
        if id == 0 {
          if GetLastError() != 0 {
            return None;
          }
          break;
        }
      }
      match format_kind(id, dib) {
        Format::Synthesized => continue,
        Format::Unsupported => return None,
        Format::Memory => {}
      }
      dib |= matches!(id, DIB | DIB_V5);
      // SAFETY: Only HGLOBAL formats reach this point. Copy within the
      // locked allocation while the clipboard remains open.
      unsafe {
        let handle = GetClipboardData(id);
        if Instant::now() >= deadline || handle.is_null() {
          return None;
        }
        let size = GlobalSize(handle);
        cap = cap.checked_sub(size)?;
        if size == 0 || size > isize::MAX as usize {
          return None;
        }
        let data = GlobalLock(handle).cast::<u8>();
        if data.is_null() {
          return None;
        }
        let bytes = std::slice::from_raw_parts(data, size).to_vec();
        GlobalUnlock(handle);
        formats.push((id, bytes));
      }
    }
    (change_count()? == expected).then_some(Snapshot(formats))
  }

  /// Allocate all eager formats before EmptyClipboard. SetClipboardData
  /// transfers ownership on success, otherwise this guard still owns it.
  struct Block(HGLOBAL);

  impl Block {
    fn new(bytes: &[u8]) -> Option<Self> {
      // SAFETY: The allocation fits the source bytes and is locked while
      // writing. Zero padding avoids exposing uninitialized allocation slack.
      unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len());
        if handle.is_null() {
          return None;
        }
        let block = Self(handle);
        let into = GlobalLock(handle).cast::<u8>();
        if into.is_null() {
          return None;
        }
        ptr::copy_nonoverlapping(bytes.as_ptr(), into, bytes.len());
        GlobalUnlock(handle);
        Some(block)
      }
    }

    fn set(self, format: u32) -> bool {
      // SAFETY: The handle is live and unlocked. A successful transfer
      // disarms Drop so the system alone can free it.
      if unsafe { SetClipboardData(format, self.0) }.is_null() {
        return false;
      }
      std::mem::forget(self);
      true
    }
  }

  impl Drop for Block {
    fn drop(&mut self) {
      // SAFETY: This block has not been handed to the system.
      unsafe { GlobalFree(self.0) };
    }
  }

  fn render(hwnd: HWND, reason: Render) -> bool {
    let Ok(mut publication) = PUBLICATION.lock() else {
      return false;
    };
    // Take the timestamp after acquiring `PUBLICATION` so any read that runs
    // after `check_read_and_stamp` sees `requested >= sent`.
    let requested = Instant::now();
    let Some(item) = publication.as_mut() else {
      return false;
    };
    // SAFETY: The caller or the requesting process has the clipboard open.
    if unsafe { GetClipboardOwner() != hwnd } {
      return false;
    }
    let Some((text, read)) = &item.delayed else {
      return true;
    };
    if !Block::new(text).is_some_and(|block| block.set(UNICODE)) {
      return false;
    }
    reason.signal(read, || requested);
    item.delayed = None;
    true
  }

  fn send_close(hwnd: HWND, timeout_ms: u32) -> bool {
    // SAFETY: The dedicated owner has a separate message queue. WM_CLOSE
    // has no payload. Windows validates the handle and permits a null result.
    unsafe {
      SendMessageTimeoutW(
        hwnd,
        WM_CLOSE,
        0,
        0,
        SMTO_BLOCK,
        timeout_ms,
        ptr::null_mut(),
      ) != 0
    }
  }

  /// WM_CLOSE destroys the window synchronously, giving WM_RENDERALLFORMATS
  /// a final opportunity to supply the text before the process terminates.
  pub fn quit() -> bool {
    let Some(&Some(hwnd)) = OWNER.get() else {
      return true;
    };
    let closed = || CLOSED.load(Ordering::Acquire);
    closed() || close_owner(|ms| send_close(hwnd as HWND, ms), closed)
  }

  /// Checks whether `signal` was already read and captures `sent` while
  /// holding `PUBLICATION`, ordering it against `render()`.
  pub fn check_read_and_stamp(signal: &OnceLock<Instant>) -> (bool, Instant) {
    let _publication = PUBLICATION
      .lock()
      .unwrap_or_else(|error| error.into_inner());
    let already_read = signal.get().is_some();
    (already_read, Instant::now())
  }

  pub fn materialize(expected: isize) -> bool {
    let Some(hwnd) = window() else { return false };
    let Some(_opened) = Opened::new(hwnd) else {
      return false;
    };
    change_count() == Some(expected) && render(hwnd, Render::Exit)
  }

  pub fn publish(
    expected: isize,
    text: &str,
    read: Arc<OnceLock<Instant>>,
    original: &Snapshot,
  ) -> Result<isize, WriteError> {
    publish_inner(expected, text, read, None, original)
  }

  /// Replaces an unread dictation publication with `text` while holding
  /// `OpenClipboard`, so no `WM_RENDERFORMAT` read can fall between the
  /// unread check and `EmptyClipboard`.
  pub fn publish_if_unread(
    expected: isize,
    text: &str,
    read: Arc<OnceLock<Instant>>,
    previous_read: &OnceLock<Instant>,
    original: &Snapshot,
  ) -> Result<isize, WriteError> {
    publish_inner(expected, text, read, Some(previous_read), original)
  }

  fn register_formats(names: &[&str]) -> Result<Vec<u32>, WriteError> {
    let mut ids = Vec::with_capacity(names.len());
    for name in names {
      let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
      // SAFETY: The format name is NUL-terminated for this call.
      let id = unsafe { RegisterClipboardFormatW(wide.as_ptr()) };
      if id == 0 {
        return Err(WriteError::Preparation);
      }
      ids.push(id);
    }
    Ok(ids)
  }

  fn publish_inner(
    expected: isize,
    text: &str,
    read: Arc<OnceLock<Instant>>,
    previous_read: Option<&OnceLock<Instant>>,
    original: &Snapshot,
  ) -> Result<isize, WriteError> {
    if text.contains('\0') {
      return Err(WriteError::Preparation);
    }
    let text = text
      .replace("\r\n", "\n")
      .replace('\n', "\r\n")
      .encode_utf16()
      .chain([0])
      .flat_map(u16::to_le_bytes)
      .collect();
    let formats =
      register_formats(&[MONITOR_EXCLUSION, HISTORY_CONTROL, CLOUD_CONTROL])?
        .into_iter()
        .map(|id| Ok((id, Block::new(&ZERO_DWORD).ok_or(WriteError::Preparation)?)))
        .collect::<Result<Vec<_>, WriteError>>()?;
    replace(
      expected,
      formats,
      Some((text, read)),
      previous_read,
      original,
      &[],
    )
  }

  pub fn restore(expected: isize, snapshot: &Snapshot) -> Result<isize, WriteError> {
    let exclusions = if snapshot.0.is_empty() {
      Vec::new()
    } else {
      register_formats(&[HISTORY_CONTROL, CLOUD_CONTROL])?
    };
    let formats = device_only_restore_entries(&snapshot.0, &exclusions)
      .into_iter()
      .map(|(id, bytes)| {
        Block::new(bytes)
          .map(|block| (id, block))
          .ok_or(WriteError::Preparation)
      })
      .collect::<Result<Vec<_>, _>>()?;
    replace(expected, formats, None, None, snapshot, &exclusions)
  }

  type Delayed = (Vec<u8>, Arc<OnceLock<Instant>>);

  fn replace(
    expected: isize,
    formats: Vec<(u32, Block)>,
    delayed: Option<Delayed>,
    previous_read: Option<&OnceLock<Instant>>,
    original: &Snapshot,
    restore_exclusions: &[u32],
  ) -> Result<isize, WriteError> {
    let hwnd = window().ok_or(WriteError::Preparation)?;
    let opened = Opened::new(hwnd).ok_or(WriteError::Busy)?;
    if change_count().ok_or(WriteError::Busy)? != expected {
      return Err(WriteError::Replaced);
    }
    if previous_read.is_some_and(|prev| prev.get().is_some()) {
      return Err(WriteError::AlreadyRead);
    }
    // SAFETY: We have exclusive access and a non-null window. No mutex is
    // held here: EmptyClipboard can synchronously send WM_DESTROYCLIPBOARD.
    if unsafe { EmptyClipboard() } == 0 {
      return Err(WriteError::Preparation);
    }
    let mut complete = true;
    for (id, block) in formats {
      // Retain successful formats on partial restore, retrying only the
      // failed transfer. A temporary item's formats are unrelated.
      if !block.set(id) {
        let retry_bytes = if restore_exclusions.contains(&id) {
          Some(ZERO_DWORD.as_slice())
        } else {
          original
            .0
            .iter()
            .find(|(orig_id, _)| *orig_id == id)
            .map(|(_, bytes)| bytes.as_slice())
        };
        complete &= delayed.is_none()
          && retry_bytes
            .and_then(Block::new)
            .is_some_and(|retry| retry.set(id));
      }
    }
    if complete && delayed.is_some() {
      // SAFETY: NULL requests delayed rendering. Its return value is NULL
      // even on success, so verify that the format was actually advertised.
      complete = unsafe {
        SetClipboardData(UNICODE, ptr::null_mut());
        IsClipboardFormatAvailable(UNICODE) != 0
      };
    }
    if !complete && delayed.is_some() {
      // Recover as many original formats as possible before other processes
      // can open the clipboard. The caller still retries the full snapshot.
      // SAFETY: This thread retains exclusive access to its failed write.
      unsafe { EmptyClipboard() };
      let exclusions =
        register_formats(&[HISTORY_CONTROL, CLOUD_CONTROL]).unwrap_or_default();
      for (id, bytes) in device_only_restore_entries(&original.0, &exclusions) {
        if let Some(block) = Block::new(bytes) {
          block.set(id);
        }
      }
    }
    // Install the provider before closing: a request can arrive immediately.
    *PUBLICATION
      .lock()
      .unwrap_or_else(|error| error.into_inner()) = Some(Publication {
      generation: None,
      delayed: delayed.filter(|_| complete),
    });
    static SERIAL: AtomicU32 = AtomicU32::new(0);
    let (count, known) =
      closed_generation(opened, SERIAL.fetch_add(1, Ordering::Relaxed), || {
        // SAFETY: Read-only window-station query without arguments.
        unsafe { GetClipboardSequenceNumber() }
      });
    let mut active = PUBLICATION
      .lock()
      .unwrap_or_else(|error| error.into_inner());
    // SAFETY: Read-only window-station query without arguments.
    let owner = unsafe { GetClipboardOwner() };
    let Some(item) = active
      .as_mut()
      .filter(|_| owner == hwnd || (!known && owner.is_null()))
    else {
      return Err(WriteError::Replaced);
    };
    item.generation = Some(count);
    drop(active);
    if complete && known {
      Ok(count)
    } else {
      Err(WriteError::Cleared(count))
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn windows_pasteboard_skips_only_dib_conversions() {
    for id in [BITMAP, PALETTE] {
      assert_eq!(format_kind(id, false), Format::Unsupported);
      assert_eq!(format_kind(id, true), Format::Synthesized);
    }
    for dib in [false, true] {
      for id in [3, 14, 0x80, 0x82, 0x83, 0x8e, 0x200, 0x2ff, 0x300, 0x3ff] {
        assert_eq!(format_kind(id, dib), Format::Unsupported);
      }
      for id in [1, DIB, DIB_V5, UNICODE, 15, 16, 0xc123] {
        assert_eq!(format_kind(id, dib), Format::Memory);
      }
    }
  }

  #[test]
  fn windows_pasteboard_gives_up_on_busy_without_an_unbounded_wait() {
    for succeeds in [1, 21, 22] {
      let mut calls = 0;
      let mut waits = 0;
      assert_eq!(
        try_open(
          || {
            calls += 1;
            calls == succeeds
          },
          || waits += 1
        ),
        succeeds <= 21
      );
      assert_eq!(calls, succeeds.min(21));
      assert_eq!(waits, calls - 1);
    }
  }

  #[test]
  fn windows_pasteboard_quit_materializes_without_claiming_an_external_read() {
    let read = std::sync::OnceLock::new();
    Render::Exit.signal(&read, || 1);
    assert_eq!(read.get(), None);
    Render::Requested.signal(&read, || 2);
    Render::Requested.signal(&read, || 3);
    Render::Exit.signal(&read, || 4);
    assert_eq!(read.get(), Some(&2));
  }

  #[test]
  fn windows_pasteboard_post_close_generation_survives_synthesis_until_owner_changes() {
    struct Open<'a>(&'a std::cell::Cell<bool>);
    impl Drop for Open<'_> {
      fn drop(&mut self) {
        self.0.set(false);
      }
    }
    let publish = |sequence, serial| {
      let open = std::cell::Cell::new(true);
      closed_generation(Open(&open), serial, || {
        assert!(!open.get());
        sequence
      })
    };
    let (count, known) = publish(5, 1);
    assert!(known);
    assert_ne!(count, publish(5, 2).0);
    assert_ne!(count, publish(6, 1).0);
    for raw in [5, 8, 9] {
      assert_eq!(logical_count(Some(count), true, raw), Some(count));
      assert_eq!(logical_count(Some(count), false, raw), Some(raw as isize));
    }
    for matches in [true, false] {
      assert_eq!(logical_count(Some(count), matches, 0), None);
    }
    assert_eq!(logical_count(None, true, 5), None);
    let (unknown, known) = publish(0, 2);
    assert!(!known);
    assert_eq!(logical_count(Some(unknown), true, 10), Some(unknown));
  }

  #[test]
  fn windows_pasteboard_exit_waits_for_destruction_with_a_deadline() {
    let destroyed = std::cell::Cell::new(false);
    assert!(close_owner(
      |limit| {
        assert_eq!(limit, 500);
        destroyed.set(true);
        true
      },
      || destroyed.get()
    ));
    assert!(!close_owner(|_| true, || false));
    assert!(!close_owner(|_| false, || panic!("timed out")));
  }

  #[test]
  fn windows_pasteboard_restore_marks_non_empty_copies_device_only() {
    let history = 0xc101;
    let cloud = 0xc102;
    assert!(device_only_restore_entries(&[], &[history, cloud]).is_empty());

    let snapshot = vec![
      (UNICODE, vec![b'a', 0, 0, 0]),
      (history, 1u32.to_le_bytes().to_vec()),
    ];
    let entries = device_only_restore_entries(&snapshot, &[history, cloud]);
    assert_eq!(
      entries,
      vec![
        (UNICODE, [b'a', 0, 0, 0].as_slice()),
        (history, ZERO_DWORD.as_slice()),
        (cloud, ZERO_DWORD.as_slice()),
      ]
    );
  }
}
