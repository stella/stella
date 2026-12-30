//! The format a microphone stream opens in. Most microphones record in the
//! format the system mixes them at; some cannot report it, and some (virtual
//! microphones, aggregate devices) open in it yet deliver only exact zeros.
//! Opening tries the system's format first, then the other formats the
//! device lists, listens to the start of each for sound, and keeps the
//! format that delivered it for the rest of the session. On macOS a stream
//! sets the device's rate for every app, so there only formats at the rate
//! the device runs at now are tried. A microphone stella is not allowed to hear is opened once, as it always was: its zeros are
//! the permission notice's to tell, and it is never reopened.

use std::{
  collections::HashMap,
  sync::{Mutex, OnceLock},
  vec,
};

use cpal::{SampleFormat, SupportedStreamConfig, SupportedStreamConfigRange};

/// Most formats tried for one stream, the system's own counted: a microphone
/// silent in all of them delays its recording by about this many seconds.
pub(crate) const MOST_TRIED: usize = 4;
/// The rate a format is opened at when the device's range allows it and the
/// system names no rate of its own.
const PREFERRED_RATE: u32 = 48_000;

/// How a platform lets a stream's rate differ from the device's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Platform {
  /// A stream sets the device's nominal rate for every app: only formats
  /// at the rate it runs at now are opened.
  MacOs,
  /// The system converts between the stream's and the device's rates.
  Windows,
}

impl Platform {
  pub(crate) const CURRENT: Self = if cfg!(target_os = "macos") {
    Self::MacOs
  } else {
    Self::Windows
  };

  /// Whether a stream at `rate` may open on a device the system runs at
  /// `system`'s rate; without one, the device's rate is unknown.
  fn opens_at(self, system: Option<Layout>, rate: u32) -> bool {
    match self {
      Self::MacOs => system.is_some_and(|system| system.rate == rate),
      Self::Windows => true,
    }
  }
}

/// The sample types a stream is built with, in the order alternatives are
/// tried: best precision first. Other formats are never tried.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Sample {
  F32,
  I32,
  I16,
  U16,
}

impl Sample {
  pub(crate) const fn of(format: SampleFormat) -> Option<Self> {
    match format {
      SampleFormat::F32 => Some(Self::F32),
      SampleFormat::I32 => Some(Self::I32),
      SampleFormat::I16 => Some(Self::I16),
      SampleFormat::U16 => Some(Self::U16),
      _ => None,
    }
  }
}

/// A format a stream can be built in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Format {
  pub(crate) channels: u16,
  pub(crate) rate: u32,
  pub(crate) sample: Sample,
}

impl Format {
  pub(crate) fn of(config: &SupportedStreamConfig) -> Option<Self> {
    Some(Self {
      channels: config.channels(),
      rate: config.sample_rate(),
      sample: Sample::of(config.sample_format())?,
    })
  }
}

/// A format to try, and whether this device already delivered sound in it
/// this session, so its start needs no listening.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Candidate {
  pub(crate) format: Format,
  pub(crate) proven: bool,
}

/// The channels and rate the system names for a device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Layout {
  channels: u16,
  rate: u32,
}

/// The formats `supported` lists, closest to the system's `layout` first:
/// its channels, then the nearest rate, then the most precise samples. Each
/// range opens at the system's rate, or [`PREFERRED_RATE`], when it can;
/// on macOS only at the system's rate.
fn alternatives(
  platform: Platform,
  system: Option<Layout>,
  supported: impl IntoIterator<Item = SupportedStreamConfigRange>,
) -> Vec<Format> {
  let preferred = system.map_or(PREFERRED_RATE, |layout| layout.rate);
  let mut formats = supported
    .into_iter()
    .filter_map(|range| {
      let rate = preferred.clamp(range.min_sample_rate(), range.max_sample_rate());
      Some(Format {
        channels: range.channels(),
        rate,
        sample: Sample::of(range.sample_format())?,
      })
    })
    .filter(|format| {
      format.channels > 0 && format.rate > 0 && platform.opens_at(system, format.rate)
    })
    .collect::<Vec<_>>();
  formats.sort_by_key(|format| {
    (
      system.map_or(format.channels, |system| {
        u16::from(format.channels != system.channels)
      }),
      format.rate.abs_diff(preferred),
      format.sample,
    )
  });
  formats
}

