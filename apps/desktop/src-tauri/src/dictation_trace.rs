//! The local log's account of each dictation: how long its steps took and
//! how it ended, so a slow dictation, or one that was kept in clipboard
//! history but not typed, can be explained from `desktop.log`.
//!
//! A line names ids, kinds, counts and durations only: never audio, the
//! transcript, window titles or the text before the cursor. Lines follow the
//! `desktop timing window=… span=… duration_ms=…` shape of the clipboard's
//! spans, but they stay on this computer: `desktop_telemetry` also sends
//! clipboard spans to the analytics sink while reporting is on, and nothing
//! here is queued for it, since these lines describe dictation settings
//! (where speech is transcribed, with which model) that its payload does not
//! carry.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine trace dictations"
  )
)]

use std::{
  fmt,
  time::{Duration, Instant},
};

use crate::{
  dictation::Failed,
  dictation_cloud::Destination,
  dictation_focus::Moved,
  dictation_hold_key::GlobeKey,
  dictation_live::Tally,
  dictation_local_cleanup::{End, LocalSkip, Missed, Run, Side},
  dictation_models::ListRead,
};

/// Model ids come from the server's list: anything but these characters is
/// replaced, so a line stays one token per field.
const MAX_MODEL_ID_CHARS: usize = 64;

/// How AI cleanup went for one dictation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cleanup {
  /// Turned off: the transcript is typed as it is.
  Off,
  Applied,
  /// Applied by an API that refused the speaker's instructions: cleaned
  /// without them.
  AppliedWithoutInstructions,
  /// Refused, failed or implausible: the transcript is typed.
  Skipped,
  /// The speaker pressed Escape to have the transcript typed as heard.
  SkippedBySpeaker,
  TimedOut,
  /// Longer than cleanup accepts: the transcript is typed.
  TooLong,
}

/// What this computer and stella AI each did for one cleanup, and which of
/// them wrote the text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupSides {
  pub answered: Option<Side>,
  pub computer: Run<LocalSkip>,
  /// `None` when stella AI was not asked.
  pub cloud: Option<CloudRun>,
}

/// stella AI's part: how long it ran, and whether it answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloudRun {
  pub took: Duration,
  pub end: CloudEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudEnd {
  Answered,
  Failed,
  TimedOut,
  /// The other side answered first, the speaker skipped cleanup, or the time
  /// ran out.
  Stopped,
}

/// How a dictation ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
  Typed,
  Pasted,
  /// No speech, or a transcript with no words: nothing to type.
  Empty,
  /// A tap, a shortcut on the hold key, or dictation turned off meanwhile.
  Cancelled,
  Failed(Failed),
}

/// Only the delivery mechanism and timings belong in the local log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypingReason {
  Preference,
  Remote,
  SnapshotUnavailable,
  Preparation,
  HistoryBusy,
  ClipboardReplaced,
  EarlyRead,
  #[cfg(any(target_os = "windows", test))]
  UnknownShortcut,
  #[cfg(target_os = "windows")]
  ClipboardBusy,
  #[cfg(target_os = "windows")]
  ShortcutBlocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardEnd {
  Restored,
  Left,
  Replaced,
  RestoreFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Method {
  #[default]
  Refused,
  Typed(TypingReason),
  Pasted {
    /// Slowest observed post-shortcut read across the runs.
    read: Option<Duration>,
    early_read: bool,
    clipboard: ClipboardEnd,
  },
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct InsertionTrace {
  pub focus_read: Option<Duration>,
  pub method: Method,
  /// True only when an external copy arrived mid-dictation (after at least
  /// one run was pasted) and a non-password guard refused typing the rest.
  pub paste_replaced_refused: bool,
}

/// How the dictation microphone is connected, without naming the device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionKind {
  BuiltIn,
  Bluetooth,
  Other,
}

/// How a Bluetooth start-cue wait ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BluetoothOutcome {
  Sound,
  Cap,
  Retired,
  Ended,
}

