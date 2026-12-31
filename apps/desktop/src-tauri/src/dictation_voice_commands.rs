//! Phrases a speaker says to steer a dictation instead of dictating them.
//! A stop phrase ("konec diktátu", "end dictation") as the last words
//! before a pause finishes a hands-free dictation, and never reaches the
//! text. An instruction phrase ("pokyn k úpravě", "cleanup instruction")
//! near the end of a dictation turns the words after it into a one-off
//! instruction for AI cleanup, which are never typed either.
//!
//! A phrase matches whole words only, in any case, with or without
//! diacritics, apostrophes or hyphens, and with punctuation anywhere around
//! its words, since the speech model writes "Konec diktatu." as readily as
//! "konec diktátu". A longer word may also take another ending ("diktátem"
//! for "diktátu"), as Czech and Slovak speakers inflect. A phrase must have
//! two words and six letters, so one common word never ends a dictation.
//! Pure: tested without a model or a clock.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine listen")
)]

use serde::{Deserialize, Serialize};

use crate::dictation_spelling::{Piece, fold, pieces};

/// The fewest words in a phrase.
const MIN_WORDS: usize = 2;
/// The fewest letters in a phrase, its words together.
const MIN_LETTERS: usize = 6;
/// The most characters in one phrase.
pub const MAX_PHRASE_CHARS: usize = 60;
/// The most phrases a speaker lists.
pub const MAX_PHRASES: usize = 8;
/// A word of at least this many letters may end otherwise: its first this
/// many letters, and at most `ENDING_LETTERS` more on either side.
const STEM_LETTERS: usize = 5;
const ENDING_LETTERS: usize = 2;
/// The stored choices besides a list, which is stored as a JSON array.
/// Nothing stored means the built-in phrases too.
const BUILT_IN_VALUE: &str = "builtIn";
const OFF_VALUE: &str = "off";

/// The phrases that finish a hands-free dictation, by the language they
/// are said in. A speaker's languages pick theirs; English is the default
/// for a language without its own.
const STOP_PHRASES: &[(&str, &[&str])] = &[
  ("cs", &["konec diktátu"]),
  ("de", &["Diktat beenden"]),
  ("en", &["end dictation", "stop dictation"]),
  ("es", &["fin del dictado"]),
  ("et", &["dikteerimise lõpp"]),
  ("fr", &["fin de la dictée"]),
  ("hu", &["diktálás vége"]),
  ("lt", &["diktavimo pabaiga"]),
  ("lv", &["diktēšanas beigas"]),
  ("pl", &["koniec dyktowania"]),
  ("pt", &["fim do ditado"]),
  ("sk", &["koniec diktátu"]),
];
/// The phrases that turn the rest of a dictation into an instruction for
/// AI cleanup: unlikely in dictated text, and said before the instruction.
const INSTRUCTION_PHRASES: &[(&str, &[&str])] = &[
  ("cs", &["pokyn k úpravě"]),
  ("de", &["Anweisung zur Überarbeitung"]),
  ("en", &["cleanup instruction"]),
  ("es", &["instrucción de corrección"]),
  ("et", &["paranduse juhis"]),
  ("fr", &["consigne de correction"]),
  ("hu", &["javítási utasítás"]),
  ("lt", &["taisymo nurodymas"]),
  ("lv", &["labošanas norādījums"]),
  ("pl", &["instrukcja poprawek"]),
  ("pt", &["instrução de revisão"]),
  ("sk", &["pokyn na úpravu"]),
];
const FALLBACK_LANGUAGE: &str = "en";
/// The most words an instruction has: more after an instruction phrase are
/// dictated text that happens to hold the phrase.
const MAX_INSTRUCTION_WORDS: usize = 30;

/// What a phrase tells a dictation to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceCommand {
  /// Finish a hands-free dictation.
  Stop,
  /// Hand the words after it to AI cleanup as an instruction.
  Instruction,
}

