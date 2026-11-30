//! A long dictation is not lost to one stray Escape. Once a dictation has
//! recorded for [`LONG_DICTATION`], the speaker's first cancel only asks:
//! a second within [`CONFIRM_WINDOW`] discards it, and otherwise recording
//! goes on with nothing lost. A shorter dictation cancels at once.
//!
//! Only the speaker's cancel asks. A dictation the app ends itself (the
//! microphone lost, recording could not go on, dictation turned off) never
//! waits for a confirmation.
//!
//! Pure: `now` is any monotonic time, the same clock the key's gesture
//! runs on.

use std::time::Duration;

/// A dictation recording at least this long asks before a cancel discards it.
pub const LONG_DICTATION: Duration = Duration::from_secs(10);
/// How long a cancel waits for the second one that confirms it.
pub const CONFIRM_WINDOW: Duration = Duration::from_secs(3);

/// Where a dictation's cancel stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelConfirm {
  /// Recording since `started`; no cancel waits.
  Recording { started: Duration },
  /// A cancel at `asked` waits for a second one.
  Asking { started: Duration, asked: Duration },
}

/// What a cancel does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelStep {
  /// Recording goes on; the speaker is asked to cancel again.
  Ask,
  /// The dictation is discarded.
  Cancel,
}

impl CancelConfirm {
  /// A dictation that started recording at `started`.
  pub const fn new(started: Duration) -> Self {
    Self::Recording { started }
  }

  /// When an ask lapses on its own.
  pub const fn deadline(self) -> Option<Duration> {
    match self {
      Self::Recording { .. } => None,
      Self::Asking { asked, .. } => Some(asked.saturating_add(CONFIRM_WINDOW)),
    }
  }

  /// An ask whose window is over by `now` lapses: `None` while it still
  /// waits, or when nothing was asked.
  pub fn lapse(self, now: Duration) -> Option<Self> {
    match self {
      Self::Asking { started, .. }
        if self.deadline().is_some_and(|deadline| now >= deadline) =>
      {
        Some(Self::Recording { started })
      }
      Self::Recording { .. } | Self::Asking { .. } => None,
    }
  }

  /// The speaker cancels at `now`, after any ask that lapsed by then.
  pub fn press(self, now: Duration) -> (Self, CancelStep) {
    match self.lapse(now).unwrap_or(self) {
      Self::Recording { started } if now.saturating_sub(started) >= LONG_DICTATION => (
        Self::Asking {
          started,
          asked: now,
        },
        CancelStep::Ask,
      ),
      current @ (Self::Recording { .. } | Self::Asking { .. }) => {
        (current, CancelStep::Cancel)
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const START: Duration = Duration::from_secs(100);

  fn at(millis: u64) -> Duration {
    START + Duration::from_millis(millis)
  }

  #[test]
  fn a_short_dictation_cancels_at_once() {
    let confirm = CancelConfirm::new(START);
    assert_eq!(confirm.press(at(9_999)).1, CancelStep::Cancel);
    assert_eq!(confirm.press(START).1, CancelStep::Cancel);
  }

  #[test]
  fn a_long_dictation_asks_and_a_second_cancel_in_the_window_discards() {
    let (asking, step) = CancelConfirm::new(START).press(at(10_000));
    assert_eq!(step, CancelStep::Ask);
    assert_eq!(asking.deadline(), Some(at(13_000)));
    assert_eq!(asking.lapse(at(12_999)), None);
    assert_eq!(asking.press(at(12_999)).1, CancelStep::Cancel);
  }

  #[test]
  fn an_ask_lapses_after_the_window_and_the_next_cancel_asks_again() {
    let (asking, _) = CancelConfirm::new(START).press(at(20_000));
    let lapsed = asking.lapse(at(23_000));
    assert_eq!(lapsed, Some(CancelConfirm::new(START)));
    assert_eq!(lapsed.and_then(|recording| recording.deadline()), None);
    // A late second press without the lapse applied first asks anew.
    let (again, step) = asking.press(at(23_000));
    assert_eq!(step, CancelStep::Ask);
    assert_eq!(again.deadline(), Some(at(26_000)));
  }

  /// A seeded generator, so every run checks the same sequences.
  struct SplitMix(u64);

  impl SplitMix {
    fn below(&mut self, bound: u64) -> u64 {
      self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
      let mut z = self.0;
      z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
      z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
      (z ^ (z >> 31)) % bound
    }
  }

  /// Random cancels and lapses at random times: a dictation past
  /// [`LONG_DICTATION`] is discarded only by a cancel within
  /// [`CONFIRM_WINDOW`] of an earlier one that asked, so a single cancel
  /// never loses audio; a shorter one is discarded by its first cancel;
  /// and every ask lapses exactly at its window's end.
  #[test]
  fn random_cancels_discard_a_long_dictation_only_when_confirmed() {
    let mut random = SplitMix(0xCA5C_E1C0_F1A4_0001);
    for _sequence in 0..5_000 {
      let mut confirm = CancelConfirm::new(START);
      let mut now = START;
      let mut last_ask: Option<Duration> = None;
      for _step in 0..30 {
        now += Duration::from_millis(random.below(6_000));
        if random.below(2) == 0 {
          let deadline = confirm.deadline();
          match confirm.lapse(now) {
            Some(lapsed) => {
              assert!(deadline.is_some_and(|deadline| now >= deadline));
              confirm = lapsed;
              last_ask = None;
            }
            None => assert!(deadline.is_none_or(|deadline| now < deadline)),
          }
        }
        let (next, step) = confirm.press(now);
        let long = now - START >= LONG_DICTATION;
        let confirmed = last_ask.is_some_and(|asked| now < asked + CONFIRM_WINDOW);
        match step {
          CancelStep::Cancel => {
            assert!(!long || confirmed, "one cancel discarded a long dictation");
            break;
          }
          CancelStep::Ask => {
            assert!(long && !confirmed, "asked when it should have discarded");
            assert_eq!(next.deadline(), Some(now + CONFIRM_WINDOW));
            last_ask = Some(now);
          }
        }
        confirm = next;
      }
    }
  }
}