/// Bluetooth start-cue wait summary: numbers and connection kind only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BluetoothStart {
  pub waited_ms: u128,
  pub outcome: BluetoothOutcome,
  pub silence_dbfs: Option<i32>,
}

/// One line of the local log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
  /// Press until the microphone was running and delivered its first buffer.
  Start {
    /// Time from key press until the microphone stream was playing.
    mic_ready: Duration,
    /// Time from key press until the first audio buffer arrived; `None` if
    /// recording ended before any buffer arrived.
    first_buffer: Option<Duration>,
    /// Time from key press until the first non-zero audio sample arrived
    /// (`stream_signal`); `None` if recording ended with only zeros or no
    /// buffers.
    first_sound: Option<Duration>,
    /// How the microphone is connected; never a device name.
    connection: ConnectionKind,
  },
  /// Press until release.
  Hold {
    duration: Duration,
    audio: Duration,
    /// Stretches cut at a pause while the key was down.
    stretches: usize,
    /// The system's own setting for the globe key, read raw, while the
    /// hold key is fn; `None` while another key is used.
    globe_key: Option<GlobeKey>,
    /// Start-cue wait summary when recording started on Bluetooth.
    bluetooth_start: Option<BluetoothStart>,
  },
  /// Release until the transcript was ready.
  Transcribe {
    duration: Duration,
    destination: Destination,
    /// The model that answered last: stella AI's, or this computer's once
    /// a stella AI failure fell back to it.
    model: Option<String>,
    /// When stella AI's model list was at hand, and whether it was read
    /// again after the model was refused; `None` without a request.
    model_list: Option<(ListRead, bool)>,
    tally: Tally,
  },
  /// The cleanup round trip; zero while cleanup is off.
  Cleanup {
    duration: Duration,
    cleanup: Cleanup,
    /// What each side did; `None` when neither was asked.
    sides: Option<CleanupSides>,
  },
  /// The text was ready until it was typed, or refused.
  Insert {
    duration: Duration,
    /// The focus read right before typing; about a second means the main
    /// thread did not answer in time.
    trace: InsertionTrace,
    kept_in_history: bool,
  },
  /// Press until the end, and how it ended.
  End {
    duration: Duration,
    outcome: Outcome,
    /// What differed between the focus at the press and before typing.
    moved: Option<Moved>,
  },
}

impl Line {
  const fn span(&self) -> &'static str {
    match self {
      Self::Start { .. } => "DictationStart",
      Self::Hold { .. } => "DictationHold",
      Self::Transcribe { .. } => "DictationTranscribe",
      Self::Cleanup { .. } => "DictationCleanup",
      Self::Insert { .. } => "DictationInsert",
      Self::End { .. } => "DictationEnd",
    }
  }

  const fn duration(&self) -> Duration {
    match self {
      Self::Start {
        mic_ready,
        first_buffer,
        first_sound,
        ..
      } => match first_sound {
        Some(first_sound) => *first_sound,
        None => match first_buffer {
          Some(first_buffer) => *first_buffer,
          None => *mic_ready,
        },
      },
      Self::Hold { duration, .. }
      | Self::Transcribe { duration, .. }
      | Self::Cleanup { duration, .. }
      | Self::Insert { duration, .. }
      | Self::End { duration, .. } => *duration,
    }
  }

  /// Writes the line to the local log, and nowhere else.
  pub fn log(&self) {
    tracing::info!("desktop timing {self}");
  }
}

const fn millis(duration: Duration) -> u128 {
  duration.as_millis()
}

const fn destination(destination: Destination) -> &'static str {
  match destination {
    Destination::Local => "Local",
    Destination::Cloud => "StellaAi",
  }
}

fn model_token(model: &str) -> String {
  model
    .chars()
    .take(MAX_MODEL_ID_CHARS)
    .map(|character| {
      if character.is_ascii_alphanumeric() || "._:/-".contains(character) {
        character
      } else {
        '_'
      }
    })
    .collect()
}

