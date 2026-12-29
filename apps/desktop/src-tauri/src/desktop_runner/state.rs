//! The runner's connection state and the delay between attempts.

use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RunnerState {
  /// No runner runs.
  Off,
  /// No linked account to connect with.
  SignedOut,
  Connecting {
    attempt: u32,
  },
  /// The API took the socket; the runner says hello, waits for `welcome` and
  /// resends what the API has not stored.
  Resuming,
  Connected,
  Retrying {
    attempt: u32,
    retry_in_ms: u64,
  },
  /// The API no longer accepts this app's protocol; an app update is needed.
  /// The socket stays closed until then.
  UpgradeRequired {
    minimum_protocol: Option<u32>,
    current_protocol: Option<u32>,
  },
  /// Another socket of this installation took over; this one stays closed.
  Replaced,
}

/// Exponential backoff with equal jitter: attempt `n` waits between half and
/// all of `min(cap, base * 2^n)`.
#[derive(Debug, Clone)]
pub(crate) struct Backoff {
  base: Duration,
  cap: Duration,
  attempt: u32,
}

impl Backoff {
  pub(crate) fn new(base: Duration, cap: Duration) -> Self {
    Self {
      base,
      cap,
      attempt: 0,
    }
  }

  pub(crate) fn attempt(&self) -> u32 {
    self.attempt
  }

  /// The delay before the next attempt; `unit` is uniform in `[0, 1)`.
  pub(crate) fn next_delay(&mut self, unit: f64) -> Duration {
    self.next_delay_within(self.cap, unit)
  }

  /// As `next_delay`, with `cap` in place of its own.
  pub(crate) fn next_delay_within(&mut self, cap: Duration, unit: f64) -> Duration {
    let ceiling = self
      .base
      .checked_mul(1_u32.checked_shl(self.attempt.min(31)).unwrap_or(u32::MAX))
      .map_or(cap, |delay| delay.min(cap));
    self.attempt = self.attempt.saturating_add(1);
    let half = ceiling / 2;
    half + half.mul_f64(unit.clamp(0.0, 1.0))
  }

  pub(crate) fn reset(&mut self) {
    self.attempt = 0;
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn delays_double_up_to_the_cap_and_jitter_stays_within_the_upper_half() {
    let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_secs(60));
    let mut ceilings = Vec::new();
    for _ in 0..10 {
      let mut low = backoff.clone();
      let mut high = backoff.clone();
      let least = low.next_delay(0.0);
      let most = high.next_delay(1.0);
      let delay = backoff.next_delay(0.5);
      assert!(least <= delay && delay <= most);
      assert_eq!(least * 2, most);
      ceilings.push(most.as_secs());
    }
    assert_eq!(ceilings, [1, 2, 4, 8, 16, 32, 60, 60, 60, 60]);
    assert_eq!(backoff.attempt(), 10);
    backoff.reset();
    assert_eq!(backoff.next_delay(1.0), Duration::from_secs(1));
  }

  #[test]
  fn a_wait_with_its_own_cap_grows_past_the_usual_one() {
    let usual = Duration::from_secs(60);
    let longer = Duration::from_secs(300);
    let mut backoff = Backoff::new(Duration::from_secs(1), usual);
    for _ in 0..10 {
      backoff.next_delay_within(longer, 1.0);
    }
    assert_eq!(backoff.next_delay_within(longer, 1.0), longer);
    assert_eq!(backoff.next_delay(1.0), usual);
  }

  #[test]
  fn a_long_outage_never_overflows() {
    let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_secs(300));
    for _ in 0..200 {
      assert!(backoff.next_delay(1.0) <= Duration::from_secs(300));
    }
  }
}
