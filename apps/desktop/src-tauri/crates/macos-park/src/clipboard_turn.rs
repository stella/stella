//! When a new clip may be read without getting in the way of its program.
//!
//! A Windows program may announce text and render it only when somebody reads
//! it. The reader then keeps the clipboard open until that program's thread
//! answers. A program that finishes its copy with `OleFlushClipboard`, as .NET
//! ones do, needs the clipboard open itself at that moment and answers nobody
//! while it retries, so the read would make its copy fail. The wait here
//! happens with the clipboard closed.

use std::time::Duration;

/// One question to the program that copied, and how many a wait asks at most:
/// 30 seconds, as long as Windows itself waits for a program to render.
const ANSWER_LIMIT: Duration = Duration::from_millis(250);
const MAX_QUESTIONS: u32 = 120;

/// What the clipboard holds, without its content.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Contents {
  /// The window of the program that copied, 0 when there is none any more.
  pub owner: usize,
  /// Changes with every write; 0 when the system does not tell.
  pub sequence: u32,
}

pub(crate) trait CopySource {
  fn contents(&self) -> Contents;
  /// Whether the owner answers within `limit`, asked with the clipboard closed.
  fn answers(&self, owner: usize, limit: Duration) -> bool;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardTurn {
  /// The clip can be read now. `replaced` when another program copied during
  /// the wait: the clip is then that program's.
  Ready { replaced: bool },
  /// This clip had its turn already.
  AlreadyRead,
  /// The program never answered; the next change gets a new turn.
  Unanswered,
}

/// The turns of one reader, and how many clips it had to let go.
#[derive(Debug, Default)]
pub struct ClipboardTurns {
  read: Option<u32>,
  missed: u32,
}

impl ClipboardTurns {
  /// Clips that were never read since the last call. A number only.
  pub fn take_missed(&mut self) -> u32 {
    std::mem::take(&mut self.missed)
  }

  pub(crate) fn wait_for(&mut self, source: &impl CopySource) -> ClipboardTurn {
    let mut current = source.contents();
    let mut replaced = false;
    for _ in 0..MAX_QUESTIONS {
      if current.sequence != 0 && self.read == Some(current.sequence) {
        return ClipboardTurn::AlreadyRead;
      }
      let answered = current.owner == 0 || source.answers(current.owner, ANSWER_LIMIT);
      let now = source.contents();
      if now == current {
        if answered {
          self.read = Some(current.sequence);
          return ClipboardTurn::Ready { replaced };
        }
        continue;
      }
      // One copy writes several times. Only another program's replaces it; a
      // program that ended has rendered what it left.
      if now.owner != current.owner && now.owner != 0 {
        replaced = true;
        if !answered {
          self.missed = self.missed.saturating_add(1);
        }
      }
      current = now;
    }
    self.missed = self.missed.saturating_add(1);
    ClipboardTurn::Unanswered
  }
}

#[cfg(test)]
mod tests {
  use std::cell::{Cell, RefCell};

  use super::*;

  /// Answers in turn; each answer may leave other contents behind.
  struct Script {
    contents: Cell<Contents>,
    answers: RefCell<Vec<(bool, Contents)>>,
    asked: Cell<u32>,
  }

  impl Script {
    fn new(contents: Contents, answers: &[(bool, Contents)]) -> Self {
      Self {
        contents: Cell::new(contents),
        answers: RefCell::new(answers.iter().rev().copied().collect()),
        asked: Cell::new(0),
      }
    }
  }

  impl CopySource for Script {
    fn contents(&self) -> Contents {
      self.contents.get()
    }

    /// Past its script the program stays silent.
    fn answers(&self, _owner: usize, limit: Duration) -> bool {
      assert_eq!(limit, ANSWER_LIMIT);
      self.asked.set(self.asked.get() + 1);
      let Some((answered, contents)) = self.answers.borrow_mut().pop() else {
        return false;
      };
      self.contents.set(contents);
      answered
    }
  }

  const fn held(owner: usize, sequence: u32) -> Contents {
    Contents { owner, sequence }
  }

  const READY: ClipboardTurn = ClipboardTurn::Ready { replaced: false };

  #[test]
  fn a_clip_without_an_owner_is_read_at_once_and_once() {
    let source = Script::new(held(0, 7), &[]);
    let mut turns = ClipboardTurns::default();
    assert_eq!(turns.wait_for(&source), READY);
    assert_eq!(turns.wait_for(&source), ClipboardTurn::AlreadyRead);
    source.contents.set(held(0, 8));
    assert_eq!(turns.wait_for(&source), READY);
    assert_eq!(source.asked.get(), 0);
    assert_eq!(turns.take_missed(), 0);
  }

  #[test]
  fn a_system_without_a_sequence_reads_every_change() {
    let source = Script::new(held(0, 0), &[]);
    let mut turns = ClipboardTurns::default();
    assert_eq!(turns.wait_for(&source), READY);
    assert_eq!(turns.wait_for(&source), READY);
  }

  #[test]
  fn a_busy_program_finishes_its_copy_first() {
    let source = Script::new(
      held(1, 7),
      &[
        (false, held(1, 7)),
        (false, held(1, 9)),
        // It answered for contents it has just written over: ask again.
        (true, held(1, 10)),
        (true, held(1, 10)),
      ],
    );
    let mut turns = ClipboardTurns::default();
    assert_eq!(turns.wait_for(&source), READY);
    assert_eq!(source.asked.get(), 4);
    assert_eq!(turns.wait_for(&source), ClipboardTurn::AlreadyRead);
    assert_eq!(turns.take_missed(), 0);
  }

  #[test]
  fn a_program_that_ends_leaves_its_clip_to_read() {
    let source = Script::new(held(1, 7), &[(false, held(0, 9))]);
    let mut turns = ClipboardTurns::default();
    assert_eq!(turns.wait_for(&source), READY);
    assert_eq!(turns.take_missed(), 0);
  }

  #[test]
  fn a_newer_copy_takes_the_turn_of_a_silent_program() {
    let source = Script::new(held(1, 7), &[(false, held(2, 9)), (true, held(2, 9))]);
    let mut turns = ClipboardTurns::default();
    assert_eq!(
      turns.wait_for(&source),
      ClipboardTurn::Ready { replaced: true }
    );
    assert_eq!(turns.wait_for(&source), ClipboardTurn::AlreadyRead);
    assert_eq!(turns.take_missed(), 1);
    assert_eq!(turns.take_missed(), 0);
  }

  #[test]
  fn a_silent_program_is_never_read_and_the_next_change_tries_again() {
    let source = Script::new(held(1, 7), &[]);
    let mut turns = ClipboardTurns::default();
    assert_eq!(turns.wait_for(&source), ClipboardTurn::Unanswered);
    assert_eq!(source.asked.get(), MAX_QUESTIONS);
    assert_eq!(turns.take_missed(), 1);
    source.answers.borrow_mut().push((true, held(1, 7)));
    assert_eq!(turns.wait_for(&source), READY);
  }
}
