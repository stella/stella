//! Where a document session stands: whether the device still holds it, what
//! save is on its way, whether a finish was asked for, and the status shown.

use crate::session_store::PersistedDesktopSession;
use crate::types::SessionStatus;

/// The request that carries the document to the server, at most one at a time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RemoteSave {
  /// `recheck`: the file changed during the last request, whose answer did not
  /// cover the change.
  Idle {
    recheck: bool,
  },
  Checkpoint {
    changed: bool,
  },
  Finalize {
    changed: bool,
  },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Editing {
  pending_finalize: bool,
  save: RemoteSave,
  /// Kept rather than computed: an edit that takes back a failed finish leaves
  /// the error message beside `Ready`, and a retry clears the message beside
  /// `Error`, so the other fields do not say what the window shows.
  status: SessionStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
  Editing(Editing),
  /// Another device holds the session: nothing is sent or finished from here.
  TakenOver,
}

/// The one owner of a session's status and of the flags behind it. A session
/// taken over stays so through every transition; only a new phase replaces it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SessionPhase(State);

const fn waiting_to_finish(checkpointed: bool) -> SessionStatus {
  if checkpointed {
    SessionStatus::Finalizing
  } else {
    SessionStatus::Syncing
  }
}

impl Editing {
  /// The status once everything on this device is stored.
  const fn settled(self) -> SessionStatus {
    if self.pending_finalize {
      SessionStatus::Finalizing
    } else {
      SessionStatus::Ready
    }
  }
}

impl SessionPhase {
  const fn idle(pending_finalize: bool, status: SessionStatus) -> Self {
    Self(State::Editing(Editing {
      pending_finalize,
      save: RemoteSave::Idle { recheck: false },
      status,
    }))
  }

  pub(super) const fn opening() -> Self {
    Self::idle(false, SessionStatus::Opening)
  }

  pub(super) const fn ready() -> Self {
    Self::idle(false, SessionStatus::Ready)
  }

  /// A takeover ends a finish and shows an error, so it counts over whatever a
  /// store holds beside it.
  pub(super) const fn restored(stored: &PersistedDesktopSession) -> Self {
    if stored.takeover_detected {
      Self(State::TakenOver)
    } else {
      Self::idle(stored.pending_finalize, stored.status)
    }
  }

  const fn editing(&self) -> Option<Editing> {
    match self.0 {
      State::Editing(editing) => Some(editing),
      State::TakenOver => None,
    }
  }

  const fn editing_mut(&mut self) -> Option<&mut Editing> {
    match &mut self.0 {
      State::Editing(editing) => Some(editing),
      State::TakenOver => None,
    }
  }

  pub(super) fn status(&self) -> SessionStatus {
    self
      .editing()
      .map_or(SessionStatus::Error, |editing| editing.status)
  }

  pub(super) fn pending_finalize(&self) -> bool {
    self
      .editing()
      .is_some_and(|editing| editing.pending_finalize)
  }

  pub(super) const fn taken_over(&self) -> bool {
    matches!(self.0, State::TakenOver)
  }

  pub(super) fn checkpoint_in_flight(&self) -> bool {
    self
      .editing()
      .is_some_and(|editing| matches!(editing.save, RemoteSave::Checkpoint { .. }))
  }

  pub(super) fn finalize_in_flight(&self) -> bool {
    self
      .editing()
      .is_some_and(|editing| matches!(editing.save, RemoteSave::Finalize { .. }))
  }

  /// Whether a request may be sent: none is on its way and the session is ours.
  pub(super) fn can_send(&self) -> bool {
    self
      .editing()
      .is_some_and(|editing| matches!(editing.save, RemoteSave::Idle { .. }))
  }

  /// Whether the status already says that nothing is left to save.
  pub(super) fn is_settled(&self) -> bool {
    self
      .editing()
      .is_some_and(|editing| editing.status == editing.settled())
  }

