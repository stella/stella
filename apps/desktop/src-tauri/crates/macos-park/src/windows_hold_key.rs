//! Watches a key held on its own on Windows, for hold-to-talk dictation.
//!
//! A low-level keyboard hook on a thread of its own receives key changes and
//! passes them on unchanged. Only virtual-key codes are read, never
//! characters, and only to tell the hold key from a shortcut on it; nothing
//! is kept. The one exception: while the caller claims Escape (a dictation
//! Escape cancels), an Escape press is reported and kept from the app in
//! front. Events injected by an app, stella's own typing included, are
//! ignored.
//!
//! Windows removes a low-level hook that is slow to answer, without telling
//! it. The listener installs the hook again whenever another app comes to
//! the front, and then reads which keys are down, so a release it missed
//! still ends the hold.
//!
//! Windows opens the Start menu when the Windows key is released with no
//! other key pressed while it was down. Once Control and Windows are held,
//! the listener presses and releases an unassigned key (`0xE8`), so letting
//! go never opens it.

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
  Foundation::{HWND, LPARAM, LRESULT, WPARAM},
  System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentThreadId},
  UI::{
    Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent},
    Input::KeyboardAndMouse::{
      GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
      SendInput,
    },
    WindowsAndMessaging::{
      CallNextHookEx, EVENT_SYSTEM_FOREGROUND, GetMessageW, HC_ACTION, HHOOK,
      KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG, PM_NOREMOVE, PeekMessageW,
      PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL,
      WINEVENT_OUTOFCONTEXT, WM_APP, WM_KEYDOWN, WM_KEYUP, WM_QUIT, WM_SYSKEYDOWN,
      WM_SYSKEYUP,
    },
  },
};

use crate::hold_key_edges::{EscapeClaim, Event, HoldEdge, HoldKey, WindowsMatcher};

/// Unassigned by Windows; pressing it keeps the Start menu shut.
const MASK_KEY: u16 = 0xE8;
/// Asks the listener thread to press [`MASK_KEY`], outside the hook.
const MASK_MESSAGE: u32 = WM_APP + 1;
/// Asks the listener thread to install the hook again.
const REARM_MESSAGE: u32 = WM_APP + 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HoldKeyUnsupported;

/// Listens while it lives; dropping it removes the hook. No edge is reported
/// after the drop.
pub struct HoldKeyListener {
  stop: Arc<AtomicBool>,
  thread_id: Arc<AtomicU32>,
  escape: EscapeClaim,
}

impl HoldKeyListener {
  /// Where the caller says whether Escape is dictation's now.
  pub fn escape_claim(&self) -> EscapeClaim {
    self.escape.clone()
  }
}

impl Drop for HoldKeyListener {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::SeqCst);
    let thread_id = self.thread_id.load(Ordering::SeqCst);
    if thread_id != 0 {
      // SAFETY: posting to a thread id is harmless if the thread has ended.
      unsafe { PostThreadMessageW(thread_id, WM_QUIT, 0, 0) };
    }
  }
}

struct Context {
  matcher: WindowsMatcher,
  escape: EscapeClaim,
  masks_start_menu: bool,
  stop: Arc<AtomicBool>,
  thread_id: u32,
  on_edge: Box<dyn Fn(HoldEdge)>,
}

thread_local! {
  /// The listener thread's state, read by the hook, which Windows calls on
  /// the thread that installed it.
  static CONTEXT: RefCell<Option<Context>> = const { RefCell::new(None) };
}

