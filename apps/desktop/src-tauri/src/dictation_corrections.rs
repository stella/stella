//! What the speaker did to a dictation in the field it was typed into: the
//! field's text right after typing is compared, word by word, with its text
//! later, and a dictated word or short phrase replaced with a close spelling
//! is a correction. Only small fixes count: at most three words on either
//! side, and only a plausible slip of speech recognition, never other words
//! the speaker chose (`is_plausible_slip`). A dictation rewritten for more
//! than half of its words teaches nothing.
//!
//! The twin of `@stll/transcript/corrections` and of the slip check in
//! `@stll/transcript/learned-fixes`: both pass the cases in
//! `packages/transcript/src/corrections.fixtures.json`. Pure: no storage, no
//! clock, and the words are never logged.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine learn fixes")
)]

use crate::{
  dictation_learned::{Change, LearnedFix, key},
  dictation_spelling::{Piece, distance, fold, learned_key, pieces},
};

/// The longest side of a fix, in UTF-16 units, as the API measures it.
const LEARNED_FIX_TEXT_LIMIT: usize = 48;
/// The most words on either side of one fix.
const MAX_FIX_WORDS: usize = 3;
/// Larger comparisons are skipped: no learning beats a slow field.
const MAX_DIFF_CELLS: usize = 250_000;
/// Shorter words, in letters, are too likely to be other words.
const MIN_SLIP_LETTERS: usize = 4;
/// Letters of the longer side for each edit a slip may need beyond sounding
/// alike.
const LETTERS_PER_EDIT: usize = 7;

/// Spellings of one sound across the dictation languages, each compared as
/// the letter it maps to, tried in this order at each letter.
const SOUNDS_ALIKE: &[(&str, char)] = &[
  ("sch", 's'),
  ("sh", 's'),
  ("sz", 's'),
  ("cz", 'c'),
  ("rz", 'r'),
  ("tz", 'c'),
  ("ts", 'c'),
  ("ph", 'f'),
  ("th", 't'),
  ("ck", 'k'),
  ("ue", 'u'),
  ("oe", 'o'),
  ("ae", 'a'),
  ("w", 'v'),
  ("y", 'i'),
];

/// A field's text right after a dictation went in, and where it went: byte
/// offsets of the dictated text inside `text`.
#[derive(Debug, Clone, Copy)]
pub struct DictatedSpan<'a> {
  pub text: &'a str,
  pub start: usize,
  pub end: usize,
}

/// Dictated words the speaker replaced with a close spelling.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Correction {
  pub from: String,
  pub to: String,
}

/// What the speaker did to one dictation.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
pub struct DictationEdits {
  pub corrections: Vec<Correction>,
  /// Runs of dictated words, as written, left alone in a dictation that was
  /// otherwise edited: words the speaker read and kept. Empty when nothing
  /// changed, since then they may not have read it.
  pub kept: Vec<Vec<String>>,
}

impl DictationEdits {
  pub fn is_empty(&self) -> bool {
    self.corrections.is_empty() && self.kept.is_empty()
  }
}

struct Word<'a> {
  text: &'a str,
  /// As written, curly apostrophes made straight.
  exact: String,
  start: usize,
  end: usize,
}

#[derive(Debug, Clone, Copy)]
struct Range {
  start: usize,
  end: usize,
}

impl Range {
  const fn len(self) -> usize {
    self.end - self.start
  }
}

/// A run of old words replaced by a run of new ones; either may be empty.
#[derive(Debug, Clone, Copy)]
struct Hunk {
  old: Range,
  next: Range,
}

