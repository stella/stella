//! Clipboard delivery for local apps. The engine serializes insertions,
//! but a timed-out run can outlive it. Only the owner of the current
//! clipboard generation may restore, even when two dictations have identical text.

use std::{
  sync::{Arc, Mutex, MutexGuard, OnceLock, TryLockError, mpsc},
  time::{Duration, Instant},
};

use crate::{
  dictation::InsertText,
  dictation_continuation::typed_text,
  dictation_format::{AppClass, Key, Stroke},
  dictation_trace::TypingReason,
};

// Enough for a 4K bitmap, while bounding the extra memory retained for an
// unread paste (the pasteboard may offer several encodings of one image).
const MAX_BYTES: usize = 32 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(3);
const SETTLE: Duration = Duration::from_millis(100);
// A provider can be asked only once. If another reader got there before
// the shortcut, later reads can hit the system cache invisibly. Allow a full
// second for the queued shortcut instead of treating that read as delivery.
const EARLY_GRACE: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ownership {
  Ours,
  Replaced,
  Unknown,
}

fn ownership(expected: isize, current: Option<isize>) -> Ownership {
  match current {
    None => Ownership::Unknown,
    Some(now) if now == expected => Ownership::Ours,
    Some(_) => Ownership::Replaced,
  }
}

#[derive(Debug, PartialEq, Eq)]
enum Next {
  Wait,
  Unread,
  Replaced,
  Continue,
}

fn next<T: Copy + Ord + std::ops::Add<Duration, Output = T>>(
  sent: T,
  read: Option<T>,
  now: T,
  owner: Ownership,
) -> Next {
  match owner {
    Ownership::Unknown => return Next::Wait,
    Ownership::Replaced => return Next::Replaced,
    Ownership::Ours => {}
  }
  match read {
    Some(at) if at <= sent && now >= sent + EARLY_GRACE => Next::Continue,
    Some(at) if at > sent && now >= at + SETTLE => Next::Continue,
    None if now >= sent + READ_TIMEOUT => Next::Unread,
    _ => Next::Wait,
  }
}

// The engine can finish after a read even when the board is unavailable.
// Restore independently checks ownership and the settle margin again.
fn foreground(status: Next, elapsed: Duration, read: bool) -> Next {
  match status {
    Next::Wait if elapsed < READ_TIMEOUT => Next::Wait,
    Next::Wait | Next::Unread if read => Next::Continue,
    Next::Wait | Next::Unread => Next::Unread,
    other => other,
  }
}

fn capture_guard(lock: &Mutex<()>) -> Option<MutexGuard<'_, ()>> {
  match lock.try_lock() {
    Ok(guard) => Some(guard),
    Err(TryLockError::WouldBlock) => None,
    // This mutex only limits concurrency. There is no shared data to repair.
    Err(TryLockError::Poisoned(error)) => {
      lock.clear_poison();
      Some(error.into_inner())
    }
  }
}

// Retry exactly once, and only across the transition made by our late
// restore. A copy before or during recapture must still stop publication.
fn recapture<S>(
  expected: isize,
  restored: Option<(isize, isize)>,
  capture: impl FnOnce() -> Option<(isize, S)>,
) -> Option<(isize, S)> {
  let (_, new) = restored.filter(|&(old, _)| old == expected)?;
  capture().filter(|(count, _)| *count == new)
}

#[derive(Clone)]
struct Pending<S, T = Instant> {
  count: isize,
  original: S,
  signal: Arc<OnceLock<T>>,
}

// A failed publication or a refusal before the shortcut must roll back
// without waiting for a read. Once sent, only this run's signal counts.
#[derive(Clone)]
struct Run<T = Instant> {
  signal: Arc<OnceLock<T>>,
  sent: Option<T>,
}

impl<T: Copy + Ord + std::ops::Add<Duration, Output = T>> Run<T> {
  // A partial write has already changed the clipboard generation. Only
  // advance this publication, preserving its original data and read.
  fn cleared<S>(&self, pending: Option<&mut Pending<S, T>>, count: isize) {
    if let Some(slot) = pending.filter(|p| Arc::ptr_eq(&p.signal, &self.signal)) {
      slot.count = count;
    }
  }

  fn status<S>(
    &self,
    pending: Option<&Pending<S, T>>,
    current: Option<isize>,
    now: T,
  ) -> Next {
    let Some(backup) = pending.filter(|p| Arc::ptr_eq(&p.signal, &self.signal)) else {
      return Next::Replaced;
    };
    let owner = ownership(backup.count, current);
    match self.sent {
      Some(sent) => next(sent, self.signal.get().copied(), now, owner),
      None => match owner {
        Ownership::Ours => Next::Continue,
        Ownership::Unknown => Next::Wait,
        Ownership::Replaced => Next::Replaced,
      },
    }
  }
}

const CAPTURE_LIMIT: Duration = Duration::from_secs(1);