/// Starts listening for `key` on a thread of its own. `on_edge` runs on that
/// thread and must return quickly: Windows skips a hook that is slow.
/// `on_listening` says whether the hook is installed.
pub fn listen_for_hold_key(
  key: HoldKey,
  on_edge: impl Fn(HoldEdge) + Send + 'static,
  on_listening: impl Fn(bool) + Send + 'static,
) -> Result<HoldKeyListener, HoldKeyUnsupported> {
  let matcher = WindowsMatcher::new(key).ok_or(HoldKeyUnsupported)?;
  let stop = Arc::new(AtomicBool::new(false));
  let thread_id = Arc::new(AtomicU32::new(0));
  let escape = EscapeClaim::default();
  let (thread_stop, thread_id_out) = (Arc::clone(&stop), Arc::clone(&thread_id));
  let thread_escape = escape.clone();
  thread::Builder::new()
    .name("dictation-hold-key".to_string())
    .spawn(move || {
      // SAFETY: plain calls; `message` is a valid out pointer. The peek
      // creates this thread's message queue so a posted quit is not lost.
      let id = unsafe {
        let mut message = MSG::default();
        PeekMessageW(&raw mut message, ptr::null_mut(), 0, 0, PM_NOREMOVE);
        GetCurrentThreadId()
      };
      thread_id_out.store(id, Ordering::SeqCst);
      if thread_stop.load(Ordering::SeqCst) {
        return;
      }
      CONTEXT.with_borrow_mut(|context| {
        *context = Some(Context {
          matcher,
          escape: thread_escape,
          masks_start_menu: key == HoldKey::ControlWindows,
          stop: thread_stop,
          thread_id: id,
          on_edge: Box::new(on_edge),
        });
      });
      serve(&on_listening);
    })
    .map_err(|_spawn_failed| HoldKeyUnsupported)?;
  Ok(HoldKeyListener {
    stop,
    thread_id,
    escape,
  })
}

/// Installs the keyboard hook on this thread; null when Windows refuses.
fn install_hook() -> HHOOK {
  // SAFETY: `on_key` matches the hook signature; the module handle of this
  // process is valid for its life.
  unsafe {
    SetWindowsHookExW(
      WH_KEYBOARD_LL,
      Some(on_key),
      GetModuleHandleW(ptr::null()),
      0,
    )
  }
}

fn serve(on_listening: &dyn Fn(bool)) {
  let mut hook = install_hook();
  if hook.is_null() {
    on_listening(false);
    return;
  }
  // SAFETY: `on_foreground` matches the event hook signature; an
  // out-of-context hook calls it on this thread, from its message loop.
  let foreground = unsafe {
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
  // Without the event hook (null) the keyboard hook still listens; it is
  // only never installed again.
  // The hook hears only changes from now on: start from the modifiers
  // already down. Events that arrive meanwhile wait for the message loop
  // below, so none is lost.
  CONTEXT.with_borrow_mut(|context| {
    if let Some(context) = context.as_mut() {
      context.matcher.sync(modifier_down);
    }
  });
  on_listening(true);
  let mut message = MSG::default();
  // SAFETY: `message` is a valid out pointer; a null window reads this
  // thread's messages. GetMessageW returns 0 on WM_QUIT and -1 on error.
  while unsafe { GetMessageW(&raw mut message, ptr::null_mut(), 0, 0) } > 0 {
    match message.message {
      MASK_MESSAGE => press_mask_key(),
      REARM_MESSAGE => {
        hook = rearm(hook, on_listening);
      }
      _ => {}
    }
  }
  if !foreground.is_null() {
    // SAFETY: `foreground` was installed above and is removed once.
    unsafe { UnhookWinEvent(foreground) };
  }
  if !hook.is_null() {
    // SAFETY: `hook` is the one installed last and is removed once.
    unsafe { UnhookWindowsHookEx(hook) };
  }
}

/// Replaces `hook`, which Windows may have dropped without a word, with a
/// new one, then ends a hold whose release it missed. The new hook, null
/// when Windows refused it; the next app in front tries again.
fn rearm(hook: HHOOK, on_listening: &dyn Fn(bool)) -> HHOOK {
  if !hook.is_null() {
    // SAFETY: `hook` was installed on this thread and is removed once.
    unsafe { UnhookWindowsHookEx(hook) };
  }
  let new = install_hook();
  if hook.is_null() != new.is_null() {
    on_listening(!new.is_null());
  }
  let edge = CONTEXT.with_borrow_mut(|context| {
    let context = context.as_mut()?;
    let edge = context.matcher.recover(modifier_down)?;
    (!context.stop.load(Ordering::SeqCst)).then_some(edge)
  });
  if let Some(edge) = edge {
    CONTEXT.with_borrow(|context| {
      if let Some(context) = context.as_ref() {
        (context.on_edge)(edge);
      }
    });
  }
  new
}

/// Another app came to the front: the hook is installed again from the
/// message loop.
unsafe extern "system" fn on_foreground(
  _hook: HWINEVENTHOOK,
  _event: u32,
  _window: HWND,
  _object: i32,
  _child: i32,
  _thread: u32,
  _time: u32,
) {
  CONTEXT.with(|cell| {
    if let Ok(borrowed) = cell.try_borrow()
      && let Some(context) = borrowed.as_ref()
    {
      // SAFETY: posting to this thread's own queue.
      unsafe { PostThreadMessageW(context.thread_id, REARM_MESSAGE, 0, 0) };
    }
  });
}

/// Whether the physical key `code` is down now: the high bit of
/// `GetAsyncKeyState`.
fn modifier_down(code: u16) -> bool {
  // SAFETY: a plain query of one virtual key's state.
  unsafe { GetAsyncKeyState(i32::from(code)) < 0 }
}

/// Sample all buttons at both ends of a tap. The low bit (pressed since
/// the last read) is best effort: another process can consume it. The high
/// bit still catches a drag. The keyboard hook receives no wheel events.
pub fn mouse_pressed() -> bool {
  use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, VK_XBUTTON1, VK_XBUTTON2,
  };

  let mut pressed = false;
  for button in [VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, VK_XBUTTON1, VK_XBUTTON2] {
    // SAFETY: a plain query of one virtual button's state.
    let state = unsafe { GetAsyncKeyState(i32::from(button)) };
    pressed |= state < 0 || state & 1 != 0;
  }
  pressed
}

