//! The players Windows lists in its media controls (music apps, browsers,
//! video players), read, paused and played through the system media
//! transport controls. Each wait on the system or a player is bounded: one
//! that does not answer in time counts as not done. Nothing about what plays
//! is read beyond whether it plays and which app owns it.

use std::{
  thread,
  time::{Duration, Instant},
};

use windows::{
  Media::Control::{
    GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus,
  },
  Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx},
  core::RuntimeType,
};
use windows_future::{AsyncStatus, IAsyncOperation};

/// A player that does not answer in this long is left as it is.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(2);
const ANSWER_POLL: Duration = Duration::from_millis(10);

/// Whether a player's media plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaPlayback {
  Playing,
  Paused,
  /// Stopped, opening, changing tracks or closed.
  Other,
}

/// One player's media session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaSession(GlobalSystemMediaTransportControlsSession);

impl MediaSession {
  /// The app that owns the session, by its app user model id; `None` when
  /// it does not say.
  pub fn app(&self) -> Option<String> {
    self
      .0
      .SourceAppUserModelId()
      .ok()
      .map(|id| id.to_string_lossy())
      .filter(|id| !id.is_empty())
  }

  /// `None` when the session does not answer.
  pub fn playback(&self) -> Option<MediaPlayback> {
    let status = self
      .0
      .GetPlaybackInfo()
      .and_then(|info| info.PlaybackStatus())
      .ok()?;
    Some(match status {
      GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing => {
        MediaPlayback::Playing
      }
      GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused => {
        MediaPlayback::Paused
      }
      _ => MediaPlayback::Other,
    })
  }

  /// Whether the player took the pause.
  pub fn pause(&self) -> bool {
    self
      .0
      .TryPauseAsync()
      .ok()
      .and_then(answer)
      .unwrap_or(false)
  }

  /// Whether the player took the play.
  pub fn play(&self) -> bool {
    self.0.TryPlayAsync().ok().and_then(answer).unwrap_or(false)
  }
}

/// Every media session there is now; `None` when the system does not list
/// them.
pub fn media_sessions() -> Option<Vec<MediaSession>> {
  // SAFETY: initializing COM on this thread has no preconditions. A thread
  // already in another apartment answers RPC_E_CHANGED_MODE and stays
  // usable there, so the answer is not checked.
  let _apartment = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
  let manager =
    answer(GlobalSystemMediaTransportControlsSessionManager::RequestAsync().ok()?)?;
  let sessions = manager.GetSessions().ok()?;
  Some(sessions.into_iter().map(MediaSession).collect())
}

/// Waits for `operation` until it ends or `ANSWER_TIMEOUT` passes, then
/// cancels it.
fn answer<T: RuntimeType + 'static>(operation: IAsyncOperation<T>) -> Option<T> {
  let started = Instant::now();
  loop {
    match operation.Status().ok()? {
      AsyncStatus::Started if started.elapsed() < ANSWER_TIMEOUT => {
        thread::sleep(ANSWER_POLL)
      }
      AsyncStatus::Completed => return operation.GetResults().ok(),
      AsyncStatus::Started => {
        // A player may ignore the cancel; it is not waited for either way.
        let _cancel = operation.Cancel();
        return None;
      }
      _ => return None,
    }
  }
}