/// The formats a stream is tried in, in order and each once, at most
/// [`MOST_TRIED`]: the one that worked this session, the system's, then the
/// device's others, listed only once the first ones did not do. This is the
/// one place the order and the platform's rate rule are decided.
pub(crate) struct Candidates<F> {
  platform: Platform,
  head: vec::IntoIter<Candidate>,
  system: Option<Layout>,
  rest: Option<F>,
  tried: Vec<Format>,
}

impl<F> Candidates<F>
where
  F: FnOnce() -> Vec<SupportedStreamConfigRange>,
{
  pub(crate) fn new(
    platform: Platform,
    remembered: Option<Format>,
    system: Option<&SupportedStreamConfig>,
    rest: F,
  ) -> Self {
    let layout = system.map(|config| Layout {
      channels: config.channels(),
      rate: config.sample_rate(),
    });
    let system = system.and_then(Format::of);
    // A format remembered at another rate would move the device's rate now.
    let remembered = remembered.filter(|format| platform.opens_at(layout, format.rate));
    let head = remembered
      .map(|format| Candidate {
        format,
        proven: true,
      })
      .into_iter()
      .chain(system.map(|format| Candidate {
        format,
        proven: false,
      }))
      .collect::<Vec<_>>();
    Self {
      platform,
      head: head.into_iter(),
      system: layout,
      rest: Some(rest),
      tried: Vec::new(),
    }
  }
}

impl<F> Iterator for Candidates<F>
where
  F: FnOnce() -> Vec<SupportedStreamConfigRange>,
{
  type Item = Candidate;

  fn next(&mut self) -> Option<Candidate> {
    while self.tried.len() < MOST_TRIED {
      let Some(candidate) = self.head.next() else {
        let rest = self.rest.take()?;
        self.head = alternatives(self.platform, self.system, rest())
          .into_iter()
          .map(|format| Candidate {
            format,
            proven: false,
          })
          .collect::<Vec<_>>()
          .into_iter();
        continue;
      };
      if !self.tried.contains(&candidate.format) {
        self.tried.push(candidate.format);
        return Some(candidate);
      }
    }
    None
  }
}

/// What the start of a stream delivered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Heard {
  /// A sample that is not exactly zero.
  Sound,
  /// A whole second of exact zeros.
  Silence,
  /// Neither yet.
  Undecided,
}

/// Listens to the first second of a stream for digital silence.
pub(crate) struct SilenceProbe {
  /// Zero samples still to come before the second is silent.
  left: usize,
  heard: Heard,
}

impl SilenceProbe {
  pub(crate) fn new(rate: u32, channels: usize) -> Self {
    Self {
      left: (rate as usize).saturating_mul(channels.max(1)).max(1),
      heard: Heard::Undecided,
    }
  }

  /// What the stream delivered so far, `samples` being the next it did.
  pub(crate) fn push(&mut self, samples: &[f32]) -> Heard {
    if self.heard != Heard::Undecided {
      return self.heard;
    }
    let first_second = samples.iter().take(self.left);
    if first_second.clone().any(|sample| *sample != 0.0) {
      self.heard = Heard::Sound;
    } else {
      self.left -= first_second.count();
      if self.left == 0 {
        self.heard = Heard::Silence;
      }
    }
    self.heard
  }
}

/// The stream that opened, and whether its format proved itself and is
/// worth remembering for the device.
pub(crate) struct Settled<S> {
  pub(crate) stream: S,
  pub(crate) format: Format,
  pub(crate) learned: bool,
}

/// Opens the first of `candidates` that opens and, while `probe`, sounds:
/// one stream at a time, as some devices open only once. A proven format
/// is used as it opens; a stream still undecided when `listen` returns is
/// used as it is; one that stays silent in every format is used as the last
/// of them, so its recording fails as a silent microphone does.
pub(crate) fn settle<S>(
  candidates: impl IntoIterator<Item = Candidate>,
  probe: bool,
  mut open: impl FnMut(Format) -> Option<S>,
  mut listen: impl FnMut(&S) -> Heard,
) -> Option<Settled<S>> {
  let mut silent = None;
  for Candidate { format, proven } in candidates {
    drop(silent.take());
    let Some(stream) = open(format) else {
      continue;
    };
    if proven || !probe {
      return Some(Settled {
        stream,
        format,
        learned: false,
      });
    }
    match listen(&stream) {
      Heard::Sound => {
        return Some(Settled {
          stream,
          format,
          learned: true,
        });
      }
      Heard::Undecided => {
        return Some(Settled {
          stream,
          format,
          learned: false,
        });
      }
      Heard::Silence => {
        tracing::info!(
          channels = format.channels,
          rate = format.rate,
          sample = ?format.sample,
          "dictation microphone delivered only zeros in this format"
        );
        silent = Some(Settled {
          stream,
          format,
          learned: false,
        });
      }
    }
  }
  silent
}

