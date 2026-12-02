//! Ported from screenpipe's crates/screenpipe-meeting-eval/src/lib.rs at commit 892199f7 (MIT, see NOTICE).
//! Ported from screenpipe's crates/screenpipe-meeting-eval/src/bin/eval_state.rs at commit 892199f7 (MIT, see NOTICE).

#![expect(
  clippy::print_stdout,
  reason = "the replay test prints its measurement table"
)]

use super::{
  tests::{active, at, recording_manager},
  *,
};
use crate::activity_calls::ConsentRecord;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Platform {
  Macos,
  Windows,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum App {
  Teams,
  Zoom,
  Chrome,
}

impl App {
  fn capture_process(self) -> &'static str {
    match self {
      Self::Teams => "com.microsoft.teams2.helper",
      Self::Zoom => "us.zoom.xos",
      Self::Chrome => "com.google.Chrome.helper",
    }
  }

  fn consent_key(self) -> (&'static str, bool) {
    match self {
      Self::Teams => ("MSTeams_8wekyb3d8bbwe", true),
      Self::Zoom => ("C:#Program Files#Zoom#bin#Zoom.exe", false),
      Self::Chrome => (
        "C:#Program Files#Google#Chrome#Application#chrome.exe",
        false,
      ),
    }
  }

  fn identifier(self, platform: Platform) -> &'static str {
    match (self, platform) {
      (Self::Teams, Platform::Macos) => "com.microsoft.teams2",
      (Self::Zoom, Platform::Macos) => "us.zoom.xos",
      (Self::Chrome, Platform::Macos) => "com.google.Chrome",
      (Self::Teams, Platform::Windows) => "ms-teams.exe",
      (Self::Zoom, Platform::Windows) => "Zoom.exe",
      (Self::Chrome, Platform::Windows) => "chrome.exe",
    }
  }
}

struct Span {
  app: App,
  start: u64,
  end: u64,
}

const fn span(app: App, start: u64, end: u64) -> Span {
  Span { app, start, end }
}

struct Fixture {
  name: &'static str,
  mic: &'static [Span],
  truth: &'static [Span],
  // Each event switches between an editor and the mic client's window.
  switches: &'static [u64],
  end: u64,
  sleep: Option<(u64, u64)>,
  last_input: Option<u64>,
  limits: [Metrics; 2],
}

impl Fixture {
  fn mic_at(
    &self,
    platform: Platform,
    now: Duration,
    detector: &mut CallDetector,
  ) -> Option<Call> {
    let second = now.as_secs();
    match platform {
      Platform::Macos => {
        let processes: Vec<_> = self
          .mic
          .iter()
          .filter(|span| (span.start..span.end).contains(&second))
          .map(|span| span.app.capture_process())
          .collect();
        detector.replay_macos_poll(&processes)
      }
      Platform::Windows => {
        let records: Vec<_> = [App::Teams, App::Zoom, App::Chrome]
          .into_iter()
          .filter_map(|app| {
            let (name, packaged) = app.consent_key();
            let span = self
              .mic
              .iter()
              .rev()
              .find(|span| span.app == app && span.start <= second)?;
            // Consent Store uses FILETIME ticks. A zero stop means the
            // latest capture is ongoing; closed records remain in the store.
            let filetime = |s| 134_405_136_000_000_000 + s * 10_000_000;
            Some(ConsentRecord {
              name: name.into(),
              packaged,
              last_used_start: Some(filetime(span.start)),
              last_used_stop: Some(if second < span.end {
                0
              } else {
                filetime(span.end)
              }),
            })
          })
          .collect();
        detector.replay_windows_poll(&records)
      }
    }
  }
}

#[derive(Clone, Copy, Debug, Default)]
struct Metrics {
  start_ms: u64,
  end_ms: u64,
  missed: usize,
  false_starts: usize,
  duration_ms: u64,
}

impl Metrics {
  fn add(&mut self, other: Self) {
    self.start_ms += other.start_ms;
    self.end_ms += other.end_ms;
    self.missed += other.missed;
    self.false_starts += other.false_starts;
    self.duration_ms += other.duration_ms;
  }

  fn within(self, limit: Self) -> bool {
    self.start_ms <= limit.start_ms
      && self.end_ms <= limit.end_ms
      && self.missed <= limit.missed
      && self.false_starts <= limit.false_starts
      && self.duration_ms <= limit.duration_ms
  }

  fn print(self, platform: &str, name: &str) {
    println!(
      "MEASURE {platform:<7} {name:<26} {:>9.3} {:>9.3} {:>6} {:>6} {:>11.3}",
      self.start_ms as f64 / 1000.0,
      self.end_ms as f64 / 1000.0,
      self.missed,
      self.false_starts,
      self.duration_ms as f64 / 1000.0,
    );
  }
}

