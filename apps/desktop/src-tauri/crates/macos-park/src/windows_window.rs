//! Bounded cross-process caption reads, with no window messages or logging.

use windows_sys::Win32::{
  Foundation::HWND,
  System::Threading::GetCurrentProcessId,
  UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
  },
};

const MAX_TITLE_UTF16_UNITS: usize = 512;
const TITLE_BUFFER_UNITS: i32 = 513;

fn process_for_window(window: HWND) -> Option<u32> {
  if window.is_null() {
    return None;
  }
  let mut process_id = 0;
  // SAFETY: HWND values are opaque handles checked by Windows; a destroyed
  // window fails. The output points to live stack storage for this call.
  let thread_id = unsafe { GetWindowThreadProcessId(window, &mut process_id) };
  (thread_id != 0 && process_id != 0).then_some(process_id)
}

/// A caption tied to the exact foreground HWND and process it was read from.
#[derive(Clone)]
pub struct FocusedWindowTitle {
  pub title: String,
  pub(crate) window: isize,
  pub(crate) process_id: u32,
}

impl FocusedWindowTitle {
  /// Ask the sole STA worker for the loaded page after Activity has checked
  /// the browser's caption and its capture settings.
  pub fn browser_host(&self) -> Option<String> {
    crate::windows_browser_page::read(self)
  }

  /// Ask the same worker for the labels of the browser window's own
  /// controls, which Activity reads before deciding what the window keeps.
  pub fn chrome_labels(&self) -> Option<Vec<String>> {
    crate::windows_browser_page::chrome_labels(self)
  }

  pub(crate) fn still_current(&self) -> bool {
    focused_window_title(self.process_id).is_some_and(|current| {
      current.window == self.window && current.title == self.title
    })
  }
}

/// Windows serves cross-process captions from cached window metadata, without
/// messaging the target. Skipping our own process avoids GetWindowTextW's
/// potentially blocking same-process WM_GETTEXT path.
pub fn focused_window_title(process_id: u32) -> Option<FocusedWindowTitle> {
  // SAFETY: Both queries take no pointers and return OS-owned scalar/handle values.
  let (window, own_process_id) =
    unsafe { (GetForegroundWindow(), GetCurrentProcessId()) };
  if process_id == own_process_id || process_for_window(window)? != process_id {
    return None;
  }
  let mut buffer = [0u16; MAX_TITLE_UTF16_UNITS + 1];
  // SAFETY: The fixed buffer lives throughout the synchronous call and its
  // capacity matches nMaxCount. The window belongs to another process, so this
  // reads the cached caption rather than sending a blocking window message.
  let copied =
    unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), TITLE_BUFFER_UNITS) };
  // SAFETY: GetForegroundWindow takes no pointers and returns an OS-owned
  // handle; it is only compared with `window` as an opaque value.
  let foreground = unsafe { GetForegroundWindow() };
  if copied <= 0 || foreground != window || process_for_window(window)? != process_id {
    return None;
  }
  // Reject possible truncation so privacy markers cannot be cut off the end.
  let copied = usize::try_from(copied).ok()?;
  if copied >= MAX_TITLE_UTF16_UNITS {
    return None;
  }
  Some(FocusedWindowTitle {
    title: String::from_utf16(&buffer[..copied]).ok()?,
    window: window as isize,
    process_id,
  })
}

/// Called on the window thread with the preview's live HWND. The extended
/// style covers showing the window, the subclass covers mouse activation.
pub fn present_dictation_panel(handle: isize) -> bool {
  use windows_sys::Win32::UI::{
    Shell::{DefSubclassProc, SetWindowSubclass},
    WindowsAndMessaging::{
      GWL_EXSTYLE, GetWindowLongPtrW, MA_NOACTIVATE, SW_SHOWNOACTIVATE,
      SetWindowLongPtrW, ShowWindow, WM_MOUSEACTIVATE, WS_EX_NOACTIVATE,
    },
  };

  unsafe extern "system" fn preview_message(
    window: HWND,
    message: u32,
    wparam: usize,
    lparam: isize,
    _: usize,
    _: usize,
  ) -> isize {
    if message == WM_MOUSEACTIVATE {
      return MA_NOACTIVATE as isize;
    }
    // SAFETY: forward the untouched subclass message to the next handler.
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
  }

  let hwnd = handle as HWND;
  let mask = WS_EX_NOACTIVATE as isize;
  // SAFETY: the OS validates the window handle. The subclass has static
  // lifetime and no reference data. Reinstalling the same callback and id
  // updates the existing registration.
  unsafe {
    let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | mask);
    if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & mask == 0
      || SetWindowSubclass(hwnd, Some(preview_message), 1, 0) == 0
    {
      return false;
    }
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
  }
  true
}

/// Native presentation leaves Tao's cached visibility flag unchanged.
pub fn hide_dictation_panel(handle: isize) {
  use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};
  // SAFETY: the OS validates the opaque HWND, with no borrowed data.
  unsafe {
    ShowWindow(handle as HWND, SW_HIDE);
  }
}
