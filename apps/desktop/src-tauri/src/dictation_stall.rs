//! Tells a microphone stream that stopped delivering from one that is only
//! quiet. A microphone delivers buffers whatever it hears: silence, a muted
//! microphone and a paused recording all keep them coming. A driver reset or
//! a computer that slept can end them without an error, so the recording
//! would go on with nothing in it.
//!
//! Counts buffers, never looks at their sound. Pure: the caller hands in the
//! time, so it is tested without a microphone or a clock.

use std::time::Duration;

/// A stream that delivered before has stalled after this long without a
/// buffer. Buffers come about every 10 ms, and a busy computer or a headset
/// changing its mode holds them back for a second or two at most.
pub(crate) const STALLED_AFTER: Duration = Duration::from_secs(3);
/// A fresh stream may take this long to its first buffer: a Bluetooth
/// headset connects its microphone only then, which takes seconds.
pub(crate) const FIRST_BUFFER_WITHIN: Duration = Duration::from_secs(8);
/// After the computer slept, its devices may take this long to come back.
pub(crate) const BACK_AFTER_SLEEP: Duration = Duration::from_secs(5);
/// Looks come several times a second. A longer gap between two means the
/// computer slept or was too busy to run anything, and says nothing about
/// the stream.
const MISSED_LOOKS: Duration = Duration::from_secs(1);

/// When a look was taken, on both clocks: the monotonic one stands still
/// while some systems sleep, and the wall clock may be set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Moment {
  pub(crate) monotonic: Duration,
  pub(crate) wall: Duration,
}

