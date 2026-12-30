//! Cuts a recording into stretches of speech while it is still going on, so
//! each stretch can be transcribed as soon as the speaker pauses. A pause is
//! [`PAUSE_MILLIS`] of frames below the speech level, or on a quiet microphone
//! not clearly above the noise heard so far, a steady offset aside; a stretch
//! is cut in the middle of its pause.
//! A stretch that grows to the length of one stella AI chunk is cut at its
//! quietest moment, the same cut an upload makes.
//!
//! Every decision is taken frame by frame on the audio alone, so where the
//! cuts fall never depends on how the microphone delivers its samples. Pure:
//! tested on synthetic audio, without a microphone or a clock.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine record")
)]

use crate::{
  dictation_audio::{
    FRAME_MILLIS, FrameGate, GATED_SPEECH_MILLIS, LEAD_MILLIS, MIN_SPEECH_MILLIS,
    MIN_STRETCH_MILLIS, PAUSE_MILLIS, Speech, samples_in,
  },
  dictation_cloud,
};

/// Splits mono audio at one sample rate into stretches as it arrives. Holds
/// only the audio since the last cut.
pub struct Segmenter {
  rate: u32,
  frame: usize,
  pause: usize,
  lead: usize,
  min_stretch: usize,
  gated_speech: usize,
  /// Audio since the last cut, not yet handed out.
  pending: Vec<f32>,
  /// How much of `pending` has been judged frame by frame.
  judged: usize,
  /// Whether `pending` holds a loud frame.
  heard: bool,
  /// Consecutive samples of loud frames in the current run.
  loud_run: usize,
  /// Longest consecutive run of loud frames since the last pause.
  max_loud_run: usize,
  /// Where in `pending` the quiet run after the last loud frame began.
  quiet_since: Option<usize>,
  /// Whether any sample at all was not exactly zero.
  signal: bool,
  /// Which frames are sound, against the noise heard so far.
  gate: FrameGate,
  /// Samples of quiet frames since the last loud one, across cuts.
  quiet_run: usize,
  /// Absolute sample offset of `pending[0]` from the start of the stream.
  offset: u64,
}

/// A completed speech stretch together with its exact sample span in the stream.
pub struct SpannedStretch {
  pub samples: Vec<f32>,
  pub start_sample: u64,
  pub end_sample: u64,
}

/// What is left once recording stops.
pub struct Rest {
  /// The audio after the last cut.
  pub samples: Vec<f32>,
  /// Absolute sample offset of `samples[0]` from the start of the stream.
  pub start_sample: u64,
  /// Whether the microphone delivered anything but exact zeros, which a
  /// denied microphone delivers instead of an error.
  pub signal: bool,
  /// Whether the pause gate heard speech in `samples`: a consecutive run of
  /// loud frames since the last pause reaching [`GATED_SPEECH_MILLIS`].
  pub heard: bool,
}

impl Rest {
  /// What decides whether the rest holds speech: the gate's own verdict
  /// once it heard speech, as for the stretches it cut, so a soft, short
  /// last word is not judged again by a stricter rule. A rest the gate
  /// heard nothing but a click in still has to hold sustained speech.
  pub const fn speech(&self) -> Speech {
    if self.heard {
      Speech::Gated
    } else {
      Speech::Sustained
    }
  }
}

impl Segmenter {
  pub fn new(rate: u32) -> Self {
    Self {
      rate,
      frame: samples_in(FRAME_MILLIS, rate).max(1),
      pause: samples_in(PAUSE_MILLIS, rate),
      lead: samples_in(LEAD_MILLIS, rate),
      min_stretch: samples_in(MIN_STRETCH_MILLIS, rate),
      gated_speech: samples_in(GATED_SPEECH_MILLIS, rate),
      pending: Vec::new(),
      judged: 0,
      heard: false,
      loud_run: 0,
      max_loud_run: 0,
      quiet_since: None,
      signal: false,
      gate: FrameGate::default(),
      quiet_run: 0,
      offset: 0,
    }
  }

  /// Adds captured audio and returns every stretch it completes, in order.
  pub fn push(&mut self, samples: &[f32]) -> Vec<Vec<f32>> {
    self
      .push_spanned(samples)
      .into_iter()
      .map(|stretch| stretch.samples)
      .collect()
  }

