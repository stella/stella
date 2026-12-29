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

#[derive(Clone, Copy)]
struct Generation {
  published: u32,
  current: u32,
}

impl Generation {
  // Supported Windows builds are 64-bit. A negative generation cannot
  // match an external sequence, even if a window relinquishes ownership
  // without changing the bytes.
  fn logical(self, owner_matches: bool, actual: u32) -> isize {
    if owner_matches && self.current == actual {
      -(self.published as isize)
    } else {
      actual as isize
    }
  }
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
      atomic::{AtomicBool, Ordering},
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
      MSG, PostMessageW, PostQuitMessage, RegisterClassW, WM_CLOSE, WM_DESTROY,
      WM_DESTROYCLIPBOARD, WM_RENDERALLFORMATS, WM_RENDERFORMAT, WNDCLASSW,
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
    Cleared(isize),
  }

  pub struct Snapshot(Vec<(u32, Vec<u8>)>);

  struct Publication {
    generation: Generation,
    text: Option<Vec<u8>>,
    read: Arc<OnceLock<Instant>>,
  }

  static OWNER: OnceLock<Option<usize>> = OnceLock::new();
  static CLOSED: AtomicBool = AtomicBool::new(false);
  static PUBLICATION: Mutex<Option<Publication>> = Mutex::new(None);

  fn window() -> Option<HWND> {
    let owner = OWNER.get_or_init(|| {
      let (send, receive) = mpsc::sync_channel(1);
      thread::Builder::new()
        .name("stella-paste".into())
        .spawn(move || {
          let class: Vec<_> =
            "stella.dictation.paste".encode_utf16().chain([0]).collect();
          // SAFETY: The class name lives through registration and creation;
          // the callback is static. No user pointer crosses the message loop.
          unsafe {
            let instance = GetModuleHandleW(ptr::null());
            let registration = WNDCLASSW {
              hInstance: instance,
              lpszClassName: class.as_ptr(),
              lpfnWndProc: Some(procedure),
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
    });
    owner
      .filter(|_| !CLOSED.load(Ordering::Acquire))
      .map(|value| value as HWND)
  }

  #[test]
  fn message_window_answers_without_taking_clipboard_ownership() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
      SMTO_NORMAL, SendMessageTimeoutW, WM_NULL,
    };

    let hwnd = window().expect("message-only owner window");
    // SAFETY: WM_NULL has no payload. Windows validates the handle and
    // accepts a null result pointer. This never opens the clipboard.
    let answered = unsafe {
      SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_NORMAL, 2000, ptr::null_mut())
    };
    assert_ne!(answered, 0);
    assert!(quit());
    assert!(window().is_none());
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
    if actual == 0 {
      return None;
    }
    let count = publication.as_ref().map_or(actual as isize, |item| {
      item
        .generation
        .logical(OWNER.get() == Some(&Some(owner as usize)), actual)
    });
    Some(count)
  }

  pub fn snapshot(expected: isize, mut cap: usize) -> Option<Snapshot> {
    if !crate::windows_clipboard_turn::can_snapshot() {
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
        if handle.is_null() {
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
    // A request can precede Ctrl+V even when the allocation finishes later.
    let requested = Instant::now();
    let Ok(mut publication) = PUBLICATION.lock() else {
      return false;
    };
    let Some(item) = publication.as_mut() else {
      return false;
    };
    // SAFETY: The caller or the requesting process has the clipboard open.
    if unsafe { GetClipboardOwner() != hwnd } {
      return false;
    }
    let Some(text) = &item.text else { return true };
    if !Block::new(text).is_some_and(|block| block.set(UNICODE)) {
      return false;
    }
    // SAFETY: Rendering delayed data can advance the system sequence.
    item.generation.current = unsafe { GetClipboardSequenceNumber() };
    item.text = None;
    reason.signal(&item.read, || requested);
    true
  }

  /// Called after materializing any pending text. Never create an owner
  /// during exit or wait on its message loop from the UI thread.
  pub fn quit() -> bool {
    let Some(&Some(hwnd)) = OWNER.get() else {
      return true;
    };
    if CLOSED.swap(true, Ordering::AcqRel) {
      return true;
    }
    // SAFETY: WM_CLOSE carries no pointers. The owning thread destroys
    // the window and handles WM_RENDERALLFORMATS if still required.
    unsafe { PostMessageW(hwnd as HWND, WM_CLOSE, 0, 0) != 0 }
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
    let mut formats = Vec::new();
    for name in [MONITOR_EXCLUSION, HISTORY_CONTROL, CLOUD_CONTROL] {
      let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
      // SAFETY: The format name is NUL-terminated for this call.
      let id = unsafe { RegisterClipboardFormatW(wide.as_ptr()) };
      if id == 0 {
        return Err(WriteError::Preparation);
      }
      formats.push((
        id,
        Block::new(&0u32.to_le_bytes()).ok_or(WriteError::Preparation)?,
      ));
    }
    replace(expected, formats, Some((text, read)))
  }

  pub fn restore(expected: isize, snapshot: &Snapshot) -> Result<isize, WriteError> {
    let formats = snapshot
      .0
      .iter()
      .map(|(id, bytes)| {
        Block::new(bytes)
          .map(|block| (*id, block))
          .ok_or(WriteError::Preparation)
      })
      .collect::<Result<_, _>>()?;
    replace(expected, formats, None)
  }

  type Delayed = (Vec<u8>, Arc<OnceLock<Instant>>);

  fn replace(
    expected: isize,
    formats: Vec<(u32, Block)>,
    delayed: Option<Delayed>,
  ) -> Result<isize, WriteError> {
    let hwnd = window().ok_or(WriteError::Preparation)?;
    let opened = Opened::new(hwnd).ok_or(WriteError::Busy)?;
    if change_count() != Some(expected) {
      return Err(WriteError::Replaced);
    }
    // SAFETY: We have exclusive access and a non-null window. No mutex is
    // held here: EmptyClipboard can synchronously send WM_DESTROYCLIPBOARD.
    if unsafe { EmptyClipboard() } == 0 {
      return Err(WriteError::Preparation);
    }
    let mut complete = formats.into_iter().all(|(id, block)| block.set(id));
    if complete && delayed.is_some() {
      // SAFETY: NULL requests delayed rendering. Its return value is NULL
      // even on success, so verify that the format was actually advertised.
      complete = unsafe {
        SetClipboardData(UNICODE, ptr::null_mut());
        IsClipboardFormatAvailable(UNICODE) != 0
      };
    }
    // SAFETY: The clipboard is still exclusively held by this thread.
    let published = unsafe { GetClipboardSequenceNumber() };
    if !complete || published == 0 {
      return Err(WriteError::Cleared(published as isize));
    }
    let mut active = PUBLICATION
      .lock()
      .map_err(|_| WriteError::Cleared(published as isize))?;
    *active = delayed.map(|(text, read)| Publication {
      generation: Generation {
        published,
        current: published,
      },
      text: Some(text),
      read,
    });
    drop(active);
    // Windows may add synthesized formats on close. Track the resulting
    // sequence only while this same window owns the clipboard.
    drop(opened);
    let mut active = PUBLICATION
      .lock()
      .map_err(|_| WriteError::Cleared(published as isize))?;
    // SAFETY: Both window-station queries take no arguments.
    let (actual, owner) =
      unsafe { (GetClipboardSequenceNumber(), GetClipboardOwner()) };
    if owner != hwnd {
      return Err(WriteError::Replaced);
    }
    if let Some(item) = active.as_mut() {
      item.generation.current = actual;
      Ok(item.generation.logical(true, actual))
    } else {
      Ok(actual as isize)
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
  fn windows_pasteboard_render_stays_ours_only_for_the_same_window_and_sequence() {
    let generation = Generation {
      published: 5,
      current: 8,
    };
    assert_eq!(generation.logical(true, 8), -5);
    assert_eq!(generation.logical(false, 5), 5);
    assert_eq!(generation.logical(false, 8), 8);
    assert_eq!(generation.logical(true, 9), 9);
  }
}