// One channel per capture. Dropping the receiver irrevocably abandons a
// slow provider's result. The worker has no publication or restore handle.
fn receive_capture<T>(
  rx: mpsc::Receiver<T>,
  remaining: impl Fn() -> Duration,
) -> Option<T> {
  let value = rx.recv_timeout(remaining()).ok()?;
  (!remaining().is_zero()).then_some(value)
}

const RESTORE_BACKOFF: [u64; 4] = [50, 100, 200, 400];

#[derive(Debug, PartialEq, Eq)]
enum Attempt {
  Finished(crate::dictation_trace::ClipboardEnd),
  Retry,
  Wait,
}

fn retry_restore(
  used: usize,
  mut attempt: impl FnMut() -> Attempt,
  mut pause: impl FnMut(Duration),
) -> Attempt {
  for delay in RESTORE_BACKOFF.into_iter().skip(used) {
    match attempt() {
      Attempt::Retry => pause(Duration::from_millis(delay)),
      done => return done,
    }
  }
  attempt()
}

fn plan_delivery(preference: InsertText, class: AppClass) -> Result<(), TypingReason> {
  if preference == InsertText::Type {
    return Err(TypingReason::Preference);
  }
  if class == AppClass::Remote {
    return Err(TypingReason::Remote);
  }
  Ok(())
}

// Type instead only when no paste shortcut has been sent in this dictation.
#[cfg(any(dictation, test))]
fn replaced_fallback(first: bool, sent: bool) -> Option<TypingReason> {
  (first && !sent).then_some(TypingReason::ClipboardReplaced)
}

fn prepare<S: Clone>(
  preference: InsertText,
  class: AppClass,
  pending: Option<&Pending<S>>,
  count: impl Fn() -> Option<isize>,
  snapshot: impl FnOnce(isize, usize) -> Option<S>,
) -> Result<(isize, S), TypingReason> {
  plan_delivery(preference, class)?;
  let current = count().ok_or(TypingReason::SnapshotUnavailable)?;
  if let Some(previous) = pending.filter(|p| p.count == current) {
    return Ok((current, previous.original.clone()));
  }
  let original =
    snapshot(current, MAX_BYTES).ok_or(TypingReason::SnapshotUnavailable)?;
  if count() != Some(current) {
    return Err(TypingReason::SnapshotUnavailable);
  }
  Ok((current, original))
}

#[derive(Debug, PartialEq, Eq)]
enum Step<'a> {
  Paste(String),
  Press(&'a Stroke),
}

fn pastable(stroke: &Stroke) -> bool {
  matches!(
    stroke,
    Stroke::Text(_) | Stroke::Key(Key::Return) | Stroke::Shift(Key::Return)
  )
}

// Each Paste must finish before the iterator advances to a formatting key.
// Reuse the continuation's rendering of planned breaks and sanitized text.
fn steps(mut strokes: &[Stroke]) -> impl Iterator<Item = Step<'_>> {
  std::iter::from_fn(move || {
    let first = strokes.first()?;
    let run = strokes.iter().take_while(|stroke| pastable(stroke)).count();
    if run == 0 {
      strokes = &strokes[1..];
      Some(Step::Press(first))
    } else {
      let text = typed_text(&strokes[..run]);
      strokes = &strokes[run..];
      Some(Step::Paste(text))
    }
  })
}

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shortcut {
  Standard,
  ShiftInsert,
}

#[cfg(any(target_os = "windows", test))]
fn windows_shortcut(
  class: AppClass,
  identifier: Option<&str>,
) -> Result<Shortcut, TypingReason> {
  if class == AppClass::Remote {
    return Err(TypingReason::Remote);
  }
  if class != AppClass::Terminal {
    return Ok(Shortcut::Standard);
  }
  let app = identifier.unwrap_or_default().trim().to_ascii_lowercase();
  match app.as_str() {
    // learn.microsoft.com/windows/terminal/customize-settings/actions#paste
    // learn.microsoft.com/windows-server/administration/windows-console-changes
    "windowsterminal.exe"
    | "openconsole.exe"
    | "conhost.exe"
    | "cmd.exe"
    | "powershell.exe"
    | "pwsh.exe" => Ok(Shortcut::Standard),
    // Both editor and Windows terminal: code.visualstudio.com/docs/terminal/basics
    "code.exe" | "code - insiders.exe" | "vscodium.exe" => Ok(Shortcut::Standard),
    // PuTTY manual §3.1.1 and mintty.github.io/mintty.1.html (Copy & paste).
    "putty.exe" | "mintty.exe" => Ok(Shortcut::ShiftInsert),
    // github.com/Eugeny/tabby/blob/master/tabby-terminal/src/config.ts
    "tabby.exe" => Ok(Shortcut::ShiftInsert),
    // conemu.github.io/en/SettingsPaste.html
    name if name.starts_with("conemu") => Ok(Shortcut::ShiftInsert),
    // JetBrains intellij-community KeymapsTestCase lists Shift+Insert
    // for both $Paste and Terminal.Paste in the default keymap.
    "idea64.exe" | "pycharm64.exe" | "webstorm64.exe" | "goland64.exe"
    | "rider64.exe" | "clion64.exe" | "phpstorm64.exe" | "rubymine64.exe"
    | "datagrip64.exe" | "rustrover64.exe" | "studio64.exe" => {
      Ok(Shortcut::ShiftInsert)
    }
    // Zed binds both contexts: assets/keymaps/default-windows.json.
    "zed.exe" => Ok(Shortcut::ShiftInsert),
    // Both map the selection to the clipboard on Windows. See Alacritty
    // config-alacritty-bindings.html and alacritty/src/clipboard.rs, and
    // wezterm.org/config/default-keys.html and window/src/os/windows/window.rs.
    "alacritty.exe" | "wezterm.exe" | "wezterm-gui.exe" => Ok(Shortcut::ShiftInsert),
    // Hyper and Warp document Ctrl+Shift+V. Don't guess for other
    // terminals or editors without a confirmed binding in both contexts.
    _ => Err(TypingReason::UnknownShortcut),
  }
}