fn proven() -> &'static Mutex<HashMap<String, Format>> {
  static PROVEN: OnceLock<Mutex<HashMap<String, Format>>> = OnceLock::new();
  PROVEN.get_or_init(Mutex::default)
}

/// The format `device` delivered sound in this session.
pub(crate) fn remembered(device: &str) -> Option<Format> {
  proven()
    .lock()
    .unwrap_or_else(|error| error.into_inner())
    .get(device)
    .copied()
}

/// A format that worked earlier can go silent after a profile change.
pub(crate) fn forget(device: &str) {
  proven()
    .lock()
    .unwrap_or_else(|error| error.into_inner())
    .remove(device);
}

/// Opens `device` in `format` from now on, this session.
pub(crate) fn remember(device: String, format: Format) {
  proven()
    .lock()
    .unwrap_or_else(|error| error.into_inner())
    .insert(device, format);
}

#[cfg(test)]
mod tests {
  use std::cell::RefCell;

  use cpal::SupportedBufferSize;

  use super::*;

  const RATE: u32 = 48_000;

  fn range(
    channels: u16,
    min: u32,
    max: u32,
    sample: SampleFormat,
  ) -> SupportedStreamConfigRange {
    SupportedStreamConfigRange::new(
      channels,
      min,
      max,
      SupportedBufferSize::Unknown,
      sample,
    )
  }

  fn config(channels: u16, rate: u32, sample: SampleFormat) -> SupportedStreamConfig {
    SupportedStreamConfig::new(channels, rate, SupportedBufferSize::Unknown, sample)
  }

  const fn format(channels: u16, rate: u32, sample: Sample) -> Format {
    Format {
      channels,
      rate,
      sample,
    }
  }

  fn listed(candidates: impl Iterator<Item = Candidate>) -> Vec<(Format, bool)> {
    candidates
      .map(|candidate| (candidate.format, candidate.proven))
      .collect()
  }

  /// A device the way a Windows mix format lists it: the system's channels,
  /// its rate and others, in several sample types.
  fn mix_device() -> Vec<SupportedStreamConfigRange> {
    vec![
      range(2, 44_100, 44_100, SampleFormat::F32),
      range(2, 48_000, 48_000, SampleFormat::I16),
      range(2, 48_000, 48_000, SampleFormat::F32),
      range(2, 48_000, 48_000, SampleFormat::I24),
      range(1, 48_000, 48_000, SampleFormat::F32),
      range(2, 48_000, 48_000, SampleFormat::I32),
    ]
  }

  #[test]
  fn the_system_format_comes_first_then_the_closest_others() {
    let system = config(2, RATE, SampleFormat::F32);
    let order = listed(Candidates::new(
      Platform::Windows,
      None,
      Some(&system),
      mix_device,
    ));
    assert_eq!(
      order,
      vec![
        (format(2, RATE, Sample::F32), false),
        (format(2, RATE, Sample::I32), false),
        (format(2, RATE, Sample::I16), false),
        (format(2, 44_100, Sample::F32), false),
      ]
    );
  }

  #[test]
  fn a_remembered_format_comes_first_and_proven() {
    let system = config(2, RATE, SampleFormat::F32);
    let order = listed(Candidates::new(
      Platform::Windows,
      Some(format(2, RATE, Sample::I16)),
      Some(&system),
      mix_device,
    ));
    assert_eq!(order[0], (format(2, RATE, Sample::I16), true));
    assert_eq!(order[1], (format(2, RATE, Sample::F32), false));
    // Never tried twice.
    assert_eq!(
      order
        .iter()
        .filter(|(listed, _)| *listed == format(2, RATE, Sample::I16))
        .count(),
      1
    );
    assert_eq!(order.len(), MOST_TRIED);
  }