fn write_sides(f: &mut fmt::Formatter<'_>, sides: &CleanupSides) -> fmt::Result {
  match sides.answered {
    Some(side) => write!(f, " answered_by={side:?}")?,
    None => write!(f, " answered_by=None")?,
  }
  let Run { took, end } = &sides.computer;
  match end {
    End::Failed(LocalSkip::NotChosen) => write!(f, " computer=NotChosen")?,
    End::Failed(LocalSkip::Missed(Missed { reason, warm })) => write!(
      f,
      " computer={reason:?} computer_warm={warm} computer_ms={}",
      millis(*took)
    )?,
    End::Answered => {
      write!(
        f,
        " computer=Answered computer_warm=true computer_ms={}",
        millis(*took)
      )?;
    }
    // Whether a warm process had taken it is not known by then.
    End::Stopped => write!(f, " computer=Stopped computer_ms={}", millis(*took))?,
  }
  match sides.cloud {
    Some(CloudRun { took, end }) => {
      write!(f, " cloud={end:?} cloud_ms={}", millis(took))
    }
    None => write!(f, " cloud=NotAsked"),
  }
}

impl fmt::Display for Line {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(
      f,
      "window=Dictation span={} duration_ms={}",
      self.span(),
      millis(self.duration())
    )?;
    match self {
      Self::Start {
        mic_ready,
        first_buffer,
        first_sound,
        connection,
      } => {
        write!(f, " mic_ready_ms={}", millis(*mic_ready))?;
        if let Some(first_buffer) = first_buffer {
          write!(f, " first_buffer_ms={}", millis(*first_buffer))?;
        }
        if let Some(first_sound) = first_sound {
          write!(f, " first_sound_ms={}", millis(*first_sound))?;
        }
        write!(f, " connection={connection:?}")
      }
      Self::Hold {
        audio,
        stretches,
        globe_key,
        bluetooth_start,
        ..
      } => {
        write!(f, " audio_ms={} stretches={stretches}", millis(*audio))?;
        match globe_key {
          Some(GlobeKey::Unset) => write!(f, " globe_key=unset")?,
          Some(GlobeKey::Value(value)) => write!(f, " globe_key={value}")?,
          None => {}
        }
        if let Some(bt) = bluetooth_start {
          let outcome = match bt.outcome {
            BluetoothOutcome::Sound => "sound",
            BluetoothOutcome::Cap => "cap",
            BluetoothOutcome::Retired => "retired",
            BluetoothOutcome::Ended => "ended",
          };
          write!(
            f,
            " connection=Bluetooth waited_ms={} outcome={outcome}",
            bt.waited_ms
          )?;
          if let Some(dbfs) = bt.silence_dbfs {
            write!(f, " silence_dbfs={dbfs}")?;
          }
        }
        Ok(())
      }
      Self::Transcribe {
        destination: chosen,
        model,
        model_list,
        tally,
        ..
      } => {
        // stella AI answers only until it fails once.
        let engine = match chosen {
          Destination::Cloud if !tally.fell_back => "StellaAi",
          Destination::Cloud | Destination::Local => "Local",
        };
        write!(f, " destination={} engine={engine}", destination(*chosen))?;
        if let Some(model) = model {
          write!(f, " model={}", model_token(model))?;
        }
        if let Some((read, read_again)) = model_list {
          write!(f, " model_list={read:?} model_list_read_again={read_again}")?;
        }
        write!(
          f,
          " stretches={} requests={} fallback={} audio_ms={}",
          tally.stretches,
          tally.requests,
          tally.fell_back,
          millis(tally.speech)
        )
      }
      Self::Cleanup { cleanup, sides, .. } => {
        let on = !matches!(cleanup, Cleanup::Off);
        write!(
          f,
          " cleanup={} outcome={cleanup:?}",
          if on { "on" } else { "off" }
        )?;
        sides.as_ref().map_or(Ok(()), |sides| write_sides(f, sides))
      }
      Self::Insert {
        trace,
        kept_in_history,
        ..
      } => {
        if let Some(read) = trace.focus_read {
          write!(f, " focus_read_ms={}", millis(read))?;
        }
        match trace.method {
          Method::Refused => write!(f, " method=refused")?,
          Method::Typed(reason) => write!(f, " method=typed reason={reason:?}")?,
          Method::Pasted {
            read,
            early_read,
            clipboard,
          } => {
            write!(
              f,
              " method=pasted clipboard={clipboard:?} early_read={early_read}"
            )?;
            if let Some(read) = read {
              write!(f, " read_ms={}", millis(read))?;
            }
          }
        }
        write!(f, " kept_in_history={kept_in_history}")
      }
      Self::End { outcome, moved, .. } => {
        match outcome {
          Outcome::Failed(Failed {
            failure,
            kept_in_history,
          }) => write!(
            f,
            " outcome=Failed failure={failure:?} kept_in_history={kept_in_history}"
          )?,
          other => write!(f, " outcome={other:?}")?,
        }
        match moved {
          Some(moved) => write!(f, " focus_moved={moved:?}"),
          None => Ok(()),
        }
      }
    }
  }
}