const fn limits(
  start_ms: u64,
  end_ms: u64,
  missed: usize,
  false_starts: usize,
  duration_ms: u64,
) -> Metrics {
  Metrics {
    start_ms,
    end_ms,
    missed,
    false_starts,
    duration_ms,
  }
}

const FIXTURES: &[Fixture] = &[
  Fixture {
    name: "plain call",
    mic: &[span(App::Teams, 7, 32)],
    truth: &[span(App::Teams, 7, 32)],
    switches: &[9, 16, 36],
    end: 50,
    sleep: None,
    last_input: None,
    limits: [limits(3_000, 4_250, 0, 0, 1_250); 2],
  },
  Fixture {
    name: "headset reconnect",
    mic: &[span(App::Teams, 7, 22), span(App::Teams, 37, 57)],
    truth: &[span(App::Teams, 7, 57)],
    switches: &[8, 41],
    end: 70,
    sleep: None,
    last_input: None,
    limits: [limits(3_000, 3_000, 0, 1, 15_000); 2],
  },
  Fixture {
    name: "mute and listen",
    // The muted client retains the device. Input goes idle during the call.
    mic: &[span(App::Teams, 7, 332)],
    truth: &[span(App::Teams, 7, 332)],
    switches: &[9],
    end: 350,
    sleep: None,
    last_input: Some(11),
    limits: [limits(3_000, 3_000, 0, 0, 0); 2],
  },
  Fixture {
    name: "two clients at once",
    mic: &[span(App::Teams, 7, 42), span(App::Zoom, 12, 27)],
    truth: &[span(App::Teams, 7, 42), span(App::Zoom, 12, 27)],
    switches: &[9, 14, 21],
    end: 55,
    sleep: None,
    last_input: None,
    limits: [limits(3_000, 3_000, 1, 0, 15_000); 2],
  },
  Fixture {
    name: "sleep during call",
    mic: &[span(App::Teams, 7, 88)],
    // The call stays connected. Only the awake intervals are recordable.
    truth: &[span(App::Teams, 7, 26), span(App::Teams, 66, 88)],
    switches: &[9, 77],
    end: 105,
    sleep: Some((26, 66)),
    last_input: None,
    limits: [
      limits(7_000, 3_000, 0, 0, 6_000),
      limits(3_000, 4_000, 0, 0, 7_000),
    ],
  },
  Fixture {
    name: "meeting-site dictation",
    // Brief and sustained dictation on a meeting site. Main observes the
    // browser's mic ownership and does not receive the loaded site here.
    mic: &[span(App::Chrome, 7, 19), span(App::Chrome, 27, 49)],
    truth: &[],
    switches: &[8, 11, 13, 16, 18, 20, 46, 48],
    end: 60,
    sleep: None,
    last_input: None,
    limits: [limits(0, 0, 0, 1, 5_000); 2],
  },
  Fixture {
    name: "background browser call",
    mic: &[span(App::Chrome, 7, 52)],
    truth: &[span(App::Chrome, 7, 52)],
    switches: &[6, 11],
    end: 65,
    sleep: None,
    last_input: None,
    limits: [limits(18_000, 3_000, 0, 0, 15_000); 2],
  },
  Fixture {
    name: "very short call",
    mic: &[span(App::Teams, 16, 19)],
    truth: &[span(App::Teams, 16, 19)],
    switches: &[17],
    end: 30,
    sleep: None,
    last_input: None,
    limits: [limits(0, 0, 1, 0, 3_000); 2],
  },
];

