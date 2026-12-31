//! Clipboard delivery for local apps. The engine serializes insertions,
//! but a timed-out run can outlive it. Only the owner of the current
//! clipboard generation may restore, even when two dictations have identical text.

use std::{
  sync::{Arc, Mutex, MutexGuard, OnceLock, TryLockError, mpsc},
  time::{Duration, Instant},
};

use crate::{
  dictation::{Failure, InsertText},
  dictation_continuation::typed_text,
  dictation_format::{AppClass, Key, Stroke},
  dictation_trace::TypingReason,
};

// Enough for a 4K bitmap, while bounding the extra memory retained for an
// unread paste (the pasteboard may offer several encodings of one image).
const MAX_BYTES: usize = 32 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(3);
const SETTLE: Duration = Duration::from_millis(100);
// Hold the pasted text on the clipboard for at least 3 s after the shortcut
// before restoring the user's copy in the background. An app that reads later
// than 3 s after the shortcut can still see the restored copy.
const RESTORE_HOLD: Duration = Duration::from_secs(3);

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

// Foreground progression after the shortcut. A read before the shortcut never
// counts as the app's read; a read at or after the shortcut timestamp (taken
// before checking the signal in `send_paste`) counts. With several runs, a
// clipboard manager that reads right after the shortcut looks like the app.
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
    Some(at) if at >= sent && now >= at + SETTLE => Next::Continue,
    None if now >= sent + READ_TIMEOUT => Next::Unread,
    _ => Next::Wait,
  }
}

// Background restore readiness: never restore before `RESTORE_HOLD` after the
// shortcut, and for a post-shortcut read also wait `SETTLE` after the read.
fn restore_next<T: Copy + Ord + std::ops::Add<Duration, Output = T>>(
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
    None => Next::Unread,
    Some(at) if now >= sent + RESTORE_HOLD && (at < sent || now >= at + SETTLE) => {
      Next::Continue
    }
    Some(_) => Next::Wait,
  }
}

#[derive(Debug, PartialEq, Eq)]
enum QuitRestore<E> {
  Restored,
  Replaced,
  Cleared(isize, E),
  Failed(E),
}

