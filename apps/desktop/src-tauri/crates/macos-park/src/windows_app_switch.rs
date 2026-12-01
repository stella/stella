//! Tells the caller when another window comes to the front on Windows.
//!
//! Ported from screenpipe's crates/screenpipe-a11y/src/platform/windows.rs at commit 892199f7 (MIT, see NOTICE).
//!
//! An out-of-context `EVENT_SYSTEM_FOREGROUND` hook on a thread of its own
//! hears foreground changes. It needs no permission and loads nothing into
//! other processes. Passing shell windows (`shell_windows`) are ignored.

use std::{
  cell::RefCell,
  ptr,
  sync::{
    Arc,
    atomic::{AtomicBool, AtomicU32, Ordering},
  },
  thread,
};

use windows_sys::Win32::{
  Foundation::HWND,
  System::Threading::GetCurrentThreadId,
  UI::{
    Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent},
    WindowsAndMessaging::{
      EVENT_SYSTEM_FOREGROUND, GetClassNameW, GetMessageW, MSG, PM_NOREMOVE,
      PeekMessageW, PostThreadMessageW, WINEVENT_OUTOFCONTEXT, WM_QUIT,
    },
  },
};

use crate::shell_windows::is_transient_shell_window_class;

/// Longer than any window class name Windows allows (256 characters).
const CLASS_BUFFER_UNITS: usize = 257;

/// Watches while it lives; dropping it removes the hook and ends its thread.
pub struct AppSwitchWatch {
  stop: Arc<AtomicBool>,
  thread_id: Arc<AtomicU32>,
}

impl Drop for AppSwitchWatch {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::SeqCst);
    let thread_id = self.thread_id.load(Ordering::SeqCst);
    if thread_id != 0 {
      // SAFETY: posting to a thread id is harmless if the thread has ended.
      unsafe { PostThreadMessageW(thread_id, WM_QUIT, 0, 0) };
    }
  }
}

thread_local! {
  /// What the hook calls, set on the watch thread, which Windows calls the
  /// out-of-context hook on.
  static ON_SWITCH: RefCell<Option<Box<dyn Fn()>>> = const { RefCell::new(None) };
}

/// Runs `on_switch` on a thread of its own each time another window comes
/// to the front, until the returned watch is dropped; `None` when the
/// thread cannot start. `on_switch` must return quickly.
pub fn watch_app_switches(
  on_switch: impl Fn() + Send + Sync + 'static,
) -> Option<AppSwitchWatch> {
  let stop = Arc::new(AtomicBool::new(false));
  let thread_id = Arc::new(AtomicU32::new(0));
  let (thread_stop, thread_id_out) = (Arc::clone(&stop), Arc::clone(&thread_id));
  thread::Builder::new()
    .name("activity-app-switch".to_string())
    .spawn(move || {
      // SAFETY: plain calls; `message` is a valid out pointer. The peek
      // creates this thread's message queue so a posted quit is not lost.
      let id = unsafe {
        let mut message = MSG::default();
        PeekMessageW(&raw mut message, ptr::null_mut(), 0, 0, PM_NOREMOVE);
        GetCurrentThreadId()
      };
      thread_id_out.store(id, Ordering::SeqCst);
      // A drop that came before the id was stored could not post the quit.
      if thread_stop.load(Ordering::SeqCst) {
        return;
      }
      ON_SWITCH.with_borrow_mut(|slot| *slot = Some(Box::new(on_switch)));
      serve();
      ON_SWITCH.with_borrow_mut(|slot| *slot = None);
    })
    .ok()?;
  Some(AppSwitchWatch { stop, thread_id })
}

fn serve() {
  // SAFETY: `on_foreground` matches the event hook signature; an
  // out-of-context hook calls it on this thread, from its message loop.
  let hook = unsafe {
    SetWinEventHook(
      EVENT_SYSTEM_FOREGROUND,
      EVENT_SYSTEM_FOREGROUND,
      ptr::null_mut(),
      Some(on_foreground),
      0,
      0,
      WINEVENT_OUTOFCONTEXT,
    )
  };
  if hook.is_null() {
    return;
  }
  let mut message = MSG::default();
  // SAFETY: `message` is a valid out pointer; a null window reads this
  // thread's messages. GetMessageW returns 0 on WM_QUIT and -1 on error.
  while unsafe { GetMessageW(&raw mut message, ptr::null_mut(), 0, 0) } > 0 {}
  // SAFETY: `hook` was installed above and is removed once.
  unsafe { UnhookWinEvent(hook) };
}

/// Whether `window` is a shell window that holds the foreground only for a
/// moment.
fn is_transient_shell_window(window: HWND) -> bool {
  let mut buffer = [0u16; CLASS_BUFFER_UNITS];
  let capacity = i32::try_from(buffer.len()).unwrap_or(i32::MAX);
  // SAFETY: the buffer lives throughout the synchronous call and `capacity`
  // is its length; a destroyed window fails and returns 0.
  let copied = unsafe { GetClassNameW(window, buffer.as_mut_ptr(), capacity) };
  let Ok(copied) = usize::try_from(copied) else {
    return false;
  };
  copied > 0
    && String::from_utf16(&buffer[..copied])
      .is_ok_and(|class| is_transient_shell_window_class(&class))
}

/// Another window came to the front.
unsafe extern "system" fn on_foreground(
  _hook: HWINEVENTHOOK,
  _event: u32,
  window: HWND,
  _object: i32,
  _child: i32,
  _thread: u32,
  _time: u32,
) {
  if window.is_null() || is_transient_shell_window(window) {
    return;
  }
  ON_SWITCH.with(|cell| {
    if let Ok(borrowed) = cell.try_borrow()
      && let Some(on_switch) = borrowed.as_ref()
    {
      on_switch();
    }
  });
}
