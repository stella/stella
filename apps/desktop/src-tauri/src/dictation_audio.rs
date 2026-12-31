//! Turns captured microphone audio into what the speech model reads: 16 kHz
//! mono samples. Pure functions, so they are tested without a microphone.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine capture audio")
)]

pub const MODEL_SAMPLE_RATE: u32 = 16_000;
/// Shorter holds are accidental presses.
/// Shortest clip a speech model is asked to transcribe (300 ms).
pub(crate) const MIN_SPEECH_MILLIS: usize = 300;
/// Shortest clip a speech model is asked to transcribe at 16 kHz.
const MIN_SPEECH_SAMPLES: usize = samples_in(MIN_SPEECH_MILLIS, MODEL_SAMPLE_RATE);
/// A window at least this loud is speech on any microphone, unless all of the
/// audio is steady noise. Quieter audio is silence, on which speech models
/// invent closing phrases, unless it stands clearly above the noise of a quiet
/// microphone.
const SPEECH_DBFS: f32 = -54.0;
/// On a quiet microphone, windows this far above its noise floor are speech.
const ABOVE_FLOOR_DB: f32 = 12.0;
/// Even above a very low noise floor, quieter windows are never speech.
const LOWEST_SPEECH_DBFS: f32 = -66.0;
/// Speech above the noise floor lasts this long; a click or a breath does not.
const SUSTAINED_MILLIS: usize = 180;
/// Sound at the speech level counts once it lasts this long; a click does not.
const LOUD_SUSTAINED_MILLIS: usize = 90;
/// While a recording goes on, its noise floor follows louder frames this
/// slowly, in dB per frame, and quieter ones at once.
const FLOOR_RISE_DB: f32 = 0.02;
/// Loudness is judged over windows this long when deciding on speech.
const WINDOW_MILLIS: usize = 30;
/// The noise floor is the level this fraction of windows stays under.
const FLOOR_QUANTILE: f64 = 0.2;
/// The noise floor needs at least this many windows to be measured.
const FLOOR_WINDOWS: usize = 5;
/// Audio shorter than this is never taken for steady noise: a held vowel can
/// be as steady, but not for this long without a syllable.
const STEADY_MILLIS: usize = 2_000;
/// Windows averaged into one level when steadiness is judged: shorter ones
/// make low noise swing as far as quiet speech does.
const STEADY_WINDOWS: usize = 2;
/// The bands noise is compared with its own floor in, across the range of
/// speech. Speech as loud as the noise around it still stands out in the
/// bands where the noise is weaker.
const NOISE_BANDS: [NoiseBand; 6] = [
  NoiseBand::new(200.0, 4.5),
  NoiseBand::new(400.0, 4.0),
  NoiseBand::new(800.0, 3.5),
  NoiseBand::new(1_600.0, 3.0),
  NoiseBand::new(3_200.0, 3.0),
  NoiseBand::new(5_600.0, 3.0),
];
/// Exact digital silence reads as this level.
pub const SILENT_DBFS: f32 = -120.0;
/// Loudness is judged over frames this long while recording.
pub const FRAME_MILLIS: usize = 20;
/// This much silence after speech ends a stretch, which is then transcribed
/// while the speaker goes on.
pub const PAUSE_MILLIS: usize = 500;
/// A stretch shorter than this waits for the next pause, so the model never
/// gets a lone word without its sentence.
pub const MIN_STRETCH_MILLIS: usize = 1_000;
/// Silence kept before speech; longer silence is dropped as it arrives.
pub const LEAD_MILLIS: usize = PAUSE_MILLIS / 2;
/// The audio after the last pause is transcribed on the pause gate's word
/// once a consecutive run of loud frames reaches this length: longer than
/// key clicks, shorter than a soft, short word.
pub const GATED_SPEECH_MILLIS: usize = 5 * FRAME_MILLIS;
// Whole frames make up a pause, and a stretch outlasts the pause ending it.
const _: () = assert!(
  PAUSE_MILLIS.is_multiple_of(FRAME_MILLIS) && MIN_STRETCH_MILLIS > PAUSE_MILLIS
);
/// How long an input channel's power takes to follow its sound: long against
/// a voice's own waves, and short against its words, so a loud sound on one
/// input does not hold back a quieter voice on another.
const CHANNEL_POWER_MILLIS: usize = 30;
/// How long an input channel's steady offset takes to follow its signal.
const CHANNEL_OFFSET_MILLIS: usize = 300;
/// Added to the power of every input channel (-90 dBFS), so channels without
/// sound weigh the same.
const CHANNEL_POWER_FLOOR: f32 = 1e-9;
/// Filter half-width in input samples at the lowered cutoff.
const SINC_ZERO_CROSSINGS: f64 = 16.0;

/// The recent sound on one input channel.
#[derive(Debug, Clone, Copy, Default)]
struct ChannelLevel {
  /// The steady offset, which some microphones deliver and is not sound;
  /// known from the first sample on.
  offset: Option<f32>,
  power: f32,
}

