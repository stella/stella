//! Ported from screenpipe's crates/screenpipe-a11y/src/tree/windows.rs at commit 892199f7 (MIT, see NOTICE).
//! Approach informed by screenpipe (MIT).
//!
//! The one UI Automation worker for Activity's browser reads: the loaded
//! page's host and the labels of the browser window's own controls.

use std::{
  collections::{HashMap, VecDeque},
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
    CUIAutomation8, IUIAutomation2, IUIAutomationElement, IUIAutomationValuePattern,
    TreeScope_Descendants, UIA_ButtonControlTypeId, UIA_CONTROLTYPE_ID,
    UIA_ControlTypePropertyId, UIA_DataGridControlTypeId, UIA_DocumentControlTypeId,
    UIA_E_TIMEOUT, UIA_EditControlTypeId, UIA_ImageControlTypeId,
    UIA_ListControlTypeId, UIA_NamePropertyId, UIA_SplitButtonControlTypeId,
    UIA_TabItemControlTypeId, UIA_TableControlTypeId, UIA_TextControlTypeId,
    UIA_TreeControlTypeId, UIA_ValuePatternId,
  },
};

use crate::{browser_page::wide_page_host, windows_window::FocusedWindowTitle};

const READ_BUDGET_MS: u32 = 150;
const READ_BUDGET: Duration = Duration::from_millis(READ_BUDGET_MS as u64);
const BACKOFF: Duration = Duration::from_secs(60);
/// Bounds on the walk through a browser window's own controls, as on macOS.
const CHROME_MAX_DEPTH: usize = 10;
const CHROME_MAX_ELEMENTS: usize = 200;
const CHROME_MAX_LABELS: usize = 64;
/// Controls whose name is the browser's own wording. A tab item names its
/// page and an edit control's value is what was typed; an edit control's
/// name is its label ("Address and search bar").
const CHROME_LABELLED_CONTROLS: &[UIA_CONTROLTYPE_ID] = &[
  UIA_ButtonControlTypeId,
  UIA_SplitButtonControlTypeId,
  UIA_TextControlTypeId,
  UIA_ImageControlTypeId,
  UIA_EditControlTypeId,
];
/// Subtrees that hold the page, its tabs or the person's own lists
/// (bookmarks, history): never walked.
const CHROME_SKIPPED_CONTROLS: &[UIA_CONTROLTYPE_ID] = &[
  UIA_DocumentControlTypeId,
  UIA_TabItemControlTypeId,
  UIA_ListControlTypeId,
  UIA_TreeControlTypeId,
  UIA_TableControlTypeId,
  UIA_DataGridControlTypeId,
];

/// What the worker reads from a browser window.
#[derive(Clone, Copy)]
enum Job {
  /// The host of the loaded page.
  PageHost,
  /// The labels of the window's own controls.
  ChromeLabels,
}

enum Answer {
  PageHost(Option<String>),
  ChromeLabels(Vec<String>),
}

struct Request {
  caption: FocusedWindowTitle,
  deadline: Instant,
  job: Job,
  result: mpsc::SyncSender<Result<Answer, windows::core::HRESULT>>,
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

/// The host of the page the browser window shows, within the read budget.
pub(crate) fn read(caption: &FocusedWindowTitle) -> Option<String> {
  match ask(caption, Job::PageHost)? {
    Answer::PageHost(host) => host,
    Answer::ChromeLabels(_) => None,
  }
}

/// The labels of the browser window's own controls, within the read budget:
/// `None` when the window did not answer in time or the read failed.
pub(crate) fn chrome_labels(caption: &FocusedWindowTitle) -> Option<Vec<String>> {
  match ask(caption, Job::ChromeLabels)? {
    Answer::ChromeLabels(labels) => Some(labels),
    Answer::PageHost(_) => None,
  }
}

fn ask(caption: &FocusedWindowTitle, job: Job) -> Option<Answer> {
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
    job,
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
    let answer = match request.job {
      Job::PageHost => loaded_page_host(&automation, &request).map(Answer::PageHost),
      Job::ChromeLabels => {
        window_chrome_labels(&automation, &request).map(Answer::ChromeLabels)
      }
    }
    .map_err(|error| error.code());
    // The caller may have already stopped waiting.
    drop(request.result.send(answer));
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

/// The labels of a browser window's own controls, walked breadth first
/// through the control view within fixed depth, element, label and time
/// bounds. Each step fetches the control type and name in one cached call.
fn window_chrome_labels(
  automation: &IUIAutomation2,
  request: &Request,
) -> windows::core::Result<Vec<String>> {
  let mut labels = Vec::new();
  if Instant::now() >= request.deadline || !request.caption.still_current() {
    return Ok(labels);
  }
  // SAFETY: The client is used on its owning thread. The HWND comes from a
  // checked foreground caption and is validated by Windows on lookup.
  let window =
    unsafe { automation.ElementFromHandle(HWND(request.caption.window as _)) }?;
  // SAFETY: These calls create and configure our own live interfaces in this
  // apartment.
  let (walker, cache) = unsafe {
    let cache = automation.CreateCacheRequest()?;
    cache.AddProperty(UIA_ControlTypePropertyId)?;
    cache.AddProperty(UIA_NamePropertyId)?;
    (automation.ControlViewWalker()?, cache)
  };
  let mut queue: VecDeque<(IUIAutomationElement, usize)> =
    VecDeque::from([(window, 0)]);
  let mut walked = 1;
  while let Some((element, depth)) = queue.pop_front() {
    if depth >= CHROME_MAX_DEPTH {
      continue;
    }
    // SAFETY: The walker, element and cache request are live interfaces in
    // this apartment. An element without children answers with an error.
    let mut next = unsafe { walker.GetFirstChildElementBuildCache(&element, &cache) };
    while let Ok(child) = next {
      if walked >= CHROME_MAX_ELEMENTS
        || labels.len() >= CHROME_MAX_LABELS
        || Instant::now() >= request.deadline
      {
        return Ok(labels);
      }
      walked += 1;
      // SAFETY: Both properties were requested in the cache this element was
      // built with; the name is an owned BSTR.
      let control = unsafe { child.CachedControlType() }?;
      if CHROME_LABELLED_CONTROLS.contains(&control) {
        // SAFETY: As above.
        let name = String::from_utf16_lossy(&unsafe { child.CachedName() }?);
        if !name.trim().is_empty() {
          labels.push(name);
        }
      }
      // SAFETY: As for the first child.
      next = unsafe { walker.GetNextSiblingElementBuildCache(&child, &cache) };
      if !CHROME_SKIPPED_CONTROLS.contains(&control) {
        queue.push_back((child, depth + 1));
      }
    }
    if let Err(error) = next
      && error.code().0 as u32 == UIA_E_TIMEOUT
    {
      return Err(error);
    }
  }
  Ok(labels)
}