  #[test]
  fn without_a_system_format_the_device_list_is_tried() {
    let order = listed(Candidates::new(Platform::Windows, None, None, || {
      vec![
        range(2, 8_000, 192_000, SampleFormat::F32),
        range(1, 44_100, 44_100, SampleFormat::I16),
        range(1, 16_000, 16_000, SampleFormat::U8),
      ]
    }));
    assert_eq!(
      order,
      vec![
        (format(1, 44_100, Sample::I16), false),
        (format(2, PREFERRED_RATE, Sample::F32), false),
      ]
    );
  }

  #[test]
  fn the_device_list_is_read_only_once_the_first_formats_did_not_do() {
    let read = RefCell::new(0);
    let system = config(1, RATE, SampleFormat::F32);
    let mut candidates =
      Candidates::new(Platform::Windows, None, Some(&system), || {
        *read.borrow_mut() += 1;
        vec![range(1, RATE, RATE, SampleFormat::I16)]
      });
    assert!(candidates.next().is_some());
    assert_eq!(*read.borrow(), 0);
    assert_eq!(
      candidates.next().map(|candidate| candidate.format),
      Some(format(1, RATE, Sample::I16))
    );
    assert_eq!(candidates.next(), None);
    assert_eq!(*read.borrow(), 1);
  }

  #[test]
  fn an_unbuildable_system_format_is_skipped() {
    let system = config(2, RATE, SampleFormat::I24);
    let order = listed(Candidates::new(
      Platform::Windows,
      None,
      Some(&system),
      mix_device,
    ));
    assert_eq!(order[0], (format(2, RATE, Sample::F32), false));
  }

  /// A macOS device the way it lists itself: float samples, a range of
  /// rates, and a second channel layout.
  fn mac_device() -> Vec<SupportedStreamConfigRange> {
    vec![
      range(2, 44_100, 44_100, SampleFormat::F32),
      range(2, 8_000, 96_000, SampleFormat::F32),
      range(1, 48_000, 48_000, SampleFormat::F32),
      range(1, 96_000, 96_000, SampleFormat::F32),
      range(2, 48_000, 48_000, SampleFormat::I16),
    ]
  }

  #[test]
  fn on_macos_only_formats_at_the_device_rate_are_tried() {
    let system = config(2, RATE, SampleFormat::F32);
    let order = listed(Candidates::new(
      Platform::MacOs,
      None,
      Some(&system),
      mac_device,
    ));
    assert_eq!(
      order,
      vec![
        (format(2, RATE, Sample::F32), false),
        (format(2, RATE, Sample::I16), false),
        (format(1, RATE, Sample::F32), false),
      ]
    );
    // Windows converts rates, so the same device offers its others too.
    let order = listed(Candidates::new(
      Platform::Windows,
      None,
      Some(&system),
      mac_device,
    ));
    assert!(order.iter().any(|(listed, _)| listed.rate != RATE));
  }

  #[test]
  fn on_macos_a_device_without_a_known_rate_tries_nothing_else() {
    let order = listed(Candidates::new(Platform::MacOs, None, None, mac_device));
    assert!(order.is_empty());
    let order = listed(Candidates::new(Platform::Windows, None, None, mac_device));
    assert!(!order.is_empty());
  }

  #[test]
  fn on_macos_a_format_remembered_at_another_rate_is_not_reopened() {
    let system = config(2, RATE, SampleFormat::F32);
    let earlier = format(2, 44_100, Sample::F32);
    let mac = listed(Candidates::new(
      Platform::MacOs,
      Some(earlier),
      Some(&system),
      mac_device,
    ));
    assert!(mac.iter().all(|(listed, _)| listed.rate == RATE));
    let windows = listed(Candidates::new(
      Platform::Windows,
      Some(earlier),
      Some(&system),
      mac_device,
    ));
    assert_eq!(windows[0], (earlier, true));
  }

  #[test]
  fn every_format_tried_on_macos_keeps_the_device_rate() {
    for system_rate in [16_000, 44_100, 48_000, 96_000] {
      let system = config(2, system_rate, SampleFormat::F32);
      let tried = listed(Candidates::new(
        Platform::MacOs,
        None,
        Some(&system),
        mac_device,
      ));
      assert!(
        tried.iter().all(|(listed, _)| listed.rate == system_rate),
        "{system_rate}: {tried:?}"
      );
    }
  }