impl ChannelLevel {
  fn follow(&mut self, sample: f32, steps: LevelSteps) {
    // A broken sample would stay in the level for good.
    if !sample.is_finite() {
      return;
    }
    // An input that delivers nothing is forgotten, its offset included: against
    // an old offset its silence would count as sound.
    if sample == 0.0 {
      if let Some(offset) = &mut self.offset {
        *offset -= steps.power * *offset;
      }
      self.power -= steps.power * self.power;
      return;
    }
    let sample = sample.clamp(-1.0, 1.0);
    let offset = self.offset.get_or_insert(sample);
    *offset += steps.offset * (sample - *offset);
    self.power += steps.power * ((sample - *offset).powi(2) - self.power);
  }
}

/// How far one frame moves a channel's level towards its sound.
#[derive(Debug, Clone, Copy)]
struct LevelSteps {
  offset: f32,
  power: f32,
}

/// Mixes one stream's interleaved audio into one channel, each input channel
/// weighted by its share of the recent power: an interface delivers every
/// input it has, and a plain average would divide the one microphone in use
/// by all of them. The weights add up to one, so nothing gets louder than its
/// input, and channels of equal power are averaged.
///
/// Lives as long as its stream, and moves frame by frame, so the mix never
/// depends on how the audio was cut into blocks.
#[derive(Debug)]
pub struct ChannelMixer {
  levels: Vec<ChannelLevel>,
  steps: LevelSteps,
}

impl ChannelMixer {
  pub fn new(channels: usize, rate: u32) -> Self {
    let step = |millis| 1.0 / samples_in(millis, rate).max(1) as f32;
    Self {
      levels: vec![ChannelLevel::default(); channels.max(1)],
      steps: LevelSteps {
        offset: step(CHANNEL_OFFSET_MILLIS),
        power: step(CHANNEL_POWER_MILLIS),
      },
    }
  }

  /// `interleaved` as one channel; a torn last frame is dropped.
  pub fn mix(&mut self, interleaved: &[f32]) -> Vec<f32> {
    let channels = self.levels.len();
    if channels == 1 {
      return interleaved.to_vec();
    }
    interleaved
      .chunks_exact(channels)
      .map(|frame| self.mix_frame(frame))
      .collect()
  }

  fn mix_frame(&mut self, frame: &[f32]) -> f32 {
    // The same sound on every channel is already mixed, and tells nothing
    // about which input is in use. In silence what was heard before fades.
    if let [first, rest @ ..] = frame
      && rest.iter().all(|sample| sample == first)
    {
      if *first == 0.0 {
        for level in &mut self.levels {
          level.follow(0.0, self.steps);
        }
      }
      return *first;
    }
    let mut mixed = 0.0;
    let mut total = 0.0;
    for (level, sample) in self.levels.iter_mut().zip(frame) {
      level.follow(*sample, self.steps);
      let power = level.power + CHANNEL_POWER_FLOOR;
      mixed += sample * power;
      total += power;
    }
    mixed / total
  }
}

/// Windowed-sinc resampling. Lowering the rate lowers the cutoff with it, so
/// frequencies the target rate cannot represent do not alias into speech.
pub fn resample(input: &[f32], from_rate: u32, to_rate: u32) -> Vec<f32> {
  if from_rate == to_rate || input.is_empty() {
    return input.to_vec();
  }
  let ratio = f64::from(to_rate) / f64::from(from_rate);
  let cutoff = ratio.min(1.0);
  let half_width = SINC_ZERO_CROSSINGS / cutoff;
  let output_len = (input.len() as f64 * ratio).round() as usize;
  (0..output_len)
    .map(|index| {
      let position = index as f64 / ratio;
      let first = (position - half_width).ceil().max(0.0) as usize;
      let last = ((position + half_width).floor() as usize).min(input.len() - 1);
      let mut sum = 0.0;
      let mut weights = 0.0;
      for (offset, sample) in input[first..=last].iter().enumerate() {
        let distance = (first + offset) as f64 - position;
        let weight = sinc(distance * cutoff) * hann(distance / half_width);
        sum += f64::from(*sample) * weight;
        weights += weight;
      }
      if weights.abs() < f64::EPSILON {
        0.0
      } else {
        (sum / weights) as f32
      }
    })
    .collect()
}

/// Samples in `millis` milliseconds at `rate`.
pub const fn samples_in(millis: usize, rate: u32) -> usize {
  millis * rate as usize / 1_000
}

fn sinc(x: f64) -> f64 {
  if x.abs() < 1e-9 {
    1.0
  } else {
    let phase = std::f64::consts::PI * x;
    phase.sin() / phase
  }
}

/// `position` runs from -1 to 1 across the window.
fn hann(position: f64) -> f64 {
  0.5 * (1.0 + (std::f64::consts::PI * position).cos())
}