  /// Adds captured audio and returns every stretch it completes together with
  /// its exact sample span from the start of the stream.
  pub fn push_spanned(&mut self, samples: &[f32]) -> Vec<SpannedStretch> {
    self.signal |= samples.iter().any(|sample| *sample != 0.0);
    self.pending.extend_from_slice(samples);
    let mut stretches = Vec::new();
    while self.judged + self.frame <= self.pending.len() {
      let start = self.judged;
      self.judged += self.frame;
      if self.gate.quiet(&self.pending[start..self.judged]) {
        self.quiet_run += self.frame;
        self.on_quiet(start, &mut stretches);
      } else {
        self.quiet_run = 0;
        self.on_loud(start);
      }
      if let Some(cut) =
        dictation_cloud::cap_cut(&self.pending[..self.judged], self.rate)
      {
        stretches.push(self.cut(cut));
        // The cut falls inside speech, so what follows it is speech too.
        self.heard = true;
      }
    }
    stretches
  }

  fn on_loud(&mut self, start: usize) {
    if !self.heard {
      // Speech starts: only a short lead of the silence before it stays.
      self.drop_front(start.saturating_sub(self.lead));
    }
    self.heard = true;
    self.loud_run += self.frame;
    self.max_loud_run = self.max_loud_run.max(self.loud_run);
    self.quiet_since = None;
  }

  fn on_quiet(&mut self, start: usize, stretches: &mut Vec<SpannedStretch>) {
    self.loud_run = 0;
    if !self.heard {
      // Silence before any speech is dropped in whole seconds as it
      // arrives, so a silent hold never piles up audio.
      let excess = self.judged.saturating_sub(self.lead);
      if excess >= self.rate as usize {
        self.drop_front(excess);
      }
      return;
    }
    let since = *self.quiet_since.get_or_insert(start);
    if self.judged - since >= self.pause && since >= self.min_stretch {
      stretches.push(self.cut(since + self.pause / 2));
      self.heard = false;
      self.max_loud_run = 0;
    }
  }

  /// Hands out the audio before `at` and keeps the rest.
  fn cut(&mut self, at: usize) -> SpannedStretch {
    let start_sample = self.offset;
    let end_sample = start_sample.saturating_add(at as u64);
    let samples = self.pending.drain(..at).collect();
    self.offset = end_sample;
    self.judged -= at;
    self.quiet_since = self.quiet_since.map(|since| since.saturating_sub(at));
    SpannedStretch {
      samples,
      start_sample,
      end_sample,
    }
  }

  fn drop_front(&mut self, count: usize) {
    if count > 0 {
      self.pending.drain(..count);
      self.offset = self.offset.saturating_add(count as u64);
      self.judged -= count;
    }
  }

  /// How long the audio judged so far has been quiet at its end: since its
  /// last loud frame, or all of it when none was loud since the last cut.
  pub fn quiet_tail(&self) -> std::time::Duration {
    let quiet = if self.heard {
      self
        .quiet_since
        .map_or(0, |since| self.judged.saturating_sub(since))
    } else {
      self.judged
    };
    std::time::Duration::from_secs_f64(quiet as f64 / f64::from(self.rate.max(1)))
  }

  /// Whether speech since the last cut is still held.
  pub const fn holds_speech(&self) -> bool {
    self.heard
  }

  /// Cuts any speech still held when resuming from a pause so pre-pause audio
  /// is transcribed as an earlier stretch; discards silence-only pending audio.
  /// Short spoken clips are padded with trailing silence up to
  /// [`MIN_SPEECH_MILLIS`] so a brief word right before the pause is not dropped.
  pub fn cut_for_resume(&mut self) -> Option<Rest> {
    let start_sample = self.offset;
    let mut samples = std::mem::take(&mut self.pending);
    self.offset = start_sample.saturating_add(samples.len() as u64);
    self.judged = 0;
    self.quiet_since = None;
    self.loud_run = 0;
    let heard = self.max_loud_run >= self.gated_speech;
    self.max_loud_run = 0;
    let had_speech = std::mem::replace(&mut self.heard, false);
    if !had_speech {
      return None;
    }
    if heard {
      let min_samples = (MIN_SPEECH_MILLIS * self.rate as usize).div_ceil(1_000);
      if samples.len() < min_samples {
        samples.resize(min_samples, 0.0);
      }
    }
    Some(Rest {
      samples,
      start_sample,
      signal: true,
      heard,
    })
  }

