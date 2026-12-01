//! Writes legal citations a speaker dictated as words in their written
//! form: "paragrafu dva odstavce jedna písmene a" reads "§ 2 odst. 1
//! písm. a)", "zákon číslo osmdesát devět lomeno dva tisíce dvanáct
//! sbírky" reads "zákon č. 89/2012 Sb.". Applied to every dictation,
//! transcribed here or by stella AI, before cleanup, so the text is right
//! with cleanup off.
//!
//! The twin of `@stll/transcript/citations`: both read the words from
//! `packages/transcript/src/citations.rules.json` and pass the cases in
//! `citations.fixtures.json`. The rules follow the Czech and Slovak
//! governments' legislative rules, with a no-break space between § or an
//! abbreviation and its number; that module says which rule is whose.
//! Several languages apply only the rules they share, so Czech
//! abbreviations never reach Slovak text. Pure: tested without a model.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine transcribe")
)]

use std::{collections::BTreeMap, sync::OnceLock};

use serde::Deserialize;

use crate::dictation_spelling::{cased_like, combining, compose};

const RULES: &str =
  include_str!("../../../../packages/transcript/src/citations.rules.json");

/// Between a unit and its number: the line never breaks there.
const NO_BREAK_SPACE: char = '\u{A0}';

/// How dictated citations are written: in citation form, or as dictated.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CitationForm {
  #[default]
  Written,
  AsDictated,
}

impl CitationForm {
  pub const ALL: [Self; 2] = [Self::Written, Self::AsDictated];

  pub const fn stored(self) -> &'static str {
    match self {
      Self::Written => "written",
      Self::AsDictated => "as-dictated",
    }
  }

  /// The stored preference; anything unknown reads as the default.
  pub fn parse(stored: Option<&str>) -> Self {
    Self::ALL
      .into_iter()
      .find(|form| Some(form.stored()) == stored)
      .unwrap_or_default()
  }
}

impl serde::Serialize for CitationForm {
  fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(self.stored())
  }
}