/// What became of the dictated words of `span` in `final_text`.
pub fn edits_of(span: &DictatedSpan<'_>, final_text: &str) -> DictationEdits {
  if span.start > span.end
    || !span.text.is_char_boundary(span.start)
    || !span.text.is_char_boundary(span.end)
  {
    return DictationEdits::default();
  }
  let before = words_of(span.text);
  let Some(first) = before.iter().position(|word| word.start >= span.start) else {
    return DictationEdits::default();
  };
  let end = before.iter().filter(|word| word.end <= span.end).count();
  if end <= first {
    return DictationEdits::default();
  }
  let after = words_of(final_text);
  let old = before
    .iter()
    .map(|word| word.exact.as_str())
    .collect::<Vec<_>>();
  let next = after
    .iter()
    .map(|word| word.exact.as_str())
    .collect::<Vec<_>>();
  let Some(hunks) = word_hunks(&old, &next) else {
    return DictationEdits::default();
  };
  let inside = hunks
    .into_iter()
    .filter(|Hunk { old, .. }| {
      (old.start < end && old.end > first)
        || (old.start == old.end && old.start > first && old.start < end)
    })
    .collect::<Vec<_>>();
  if inside.is_empty() {
    return DictationEdits::default();
  }
  let count = end - first;
  let changed = inside
    .iter()
    .map(|hunk| hunk.old.len().max(hunk.next.len()))
    .sum::<usize>();
  if changed > (count / 2).max(1) {
    return DictationEdits::default();
  }
  let corrections = inside
    .iter()
    .filter(|Hunk { old, next }| {
      old.start >= first
        && old.end <= end
        && (1..=MAX_FIX_WORDS).contains(&old.len())
        && (1..=MAX_FIX_WORDS).contains(&next.len())
    })
    .filter_map(|Hunk { old, next }| {
      let from = as_written(&before[old.start..old.end], span.text);
      let to = as_written(&after[next.start..next.end], final_text);
      is_correction(&from, &to).then_some(Correction { from, to })
    })
    .collect();
  DictationEdits {
    corrections,
    kept: kept_runs(&before, &inside, first, end),
  }
}

/// The changes that teach what the speaker did to one dictation, given the
/// fixes learned so far: each distinct correction, then every fix whose
/// dictated words they left alone.
pub fn changes_of(fixes: &[LearnedFix], edits: &DictationEdits) -> Vec<Change> {
  // The same correction twice in one dictation is one sighting.
  let mut distinct: Vec<&Correction> = Vec::new();
  for correction in &edits.corrections {
    if !distinct.contains(&correction) {
      distinct.push(correction);
    }
  }
  let mut changes = distinct
    .iter()
    .map(|Correction { from, to }| Change::Corrected {
      seq: 0,
      from: from.clone(),
      to: to.clone(),
    })
    .collect::<Vec<_>>();
  if edits.kept.is_empty() {
    return changes;
  }
  // A correction's words make a new fix unless one is known for them.
  let known = fixes.iter().map(|fix| key(&fix.from)).collect::<Vec<_>>();
  let candidates = fixes
    .iter()
    .map(|fix| (fix.from.as_str(), fix.to.as_str()))
    .chain(
      distinct
        .iter()
        .filter(|correction| !known.contains(&key(&correction.from)))
        .map(|correction| (correction.from.as_str(), correction.to.as_str())),
    );
  let mut kept: Vec<&str> = Vec::new();
  for (from, to) in candidates {
    if !kept.contains(&from)
      && edits.kept.iter().any(|run| kept_as_dictated(run, from, to))
    {
      kept.push(from);
    }
  }
  changes.extend(kept.into_iter().map(|from| Change::Kept {
    seq: 0,
    from: from.to_string(),
  }));
  changes
}