impl Moment {
  /// The longer of the two clocks' times since `earlier`.
  fn since(self, earlier: Self) -> Duration {
    self
      .monotonic
      .saturating_sub(earlier.monotonic)
      .max(self.wall.saturating_sub(earlier.wall))
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Flow {
  /// Buffers arrive, or it is too early to say they do not.
  Alive,
  Stalled,
}

/// Watches one open stream from its opening on.
#[derive(Debug)]
pub(crate) struct StallWatch {
  last: Moment,
  buffers: u64,
  /// The monotonic time the wait for the next buffer began.
  waiting_since: Duration,
  patience: Duration,
}

impl StallWatch {
  /// A stream opened at `now`, when `buffers` had arrived before it.
  pub(crate) const fn new(now: Moment, buffers: u64) -> Self {
    Self {
      last: now,
      buffers,
      waiting_since: now.monotonic,
      patience: FIRST_BUFFER_WITHIN,
    }
  }

  /// Looks at the stream at `now`, `buffers` having arrived in all.
  pub(crate) fn look(&mut self, now: Moment, buffers: u64) -> Flow {
    let gap = now.since(self.last);
    let arrived = buffers != self.buffers;
    self.last = now;
    self.buffers = buffers;
    if arrived {
      self.patience = STALLED_AFTER;
    }
    if gap >= MISSED_LOOKS {
      self.patience = self.patience.max(BACK_AFTER_SLEEP);
    }
    if arrived || gap >= MISSED_LOOKS {
      self.waiting_since = now.monotonic;
    }
    if now.monotonic.saturating_sub(self.waiting_since) >= self.patience {
      Flow::Stalled
    } else {
      Flow::Alive
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// How often the capture thread looks, with and without a level meter,
  /// and on a computer that is slow to run it.
  const LOOK_EVERY: [Duration; 4] = [
    Duration::from_millis(33),
    Duration::from_millis(250),
    Duration::from_millis(400),
    Duration::from_millis(900),
  ];
  const HOUR: Duration = Duration::from_secs(3_600);

  /// A stream and the clocks it is watched by.
  struct Watched {
    watch: StallWatch,
    now: Moment,
    buffers: u64,
  }

  impl Watched {
    fn opened() -> Self {
      let now = Moment {
        monotonic: HOUR,
        wall: HOUR * 1_000,
      };
      Self {
        watch: StallWatch::new(now, 0),
        now,
        buffers: 0,
      }
    }

    fn pass(&mut self, time: Duration) {
      self.now.monotonic += time;
      self.now.wall += time;
    }

    /// Looks every `every` for `time`, a buffer arriving between each two
    /// looks while `delivering`; how long until the stream had stalled.
    fn run(
      &mut self,
      time: Duration,
      every: Duration,
      delivering: bool,
    ) -> Option<Duration> {
      let mut passed = Duration::ZERO;
      while passed + every <= time {
        self.pass(every);
        passed += every;
        self.buffers += u64::from(delivering);
        if self.watch.look(self.now, self.buffers) == Flow::Stalled {
          return Some(passed);
        }
      }
      None
    }
  }

  #[test]
  fn a_stream_that_stops_delivering_is_noticed_within_seconds() {
    for every in LOOK_EVERY {
      for heard in [Duration::from_secs(1), Duration::from_secs(300)] {
        let mut stream = Watched::opened();
        assert_eq!(stream.run(heard, every, true), None);
        let noticed = stream
          .run(HOUR, every, false)
          .expect("a stream without buffers stalls");
        assert!(noticed >= STALLED_AFTER, "too early: {noticed:?}");
        assert!(noticed < STALLED_AFTER + every, "too late: {noticed:?}");
      }
    }
  }

  #[test]
  fn a_stream_that_keeps_delivering_never_stalls_whatever_it_hears() {
    for every in LOOK_EVERY {
      let mut stream = Watched::opened();
      assert_eq!(stream.run(HOUR, every, true), None);
    }
  }

  #[test]
  fn a_short_hold_up_is_no_stall() {
    for every in LOOK_EVERY {
      let mut stream = Watched::opened();
      for _ in 0..20 {
        assert_eq!(stream.run(Duration::from_secs(2), every, true), None);
        let hold_up = STALLED_AFTER - Duration::from_millis(1);
        assert_eq!(stream.run(hold_up, every, false), None);
      }
    }
  }

  #[test]
  fn a_slow_start_is_waited_for_and_a_dead_one_is_not() {
    for every in LOOK_EVERY {
      let mut slow = Watched::opened();
      let start = FIRST_BUFFER_WITHIN - Duration::from_millis(1);
      assert_eq!(slow.run(start, every, false), None);
      assert_eq!(slow.run(Duration::from_secs(60), every, true), None);

      let noticed = Watched::opened()
        .run(HOUR, every, false)
        .expect("a stream that never starts stalls");
      assert!((FIRST_BUFFER_WITHIN..FIRST_BUFFER_WITHIN + every).contains(&noticed));
    }
  }

  #[test]
  fn a_computer_that_slept_gets_time_to_bring_its_microphone_back() {
    let every = Duration::from_millis(250);
    let night = HOUR * 8;
    // Some systems stop the monotonic clock while they sleep.
    for monotonic_sleeps in [false, true] {
      // Slept while the stream delivered, and just before it would have
      // counted as stalled.
      for silent in [Duration::ZERO, STALLED_AFTER - every] {
        let asleep = |stream: &mut Watched| {
          assert_eq!(stream.run(Duration::from_secs(5), every, true), None);
          assert_eq!(stream.run(silent, every, false), None);
          stream.now.wall += night;
          if !monotonic_sleeps {
            stream.now.monotonic += night;
          }
        };
        let back = BACK_AFTER_SLEEP - every;
        let mut stream = Watched::opened();
        asleep(&mut stream);
        assert_eq!(stream.run(back, every, false), None);
        assert_eq!(stream.run(Duration::from_secs(60), every, true), None);

        let mut stream = Watched::opened();
        asleep(&mut stream);
        let noticed = stream
          .run(HOUR, every, false)
          .expect("a microphone that did not come back stalls");
        assert!(noticed <= BACK_AFTER_SLEEP + every, "too late: {noticed:?}");
      }
    }
  }

  #[test]
  fn setting_the_wall_clock_back_changes_nothing() {
    let every = Duration::from_millis(250);
    let mut stream = Watched::opened();
    assert_eq!(stream.run(Duration::from_secs(5), every, true), None);
    stream.now.wall -= HOUR;
    let noticed = stream.run(HOUR, every, false);
    assert_eq!(noticed, Some(STALLED_AFTER));
  }

  #[test]
  fn a_reopened_stream_is_watched_from_its_own_opening() {
    let every = Duration::from_millis(250);
    let mut stream = Watched::opened();
    stream.run(Duration::from_secs(5), every, true);
    assert!(stream.run(HOUR, every, false).is_some());
    stream.watch = StallWatch::new(stream.now, stream.buffers);
    let start = FIRST_BUFFER_WITHIN - every;
    assert_eq!(stream.run(start, every, false), None);
    assert_eq!(stream.run(Duration::from_secs(60), every, true), None);
    assert_eq!(stream.run(HOUR, every, false), Some(STALLED_AFTER));
  }
}