/// Level of a window in dBFS once its steady offset is removed: some built-in
/// microphones deliver a constant offset that is not sound.
pub fn level_dbfs(window: &[f32]) -> f32 {
  level_dbfs_from(window, |&sample| sample)
}

/// Allocation-free DC-removed RMS level in dBFS over any sample slice,
/// skipping non-finite samples.
pub fn level_dbfs_from<T>(data: &[T], mut to_f32: impl FnMut(&T) -> f32) -> f32 {
  let (mut count, mut sum) = (0_usize, 0.0_f64);
  for sample in data {
    let v = f64::from(to_f32(sample));
    if v.is_finite() {
      sum += v;
      count += 1;
    }
  }
  if count == 0 {
    return SILENT_DBFS;
  }
  let n = count as f64;
  let offset = sum / n;
  let mut energy = 0.0_f64;
  for sample in data {
    let v = f64::from(to_f32(sample));
    if v.is_finite() {
      energy += (v - offset).powi(2);
    }
  }
  let rms = (energy / n).sqrt();
  if rms <= 0.0 {
    SILENT_DBFS
  } else {
    ((20.0 * rms.log10()) as f32).max(SILENT_DBFS)
  }
}

/// The level a window must reach to count as sound: the speech level, or on
/// a quiet microphone a level clearly above its noise floor.
fn threshold(floor: Option<f32>) -> f32 {
  floor.map_or(SPEECH_DBFS, |floor| {
    (floor + ABOVE_FLOOR_DB).clamp(LOWEST_SPEECH_DBFS, SPEECH_DBFS)
  })
}

/// Judges frames one by one as a recording arrives, at any rate: a frame is
/// sound when it reaches the speech level or, on a quiet microphone, stands
/// clearly above the noise heard so far. Nothing is quiet.
#[derive(Debug, Default)]
pub struct FrameGate {
  floor: Option<f32>,
}

impl FrameGate {
  pub fn quiet(&mut self, frame: &[f32]) -> bool {
    let level = level_dbfs(frame);
    let quiet = level < threshold(self.floor);
    // Exact digital silence says nothing about the room.
    if level > SILENT_DBFS {
      self.floor = Some(match self.floor {
        Some(floor) if floor < level => (floor + FLOOR_RISE_DB).min(level),
        _ => level,
      });
    }
    quiet
  }
}

/// The level most windows of background stay under, from the quieter windows.
/// Exact digital silence says nothing about the room and is left out.
fn noise_floor(levels: &[f32]) -> Option<f32> {
  let mut heard = levels
    .iter()
    .copied()
    .filter(|level| *level > SILENT_DBFS)
    .collect::<Vec<_>>();
  if heard.len() < FLOOR_WINDOWS {
    return None;
  }
  heard.sort_by(f32::total_cmp);
  let index = ((heard.len() - 1) as f64 * FLOOR_QUANTILE).round() as usize;
  Some(heard[index])
}

/// Whether 16 kHz audio holds speech: a short run of windows at the speech
/// level, or, on a quiet microphone, a longer run clearly above its noise.
fn heard(samples: &[f32]) -> bool {
  let window = samples_in(WINDOW_MILLIS, MODEL_SAMPLE_RATE);
  let levels = samples
    .chunks_exact(window)
    .map(level_dbfs)
    .collect::<Vec<_>>();
  let lasts = |threshold: f32, millis: usize| {
    let needed = millis.div_ceil(WINDOW_MILLIS);
    let mut run = 0;
    levels.iter().any(|level| {
      run = if *level >= threshold { run + 1 } else { 0 };
      run >= needed
    })
  };
  lasts(SPEECH_DBFS, LOUD_SUSTAINED_MILLIS)
    || noise_floor(&levels)
      .is_some_and(|floor| lasts(threshold(Some(floor)), SUSTAINED_MILLIS))
}

/// One band of 16 kHz audio, about as wide as its center.
#[derive(Debug, Clone, Copy)]
struct NoiseBand {
  center_hz: f64,
  /// How far in dB steady noise rises above its floor in this band by
  /// chance. The narrower the band, the further.
  steady_db: f32,
}

impl NoiseBand {
  const fn new(center_hz: f64, steady_db: f32) -> Self {
    Self {
      center_hz,
      steady_db,
    }
  }