/// `text` with its citations as `form` asks, by the rules the languages of
/// `languages` (language tags) share.
pub fn write(text: &str, form: CitationForm, languages: &[&str]) -> String {
  match form {
    CitationForm::AsDictated => text.to_string(),
    CitationForm::Written => write_citations(text, &citation_languages(languages)),
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RulesFile {
  #[cfg_attr(not(test), allow(dead_code, reason = "checked by the tests"))]
  forms: Vec<String>,
  #[cfg_attr(not(test), allow(dead_code, reason = "checked by the tests"))]
  default_form: String,
  languages: BTreeMap<String, LanguageRules>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LanguageRules {
  units: Vec<Unit>,
  joiners: Vec<String>,
  act: Act,
  collections: Vec<Collection>,
  numbers: Numbers,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Leading {
  Written,
  Spoken,
  Never,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Designator {
  Number,
  Letter,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Unit {
  rank: u8,
  written: Option<String>,
  leading: Leading,
  designator: Designator,
  spoken: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Act {
  written: String,
  spoken: Vec<String>,
  slash: Vec<String>,
  acts: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Collection {
  written: String,
  spoken: Vec<Vec<String>>,
  from_year: Option<u32>,
  until_year: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Numbers {
  units: BTreeMap<String, u32>,
  teens: BTreeMap<String, u32>,
  tens: BTreeMap<String, u32>,
  hundreds: Vec<String>,
  thousands: Vec<String>,
  inverter: Option<String>,
}

fn rules_file() -> &'static RulesFile {
  static PARSED: OnceLock<RulesFile> = OnceLock::new();
  PARSED.get_or_init(|| {
    serde_json::from_str(RULES).expect("citations.rules.json is checked by the tests")
  })
}

/// The languages of `tags` that have citation rules, once each.
fn citation_languages(tags: &[&str]) -> Vec<&'static str> {
  let mut found: Vec<&'static str> = Vec::new();
  for tag in tags {
    let primary = tag
      .split(['-', '_'])
      .next()
      .unwrap_or_default()
      .to_lowercase();
    if let Some((language, _)) = rules_file().languages.get_key_value(primary.as_str())
      && !found.contains(&language.as_str())
    {
      found.push(language.as_str());
    }
  }
  found
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MorphemeKind {
  Unit,
  Teen,
  Ten,
  Hundred,
  Thousand,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Morpheme {
  Number(MorphemeKind, u32),
  Inverter,
}

struct SharedUnit {
  unit: Unit,
  heard: Vec<String>,
}

struct SharedAct {
  written: String,
  spoken: Vec<String>,
  slash: Vec<String>,
  acts: Vec<String>,
}

/// The rules of one or more languages, ready to match against.
struct Rules {
  units: Vec<SharedUnit>,
  joiners: Vec<String>,
  act: Option<SharedAct>,
  collections: Vec<Collection>,
  /// Number words and the parts compound ones are made of, longest first.
  morphemes: Vec<(String, Morpheme)>,
}

/// `text` with every dictated citation written in citation form, by the
/// rules `languages` share; unchanged with no languages.
fn write_citations(text: &str, languages: &[&str]) -> String {
  let Some(rules) = shared_rules(languages) else {
    return text.to_string();
  };
  let mut out = String::with_capacity(text.len());
  let mut at = 0;
  while let Some(character) = text[at..].chars().next() {
    let word = word_at(text, at);
    if word.is_none() && character != '§' {
      out.push(character);
      at += character.len_utf8();
      continue;
    }
    match act_at(text, at, &rules).or_else(|| chain_at(text, at, &rules)) {
      Some((written, end)) => {
        out.push_str(&written);
        at = end;
      }
      None => {
        let end = word.map_or(at + character.len_utf8(), |(_, end)| end);
        out.push_str(&text[at..end]);
        at = end;
      }
    }
  }
  out
}

/// The rules every one of `languages` has alike: a unit, joiner, act word
/// or number word counts only where each language spells and writes it the
/// same way.
fn shared_rules(languages: &[&str]) -> Option<Rules> {
  let all = &rules_file().languages;
  let mut chosen: Vec<&LanguageRules> = Vec::new();
  for language in languages {
    if let Some(rules) = all.get(*language)
      && !chosen.iter().any(|seen| std::ptr::eq(*seen, rules))
    {
      chosen.push(rules);
    }
  }
  let (first, rest) = chosen.split_first()?;
  let everywhere =
    |has: &dyn Fn(&LanguageRules) -> bool| rest.iter().all(|other| has(other));
  let units = first
    .units
    .iter()
    .filter_map(|unit| {
      let twins = rest
        .iter()
        .map(|other| {
          other.units.iter().find(|candidate| {
            candidate.rank == unit.rank
              && candidate.written == unit.written
              && candidate.leading == unit.leading
              && candidate.designator == unit.designator
          })
        })
        .collect::<Option<Vec<_>>>()?;
      let spoken = unit
        .spoken
        .iter()
        .filter(|word| twins.iter().all(|twin| twin.spoken.contains(word)))
        .cloned()
        .collect::<Vec<_>>();
      if unit.written.is_none() && spoken.is_empty() {
        return None;
      }
      let heard = spoken.iter().map(|word| key(word)).collect();
      Some(SharedUnit {
        unit: Unit {
          spoken,
          ..unit.clone()
        },
        heard,
      })
    })
    .collect();
  let kept = |list: &[String], of: &dyn Fn(&LanguageRules) -> &Vec<String>| {
    list
      .iter()
      .filter(|word| everywhere(&|other| of(other).contains(word)))
      .cloned()
      .collect::<Vec<_>>()
  };
  let act =
    everywhere(&|other| other.act.written == first.act.written).then(|| SharedAct {
      written: first.act.written.clone(),
      spoken: kept(&first.act.spoken, &|other| &other.act.spoken),
      slash: kept(&first.act.slash, &|other| &other.act.slash),
      acts: kept(&first.act.acts, &|other| &other.act.acts),
    });
  let collections = first
    .collections
    .iter()
    .filter_map(|collection| {
      let twins = rest
        .iter()
        .map(|other| {
          other.collections.iter().find(|candidate| {
            candidate.written == collection.written
              && candidate.from_year == collection.from_year
              && candidate.until_year == collection.until_year
          })
        })
        .collect::<Option<Vec<_>>>()?;
      let spoken = collection
        .spoken
        .iter()
        .filter(|phrase| twins.iter().all(|twin| twin.spoken.contains(phrase)))
        .cloned()
        .collect();
      Some(Collection {
        spoken,
        ..collection.clone()
      })
    })
    .collect();
  let mut morphemes = morphemes_of(first)
    .into_iter()
    .filter(|(word, morpheme)| {
      everywhere(&|other| {
        morphemes_of(other)
          .iter()
          .any(|(other_word, other_morpheme)| {
            other_word == word && other_morpheme == morpheme
          })
      })
    })
    .collect::<Vec<_>>();
  // Two words of one length never both start the same text, so ties need
  // no order.
  morphemes.sort_by_key(|(word, _)| std::cmp::Reverse(word.chars().count()));
  Some(Rules {
    units,
    joiners: kept(&first.joiners, &|other| &other.joiners),
    act,
    collections,
    morphemes,
  })
}

/// Every number word of a language and what it counts.
fn morphemes_of(rules: &LanguageRules) -> Vec<(String, Morpheme)> {
  let numbers = &rules.numbers;
  let table = |words: &BTreeMap<String, u32>, kind: MorphemeKind| {
    words
      .iter()
      .map(|(word, value)| (word.clone(), Morpheme::Number(kind, *value)))
      .collect::<Vec<_>>()
  };
  table(&numbers.units, MorphemeKind::Unit)
    .into_iter()
    .chain(table(&numbers.teens, MorphemeKind::Teen))
    .chain(table(&numbers.tens, MorphemeKind::Ten))
    .chain(
      numbers
        .hundreds
        .iter()
        .map(|word| (word.clone(), Morpheme::Number(MorphemeKind::Hundred, 100))),
    )
    .chain(
      numbers
        .thousands
        .iter()
        .map(|word| (word.clone(), Morpheme::Number(MorphemeKind::Thousand, 1000))),
    )
    .chain(
      numbers
        .inverter
        .iter()
        .map(|word| (word.clone(), Morpheme::Inverter)),
    )
    .collect()
}

/// A word as compared: composed and in lower case.
fn key(word: &str) -> String {
  compose(word).to_lowercase()
}

fn word_character(character: char) -> bool {
  character.is_alphanumeric() || combining(character)
}

const fn gap_character(character: char) -> bool {
  matches!(character, ' ' | '\t' | '\u{A0}' | '\u{202F}')
}

fn character_before(text: &str, at: usize) -> Option<char> {
  text[..at].chars().next_back()
}

/// The word starting at `at`, and where it ends, when one starts there.
fn word_at(text: &str, at: usize) -> Option<(&str, usize)> {
  if character_before(text, at).is_some_and(word_character) {
    return None;
  }
  let length = text[at..]
    .char_indices()
    .find(|(_, character)| !word_character(*character))
    .map_or(text.len() - at, |(offset, _)| offset);
  (length > 0).then(|| (&text[at..at + length], at + length))
}

/// Where the spaces from `at` on end: `at` when there are none.
fn gap_end(text: &str, at: usize) -> usize {
  text[at..]
    .char_indices()
    .find(|(_, character)| !gap_character(*character))
    .map_or(text.len(), |(offset, _)| at + offset)
}

/// The word before the spaces before `at`, or "" when none.
fn word_before(text: &str, at: usize) -> &str {
  let end = text[..at].trim_end_matches(gap_character).len();
  if end == at {
    return "";
  }
  let start = text[..end]
    .char_indices()
    .rev()
    .take_while(|(_, character)| word_character(*character))
    .last()
    .map_or(end, |(offset, _)| offset);
  &text[start..end]
}

/// Where `written` ends when it stands at `at`, in any case and with its
/// accents composed or not, as a whole: a word character never runs on
/// from its last letter.
fn written_at(text: &str, at: usize, written: &str) -> Option<usize> {
  // As many letters as the written form has, each with the accents after it.
  let mut letters = written.chars().count();
  let mut end = at;
  for character in text[at..].chars() {
    let mark = combining(character);
    if letters == 0 && !mark {
      break;
    }
    if !mark {
      letters -= 1;
    }
    end += character.len_utf8();
  }
  if letters > 0 || key(&text[at..end]) != key(written) {
    return None;
  }
  let starts_word = written.chars().next().is_some_and(word_character);
  let ends_word = written.chars().next_back().is_some_and(word_character);
  ((!starts_word || !character_before(text, at).is_some_and(word_character))
    && (!ends_word || !text[end..].chars().next().is_some_and(word_character)))
  .then_some(end)
}

struct UnitMatch<'r, 't> {
  unit: &'r Unit,
  original: &'t str,
  end: usize,
  /// Whether it stood as its written form, which a number may follow
  /// without a space.
  written: bool,
}

fn unit_at<'r, 't>(
  text: &'t str,
  at: usize,
  rules: &'r Rules,
) -> Option<UnitMatch<'r, 't>> {
  let word = word_at(text, at);
  for SharedUnit { unit, heard } in &rules.units {
    if let Some(end) = unit
      .written
      .as_deref()
      .and_then(|written| written_at(text, at, written))
    {
      return Some(UnitMatch {
        unit,
        original: &text[at..end],
        end,
        written: true,
      });
    }
    if let Some((spoken, end)) = word
      && heard.contains(&key(spoken))
    {
      return Some(UnitMatch {
        unit,
        original: spoken,
        end,
        written: false,
      });
    }
  }
  None
}

/// How the digits of a number may stand.
#[derive(Clone, Copy)]
enum Digits {
  /// Digits only, as an act's number and year.
  Plain,
  /// Digits with a lower-case letter after them, as a section's "2a".
  Section,
}

impl Digits {
  fn admits(self, word: &str) -> bool {
    let digits = word.trim_end_matches(|character: char| !character.is_ascii_digit());
    let suffix = &word[digits.len()..];
    !digits.is_empty()
      && digits.chars().all(|character| character.is_ascii_digit())
      && match self {
        Self::Plain => suffix.is_empty(),
        Self::Section => {
          suffix.is_empty()
            || (suffix.chars().count() == 1 && suffix.chars().all(char::is_lowercase))
        }
      }
  }
}

/// A number at `at`: digits, or number words, and where it ends.
fn number_at(
  text: &str,
  at: usize,
  rules: &Rules,
  digits: Digits,
) -> Option<(String, usize)> {
  let (first, first_end) = word_at(text, at)?;
  if first.chars().any(|character| character.is_ascii_digit()) {
    return digits.admits(first).then(|| (first.to_string(), first_end));
  }
  let mut reading = START;
  let mut end = at;
  let mut word = Some((first, first_end));
  while let Some((spoken, spoken_end)) = word {
    let Some(next) = morphemes_in(&key(spoken), &rules.morphemes).and_then(|parts| {
      parts
        .into_iter()
        .try_fold(reading, |state, (kind, value)| read(state, kind, value))
    }) else {
      break;
    };
    reading = next;
    end = spoken_end;
    let gap = gap_end(text, end);
    word = if gap == end { None } else { word_at(text, gap) };
  }
  (end != at).then(|| ((reading.total + reading.group).to_string(), end))
}

/// One letter, with the bracket that closes it when written so.
fn letter_at(text: &str, at: usize) -> Option<(String, usize)> {
  let (word, end) = word_at(text, at)?;
  let mut characters = word.chars();
  let letter = characters.next().filter(|letter| letter.is_alphabetic())?;
  if characters.next().is_some() {
    return None;
  }
  let closed = if text[end..].starts_with(')') {
    end + 1
  } else {
    end
  };
  Some((format!("{})", letter.to_lowercase()), closed))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
  Start,
  Hundreds,
  Tens,
  Units,
}

/// More letters than the longest number word one compound spells
/// ("tisícdeväťstodeväťdesiatdeväť" has 29): a longer word is none, and is
/// never split, so a long run of letters costs no deep search.
const MAX_NUMBER_WORD_LETTERS: usize = 48;

/// How far a number spoken as words has been read.
#[derive(Clone, Copy)]
struct Reading {
  total: u32,
  group: u32,
  place: Place,
  hundreds: bool,
  thousands: bool,
}

const START: Reading = Reading {
  total: 0,
  group: 0,
  place: Place::Start,
  hundreds: false,
  thousands: false,
};

/// The reading with one more number word, or none when it cannot follow.
fn read(state: Reading, kind: MorphemeKind, value: u32) -> Option<Reading> {
  let Reading { place, group, .. } = state;
  let opens = matches!(place, Place::Start | Place::Hundreds);
  match kind {
    MorphemeKind::Unit => (place != Place::Units).then_some(Reading {
      group: group + value,
      place: Place::Units,
      ..state
    }),
    MorphemeKind::Teen => opens.then_some(Reading {
      group: group + value,
      place: Place::Units,
      ..state
    }),
    MorphemeKind::Ten => opens.then_some(Reading {
      group: group + value,
      place: Place::Tens,
      ..state
    }),
    MorphemeKind::Hundred if state.hundreds => None,
    MorphemeKind::Hundred if place == Place::Start && group == 0 => Some(Reading {
      group: 100,
      place: Place::Hundreds,
      hundreds: true,
      ..state
    }),
    MorphemeKind::Hundred => (place == Place::Units && group < 20).then_some(Reading {
      group: group * 100,
      place: Place::Hundreds,
      hundreds: true,
      ..state
    }),
    MorphemeKind::Thousand => (!state.thousands).then_some(Reading {
      total: if group == 0 { 1 } else { group } * 1000,
      group: 0,
      place: Place::Start,
      hundreds: false,
      thousands: true,
    }),
  }
}

/// The number words `word` is made of ("dvadsaťjeden", "dvesto"), a unit
/// joined before its ten the Czech way ("jednadvacet") put after it; none
/// when it is not made of them.
fn morphemes_in(
  word: &str,
  morphemes: &[(String, Morpheme)],
) -> Option<Vec<(MorphemeKind, u32)>> {
  if word.chars().count() > MAX_NUMBER_WORD_LETTERS {
    return None;
  }
  let inverter = morphemes
    .iter()
    .find(|(_, morpheme)| *morpheme == Morpheme::Inverter);
  let parts = split(
    word,
    morphemes,
    inverter.map(|(spelling, _)| spelling.as_str()),
  )?;
  let mut ordered = Vec::with_capacity(parts.len());
  let mut index = 0;
  while let Some(part) = parts.get(index) {
    match (part, parts.get(index + 1), parts.get(index + 2)) {
      (
        Morpheme::Number(MorphemeKind::Unit, unit),
        Some(Morpheme::Inverter),
        Some(Morpheme::Number(MorphemeKind::Ten, ten)),
      ) => {
        ordered.push((MorphemeKind::Ten, *ten));
        ordered.push((MorphemeKind::Unit, *unit));
        index += 3;
      }
      (_, Some(Morpheme::Inverter), _) | (Morpheme::Inverter, _, _) => return None,
      (Morpheme::Number(kind, value), _, _) => {
        ordered.push((*kind, *value));
        index += 1;
      }
    }
  }
  Some(ordered)
}

fn split(
  rest: &str,
  morphemes: &[(String, Morpheme)],
  inverter: Option<&str>,
) -> Option<Vec<Morpheme>> {
  if rest.is_empty() {
    return Some(Vec::new());
  }
  for (spelling, morpheme) in morphemes {
    let Some(after) = rest.strip_prefix(spelling.as_str()) else {
      continue;
    };
    let Some(tail) = split(after, morphemes, inverter) else {
      continue;
    };
    let mut parts = vec![*morpheme];
    // "jednadvacet": the unit's own last letter joins it to the ten.
    if matches!(morpheme, Morpheme::Number(MorphemeKind::Unit, _))
      && inverter.is_some_and(|joining| spelling.ends_with(joining))
      && matches!(tail.first(), Some(Morpheme::Number(MorphemeKind::Ten, _)))
    {
      parts.push(Morpheme::Inverter);
    }
    parts.extend(tail);
    return Some(parts);
  }
  None
}

/// A unit with its numbers or letters, joined as spoken ("1 a 2").
struct Item<'r, 't> {
  unit: UnitMatch<'r, 't>,
  designators: Vec<String>,
  joiners: Vec<&'t str>,
  end: usize,
}

/// A citation of a unit starting at `at`, with the units under it: a unit
/// of a lower rank follows a higher one, each with its numbers or letters.
fn chain_at(text: &str, at: usize, rules: &Rules) -> Option<(String, usize)> {
  let head =
    unit_at(text, at, rules).filter(|head| head.unit.leading != Leading::Never)?;
  // Spoken leading a citation, a unit alone stays as spoken: "nový
  // odstavec" may be a command, "v odstavci jedna věc" prose.
  let alone = head.unit.leading == Leading::Spoken && !head.written;
  let mut rank = head.unit.rank;
  let first = item_after(text, head, rules)?;
  let mut end = first.end;
  let mut items = vec![first];
  loop {
    let gap = gap_end(text, end);
    let Some(next) = (gap != end)
      .then(|| unit_at(text, gap, rules))
      .flatten()
      .filter(|next| next.unit.rank > rank)
    else {
      break;
    };
    let next_rank = next.unit.rank;
    let Some(item) = item_after(text, next, rules) else {
      break;
    };
    end = item.end;
    rank = next_rank;
    items.push(item);
  }
  if alone && items.len() == 1 {
    return None;
  }
  let written = items
    .iter()
    .enumerate()
    .map(|(index, item)| {
      let mut out = label_of(&item.unit, index == 0);
      out.push(NO_BREAK_SPACE);
      for (position, designator) in item.designators.iter().enumerate() {
        if position > 0 {
          out.push(' ');
          out.push_str(item.joiners.get(position - 1).copied().unwrap_or_default());
          out.push(' ');
        }
        out.push_str(designator);
      }
      out
    })
    .collect::<Vec<_>>()
    .join(" ");
  Some((written, end))
}

/// How a unit is written: as spoken when it leads a citation it is written
/// out in, or has no abbreviation; otherwise its abbreviation, capitalised
/// where the speaker's word was.
fn label_of(unit: &UnitMatch<'_, '_>, leads: bool) -> String {
  match unit.unit.written.as_deref() {
    Some(written) if !(leads && unit.unit.leading == Leading::Spoken) => {
      cased_like(written, unit.original)
    }
    _ => unit.original.to_string(),
  }
}

fn item_after<'r, 't>(
  text: &'t str,
  unit: UnitMatch<'r, 't>,
  rules: &Rules,
) -> Option<Item<'r, 't>> {
  let designator_at = |at: usize| match unit.unit.designator {
    Designator::Letter => letter_at(text, at),
    Designator::Number => number_at(text, at, rules, Digits::Section),
  };
  let gap = gap_end(text, unit.end);
  if gap == unit.end && !unit.written {
    return None;
  }
  let (first, mut end) = designator_at(gap)?;
  let mut designators = vec![first];
  let mut joiners = Vec::new();
  loop {
    let before = gap_end(text, end);
    let Some((joiner, joiner_end)) = (before != end)
      .then(|| word_at(text, before))
      .flatten()
      .filter(|(joiner, _)| rules.joiners.contains(&key(joiner)))
    else {
      break;
    };
    let after = gap_end(text, joiner_end);
    let Some((next, next_end)) = (after != joiner_end)
      .then(|| designator_at(after))
      .flatten()
    else {
      break;
    };
    designators.push(next);
    joiners.push(joiner);
    end = next_end;
  }
  Some(Item {
    unit,
    designators,
    joiners,
    end,
  })
}

/// An act's number starting at `at` ("číslo 89 lomeno 2012", "č. 89/2012"),
/// with the collection it was published in: after a word naming an act, or
/// before its collection.
fn act_at(text: &str, at: usize, rules: &Rules) -> Option<(String, usize)> {
  let act = rules.act.as_ref()?;
  let written_end = written_at(text, at, &act.written);
  let written = written_end.is_some();
  let original = if let Some(end) = written_end {
    &text[at..end]
  } else {
    word_at(text, at)
      .filter(|(word, _)| act.spoken.contains(&key(word)))?
      .0
  };
  let after_label = at + original.len();
  let number_start = gap_end(text, after_label);
  if number_start == after_label && !written {
    return None;
  }
  let (number, number_end) = number_at(text, number_start, rules, Digits::Plain)?;
  let slash = gap_end(text, number_end);
  let year_start = if text[slash..].starts_with('/') {
    gap_end(text, slash + 1)
  } else {
    let (_, spoken_end) = (slash != number_end)
      .then(|| word_at(text, slash))
      .flatten()
      .filter(|(word, _)| act.slash.contains(&key(word)))?;
    let start = gap_end(text, spoken_end);
    if start == spoken_end {
      return None;
    }
    start
  };
  let (year, year_end) = number_at(text, year_start, rules, Digits::Plain)?;
  if year.len() != 4 {
    return None;
  }
  let year_value = year.parse::<u32>().ok()?;
  let collection_start = gap_end(text, year_end);
  let collection = (collection_start != year_end)
    .then(|| collection_at(text, collection_start, rules, year_value))
    .flatten();
  if collection.is_none() && !act.acts.contains(&key(word_before(text, at))) {
    return None;
  }
  let label = format!(
    "{}{NO_BREAK_SPACE}{number}/{year}",
    cased_like(&act.written, original)
  );
  Some(match collection {
    None => (label, year_end),
    Some((written, end)) => (format!("{label} {written}"), end),
  })
}

/// The collection an act was published in, at `at`: as written, or as
/// spoken, the longest phrase first, for an act of `year`. A spoken one
/// takes the full stop that ends a sentence after it.
fn collection_at(
  text: &str,
  at: usize,
  rules: &Rules,
  year: u32,
) -> Option<(String, usize)> {
  let mut best: Option<(String, usize)> = None;
  let mut offer = |written: &str, end: usize| {
    if best.as_ref().is_none_or(|(_, best_end)| end > *best_end) {
      best = Some((written.to_string(), end));
    }
  };
  for collection in &rules.collections {
    let parts = collection.written.split(' ').collect::<Vec<_>>();
    if let Some(end) = written_phrase_at(text, at, &parts) {
      offer(&collection.written, end);
    }
    if collection.from_year.is_some_and(|from| year < from)
      || collection.until_year.is_some_and(|until| year > until)
    {
      continue;
    }
    for phrase in &collection.spoken {
      if let Some(end) = spoken_phrase_at(text, at, phrase) {
        let stop = collection.written.ends_with('.') && text[end..].starts_with('.');
        offer(&collection.written, if stop { end + 1 } else { end });
      }
    }
  }
  best
}

/// Where the spoken words of `phrase` end when they stand at `at`, with
/// spaces between them.
fn spoken_phrase_at(text: &str, at: usize, phrase: &[String]) -> Option<usize> {
  let mut end = at;
  for (index, part) in phrase.iter().enumerate() {
    let start = if index == 0 { end } else { gap_end(text, end) };
    if index > 0 && start == end {
      return None;
    }
    let (word, word_end) = word_at(text, start)?;
    if key(word) != key(part) {
      return None;
    }
    end = word_end;
  }
  Some(end)
}

/// Where the written parts end when they stand at `at`, with spaces
/// between them or none.
fn written_phrase_at(text: &str, at: usize, parts: &[&str]) -> Option<usize> {
  let mut end = at;
  for (index, part) in parts.iter().enumerate() {
    let start = if index == 0 { end } else { gap_end(text, end) };
    end = written_at(text, start, part)?;
  }
  Some(end)
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Cases shared with `writeCitations` in `@stll/transcript/citations`.
  #[derive(serde::Deserialize)]
  struct CitationCase {
    name: String,
    text: String,
    languages: Vec<String>,
    expected: String,
  }

  #[test]
  fn citations_are_written_as_the_shared_cases_say() {
    let cases: Vec<CitationCase> = serde_json::from_str(include_str!(
      "../../../../packages/transcript/src/citations.fixtures.json"
    ))
    .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
      let tags = case
        .languages
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
      assert_eq!(
        write_citations(&case.text, &citation_languages(&tags)),
        case.expected,
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn the_forms_are_the_ones_the_rules_file_lists() {
    let file = rules_file();
    assert_eq!(
      CitationForm::ALL.map(CitationForm::stored).to_vec(),
      file.forms
    );
    assert_eq!(CitationForm::default().stored(), file.default_form);
    assert_eq!(CitationForm::parse(Some("other")), CitationForm::Written);
    assert_eq!(
      CitationForm::parse(Some("as-dictated")),
      CitationForm::AsDictated
    );
  }

  #[test]
  fn as_dictated_leaves_the_text_and_a_language_without_rules_changes_nothing() {
    assert_eq!(
      write("paragraf dva", CitationForm::AsDictated, &["cs"]),
      "paragraf dva"
    );
    assert_eq!(
      write("paragraf dva", CitationForm::Written, &["en", "de"]),
      "paragraf dva"
    );
    assert_eq!(
      write("paragraf dva", CitationForm::Written, &["cs-CZ", "en"]),
      "§\u{A0}2"
    );
  }

  #[test]
  fn writing_twice_changes_nothing_more() {
    let cases: Vec<CitationCase> = serde_json::from_str(include_str!(
      "../../../../packages/transcript/src/citations.fixtures.json"
    ))
    .unwrap();
    for case in cases {
      let tags = case
        .languages
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
      let languages = citation_languages(&tags);
      let once = write_citations(&case.text, &languages);
      assert_eq!(write_citations(&once, &languages), once, "{}", case.name);
    }
  }
}