  /// Hands out the speech held since the last cut once a pause follows it,
  /// however short the speech: a short phrase said after a pause gets its
  /// text without waiting for more speech. `None` without such speech.
  pub fn cut_at_pause(&mut self) -> Option<Vec<f32>> {
    let since = self.quiet_since?;
    if !self.heard || self.judged - since < self.pause {
      return None;
    }
    let stretch = self.cut(since + self.pause / 2).samples;
    self.heard = false;
    self.loud_run = 0;
    self.max_loud_run = 0;
    Some(stretch)
  }

  /// How long the audio judged so far has been quiet at its end, however
  /// it was cut: since its last loud frame, or all of it when none was
  /// loud. Unlike [`Self::quiet_tail`], silence dropped before speech
  /// still counts.
  pub fn quiet_for(&self) -> std::time::Duration {
    std::time::Duration::from_secs_f64(
      self.quiet_run as f64 / f64::from(self.rate.max(1)),
    )
  }

  /// Audio held for the stretch still going on.
  #[cfg(test)]
  pub fn pending(&self) -> usize {
    self.pending.len()
  }

  /// The audio after the last cut, once recording stops.
  pub fn finish(self) -> Rest {
    Rest {
      samples: self.pending,
      start_sample: self.offset,
      signal: self.signal,
      heard: self.max_loud_run >= self.gated_speech,
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const RATE: u32 = 16_000;

  fn millis(value: usize) -> usize {
    samples_in(value, RATE)
  }

  /// A tone well above the silence level, continuing in phase across calls.
  fn tone(from: usize, count: usize) -> impl Iterator<Item = f32> {
    (from..from + count).map(|index| 0.3 * ((index as f32) * 0.05).sin())
  }

  /// Audio of alternating speech and silence, in milliseconds.
  fn audio(parts: &[(bool, usize)]) -> Vec<f32> {
    let mut samples = Vec::new();
    for (loud, length) in parts {
      let count = millis(*length);
      if *loud {
        let from = samples.len();
        samples.extend(tone(from, count));
      } else {
        samples.extend(std::iter::repeat_n(0.0, count));
      }
    }
    samples
  }

  /// Every stretch, then the rest, pushing `samples` in blocks of `block`.
  fn split(samples: &[f32], block: usize) -> (Vec<Vec<f32>>, Rest) {
    let mut segmenter = Segmenter::new(RATE);
    let mut stretches = Vec::new();
    for piece in samples.chunks(block) {
      stretches.extend(segmenter.push(piece));
    }
    (stretches, segmenter.finish())
  }

  fn quiet_tail_after(parts: &[(bool, usize)]) -> std::time::Duration {
    let mut segmenter = Segmenter::new(RATE);
    segmenter.push(&audio(parts));
    segmenter.quiet_tail()
  }

  #[test]
  fn the_quiet_tail_counts_from_the_last_loud_frame() {
    use std::time::Duration;

    assert_eq!(quiet_tail_after(&[(true, 800)]), Duration::ZERO);
    assert_eq!(
      quiet_tail_after(&[(true, 800), (false, 100)]),
      Duration::from_millis(100)
    );
    // Speech again ends the quiet.
    assert_eq!(
      quiet_tail_after(&[(true, 800), (false, 100), (true, 40)]),
      Duration::ZERO
    );
    // Nothing loud at all: all of it is quiet.
    assert_eq!(
      quiet_tail_after(&[(false, 240)]),
      Duration::from_millis(240)
    );
    assert_eq!(quiet_tail_after(&[]), Duration::ZERO);
  }

  #[test]
  fn a_pause_after_speech_ends_a_stretch_in_its_middle() {
    let samples = audio(&[(true, 2_000), (false, 600), (true, 1_500)]);
    let (stretches, rest) = split(&samples, 1_600);
    assert_eq!(stretches.len(), 1);
    // The stretch ends a quarter second into the pause.
    assert_eq!(stretches[0].len(), millis(2_000 + PAUSE_MILLIS / 2));
    assert_eq!(stretches[0][..], samples[..stretches[0].len()]);
    // The rest is the next speech with the kept lead of silence before it.
    assert_eq!(rest.samples.len(), millis(LEAD_MILLIS + 1_500));
    assert_eq!(
      rest.samples[..],
      samples[samples.len() - rest.samples.len()..]
    );
    assert!(rest.signal);
  }

  #[test]
  fn a_shorter_pause_does_not_cut() {
    let samples = audio(&[
      (true, 2_000),
      (false, PAUSE_MILLIS - FRAME_MILLIS),
      (true, 1_000),
    ]);
    let (stretches, rest) = split(&samples, 1_600);
    assert!(stretches.is_empty());
    assert_eq!(rest.samples, samples);
    // One frame more and it does.
    let samples = audio(&[(true, 2_000), (false, PAUSE_MILLIS), (true, 1_000)]);
    assert_eq!(split(&samples, 1_600).0.len(), 1);
  }

  #[test]
  fn a_lone_word_waits_for_its_sentence() {
    let samples = audio(&[
      (true, 400),
      (false, 800),
      (true, 1_600),
      (false, 800),
      (true, 500),
    ]);
    let (stretches, rest) = split(&samples, 1_600);
    // The first pause follows less than a second of speech: no cut there.
    assert_eq!(stretches.len(), 1);
    assert_eq!(
      stretches[0].len(),
      millis(400 + 800 + 1_600 + PAUSE_MILLIS / 2)
    );
    // Nothing inside the stretch was dropped, the short pause included.
    assert_eq!(stretches[0][..], samples[..stretches[0].len()]);
    assert_eq!(rest.samples.len(), millis(LEAD_MILLIS + 500));
  }

  #[test]
  fn every_pause_cuts_once_and_the_pieces_rebuild_the_recording() {
    let samples = audio(&[
      (true, 1_500),
      (false, 700),
      (true, 3_000),
      (false, 1_200),
      (true, 2_000),
      (false, 520),
      (true, 1_000),
    ]);
    let (stretches, rest) = split(&samples, 480);
    // Each pause, from `start` to `end` in milliseconds, cuts at its middle
    // and drops the silence between the cut and the lead kept before the
    // next speech.
    let pauses = [(1_500, 2_200), (5_200, 6_400), (8_400, 8_920)];
    let mut expected = Vec::new();
    let mut from = 0;
    for (start, end) in pauses {
      let cut = millis(start + PAUSE_MILLIS / 2);
      expected.push(samples[from..cut].to_vec());
      from = millis(end - LEAD_MILLIS);
    }
    assert_eq!(stretches, expected);
    assert_eq!(rest.samples[..], samples[from..]);
    // Only silence was dropped.
    let held = stretches.iter().map(Vec::len).sum::<usize>() + rest.samples.len();
    assert_eq!(
      samples.len() - held,
      millis((700 - PAUSE_MILLIS) + (1_200 - PAUSE_MILLIS) + (520 - PAUSE_MILLIS))
    );
  }

  #[test]
  fn the_cuts_never_depend_on_how_the_audio_arrives() {
    let samples = audio(&[
      (false, 2_300),
      (true, 1_300),
      (false, 900),
      (true, 2_100),
      (false, 510),
      (true, 1_700),
      (false, 3_000),
    ]);
    let (reference, rest) = split(&samples, samples.len());
    assert_eq!(reference.len(), 3);
    for block in [1, 7, 160, 321, 1_000, 4_096] {
      let (stretches, other) = split(&samples, block);
      assert_eq!(stretches, reference, "block of {block}");
      assert_eq!(other.samples, rest.samples, "block of {block}");
    }
  }

  #[test]
  fn silence_before_speech_is_not_held() {
    let mut segmenter = Segmenter::new(RATE);
    for piece in audio(&[(false, 60_000)]).chunks(1_600) {
      assert!(segmenter.push(piece).is_empty());
    }
    // A minute of silence leaves less than a second and a half held.
    assert!(
      segmenter.pending() < millis(1_500),
      "{}",
      segmenter.pending()
    );
    let rest = segmenter.finish();
    assert!(!rest.signal, "exact zeros are no signal");
  }

  #[test]
  fn speech_keeps_a_short_lead_of_the_silence_before_it() {
    let samples = audio(&[(false, 3_000), (true, 1_000)]);
    let (stretches, rest) = split(&samples, 1_600);
    assert!(stretches.is_empty());
    assert_eq!(rest.samples.len(), millis(LEAD_MILLIS + 1_000));
    assert_eq!(
      rest.samples[..],
      samples[samples.len() - rest.samples.len()..]
    );
  }

  #[test]
  fn unbroken_speech_is_cut_before_it_outgrows_a_chunk() {
    let total = millis(150_000);
    let samples = tone(0, total).collect::<Vec<_>>();
    let (stretches, rest) = split(&samples, 4_800);
    assert_eq!(stretches.len(), 2);
    // `cap_cut` answers only for audio longer than one chunk.
    assert!(dictation_cloud::cap_cut(&samples, RATE).is_some());
    for stretch in &stretches {
      assert_eq!(dictation_cloud::cap_cut(stretch, RATE), None);
      assert!(stretch.len() > millis(50_000), "{}", stretch.len());
    }
    let held = stretches.iter().map(Vec::len).sum::<usize>() + rest.samples.len();
    assert_eq!(held, total);
  }

  #[test]
  fn a_pause_cut_and_a_length_cut_follow_each_other() {
    // A long first stretch is cut for length, then the pause still cuts the
    // speech that follows.
    let samples = audio(&[(true, 70_000), (false, 800), (true, 1_000)]);
    let (stretches, rest) = split(&samples, 1_600);
    assert_eq!(stretches.len(), 2);
    assert_eq!(dictation_cloud::cap_cut(&stretches[0], RATE), None);
    assert_eq!(
      stretches[0].len() + stretches[1].len(),
      millis(70_000 + PAUSE_MILLIS / 2)
    );
    assert!(!rest.samples.is_empty());
  }

  #[test]
  fn a_handed_out_stretch_is_no_longer_held() {
    let mut segmenter = Segmenter::new(RATE);
    let stretches = segmenter.push(&audio(&[(true, 5_000), (false, 600)]));
    assert_eq!(stretches.len(), 1);
    assert_eq!(segmenter.pending(), millis(600 - PAUSE_MILLIS / 2));
  }

  #[test]
  fn a_short_phrase_after_a_pause_is_handed_out_only_when_asked() {
    let mut segmenter = Segmenter::new(RATE);
    // Too short to be cut at its pause by itself.
    assert!(
      segmenter
        .push(&audio(&[(true, 600), (false, 900)]))
        .is_empty()
    );
    assert!(segmenter.holds_speech());
    let stretch = segmenter.cut_at_pause().unwrap();
    assert_eq!(stretch.len(), millis(600 + PAUSE_MILLIS / 2));
    assert!(!segmenter.holds_speech());
    assert_eq!(segmenter.cut_at_pause(), None);
    // Speech still going on is never cut.
    segmenter.push(&audio(&[(true, 300), (false, 200)]));
    assert_eq!(segmenter.cut_at_pause(), None);
  }

  #[test]
  fn the_quiet_after_speech_counts_across_its_cut_and_dropped_silence() {
    let mut segmenter = Segmenter::new(RATE);
    segmenter.push(&audio(&[(true, 2_000)]));
    assert_eq!(segmenter.quiet_for(), std::time::Duration::ZERO);
    // The pause cuts the stretch at 500 ms, and silence past a second
    // before the next speech is dropped; the quiet still grows.
    for elapsed in (100..=3_000).step_by(100) {
      segmenter.push(&audio(&[(false, 100)]));
      assert_eq!(
        segmenter.quiet_for(),
        std::time::Duration::from_millis(elapsed as u64),
        "{elapsed}"
      );
    }
    segmenter.push(&audio(&[(true, 100)]));
    assert_eq!(segmenter.quiet_for(), std::time::Duration::ZERO);
  }

  /// Speech at a comfortable level, then a pause on a quiet microphone,
  /// then `after`: the rest once recording stops.
  fn rest_after_a_pause(after: &[f32]) -> Rest {
    use crate::dictation_audio::tone_at_dbfs;

    let mut samples = tone_at_dbfs(-30.0, 1_200, RATE);
    samples.extend(tone_at_dbfs(-72.0, 600, RATE));
    samples.extend_from_slice(after);
    let (stretches, rest) = split(&samples, 1_600);
    assert_eq!(stretches.len(), 1);
    rest
  }

  #[test]
  fn a_soft_last_word_the_gate_heard_is_transcribed() {
    use crate::dictation_audio::{holds_speech, soft_last_word};

    let rest = rest_after_a_pause(&soft_last_word(RATE));
    assert!(rest.heard);
    assert_eq!(rest.speech(), Speech::Gated);
    assert!(holds_speech(&rest.samples, rest.speech()));
    // Judged again on its own, the word is too short and too soft.
    assert!(!holds_speech(&rest.samples, Speech::Sustained));
  }

  #[test]
  fn a_click_after_the_last_pause_is_not_speech() {
    use crate::dictation_audio::{holds_speech, tone_at_dbfs};

    // The key coming up, loud but over within two frames.
    let mut after = tone_at_dbfs(-72.0, 250, RATE);
    after.extend(tone_at_dbfs(-40.0, 30, RATE));
    after.extend(tone_at_dbfs(-72.0, 150, RATE));
    let rest = rest_after_a_pause(&after);
    assert!(!rest.heard);
    assert!(!holds_speech(&rest.samples, rest.speech()));
  }

  #[test]
  fn scattered_clicks_after_the_last_pause_are_not_speech() {
    use crate::dictation_audio::{holds_speech, tone_at_dbfs};

    // Four separate 40 ms clicks exceed GATED_SPEECH_MILLIS in total,
    // but no single consecutive run reaches it.
    let mut after = tone_at_dbfs(-72.0, 200, RATE);
    for _ in 0..4 {
      after.extend(tone_at_dbfs(-40.0, 40, RATE));
      after.extend(tone_at_dbfs(-72.0, 100, RATE));
    }
    let rest = rest_after_a_pause(&after);
    assert!(!rest.heard);
    assert_eq!(rest.speech(), Speech::Sustained);
    assert!(!holds_speech(&rest.samples, rest.speech()));
  }

  #[test]
  fn a_quiet_rest_after_the_last_pause_is_not_transcribed() {
    use crate::dictation_audio::{holds_speech, tone_at_dbfs};

    let rest = rest_after_a_pause(&tone_at_dbfs(-72.0, 500, RATE));
    assert!(!rest.heard);
    assert_eq!(rest.speech(), Speech::Sustained);
    assert!(!holds_speech(&rest.samples, rest.speech()));
  }

  #[test]
  fn push_spanned_assigns_monotonic_non_overlapping_boundaries() {
    let mut audio = Vec::new();
    audio.extend(tone(0, millis(1_200)));
    audio.extend(std::iter::repeat_n(0.0, millis(2_500)));
    audio.extend(tone(0, millis(1_200)));
    audio.extend(std::iter::repeat_n(0.0, millis(800)));
    audio.extend(tone(0, millis(600)));

    let mut segmenter = Segmenter::new(RATE);
    let stretches = segmenter.push_spanned(&audio);
    assert_eq!(stretches.len(), 2);
    assert_eq!(
      stretches[0].end_sample - stretches[0].start_sample,
      stretches[0].samples.len() as u64
    );
    assert_eq!(
      stretches[1].end_sample - stretches[1].start_sample,
      stretches[1].samples.len() as u64
    );
    assert!(
      stretches[1].start_sample > stretches[0].end_sample,
      "pause between stretches must advance start_sample past previous end_sample"
    );
    let rest = segmenter.finish();
    assert!(rest.start_sample >= stretches[1].end_sample);
    assert_eq!(
      rest.start_sample + rest.samples.len() as u64,
      audio.len() as u64
    );
  }
}