impl Fixture {
  fn replay(&self, platform: Platform) -> Metrics {
    let mut manager = recording_manager();
    let mut detector = CallDetector::default();
    let seconds = Duration::from_secs;
    let mut schedule = SampleSchedule::new(Duration::ZERO, SAMPLE_INTERVAL);
    let mut switches = self.switches.iter().copied().map(seconds).peekable();
    let mut editor_in_front = true;
    let wall = |now| at(0) + chrono::Duration::from_std(now).unwrap();
    let wall_for_due = |due| {
      let Some((sleep, wake)) = self
        .sleep
        .map(|(sleep, wake)| (seconds(sleep), seconds(wake)))
      else {
        return due;
      };
      match platform {
        Platform::Macos if due >= sleep => due + (wake - sleep),
        Platform::Windows if (sleep..wake).contains(&due) => wake,
        _ => due,
      }
    };
    let clock = |now| match (platform, self.sleep) {
      (Platform::Macos, Some((sleep, wake))) if now >= seconds(wake) => {
        now - seconds(wake - sleep)
      }
      _ => now,
    };
    loop {
      let now = wall_for_due(schedule.next_due());
      if let Some(&event) = switches.peek()
        && event <= now
      {
        editor_in_front = !editor_in_front;
        schedule.app_switched(clock(event));
        switches.next();
        continue;
      }
      if now > seconds(self.end) {
        break;
      }
      let trigger = schedule.take_due(clock(now)).unwrap();
      let call = call_for_trigger(&mut detector, trigger, |detector| {
        self.mic_at(platform, now, detector)
      });
      let idle = self
        .last_input
        .map_or(Duration::ZERO, |last| now.saturating_sub(seconds(last)));
      let (idle, observation) = match call {
        Some(call) => (
          Duration::ZERO,
          Observation::Call {
            identifier: call.identifier,
            name: call.name,
            window_title: None,
            privacy: CapturedWindowPrivacy::Ordinary,
          },
        ),
        None if idle >= IDLE_THRESHOLD => (
          idle,
          Observation::Idle {
            idle,
            display: GapDisplay::StayedOn,
          },
        ),
        None => {
          let foreground = if editor_in_front {
            "editor"
          } else {
            self.mic[0].app.identifier(platform)
          };
          (idle, active(foreground))
        }
      };
      let now_wall = wall(now);
      manager
        .commit_observation(ObservationCommit {
          generation: manager.observation_generation,
          enabled: true,
          now: now_wall,
          monotonic: clock(now),
          idle: Some(idle),
          observation,
          partition: partition_in(&Local, now_wall),
        })
        .expect("recording accepts the logical sample");
    }
    manager.stop(wall(seconds(self.end))).unwrap();
    self.measure(
      platform,
      manager
        .days
        .values()
        .flatten()
        .filter(|segment| segment.call),
    )
  }

  fn measure<'a>(
    &self,
    platform: Platform,
    recorded: impl Iterator<Item = &'a ActivitySegment>,
  ) -> Metrics {
    let mut metrics = Metrics::default();
    let mut matches = vec![Vec::new(); self.truth.len()];
    let millis =
      |date: DateTime<Utc>| u64::try_from((date - at(0)).num_milliseconds()).unwrap();
    for segment in recorded {
      let start = millis(segment.start);
      let end = millis(segment.end);
      // A recorded segment belongs to the same-app truth interval it
      // overlaps the most. Keep split segments together for duration scoring.
      let best = self
        .truth
        .iter()
        .enumerate()
        .filter(|(_, span)| span.app.identifier(platform) == segment.app_identifier)
        .map(|(index, span)| {
          (
            index,
            end
              .min(span.end * 1000)
              .saturating_sub(start.max(span.start * 1000)),
          )
        })
        .filter(|(_, overlap)| *overlap > 0)
        .max_by_key(|(_, overlap)| *overlap);
      if let Some((index, _)) = best {
        matches[index].push((start, end));
      } else {
        metrics.false_starts += 1;
        metrics.duration_ms += end - start;
      }
    }
    for (truth, segments) in self.truth.iter().zip(matches) {
      let start = truth.start * 1000;
      let end = truth.end * 1000;
      if let (Some(first), Some(last)) = (segments.first(), segments.last()) {
        metrics.start_ms += start.abs_diff(first.0);
        metrics.end_ms += end.abs_diff(last.1);
        metrics.false_starts += segments.len() - 1;
      } else {
        metrics.missed += 1;
      }
      let recorded_duration = segments.iter().map(|(start, end)| end - start).sum();
      metrics.duration_ms += (end - start).abs_diff(recorded_duration);
    }
    metrics
  }
}

#[test]
fn call_replay_bounds_recorded_call_errors() {
  // Per-fixture ceilings also bound the summed errors and prevent one
  // fixture's improvement from masking another fixture's regression.
  let mut failures = Vec::new();
  let mut overall = Metrics::default();
  println!(
    "MEASURE source  fixture                    start (s)   end (s) missed  false abs dur (s)"
  );
  for (index, (platform, name)) in
    [(Platform::Macos, "macOS"), (Platform::Windows, "Windows")]
      .into_iter()
      .enumerate()
  {
    let mut total = Metrics::default();
    for fixture in FIXTURES {
      let metrics = fixture.replay(platform);
      let limit = fixture.limits[index];
      metrics.print(name, fixture.name);
      if !metrics.within(limit) {
        failures.push(format!(
          "{name}/{}: {metrics:?} exceeds {limit:?}",
          fixture.name
        ));
      }
      total.add(metrics);
    }
    total.print(name, "total");
    overall.add(total);
  }
  overall.print("both", "overall");
  assert!(failures.is_empty(), "{}", failures.join("\n"));
}