impl VoiceCommand {
  const fn built_in(self) -> &'static [(&'static str, &'static [&'static str])] {
    match self {
      Self::Stop => STOP_PHRASES,
      Self::Instruction => INSTRUCTION_PHRASES,
    }
  }
}

/// Which phrases a dictation listens for: the built-in ones for the
/// speaker's languages, the speaker's own, or none.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum Phrases {
  #[default]
  BuiltIn,
  Own {
    phrases: Vec<String>,
  },
  Off,
}

impl Phrases {
  /// The stored choice; anything unreadable reads as the built-in phrases.
  pub fn parse(stored: Option<&str>) -> Self {
    match stored {
      None | Some(BUILT_IN_VALUE) => Self::BuiltIn,
      Some(OFF_VALUE) => Self::Off,
      Some(stored) => match serde_json::from_str::<Vec<String>>(stored)
        .ok()
        .and_then(|phrases| own_phrases(phrases).ok())
      {
        Some(phrases) => Self::Own { phrases },
        None => {
          tracing::warn!("stored dictation phrases are unreadable");
          Self::BuiltIn
        }
      },
    }
  }

  /// What is stored for the choice.
  pub fn stored(&self) -> String {
    match self {
      Self::BuiltIn => BUILT_IN_VALUE.to_string(),
      Self::Own { phrases } => serde_json::Value::from(phrases.clone()).to_string(),
      Self::Off => OFF_VALUE.to_string(),
    }
  }

  /// The phrases listened for by a speaker of `languages`.
  pub fn listened(&self, command: VoiceCommand, languages: &[&str]) -> Vec<String> {
    match self {
      Self::BuiltIn => built_in_phrases(command, languages),
      Self::Own { phrases } => phrases.clone(),
      Self::Off => Vec::new(),
    }
  }

  /// The choice as the settings window shows it, with the built-in phrases
  /// for `languages` it offers.
  pub fn snapshot(&self, command: VoiceCommand, languages: &[&str]) -> PhrasesSnapshot {
    let built_in = built_in_phrases(command, languages);
    match self {
      Self::BuiltIn => PhrasesSnapshot::BuiltIn { built_in },
      Self::Own { phrases } => PhrasesSnapshot::Own {
        phrases: phrases.clone(),
        built_in,
      },
      Self::Off => PhrasesSnapshot::Off { built_in },
    }
  }

  /// The choice as asked for, with an own list checked as [`own_phrases`]
  /// checks it.
  pub fn checked(self) -> Result<Self, PhrasesProblem> {
    match self {
      Self::Own { phrases } => {
        own_phrases(phrases).map(|phrases| Self::Own { phrases })
      }
      other => Ok(other),
    }
  }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum PhrasesSnapshot {
  #[serde(rename_all = "camelCase")]
  BuiltIn { built_in: Vec<String> },
  #[serde(rename_all = "camelCase")]
  Own {
    phrases: Vec<String>,
    built_in: Vec<String>,
  },
  #[serde(rename_all = "camelCase")]
  Off { built_in: Vec<String> },
}

/// Why a speaker's list cannot be listened for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhrasesProblem {
  Empty,
  TooMany,
  TooLong,
  TooFewWords,
  TooFewLetters,
}

impl PhrasesProblem {
  pub const fn message(self) -> &'static str {
    match self {
      Self::Empty => "list at least one phrase",
      Self::TooMany => "list at most eight phrases",
      Self::TooLong => "a phrase has at most sixty characters",
      Self::TooFewWords => "a phrase needs at least two words",
      Self::TooFewLetters => "a phrase needs at least six letters",
    }
  }
}