/// Whether dictated `from` written as `to` is plausibly a slip of speech
/// recognition, the same words misheard or misspelled ("Novak" as "Nowak"),
/// rather than other words the speaker chose ("Sunday" for "Saturday").
/// Case, diacritics, apostrophes, hyphens and spaces never count; spellings
/// of one sound and doubled letters do not either. Beyond those, a slip
/// needs at least four letters on each side, no digits, no part of a word
/// added or dropped, the same last letter, and at most one edit for every
/// seven letters. Symmetric.
pub(crate) fn is_plausible_slip(from: &str, to: &str) -> bool {
  if from.chars().chain(to.chars()).any(char::is_numeric) {
    return false;
  }
  let a = fold(
    &from
      .chars()
      .filter(|&character| !is_space(character))
      .collect::<String>(),
  );
  let b = fold(
    &to
      .chars()
      .filter(|&character| !is_space(character))
      .collect::<String>(),
  );
  let lengths = [a.chars().count(), b.chars().count()];
  if lengths[0].min(lengths[1]) < MIN_SLIP_LETTERS {
    return false;
  }
  if sound_key(&a) == sound_key(&b) {
    return true;
  }
  if a.starts_with(&b)
    || b.starts_with(&a)
    || a.ends_with(&b)
    || b.ends_with(&a)
    || a.chars().next_back() != b.chars().next_back()
  {
    return false;
  }
  distance(&a, &b) <= lengths[0].max(lengths[1]) / LETTERS_PER_EDIT
}

/// `folded` as it sounds: alike spellings made one, a doubled letter
/// written once.
fn sound_key(folded: &str) -> String {
  let mut alike = String::with_capacity(folded.len());
  let mut rest = folded;
  while let Some(character) = rest.chars().next() {
    match SOUNDS_ALIKE
      .iter()
      .find(|(spelling, _)| rest.starts_with(spelling))
    {
      Some((spelling, letter)) => {
        alike.push(*letter);
        rest = &rest[spelling.len()..];
      }
      None => {
        alike.push(character);
        rest = &rest[character.len_utf8()..];
      }
    }
  }
  let mut key = String::with_capacity(alike.len());
  let mut last = None;
  for character in alike.chars() {
    if !(character.is_alphabetic() && last == Some(character)) {
      key.push(character);
    }
    last = Some(character);
  }
  key
}

/// White space as JavaScript's `\s` reads it, so both twins split alike.
fn is_space(character: char) -> bool {
  (character.is_whitespace() && character != '\u{85}') || character == '\u{feff}'
}

fn words_of(text: &str) -> Vec<Word<'_>> {
  let mut words = Vec::new();
  let mut offset = 0;
  for piece in pieces(text) {
    match piece {
      Piece::Word(word) => {
        words.push(Word {
          text: word,
          exact: word.replace('’', "'"),
          start: offset,
          end: offset + word.len(),
        });
        offset += word.len();
      }
      Piece::Between(between) => offset += between.len(),
    }
  }
  words
}

/// The first character and the rest.
fn split_initial(text: &str) -> (&str, &str) {
  let head = text.chars().next().map_or(0, char::len_utf8);
  text.split_at(head)
}

