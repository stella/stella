//! Generated microphone sounds for tests: steady noises, and speech with the
//! traits that set it apart from them, syllables that rise and fall and
//! vowels that move its energy between bands. The same seed makes the same
//! sound.

use std::f64::consts::TAU;

use crate::dictation_audio::MODEL_SAMPLE_RATE;

const RATE: f64 = MODEL_SAMPLE_RATE as f64;
/// The first two formants of a few vowels, in Hz.
const VOWELS: [(f64, f64); 5] = [
  (300.0, 2_300.0),
  (700.0, 1_200.0),
  (400.0, 800.0),
  (500.0, 1_800.0),
  (350.0, 1_000.0),
];
/// Harmonics of a voice are generated up to here.
const VOICE_LIMIT_HZ: f64 = 3_000.0;

/// A small seeded generator (mulberry32).
pub struct Seeded(u32);

impl Seeded {
  pub const fn new(seed: u32) -> Self {
    Self(seed)
  }

  /// From 0 up to 1.
  pub fn unit(&mut self) -> f64 {
    self.0 = self.0.wrapping_add(0x6d2b_79f5);
    let mut value = (self.0 ^ (self.0 >> 15)).wrapping_mul(self.0 | 1);
    value ^= value.wrapping_add((value ^ (value >> 7)).wrapping_mul(value | 61));
    f64::from(value ^ (value >> 14)) / (f64::from(u32::MAX) + 1.0)
  }

  pub fn range(&mut self, from: f64, to: f64) -> f64 {
    from + (to - from) * self.unit()
  }