/// A speaker's list as it is kept: each phrase trimmed, blank ones and
/// repeats (as matched) left out, in the order given.
pub fn own_phrases(raw: Vec<String>) -> Result<Vec<String>, PhrasesProblem> {
  let mut kept: Vec<String> = Vec::new();
  let mut keys: Vec<Vec<String>> = Vec::new();
  for phrase in raw {
    let phrase = phrase.trim();
    if phrase.is_empty() {
      continue;
    }
    if phrase.chars().count() > MAX_PHRASE_CHARS {
      return Err(PhrasesProblem::TooLong);
    }
    let words = keys_of(phrase);
    if words.len() < MIN_WORDS {
      return Err(PhrasesProblem::TooFewWords);
    }
    let letters = words
      .iter()
      .flat_map(|word| word.chars())
      .filter(|character| character.is_alphabetic())
      .count();
    if letters < MIN_LETTERS {
      return Err(PhrasesProblem::TooFewLetters);
    }
    // A repeat is a phrase the matcher could not tell from one kept.
    let repeat = keys.iter().any(|known| {
      known.len() == words.len()
        && known
          .iter()
          .zip(&words)
          .all(|(left, right)| same_word(left, right))
    });
    if !repeat {
      keys.push(words);
      kept.push(phrase.to_string());
    }
  }
  if kept.is_empty() {
    return Err(PhrasesProblem::Empty);
  }
  if kept.len() > MAX_PHRASES {
    return Err(PhrasesProblem::TooMany);
  }
  Ok(kept)
}

/// The built-in phrases for `command` of `languages` (language tags), each
/// once, in the order of the languages; English's when none has its own.
pub fn built_in_phrases(command: VoiceCommand, languages: &[&str]) -> Vec<String> {
  let mut phrases: Vec<String> = Vec::new();
  for language in languages {
    let primary = language.split(['-', '_']).next().unwrap_or_default();
    if let Some((_, listed)) = command
      .built_in()
      .iter()
      .find(|(code, _)| code.eq_ignore_ascii_case(primary))
    {
      for phrase in *listed {
        if !phrases.iter().any(|known| known == phrase) {
          phrases.push((*phrase).to_string());
        }
      }
    }
  }
  if phrases.is_empty() {
    return built_in_phrases(command, &[FALLBACK_LANGUAGE]);
  }
  phrases
}

/// A dictation split at its instruction phrase.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Instructed {
  /// What was dictated before the phrase.
  pub text: String,
  /// The words after it, for AI cleanup.
  pub instruction: String,
}

/// `text` split at the last instruction phrase of `phrases`, or `None` when
/// it holds none with dictated text before it and an instruction of at most
/// [`MAX_INSTRUCTION_WORDS`] words after it; such text is dictated as it is.
/// What only joins the phrase to either side goes with it: "Vážený pane.
/// Pokyn k úpravě: formálněji." splits into "Vážený pane." and
/// "formálněji.".
pub fn split_instruction(text: &str, phrases: &[String]) -> Option<Instructed> {
  let spoken = words(text);
  let (start, end) = phrases
    .iter()
    .filter_map(|phrase| last_place(&spoken, &keys_of(phrase)))
    .max_by_key(|(start, _)| *start)?;
  let after = &spoken[end..];
  if after.is_empty() || after.len() > MAX_INSTRUCTION_WORDS || start == 0 {
    return None;
  }
  let text_end = spoken[start].start;
  // Everything after the phrase but what only set it off, so a sign or a
  // quotation mark the instruction starts with stays.
  let phrase_end = spoken[end - 1].end;
  Some(Instructed {
    text: text[..text_end].trim_end_matches(joining).to_string(),
    instruction: text[phrase_end..]
      .trim_start_matches(|character: char| {
        character.is_whitespace()
          || matches!(
            character,
            ':' | ',' | ';' | '.' | '!' | '?' | '…' | '–' | '—'
          )
      })
      .trim_end()
      .to_string(),
  })
}

/// Where the last run of `wanted` in `spoken` starts, and the word after it.
fn last_place(spoken: &[Word], wanted: &[String]) -> Option<(usize, usize)> {
  if wanted.len() < MIN_WORDS || spoken.len() < wanted.len() {
    return None;
  }
  (0..=spoken.len() - wanted.len()).rev().find_map(|start| {
    spoken[start..start + wanted.len()]
      .iter()
      .zip(wanted)
      .all(|(word, key)| same_word(&word.key, key))
      .then_some((start, start + wanted.len()))
  })
}