fn press_mask_key() {
  let input = |flags| INPUT {
    r#type: INPUT_KEYBOARD,
    Anonymous: INPUT_0 {
      ki: KEYBDINPUT {
        wVk: MASK_KEY,
        wScan: 0,
        dwFlags: flags,
        time: 0,
        dwExtraInfo: 0,
      },
    },
  };
  let inputs = [input(0), input(KEYEVENTF_KEYUP)];
  // SAFETY: `inputs` holds two initialized keyboard inputs of the size given.
  unsafe {
    SendInput(
      inputs.len() as u32,
      inputs.as_ptr(),
      size_of::<INPUT>() as i32,
    );
  }
}

/// Reads the key change, then passes it on unchanged unless it was a claimed
/// Escape.
unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
  if code == HC_ACTION as i32 {
    // SAFETY: for HC_ACTION, `lparam` points to the event's KBDLLHOOKSTRUCT.
    let event = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
    let down = match wparam as u32 {
      WM_KEYDOWN | WM_SYSKEYDOWN => Some(true),
      WM_KEYUP | WM_SYSKEYUP => Some(false),
      _ => None,
    };
    if let Some(down) = down
      && event.flags & LLKHF_INJECTED == 0
      && let Ok(vk_code) = u16::try_from(event.vkCode)
      && feed(vk_code, down) == Event::Swallow
    {
      // A nonzero result keeps the event from every app.
      return 1;
    }
  }
  // SAFETY: passes the event to the next hook, as every hook must.
  unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) }
}

fn feed(vk_code: u16, down: bool) -> Event {
  CONTEXT.with(|cell| {
    // A hook called again while the state is borrowed skips the event.
    let Ok(mut borrowed) = cell.try_borrow_mut() else {
      return Event::Pass;
    };
    let Some(context) = borrowed.as_mut() else {
      return Event::Pass;
    };
    let fed = context.matcher.feed(vk_code, down, context.escape.get());
    let Some(edge) = fed.edge else {
      return fed.event;
    };
    if context.stop.load(Ordering::SeqCst) {
      return Event::Pass;
    }
    if context.masks_start_menu && matches!(edge, HoldEdge::Down { .. }) {
      // SAFETY: posting to this thread's own queue.
      unsafe { PostThreadMessageW(context.thread_id, MASK_MESSAGE, 0, 0) };
    }
    (context.on_edge)(edge);
    fed.event
  })
}