fn quit_restore<S, E>(
  slot: &mut Option<Pending<S>>,
  restore: impl FnOnce(isize, &S) -> QuitRestore<E>,
) -> Option<QuitRestore<E>> {
  let mut last = slot.take()?;
  let outcome = restore(last.count, &last.original);
  match outcome {
    QuitRestore::Cleared(new_count, _) => {
      last.count = new_count;
      *slot = Some(last);
    }
    QuitRestore::Failed(_) => {
      *slot = Some(last);
    }
    QuitRestore::Restored | QuitRestore::Replaced => {}
  }
  Some(outcome)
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

  fn restore_status<S>(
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
      Some(sent) => restore_next(sent, self.signal.get().copied(), now, owner),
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

enum PublishOutcome {
  Published,
  Replaced,
  Fallback(TypingReason),
}

enum PasteOutcome {
  Sent,
  Replaced,
  Fallback(TypingReason),
  Failed(Failure),
}

enum RunOutcome {
  Continued,
  Unread,
  Replaced { read: bool },
}

enum UnreadReplaceOutcome {
  AlreadyRead,
  Replaced,
  BoardReplaced { read: bool },
  Failed(TypingReason),
}

enum RestPublishOutcome {
  Published,
  BoardReplaced,
  Failed,
}

fn retry_place_rest(
  mut attempt: impl FnMut() -> Result<RestPublishOutcome, Failure>,
  mut pause: impl FnMut(Duration),
) -> Result<RestPublishOutcome, Failure> {
  for delay in RESTORE_BACKOFF {
    match attempt()? {
      RestPublishOutcome::Failed => pause(Duration::from_millis(delay)),
      done => return Ok(done),
    }
  }
  attempt()
}

trait DeliveryOps {
  fn guard(&mut self) -> Result<(), Failure>;
  fn press_key(&mut self, key: &Stroke) -> Result<(), Failure>;
  fn type_strokes(
    &mut self,
    strokes: &[Stroke],
    reason: TypingReason,
  ) -> Result<(), Failure>;
  fn publish(&mut self, text: &str) -> Result<PublishOutcome, Failure>;
  fn send_paste(&mut self, has_later_text: bool) -> Result<PasteOutcome, Failure>;
  fn wait_run(&mut self, has_later_text: bool) -> RunOutcome;
  fn replace_unread(
    &mut self,
    rest_text: &str,
  ) -> Result<UnreadReplaceOutcome, Failure>;
  fn place_rest_on_clipboard(
    &mut self,
    rest_text: &str,
  ) -> Result<RestPublishOutcome, Failure>;
  fn restore_owned(&mut self);
  fn rollback_unread(&mut self);
  fn leave_unread(&mut self);
  fn mark_paste_replaced_refused(&mut self);
  fn unread_failure(&self) -> Failure;
}

/// Single recovery path whenever remaining strokes cannot be typed now:
/// 1. Nothing pasted yet -> restore owned board (if ours) and return `err`.
/// 2. Password field -> restore owned board (if ours), keep nothing in memory, return `err`.
/// 3. Else, board still ours & rest has pastable text -> put rest on clipboard before restoring user's copy.
/// 4. Else (foreign copy or clipboard unavailable) -> mark for temporary memory copy & return `PasteReplaced`.
fn recover_untypable_rest(
  err: Failure,
  any_pasted: bool,
  board_ours: bool,
  rest_strokes: &[Stroke],
  ops: &mut impl DeliveryOps,
) -> Result<(), Failure> {
  if !any_pasted {
    if board_ours {
      ops.restore_owned();
    }
    return Err(err);
  }
  if err == Failure::PasswordField {
    if board_ours {
      ops.restore_owned();
    }
    return Err(err);
  }
  if !rest_strokes.iter().any(pastable) {
    return Err(if board_ours {
      err
    } else {
      Failure::PasteReplaced
    });
  }
  if board_ours {
    let rest_text = typed_text(rest_strokes);
    if let Ok(RestPublishOutcome::Published) = ops.place_rest_on_clipboard(&rest_text) {
      ops.leave_unread();
      return Err(ops.unread_failure());
    }
    ops.restore_owned();
  }
  ops.mark_paste_replaced_refused();
  Err(Failure::PasteReplaced)
}

fn type_or_recover(
  strokes: &[Stroke],
  reason: TypingReason,
  any_pasted: bool,
  board_ours: bool,
  ops: &mut impl DeliveryOps,
) -> Result<(), Failure> {
  if let Err(err) = ops.guard() {
    return recover_untypable_rest(err, any_pasted, board_ours, strokes, ops);
  }
  if board_ours {
    ops.restore_owned();
  }
  if let Err(err) = ops.type_strokes(strokes, reason) {
    // Keep the real typing failure (e.g. Accessibility), never turning it into
    // PasteReplaced; still mark for temporary memory copy unless PasswordField.
    if err != Failure::PasswordField && strokes.iter().any(pastable) {
      ops.mark_paste_replaced_refused();
    }
    return Err(err);
  }
  Ok(())
}

/// Core multi-run paste state machine. Guarantees every word not yet inserted
/// is either on the clipboard, typed, or marked for temporary in-memory retype
/// (except on a password field), and never inserted twice.
fn deliver_runs(strokes: &[Stroke], ops: &mut impl DeliveryOps) -> Result<(), Failure> {
  let mut remaining = strokes;
  let mut any_pasted = false;
  for step in steps(strokes) {
    let text = match step {
      Step::Press(key) => {
        if let Err(err) = ops.guard() {
          return recover_untypable_rest(err, any_pasted, true, remaining, ops);
        }
        if let Err(err) = ops.press_key(key) {
          return recover_untypable_rest(err, any_pasted, true, remaining, ops);
        }
        remaining = &remaining[1..];
        continue;
      }
      Step::Paste(text) => text,
    };
    let run_len = remaining.iter().take_while(|s| pastable(s)).count();
    let run_and_rest = remaining;
    let after_run = &remaining[run_len..];
    let has_later_text = after_run.iter().any(pastable);

    match ops.publish(&text) {
      Ok(PublishOutcome::Published) => {}
      Ok(PublishOutcome::Replaced) => {
        return type_or_recover(
          run_and_rest,
          TypingReason::ClipboardReplaced,
          any_pasted,
          false,
          ops,
        );
      }
      Ok(PublishOutcome::Fallback(reason)) => {
        return type_or_recover(run_and_rest, reason, any_pasted, true, ops);
      }
      Err(err) => {
        return recover_untypable_rest(err, any_pasted, false, run_and_rest, ops);
      }
    }

    match ops.send_paste(has_later_text) {
      Ok(PasteOutcome::Sent) => {
        any_pasted = true;
      }
      Ok(PasteOutcome::Replaced) => {
        return type_or_recover(
          run_and_rest,
          TypingReason::ClipboardReplaced,
          any_pasted,
          false,
          ops,
        );
      }
      Ok(PasteOutcome::Fallback(reason)) => {
        return type_or_recover(run_and_rest, reason, any_pasted, true, ops);
      }
      Ok(PasteOutcome::Failed(err)) => {
        return recover_untypable_rest(err, any_pasted, true, run_and_rest, ops);
      }
      Err(err) => {
        return recover_untypable_rest(err, any_pasted, false, run_and_rest, ops);
      }
    }

    remaining = after_run;
    match ops.wait_run(has_later_text) {
      RunOutcome::Continued => {}
      RunOutcome::Replaced { read } => {
        if read && !has_later_text {
          continue;
        }
        let to_type = if read { after_run } else { run_and_rest };
        if to_type.iter().any(pastable) {
          type_or_recover(
            to_type,
            TypingReason::ClipboardReplaced,
            any_pasted,
            false,
            ops,
          )?;
        }
        return Err(Failure::PasteReplaced);
      }
      RunOutcome::Unread => {
        if !has_later_text {
          ops.leave_unread();
          return Err(ops.unread_failure());
        }
        let rest_text = typed_text(run_and_rest);
        match ops.replace_unread(&rest_text) {
          Ok(UnreadReplaceOutcome::AlreadyRead) => {}
          Ok(UnreadReplaceOutcome::Replaced) => {
            ops.leave_unread();
            return Err(ops.unread_failure());
          }
          Ok(UnreadReplaceOutcome::BoardReplaced { read }) => {
            let to_type = if read { after_run } else { run_and_rest };
            if to_type.iter().any(pastable) {
              type_or_recover(
                to_type,
                TypingReason::ClipboardReplaced,
                any_pasted,
                false,
                ops,
              )?;
            }
            return Err(Failure::PasteReplaced);
          }
          Ok(UnreadReplaceOutcome::Failed(reason)) => {
            ops.rollback_unread();
            return type_or_recover(run_and_rest, reason, any_pasted, false, ops);
          }
          Err(err) => {
            return recover_untypable_rest(err, any_pasted, false, run_and_rest, ops);
          }
        }
      }
    }
  }
  Ok(())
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

  #[cfg(target_os = "windows")]
  static BOARD: Mutex<()> = Mutex::new(());

  /// Restores the user's original clipboard whenever a held or unread
  /// dictation item is still owned, without closing the Windows owner window.
  /// Repeatable and safe if an installer launch fails and the app resumes.
  pub fn restore_pending() {
    #[cfg(target_os = "windows")]
    let _turn = BOARD.lock().unwrap_or_else(|error| error.into_inner());
    let outcome =
      quit_restore(&mut pending(), |count, original| match pasteboard::restore(
        count, original,
      ) {
        Ok(_) => QuitRestore::Restored,
        Err(WriteError::Replaced) => QuitRestore::Replaced,
        Err(WriteError::Cleared(new_count)) => {
          QuitRestore::Cleared(new_count, WriteError::Cleared(new_count))
        }
        Err(error) => QuitRestore::Failed(error),
      });
    match outcome {
      None => {}
      Some(QuitRestore::Restored) => {
        tracing::debug!("restored dictation clipboard at exit")
      }
      Some(QuitRestore::Replaced) => {
        tracing::debug!("dictation clipboard already replaced at exit");
      }
      Some(QuitRestore::Cleared(_, error) | QuitRestore::Failed(error)) => {
        tracing::debug!(?error, "dictation clipboard restore unavailable at exit");
      }
    }
  }

  /// Restores any pending dictation clipboard and closes the Windows owner
  /// window. Call only on paths where the process certainly ends.
  pub fn quit() {
    restore_pending();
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
      Err(WriteError::Busy | WriteError::AlreadyRead) => None,
    }
  }

  fn restore_once(app: &AppHandle, run: &Run) -> Attempt {
    let signal = &run.signal;
    let backup = pending().clone();
    let status =
      run.restore_status(backup.as_ref(), pasteboard::change_count(), Instant::now());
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
          Err(WriteError::Busy | WriteError::AlreadyRead) => Attempt::Retry,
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

    fn restore_poll(&self) -> Next {
      let backup = pending().clone();
      self.restore_status(backup.as_ref(), pasteboard::change_count(), Instant::now())
    }

    fn restore(self, app: &AppHandle) -> ClipboardEnd {
      self.restore_after_wait(app, 0)
    }

    fn restore_immediate(mut self, app: &AppHandle) -> ClipboardEnd {
      self.sent = None;
      self.restore(app)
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
        while matches!(self.restore_poll(), Next::Wait | Next::Unread) {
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

  enum AtomicUnreadPublish {
    HistoryBusy,
    AlreadyRead,
    Written(Result<isize, WriteError>),
  }

  fn publish_if_unread_once(
    app: &AppHandle,
    expected: isize,
    backup: &Arc<Snapshot>,
    text: &Arc<String>,
    new_signal: &Arc<OnceLock<Instant>>,
    previous_signal: &Arc<OnceLock<Instant>>,
  ) -> Result<AtomicUnreadPublish, Failure> {
    let text = text.clone();
    let signal = new_signal.clone();
    let previous = previous_signal.clone();
    let original = backup.clone();
    on_board(app, move |app| {
      #[cfg(target_os = "macos")]
      if previous.get().is_some() {
        return AtomicUnreadPublish::AlreadyRead;
      }
      let attempt = clipboard::with_dictation_write(app, expected, || {
        #[cfg(target_os = "macos")]
        let result = pasteboard::publish(expected, &text, signal.clone());
        #[cfg(target_os = "windows")]
        let result = pasteboard::publish_if_unread(
          expected,
          &text,
          signal.clone(),
          &previous,
          &original,
        );
        let count = written(&result);
        if let Some(count) = count {
          *pending() = Some(Pending {
            count,
            original,
            signal,
          });
        }
        (result, count)
      });
      match attempt {
        None => AtomicUnreadPublish::HistoryBusy,
        #[cfg(target_os = "windows")]
        Some(Err(WriteError::AlreadyRead)) => AtomicUnreadPublish::AlreadyRead,
        Some(result) => AtomicUnreadPublish::Written(result),
      }
    })
  }

  struct RealOps<'a> {
    app: &'a AppHandle,
    focus: Option<&'a FocusTarget>,
    class: AppClass,
    #[cfg(target_os = "windows")]
    shortcut: Shortcut,
    expected: isize,
    backup: Arc<Snapshot>,
    owned: Option<Run>,
    current_signal: Option<Arc<OnceLock<Instant>>>,
    sent_already_read: bool,
    read: Option<Duration>,
    early_read: bool,
    method: &'a mut Method,
    paste_replaced_refused: &'a mut bool,
  }

  impl RealOps<'_> {
    fn record_read(&mut self, sent: Instant, signal: &OnceLock<Instant>) {
      if self.sent_already_read {
        self.early_read = true;
      } else if let Some(&at) = signal.get() {
        self.read = self.read.max(Some(at.saturating_duration_since(sent)));
      }
    }
  }

  impl DeliveryOps for RealOps<'_> {
    fn guard(&mut self) -> Result<(), Failure> {
      guard(self.app, self.focus)
    }

    fn press_key(&mut self, key: &Stroke) -> Result<(), Failure> {
      dictation_input::send(std::slice::from_ref(key), Pacing::Local)
        .map_err(|_post| Failure::Accessibility)
    }

    fn type_strokes(
      &mut self,
      strokes: &[Stroke],
      reason: TypingReason,
    ) -> Result<(), Failure> {
      if !matches!(self.method, Method::Pasted { .. }) {
        *self.method = Method::Typed(reason);
      }
      dictation_input::send(strokes, Pacing::of(self.class))
        .map_err(|_post| Failure::Accessibility)
    }

    fn publish(&mut self, text: &str) -> Result<PublishOutcome, Failure> {
      let signal = Arc::new(OnceLock::new());
      let text = Arc::new(text.to_owned());
      let mut attempt = publish(self.app, self.expected, &self.backup, &text, &signal)?;
      if matches!(attempt, Some(Err(WriteError::Replaced))) {
        let restored = *LAST_RESTORE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((count, original)) =
          recapture(self.expected, restored, || capture(self.class).ok())
        {
          self.expected = count;
          self.backup = original;
          guard(self.app, self.focus)?;
          attempt = publish(self.app, self.expected, &self.backup, &text, &signal)?;
        }
      }
      let Some(published) = attempt else {
        return Ok(PublishOutcome::Fallback(TypingReason::HistoryBusy));
      };
      if written(&published).is_some() {
        self.owned = Some(Run {
          signal: signal.clone(),
          sent: None,
        });
      }
      match published {
        Ok(count) => {
          self.expected = count;
          self.current_signal = Some(signal);
          Ok(PublishOutcome::Published)
        }
        Err(WriteError::Replaced) => {
          self.owned = None;
          Ok(PublishOutcome::Replaced)
        }
        Err(WriteError::Preparation | WriteError::Cleared(_)) => {
          Ok(PublishOutcome::Fallback(TypingReason::Preparation))
        }
        #[cfg(target_os = "windows")]
        Err(WriteError::Busy | WriteError::AlreadyRead) => {
          Ok(PublishOutcome::Fallback(TypingReason::ClipboardBusy))
        }
      }
    }

    fn send_paste(&mut self, has_later_text: bool) -> Result<PasteOutcome, Failure> {
      let expected = self.expected;
      let signal = self.current_signal.clone().unwrap_or_default();
      #[cfg(target_os = "windows")]
      let shortcut = self.shortcut;
      enum PostAttempt {
        Unknown,
        EarlyRead,
        Posted { sent: Instant, already_read: bool },
      }
      let start = Instant::now();
      let (sent, already_read) = loop {
        if let Err(err) = guard(self.app, self.focus) {
          return Ok(PasteOutcome::Failed(err));
        }
        let check_signal = signal.clone();
        let posted = on_board(self.app, move |_| {
          match ownership(expected, pasteboard::change_count()) {
            Ownership::Unknown => return Ok(PostAttempt::Unknown),
            Ownership::Replaced => return Err(Failure::PasteReplaced),
            Ownership::Ours => {}
          }
          #[cfg(target_os = "macos")]
          let (already_read, sent) = (check_signal.get().is_some(), Instant::now());
          #[cfg(target_os = "windows")]
          let (already_read, sent) = pasteboard::check_read_and_stamp(&check_signal);
          if has_later_text && already_read {
            return Ok(PostAttempt::EarlyRead);
          }
          #[cfg(target_os = "macos")]
          pasteboard::press_paste().map_err(|_post| Failure::Accessibility)?;
          #[cfg(target_os = "windows")]
          if !dictation_input::paste(shortcut) {
            return Err(Failure::Accessibility);
          }
          Ok(PostAttempt::Posted { sent, already_read })
        })?;
        match posted {
          Ok(PostAttempt::Posted { sent, already_read }) => break (sent, already_read),
          Ok(PostAttempt::EarlyRead) => {
            return Ok(PasteOutcome::Fallback(TypingReason::EarlyRead));
          }
          Ok(PostAttempt::Unknown) if start.elapsed() < READ_TIMEOUT => {
            thread::sleep(POLL);
          }
          Ok(PostAttempt::Unknown) => {
            return Ok(PasteOutcome::Fallback(TypingReason::SnapshotUnavailable));
          }
          // SendInput inserted zero events. A higher-integrity destination
          // can refuse Unicode input too, which the typing path reports.
          #[cfg(target_os = "windows")]
          Err(Failure::Accessibility) => {
            return Ok(PasteOutcome::Fallback(TypingReason::ShortcutBlocked));
          }
          Err(Failure::PasteReplaced) => {
            self.owned = None;
            return Ok(PasteOutcome::Replaced);
          }
          Err(failure) => return Ok(PasteOutcome::Failed(failure)),
        }
      };
      let signal = self.current_signal.take().unwrap_or(signal);
      self.sent_already_read = already_read;
      self.owned = Some(Run {
        signal,
        sent: Some(sent),
      });
      *self.method = Method::Pasted {
        read: self.read,
        early_read: self.early_read,
        clipboard: ClipboardEnd::Left,
      };
      Ok(PasteOutcome::Sent)
    }

    fn wait_run(&mut self, has_later_text: bool) -> RunOutcome {
      let Some(run) = self.owned.clone() else {
        return RunOutcome::Replaced { read: false };
      };
      let Some(sent) = run.sent else {
        return RunOutcome::Replaced { read: false };
      };
      loop {
        if !has_later_text && self.sent_already_read {
          self.record_read(sent, &run.signal);
          return RunOutcome::Continued;
        }
        let read_at_or_after_sent =
          !self.sent_already_read && run.signal.get().is_some_and(|&at| at >= sent);
        match foreground(run.poll(), sent.elapsed(), read_at_or_after_sent) {
          Next::Wait => thread::sleep(POLL),
          Next::Replaced => {
            let read = run.signal.get().is_some();
            self.record_read(sent, &run.signal);
            self.owned = None;
            *self.method = Method::Pasted {
              read: self.read,
              early_read: self.early_read,
              clipboard: ClipboardEnd::Replaced,
            };
            return RunOutcome::Replaced { read };
          }
          Next::Unread => return RunOutcome::Unread,
          Next::Continue => {
            self.record_read(sent, &run.signal);
            return RunOutcome::Continued;
          }
        }
      }
    }

    fn replace_unread(
      &mut self,
      rest_text: &str,
    ) -> Result<UnreadReplaceOutcome, Failure> {
      let Some(prev_run) = self.owned.clone() else {
        return Ok(UnreadReplaceOutcome::BoardReplaced { read: false });
      };
      let text = Arc::new(rest_text.to_owned());
      let started = Instant::now();
      let mut retries = 0usize;
      loop {
        let new_signal = Arc::new(OnceLock::new());
        match publish_if_unread_once(
          self.app,
          self.expected,
          &self.backup,
          &text,
          &new_signal,
          &prev_run.signal,
        )? {
          AtomicUnreadPublish::AlreadyRead => {
            if let Some(sent) = prev_run.sent {
              self.record_read(sent, &prev_run.signal);
            }
            return Ok(UnreadReplaceOutcome::AlreadyRead);
          }
          AtomicUnreadPublish::Written(Ok(new_count)) => {
            self.expected = new_count;
            self.owned = Some(Run {
              signal: new_signal,
              sent: Some(Instant::now()),
            });
            return Ok(UnreadReplaceOutcome::Replaced);
          }
          AtomicUnreadPublish::Written(Err(WriteError::Replaced)) => {
            let read = prev_run.signal.get().is_some();
            if let Some(sent) = prev_run.sent {
              self.record_read(sent, &prev_run.signal);
            }
            self.owned = None;
            *self.method = Method::Pasted {
              read: self.read,
              early_read: self.early_read,
              clipboard: ClipboardEnd::Replaced,
            };
            return Ok(UnreadReplaceOutcome::BoardReplaced { read });
          }
          AtomicUnreadPublish::HistoryBusy => {
            if started.elapsed() >= HISTORY_WAIT {
              return Ok(UnreadReplaceOutcome::Failed(TypingReason::HistoryBusy));
            }
            thread::sleep(POLL);
          }
          AtomicUnreadPublish::Written(Err(error)) => {
            if let WriteError::Cleared(new_count) = error {
              self.expected = new_count;
              self.owned = Some(Run {
                signal: new_signal,
                sent: None,
              });
            }
            let reason = match error {
              #[cfg(target_os = "windows")]
              WriteError::Busy => TypingReason::ClipboardBusy,
              _ => TypingReason::Preparation,
            };
            let Some(&delay) = RESTORE_BACKOFF.get(retries) else {
              return Ok(UnreadReplaceOutcome::Failed(reason));
            };
            retries += 1;
            thread::sleep(Duration::from_millis(delay));
          }
        }
      }
    }

    fn place_rest_on_clipboard(
      &mut self,
      rest_text: &str,
    ) -> Result<RestPublishOutcome, Failure> {
      let text = Arc::new(rest_text.to_owned());
      retry_place_rest(
        || {
          let new_signal = Arc::new(OnceLock::new());
          let Some(published) =
            publish(self.app, self.expected, &self.backup, &text, &new_signal)?
          else {
            return Ok(RestPublishOutcome::Failed);
          };
          match published {
            Ok(new_count) => {
              self.expected = new_count;
              self.owned = Some(Run {
                signal: new_signal,
                sent: Some(Instant::now()),
              });
              Ok(RestPublishOutcome::Published)
            }
            Err(WriteError::Replaced) => {
              self.owned = None;
              *self.method = Method::Pasted {
                read: self.read,
                early_read: self.early_read,
                clipboard: ClipboardEnd::Replaced,
              };
              Ok(RestPublishOutcome::BoardReplaced)
            }
            Err(error) => {
              if let WriteError::Cleared(new_count) = error {
                self.expected = new_count;
                self.owned = Some(Run {
                  signal: new_signal,
                  sent: None,
                });
              }
              Ok(RestPublishOutcome::Failed)
            }
          }
        },
        thread::sleep,
      )
    }

    fn restore_owned(&mut self) {
      if let Some(run) = self.owned.take() {
        let clipboard = run.restore_immediate(self.app);
        if matches!(self.method, Method::Pasted { .. }) {
          *self.method = Method::Pasted {
            read: self.read,
            early_read: self.early_read,
            clipboard,
          };
        }
      }
    }

    fn rollback_unread(&mut self) {
      if let Some(run) = self.owned.take() {
        run.restore_immediate(self.app);
      }
    }

    fn leave_unread(&mut self) {
      if let Some(run) = self.owned.take() {
        run.wait_late(self.app.clone(), 0);
      }
    }

    fn mark_paste_replaced_refused(&mut self) {
      *self.paste_replaced_refused = true;
    }

    fn unread_failure(&self) -> Failure {
      #[cfg(target_os = "windows")]
      if self.shortcut == Shortcut::ShiftInsert {
        return Failure::PasteUnreadInsert;
      }
      Failure::PasteUnread
    }
  }

  pub fn send(
    app: &AppHandle,
    focus: Option<&FocusTarget>,
    class: AppClass,
    preference: InsertText,
    strokes: &[Stroke],
    method: &mut Method,
    paste_replaced_refused: &mut bool,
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
    let (expected, backup) = match prepared {
      Ok(pair) => pair,
      Err(reason) => return type_instead(reason, method, strokes),
    };
    let mut ops = RealOps {
      app,
      focus,
      class,
      #[cfg(target_os = "windows")]
      shortcut,
      expected,
      backup,
      owned: None,
      current_signal: None,
      sent_already_read: false,
      read: None,
      early_read: false,
      method,
      paste_replaced_refused,
    };
    let result = deliver_runs(strokes, &mut ops);
    let RealOps {
      owned,
      read,
      early_read,
      method,
      ..
    } = ops;
    if let Some(run) = owned {
      if result.is_ok() && run.sent.is_some() {
        run.wait_late(app.clone(), 0);
        if matches!(method, Method::Pasted { .. }) {
          *method = Method::Pasted {
            read,
            early_read,
            clipboard: ClipboardEnd::Left,
          };
        }
      } else {
        let clipboard = run.restore_immediate(app);
        if matches!(method, Method::Pasted { .. }) {
          *method = Method::Pasted {
            read,
            early_read,
            clipboard,
          };
        }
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
    let settled = now + RESTORE_HOLD;
    run.cleared(Some(&mut backup), 8);
    assert_eq!(backup.original, "original");
    assert_eq!(
      run.restore_status(Some(&backup), Some(8), settled),
      Next::Continue
    );
    assert_eq!(
      run.restore_status(Some(&backup), Some(9), settled),
      Next::Replaced
    );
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
  fn early_reader_never_counts_as_app_read_and_holds_for_three_seconds() {
    let early = Duration::ZERO;
    let sent = early + Duration::from_secs(2);
    // Read before the check (`at < sent`) never counts as the app's read in `next()`.
    assert_eq!(
      next(sent, Some(early), sent + SETTLE, Ownership::Ours),
      Next::Wait
    );
    assert_eq!(
      next(sent, Some(early), sent + RESTORE_HOLD, Ownership::Ours),
      Next::Wait
    );
    // `foreground()` receives read = "at or after sent" (false for an early read).
    assert_eq!(foreground(Next::Wait, READ_TIMEOUT, false), Next::Unread);
    // Background restore holds the clipboard until at least 3 s after shortcut.
    assert_eq!(
      restore_next(
        sent,
        Some(early),
        sent + Duration::from_secs(2),
        Ownership::Ours
      ),
      Next::Wait
    );
    assert_eq!(
      restore_next(sent, Some(early), sent + RESTORE_HOLD, Ownership::Ours),
      Next::Continue
    );

    // Read between the signal check and the return of the key press (`at == sent`)
    // or right after (`at > sent`) counts as a post-shortcut read.
    for read in [sent, sent + Duration::from_millis(50)] {
      assert_eq!(next(sent, Some(read), read, Ownership::Ours), Next::Wait);
      assert_eq!(
        next(sent, Some(read), read + SETTLE, Ownership::Ours),
        Next::Continue
      );
      assert_eq!(foreground(Next::Wait, READ_TIMEOUT, true), Next::Continue);
      assert_eq!(
        restore_next(sent, Some(read), read + SETTLE, Ownership::Ours),
        Next::Wait
      );
      assert_eq!(
        restore_next(
          sent,
          Some(read),
          sent + Duration::from_secs(2),
          Ownership::Ours
        ),
        Next::Wait
      );
      assert_eq!(
        restore_next(sent, Some(read), sent + RESTORE_HOLD, Ownership::Ours),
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

  #[derive(Clone, Copy)]
  enum RunScript {
    Continue,
    Unread,
    UnreadThenReadBeforeReplace,
    UnreadReplaceFails(TypingReason),
    ReplacedBeforePublish,
    ReplacedBeforeShortcut,
    ReplacedAfterShortcutUnread,
    ReplacedAfterShortcutRead,
    EarlyReadBeforeShortcut,
    PublishFallback(TypingReason),
  }

  struct FakeBoard {
    scripts: std::collections::VecDeque<RunScript>,
    current_script: Option<RunScript>,
    clipboard: String,
    original_clipboard: String,
    external_clipboard: Option<String>,
    inserted_text: String,
    formatting_keys: usize,
    guard_errors: std::collections::VecDeque<Result<(), Failure>>,
    replace_calls: usize,
    place_rest_calls: usize,
    place_rest_pauses: Vec<u128>,
    fail_place_rest: bool,
    fail_type_strokes: Option<Failure>,
    left_unread: bool,
    restored: bool,
    paste_replaced_refused: bool,
  }

  impl FakeBoard {
    fn new(scripts: impl IntoIterator<Item = RunScript>) -> Self {
      Self {
        scripts: scripts.into_iter().collect(),
        current_script: None,
        clipboard: "prior user clipboard".into(),
        original_clipboard: "prior user clipboard".into(),
        external_clipboard: None,
        inserted_text: String::new(),
        formatting_keys: 0,
        guard_errors: std::collections::VecDeque::new(),
        replace_calls: 0,
        place_rest_calls: 0,
        place_rest_pauses: Vec::new(),
        fail_place_rest: false,
        fail_type_strokes: None,
        left_unread: false,
        restored: false,
        paste_replaced_refused: false,
      }
    }

    fn with_guards(
      mut self,
      guards: impl IntoIterator<Item = Result<(), Failure>>,
    ) -> Self {
      self.guard_errors = guards.into_iter().collect();
      self
    }

    fn simulate_late_paste(&mut self) {
      assert!(self.left_unread, "expected clipboard left unread");
      self.inserted_text.push_str(&self.clipboard);
      self.clipboard = self.original_clipboard.clone();
      self.restored = true;
    }
  }

  impl DeliveryOps for FakeBoard {
    fn guard(&mut self) -> Result<(), Failure> {
      self.guard_errors.pop_front().unwrap_or(Ok(()))
    }

    fn press_key(&mut self, _key: &Stroke) -> Result<(), Failure> {
      self.formatting_keys += 1;
      Ok(())
    }

    fn type_strokes(
      &mut self,
      strokes: &[Stroke],
      _reason: TypingReason,
    ) -> Result<(), Failure> {
      if let Some(err) = self.fail_type_strokes {
        return Err(err);
      }
      for stroke in strokes {
        match stroke {
          Stroke::Text(_) => self
            .inserted_text
            .push_str(&typed_text(std::slice::from_ref(stroke))),
          Stroke::Key(Key::Return) | Stroke::Shift(Key::Return) => {
            self.inserted_text.push('\n')
          }
          _ => self.formatting_keys += 1,
        }
      }
      Ok(())
    }

    fn publish(&mut self, text: &str) -> Result<PublishOutcome, Failure> {
      let script = self.scripts.pop_front().unwrap_or(RunScript::Continue);
      self.current_script = Some(script);
      if matches!(script, RunScript::ReplacedBeforePublish) {
        self.clipboard = "external copy".into();
        self.external_clipboard = Some("external copy".into());
        return Ok(PublishOutcome::Replaced);
      }
      if let RunScript::PublishFallback(reason) = script {
        return Ok(PublishOutcome::Fallback(reason));
      }
      self.clipboard = text.to_owned();
      Ok(PublishOutcome::Published)
    }

    fn send_paste(&mut self, has_later_text: bool) -> Result<PasteOutcome, Failure> {
      match self.current_script {
        Some(RunScript::ReplacedBeforeShortcut) => {
          self.clipboard = "external copy".into();
          self.external_clipboard = Some("external copy".into());
          Ok(PasteOutcome::Replaced)
        }
        Some(RunScript::EarlyReadBeforeShortcut) if has_later_text => {
          Ok(PasteOutcome::Fallback(TypingReason::EarlyRead))
        }
        _ => Ok(PasteOutcome::Sent),
      }
    }

    fn wait_run(&mut self, _has_later_text: bool) -> RunOutcome {
      match self.current_script.unwrap_or(RunScript::Continue) {
        RunScript::Continue | RunScript::EarlyReadBeforeShortcut => {
          self.inserted_text.push_str(&self.clipboard);
          RunOutcome::Continued
        }
        RunScript::Unread
        | RunScript::UnreadThenReadBeforeReplace
        | RunScript::UnreadReplaceFails(_) => RunOutcome::Unread,
        RunScript::ReplacedAfterShortcutUnread => {
          self.clipboard = "external copy".into();
          self.external_clipboard = Some("external copy".into());
          RunOutcome::Replaced { read: false }
        }
        RunScript::ReplacedAfterShortcutRead => {
          self.inserted_text.push_str(&self.clipboard);
          self.clipboard = "external copy".into();
          self.external_clipboard = Some("external copy".into());
          RunOutcome::Replaced { read: true }
        }
        RunScript::ReplacedBeforePublish
        | RunScript::ReplacedBeforeShortcut
        | RunScript::PublishFallback(_) => {
          unreachable!("handled before wait_run")
        }
      }
    }

    fn replace_unread(
      &mut self,
      rest_text: &str,
    ) -> Result<UnreadReplaceOutcome, Failure> {
      self.replace_calls += 1;
      match self.current_script {
        Some(RunScript::UnreadThenReadBeforeReplace) => {
          self.inserted_text.push_str(&self.clipboard);
          Ok(UnreadReplaceOutcome::AlreadyRead)
        }
        Some(RunScript::UnreadReplaceFails(reason)) => {
          Ok(UnreadReplaceOutcome::Failed(reason))
        }
        _ => {
          self.clipboard = rest_text.to_owned();
          Ok(UnreadReplaceOutcome::Replaced)
        }
      }
    }

    fn place_rest_on_clipboard(
      &mut self,
      rest_text: &str,
    ) -> Result<RestPublishOutcome, Failure> {
      let external = self.external_clipboard.is_some();
      let fail = self.fail_place_rest;
      let calls = &mut self.place_rest_calls;
      let pauses = &mut self.place_rest_pauses;
      let clipboard = &mut self.clipboard;
      retry_place_rest(
        || {
          *calls += 1;
          if external {
            return Ok(RestPublishOutcome::BoardReplaced);
          }
          if fail {
            return Ok(RestPublishOutcome::Failed);
          }
          *clipboard = rest_text.to_owned();
          Ok(RestPublishOutcome::Published)
        },
        |d| pauses.push(d.as_millis()),
      )
    }

    fn restore_owned(&mut self) {
      if self.external_clipboard.is_none() {
        self.clipboard = self.original_clipboard.clone();
        self.restored = true;
      }
    }

    fn rollback_unread(&mut self) {
      self.restore_owned();
    }

    fn leave_unread(&mut self) {
      self.left_unread = true;
    }

    fn mark_paste_replaced_refused(&mut self) {
      self.paste_replaced_refused = true;
    }

    fn unread_failure(&self) -> Failure {
      Failure::PasteUnread
    }
  }

  fn three_formatted_runs() -> Vec<Stroke> {
    plan(
      &[
        text("alpha ", false),
        text("beta ", true),
        text("gamma", false),
      ],
      AppClass::Rich,
    )
  }

  #[test]
  fn unread_first_run_replaces_clipboard_with_whole_rest_and_late_read_delivers_once() {
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([RunScript::Unread]);
    assert_eq!(
      deliver_runs(&strokes, &mut board),
      Err(Failure::PasteUnread)
    );
    assert_eq!(board.replace_calls, 1);
    assert_eq!(board.inserted_text, "");
    assert_eq!(board.clipboard, "alpha beta gamma ");
    board.simulate_late_paste();
    assert_eq!(board.inserted_text, "alpha beta gamma ");
    assert_eq!(board.clipboard, "prior user clipboard");
  }

  #[test]
  fn unread_middle_run_replaces_clipboard_with_middle_and_last_runs_once() {
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([RunScript::Continue, RunScript::Unread]);
    assert_eq!(
      deliver_runs(&strokes, &mut board),
      Err(Failure::PasteUnread)
    );
    assert_eq!(board.replace_calls, 1);
    assert_eq!(board.inserted_text, "alpha ");
    assert_eq!(board.clipboard, "beta gamma ");
    board.simulate_late_paste();
    assert_eq!(board.inserted_text, "alpha beta gamma ");
    assert_eq!(board.clipboard, "prior user clipboard");
  }

  #[test]
  fn unread_last_run_does_not_replace_clipboard() {
    let strokes = three_formatted_runs();
    let mut board =
      FakeBoard::new([RunScript::Continue, RunScript::Continue, RunScript::Unread]);
    assert_eq!(
      deliver_runs(&strokes, &mut board),
      Err(Failure::PasteUnread)
    );
    assert_eq!(board.replace_calls, 0);
    assert_eq!(board.inserted_text, "alpha beta");
    assert_eq!(board.clipboard, " gamma ");
    board.simulate_late_paste();
    assert_eq!(board.inserted_text, "alpha beta gamma ");
    assert_eq!(board.clipboard, "prior user clipboard");
  }

  #[test]
  fn read_just_before_unread_replacement_continues_with_remaining_runs() {
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([
      RunScript::UnreadThenReadBeforeReplace,
      RunScript::Continue,
      RunScript::Continue,
    ]);
    assert_eq!(deliver_runs(&strokes, &mut board), Ok(()));
    assert_eq!(board.replace_calls, 1);
    assert!(!board.left_unread);
    assert_eq!(board.inserted_text, "alpha beta gamma ");
  }

  #[test]
  fn failed_unread_replacement_rolls_back_and_types_remaining_runs() {
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([
      RunScript::Continue,
      RunScript::UnreadReplaceFails(TypingReason::Preparation),
    ]);
    assert_eq!(deliver_runs(&strokes, &mut board), Ok(()));
    assert_eq!(board.inserted_text, "alpha beta gamma ");
    assert_eq!(board.clipboard, "prior user clipboard");
    assert!(board.restored);
    assert!(!board.left_unread);
    // Formatting key between run 1 & 2 pressed, plus closing bold key typed.
    assert_eq!(board.formatting_keys, 2);
  }

  #[test]
  fn replaced_before_shortcut_types_current_and_later_runs_without_touching_new_copy() {
    let strokes = three_formatted_runs();
    for scripts in [
      vec![RunScript::ReplacedBeforePublish],
      vec![RunScript::ReplacedBeforeShortcut],
      vec![RunScript::Continue, RunScript::ReplacedBeforePublish],
      vec![RunScript::Continue, RunScript::ReplacedBeforeShortcut],
    ] {
      let mut board = FakeBoard::new(scripts);
      assert_eq!(deliver_runs(&strokes, &mut board), Ok(()));
      assert_eq!(board.inserted_text, "alpha beta gamma ");
      assert_eq!(board.clipboard, "external copy");
      assert!(!board.restored);
      assert_eq!(board.formatting_keys, 2);
    }
  }

  #[test]
  fn replaced_after_shortcut_while_unread_types_run_and_rest_and_reports_replaced() {
    let strokes = three_formatted_runs();
    for scripts in [
      vec![RunScript::ReplacedAfterShortcutUnread],
      vec![RunScript::Continue, RunScript::ReplacedAfterShortcutUnread],
    ] {
      let mut board = FakeBoard::new(scripts);
      assert_eq!(
        deliver_runs(&strokes, &mut board),
        Err(Failure::PasteReplaced)
      );
      assert_eq!(board.inserted_text, "alpha beta gamma ");
      assert_eq!(board.clipboard, "external copy");
      assert!(!board.restored);
      assert_eq!(board.formatting_keys, 2);
    }
  }

  #[test]
  fn replaced_after_shortcut_while_read_types_only_later_runs_and_reports_replaced() {
    let strokes = three_formatted_runs();
    let mut middle =
      FakeBoard::new([RunScript::Continue, RunScript::ReplacedAfterShortcutRead]);
    assert_eq!(
      deliver_runs(&strokes, &mut middle),
      Err(Failure::PasteReplaced)
    );
    assert_eq!(middle.inserted_text, "alpha beta gamma ");
    assert_eq!(middle.clipboard, "external copy");
    assert_eq!(middle.formatting_keys, 2);

    // Last run read and then replaced within the settle wait: everything is
    // inserted, so return Ok (no notice, no temporary copy, new copy stays).
    let mut last = FakeBoard::new([
      RunScript::Continue,
      RunScript::Continue,
      RunScript::ReplacedAfterShortcutRead,
    ]);
    assert_eq!(deliver_runs(&strokes, &mut last), Ok(()));
    assert_eq!(last.inserted_text, "alpha beta gamma ");
    assert_eq!(last.clipboard, "external copy");
    assert!(!last.paste_replaced_refused);
    assert!(!last.left_unread);

    // Last run NOT read before replacement: types last run and returns PasteReplaced.
    let mut last_unread = FakeBoard::new([
      RunScript::Continue,
      RunScript::Continue,
      RunScript::ReplacedAfterShortcutUnread,
    ]);
    assert_eq!(
      deliver_runs(&strokes, &mut last_unread),
      Err(Failure::PasteReplaced)
    );
    assert_eq!(last_unread.inserted_text, "alpha beta gamma ");
    assert_eq!(last_unread.clipboard, "external copy");
  }

  #[test]
  fn mid_run_guard_refusal_puts_rest_on_clipboard_except_password_field() {
    let strokes = three_formatted_runs();
    for refusal in [
      Failure::FocusChanged,
      Failure::FocusUnconfirmed,
      Failure::ShortcutHeld,
    ] {
      // Run 1 pastes cleanly; guard refuses before the formatting key for run 2.
      let mut board = FakeBoard::new([RunScript::Continue]).with_guards([Err(refusal)]);
      assert_eq!(
        deliver_runs(&strokes, &mut board),
        Err(Failure::PasteUnread)
      );
      assert_eq!(board.place_rest_calls, 1);
      assert_eq!(board.inserted_text, "alpha ");
      assert_eq!(board.clipboard, "beta gamma ");
      board.simulate_late_paste();
      assert_eq!(board.inserted_text, "alpha beta gamma ");
      assert_eq!(board.clipboard, "prior user clipboard");
    }

    // Password field: never puts the rest on the clipboard; restores original.
    let mut pw =
      FakeBoard::new([RunScript::Continue]).with_guards([Err(Failure::PasswordField)]);
    assert_eq!(deliver_runs(&strokes, &mut pw), Err(Failure::PasswordField));
    assert_eq!(pw.place_rest_calls, 0);
    assert!(!pw.left_unread);
    assert_eq!(pw.inserted_text, "alpha ");
  }

  #[test]
  fn external_copy_plus_guard_refusal_neither_overwrites_nor_types() {
    let strokes = three_formatted_runs();
    // Later run: clipboard replaced before publish AND guard refuses typing.
    let mut mid =
      FakeBoard::new([RunScript::Continue, RunScript::ReplacedBeforePublish])
        .with_guards([Ok(()), Err(Failure::FocusChanged)]);
    assert_eq!(
      deliver_runs(&strokes, &mut mid),
      Err(Failure::PasteReplaced)
    );
    assert_eq!(mid.inserted_text, "alpha ");
    assert_eq!(mid.clipboard, "external copy");
    assert!(!mid.restored);
    assert!(mid.paste_replaced_refused);

    // Later run: clipboard replaced after shortcut (unread) AND guard refuses typing.
    let mut after =
      FakeBoard::new([RunScript::Continue, RunScript::ReplacedAfterShortcutUnread])
        .with_guards([Ok(()), Err(Failure::ShortcutHeld)]);
    assert_eq!(
      deliver_runs(&strokes, &mut after),
      Err(Failure::PasteReplaced)
    );
    assert_eq!(after.inserted_text, "alpha ");
    assert_eq!(after.clipboard, "external copy");
    assert!(!after.restored);
    assert!(after.paste_replaced_refused);

    // Password field refusal NEVER sets paste_replaced_refused and returns PasswordField.
    let mut pw =
      FakeBoard::new([RunScript::Continue, RunScript::ReplacedBeforePublish])
        .with_guards([Ok(()), Err(Failure::PasswordField)]);
    assert_eq!(deliver_runs(&strokes, &mut pw), Err(Failure::PasswordField));
    assert!(!pw.paste_replaced_refused);

    // First run: clipboard replaced before publish AND guard refuses typing -> nothing typed.
    let mut first = FakeBoard::new([RunScript::ReplacedBeforePublish])
      .with_guards([Err(Failure::FocusChanged)]);
    assert_eq!(
      deliver_runs(&strokes, &mut first),
      Err(Failure::FocusChanged)
    );
    assert_eq!(first.inserted_text, "");
    assert_eq!(first.clipboard, "external copy");
    assert!(!first.paste_replaced_refused);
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

  #[test]
  fn clipboard_manager_early_read_on_multi_run_rolls_back_and_types_all_runs() {
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([RunScript::EarlyReadBeforeShortcut]);
    assert_eq!(deliver_runs(&strokes, &mut board), Ok(()));
    assert_eq!(board.inserted_text, "alpha beta gamma ");
    assert_eq!(board.clipboard, "prior user clipboard");
    assert!(board.restored);
    assert_eq!(board.formatting_keys, 2);

    // On a single/last run, an early read still pastes and leaves the hold active.
    let single = plan(&[text("only run", false)], AppClass::Rich);
    let mut single_board = FakeBoard::new([RunScript::EarlyReadBeforeShortcut]);
    assert_eq!(deliver_runs(&single, &mut single_board), Ok(()));
    assert_eq!(single_board.inserted_text, "only run ");
    assert!(!single_board.restored);
  }

  #[test]
  fn second_dictation_during_hold_inherits_original_and_ends_first_hold() {
    let sent1 = Duration::ZERO;
    let first_run = Run {
      signal: Arc::default(),
      sent: Some(sent1),
    };
    first_run
      .signal
      .set(sent1 + Duration::from_millis(20))
      .unwrap();
    let mut pending = Some(Pending {
      count: 7,
      original: "user original copy",
      signal: first_run.signal.clone(),
    });

    // At 1 s (inside the 3 s hold), the first hold is still waiting.
    assert_eq!(
      first_run.restore_status(
        pending.as_ref(),
        Some(7),
        sent1 + Duration::from_secs(1)
      ),
      Next::Wait
    );

    // Second dictation starts inside the hold: inherits "user original copy",
    // never snapshots the first dictation as "old copy".
    let held_backup = Pending {
      count: pending.as_ref().unwrap().count,
      original: pending.as_ref().unwrap().original,
      signal: Arc::default(),
    };
    let (expected, inherited) = prepare(
      InsertText::Paste,
      AppClass::Rich,
      Some(&held_backup),
      || Some(7),
      |_, _| {
        panic!("must inherit original backup instead of snapshotting first dictation")
      },
    )
    .unwrap();
    assert_eq!(expected, 7);
    assert_eq!(inherited, "user original copy");

    // Second dictation publishes (advancing generation & signal).
    let sent2 = Duration::from_secs(1);
    let second_run = Run {
      signal: Arc::default(),
      sent: Some(sent2),
    };
    second_run
      .signal
      .set(sent2 + Duration::from_millis(30))
      .unwrap();
    pending = Some(Pending {
      count: 8,
      original: inherited,
      signal: second_run.signal.clone(),
    });

    // First hold immediately sees replacement and exits without restoring.
    assert_eq!(
      first_run.restore_status(pending.as_ref(), Some(8), sent1 + RESTORE_HOLD),
      Next::Replaced
    );
    // Second hold waits until 3 s after sent2, then restores "user original copy".
    assert_eq!(
      second_run.restore_status(
        pending.as_ref(),
        Some(8),
        sent2 + Duration::from_secs(2)
      ),
      Next::Wait
    );
    assert_eq!(
      second_run.restore_status(pending.as_ref(), Some(8), sent2 + RESTORE_HOLD),
      Next::Continue
    );
    assert_eq!(pending.as_ref().unwrap().original, "user original copy");
  }

  #[test]
  fn quit_or_update_during_hold_restores_original_once_and_never_overwrites_new_copy() {
    let mut restored_calls = Vec::new();
    let mut slot = Some(Pending {
      count: 11,
      original: "user original copy",
      signal: Arc::default(),
    });

    // First quit/update during hold restores the user's original copy.
    let first = quit_restore(&mut slot, |count, orig| {
      restored_calls.push((count, *orig));
      QuitRestore::<()>::Restored
    });
    assert_eq!(first, Some(QuitRestore::Restored));
    assert_eq!(restored_calls, vec![(11, "user original copy")]);

    // Second quit call does nothing (never twice).
    let second = quit_restore(&mut slot, |_, _| -> QuitRestore<()> {
      panic!("quit_restore must never run twice")
    });
    assert_eq!(second, None);

    // If the user already copied something new, restore refuses and drops slot.
    let mut replaced_slot = Some(Pending {
      count: 12,
      original: "user original copy",
      signal: Arc::default(),
    });
    let current_board_count = 13;
    let mut board_text = "user new copy";
    let outcome = quit_restore(&mut replaced_slot, |expected, orig| {
      if current_board_count != expected {
        return QuitRestore::<()>::Replaced;
      }
      board_text = orig;
      QuitRestore::Restored
    });
    assert_eq!(outcome, Some(QuitRestore::Replaced));
    assert_eq!(board_text, "user new copy");
    assert!(replaced_slot.is_none());

    // If restore fails because the clipboard is busy, the pending copy stays
    // pending so a failed update does not lose the user's original copy.
    let mut busy_slot = Some(Pending {
      count: 14,
      original: "user original copy",
      signal: Arc::default(),
    });
    let busy = quit_restore(&mut busy_slot, |_, _| QuitRestore::Failed("busy"));
    assert_eq!(busy, Some(QuitRestore::Failed("busy")));
    assert_eq!(
      busy_slot.as_ref().map(|p| p.original),
      Some("user original copy")
    );
    let retry = quit_restore(&mut busy_slot, |_, _| QuitRestore::<&str>::Restored);
    assert_eq!(retry, Some(QuitRestore::Restored));
    assert!(busy_slot.is_none());

    // Partial restore that cleared the board advances Pending.count so a
    // second restore still sees its own cleared board and succeeds, while a
    // foreign copy in between still wins.
    let mut cleared_slot = Some(Pending {
      count: 16,
      original: "user original copy",
      signal: Arc::default(),
    });
    let cleared = quit_restore(&mut cleared_slot, |_, _| {
      QuitRestore::Cleared(17, "partial")
    });
    assert_eq!(cleared, Some(QuitRestore::Cleared(17, "partial")));
    assert_eq!(cleared_slot.as_ref().map(|p| p.count), Some(17));
    let mut seen_expected = None;
    let second_ok = quit_restore(&mut cleared_slot, |expected, _| {
      seen_expected = Some(expected);
      QuitRestore::<&str>::Restored
    });
    assert_eq!(seen_expected, Some(17));
    assert_eq!(second_ok, Some(QuitRestore::Restored));
    assert!(cleared_slot.is_none());

    let mut cleared_then_foreign = Some(Pending {
      count: 18,
      original: "user original copy",
      signal: Arc::default(),
    });
    let _ = quit_restore(&mut cleared_then_foreign, |_, _| {
      QuitRestore::Cleared(19, "partial")
    });
    let foreign_count = 20;
    let foreign_outcome = quit_restore(&mut cleared_then_foreign, |expected, _| {
      if foreign_count != expected {
        QuitRestore::<&str>::Replaced
      } else {
        QuitRestore::Restored
      }
    });
    assert_eq!(foreign_outcome, Some(QuitRestore::Replaced));
    assert!(cleared_then_foreign.is_none());
  }

  #[test]
  fn failed_install_restores_pending_and_subsequent_paste_still_works() {
    let mut slot = Some(Pending {
      count: 15,
      original: "prior user clipboard",
      signal: Arc::default(),
    });
    let restored = quit_restore(&mut slot, |_, _| QuitRestore::<()>::Restored);
    assert_eq!(restored, Some(QuitRestore::Restored));
    assert!(slot.is_none());

    // After a failed update install, pasting a new dictation still succeeds.
    let strokes = three_formatted_runs();
    let mut board = FakeBoard::new([
      RunScript::Continue,
      RunScript::Continue,
      RunScript::Continue,
    ]);
    assert_eq!(deliver_runs(&strokes, &mut board), Ok(()));
    assert_eq!(board.inserted_text, "alpha beta gamma ");
  }

  #[test]
  fn typing_failure_keeps_accessibility_error_and_marks_temporary_memory() {
    let strokes = three_formatted_runs();
    for scripts in [
      vec![RunScript::ReplacedBeforePublish],
      vec![RunScript::Continue, RunScript::ReplacedBeforePublish],
    ] {
      let mut board = FakeBoard::new(scripts);
      board.fail_type_strokes = Some(Failure::Accessibility);
      assert_eq!(
        deliver_runs(&strokes, &mut board),
        Err(Failure::Accessibility)
      );
      assert!(board.paste_replaced_refused);
    }
  }

  #[test]
  fn user_copy_during_hold_even_same_text_ends_hold_and_stays() {
    let sent = Duration::ZERO;
    let run = Run {
      signal: Arc::default(),
      sent: Some(sent),
    };
    run.signal.set(sent + Duration::from_millis(20)).unwrap();
    let pending = Pending {
      count: 20,
      original: "prior copy",
      signal: run.signal.clone(),
    };
    // Even if the user copies the exact same text as the dictation, the OS
    // increments the clipboard generation (20 -> 21), ending the hold at once.
    assert_eq!(
      run.restore_status(Some(&pending), Some(21), sent + Duration::from_secs(1)),
      Next::Replaced
    );
    assert_eq!(
      run.restore_status(Some(&pending), Some(21), sent + RESTORE_HOLD),
      Next::Replaced
    );
  }

  #[test]
  fn guard_refusal_during_hold_pastes_and_types_nothing() {
    let strokes = three_formatted_runs();
    for refusal in [Failure::PasswordField, Failure::ShortcutHeld] {
      let mut board = FakeBoard::new([RunScript::EarlyReadBeforeShortcut])
        .with_guards([Err(refusal)]);
      assert_eq!(deliver_runs(&strokes, &mut board), Err(refusal));
      assert_eq!(board.inserted_text, "");
      assert_eq!(board.formatting_keys, 0);
      assert_eq!(board.clipboard, "prior user clipboard");
      assert!(board.restored);
    }
  }

  #[test]
  fn every_mid_run_outcome_and_guard_refusal_preserves_every_word_except_password() {
    let strokes = three_formatted_runs();
    let refusals = [
      Failure::FocusChanged,
      Failure::FocusUnconfirmed,
      Failure::ShortcutHeld,
      Failure::PasswordField,
    ];
    let cases: [(&str, RunScript, bool); 7] = [
      (
        "publish-fallback",
        RunScript::PublishFallback(TypingReason::Preparation),
        false,
      ),
      (
        "publish-fallback-board-unavailable",
        RunScript::PublishFallback(TypingReason::Preparation),
        true,
      ),
      ("publish-replaced", RunScript::ReplacedBeforePublish, false),
      (
        "paste-fallback-early-read",
        RunScript::EarlyReadBeforeShortcut,
        false,
      ),
      (
        "paste-fallback-board-unavailable",
        RunScript::EarlyReadBeforeShortcut,
        true,
      ),
      ("paste-replaced", RunScript::ReplacedBeforeShortcut, false),
      (
        "unread-replace-failed",
        RunScript::UnreadReplaceFails(TypingReason::Preparation),
        false,
      ),
    ];

    for (label, script, fail_place_rest) in cases {
      for refusal in refusals {
        let mut board = FakeBoard::new([RunScript::Continue, script])
          .with_guards([Ok(()), Err(refusal)]);
        board.fail_place_rest = fail_place_rest;
        let outcome = deliver_runs(&strokes, &mut board);
        if refusal == Failure::PasswordField {
          assert_eq!(outcome, Err(Failure::PasswordField), "{label}");
          assert!(!board.left_unread, "{label} password left unread");
          assert!(
            !board.paste_replaced_refused,
            "{label} password marked temporary memory"
          );
        } else if board.left_unread {
          assert_eq!(outcome, Err(Failure::PasteUnread), "{label} {refusal:?}");
          assert!(
            !board.paste_replaced_refused,
            "{label} {refusal:?} both clipboard and memory"
          );
          board.simulate_late_paste();
          assert_eq!(
            board.inserted_text, "alpha beta gamma ",
            "{label} {refusal:?} word loss/dup"
          );
        } else {
          assert_eq!(outcome, Err(Failure::PasteReplaced), "{label} {refusal:?}");
          assert!(
            board.paste_replaced_refused,
            "{label} {refusal:?} rest lost nowhere"
          );
        }
      }
    }

    // Trailing formatting key after a read last run is still pressed when
    // guard allows, and a refusal there marks nothing.
    let trailing_key_only = [
      Stroke::Text(crate::dictation_format::TypedText::new("only")),
      Stroke::Command(Key::B),
    ];
    let mut trailing_ok = FakeBoard::new([RunScript::Continue]);
    assert_eq!(deliver_runs(&trailing_key_only, &mut trailing_ok), Ok(()));
    assert_eq!(trailing_ok.formatting_keys, 1);

    let mut trailing =
      FakeBoard::new([RunScript::Continue]).with_guards([Err(Failure::FocusChanged)]);
    assert_eq!(
      deliver_runs(&trailing_key_only, &mut trailing),
      Err(Failure::FocusChanged)
    );
    assert!(!trailing.left_unread);
    assert!(!trailing.paste_replaced_refused);
  }

  #[test]
  fn clipboard_busy_through_all_retries_keeps_temporary_memory_except_password() {
    let strokes = three_formatted_runs();
    // Non-password guard refusal while clipboard stays busy through all retries:
    // nothing typed again by itself, nothing left on clipboard, temporary memory kept.
    let mut busy =
      FakeBoard::new([RunScript::Continue]).with_guards([Err(Failure::FocusChanged)]);
    busy.fail_place_rest = true;
    assert_eq!(
      deliver_runs(&strokes, &mut busy),
      Err(Failure::PasteReplaced)
    );
    assert_eq!(busy.place_rest_calls, 5);
    assert_eq!(busy.place_rest_pauses, [50, 100, 200, 400]);
    assert_eq!(busy.inserted_text, "alpha ");
    assert!(!busy.left_unread);
    assert!(busy.restored);
    assert_eq!(busy.clipboard, "prior user clipboard");
    assert!(busy.paste_replaced_refused);

    // Password field: nothing kept on clipboard or in memory.
    let mut pw =
      FakeBoard::new([RunScript::Continue]).with_guards([Err(Failure::PasswordField)]);
    pw.fail_place_rest = true;
    assert_eq!(deliver_runs(&strokes, &mut pw), Err(Failure::PasswordField));
    assert_eq!(pw.inserted_text, "alpha ");
    assert!(!pw.left_unread);
    assert!(pw.restored);
    assert!(!pw.paste_replaced_refused);
  }
}