  /// How far in dB the loudest moment of `samples` stands above the noise
  /// floor in this band.
  fn rise(self, samples: &[f32]) -> f32 {
    let window = samples_in(WINDOW_MILLIS, MODEL_SAMPLE_RATE);
    // Without the steady offset, which would ring in the filter.
    let offset =
      samples.iter().map(|s| f64::from(*s)).sum::<f64>() / samples.len().max(1) as f64;
    // A second-order band-pass.
    let turn = std::f64::consts::TAU * self.center_hz / f64::from(MODEL_SAMPLE_RATE);
    let width = turn.sin() / 2.0;
    let gain = width / (1.0 + width);
    let back = [
      -2.0 * turn.cos() / (1.0 + width),
      (1.0 - width) / (1.0 + width),
    ];
    let mut heard = [0.0; 2];
    let mut passed = [0.0; 2];
    let powers = samples
      .chunks_exact(window)
      .map(|frame| {
        let energy = frame
          .iter()
          .map(|sample| {
            let sample = f64::from(*sample) - offset;
            let next =
              gain * (sample - heard[1]) - back[0] * passed[0] - back[1] * passed[1];
            heard = [sample, heard[0]];
            passed = [next, passed[0]];
            next * next
          })
          .sum::<f64>();
        energy / window as f64
      })
      .collect::<Vec<_>>();
    let mut levels = powers
      .windows(STEADY_WINDOWS)
      .map(|run| {
        let power = run.iter().sum::<f64>() / STEADY_WINDOWS as f64;
        ((10.0 * power.log10()) as f32).max(SILENT_DBFS)
      })
      .collect::<Vec<_>>();
    levels.sort_by(f32::total_cmp);
    let floor = ((levels.len().saturating_sub(1)) as f64 * FLOOR_QUANTILE).round();
    match (levels.last(), levels.get(floor as usize)) {
      (Some(loudest), Some(floor)) => loudest - floor,
      _ => 0.0,
    }
  }
}

/// Whether 16 kHz audio is nothing but steady noise, however loud: long
/// enough to tell, and no moment of it stands out from its own noise floor
/// in any band. A doubt is speech.
fn steady_noise(samples: &[f32]) -> bool {
  samples.len() >= samples_in(STEADY_MILLIS, MODEL_SAMPLE_RATE)
    && NOISE_BANDS
      .iter()
      .all(|band| band.rise(samples) < band.steady_db)
}

/// What decides whether a piece of audio holds speech.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Speech {
  /// Its own windows: speech at the speech level or clearly above the
  /// piece's noise, lasting longer than a click or a breath.
  Sustained,
  /// The pause gate that cut the recording heard at least
  /// [`GATED_SPEECH_MILLIS`] of loud frames in it, against the noise of the
  /// whole recording. Enough for the audio after the last pause, where a
  /// soft last word is often too short to be sustained.
  Gated,
}

/// Whether 16 kHz audio is long enough to be worth transcribing and holds
/// speech by `speech`. Steady noise never does: both verdicts take loud sound
/// for speech.
pub fn holds_speech(samples: &[f32], speech: Speech) -> bool {
  samples.len() >= MIN_SPEECH_SAMPLES
    && match speech {
      Speech::Sustained => heard(samples),
      Speech::Gated => true,
    }
    && !steady_noise(samples)
}

/// A tone at `dbfs` lasting `millis` at `rate`, for tests across the
/// dictation modules.
#[cfg(test)]
pub fn tone_at_dbfs(dbfs: f32, millis: usize, rate: u32) -> Vec<f32> {
  let peak = 10f64.powf(f64::from(dbfs) / 20.0) * std::f64::consts::SQRT_2;
  (0..samples_in(millis, rate))
    .map(|index| {
      let time = index as f64 / f64::from(rate);
      (peak * (std::f64::consts::TAU * 220.0 * time).sin()) as f32
    })
    .collect()
}