  /// A fault-injected sample source: `zeros` exact zeros, then sound, in
  /// buffers of 10 ms.
  fn source(zeros: usize, sound: usize, channels: usize) -> Vec<Vec<f32>> {
    let samples = std::iter::repeat_n(0.0, zeros)
      .chain(std::iter::repeat_n(0.25, sound))
      .collect::<Vec<f32>>();
    samples
      .chunks(RATE as usize / 100 * channels)
      .map(<[f32]>::to_vec)
      .collect()
  }

  fn hear(buffers: &[Vec<f32>], channels: usize) -> Vec<Heard> {
    let mut probe = SilenceProbe::new(RATE, channels);
    buffers.iter().map(|buffer| probe.push(buffer)).collect()
  }

  #[test]
  fn only_a_whole_second_of_exact_zeros_is_silence() {
    let second = RATE as usize;
    let heard = hear(&source(second, 0, 1), 1);
    assert_eq!(heard.last(), Some(&Heard::Silence));
    assert!(
      heard[..heard.len() - 1]
        .iter()
        .all(|heard| *heard == Heard::Undecided)
    );
    // Every channel counts toward the second.
    assert_eq!(
      hear(&source(second, 0, 2), 2).last(),
      Some(&Heard::Undecided)
    );
    assert_eq!(
      hear(&source(2 * second, 0, 2), 2).last(),
      Some(&Heard::Silence)
    );
  }

  #[test]
  fn any_sound_in_the_first_second_is_sound_and_stays_so() {
    let second = RATE as usize;
    let heard = hear(&source(second - 1, second, 1), 1);
    assert_eq!(heard.last(), Some(&Heard::Sound));
    // A quiet but not digitally silent start is sound.
    let mut probe = SilenceProbe::new(RATE, 1);
    assert_eq!(probe.push(&[0.0, 1e-7, 0.0]), Heard::Sound);
    assert_eq!(probe.push(&vec![0.0; 2 * second]), Heard::Sound);
  }

  #[test]
  fn sound_after_the_first_second_comes_too_late() {
    let second = RATE as usize;
    let heard = hear(&source(second, second, 1), 1);
    assert!(heard.iter().all(|heard| *heard != Heard::Sound));
    assert_eq!(heard.last(), Some(&Heard::Silence));
  }

  /// A fake device: what each format delivers, `None` when it does not open.
  struct Device {
    formats: Vec<(Format, Option<Vec<Vec<f32>>>)>,
    opened: RefCell<Vec<Format>>,
    listened: RefCell<usize>,
    open_streams: RefCell<usize>,
  }

