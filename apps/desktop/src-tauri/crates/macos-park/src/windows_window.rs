//! Bounded cross-process caption reads and nonactivating preview presentation.

use windows_sys::Win32::{
  Foundation::{HWND, RECT},
  System::Threading::GetCurrentProcessId,
  UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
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

use std::{cell::Cell, ptr};
use windows_sys::Win32::{
  System::Threading::GetCurrentThreadId,
  UI::{
    Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
    WindowsAndMessaging::{
      CallNextHookEx, EnumChildWindows, GWL_EXSTYLE, GetWindowLongPtrW, HCBT_ACTIVATE,
      HCBT_SETFOCUS, HHOOK, IsChild, MA_NOACTIVATE, PA_NOACTIVATE, SW_SHOWNOACTIVATE,
      SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
      SetWindowLongPtrW, SetWindowPos, SetWindowsHookExW, ShowWindow,
      UnhookWindowsHookEx, WH_CBT, WM_MOUSEACTIVATE, WM_NCDESTROY, WM_POINTERACTIVATE,
      WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT,
    },
  },
};

const PREVIEW_ID: usize = 1;

thread_local! {
  static PREVIEW: Cell<Option<(HWND, HHOOK)>> = const { Cell::new(None) };
}

/// Wry forwards focus to WebView2. Veto both activation and explicit SetFocus
/// on the UI thread before WM_SETFOCUS can reach the host or a descendant.
unsafe extern "system" fn preview_focus(
  code: i32,
  target: usize,
  data: isize,
) -> isize {
  if matches!(code as u32, HCBT_ACTIVATE | HCBT_SETFOCUS)
    && let Some((host, _)) = PREVIEW.get()
    // SAFETY: for both notifications wParam is a window handle.
    && (target == host as usize || unsafe { IsChild(host, target as HWND) } != 0)
  {
    return 1;
  }
  // SAFETY: the first argument is ignored. Forward all unrelated events.
  unsafe { CallNextHookEx(ptr::null_mut(), code, target, data) }
}

unsafe extern "system" fn preview_message(
  window: HWND,
  message: u32,
  wparam: usize,
  lparam: isize,
  id: usize,
  _: usize,
) -> isize {
  match message {
    WM_MOUSEACTIVATE => return MA_NOACTIVATE as isize,
    WM_POINTERACTIVATE => return PA_NOACTIVATE as isize,
    WM_NCDESTROY => {
      // SAFETY: the destroyed window owns this registration. Only the host
      // owns the thread hook, which outlives individual renderer windows.
      unsafe {
        RemoveWindowSubclass(window, Some(preview_message), id);
        if let Some((host, hook)) = PREVIEW.get()
          && host == window
        {
          PREVIEW.set(None);
          UnhookWindowsHookEx(hook);
        }
      }
    }
    _ => {}
  }
  // SAFETY: forward the untouched subclass message to the next handler.
  unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

unsafe extern "system" fn guard_child(child: HWND, failed: isize) -> i32 {
  // SAFETY: enumeration is synchronous. Only install subclasses on this
  // thread. Out-of-process WebView2 windows deliver mouse activation via
  // their parent chain, guarded at the Wry container and the host.
  unsafe {
    if GetWindowThreadProcessId(child, ptr::null_mut()) == GetCurrentThreadId()
      && SetWindowSubclass(child, Some(preview_message), PREVIEW_ID, 0) == 0
    {
      *(failed as *mut bool) = true;
      return 0;
    }
  }
  1
}

fn prepare_preview(hwnd: HWND) -> bool {
  let mask = WS_EX_NOACTIVATE as isize;
  // SAFETY: installation only runs on the window thread. Hook and subclass
  // callbacks have static lifetime. No pointer is retained by enumeration.
  unsafe {
    if GetWindowThreadProcessId(hwnd, ptr::null_mut()) != GetCurrentThreadId()
      || SetWindowSubclass(hwnd, Some(preview_message), PREVIEW_ID, 0) == 0
    {
      return false;
    }
    if let Some((host, _)) = PREVIEW.get() {
      if host != hwnd {
        return false;
      }
    } else {
      let hook = SetWindowsHookExW(
        WH_CBT,
        Some(preview_focus),
        ptr::null_mut(),
        GetCurrentThreadId(),
      );
      if hook.is_null() {
        return false;
      }
      PREVIEW.set(Some((hwnd, hook)));
    }
    let mut failed = false;
    EnumChildWindows(hwnd, Some(guard_child), ptr::addr_of_mut!(failed) as isize);
    if failed {
      return false;
    }
    let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if style & mask == 0 {
      SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | mask);
      if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & mask == 0 {
        return false;
      }
    }
    SetWindowPos(
      hwnd,
      ptr::null_mut(),
      0,
      0,
      0,
      0,
      SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
    ) != 0
  }
}

/// Called on the window thread with the preview's live HWND.
pub fn present_dictation_panel(handle: isize) -> bool {
  let hwnd = handle as HWND;
  if !prepare_preview(hwnd) {
    return false;
  }
  // SAFETY: the handle was verified on this thread before presentation.
  unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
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

/// Toggles only `WS_EX_TRANSPARENT` on the natively shown preview panel while
/// keeping `WS_EX_LAYERED`, `WS_EX_NOACTIVATE`, `WS_EX_TOPMOST` and `GWL_STYLE`
/// (including `WS_VISIBLE`) untouched. Must run on the window thread.
pub fn set_dictation_panel_ignore_cursor_events(handle: isize, ignore: bool) -> bool {
  let hwnd = handle as HWND;
  let layered = WS_EX_LAYERED as isize;
  let transparent = WS_EX_TRANSPARENT as isize;
  // SAFETY: we verify the HWND belongs to this thread before updating its
  // extended style and refreshing the frame without activating or reordering.
  unsafe {
    if GetWindowThreadProcessId(hwnd, ptr::null_mut()) != GetCurrentThreadId() {
      return false;
    }
    let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    let next =
      crate::panel_style::click_through_ex_style(current, ignore, layered, transparent);
    if next != current {
      SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
    }
    let actual = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if !crate::panel_style::click_through_applied(actual, ignore, layered, transparent)
    {
      return false;
    }
    if next != current {
      SetWindowPos(
        hwnd,
        ptr::null_mut(),
        0,
        0,
        0,
        0,
        SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
      ) != 0
    } else {
      true
    }
  }
}

/// Moves and sizes the preview panel directly via `SetWindowPos` without
/// touching Tao's cached window flags (whose `apply_diff` hides a natively
/// shown window). Retries once if a cross-monitor `WM_DPICHANGED` nudged the
/// rectangle; returns whether the final rectangle matches what was asked.
pub fn place_dictation_panel(
  handle: isize,
  x: i32,
  y: i32,
  width: i32,
  height: i32,
) -> bool {
  let hwnd = handle as HWND;
  let asked = crate::panel_style::PanelBounds {
    x,
    y,
    width,
    height,
  };
  crate::panel_style::place_panel_with(
    asked,
    || {
      // SAFETY: the OS validates the opaque HWND; no pointers are borrowed.
      unsafe {
        SetWindowPos(
          hwnd,
          ptr::null_mut(),
          x,
          y,
          width,
          height,
          SWP_NOZORDER | SWP_NOACTIVATE,
        ) != 0
      }
    },
    || {
      let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
      };
      // SAFETY: `rect` is live stack storage for this synchronous call.
      let ok = unsafe { GetWindowRect(hwnd, &mut rect) } != 0;
      ok.then_some((rect.left, rect.top, rect.right, rect.bottom))
    },
  )
}

#[cfg(test)]
mod tests {
  use super::*;
  use windows_sys::Win32::UI::{
    Shell::GetWindowSubclass,
    WindowsAndMessaging::{
      CreateWindowExW, DestroyWindow, IsWindowVisible, SendMessageW, WM_NCCALCSIZE,
      WS_CHILD, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    },
  };

  fn hidden_window(parent: HWND) -> HWND {
    let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated class, no user data and a live or null parent.
    let window = unsafe {
      CreateWindowExW(
        0,
        class.as_ptr(),
        ptr::null(),
        if parent.is_null() { WS_POPUP } else { WS_CHILD },
        0,
        0,
        100,
        100,
        parent,
        ptr::null_mut(),
        ptr::null_mut(),
        ptr::null(),
      )
    };
    assert!(!window.is_null());
    window
  }

  #[derive(Default)]
  struct Observed {
    frame_changed: bool,
    removed: bool,
  }

  unsafe extern "system" fn observe(
    hwnd: HWND,
    message: u32,
    wparam: usize,
    lparam: isize,
    _: usize,
    state: usize,
  ) -> isize {
    // SAFETY: state points to the test's observation until DestroyWindow returns.
    unsafe {
      let state = state as *mut Observed;
      if message == WM_NCCALCSIZE {
        (*state).frame_changed = true;
      }
      if message == WM_NCDESTROY {
        let mut data = 0;
        (*state).removed =
          GetWindowSubclass(hwnd, Some(preview_message), PREVIEW_ID, &mut data) == 0;
      }
      DefSubclassProc(hwnd, message, wparam, lparam)
    }
  }

  #[test]
  fn dictation_preview_refreshes_the_frame_and_releases_the_subclass_before_forwarding_destroy()
   {
    let host = hidden_window(ptr::null_mut());
    let mut state = Observed::default();
    // SAFETY: this test owns the hidden host on this thread. The observer
    // remains live until the host is synchronously destroyed.
    unsafe {
      assert_ne!(
        SetWindowSubclass(host, Some(observe), 2, ptr::addr_of_mut!(state) as usize),
        0
      );
      assert!(prepare_preview(host));
      assert_ne!(
        GetWindowLongPtrW(host, GWL_EXSTYLE) & WS_EX_NOACTIVATE as isize,
        0
      );
      assert!(state.frame_changed);
      assert_ne!(DestroyWindow(host), 0);
      assert!(state.removed);
      assert!(PREVIEW.get().is_none());
    }
  }

  #[test]
  fn dictation_preview_refuses_activation_at_the_host_container_and_renderer() {
    let host = hidden_window(ptr::null_mut());
    let container = hidden_window(host);
    let renderer = hidden_window(container);
    assert!(prepare_preview(host));
    // SAFETY: all handles are live on this thread. Activation messages are
    // synchronous and carry only scalar values.
    unsafe {
      for hwnd in [host, container, renderer] {
        assert_eq!(
          SendMessageW(hwnd, WM_MOUSEACTIVATE, host as usize, 0),
          MA_NOACTIVATE as isize
        );
        assert_eq!(
          SendMessageW(hwnd, WM_POINTERACTIVATE, 0, 0),
          PA_NOACTIVATE as isize
        );
        for code in [HCBT_ACTIVATE, HCBT_SETFOCUS] {
          assert_eq!(preview_focus(code as i32, hwnd as usize, 0), 1);
        }
      }
      assert_ne!(DestroyWindow(host), 0);
    }
  }

  #[test]
  fn dictation_panel_click_through_preserves_visibility_and_extended_styles() {
    let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated class, no user data, owned by this test until DestroyWindow.
    let host = unsafe {
      CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        class.as_ptr(),
        ptr::null(),
        WS_POPUP,
        0,
        0,
        120,
        60,
        ptr::null_mut(),
        ptr::null_mut(),
        ptr::null_mut(),
        ptr::null(),
      )
    };
    assert!(!host.is_null());
    let handle = host as isize;
    assert!(set_dictation_panel_ignore_cursor_events(handle, true));
    assert!(present_dictation_panel(handle));

    let keep =
      (WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW) as isize;
    let transparent = WS_EX_TRANSPARENT as isize;

    // SAFETY: `host` is live on this thread until destroyed at the end of the test.
    unsafe {
      assert_ne!(IsWindowVisible(host), 0);
      for ignore in [false, true, false] {
        assert!(set_dictation_panel_ignore_cursor_events(handle, ignore));
        assert_ne!(IsWindowVisible(host), 0);
        let style = GetWindowLongPtrW(host, GWL_EXSTYLE);
        assert_eq!(style & keep, keep);
        assert_eq!((style & transparent) != 0, ignore);
      }
      for (x, y, w, h) in [(40, 50, 200, 90), (80, 70, 220, 110)] {
        assert!(place_dictation_panel(handle, x, y, w, h));
        assert_ne!(IsWindowVisible(host), 0);
        let mut rect = RECT {
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
        };
        assert_ne!(GetWindowRect(host, &mut rect), 0);
        assert_eq!(rect.left, x);
        assert_eq!(rect.top, y);
        assert_eq!(rect.right - rect.left, w);
        assert_eq!(rect.bottom - rect.top, h);
      }
      assert_ne!(DestroyWindow(host), 0);
    }
  }
}
