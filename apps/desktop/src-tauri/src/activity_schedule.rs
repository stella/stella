//! When the Activity sampler takes its next sample.
//!
//! Samples come on a steady cadence, which also catches a window or tab
//! change inside one app. When the system says another app came to the
//! front, one more sample follows shortly after, so the switch lands within
//! a fraction of a second instead of up to a whole interval late. A burst of
//! switches (clicking through several windows) gives one sample once it
//! settles, and never later than a bound after the first switch.
//!
//! Times are readings of one monotonic clock (`activity::monotonic_now`),
//! so the schedule never reads a clock itself.
//!
//! Approach informed by screenpipe (MIT).

use std::time::Duration;

/// How long the front must stay put after a switch before it is sampled.
pub(crate) const SWITCH_SETTLE: Duration = Duration::from_millis(250);
/// The latest a switch is sampled after the first one of a burst.
pub(crate) const SWITCH_MAX_DELAY: Duration = Duration::from_secs(1);

/// Why a sample is taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SampleTrigger {
  /// The steady cadence.
  Poll,
  /// Another app came to the front.
  AppSwitch,
}

#[derive(Debug, Clone, Copy)]
struct PendingSwitch {
  first: Duration,
  last: Duration,
}

impl PendingSwitch {
  fn due(self) -> Duration {
    (self.last + SWITCH_SETTLE).min(self.first + SWITCH_MAX_DELAY)
  }
}

#[derive(Debug)]
pub(crate) struct SampleSchedule {
  interval: Duration,
  next_poll: Duration,
  switch: Option<PendingSwitch>,
}

impl SampleSchedule {
  /// The first poll comes one `interval` after `now`.
  pub(crate) fn new(now: Duration, interval: Duration) -> Self {
    Self {
      interval,
      next_poll: now + interval,
      switch: None,
    }
  }

  /// Another app came to the front at `at`.
  pub(crate) fn app_switched(&mut self, at: Duration) {
    self.switch = Some(match self.switch {
      Some(pending) => PendingSwitch {
        first: pending.first,
        last: pending.last.max(at),
      },
      None => PendingSwitch {
        first: at,
        last: at,
      },
    });
  }

  /// When the next sample is due.
  pub(crate) fn next_due(&self) -> Duration {
    self
      .switch
      .map_or(self.next_poll, |pending| pending.due().min(self.next_poll))
  }

  /// The sample due at `now`, if any. A poll also covers a pending switch.
  /// The cadence counts from the poll, whatever switches came between, so
  /// polls stay `interval` apart.
  pub(crate) fn take_due(&mut self, now: Duration) -> Option<SampleTrigger> {
    if now >= self.next_poll {
      self.next_poll = now + self.interval;
      self.switch = None;
      return Some(SampleTrigger::Poll);
    }
    if self.switch.is_some_and(|pending| now >= pending.due()) {
      self.switch = None;
      return Some(SampleTrigger::AppSwitch);
    }
    None
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const INTERVAL: Duration = Duration::from_secs(5);
  /// Where the monotonic clock stands when a test starts.
  const BASE: Duration = Duration::from_secs(1_000);

  fn ms(millis: u64) -> Duration {
    BASE + Duration::from_millis(millis)
  }

  /// Every sample the schedule takes from `BASE` to `until` milliseconds,
  /// with switches at `switches`, as the sampler loop drives it.
  fn run(switches: &[u64], until: u64) -> Vec<(u64, SampleTrigger)> {
    let mut schedule = SampleSchedule::new(BASE, INTERVAL);
    let mut switches = switches.iter().copied().peekable();
    let mut samples = Vec::new();
    loop {
      let due = schedule.next_due();
      if let Some(&switch) = switches.peek()
        && ms(switch) < due
      {
        schedule.app_switched(ms(switch));
        switches.next();
        continue;
      }
      let at = u64::try_from((due - BASE).as_millis()).unwrap();
      if at > until {
        return samples;
      }
      if let Some(trigger) = schedule.take_due(due) {
        samples.push((at, trigger));
      }
    }
  }

  #[test]
  fn without_switches_it_polls_on_the_interval() {
    assert_eq!(
      run(&[], 16_000),
      [
        (5_000, SampleTrigger::Poll),
        (10_000, SampleTrigger::Poll),
        (15_000, SampleTrigger::Poll),
      ]
    );
  }

  #[test]
  fn a_switch_is_sampled_once_the_front_settles() {
    assert_eq!(
      run(&[1_000], 11_000),
      [
        (1_250, SampleTrigger::AppSwitch),
        (5_000, SampleTrigger::Poll),
        (10_000, SampleTrigger::Poll),
      ]
    );
  }

  #[test]
  fn a_burst_of_switches_gives_one_sample_after_the_last() {
    assert_eq!(
      run(&[1_000, 1_100, 1_200, 1_300], 4_000),
      [(1_550, SampleTrigger::AppSwitch)]
    );
  }

  #[test]
  fn an_endless_burst_is_still_sampled_within_the_bound() {
    // A switch every 200 ms never lets the front settle.
    let switches: Vec<u64> = (0..20).map(|step| 1_000 + step * 200).collect();
    assert_eq!(
      run(&switches, 4_900),
      [
        (2_000, SampleTrigger::AppSwitch),
        (3_000, SampleTrigger::AppSwitch),
        (4_000, SampleTrigger::AppSwitch),
      ]
    );
  }

  #[test]
  fn a_poll_due_first_covers_the_pending_switch() {
    assert_eq!(run(&[4_900], 9_000), [(5_000, SampleTrigger::Poll)]);
  }

  #[test]
  fn switches_never_move_the_poll_cadence() {
    let samples = run(&[2_000, 7_000, 12_500], 20_000);
    let polls: Vec<u64> = samples
      .iter()
      .filter(|(_, trigger)| *trigger == SampleTrigger::Poll)
      .map(|(at, _)| *at)
      .collect();
    assert_eq!(polls, [5_000, 10_000, 15_000, 20_000]);
    assert_eq!(samples.len(), 7);
  }

  #[test]
  fn a_late_poll_restarts_the_cadence_from_when_it_ran() {
    let mut schedule = SampleSchedule::new(BASE, INTERVAL);
    // The sampler was held up (or the computer slept) for a minute.
    assert_eq!(schedule.take_due(ms(60_000)), Some(SampleTrigger::Poll));
    assert_eq!(schedule.next_due(), ms(65_000));
    assert_eq!(schedule.take_due(ms(64_999)), None);
  }
}