  /// An open stream on the fake device; closing it lets the next one open.
  struct Stream<'a> {
    format: Format,
    buffers: Vec<Vec<f32>>,
    device: &'a Device,
  }

  impl Drop for Stream<'_> {
    fn drop(&mut self) {
      *self.device.open_streams.borrow_mut() -= 1;
    }
  }

  impl Device {
    fn new(formats: Vec<(Format, Option<Vec<Vec<f32>>>)>) -> Self {
      Self {
        formats,
        opened: RefCell::default(),
        listened: RefCell::default(),
        open_streams: RefCell::default(),
      }
    }

    fn candidates(&self) -> Vec<Candidate> {
      self
        .formats
        .iter()
        .map(|(format, _)| Candidate {
          format: *format,
          proven: false,
        })
        .collect()
    }

    fn settle(
      &self,
      candidates: Vec<Candidate>,
      probe: bool,
    ) -> Option<Settled<Stream<'_>>> {
      settle(
        candidates,
        probe,
        |format| {
          self.opened.borrow_mut().push(format);
          let buffers = self
            .formats
            .iter()
            .find(|(listed, _)| *listed == format)?
            .1
            .clone()?;
          assert_eq!(*self.open_streams.borrow(), 0, "one stream at a time");
          *self.open_streams.borrow_mut() += 1;
          Some(Stream {
            format,
            buffers,
            device: self,
          })
        },
        |stream| {
          *self.listened.borrow_mut() += 1;
          let channels = usize::from(stream.format.channels);
          hear(&stream.buffers, channels)
            .into_iter()
            .find(|heard| *heard != Heard::Undecided)
            .unwrap_or(Heard::Undecided)
        },
      )
    }
  }

  const MIX: Format = format(1, RATE, Sample::F32);
  const OTHER: Format = format(1, RATE, Sample::I16);
  const LAST: Format = format(1, 44_100, Sample::F32);

  #[test]
  fn a_format_that_delivers_only_zeros_is_left_for_one_that_sounds() {
    let second = RATE as usize;
    let device = Device::new(vec![
      (MIX, Some(source(2 * second, 0, 1))),
      (OTHER, Some(source(100, second, 1))),
      (LAST, Some(source(0, second, 1))),
    ]);
    let settled = device.settle(device.candidates(), true).expect("a stream");
    assert_eq!(settled.format, OTHER);
    assert_eq!(settled.stream.format, OTHER);
    assert!(settled.learned);
    assert_eq!(*device.opened.borrow(), vec![MIX, OTHER]);
  }

  #[test]
  fn a_system_format_that_does_not_open_is_passed_over() {
    let second = RATE as usize;
    let device = Device::new(vec![(MIX, None), (OTHER, Some(source(0, second, 1)))]);
    let settled = device.settle(device.candidates(), true).expect("a stream");
    assert_eq!(settled.format, OTHER);
    assert!(settled.learned);
  }

  #[test]
  fn a_format_that_fails_to_open_after_a_silent_one_leaves_the_rest_to_try() {
    let second = RATE as usize;
    let device = Device::new(vec![
      (MIX, Some(source(2 * second, 0, 1))),
      (OTHER, None),
      (LAST, Some(source(0, second, 1))),
    ]);
    let settled = device.settle(device.candidates(), true).expect("a stream");
    assert_eq!(settled.format, LAST);
    assert!(settled.learned);
    assert_eq!(*device.opened.borrow(), vec![MIX, OTHER, LAST]);
  }

  #[test]
  fn a_silent_microphone_is_tried_once_per_format_and_kept_silent() {
    let second = RATE as usize;
    let device = Device::new(vec![
      (MIX, Some(source(2 * second, 0, 1))),
      (OTHER, Some(source(2 * second, 0, 1))),
      (LAST, Some(source(2 * second, 0, 1))),
    ]);
    let settled = device.settle(device.candidates(), true).expect("a stream");
    // The last format stays open, so the recording fails as silent.
    assert_eq!(settled.format, LAST);
    assert!(!settled.learned);
    assert_eq!(*device.opened.borrow(), vec![MIX, OTHER, LAST]);
    assert_eq!(*device.listened.borrow(), 3);
  }

  #[test]
  fn a_microphone_not_to_be_probed_opens_once_and_is_never_listened_to() {
    let second = RATE as usize;
    let device = Device::new(vec![
      (MIX, Some(source(2 * second, 0, 1))),
      (OTHER, Some(source(0, second, 1))),
    ]);
    let settled = device.settle(device.candidates(), false).expect("a stream");
    assert_eq!(settled.format, MIX);
    assert!(!settled.learned);
    assert_eq!(*device.opened.borrow(), vec![MIX]);
    assert_eq!(*device.listened.borrow(), 0);
  }

  #[test]
  fn a_proven_format_opens_without_listening() {
    let second = RATE as usize;
    let device = Device::new(vec![
      (MIX, Some(source(2 * second, 0, 1))),
      (OTHER, Some(source(0, second, 1))),
    ]);
    let candidates = vec![
      Candidate {
        format: OTHER,
        proven: true,
      },
      Candidate {
        format: MIX,
        proven: false,
      },
    ];
    let settled = device.settle(candidates, true).expect("a stream");
    assert_eq!(settled.format, OTHER);
    assert!(!settled.learned);
    assert_eq!(*device.listened.borrow(), 0);
  }

  #[test]
  fn a_stream_still_undecided_is_used_as_it_is() {
    let device = Device::new(vec![
      (MIX, Some(source(RATE as usize / 2, 0, 1))),
      (OTHER, Some(source(0, RATE as usize, 1))),
    ]);
    let settled = device.settle(device.candidates(), true).expect("a stream");
    assert_eq!(settled.format, MIX);
    assert!(!settled.learned);
    assert_eq!(*device.opened.borrow(), vec![MIX]);
  }

  #[test]
  fn nothing_opens_without_a_format_that_opens() {
    let device = Device::new(vec![(MIX, None), (OTHER, None)]);
    assert!(device.settle(device.candidates(), true).is_none());
  }

  #[test]
  fn a_proven_format_is_remembered_per_device() {
    let device = "test-device-proven-format";
    assert_eq!(remembered(device), None);
    remember(device.to_string(), OTHER);
    assert_eq!(remembered(device), Some(OTHER));
    assert_eq!(remembered("test-device-other"), None);
  }
}
