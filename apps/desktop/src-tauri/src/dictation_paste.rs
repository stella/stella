//! Clipboard delivery for local apps. The engine serializes insertions,
//! but a timed-out run can outlive it. Only the owner of the current
//! clipboard generation may restore, even when two dictations have identical text.

use std::time::{Duration, Instant};

use crate::{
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

#[derive(Debug, PartialEq, Eq)]
enum Next {
  Wait,
  Unread,
  Replaced,
  Continue,
}

fn next(sent: Instant, read: Option<Instant>, now: Instant, ours: bool) -> Next {
  if !ours {
    return Next::Replaced;
  }
  match read {
    Some(at) if at <= sent && now >= sent + EARLY_GRACE => Next::Continue,
    Some(at) if at > sent && now >= at + SETTLE => Next::Continue,
    None if now >= sent + READ_TIMEOUT => Next::Unread,
    _ => Next::Wait,
  }
}

#[derive(Clone)]
struct Pending<S> {
  count: isize,
  original: S,
}

fn prepare<S: Clone>(
  class: AppClass,
  pending: Option<&Pending<S>>,
  count: impl Fn() -> Option<isize>,
  snapshot: impl FnOnce(isize, usize) -> Option<S>,
) -> Result<(isize, S), TypingReason> {
  if class == AppClass::Remote {
    return Err(TypingReason::Remote);
  }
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
  use std::{
    sync::{Arc, Mutex, OnceLock},
    thread,
  };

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

  fn restore(app: &AppHandle, count: isize) -> ClipboardEnd {
    let started = Instant::now();
    loop {
      let attempt = on_board(app, move |app| {
        let Some(backup) = pending().take() else {
          return Some(ClipboardEnd::Replaced);
        };
        if backup.count != count {
          *pending() = Some(backup);
          return Some(ClipboardEnd::Replaced);
        }
        if pasteboard::change_count().is_some_and(|now| now != count) {
          return Some(ClipboardEnd::Replaced);
        }
        let result = clipboard::with_dictation_write(app, count, || {
          let restored = pasteboard::restore(count, &backup.original);
          let end = match &restored {
            #[cfg(target_os = "windows")]
            Err(WriteError::Busy) => return (None, None),
            Ok(_) => ClipboardEnd::Restored,
            Err(WriteError::Replaced) => ClipboardEnd::Replaced,
            Err(_) => ClipboardEnd::RestoreFailed,
          };
          (Some(end), written(&restored))
        })
        .flatten();
        if result.is_none() {
          *pending() = Some(backup);
        }
        result
      });
      match attempt {
        Ok(Some(end)) => return end,
        Ok(None) if started.elapsed() >= HISTORY_WAIT => {
          // A reader may still have the clipboard open. Leave the backup
          // available for a subsequent dictation and retry off the engine.
          let app = app.clone();
          tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            tauri::async_runtime::spawn_blocking(move || {
              let clipboard = restore(&app, count);
              tracing::info!(?clipboard, "dictation deferred restore");
            });
          });
          return ClipboardEnd::Left;
        }
        Ok(None) => thread::sleep(POLL),
        Err(_) => return ClipboardEnd::RestoreFailed,
      }
    }
  }

  struct Run {
    count: isize,
    read: Arc<OnceLock<Instant>>,
    sent: Instant,
  }

  impl Run {
    fn status(&self) -> Next {
      next(
        self.sent,
        self.read.get().copied(),
        Instant::now(),
        pasteboard::change_count() == Some(self.count),
      )
    }

    fn wait_late(self, app: AppHandle) {
      tauri::async_runtime::spawn(async move {
        while matches!(self.status(), Next::Wait | Next::Unread) {
          tokio::time::sleep(Duration::from_millis(250)).await;
        }
        tauri::async_runtime::spawn_blocking(move || {
          let clipboard = restore(&app, self.count);
          tracing::info!(?clipboard, "dictation late paste ended");
        });
      });
    }
  }

  fn publish(
    app: &AppHandle,
    expected: isize,
    backup: &Arc<Snapshot>,
    text: String,
    signal: &Arc<OnceLock<Instant>>,
  ) -> Result<Option<Result<isize, WriteError>>, Failure> {
    let started = Instant::now();
    let text = Arc::new(text);
    loop {
      let text = text.clone();
      let signal = signal.clone();
      let original = backup.clone();
      let attempt = on_board(app, move |app| {
        clipboard::with_dictation_write(app, expected, || {
          let result = pasteboard::publish(expected, &text, signal);
          let count = written(&result);
          if let Some(count) = count {
            *pending() = Some(Pending { count, original });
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
    #[cfg(target_os = "windows")]
    let shortcut = match windows_shortcut(
      class,
      focus.and_then(|target| target.identifier.as_deref()),
    ) {
      Ok(shortcut) => shortcut,
      Err(reason) => return type_instead(reason, method, strokes),
    };
    let prepared = on_board(app, move |_| {
      // A delayed provider can re-enter the event loop during capture.
      let pending = pending().clone();
      prepare(
        class,
        pending.as_ref(),
        pasteboard::change_count,
        |count, cap| pasteboard::snapshot(count, cap).map(Arc::new),
      )
    })?;
    guard(app, focus)?;
    let (mut expected, backup) = match prepared {
      Ok(pair) => pair,
      Err(reason) => return type_instead(reason, method, strokes),
    };
    let mut owned = None;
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
        let signal = Arc::new(OnceLock::new());
        let mut fallback = |reason| {
          if let Some(count) = owned.take() {
            restore(app, count);
          }
          guard(app, focus)?;
          type_instead(reason, method, remaining)
        };
        let Some(published) = publish(app, expected, &backup, text, &signal)? else {
          return fallback(TypingReason::HistoryBusy);
        };
        #[cfg(target_os = "windows")]
        if matches!(published, Err(WriteError::Busy | WriteError::Preparation)) {
          return fallback(TypingReason::ClipboardBusy);
        }
        owned = written(&published).or(owned);
        expected = published.map_err(|_write| Failure::PasteReplaced)?;
        guard(app, focus)?;
        let sent = on_board(app, move |_| {
          if pasteboard::change_count() != Some(expected) {
            return Err(Failure::PasteReplaced);
          }
          #[cfg(target_os = "macos")]
          pasteboard::press_paste().map_err(|_post| Failure::Accessibility)?;
          #[cfg(target_os = "windows")]
          if !dictation_input::paste(shortcut) {
            return Err(Failure::Accessibility);
          }
          Ok(Instant::now())
        })?;
        #[cfg(target_os = "windows")]
        if sent == Err(Failure::Accessibility) {
          // SendInput inserted zero events. A higher-integrity destination
          // can refuse Unicode input too, which the typing path reports.
          restore(app, expected);
          owned = None;
          guard(app, focus)?;
          return type_instead(TypingReason::ShortcutBlocked, method, remaining);
        }
        let sent = sent?;
        remaining = &remaining[remaining.iter().take_while(|s| pastable(s)).count()..];
        let run = Run {
          count: expected,
          read: signal,
          sent,
        };
        loop {
          match run.status() {
            Next::Wait => thread::sleep(POLL),
            Next::Replaced => return Err(Failure::PasteReplaced),
            Next::Unread => {
              owned = None;
              *method = Method::Pasted {
                read,
                early_read,
                clipboard: ClipboardEnd::Left,
              };
              run.wait_late(app.clone());
              #[cfg(target_os = "windows")]
              if shortcut == Shortcut::ShiftInsert {
                return Err(Failure::PasteUnreadInsert);
              }
              return Err(Failure::PasteUnread);
            }
            Next::Continue => break,
          }
        }
        if let Some(&at) = run.read.get() {
          if at <= sent {
            early_read = true;
          } else {
            read = read.max(Some(at - sent));
          }
        }
      }
      Ok(())
    })();
    if let Some(count) = owned {
      let clipboard = restore(app, count);
      *method = Method::Pasted {
        read,
        early_read,
        clipboard,
      };
    }
    result
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_format::{Segment, plan};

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
    let sent = Instant::now();
    let read = sent + Duration::from_millis(30);
    assert_eq!(next(sent, None, sent, true), Next::Wait);
    assert_eq!(next(sent, Some(read), read, true), Next::Wait);
    assert_eq!(next(sent, Some(read), read + SETTLE, true), Next::Continue);
    assert_eq!(next(sent, Some(read), read + SETTLE, false), Next::Replaced);
  }

  #[test]
  fn early_reader_does_not_authorize_an_immediate_restore() {
    let early = Instant::now();
    let sent = early + Duration::from_secs(2);
    for read in [early, sent] {
      assert_eq!(next(sent, Some(read), sent + SETTLE, true), Next::Wait);
      assert_eq!(
        next(sent, Some(read), sent + EARLY_GRACE, true),
        Next::Continue
      );
    }
  }

  #[test]
  fn unread_stays_available_until_a_late_read_or_a_new_copy() {
    let sent = Instant::now();
    let late = sent + READ_TIMEOUT * 10;
    for now in [sent + READ_TIMEOUT, late] {
      assert_eq!(next(sent, None, now, true), Next::Unread);
      assert_eq!(next(sent, None, now, false), Next::Replaced);
    }
    assert_eq!(next(sent, Some(late), late, true), Next::Wait);
    assert_eq!(next(sent, Some(late), late + SETTLE, true), Next::Continue);
  }

  #[test]
  fn a_second_dictation_inherits_only_the_still_owned_backup() {
    let pending = Pending {
      count: 6,
      original: "original",
    };
    for (count, expected) in [(6, "original"), (7, "new copy")] {
      let backup = prepare(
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
  fn remote_never_captures_and_an_incomplete_snapshot_types() {
    assert_eq!(
      prepare::<()>(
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