/// Whether the last words of `text` are one of `phrases`.
pub fn ends_with_phrase(text: &str, phrases: &[String]) -> bool {
  trailing_start(text, phrases).is_some()
}

/// `text` without the trailing stop phrase(s) of `phrases`, or `None` when
/// its last words are none of `phrases`. A phrase repeated at the end (e.g.
/// when the first was not heard) is stripped completely while any occurrence
/// in the middle of the text stays. What only joined a stripped phrase to the
/// text (spaces, commas, colons, semicolons, dashes) goes with it, and so
/// does a quotation mark or bracket that opened it; a sentence's own full
/// stop stays: "Děkuji. Konec diktátu." reads "Děkuji.".
pub fn strip_trailing(text: &str, phrases: &[String]) -> Option<String> {
  let (start, matched) = trailing_match(text, phrases)?;
  let matched = std::slice::from_ref(matched);
  let mut rest = text[..start]
    .trim_end_matches(|character| joining(character) || opening(character));
  while let Some((prev_start, _)) = trailing_match(rest, matched) {
    rest = rest[..prev_start]
      .trim_end_matches(|character| joining(character) || opening(character));
  }
  Some(rest.to_string())
}

/// A word of the text, folded for matching, and where it starts.
struct Word {
  key: String,
  start: usize,
  end: usize,
}

fn words(text: &str) -> Vec<Word> {
  let mut words = Vec::new();
  let mut offset = 0;
  for piece in pieces(text) {
    let (raw, is_word) = match piece {
      Piece::Word(raw) => (raw, true),
      Piece::Between(raw) => (raw, false),
    };
    if is_word {
      words.push(Word {
        key: fold(raw),
        start: offset,
        end: offset + raw.len(),
      });
    }
    offset += raw.len();
  }
  words
}

fn keys_of(phrase: &str) -> Vec<String> {
  words(phrase).into_iter().map(|word| word.key).collect()
}

/// Where in `text` the phrase its last words are starts; the longest phrase
/// when several end it.
fn trailing_start(text: &str, phrases: &[String]) -> Option<usize> {
  trailing_match(text, phrases).map(|(start, _)| start)
}

/// Where in `text` the phrase its last words are starts and which phrase
/// matched; the longest phrase when several end it.
fn trailing_match<'a>(
  text: &str,
  phrases: &'a [String],
) -> Option<(usize, &'a String)> {
  let spoken = words(text);
  phrases
    .iter()
    .filter_map(|phrase| {
      let wanted = keys_of(phrase);
      if wanted.len() < MIN_WORDS || spoken.len() < wanted.len() {
        return None;
      }
      let tail = &spoken[spoken.len() - wanted.len()..];
      tail
        .iter()
        .zip(&wanted)
        .all(|(word, key)| same_word(&word.key, key))
        .then(|| (tail[0].start, phrase))
    })
    .min_by_key(|(start, _)| *start)
}

/// Whether a spoken word is the phrase's word: the same letters, or past a
/// long enough stem another short ending.
fn same_word(spoken: &str, wanted: &str) -> bool {
  if spoken == wanted {
    return true;
  }
  let stem = spoken
    .chars()
    .zip(wanted.chars())
    .take_while(|(left, right)| left == right)
    .count();
  stem >= STEM_LETTERS
    && spoken.chars().count() - stem <= ENDING_LETTERS
    && wanted.chars().count() - stem <= ENDING_LETTERS
}

/// A quotation mark or bracket that can open a phrase, in the dictation
/// languages' styles.
const fn opening(character: char) -> bool {
  matches!(
    character,
    '"' | '“' | '„' | '‘' | '‚' | '«' | '‹' | '»' | '(' | '['
  )
}

const fn joining(character: char) -> bool {
  character.is_whitespace() || matches!(character, ',' | ';' | ':' | '-' | '–' | '—')
}

#[cfg(test)]
mod tests {
  use super::*;