/// The clock of one dictation, from the press.
pub struct Trace {
  pressed: Instant,
  released: Option<Instant>,
}

impl Trace {
  pub fn pressed() -> Self {
    Self {
      pressed: Instant::now(),
      released: None,
    }
  }

  /// Marks the release and returns how long the key was down.
  pub fn release(&mut self) -> Duration {
    let now = Instant::now();
    self.released = Some(now);
    now.duration_since(self.pressed)
  }

  /// How long the key was down; zero before the release.
  pub fn held(&self) -> Duration {
    self.released.map_or(Duration::ZERO, |released| {
      released.duration_since(self.pressed)
    })
  }

  /// Since the release, or since the press before one.
  pub fn since_release(&self) -> Duration {
    self.released.unwrap_or(self.pressed).elapsed()
  }

  pub fn since_press(&self) -> Duration {
    self.pressed.elapsed()
  }

  pub const fn pressed_at(&self) -> Instant {
    self.pressed
  }
}

/// Times `step`, for a line about it.
pub fn timed<T>(step: impl FnOnce() -> T) -> (T, Duration) {
  let started = Instant::now();
  let value = step();
  (value, started.elapsed())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::{dictation::Failure, dictation_local_cleanup::LocalMiss};

  const fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
  }

  #[test]
  fn a_hold_names_its_audio_and_stretches_and_the_globe_key_setting() {
    let hold = Line::Hold {
      duration: ms(4_210),
      audio: ms(4_180),
      stretches: 2,
      globe_key: Some(GlobeKey::Value(2)),
      bluetooth_start: None,
    };
    assert_eq!(
      hold.to_string(),
      "window=Dictation span=DictationHold duration_ms=4210 audio_ms=4180 \
       stretches=2 globe_key=2"
    );
    let other_key = Line::Hold {
      duration: ms(900),
      audio: ms(880),
      stretches: 0,
      globe_key: None,
      bluetooth_start: Some(BluetoothStart {
        waited_ms: 1_120,
        outcome: BluetoothOutcome::Sound,
        silence_dbfs: Some(-86),
      }),
    };
    assert!(!other_key.to_string().contains("globe_key"));
    assert!(other_key.to_string().ends_with(
      " connection=Bluetooth waited_ms=1120 outcome=sound silence_dbfs=-86"
    ));
    let ended = Line::Hold {
      duration: ms(900),
      audio: ms(880),
      stretches: 0,
      globe_key: None,
      bluetooth_start: Some(BluetoothStart {
        waited_ms: 900,
        outcome: BluetoothOutcome::Ended,
        silence_dbfs: None,
      }),
    };
    assert!(
      ended
        .to_string()
        .ends_with(" connection=Bluetooth waited_ms=900 outcome=ended")
    );
    let unset = Line::Hold {
      duration: ms(900),
      audio: ms(880),
      stretches: 0,
      globe_key: Some(GlobeKey::Unset),
      bluetooth_start: None,
    };
    assert!(unset.to_string().ends_with(" globe_key=unset"));
  }

  #[test]
  fn a_transcription_names_where_and_how_without_any_text() {
    let line = Line::Transcribe {
      duration: ms(1_312),
      destination: Destination::Cloud,
      model: Some("scribe v2\n=1".to_string()),
      model_list: Some((ListRead::AtPress, false)),
      tally: Tally {
        stretches: 4,
        requests: 2,
        fell_back: false,
        speech: ms(9_400),
        cut_short: None,
      },
    };
    assert_eq!(
      line.to_string(),
      "window=Dictation span=DictationTranscribe duration_ms=1312 \
       destination=StellaAi engine=StellaAi model=scribe_v2__1 \
       model_list=AtPress model_list_read_again=false stretches=4 \
       requests=2 fallback=false audio_ms=9400"
    );
    let local = Line::Transcribe {
      duration: ms(80),
      destination: Destination::Local,
      model: None,
      model_list: None,
      tally: Tally::default(),
    };
    assert!(!local.to_string().contains("model="));
    assert!(!local.to_string().contains("model_list"));
  }

  #[test]
  fn cleanup_says_whether_it_ran_and_how_it_went() {
    let off = Line::Cleanup {
      duration: Duration::ZERO,
      cleanup: Cleanup::Off,
      sides: None,
    };
    assert_eq!(
      off.to_string(),
      "window=Dictation span=DictationCleanup duration_ms=0 cleanup=off outcome=Off"
    );
    let timed_out = Line::Cleanup {
      duration: ms(5_001),
      cleanup: Cleanup::TimedOut,
      sides: None,
    };
    assert!(
      timed_out
        .to_string()
        .ends_with("duration_ms=5001 cleanup=on outcome=TimedOut")
    );
    let skipped = Line::Cleanup {
      duration: ms(1_200),
      cleanup: Cleanup::SkippedBySpeaker,
      sides: None,
    };
    assert!(
      skipped
        .to_string()
        .ends_with("duration_ms=1200 cleanup=on outcome=SkippedBySpeaker")
    );
  }

  #[test]
  fn cleanup_says_which_side_wrote_it_and_what_the_other_one_did() {
    let line = |sides| {
      Line::Cleanup {
        duration: ms(2_400),
        cleanup: Cleanup::Applied,
        sides: Some(sides),
      }
      .to_string()
    };
    let here = line(CleanupSides {
      answered: Some(Side::Computer),
      computer: Run {
        took: ms(2_400),
        end: End::Answered,
      },
      cloud: Some(CloudRun {
        took: ms(900),
        end: CloudEnd::Stopped,
      }),
    });
    assert!(here.ends_with(
      "answered_by=Computer computer=Answered computer_warm=true \
       computer_ms=2400 cloud=Stopped cloud_ms=900"
    ));
    let cold = line(CleanupSides {
      answered: Some(Side::Cloud),
      computer: Run {
        took: ms(1),
        end: End::Failed(LocalSkip::Missed(Missed::cold(LocalMiss::NotReady))),
      },
      cloud: Some(CloudRun {
        took: ms(2_399),
        end: CloudEnd::Answered,
      }),
    });
    assert!(cold.ends_with(
      "answered_by=Cloud computer=NotReady computer_warm=false \
       computer_ms=1 cloud=Answered cloud_ms=2399"
    ));
    let skipped = line(CleanupSides {
      answered: None,
      computer: Run {
        took: ms(0),
        end: End::Stopped,
      },
      cloud: None,
    });
    assert!(
      skipped
        .ends_with("answered_by=None computer=Stopped computer_ms=0 cloud=NotAsked")
    );
    let cloud_chosen = line(CleanupSides {
      answered: None,
      computer: Run {
        took: ms(0),
        end: End::Failed(LocalSkip::NotChosen),
      },
      cloud: None,
    });
    assert!(
      cloud_chosen.ends_with("answered_by=None computer=NotChosen cloud=NotAsked")
    );
  }

  #[test]
  fn an_untyped_dictation_names_its_failure_and_whether_history_has_it() {
    let end = Line::End {
      duration: ms(7_000),
      outcome: Outcome::Failed(Failed {
        failure: Failure::FocusChanged,
        kept_in_history: true,
      }),
      moved: Some(Moved::Window),
    };
    assert_eq!(
      end.to_string(),
      "window=Dictation span=DictationEnd duration_ms=7000 outcome=Failed \
       failure=FocusChanged kept_in_history=true focus_moved=Window"
    );
    let typed = Line::End {
      duration: ms(3_000),
      outcome: Outcome::Typed,
      moved: None,
    };
    assert!(
      typed
        .to_string()
        .ends_with("duration_ms=3000 outcome=Typed")
    );
    let insert = Line::Insert {
      duration: ms(1_020),
      trace: InsertionTrace {
        focus_read: Some(ms(1_001)),
        method: Method::Pasted {
          read: Some(ms(7)),
          early_read: false,
          clipboard: ClipboardEnd::Restored,
        },
        paste_replaced_refused: false,
      },
      kept_in_history: true,
    };
    assert!(
      insert
        .to_string()
        .ends_with("duration_ms=1020 focus_read_ms=1001 method=pasted clipboard=Restored early_read=false read_ms=7 kept_in_history=true")
    );
  }

  #[test]
  fn start_logs_only_times_and_connection_kind_without_free_text() {
    let built_in = Line::Start {
      mic_ready: ms(14),
      first_buffer: Some(ms(42)),
      first_sound: Some(ms(42)),
      connection: ConnectionKind::BuiltIn,
    };
    assert_eq!(
      built_in.to_string(),
      "window=Dictation span=DictationStart duration_ms=42 \
       mic_ready_ms=14 first_buffer_ms=42 first_sound_ms=42 connection=BuiltIn"
    );

    let bluetooth_waking = Line::Start {
      mic_ready: ms(85),
      first_buffer: Some(ms(120)),
      first_sound: Some(ms(1_420)),
      connection: ConnectionKind::Bluetooth,
    };
    assert_eq!(
      bluetooth_waking.to_string(),
      "window=Dictation span=DictationStart duration_ms=1420 \
       mic_ready_ms=85 first_buffer_ms=120 first_sound_ms=1420 connection=Bluetooth"
    );

    let bluetooth_no_buffer = Line::Start {
      mic_ready: ms(85),
      first_buffer: None,
      first_sound: None,
      connection: ConnectionKind::Bluetooth,
    };
    assert_eq!(
      bluetooth_no_buffer.to_string(),
      "window=Dictation span=DictationStart duration_ms=85 \
       mic_ready_ms=85 connection=Bluetooth"
    );
    assert!(!bluetooth_no_buffer.to_string().contains("first_buffer_ms"));
    assert!(!bluetooth_no_buffer.to_string().contains("first_sound_ms"));

    let other = Line::Start {
      mic_ready: ms(20),
      first_buffer: Some(ms(55)),
      first_sound: Some(ms(60)),
      connection: ConnectionKind::Other,
    };
    let rendered = other.to_string();
    assert_eq!(
      rendered,
      "window=Dictation span=DictationStart duration_ms=60 \
       mic_ready_ms=20 first_buffer_ms=55 first_sound_ms=60 connection=Other"
    );
    for token in rendered.split_whitespace() {
      let (key, value) = token.split_once('=').expect("key=value token");
      assert!(
        matches!(
          key,
          "window"
            | "span"
            | "duration_ms"
            | "mic_ready_ms"
            | "first_buffer_ms"
            | "first_sound_ms"
            | "connection"
        ),
        "unexpected field {key}"
      );
      if key.ends_with("_ms") {
        assert!(
          value.parse::<u128>().is_ok(),
          "non-numeric duration {value}"
        );
      }
    }
  }

  #[test]
  fn model_ids_stay_one_bounded_token() {
    assert_eq!(
      model_token("eleven/scribe_v1.0:eu-1"),
      "eleven/scribe_v1.0:eu-1"
    );
    assert_eq!(model_token("a b=c"), "a_b_c");
    assert_eq!(model_token(&"x".repeat(200)).len(), MAX_MODEL_ID_CHARS);
  }
}
