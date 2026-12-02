//! How long the user has given no keyboard or pointer input.
//!
//! Both platforms expose this through safe bindings (CoreGraphics' event
//! source state on macOS, `GetLastInputInfo` on Windows), so no `unsafe`
//! code is needed here. Other platforms report nothing.

use std::time::Duration;

// Allow for clock granularity and the time between reading the two clocks.
const IDLE_GROWTH_SLACK: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IdleUnknown {
  Unavailable,
  Implausible,
}

/// The sampler shares one validated reading with both Activity consumers.
#[derive(Default)]
pub(crate) struct IdleTracker {
  last: Option<(Duration, Duration)>,
}

impl IdleTracker {
  pub(crate) fn read(&mut self, now: Duration) -> Result<Duration, IdleUnknown> {
    self.accept(now, since_last_input())
  }

  pub(crate) fn accept(
    &mut self,
    now: Duration,
    idle: Option<Duration>,
  ) -> Result<Duration, IdleUnknown> {
    let idle = idle.ok_or(IdleUnknown::Unavailable)?;
    if self.last.is_some_and(|(previous, previous_idle)| {
      let growth = idle.saturating_sub(previous_idle);
      growth
        > now
          .saturating_sub(previous)
          .saturating_add(IDLE_GROWTH_SLACK)
    }) {
      // Keep the last accepted reading so an outlier cannot validate itself.
      return Err(IdleUnknown::Implausible);
    }
    self.last = Some((now, idle));
    Ok(idle)
  }
}

#[cfg(target_os = "macos")]
fn since_last_input() -> Option<Duration> {
  use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGEventType};

  // kCGAnyInputEventType: every keyboard, pointer and tablet event.
  const ANY_INPUT_EVENT: CGEventType = CGEventType(u32::MAX);
  let seconds = CGEventSource::seconds_since_last_event_type(
    CGEventSourceStateID::CombinedSessionState,
    ANY_INPUT_EVENT,
  );
  Duration::try_from_secs_f64(seconds).ok()
}

#[cfg(target_os = "windows")]
fn since_last_input() -> Option<Duration> {
  let last_input = winsafe::GetLastInputInfo().ok()?;
  // `dwTime` is a 32-bit tick count; the low half of the 64-bit count is
  // the same clock, and wrapping subtraction survives the 49.7-day rollover.
  #[allow(
    clippy::cast_possible_truncation,
    reason = "the low 32 bits are GetTickCount, the clock dwTime uses"
  )]
  let now = winsafe::GetTickCount64() as u32;
  Some(windows_idle(now, last_input.dwTime))
}

#[cfg(any(target_os = "windows", test))]
fn windows_idle(now: u32, last_input: u32) -> Duration {
  const FUTURE_TICK_WINDOW_MS: u32 = 60_000;
  let elapsed = now.wrapping_sub(last_input);
  // A tick slightly ahead of now wraps to almost 49.7 days. A tick just
  // before a genuine rollover still yields a small positive difference.
  if elapsed > u32::MAX - FUTURE_TICK_WINDOW_MS {
    Duration::ZERO
  } else {
    Duration::from_millis(u64::from(elapsed))
  }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn since_last_input() -> Option<Duration> {
  None
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn windows_ticks_distinguish_rollover_future_input_and_long_idle() {
    for (case, now, last_input, expected_ms) in [
      ("normal", 10_000, 9_750, 250),
      ("rollover", 12, u32::MAX - 7, 20),
      ("future", 10_000, 10_010, 0),
      ("future across rollover", u32::MAX - 4, 5, 0),
      ("long idle", 8, 70_000, 4_294_897_304),
    ] {
      assert_eq!(
        windows_idle(now, last_input),
        Duration::from_millis(expected_ms),
        "{case}"
      );
    }
  }

  #[test]
  fn idle_growth_requires_elapsed_time_and_keeps_the_last_good_reading() {
    let ms = Duration::from_millis;
    let known = |millis| Ok(ms(millis));
    let mut tracker = IdleTracker::default();
    for (time, raw, expected) in [
      (0, Some(ms(600_000)), known(600_000)),
      (5_000, Some(ms(605_050)), known(605_050)),
      (10_000, Some(ms(50)), known(50)),
      (15_000, Some(ms(800_000)), Err(IdleUnknown::Implausible)),
      (20_000, Some(ms(805_000)), Err(IdleUnknown::Implausible)),
      (25_000, None, Err(IdleUnknown::Unavailable)),
      (30_000, Some(ms(20_050)), known(20_050)),
      (35_000, Some(Duration::ZERO), known(0)),
    ] {
      assert_eq!(tracker.accept(ms(time), raw), expected, "at {time} ms");
    }
  }
}