  fn phrases(list: &[&str]) -> Vec<String> {
    list.iter().map(|phrase| (*phrase).to_string()).collect()
  }

  /// A dictation, the phrases listened for, and the text once its stop
  /// phrase is stripped; `None` when it does not end with one.
  const CASES: &[(&str, &[&str], Option<&str>)] = &[
    (
      "Děkuji. Konec diktátu.",
      &["konec diktátu"],
      Some("Děkuji."),
    ),
    ("děkuji, konec diktatu", &["konec diktátu"], Some("děkuji")),
    (
      "Děkuji – KONEC DIKTÁTU!",
      &["konec diktátu"],
      Some("Děkuji"),
    ),
    (
      "S pozdravem konec diktátem",
      &["konec diktátu"],
      Some("S pozdravem"),
    ),
    (
      "Ďakujem. Koniec diktátu.",
      &["koniec diktátu"],
      Some("Ďakujem."),
    ),
    (
      "We ship on Friday. End dictation.",
      &["end dictation"],
      Some("We ship on Friday."),
    ),
    ("We ship. Stop-dictation.", &["stop dictation"], None),
    ("konec diktátu", &["konec diktátu"], Some("")),
    ("Konec diktátu a pak dál.", &["konec diktátu"], None),
    ("To je konec diktátoru", &["konec diktátu"], None),
    ("Koncem diktátu", &["konec diktátu"], None),
    ("nekonec diktátu", &["konec diktátu"], None),
    ("Fin de la dictée.", &["fin de la dictée"], Some("")),
    ("“End dictation.”", &["end dictation"], Some("")),
    (
      "Řekl „ahoj“. „Konec diktátu.“",
      &["konec diktátu"],
      Some("Řekl „ahoj“."),
    ),
    (
      "Il a dit : « fin de la dictée »",
      &["fin de la dictée"],
      Some("Il a dit"),
    ),
    ("Szia. Diktálás vége", &["diktálás vége"], Some("Szia.")),
    (
      "Text, end dictation, stop dictation",
      &["stop dictation", "end dictation"],
      Some("Text, end dictation"),
    ),
    ("", &["konec diktátu"], None),
    ("konec diktátu", &[], None),
  ];

  #[test]
  fn every_case_strips_as_listed() {
    for (text, listed, expected) in CASES {
      assert_eq!(
        strip_trailing(text, &phrases(listed)).as_deref(),
        *expected,
        "{text}"
      );
      assert_eq!(
        ends_with_phrase(text, &phrases(listed)),
        expected.is_some(),
        "{text}"
      );
    }
  }

  /// Deterministic random choices, so each run tries the same inputs.
  struct Draws(u64);

  impl Draws {
    fn next(&mut self) -> u64 {
      self.0 ^= self.0 << 13;
      self.0 ^= self.0 >> 7;
      self.0 ^= self.0 << 17;
      self.0
    }

    fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
      from[(self.next() % from.len() as u64) as usize]
    }
  }

  const WORDS: &[&str] = &[
    "smlouva",
    "podle",
    "§",
    "odst.",
    "1",
    "konec",
    "diktátu,",
    "lhůta",
    "Tribunal",
    "end",
    "dictation",
    "nájemce",
    "a",
    "–",
    "dne",
    "12.",
    "listopadu",
    "koniec",
  ];
  const PUNCTUATION: &[&str] = &["", ".", ",", "!", " ", "…", ":"];

  fn dictated(draws: &mut Draws) -> String {
    let count = draws.next() % 12;
    (0..count)
      .map(|_| draws.pick(WORDS))
      .collect::<Vec<_>>()
      .join(" ")
  }

  /// The phrase as a speech model may write it: any case, with or without
  /// its diacritics, with punctuation after it.
  fn spoken(phrase: &str, draws: &mut Draws) -> String {
    let words = phrase
      .split(' ')
      .map(|word| match draws.next() % 3 {
        0 => word.to_uppercase(),
        1 => fold(word),
        _ => word.to_string(),
      })
      .collect::<Vec<_>>()
      .join(" ");
    format!("{words}{}", draws.pick(PUNCTUATION))
  }

  #[test]
  fn a_dictation_that_ends_with_a_phrase_loses_only_the_phrase() {
    let mut draws = Draws(0x9e37_79b9_7f4a_7c15);
    for language in ["cs", "sk", "en", "de", "fr", "hu", "pl", "lv"] {
      let listed = built_in_phrases(VoiceCommand::Stop, &[language]);
      let named = listed.iter().map(String::as_str).collect::<Vec<_>>();
      for _ in 0..200 {
        let before = format!(
          "{}{}",
          dictated(&mut draws),
          draws.pick(&[" ", ", ", ". ", " – "])
        );
        let chosen = draws.pick(&named);
        if ends_with_phrase(&before, &[chosen.to_string()]) {
          continue;
        }
        let phrase = spoken(chosen, &mut draws);
        let joined = format!("{before}{phrase}");
        assert_eq!(
          strip_trailing(&joined, &listed).as_deref(),
          Some(before.trim_end_matches(joining)),
          "{joined}"
        );
      }
    }
  }

  #[test]
  fn a_dictation_that_goes_on_after_a_phrase_is_never_stripped() {
    let mut draws = Draws(0x2545_f491_4f6c_dd1d);
    let listed = built_in_phrases(VoiceCommand::Stop, &["cs", "en"]);
    for _ in 0..500 {
      let text = format!(
        "{} {} {} slovo{}",
        dictated(&mut draws),
        draws.pick(&["konec diktátu", "end dictation"]),
        dictated(&mut draws),
        draws.pick(PUNCTUATION)
      );
      assert_eq!(strip_trailing(&text, &listed), None, "{text}");
    }
  }

  #[test]
  fn text_without_a_phrase_is_never_stripped() {
    let mut draws = Draws(0x1234_5678_9abc_def1);
    let listed = built_in_phrases(VoiceCommand::Stop, &["cs", "sk", "en"]);
    let plain = ["smlouva", "lhůta", "nájemce", "dne", "podle", "Tribunal"];
    for _ in 0..500 {
      let count = draws.next() % 10;
      let text = (0..count)
        .map(|_| draws.pick(&plain))
        .collect::<Vec<_>>()
        .join(" ");
      assert_eq!(strip_trailing(&text, &listed), None, "{text}");
    }
  }

  #[test]
  fn the_speakers_languages_pick_the_built_in_phrases() {
    assert_eq!(
      built_in_phrases(VoiceCommand::Stop, &["cs"]),
      ["konec diktátu"]
    );
    assert_eq!(
      built_in_phrases(VoiceCommand::Stop, &["cs", "sk", "en"]),
      [
        "konec diktátu",
        "koniec diktátu",
        "end dictation",
        "stop dictation"
      ]
    );
    assert_eq!(
      built_in_phrases(VoiceCommand::Stop, &["pt-BR"]),
      ["fim do ditado"]
    );
    assert_eq!(
      built_in_phrases(VoiceCommand::Stop, &["ru"]),
      ["end dictation", "stop dictation"]
    );
    assert_eq!(
      built_in_phrases(VoiceCommand::Stop, &[]),
      ["end dictation", "stop dictation"]
    );
  }

  #[test]
  fn every_built_in_phrase_is_a_valid_own_phrase() {
    for (_, listed) in STOP_PHRASES.iter().chain(INSTRUCTION_PHRASES) {
      let listed = listed.iter().map(|phrase| (*phrase).to_string()).collect();
      assert!(own_phrases(listed).is_ok());
    }
  }

  #[test]
  fn an_own_list_is_trimmed_deduplicated_and_checked() {
    assert_eq!(
      own_phrases(phrases(&[
        " konec diktátu ",
        "",
        "Konec diktatu",
        "konec diktátem",
        "hotovo hotovo"
      ])),
      Ok(phrases(&["konec diktátu", "hotovo hotovo"]))
    );
    assert_eq!(own_phrases(phrases(&["", " "])), Err(PhrasesProblem::Empty));
    assert_eq!(
      own_phrases(phrases(&["konec"])),
      Err(PhrasesProblem::TooFewWords)
    );
    assert_eq!(
      own_phrases(phrases(&["a b c"])),
      Err(PhrasesProblem::TooFewLetters)
    );
    assert_eq!(
      own_phrases(vec!["slovo ".repeat(11)]),
      Err(PhrasesProblem::TooLong)
    );
    // Words no ending tolerance folds together, one phrase past the limit.
    let many = [
      "jedna", "dva", "tři", "čtyři", "pět", "šest", "sedm", "osm", "devět",
    ][..=MAX_PHRASES]
      .iter()
      .map(|word| format!("konec {word}"))
      .collect();
    assert_eq!(own_phrases(many), Err(PhrasesProblem::TooMany));
  }

  #[test]
  fn the_choice_survives_storing() {
    for choice in [
      Phrases::BuiltIn,
      Phrases::Off,
      Phrases::Own {
        phrases: phrases(&["hotovo a dost"]),
      },
    ] {
      assert_eq!(Phrases::parse(Some(&choice.stored())), choice);
    }
    assert_eq!(Phrases::parse(None), Phrases::BuiltIn);
    assert_eq!(Phrases::parse(Some("[\"x\"]")), Phrases::BuiltIn);
    assert_eq!(Phrases::parse(Some("{")), Phrases::BuiltIn);
  }

  #[test]
  fn off_listens_for_nothing_and_built_in_follows_the_languages() {
    assert!(
      Phrases::Off
        .listened(VoiceCommand::Stop, &["cs"])
        .is_empty()
    );
    assert_eq!(
      Phrases::BuiltIn.listened(VoiceCommand::Stop, &["sk"]),
      ["koniec diktátu"]
    );
    assert_eq!(
      Phrases::BuiltIn.listened(VoiceCommand::Instruction, &["sk"]),
      ["pokyn na úpravu"]
    );
    assert_eq!(
      Phrases::BuiltIn.snapshot(VoiceCommand::Stop, &["cs"]),
      PhrasesSnapshot::BuiltIn {
        built_in: phrases(&["konec diktátu"])
      }
    );
  }

  #[test]
  fn the_refusal_message_states_the_limits_this_module_checks() {
    let english: serde_json::Value =
      serde_json::from_str(include_str!("../../src/i18n/langs/en.json")).unwrap();
    let message = english["dictation"]["voicePhrases"]["saveFailed"]
      .as_str()
      .unwrap();
    for stated in [
      format!("{MIN_WORDS} words"),
      format!("{MIN_LETTERS} letters"),
      format!("{MAX_PHRASE_CHARS} characters"),
      format!("{MAX_PHRASES} phrases"),
    ] {
      assert!(message.contains(&stated), "{message} lacks {stated}");
    }
  }

  fn instructed(text: &str, instruction: &str) -> Instructed {
    Instructed {
      text: text.to_string(),
      instruction: instruction.to_string(),
    }
  }

  #[test]
  fn an_instruction_phrase_splits_off_the_words_after_it() {
    let listed = phrases(&["pokyn k úpravě", "cleanup instruction"]);
    for (text, expected) in [
      (
        "Vážený pane. Pokyn k úpravě: formálněji.",
        Some(instructed("Vážený pane.", "formálněji.")),
      ),
      (
        "vážený pane, pokyn k upravě napiš to jako odrážky",
        Some(instructed("vážený pane", "napiš to jako odrážky")),
      ),
      (
        "We ship on Friday. Cleanup instruction: make it a bulleted list.",
        Some(instructed("We ship on Friday.", "make it a bulleted list.")),
      ),
      // The last phrase splits; an earlier one stays text.
      (
        "Pokyn k úpravě smlouvy přišel včera. Pokyn k úpravě: kratší věty.",
        Some(instructed(
          "Pokyn k úpravě smlouvy přišel včera.",
          "kratší věty.",
        )),
      ),
      // A sign the instruction starts with stays.
      (
        "Lhůta 10 dní. Cleanup instruction: -10 % u ceny",
        Some(instructed("Lhůta 10 dní.", "-10 % u ceny")),
      ),
      // Nothing dictated before it, or nothing asked after it.
      ("Pokyn k úpravě: formálněji.", None),
      ("Vážený pane, pokyn k úpravě.", None),
      ("Dobrý den", None),
    ] {
      assert_eq!(split_instruction(text, &listed), expected, "{text}");
    }
  }

  #[test]
  fn a_long_rest_after_an_instruction_phrase_is_dictated_text() {
    let listed = phrases(&["pokyn k úpravě"]);
    let words = |count: usize| vec!["slovo"; count].join(" ");
    let at_limit = format!("Text. Pokyn k úpravě: {}", words(MAX_INSTRUCTION_WORDS));
    assert!(split_instruction(&at_limit, &listed).is_some());
    let past = format!("Text. Pokyn k úpravě: {}", words(MAX_INSTRUCTION_WORDS + 1));
    assert_eq!(split_instruction(&past, &listed), None);
  }

  #[test]
  fn a_split_keeps_every_word_on_one_side_or_the_other() {
    let mut draws = Draws(0x0bad_5eed_1234_5678);
    let listed = built_in_phrases(VoiceCommand::Instruction, &["cs", "en"]);
    let named = listed.iter().map(String::as_str).collect::<Vec<_>>();
    for _ in 0..500 {
      let before = format!(
        "slovo {}{}",
        dictated(&mut draws),
        draws.pick(&[" ", ", ", ". "])
      );
      let instruction = format!("kratší {} věty", dictated(&mut draws));
      let phrase = spoken(draws.pick(&named), &mut draws);
      let joined = format!(
        "{before}{phrase}{}{instruction}",
        draws.pick(&[" ", ": ", " – "])
      );
      let split =
        split_instruction(&joined, &listed).unwrap_or_else(|| panic!("{joined}"));
      assert_eq!(split.instruction, instruction, "{joined}");
      assert_eq!(split.text, before.trim_end_matches(joining), "{joined}");
    }
  }

  #[test]
  fn text_without_an_instruction_phrase_is_never_split() {
    let mut draws = Draws(0x5151_7a7a_0101_9e9e);
    let listed = built_in_phrases(VoiceCommand::Instruction, &["cs", "sk", "en"]);
    for _ in 0..500 {
      let text = dictated(&mut draws);
      assert_eq!(split_instruction(&text, &listed), None, "{text}");
    }
  }

  #[test]
  fn repeated_stop_phrase_at_the_end_is_stripped_while_middle_stays() {
    let listed = phrases(&["end dictation", "konec diktátu"]);
    for (text, expected) in [
      // Twice at the end (space, ".", and "," between).
      ("Hello world end dictation end dictation", "Hello world"),
      ("Hello world. End dictation. End dictation.", "Hello world."),
      ("Hello world, end dictation, end dictation.", "Hello world"),
      ("Hello world. End dictation, end dictation.", "Hello world."),
      // Three times at the end.
      (
        "Děkuji. Konec diktátu. Konec diktátu. Konec diktátu.",
        "Děkuji.",
      ),
      (
        "Hello, end dictation, end dictation, end dictation",
        "Hello",
      ),
      // Only repeated stop phrases -> empty.
      ("End dictation. End dictation.", ""),
      // Once in the middle stays; repeated ones at the end go.
      (
        "Say end dictation to stop. End dictation. End dictation.",
        "Say end dictation to stop.",
      ),
      (
        "Say end dictation to stop. End dictation.",
        "Say end dictation to stop.",
      ),
    ] {
      assert_eq!(
        strip_trailing(text, &listed).as_deref(),
        Some(expected),
        "{text}"
      );
    }
    // Only in the middle (not at the end): nothing stripped.
    assert_eq!(strip_trailing("Say end dictation to stop.", &listed), None);
  }
}