  /// Whether the last request left something to save at once.
  pub(super) fn needs_another_save(&self) -> bool {
    self.editing().is_some_and(|editing| match editing.save {
      RemoteSave::Idle { recheck } => {
        recheck || editing.status == SessionStatus::Syncing
      }
      RemoteSave::Checkpoint { .. } | RemoteSave::Finalize { .. } => false,
    })
  }

  pub(super) const fn begin_checkpoint(&mut self) {
    if let Some(editing) = self.editing_mut() {
      editing.save = RemoteSave::Checkpoint { changed: false };
    }
  }

  pub(super) const fn begin_finalize(&mut self) {
    if let Some(editing) = self.editing_mut() {
      editing.save = RemoteSave::Finalize { changed: false };
      editing.status = SessionStatus::Finalizing;
    }
  }

  /// The request on its way was answered. Returns whether the file changed
  /// meanwhile, which stays noted until a later answer covers the change.
  pub(super) const fn end_save(&mut self) -> bool {
    let Some(editing) = self.editing_mut() else {
      return false;
    };
    let (RemoteSave::Idle { recheck: changed }
    | RemoteSave::Checkpoint { changed }
    | RemoteSave::Finalize { changed }) = editing.save;
    editing.save = RemoteSave::Idle { recheck: changed };
    changed
  }

  /// The document changed on disk; only a request on its way can miss that.
  pub(super) const fn file_changed(&mut self) {
    if let Some(Editing {
      save: RemoteSave::Checkpoint { changed } | RemoteSave::Finalize { changed },
      ..
    }) = self.editing_mut()
    {
      *changed = true;
    }
  }

  /// Everything on this device is stored. Returns whether the status changed.
  pub(super) fn settle(&mut self) -> bool {
    let Some(editing) = self.editing_mut() else {
      return false;
    };
    let status = editing.settled();
    std::mem::replace(&mut editing.status, status) != status
  }

  /// The server stored an upload; `outdated` when the document has moved on.
  pub(super) const fn uploaded(&mut self, outdated: bool) {
    if let Some(editing) = self.editing_mut() {
      editing.save = RemoteSave::Idle { recheck: false };
      editing.status = if outdated {
        SessionStatus::Syncing
      } else {
        editing.settled()
      };
    }
  }

  pub(super) const fn failed(&mut self) {
    if let Some(editing) = self.editing_mut() {
      editing.status = SessionStatus::Error;
    }
  }

  /// A finalize was accepted without the latest edit: the finish is over and
  /// the local copy stays.
  pub(super) const fn finalized_without_edit(&mut self) {
    if !self.taken_over() {
      *self = Self::idle(false, SessionStatus::Error);
    }
  }

  pub(super) const fn ask_to_finish(&mut self, checkpointed: bool) {
    if let Some(editing) = self.editing_mut() {
      editing.pending_finalize = true;
      editing.status = waiting_to_finish(checkpointed);
    }
  }

  /// A retry says again what a finish waits for; otherwise the status follows
  /// the next save.
  pub(super) const fn retry(&mut self, checkpointed: bool) {
    if let Some(editing) = self.editing_mut()
      && editing.pending_finalize
    {
      editing.status = waiting_to_finish(checkpointed);
    }
  }

  /// The document is in use again, which takes back a finish that is not on
  /// its way. Returns whether there was one.
  pub(super) const fn take_back_finish(&mut self, checkpointed: bool) -> bool {
    let Some(editing) = self.editing_mut() else {
      return false;
    };
    if !editing.pending_finalize || matches!(editing.save, RemoteSave::Finalize { .. })
    {
      return false;
    }
    editing.pending_finalize = false;
    editing.status = if checkpointed {
      SessionStatus::Ready
    } else {
      SessionStatus::Syncing
    };
    true
  }

  pub(super) const fn take_over(&mut self) {
    self.0 = State::TakenOver;
  }
}