#[cfg(dictation)]
pub mod delivery {
  use std::thread;

  use pasteboard::{Snapshot, WriteError};
  #[cfg(target_os = "macos")]
  use stella_desktop_macos::pasteboard;
  #[cfg(target_os = "windows")]
  use stella_desktop_macos::windows_pasteboard as pasteboard;
  use tauri::AppHandle;

  use super::*;
  use crate::{
    clipboard,
    dictation::Failure,
    dictation_focus::{self, FocusTarget, Insertion},
    dictation_input,
    dictation_pacing::Pacing,
    dictation_trace::{ClipboardEnd, Method},
  };

  const POLL: Duration = Duration::from_millis(15);
  // clipboard-rs polls twice a second. Allow three turns for a fresh copy.
  const HISTORY_WAIT: Duration = Duration::from_millis(1500);

  // Only generation numbers survive a successful restore.
  static LAST_RESTORE: Mutex<Option<(isize, isize)>> = Mutex::new(None);
  static PENDING: Mutex<Option<Pending<Arc<Snapshot>>>> = Mutex::new(None);

  fn pending() -> std::sync::MutexGuard<'static, Option<Pending<Arc<Snapshot>>>> {
    PENDING.lock().unwrap_or_else(|error| error.into_inner())
  }

  /// Materialize a pending shortcut before the provider exits. Its
  /// in-memory backup dies with the process.
  pub fn quit() {
    let last = pending().take();
    if let Some(last) = last
      && !pasteboard::materialize(last.count)
    {
      tracing::debug!("pending dictation clipboard unavailable at exit");
    }
    #[cfg(target_os = "windows")]
    if !pasteboard::quit() {
      tracing::warn!("dictation clipboard owner could not close");
    }
  }

  // Serialise late restoration with the engine, just as the main loop
  // does on macOS. Neither the HWND callback nor the UI waits on this lock.
  #[cfg(target_os = "windows")]
  fn on_board<T>(
    app: &AppHandle,
    work: impl FnOnce(&AppHandle) -> T,
  ) -> Result<T, Failure> {
    static BOARD: Mutex<()> = Mutex::new(());
    let _turn = BOARD.lock().map_err(|_poisoned| Failure::PasteReplaced)?;
    Ok(work(app))
  }

  // Only the engine or late-read worker waits. Never time out a queued
  // mutation: it could still run after its caller had moved on or typed.
  #[cfg(target_os = "macos")]
  fn on_board<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce(&AppHandle) -> T + Send + 'static,
  ) -> Result<T, Failure> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let handle = app.clone();
    app
      .run_on_main_thread(move || {
        crate::logging::best_effort(
          tx.send(work(&handle)),
          "dictation paste waiter exited",
        );
      })
      .map_err(|_dispatch| Failure::FocusUnconfirmed)?;
    rx.recv().map_err(|_closed| Failure::FocusUnconfirmed)
  }

  fn guard(app: &AppHandle, focus: Option<&FocusTarget>) -> Result<(), Failure> {
    if !dictation_input::wait_for_released_modifiers() {
      return Err(Failure::ShortcutHeld);
    }
    #[cfg(target_os = "macos")]
    if !stella_desktop_macos::accessibility_trusted() {
      return Err(Failure::Accessibility);
    }
    let now = dictation_focus::current(app);
    if dictation_focus::in_password_field(now.as_ref()) {
      return Err(Failure::PasswordField);
    }
    match dictation_focus::insertion(focus, now.as_ref()) {
      Insertion::Allowed => Ok(()),
      Insertion::FocusMoved => Err(Failure::FocusChanged),
      Insertion::FocusUnconfirmed => Err(Failure::FocusUnconfirmed),
    }
  }

  fn written(result: &Result<isize, WriteError>) -> Option<isize> {
    match result {
      Ok(count) | Err(WriteError::Cleared(count)) => Some(*count),
      Err(WriteError::Replaced | WriteError::Preparation) => None,
      #[cfg(target_os = "windows")]
      Err(WriteError::Busy) => None,
    }
  }

  fn restore_once(app: &AppHandle, run: &Run) -> Attempt {
    let signal = &run.signal;
    let backup = pending().clone();
    let status =
      run.status(backup.as_ref(), pasteboard::change_count(), Instant::now());
    let Some(backup) = backup.filter(|p| Arc::ptr_eq(&p.signal, signal)) else {
      return Attempt::Finished(ClipboardEnd::Replaced);
    };
    let result = match status {
      Next::Wait | Next::Unread => return Attempt::Wait,
      Next::Replaced => Attempt::Finished(ClipboardEnd::Replaced),
      Next::Continue => clipboard::with_dictation_write(app, backup.count, || {
        let restored = pasteboard::restore(backup.count, &backup.original);
        let count = written(&restored);
        let outcome = match restored {
          Ok(new) => {
            *LAST_RESTORE.lock().unwrap_or_else(|e| e.into_inner()) =
              Some((backup.count, new));
            Attempt::Finished(ClipboardEnd::Restored)
          }
          Err(WriteError::Replaced) => Attempt::Finished(ClipboardEnd::Replaced),
          Err(WriteError::Cleared(new_count)) => {
            run.cleared(pending().as_mut(), new_count);
            Attempt::Retry
          }
          Err(WriteError::Preparation) => Attempt::Retry,
          #[cfg(target_os = "windows")]
          Err(WriteError::Busy) => Attempt::Retry,
        };
        (outcome, count)
      })
      .unwrap_or(Attempt::Retry),
    };
    if matches!(result, Attempt::Finished(_)) {
      drop(pending().take_if(|p| Arc::ptr_eq(&p.signal, signal)));
    }
    result
  }

  impl Run {
    fn poll(&self) -> Next {
      let backup = pending().clone();
      self.status(backup.as_ref(), pasteboard::change_count(), Instant::now())
    }

    fn restore(self, app: &AppHandle) -> ClipboardEnd {
      self.restore_after_wait(app, 0)
    }

    fn restore_after_wait(self, app: &AppHandle, mut attempts: usize) -> ClipboardEnd {
      let outcome = retry_restore(
        attempts,
        || {
          let run = self.clone();
          let result =
            on_board(app, move |app| restore_once(app, &run)).unwrap_or(Attempt::Retry);
          attempts += 1;
          result
        },
        thread::sleep,
      );
      match outcome {
        Attempt::Finished(end) => end,
        Attempt::Wait if attempts <= RESTORE_BACKOFF.len() => {
          self.wait_late(app.clone(), attempts);
          ClipboardEnd::Left
        }
        Attempt::Retry | Attempt::Wait => {
          tracing::warn!(
            attempts,
            "dictation clipboard restore failed, backup retained"
          );
          ClipboardEnd::RestoreFailed
        }
      }
    }

    fn wait_late(self, app: AppHandle, attempts: usize) {
      tauri::async_runtime::spawn(async move {
        while matches!(self.poll(), Next::Wait | Next::Unread) {
          tokio::time::sleep(Duration::from_millis(250)).await;
        }
        tauri::async_runtime::spawn_blocking(move || {
          let clipboard = self.restore_after_wait(&app, attempts);
          tracing::info!(?clipboard, "dictation late paste ended");
        });
      });
    }
  }

  fn capture(class: AppClass) -> Result<(isize, Arc<Snapshot>), TypingReason> {
    // At most one OS read may outlive its deadline. Never queue another
    // worker behind a hung owner, or hold the board lock while waiting.
    static CAPTURING: Mutex<()> = Mutex::new(());
    let deadline = Instant::now() + CAPTURE_LIMIT;
    let (tx, rx) = mpsc::sync_channel(1);
    thread::Builder::new()
      .name("dictation-snapshot".into())
      .spawn(move || {
        let Some(_capture) = capture_guard(&CAPTURING) else {
          return;
        };
        if Instant::now() >= deadline {
          return;
        }
        let backup = pending().clone();
        let result = prepare(
          InsertText::Paste,
          class,
          backup.as_ref(),
          pasteboard::change_count,
          |count, cap| pasteboard::snapshot(count, cap, deadline).map(Arc::new),
        );
        // The receiver goes away on timeout. No late result can be consumed
        // by the next dictation.
        drop(tx.send(result));
      })
      .map_err(|_spawn| TypingReason::SnapshotUnavailable)?;
    receive_capture(rx, || deadline.saturating_duration_since(Instant::now()))
      .unwrap_or(Err(TypingReason::SnapshotUnavailable))
  }

  fn publish(
    app: &AppHandle,
    expected: isize,
    backup: &Arc<Snapshot>,
    text: &Arc<String>,
    signal: &Arc<OnceLock<Instant>>,
  ) -> Result<Option<Result<isize, WriteError>>, Failure> {
    let started = Instant::now();
    loop {
      let text = text.clone();
      let signal = signal.clone();
      let original = backup.clone();
      let attempt = on_board(app, move |app| {
        clipboard::with_dictation_write(app, expected, || {
          #[cfg(target_os = "macos")]
          let result = pasteboard::publish(expected, &text, signal.clone());
          #[cfg(target_os = "windows")]
          let result = pasteboard::publish(expected, &text, signal.clone(), &original);
          let count = written(&result);
          if let Some(count) = count {
            *pending() = Some(Pending {
              count,
              original,
              signal,
            });
          }
          (result, count)
        })
      })?;
      if attempt.is_some() || started.elapsed() >= HISTORY_WAIT {
        return Ok(attempt);
      }
      thread::sleep(POLL);
    }
  }

  pub fn send(
    app: &AppHandle,
    focus: Option<&FocusTarget>,
    class: AppClass,
    preference: InsertText,
    strokes: &[Stroke],
    method: &mut Method,
  ) -> Result<(), Failure> {
    if !strokes.iter().any(pastable) {
      return Err(Failure::NothingHeard);
    }
    let type_instead = |reason, method: &mut Method, remaining: &[Stroke]| {
      *method = Method::Typed(reason);
      dictation_input::send(remaining, Pacing::of(class))
        .map_err(|_post| Failure::Accessibility)
    };
    if let Err(reason) = plan_delivery(preference, class) {
      return type_instead(reason, method, strokes);
    }
    #[cfg(target_os = "windows")]
    let shortcut = match windows_shortcut(
      class,
      focus.and_then(|target| target.identifier.as_deref()),
    ) {
      Ok(shortcut) => shortcut,
      Err(reason) => return type_instead(reason, method, strokes),
    };
    let prepared = capture(class);
    guard(app, focus)?;
    let (mut expected, mut backup) = match prepared {
      Ok(pair) => pair,
      Err(reason) => return type_instead(reason, method, strokes),
    };
    let mut owned: Option<Run> = None;
    let mut read = None;
    let mut early_read = false;
    let mut remaining = strokes;
    let result = (|| {
      for step in steps(strokes) {
        let text = match step {
          Step::Press(key) => {
            guard(app, focus)?;
            dictation_input::send(std::slice::from_ref(key), Pacing::Local)
              .map_err(|_post| Failure::Accessibility)?;
            remaining = &remaining[1..];
            continue;
          }
          Step::Paste(text) => text,
        };
        let first = owned.is_none();
        let signal = Arc::new(OnceLock::new());
        let mut fallback = |reason, owned: Option<Run>| {
          if let Some(run) = owned {
            run.restore(app);
          }
          guard(app, focus)?;
          type_instead(reason, method, remaining)
        };
        let text = Arc::new(text);
        let mut attempt = publish(app, expected, &backup, &text, &signal)?;
        if matches!(attempt, Some(Err(WriteError::Replaced))) {
          let restored = *LAST_RESTORE.lock().unwrap_or_else(|e| e.into_inner());
          if let Some((count, original)) =
            recapture(expected, restored, || capture(class).ok())
          {
            expected = count;
            backup = original;
            guard(app, focus)?;
            attempt = publish(app, expected, &backup, &text, &signal)?;
          }
        }
        let Some(published) = attempt else {
          return fallback(TypingReason::HistoryBusy, owned.take());
        };
        if written(&published).is_some() {
          owned = Some(Run {
            signal: signal.clone(),
            sent: None,
          });
        }
        expected = match published {
          Ok(count) => count,
          Err(WriteError::Replaced) => {
            if let Some(reason) = replaced_fallback(first, false) {
              return fallback(reason, owned.take());
            }
            return Err(Failure::PasteReplaced);
          }
          Err(WriteError::Preparation | WriteError::Cleared(_)) => {
            return fallback(TypingReason::Preparation, owned.take());
          }
          #[cfg(target_os = "windows")]
          Err(WriteError::Busy) => {
            return fallback(TypingReason::ClipboardBusy, owned.take());
          }
        };
        let start = Instant::now();
        let sent = loop {
          guard(app, focus)?;
          let posted = on_board(app, move |_| {
            match ownership(expected, pasteboard::change_count()) {
              Ownership::Unknown => return Ok(None),
              Ownership::Replaced => return Err(Failure::PasteReplaced),
              Ownership::Ours => {}
            }
            #[cfg(target_os = "macos")]
            pasteboard::press_paste().map_err(|_post| Failure::Accessibility)?;
            #[cfg(target_os = "windows")]
            if !dictation_input::paste(shortcut) {
              return Err(Failure::Accessibility);
            }
            Ok(Some(Instant::now()))
          })?;
          match posted {
            Ok(Some(at)) => break at,
            Ok(None) if start.elapsed() < READ_TIMEOUT => thread::sleep(POLL),
            Ok(None) => {
              return fallback(TypingReason::SnapshotUnavailable, owned.take());
            }
            // SendInput inserted zero events. A higher-integrity destination
            // can refuse Unicode input too, which the typing path reports.
            #[cfg(target_os = "windows")]
            Err(Failure::Accessibility) => {
              return fallback(TypingReason::ShortcutBlocked, owned.take());
            }
            Err(Failure::PasteReplaced) => {
              if let Some(reason) = replaced_fallback(first, false) {
                return fallback(reason, owned.take());
              }
              return Err(Failure::PasteReplaced);
            }
            Err(failure) => return Err(failure),
          }
        };
        remaining = &remaining[remaining.iter().take_while(|s| pastable(s)).count()..];
        let run = Run {
          signal,
          sent: Some(sent),
        };
        owned = Some(run.clone());
        *method = Method::Pasted {
          read,
          early_read,
          clipboard: ClipboardEnd::Left,
        };
        loop {
          match foreground(run.poll(), sent.elapsed(), run.signal.get().is_some()) {
            Next::Wait => thread::sleep(POLL),
            Next::Replaced => return Err(Failure::PasteReplaced),
            Next::Unread => {
              owned = None;
              run.wait_late(app.clone(), 0);
              #[cfg(target_os = "windows")]
              if shortcut == Shortcut::ShiftInsert {
                return Err(Failure::PasteUnreadInsert);
              }
              return Err(Failure::PasteUnread);
            }
            Next::Continue => break,
          }
        }
        if let Some(&at) = run.signal.get() {
          if at <= sent {
            early_read = true;
          } else {
            read = read.max(Some(at - sent));
          }
        }
      }
      Ok(())
    })();
    if let Some(run) = owned {
      let clipboard = run.restore(app);
      if matches!(method, Method::Pasted { .. }) {
        *method = Method::Pasted {
          read,
          early_read,
          clipboard,
        };
      }
    }
    result
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_format::{Segment, plan};

  #[test]
  fn read_with_unknown_ownership_finishes_without_authorizing_restore() {
    let sent = Duration::ZERO;
    for read in [sent, sent + READ_TIMEOUT] {
      let status = next(sent, Some(read), sent + READ_TIMEOUT, Ownership::Unknown);
      assert_eq!(status, Next::Wait);
      assert_eq!(foreground(status, READ_TIMEOUT, true), Next::Continue);
    }
    assert_eq!(foreground(Next::Wait, SETTLE, true), Next::Wait);
    assert_eq!(foreground(Next::Wait, READ_TIMEOUT, false), Next::Unread);
    assert_eq!(
      foreground(Next::Replaced, READ_TIMEOUT, true),
      Next::Replaced
    );
  }

  #[test]
  fn late_restore_allows_one_recapture_but_never_adopts_an_external_copy() {
    let restored = Some((7, 8));
    let capture = || Some((8, "original"));
    assert_eq!(recapture(7, restored, capture), capture());
    assert_eq!(recapture(7, restored, || Some((9, "external"))), None);
    assert_eq!(recapture(7, restored, || None::<(isize, ())>), None);
    for transition in [None, Some((6, 8))] {
      assert_eq!(recapture::<()>(7, transition, || panic!("external")), None);
    }
  }

  #[test]
  fn capture_lock_recovers_after_a_worker_panics() {
    let lock = Mutex::new(());
    assert!(
      std::panic::catch_unwind(|| {
        let _guard = capture_guard(&lock).unwrap();
        panic!("provider failed");
      })
      .is_err()
    );
    assert!(lock.is_poisoned());
    let guard = capture_guard(&lock).unwrap();
    assert!(!lock.is_poisoned());
    assert!(capture_guard(&lock).is_none());
    drop(guard);
    assert!(capture_guard(&lock).is_some());
  }

  #[test]
  fn unavailable_generation_never_authorizes_restore_even_after_timeout() {
    let sent = Duration::ZERO;
    let late = sent + READ_TIMEOUT;
    let run = Run {
      signal: Arc::default(),
      sent: Some(sent),
    };
    let backup = Pending {
      count: 7,
      original: "original",
      signal: run.signal.clone(),
    };
    assert_eq!(run.status(Some(&backup), None, late), Next::Wait);
    assert_eq!(run.status(Some(&backup), Some(7), late), Next::Unread);
    run.signal.set(late).unwrap();
    assert_eq!(run.status(Some(&backup), Some(7), late), Next::Wait);
    let now = late + SETTLE;
    assert_eq!(run.status(Some(&backup), None, now), Next::Wait);
    assert_eq!(run.status(Some(&backup), Some(7), now), Next::Continue);
    let other = Run {
      signal: Arc::default(),
      sent: Some(sent),
    };
    assert_eq!(other.status(Some(&backup), Some(7), now), Next::Replaced);
    let rollback = Run {
      signal: backup.signal.clone(),
      sent: None,
    };
    assert_eq!(rollback.status(Some(&backup), None, now), Next::Wait);
    assert_eq!(rollback.status(Some(&backup), Some(8), now), Next::Replaced);
  }

  #[test]
  fn abandoned_capture_cannot_deliver_into_another_turn() {
    let (late, rx) = mpsc::sync_channel(1);
    assert!(receive_capture(rx, || Duration::ZERO).is_none());
    let (current, rx) = mpsc::sync_channel(1);
    assert!(late.send(1).is_err());
    current.send(2).unwrap();
    assert_eq!(receive_capture(rx, || CAPTURE_LIMIT), Some(2));
    let (tx, rx) = mpsc::sync_channel(1);
    tx.send(3).unwrap();
    let remaining = std::cell::Cell::new(CAPTURE_LIMIT);
    assert_eq!(
      receive_capture(rx, || remaining.replace(Duration::ZERO)),
      None
    );
  }

  #[test]
  fn a_failed_restore_retains_the_original_and_rechecks_ownership() {
    let now = Duration::ZERO;
    let run = Run {
      signal: Arc::default(),
      sent: Some(now),
    };
    run.signal.set(now).unwrap();
    let mut backup = Pending {
      count: 7,
      original: "original",
      signal: run.signal.clone(),
    };
    let settled = now + EARLY_GRACE;
    run.cleared(Some(&mut backup), 8);
    assert_eq!(backup.original, "original");
    assert_eq!(run.status(Some(&backup), Some(8), settled), Next::Continue);
    assert_eq!(run.status(Some(&backup), Some(9), settled), Next::Replaced);
    backup.signal = Arc::default();
    run.cleared(Some(&mut backup), 10);
    assert_eq!(backup.count, 8);
  }

  #[test]
  fn restore_retries_are_bounded_even_across_a_wait() {
    use crate::dictation_trace::ClipboardEnd;
    let mut calls = 0;
    let mut pauses = Vec::new();
    assert_eq!(
      retry_restore(
        0,
        || {
          calls += 1;
          Attempt::Retry
        },
        |d| pauses.push(d.as_millis())
      ),
      Attempt::Retry
    );
    assert_eq!(calls, 5);
    assert_eq!(pauses, [50, 100, 200, 400]);
    assert_eq!(
      retry_restore(0, || Attempt::Wait, |_| panic!("no write")),
      Attempt::Wait
    );
    let mut outcomes =
      [Attempt::Retry, Attempt::Finished(ClipboardEnd::Restored)].into_iter();
    assert_eq!(
      retry_restore(
        3,
        || outcomes.next().unwrap(),
        |d| assert_eq!(d, Duration::from_millis(400))
      ),
      Attempt::Finished(ClipboardEnd::Restored)
    );
  }

  #[test]
  fn windows_shortcuts_match_the_windows_host_and_its_terminal() {
    for (shortcut, hosts) in [
      (
        Shortcut::Standard,
        &[
          "WindowsTerminal.exe",
          "OpenConsole.exe",
          "conhost.exe",
          "cmd.exe",
          "powershell.exe",
          "pwsh.exe",
          "Code.exe",
          "Code - Insiders.exe",
          "VSCodium.exe",
        ][..],
      ),
      (
        Shortcut::ShiftInsert,
        &[
          "PuTTY.exe",
          "mintty.exe",
          "Tabby.exe",
          "ConEmu64.exe",
          "Alacritty.exe",
          "wezterm.exe",
          "wezterm-gui.exe",
          "zed.exe",
          "idea64.exe",
          "pycharm64.exe",
          "webstorm64.exe",
          "goland64.exe",
          "rider64.exe",
          "clion64.exe",
          "phpstorm64.exe",
          "rubymine64.exe",
          "datagrip64.exe",
          "rustrover64.exe",
          "studio64.exe",
        ][..],
      ),
    ] {
      for &host in hosts {
        let class = AppClass::of(Some(host));
        assert_eq!(class, AppClass::Terminal, "{host}");
        assert_eq!(windows_shortcut(class, Some(host)), Ok(shortcut), "{host}");
      }
    }
    for host in [
      "warp.exe",
      "hyper.exe",
      "cursor.exe",
      "UnlistedTerminal.exe",
    ] {
      assert_eq!(
        windows_shortcut(AppClass::of(Some(host)), Some(host)),
        Err(TypingReason::UnknownShortcut)
      );
    }
    assert_eq!(
      windows_shortcut(AppClass::Other, Some("unlisted.exe")),
      Ok(Shortcut::Standard)
    );
    assert_eq!(
      windows_shortcut(AppClass::Remote, Some("mstsc.exe")),
      Err(TypingReason::Remote)
    );
  }

  #[test]
  fn read_after_command_settles_before_the_next_key_or_restore() {
    let sent = Duration::ZERO;
    let read = sent + Duration::from_millis(30);
    assert_eq!(next(sent, None, sent, Ownership::Ours), Next::Wait);
    assert_eq!(next(sent, Some(read), read, Ownership::Ours), Next::Wait);
    assert_eq!(
      next(sent, Some(read), read + SETTLE, Ownership::Ours),
      Next::Continue
    );
    assert_eq!(
      next(sent, Some(read), read + SETTLE, Ownership::Replaced),
      Next::Replaced
    );
  }

  #[test]
  fn early_reader_does_not_authorize_an_immediate_restore() {
    let early = Duration::ZERO;
    let sent = early + Duration::from_secs(2);
    for read in [early, sent] {
      assert_eq!(
        next(sent, Some(read), sent + SETTLE, Ownership::Ours),
        Next::Wait
      );
      assert_eq!(
        next(sent, Some(read), sent + EARLY_GRACE, Ownership::Ours),
        Next::Continue
      );
    }
  }

  #[test]
  fn unread_stays_available_until_a_late_read_or_a_new_copy() {
    let sent = Duration::ZERO;
    let late = sent + READ_TIMEOUT * 10;
    for now in [sent + READ_TIMEOUT, late] {
      assert_eq!(next(sent, None, now, Ownership::Ours), Next::Unread);
      assert_eq!(next(sent, None, now, Ownership::Replaced), Next::Replaced);
    }
    assert_eq!(next(sent, Some(late), late, Ownership::Ours), Next::Wait);
    assert_eq!(
      next(sent, Some(late), late + SETTLE, Ownership::Ours),
      Next::Continue
    );
  }

  #[test]
  fn a_second_dictation_inherits_only_the_still_owned_backup() {
    let pending = Pending {
      count: 6,
      original: "original",
      signal: Arc::default(),
    };
    for (count, expected) in [(6, "original"), (7, "new copy")] {
      let backup = prepare(
        InsertText::Paste,
        AppClass::Rich,
        Some(&pending),
        || Some(count),
        |_, _| {
          assert_ne!(count, pending.count, "never request our own promised data");
          Some("new copy")
        },
      );
      assert_eq!(backup, Ok((count, expected)));
    }
  }

  #[test]
  fn decision_follows_preference_and_app_class() {
    for class in [
      AppClass::Chat,
      AppClass::Rich,
      AppClass::Terminal,
      AppClass::Other,
    ] {
      assert_eq!(plan_delivery(InsertText::Paste, class), Ok(()));
      assert_eq!(
        plan_delivery(InsertText::Type, class),
        Err(TypingReason::Preference)
      );
    }
    assert_eq!(
      plan_delivery(InsertText::Paste, AppClass::Remote),
      Err(TypingReason::Remote)
    );
    assert_eq!(
      plan_delivery(InsertText::Type, AppClass::Remote),
      Err(TypingReason::Preference)
    );
  }

  #[test]
  fn type_preference_never_opens_the_clipboard() {
    let pending = Pending {
      count: 6,
      original: "original",
      signal: Arc::default(),
    };
    for class in [
      AppClass::Chat,
      AppClass::Rich,
      AppClass::Terminal,
      AppClass::Other,
      AppClass::Remote,
    ] {
      let backup = prepare(
        InsertText::Type,
        class,
        Some(&pending),
        || panic!("type preference must never read clipboard count"),
        |_, _| panic!("type preference must never snapshot clipboard"),
      );
      assert_eq!(backup, Err(TypingReason::Preference));
    }
  }

  #[test]
  fn remote_never_captures_and_an_incomplete_snapshot_types() {
    assert_eq!(
      prepare::<()>(
        InsertText::Paste,
        AppClass::Remote,
        None,
        || panic!("remote count"),
        |_, _| panic!("remote snapshot")
      ),
      Err(TypingReason::Remote)
    );
    for (bytes, after) in [(MAX_BYTES + 1, 1), (12, 2)] {
      let board = std::cell::Cell::new(1);
      let backup = prepare(
        InsertText::Paste,
        AppClass::Chat,
        None,
        || Some(board.get()),
        |_, cap| {
          board.set(after);
          (bytes <= cap).then_some(())
        },
      );
      assert_eq!(backup, Err(TypingReason::SnapshotUnavailable));
    }
  }

  fn text(value: &str, bold: bool) -> Segment {
    Segment::Text {
      text: value.into(),
      bold,
    }
  }

  #[test]
  fn planned_breaks_are_pasted_and_never_reach_a_terminal_as_newlines() {
    let segments = [
      text("one", false),
      Segment::LineBreak,
      text("two", false),
      Segment::ParagraphBreak,
      text("three", false),
    ];
    for (class, expected) in [
      (AppClass::Chat, "one\ntwo\n\nthree "),
      (AppClass::Rich, "one\ntwo\nthree "),
      (AppClass::Terminal, "one two three "),
    ] {
      let strokes = plan(&segments, class);
      assert_eq!(
        steps(&strokes).collect::<Vec<_>>(),
        [Step::Paste(expected.into())]
      );
    }
  }

  #[test]
  fn clipboard_replacement_falls_back_to_typing_only_before_any_shortcut() {
    for (first, sent, expected) in [
      (true, false, Some(TypingReason::ClipboardReplaced)),
      (true, true, None),
      (false, false, None),
      (false, true, None),
    ] {
      assert_eq!(
        replaced_fallback(first, sent),
        expected,
        "first={first}, sent={sent}"
      );
    }
  }

  #[test]
  fn continuation_and_bold_keys_separate_whole_runs() {
    let mut strokes = vec![Stroke::Key(Key::Backspace)];
    strokes.extend(plan(
      &[text("a", false), text("b", true), text("c", false)],
      AppClass::Rich,
    ));
    assert_eq!(
      steps(&strokes).collect::<Vec<_>>(),
      [
        Step::Press(&Stroke::Key(Key::Backspace)),
        Step::Paste("a".into()),
        Step::Press(&Stroke::Command(Key::B)),
        Step::Paste("b".into()),
        Step::Press(&Stroke::Command(Key::B)),
        Step::Paste("c ".into()),
      ]
    );
  }
}