/// Words as they read in `text`, joined by single spaces. A capital that
/// only marks the start of a sentence is not part of the spelling.
fn as_written(words: &[Word<'_>], text: &str) -> String {
  let phrase = words
    .iter()
    .map(|word| word.text)
    .collect::<Vec<_>>()
    .join(" ");
  let Some(first) = words.first() else {
    return phrase;
  };
  if !starts_sentence(text, first.start) {
    return phrase;
  }
  let (head, rest) = split_initial(&phrase);
  if head != head.to_lowercase() && rest == rest.to_lowercase() {
    format!("{}{rest}", head.to_lowercase())
  } else {
    phrase
  }
}

/// Quotes, brackets and spaces between a sentence's end and its first word.
fn skipped_before_word(character: char) -> bool {
  matches!(
    character,
    '"' | '\'' | '“' | '”' | '„' | '‘' | '’' | '«' | '»' | '(' | '['
  ) || is_space(character)
}

/// Whether the word at byte `offset` begins a sentence: at the start, after
/// a line break or a sentence's end.
fn starts_sentence(text: &str, offset: usize) -> bool {
  let mut end = offset;
  while let Some(character) = text[..end].chars().next_back() {
    if !skipped_before_word(character) {
      break;
    }
    end -= character.len_utf8();
  }
  let before = &text[..end];
  before.is_empty()
    || before.ends_with(['.', '!', '?', '…'])
    || text[end..offset].contains('\n')
}

/// Whether `to` is a spelling fix of `from` and more than a change of the
/// first letter's case.
fn is_correction(from: &str, to: &str) -> bool {
  let (from_head, from_rest) = split_initial(from);
  let (to_head, to_rest) = split_initial(to);
  from != to
    && from.encode_utf16().count() <= LEARNED_FIX_TEXT_LIMIT
    && to.encode_utf16().count() <= LEARNED_FIX_TEXT_LIMIT
    && !(from_rest == to_rest && from_head.to_lowercase() == to_head.to_lowercase())
    && is_plausible_slip(from, to)
}

/// Runs of dictated words outside every edit, when there was an edit.
fn kept_runs(
  words: &[Word<'_>],
  hunks: &[Hunk],
  first: usize,
  end: usize,
) -> Vec<Vec<String>> {
  let mut runs = Vec::new();
  let mut run = Vec::new();
  for (index, word) in words.iter().enumerate().take(end).skip(first) {
    // Words put in before this one part it from the words before.
    if hunks
      .iter()
      .any(|Hunk { old, .. }| old.start == index && old.end == index)
    {
      runs.push(std::mem::take(&mut run));
    }
    if hunks
      .iter()
      .any(|Hunk { old, .. }| old.start <= index && index < old.end)
    {
      runs.push(std::mem::take(&mut run));
    } else {
      run.push(word.exact.clone());
    }
  }
  runs.push(run);
  runs.retain(|kept| !kept.is_empty());
  runs
}

/// Whether a run of words kept as dictated holds a fix's dictated words. A
/// fix of case alone compares as written.
fn kept_as_dictated(run: &[String], from: &str, to: &str) -> bool {
  let keys = |phrase: &str| {
    words_of(phrase)
      .iter()
      .map(|word| learned_key(word.text))
      .collect::<Vec<_>>()
  };
  if keys(from) == keys(to) {
    let wanted = words_of(from)
      .into_iter()
      .map(|word| word.exact)
      .collect::<Vec<_>>();
    return contains_run(run, &wanted);
  }
  let run = run.iter().map(|word| learned_key(word)).collect::<Vec<_>>();
  contains_run(&run, &keys(from))
}

fn contains_run(words: &[String], run: &[String]) -> bool {
  !run.is_empty() && words.windows(run.len()).any(|window| window == run)
}

/// The changes from `old` to `next`, by the longest common subsequence of
/// whole words; `None` when the texts are too long to compare.
fn word_hunks(old: &[&str], next: &[&str]) -> Option<Vec<Hunk>> {
  let prefix = old
    .iter()
    .zip(next)
    .take_while(|(left, right)| left == right)
    .count();
  let suffix = old[prefix..]
    .iter()
    .rev()
    .zip(next[prefix..].iter().rev())
    .take_while(|(left, right)| left == right)
    .count();
  let a = &old[prefix..old.len() - suffix];
  let b = &next[prefix..next.len() - suffix];
  if a.is_empty() && b.is_empty() {
    return Some(Vec::new());
  }
  let whole = Hunk {
    old: Range {
      start: prefix,
      end: prefix + a.len(),
    },
    next: Range {
      start: prefix,
      end: prefix + b.len(),
    },
  };
  if a.is_empty() || b.is_empty() {
    return Some(vec![whole]);
  }
  if a.len().saturating_mul(b.len()) > MAX_DIFF_CELLS {
    return None;
  }
  // `common[i * width + j]`: the longest common subsequence of a[i..] and
  // b[j..].
  let width = b.len() + 1;
  let mut common = vec![0_usize; (a.len() + 1) * width];
  for i in (0..a.len()).rev() {
    for j in (0..b.len()).rev() {
      common[i * width + j] = if a[i] == b[j] {
        common[(i + 1) * width + j + 1] + 1
      } else {
        common[(i + 1) * width + j].max(common[i * width + j + 1])
      };
    }
  }
  let mut hunks = Vec::new();
  let (mut i, mut j) = (0, 0);
  let mut open: Option<(usize, usize)> = None;
  let close =
    |open: &mut Option<(usize, usize)>, hunks: &mut Vec<Hunk>, i: usize, j: usize| {
      if let Some((from_i, from_j)) = open.take() {
        hunks.push(Hunk {
          old: Range {
            start: prefix + from_i,
            end: prefix + i,
          },
          next: Range {
            start: prefix + from_j,
            end: prefix + j,
          },
        });
      }
    };
  while i < a.len() || j < b.len() {
    if i < a.len() && j < b.len() && a[i] == b[j] {
      close(&mut open, &mut hunks, i, j);
      i += 1;
      j += 1;
    } else {
      open.get_or_insert((i, j));
      if j >= b.len()
        || (i < a.len() && common[(i + 1) * width + j] >= common[i * width + j + 1])
      {
        i += 1;
      } else {
        j += 1;
      }
    }
  }
  close(&mut open, &mut hunks, i, j);
  Some(hunks)
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::dictation_learned::applied_all;

  /// The cases shared with `@stll/transcript`.
  #[derive(serde::Deserialize)]
  struct Fixtures {
    edits: Vec<EditsCase>,
    #[serde(rename = "changesOf")]
    changes_of: Vec<ChangesOfCase>,
    slips: Vec<SlipCase>,
    learning: Vec<LearningCase>,
  }

  #[derive(serde::Deserialize)]
  struct EditsCase {
    name: String,
    before: String,
    dictated: String,
    after: String,
    #[serde(rename = "final")]
    final_text: String,
    corrections: Vec<Correction>,
    kept: Vec<Vec<String>>,
  }

  #[derive(serde::Deserialize)]
  struct ChangesOfCase {
    name: String,
    fixes: Vec<LearnedFix>,
    edits: DictationEdits,
    changes: Vec<Change>,
  }

  #[derive(serde::Deserialize)]
  struct SlipCase {
    from: String,
    to: String,
    plausible: bool,
  }

  #[derive(serde::Deserialize)]
  struct LearningCase {
    name: String,
    fixes: Vec<LearnedFix>,
    changes: Vec<Change>,
    expected: Vec<LearnedFix>,
  }

  fn fixtures() -> Fixtures {
    serde_json::from_str(include_str!(
      "../../../../packages/transcript/src/corrections.fixtures.json"
    ))
    .unwrap()
  }

  fn edits_in(
    before: &str,
    dictated: &str,
    after: &str,
    final_text: &str,
  ) -> DictationEdits {
    let text = format!("{before}{dictated}{after}");
    edits_of(
      &DictatedSpan {
        text: &text,
        start: before.len(),
        end: before.len() + dictated.len(),
      },
      final_text,
    )
  }

  #[test]
  fn edits_pass_the_shared_cases() {
    let cases = fixtures().edits;
    assert!(!cases.is_empty());
    for case in cases {
      assert_eq!(
        edits_in(&case.before, &case.dictated, &case.after, &case.final_text),
        DictationEdits {
          corrections: case.corrections,
          kept: case.kept,
        },
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn changes_of_pass_the_shared_cases() {
    let cases = fixtures().changes_of;
    assert!(!cases.is_empty());
    for case in cases {
      assert_eq!(
        changes_of(&case.fixes, &case.edits),
        case.changes,
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn slips_pass_the_shared_cases_both_ways() {
    let cases = fixtures().slips;
    assert!(!cases.is_empty());
    for case in cases {
      assert_eq!(
        (
          is_plausible_slip(&case.from, &case.to),
          is_plausible_slip(&case.to, &case.from)
        ),
        (case.plausible, case.plausible),
        "{} {}",
        case.from,
        case.to
      );
    }
  }

  #[test]
  fn learning_passes_the_shared_cases() {
    let cases = fixtures().learning;
    assert!(!cases.is_empty());
    for case in cases {
      assert_eq!(
        applied_all(&case.fixes, &case.changes),
        case.expected,
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn offsets_off_a_character_boundary_or_reversed_teach_nothing() {
    let text = "Volal Novák dnes.";
    for (start, end) in [(8, 12), (12, 6), (0, 99)] {
      assert!(
        edits_of(&DictatedSpan { text, start, end }, "Volal Novak dnes.").is_empty()
      );
    }
  }

  /// A fixed-seed generator, so every run checks the same inputs.
  struct Seeded(u64);

  impl Seeded {
    fn next(&mut self) -> u64 {
      self.0 ^= self.0 << 13;
      self.0 ^= self.0 >> 7;
      self.0 ^= self.0 << 17;
      self.0
    }

    fn below(&mut self, bound: usize) -> usize {
      usize::try_from(self.next() % u64::try_from(bound).unwrap()).unwrap()
    }

    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
      items[self.below(items.len())]
    }

    fn text(&mut self, alphabet: &[&str], max: usize) -> String {
      (0..self.below(max + 1))
        .map(|_| self.pick(alphabet))
        .collect()
    }
  }

  const DICTATED_WORDS: &[&str] = &[
    "Novak",
    "Nowak",
    "smlouva",
    "klient",
    "Stela",
    "stella",
    "Kubernetis",
    "hearing",
    "Dvořák",
    "O’Neill",
    "Mc",
    "Kenzie",
  ];
  /// Words with digits: never a slip of any other word.
  const OUTSIDE_WORDS: &[&str] = &["a1", "b22", "Ref7", "c3d", "x9"];
  const SEPARATORS: &[&str] = &[" ", ", ", ". ", "\n", " – "];

  fn phrase(seeded: &mut Seeded, words: &[&str], count: usize) -> String {
    (0..count)
      .map(|_| format!("{}{}", seeded.pick(words), seeded.pick(SEPARATORS)))
      .collect()
  }

  #[test]
  fn an_unchanged_field_never_teaches() {
    let mut seeded = Seeded(0x5eed_0001);
    for _ in 0..500 {
      let counts = [seeded.below(3), 1 + seeded.below(6), seeded.below(3)];
      let before = phrase(&mut seeded, OUTSIDE_WORDS, counts[0]);
      let dictated = phrase(&mut seeded, DICTATED_WORDS, counts[1]);
      let after = phrase(&mut seeded, OUTSIDE_WORDS, counts[2]);
      let text = format!("{before}{dictated}{after}");
      assert!(
        edits_in(&before, &dictated, &after, &text).is_empty(),
        "{text}"
      );
    }
  }

  #[test]
  fn edits_outside_the_dictation_never_teach() {
    let mut seeded = Seeded(0x5eed_0002);
    for _ in 0..500 {
      let counts = [
        seeded.below(4),
        1 + seeded.below(6),
        seeded.below(4),
        seeded.below(4),
        seeded.below(4),
      ];
      let before = phrase(&mut seeded, OUTSIDE_WORDS, counts[0]);
      let dictated = phrase(&mut seeded, DICTATED_WORDS, counts[1]);
      let after = phrase(&mut seeded, OUTSIDE_WORDS, counts[2]);
      let edited_before = phrase(&mut seeded, OUTSIDE_WORDS, counts[3]);
      let edited_after = phrase(&mut seeded, OUTSIDE_WORDS, counts[4]);
      let final_text = format!("{edited_before}{dictated}{edited_after}");
      assert!(
        edits_in(&before, &dictated, &after, &final_text).is_empty(),
        "{before}|{dictated}|{after} -> {final_text}"
      );
    }
  }

  #[test]
  fn a_slip_turned_back_is_a_slip() {
    let alphabet = [
      "a", "e", "i", "o", "u", "y", "v", "w", "s", "c", "z", "h", "t", "r", "k", "p",
      "f", "n", "á", "é", "ř", "š", "ů", "ü", " ", "'", "-", "1",
    ];
    let mut seeded = Seeded(0x5eed_0003);
    for _ in 0..5_000 {
      let from = seeded.text(&alphabet, 14);
      let to = seeded.text(&alphabet, 14);
      assert_eq!(
        is_plausible_slip(&from, &to),
        is_plausible_slip(&to, &from),
        "{from} {to}"
      );
    }
  }
}
