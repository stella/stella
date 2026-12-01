//! Ported from screenpipe's crates/screenpipe-a11y/src/tree/windows.rs at commit 892199f7 (MIT, see NOTICE).
//! Approach informed by screenpipe (MIT).

use std::{
  collections::HashMap,
  sync::{LazyLock, Mutex, mpsc},
  time::{Duration, Instant},
};

use windows::Win32::{
  Foundation::HWND,
  System::{
    Com::{
      CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
      CoUninitialize,
    },
    Variant::VARIANT,
  },
  UI::Accessibility::{
    CUIAutomation8, IUIAutomation2, IUIAutomationValuePattern, TreeScope_Descendants,
    UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_E_TIMEOUT,
    UIA_ValuePatternId,
  },
};

use crate::{browser_page::wide_page_host, windows_window::FocusedWindowTitle};

const READ_BUDGET_MS: u32 = 150;
const READ_BUDGET: Duration = Duration::from_millis(READ_BUDGET_MS as u64);
const BACKOFF: Duration = Duration::from_secs(60);

struct Request {
  caption: FocusedWindowTitle,
  deadline: Instant,
  result: mpsc::SyncSender<Result<Option<String>, windows::core::HRESULT>>,
}

#[derive(Default)]
struct Timeouts {
  count: u8,
  last: Option<Instant>,
}

static TIMEOUTS: LazyLock<Mutex<HashMap<u32, Timeouts>>> =
  LazyLock::new(|| Mutex::new(HashMap::new()));
static WORKER: LazyLock<Option<mpsc::SyncSender<Request>>> = LazyLock::new(|| {
  let (sender, receiver) = mpsc::sync_channel(1);
  std::thread::Builder::new()
    .name("activity-browser-uia".to_owned())
    .spawn(move || worker(receiver))
    .ok()?;
  Some(sender)
});

pub(crate) fn read(caption: &FocusedWindowTitle) -> Option<String> {
  let now = Instant::now();
  let deadline = now + READ_BUDGET;
  let pid = caption.process_id;
  {
    let mut timeouts = TIMEOUTS.lock().ok()?;
    timeouts.retain(|_, entry| entry.last.is_some_and(|last| now - last < BACKOFF));
    if timeouts.get(&pid).is_some_and(|entry| entry.count >= 2) {
      return None;
    }
  }

  let (result, receiver) = mpsc::sync_channel(1);
  if let Err(error) = WORKER.as_ref()?.try_send(Request {
    caption: caption.clone(),
    deadline,
    result,
  }) {
    if matches!(error, mpsc::TrySendError::Full(_)) {
      timed_out(pid);
    }
    return None;
  }
  match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
    Ok(Err(code)) if code.0 as u32 == UIA_E_TIMEOUT => {
      timed_out(pid);
      None
    }
    Ok(result) => {
      TIMEOUTS.lock().ok()?.remove(&pid);
      result
        .ok()
        .flatten()
        .filter(|_| Instant::now() < deadline && caption.still_current())
    }
    Err(mpsc::RecvTimeoutError::Timeout) => {
      timed_out(pid);
      None
    }
    Err(mpsc::RecvTimeoutError::Disconnected) => None,
  }
}

fn timed_out(pid: u32) {
  if let Ok(mut timeouts) = TIMEOUTS.lock() {
    let entry = timeouts.entry(pid).or_default();
    entry.count = entry.count.saturating_add(1);
    entry.last = Some(Instant::now());
  }
}

fn worker(receiver: mpsc::Receiver<Request>) {
  // SAFETY: This thread owns the COM apartment and all interfaces it creates.
  if unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_err() {
    return;
  }
  run_in_apartment(receiver);
  // SAFETY: Balances successful initialization after dropping all COM objects.
  unsafe { CoUninitialize() };
}

fn run_in_apartment(receiver: mpsc::Receiver<Request>) {
  // SAFETY: The thread is in a live apartment and owns the client it creates.
  let Ok(automation): windows::core::Result<IUIAutomation2> =
    (unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) })
  else {
    return;
  };
  // SAFETY: These calls configure our own live client with millisecond budgets.
  let configured = unsafe {
    automation
      .SetConnectionTimeout(READ_BUDGET_MS)
      .and_then(|()| automation.SetTransactionTimeout(READ_BUDGET_MS))
  };
  if configured.is_err() {
    return;
  }

  for request in receiver {
    let host = loaded_page_host(&automation, &request).map_err(|error| error.code());
    // The caller may have already stopped waiting.
    drop(request.result.send(host));
  }
}

fn loaded_page_host(
  automation: &IUIAutomation2,
  request: &Request,
) -> windows::core::Result<Option<String>> {
  if Instant::now() >= request.deadline || !request.caption.still_current() {
    return Ok(None);
  }
  // SAFETY: The client is used on its owning thread. The HWND comes from a
  // checked foreground caption and is validated by Windows on lookup.
  let window =
    unsafe { automation.ElementFromHandle(HWND(request.caption.window as _)) }?;
  // SAFETY: The property value is a live integer VARIANT, as UIA expects for
  // the control type. This is a single provider search, with no tree walking
  // or reading properties of other controls.
  let document_type = unsafe {
    automation.CreatePropertyCondition(
      UIA_ControlTypePropertyId,
      &VARIANT::from(UIA_DocumentControlTypeId.0),
    )
  }?;
  // SAFETY: The window and condition are live interfaces in this apartment.
  let document = unsafe { window.FindFirst(TreeScope_Descendants, &document_type) }?;
  if Instant::now() >= request.deadline || !request.caption.still_current() {
    return Ok(None);
  }
  // SAFETY: ValuePattern is requested only on the Document control. UIA
  // rejects the request when that control does not expose the pattern.
  let value: IUIAutomationValuePattern =
    unsafe { document.GetCurrentPatternAs(UIA_ValuePatternId) }?;
  if Instant::now() >= request.deadline || !request.caption.still_current() {
    return Ok(None);
  }
  // SAFETY: The pattern is live and returns an owned BSTR.
  let url = unsafe { value.CurrentValue() }?;
  if Instant::now() >= request.deadline || !request.caption.still_current() {
    return Ok(None);
  }
  Ok(wide_page_host(&url))
}