  /// Close to a normal distribution of variance one.
  fn normal(&mut self) -> f64 {
    ((0..6).map(|_| self.unit()).sum::<f64>() - 3.0) * std::f64::consts::SQRT_2
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Noise {
  White,
  /// Air: the same energy in every octave.
  Pink,
  /// A heater or a room far off: mostly low.
  Brown,
  /// Mains hum and its harmonics.
  Hum,
  /// A fan: air, the tone of its blades, and a slow, slight swell.
  Fan,
}

impl Noise {
  pub const ALL: [Self; 5] =
    [Self::White, Self::Pink, Self::Brown, Self::Hum, Self::Fan];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Voice {
  Voiced,
  Whispered,
}

/// 16 kHz samples in `seconds`.
pub fn length(seconds: f64) -> usize {
  (seconds * RATE) as usize
}

/// `samples` at a level of `dbfs` over their whole length.
fn at_level(mut samples: Vec<f64>, dbfs: f64) -> Vec<f64> {
  let power = samples.iter().map(|s| s * s).sum::<f64>() / samples.len().max(1) as f64;
  let gain = 10f64.powf(dbfs / 20.0) / power.sqrt().max(f64::MIN_POSITIVE);
  for sample in &mut samples {
    *sample *= gain;
  }
  samples
}

fn to_f32(samples: Vec<f64>) -> Vec<f32> {
  samples.into_iter().map(|sample| sample as f32).collect()
}

fn pink(random: &mut Seeded, count: usize) -> Vec<f64> {
  let (mut low, mut middle, mut high) = (0.0, 0.0, 0.0);
  (0..count)
    .map(|_| {
      let white = random.normal();
      low = 0.997_65 * low + 0.099_046 * white;
      middle = 0.963 * middle + 0.296_516 * white;
      high = 0.57 * high + 1.052_691 * white;
      low + middle + high + 0.184_8 * white
    })
    .collect()
}

/// Steady noise at `dbfs`.
pub fn noise(random: &mut Seeded, kind: Noise, count: usize, dbfs: f64) -> Vec<f32> {
  let seconds = |index: usize| index as f64 / RATE;
  let samples = match kind {
    Noise::White => (0..count).map(|_| random.normal()).collect(),
    Noise::Pink => pink(random, count),
    Noise::Brown => {
      let mut level = 0.0;
      (0..count)
        .map(|_| {
          level = 0.98 * level + random.normal();
          level
        })
        .collect()
    }
    Noise::Hum => {
      let mains = if random.unit() < 0.5 { 50.0 } else { 60.0 };
      (0..count)
        .map(|index| {
          let phase = TAU * mains * seconds(index);
          phase.sin()
            + 0.5 * (2.0 * phase).sin()
            + 0.3 * (3.0 * phase).sin()
            + 0.2 * (5.0 * phase).sin()
            + 0.05 * random.normal()
        })
        .collect()
    }
    Noise::Fan => {
      let blades = random.range(80.0, 240.0);
      pink(random, count)
        .into_iter()
        .enumerate()
        .map(|(index, air)| {
          let time = seconds(index);
          let tone = TAU * blades * time;
          air * (1.0 + 0.05 * (TAU * 1.3 * time).sin())
            + tone.sin()
            + 0.4 * (2.0 * tone).sin()
        })
        .collect()
    }
  };
  to_f32(at_level(samples, dbfs))
}

/// Noise shaped by one formant: a resonance at `hz`.
struct Formant {
  gain: f64,
  back: [f64; 2],
  heard: [f64; 2],
  given: [f64; 2],
}

impl Formant {
  fn new(hz: f64) -> Self {
    let turn = TAU * hz / RATE;
    let width = turn.sin() / 2.0;
    Self {
      gain: width / (1.0 + width),
      back: [
        -2.0 * turn.cos() / (1.0 + width),
        (1.0 - width) / (1.0 + width),
      ],
      heard: [0.0; 2],
      given: [0.0; 2],
    }
  }

  fn next(&mut self, sample: f64) -> f64 {
    let given = self.gain * (sample - self.heard[1])
      - self.back[0] * self.given[0]
      - self.back[1] * self.given[1];
    self.heard = [sample, self.heard[0]];
    self.given = [given, self.given[0]];
    given
  }
}

/// One syllable that rises and falls, at about 0 dBFS.
fn syllable(random: &mut Seeded, voice: Voice, count: usize) -> Vec<f64> {
  let vowel = (random.unit() * VOWELS.len() as f64) as usize;
  let (first, second) = VOWELS[vowel];
  let sound = match voice {
    Voice::Whispered => {
      let (mut low, mut high) = (Formant::new(first), Formant::new(second));
      (0..count)
        .map(|_| {
          let breath = random.normal();
          0.5 * low.next(breath) + high.next(breath)
        })
        .collect()
    }
    Voice::Voiced => {
      let pitch = random.range(90.0, 240.0);
      let harmonics = (1..)
        .map(|number| f64::from(number) * pitch)
        .take_while(|hz| *hz < VOICE_LIMIT_HZ)
        .map(|hz| {
          let near = |formant: f64| 1.0 / (1.0 + ((hz - formant) / 120.0).powi(2));
          let gain = near(first) + 0.5 * near(second) + 0.02;
          (hz, gain, random.range(0.0, TAU))
        })
        .collect::<Vec<_>>();
      (0..count)
        .map(|index| {
          let time = index as f64 / RATE;
          harmonics
            .iter()
            .map(|(hz, gain, phase)| gain * (TAU * hz * time + phase).sin())
            .sum()
        })
        .collect()
    }
  };
  at_level(sound, 0.0)
    .into_iter()
    .enumerate()
    .map(|(index, sample)| {
      let progress = (index as f64 + 0.5) / count as f64;
      sample * (std::f64::consts::PI * progress).sin()
    })
    .collect()
}

/// One short word at `dbfs`, such as "no".
pub fn word(random: &mut Seeded, voice: Voice, dbfs: f64) -> Vec<f32> {
  let count = length(random.range(0.15, 0.3));
  to_f32(at_level(syllable(random, voice, count), dbfs))
}

/// Speech without a pause at `dbfs`, cut anywhere: it may begin and end in
/// the middle of a word.
pub fn speech(random: &mut Seeded, voice: Voice, count: usize, dbfs: f64) -> Vec<f32> {
  let skipped = length(random.unit());
  let mut samples = Vec::new();
  while samples.len() < skipped + count {
    let spoken = length(random.range(0.12, 0.3));
    let gain = 10f64.powf(random.range(-6.0, 0.0) / 20.0);
    let next = syllable(random, voice, spoken);
    samples.extend(next.into_iter().map(|sample| sample * gain));
    let gap = length(random.range(0.0, 0.08));
    samples.extend(std::iter::repeat_n(0.0, gap));
  }
  to_f32(at_level(samples[skipped..skipped + count].to_vec(), dbfs))
}

/// `added` heard over `base` from sample `from` on.
pub fn over(mut base: Vec<f32>, from: usize, added: &[f32]) -> Vec<f32> {
  for (sample, extra) in base[from..].iter_mut().zip(added) {
    *sample += extra;
  }
  base
}