/// The audio a quiet microphone leaves after the last pause when the
/// speaker ends on a short, soft word: a quarter second of room noise at
/// -72 dBFS, the word at -58 dBFS for 150 ms, then 100 ms of noise.
#[cfg(test)]
pub fn soft_last_word(rate: u32) -> Vec<f32> {
  [(-72.0, 250), (-58.0, 150), (-72.0, 100)]
    .into_iter()
    .flat_map(|(dbfs, millis)| tone_at_dbfs(dbfs, millis, rate))
    .collect()
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_test_sounds::{
    Noise, Seeded, Voice, length, noise, over, speech, word,
  };

  fn sine(frequency: f64, rate: u32, seconds: f64) -> Vec<f32> {
    let count = (f64::from(rate) * seconds) as usize;
    (0..count)
      .map(|index| {
        let time = index as f64 / f64::from(rate);
        (0.5 * (std::f64::consts::TAU * frequency * time).sin()) as f32
      })
      .collect()
  }

  fn rms(samples: &[f32]) -> f64 {
    let middle = &samples[samples.len() / 4..samples.len() * 3 / 4];
    let energy = middle.iter().map(|s| f64::from(*s).powi(2)).sum::<f64>();
    (energy / middle.len() as f64).sqrt()
  }

  const MIXER_RATE: u32 = 48_000;

  /// A voice on channel `live` of `channels`, every other one at `idle`.
  fn one_live_input(
    channels: usize,
    live: usize,
    voice: &[f32],
    idle: f32,
  ) -> Vec<f32> {
    voice
      .iter()
      .flat_map(|sample| {
        (0..channels).map(move |channel| if channel == live { *sample } else { idle })
      })
      .collect()
  }

  #[test]
  fn one_microphone_keeps_its_level_on_any_input_of_any_interface() {
    // Quiet speech, which an average over the inputs takes for silence.
    let voice = tone_at_dbfs(-50.0, 1_000, MIXER_RATE);
    for channels in 1..=8 {
      for live in 0..channels {
        // An unused input may deliver a steady offset louder than the voice.
        for idle in [0.0, 0.01] {
          let mono = ChannelMixer::new(channels, MIXER_RATE)
            .mix(&one_live_input(channels, live, &voice, idle));
          assert_eq!(mono.len(), voice.len());
          let lost = level_dbfs(&voice) - level_dbfs(&mono);
          assert!(
            lost.abs() < 0.5,
            "{live} of {channels} at {idle}: {lost} dB"
          );
        }
      }
    }
  }

  #[test]
  fn the_mix_does_not_depend_on_how_the_audio_was_cut() {
    let quiet = tone_at_dbfs(-70.0, 300, MIXER_RATE);
    let voice = tone_at_dbfs(-30.0, 300, MIXER_RATE);
    let audio = [
      one_live_input(6, 2, &voice, 0.0),
      one_live_input(6, 2, &quiet, 0.0),
      one_live_input(6, 4, &voice, 0.0),
    ]
    .concat();
    let whole = ChannelMixer::new(6, MIXER_RATE).mix(&audio);
    for frames in [1, 7, 512, 9_600] {
      let mut mixer = ChannelMixer::new(6, MIXER_RATE);
      let cut = audio
        .chunks(6 * frames)
        .flat_map(|block| mixer.mix(block))
        .collect::<Vec<_>>();
      assert_eq!(cut, whole, "{frames} frames a block");
    }
  }

  #[test]
  fn a_microphone_taking_over_fades_in_without_a_step() {
    let voice = tone_at_dbfs(-20.0, 1_000, MIXER_RATE);
    let mut mixer = ChannelMixer::new(2, MIXER_RATE);
    let before = mixer.mix(&one_live_input(2, 0, &voice, 0.0));
    let after = mixer.mix(&one_live_input(2, 1, &voice, 0.0));
    let steepest = |samples: &[f32]| {
      samples
        .windows(2)
        .map(|pair| (pair[1] - pair[0]).abs())
        .fold(0.0_f32, f32::max)
    };
    // From half a second before the handover: the first samples of a stream
    // are where its levels are learned.
    let joined = [&before[24_000..], &after[..]].concat();
    assert!(steepest(&joined) <= steepest(&voice) * 1.05);
    let settled = level_dbfs(&voice) - level_dbfs(&after[after.len() - 4_800..]);
    assert!(settled < 1.0, "{settled} dB lost once settled");
  }

  #[test]
  fn a_quiet_microphone_is_heard_soon_after_a_loud_one() {
    let loud = tone_at_dbfs(-20.0, 1_000, MIXER_RATE);
    let quiet = tone_at_dbfs(-50.0, 1_000, MIXER_RATE);
    // At once, and after a second in which every input is silent.
    for (silent_frames, heard_after) in [(0, 14_400), (48_000, 0)] {
      let mut mixer = ChannelMixer::new(2, MIXER_RATE);
      mixer.mix(&one_live_input(2, 0, &loud, 0.0));
      mixer.mix(&vec![0.0; 2 * silent_frames]);
      let mono = mixer.mix(&one_live_input(2, 1, &quiet, 0.0));
      let lost = level_dbfs(&quiet[heard_after..heard_after + 2_400])
        - level_dbfs(&mono[heard_after..heard_after + 2_400]);
      assert!(
        lost < 3.0,
        "{lost} dB lost after {silent_frames} silent frames"
      );
    }
  }

  #[test]
  fn an_input_that_goes_silent_leaves_no_offset_behind() {
    // From its peak on, so the first sample is far from the steady offset.
    let quarter_wave = MIXER_RATE as usize / 220 / 4;
    let loud = tone_at_dbfs(-6.0, 1_100, MIXER_RATE)[quarter_wave..].to_vec();
    let quiet = tone_at_dbfs(-46.0, 1_000, MIXER_RATE);
    for silent_frames in [0, 14_400, 48_000] {
      let mut mixer = ChannelMixer::new(2, MIXER_RATE);
      mixer.mix(&one_live_input(2, 0, &loud, 0.0));
      mixer.mix(&vec![0.0; 2 * silent_frames]);
      let mono = mixer.mix(&one_live_input(2, 1, &quiet, 0.0));
      let heard = 14_400..16_800;
      let lost = level_dbfs(&quiet[heard.clone()]) - level_dbfs(&mono[heard]);
      assert!(
        lost < 3.0,
        "{lost} dB lost after {silent_frames} silent frames"
      );
    }
  }

  #[test]
  fn channels_of_equal_power_are_averaged_exactly() {
    let voice = tone_at_dbfs(-30.0, 500, MIXER_RATE);
    let identical = voice.iter().flat_map(|s| [*s, *s]).collect::<Vec<_>>();
    assert_eq!(ChannelMixer::new(2, MIXER_RATE).mix(&identical), voice);
    // Equal power, different signals: the second side is flipped now and then.
    let flipped = voice
      .iter()
      .enumerate()
      .flat_map(|(index, s)| [*s, if index / 100 % 3 == 0 { -*s } else { *s }])
      .collect::<Vec<_>>();
    let halves = flipped.chunks(2).map(|f| (f[0] + f[1]) / 2.0);
    let mono = ChannelMixer::new(2, MIXER_RATE).mix(&flipped);
    for (mixed, average) in mono.iter().zip(halves) {
      assert!((mixed - average).abs() < 1e-3, "{mixed} is not {average}");
    }
  }

  #[test]
  fn a_mix_is_finite_and_never_louder_than_its_loudest_input() {
    let voice = tone_at_dbfs(-6.0, 200, MIXER_RATE);
    let hiss = tone_at_dbfs(-90.0, 200, MIXER_RATE);
    let audio = [
      vec![0.0; 6 * 4_800],
      one_live_input(6, 1, &hiss, 0.0),
      one_live_input(6, 1, &voice, -0.0001),
      vec![0.0; 6 * 4_800],
      one_live_input(6, 5, &hiss, 0.0),
    ]
    .concat();
    let mono = ChannelMixer::new(6, MIXER_RATE).mix(&audio);
    for (frame, mixed) in audio.chunks(6).zip(&mono) {
      let peak = frame.iter().fold(0.0_f32, |peak, s| peak.max(s.abs()));
      assert!(mixed.abs() <= peak * 1.000_01, "{mixed} from {frame:?}");
    }
    assert!(mono[..4_800].iter().all(|sample| *sample == 0.0));
  }

  #[test]
  fn a_sample_that_is_no_number_does_not_outlast_its_frame() {
    let voice = tone_at_dbfs(-30.0, 200, MIXER_RATE);
    let mut audio = one_live_input(3, 1, &voice, 0.0);
    audio[31] = f32::NAN;
    audio[61] = f32::INFINITY;
    audio[91] = f32::MAX;
    let mono = ChannelMixer::new(3, MIXER_RATE).mix(&audio);
    assert!(mono[31..].iter().all(|sample| sample.is_finite()));
    assert!((level_dbfs(&mono[4_800..]) - level_dbfs(&voice[4_800..])).abs() < 0.5);
  }

  #[test]
  fn a_single_channel_passes_through_the_mixer() {
    assert_eq!(
      ChannelMixer::new(1, MIXER_RATE).mix(&[0.25, 0.75]),
      vec![0.25, 0.75]
    );
  }

  #[test]
  fn a_torn_last_frame_is_dropped() {
    assert_eq!(
      ChannelMixer::new(2, MIXER_RATE).mix(&[1.0, 1.0, 1.0]),
      vec![1.0]
    );
  }

  #[test]
  fn resampling_keeps_the_duration() {
    let output = resample(&vec![0.0; 48_000], 48_000, 16_000);

    assert_eq!(output.len(), 16_000);
  }

  #[test]
  fn resampling_keeps_speech_band_energy() {
    let input = sine(440.0, 48_000, 0.5);

    let output = resample(&input, 48_000, 16_000);

    assert!((rms(&output) - rms(&input)).abs() < 0.01);
  }

  #[test]
  fn resampling_rejects_what_the_target_rate_cannot_hold() {
    let input = sine(12_000.0, 48_000, 0.5);

    let output = resample(&input, 48_000, 16_000);

    assert!(rms(&output) < 0.01, "aliased energy: {}", rms(&output));
  }

  #[test]
  fn resampling_raises_a_low_rate() {
    let output = resample(&sine(440.0, 8_000, 0.5), 8_000, 16_000);

    assert_eq!(output.len(), 8_000);
  }

  #[test]
  fn resampling_the_same_rate_changes_nothing() {
    assert_eq!(resample(&[0.1, 0.2], 16_000, 16_000), vec![0.1, 0.2]);
  }

  #[test]
  fn resampling_nothing_gives_nothing() {
    assert!(resample(&[], 48_000, 16_000).is_empty());
  }

  #[test]
  fn a_brief_press_is_not_speech() {
    assert!(!holds_speech(
      &sine(440.0, MODEL_SAMPLE_RATE, 0.1),
      Speech::Sustained
    ));
  }

  #[test]
  fn silence_is_not_speech() {
    assert!(!holds_speech(
      &vec![0.0; MODEL_SAMPLE_RATE as usize],
      Speech::Sustained
    ));
  }

  #[test]
  fn audible_audio_is_speech() {
    assert!(holds_speech(
      &sine(440.0, MODEL_SAMPLE_RATE, 1.0),
      Speech::Sustained
    ));
  }

  /// A tone whose level is `dbfs`, riding on a constant `offset`.
  fn tone_at(dbfs: f32, offset: f32, seconds: f64) -> Vec<f32> {
    let peak = 10f64.powf(f64::from(dbfs) / 20.0) * std::f64::consts::SQRT_2;
    sine(220.0, MODEL_SAMPLE_RATE, seconds)
      .into_iter()
      .map(|sample| (f64::from(sample) * 2.0 * peak) as f32 + offset)
      .collect()
  }

  /// Steady noise at about `dbfs`, the same on every run.
  fn noise_at(dbfs: f32, seconds: f64) -> Vec<f32> {
    let amplitude = 10f64.powf(f64::from(dbfs) / 20.0) * 3f64.sqrt();
    let count = (f64::from(MODEL_SAMPLE_RATE) * seconds) as usize;
    let mut state = 0x2545_f491_u32;
    (0..count)
      .map(|_| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let unit = f64::from(state) / f64::from(u32::MAX) * 2.0 - 1.0;
        (unit * amplitude) as f32
      })
      .collect()
  }

  fn mix(base: &mut [f32], from: usize, added: &[f32]) {
    for (sample, extra) in base[from..].iter_mut().zip(added) {
      *sample += extra;
    }
  }

  fn quiet(frame: &[f32]) -> bool {
    FrameGate::default().quiet(frame)
  }

  #[test]
  fn quiet_is_the_same_level_speech_is_measured_against() {
    assert!(quiet(&tone_at(SPEECH_DBFS - 1.0, 0.0, 1.0)));
    assert!(!quiet(&tone_at(SPEECH_DBFS + 1.0, 0.0, 1.0)));
    assert!(!holds_speech(
      &tone_at(SPEECH_DBFS - 1.0, 0.0, 1.0),
      Speech::Sustained
    ));
    assert!(holds_speech(
      &tone_at(SPEECH_DBFS + 1.0, 0.0, 1.0),
      Speech::Sustained
    ));
    assert!(quiet(&[]));
  }

  #[test]
  fn a_steady_offset_is_not_sound() {
    assert!(quiet(&vec![0.05; 320]));
    assert!(!holds_speech(
      &vec![0.05; MODEL_SAMPLE_RATE as usize],
      Speech::Sustained
    ));
  }

  #[test]
  fn speech_on_a_steady_offset_is_heard() {
    assert!(holds_speech(
      &tone_at(SPEECH_DBFS + 3.0, 0.05, 1.0),
      Speech::Sustained
    ));
  }

  #[test]
  fn quiet_speech_above_a_quiet_room_is_heard() {
    let mut audio = noise_at(-78.0, 2.0);
    mix(&mut audio, 8_000, &tone_at(-60.0, 0.0, 0.5));

    assert!(holds_speech(&audio, Speech::Sustained));
  }

  #[test]
  fn quiet_speech_needs_to_last() {
    let mut audio = noise_at(-78.0, 2.0);
    mix(&mut audio, 8_000, &tone_at(-60.0, 0.0, 0.06));

    assert!(!holds_speech(&audio, Speech::Sustained));
  }

  #[test]
  fn sound_close_to_the_room_noise_is_not_speech() {
    let mut audio = noise_at(-64.0, 2.0);
    mix(&mut audio, 8_000, &tone_at(-60.0, 0.0, 0.5));

    assert!(!holds_speech(&audio, Speech::Sustained));
  }

  #[test]
  fn a_click_is_not_speech() {
    let mut audio = vec![0.0; MODEL_SAMPLE_RATE as usize];
    mix(&mut audio, 8_000, &tone_at(-40.0, 0.0, 0.03));

    assert!(!holds_speech(&audio, Speech::Sustained));
  }

  #[test]
  fn frames_of_quiet_speech_stand_out_from_the_noise_heard_before() {
    let frame = samples_in(20, MODEL_SAMPLE_RATE);
    let mut gate = FrameGate::default();
    let mut noise = noise_at(-78.0, 1.0);
    for sample in &mut noise {
      *sample += 0.05;
    }
    assert!(noise.chunks_exact(frame).all(|part| gate.quiet(part)));
    let speech = tone_at(-60.0, 0.05, 1.0);

    assert!(speech.chunks_exact(frame).all(|part| !gate.quiet(part)));
    // Without the noise before it, the same speech is below the speech level.
    assert!(quiet(&speech[..frame]));
  }

  #[test]
  fn a_soft_short_word_counts_once_the_gate_heard_it() {
    let rest = soft_last_word(MODEL_SAMPLE_RATE);

    // Too short above the room to be sustained, and below the speech level.
    assert!(!holds_speech(&rest, Speech::Sustained));
    assert!(holds_speech(&rest, Speech::Gated));
  }

  #[test]
  fn a_brief_press_is_not_speech_even_when_the_gate_heard_it() {
    let press = tone_at(SPEECH_DBFS + 20.0, 0.0, 0.2);

    assert!(!holds_speech(&press, Speech::Gated));
  }

  #[test]
  fn room_noise_alone_is_not_speech() {
    assert!(!holds_speech(&noise_at(-60.0, 2.0), Speech::Sustained));
  }

  /// The generated sounds take their seeds from one count, so every case has
  /// one of its own.
  fn seeds() -> impl FnMut() -> Seeded {
    let mut seed = 0;
    move || {
      seed += 1;
      Seeded::new(seed)
    }
  }

  const VOICES: [Voice; 2] = [Voice::Voiced, Voice::Whispered];
  const VERDICTS: [Speech; 2] = [Speech::Sustained, Speech::Gated];

  #[test]
  fn steady_noise_alone_is_not_speech_at_any_level() {
    let mut next = seeds();
    for kind in Noise::ALL {
      let mut silent = 0;
      let mut heard = Vec::new();
      for seconds in [2.0, 4.0, 8.0] {
        for _ in 0..10 {
          let mut random = next();
          let dbfs = random.range(-50.0, -15.0);
          let audio = noise(&mut random, kind, length(seconds), dbfs);
          if VERDICTS
            .iter()
            .any(|verdict| holds_speech(&audio, *verdict))
          {
            heard.push((seconds, dbfs));
          } else {
            silent += 1;
          }
        }
      }
      // Low noise swings by chance, and a doubt counts as speech.
      assert!(silent >= 27, "{kind:?} counted as speech: {heard:?}");
    }
  }

  #[test]
  fn speech_over_steady_noise_is_heard() {
    let mut next = seeds();
    for voice in VOICES {
      for kind in Noise::ALL {
        // How far the speech is above the noise, down to not at all.
        for above in [15.0, 5.0, 0.0] {
          for _ in 0..3 {
            let mut random = next();
            let count = length(random.range(2.0, 4.0));
            let dbfs = random.range(-45.0, -20.0);
            let audio = over(
              noise(&mut random, kind, count, dbfs - above),
              0,
              &speech(&mut random, voice, count, dbfs),
            );
            for verdict in VERDICTS {
              assert!(
                holds_speech(&audio, verdict),
                "{voice:?} at {dbfs} dBFS, {above} dB above {kind:?}"
              );
            }
          }
        }
      }
    }
  }

  #[test]
  fn speech_in_a_silent_room_is_heard_however_the_recording_is_cut() {
    let mut next = seeds();
    for voice in VOICES {
      for seconds in [0.4, 1.0, 2.0, 5.0] {
        for _ in 0..5 {
          let mut random = next();
          let dbfs = random.range(-45.0, -15.0);
          let audio = speech(&mut random, voice, length(seconds), dbfs);
          assert!(
            holds_speech(&audio, Speech::Sustained),
            "{voice:?} at {dbfs} dBFS for {seconds} s"
          );
        }
      }
    }
  }

  #[test]
  fn one_short_word_in_long_noise_is_heard() {
    let mut next = seeds();
    for voice in VOICES {
      for kind in Noise::ALL {
        for _ in 0..4 {
          let mut random = next();
          let from = length(random.range(0.0, 7.6));
          let audio = over(
            noise(&mut random, kind, length(8.0), -35.0),
            from,
            &word(&mut random, voice, -35.0),
          );
          assert!(
            holds_speech(&audio, Speech::Sustained),
            "{voice:?} word at sample {from} in {kind:?}"
          );
        }
      }
    }
  }

  #[test]
  fn speech_is_heard_while_the_noise_floor_changes() {
    let mut next = seeds();
    for voice in VOICES {
      for kind in Noise::ALL {
        for (before, after) in [(-60.0, -35.0), (-35.0, -60.0)] {
          let mut random = next();
          let audio = [
            noise(&mut random, kind, length(3.0), before),
            noise(&mut random, kind, length(3.0), after),
          ]
          .concat();
          // Spoken on either side of the change.
          for from in [0.5, 3.5] {
            let spoken = speech(&mut random, voice, length(2.0), -35.0);
            let audio = over(audio.clone(), length(from), &spoken);
            assert!(
              holds_speech(&audio, Speech::Sustained),
              "{voice:?} at {from} s, {kind:?} from {before} to {after} dBFS"
            );
          }
        }
      }
    }
  }

  #[test]
  fn a_recording_too_short_to_know_its_noise_counts_as_speech() {
    let mut next = seeds();
    for kind in Noise::ALL {
      let audio = noise(&mut next(), kind, length(1.9), -35.0);
      assert!(holds_speech(&audio, Speech::Sustained), "{kind:?}");
    }
  }

  #[test]
  fn sound_below_the_lowest_speech_level_is_not_speech() {
    let mut audio = vec![0.0; MODEL_SAMPLE_RATE as usize * 2];
    mix(&mut audio, 8_000, &noise_at(-100.0, 1.9));
    mix(
      &mut audio,
      16_000,
      &tone_at(LOWEST_SPEECH_DBFS - 2.0, 0.0, 0.5),
    );

    assert!(!holds_speech(&audio, Speech::Sustained));
  }
}
