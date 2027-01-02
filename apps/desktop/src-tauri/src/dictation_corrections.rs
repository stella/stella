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
  dictation_learned::{Change, LearnedFix, contract, key},
  dictation_spelling::{Piece, distance, fold, learned_key, pieces},
};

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
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Correction {
  pub from: String,
  pub to: String,
}

/// Changes found in a person's explicit edit of their last dictation.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplicitFixes {
  pub pairs: Vec<Correction>,
  /// At least one replaced run exceeded the maximum word count per fix.
  pub too_long_run: bool,
  /// The texts were too large to compare word by word.
  pub too_large: bool,
  /// At least one changed run had mismatched word counts and boundaries.
  pub unrememberable: bool,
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
        && (1..=contract().max_words).contains(&old.len())
        && (1..=contract().max_words).contains(&next.len())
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

fn is_plain_spaces(between: &str) -> bool {
  between.chars().all(|character| character == ' ')
}

/// Splits a slice of words wherever the text between two adjacent words is
/// anything other than plain ASCII spaces (punctuation, line breaks, NBSP).
fn split_plain_space_segments<'a>(
  words: &'a [Word<'a>],
  text: &'a str,
) -> Vec<&'a [Word<'a>]> {
  if words.is_empty() {
    return Vec::new();
  }
  let mut segments = Vec::new();
  let mut start = 0;
  for index in 0..words.len() - 1 {
    let between = &text[words[index].end..words[index + 1].start];
    if !is_plain_spaces(between) {
      segments.push(&words[start..=index]);
      start = index + 1;
    }
  }
  segments.push(&words[start..]);
  segments
}

/// Whether `a` and `b` differ only in the case of their first letter.
fn differs_only_by_initial_case(a: &str, b: &str) -> bool {
  if a == b {
    return false;
  }
  let (a_head, a_rest) = split_initial(a);
  let (b_head, b_rest) = split_initial(b);
  a_rest == b_rest && a_head.to_lowercase() == b_head.to_lowercase()
}

/// Whether `old_word` and `next_word` differ only in the case of their first
/// letter AND the capitalised form starts a sentence in its own text.
fn is_sentence_boundary_case_change(
  old_word: &Word<'_>,
  original: &str,
  next_word: &Word<'_>,
  edited: &str,
) -> bool {
  if !differs_only_by_initial_case(&old_word.exact, &next_word.exact) {
    return false;
  }
  let (old_head, _) = split_initial(&old_word.exact);
  if old_head != old_head.to_lowercase() {
    starts_sentence(original, old_word.start)
  } else {
    starts_sentence(edited, next_word.start)
  }
}

/// Drops matching words at both ends of a run that differ only by an initial
/// capital at a sentence boundary (from joining or splitting sentences), while
/// preserving mid-sentence capitalization fixes such as `jan novák` -> `Jan Novák`.
fn trim_initial_case_ends<'a>(
  mut old_words: &'a [Word<'a>],
  original: &str,
  mut next_words: &'a [Word<'a>],
  edited: &str,
) -> (&'a [Word<'a>], &'a [Word<'a>]) {
  while (old_words.len() > 1 || next_words.len() > 1)
    && !old_words.is_empty()
    && !next_words.is_empty()
    && is_sentence_boundary_case_change(&old_words[0], original, &next_words[0], edited)
  {
    old_words = &old_words[1..];
    next_words = &next_words[1..];
  }
  while (old_words.len() > 1 || next_words.len() > 1)
    && !old_words.is_empty()
    && !next_words.is_empty()
    && is_sentence_boundary_case_change(
      &old_words[old_words.len() - 1],
      original,
      &next_words[next_words.len() - 1],
      edited,
    )
  {
    old_words = &old_words[..old_words.len() - 1];
    next_words = &next_words[..next_words.len() - 1];
  }
  (old_words, next_words)
}

type AlignedSegment<'a> = (&'a [Word<'a>], &'a [Word<'a>]);

/// Splits two equal-length word slices at every non-plain-space boundary found
/// on either side, keeping word positions aligned across both sides. Returns
/// the aligned pairs and whether any split came from a boundary on only one side.
fn split_aligned_segments<'a>(
  old_words: &'a [Word<'a>],
  original: &'a str,
  next_words: &'a [Word<'a>],
  edited: &'a str,
) -> (Vec<AlignedSegment<'a>>, bool) {
  debug_assert_eq!(old_words.len(), next_words.len());
  if old_words.is_empty() {
    return (Vec::new(), false);
  }
  let mut segments = Vec::new();
  let mut start = 0;
  let mut asymmetric = false;
  for index in 0..old_words.len() - 1 {
    let old_boundary =
      !is_plain_spaces(&original[old_words[index].end..old_words[index + 1].start]);
    let next_boundary =
      !is_plain_spaces(&edited[next_words[index].end..next_words[index + 1].start]);
    if old_boundary || next_boundary {
      if old_boundary != next_boundary {
        asymmetric = true;
      }
      segments.push((&old_words[start..=index], &next_words[start..=index]));
      start = index + 1;
    }
  }
  segments.push((&old_words[start..], &next_words[start..]));
  (segments, asymmetric)
}

/// Whether two words look alike enough to pair by word position across an
/// asymmetric punctuation boundary.
fn looks_alike(from: &str, to: &str) -> bool {
  let a = fold(from);
  let b = fold(to);
  if a == b || sound_key(&a) == sound_key(&b) {
    return true;
  }
  let max_len = a.chars().count().max(b.chars().count());
  max_len > 0 && distance(&a, &b) * 2 <= max_len
}

/// Whether `to` only lowercases the first letter of `from`. `apply_learned`
/// preserves an initial capital on matched words, so such a fix can never work.
fn is_only_initial_decapitalize(from: &str, to: &str) -> bool {
  let (from_head, from_rest) = split_initial(from);
  let (to_head, to_rest) = split_initial(to);
  from_rest == to_rest
    && from_head != from_head.to_lowercase()
    && to_head == from_head.to_lowercase()
}

/// Whether `upper` is `lower` with only its first letter capitalised.
fn is_initial_capital_of(upper: &str, lower: &str) -> bool {
  if upper == lower {
    return false;
  }
  let (upper_head, upper_rest) = split_initial(upper);
  let (lower_head, lower_rest) = split_initial(lower);
  upper_rest == lower_rest
    && lower_head == lower_head.to_lowercase()
    && upper_head != lower_head
    && upper_head.to_lowercase() == lower_head
}

/// Whether `upper` and `lower` differ on both sides only by an initial capital.
fn is_initial_capital_variant(upper: &Correction, lower: &Correction) -> bool {
  is_initial_capital_of(&upper.from, &lower.from)
    && is_initial_capital_of(&upper.to, &lower.to)
}

/// Adds `pair` to `pairs`, collapsing pairs that differ on both sides only by
/// an initial capital into the single lowercase form regardless of order.
fn push_explicit_pair(pairs: &mut Vec<Correction>, pair: Correction) {
  if pairs.contains(&pair)
    || pairs
      .iter()
      .any(|existing| is_initial_capital_variant(&pair, existing))
  {
    return;
  }
  if let Some(existing) = pairs
    .iter_mut()
    .find(|existing| is_initial_capital_variant(existing, &pair))
  {
    *existing = pair;
    return;
  }
  pairs.push(pair);
}

/// Word replacements in a person's own explicit edit of a dictation.
/// Reuses `words_of`, `word_hunks`, and `as_written` without the slip or
/// half-changed gates because the speaker sees each row and can dismiss it.
pub fn explicit_fixes(original: &str, edited: &str) -> ExplicitFixes {
  let before = words_of(original);
  let after = words_of(edited);
  let old = before
    .iter()
    .map(|word| word.exact.as_str())
    .collect::<Vec<_>>();
  let next = after
    .iter()
    .map(|word| word.exact.as_str())
    .collect::<Vec<_>>();
  let Some(hunks) = word_hunks(&old, &next) else {
    return ExplicitFixes {
      pairs: Vec::new(),
      too_long_run: false,
      too_large: true,
      unrememberable: false,
    };
  };
  let max_words = contract().max_words;
  let mut pairs: Vec<Correction> = Vec::new();
  let mut too_long_run = false;
  let mut unrememberable = false;
  for Hunk { old, next } in hunks {
    if old.len() == 0 || next.len() == 0 {
      continue;
    }
    let (old_slice, next_slice) = trim_initial_case_ends(
      &before[old.start..old.end],
      original,
      &after[next.start..next.end],
      edited,
    );
    if old_slice.is_empty() || next_slice.is_empty() {
      continue;
    }
    let (aligned, asymmetric) = if old_slice.len() == next_slice.len() {
      split_aligned_segments(old_slice, original, next_slice, edited)
    } else {
      let old_segments = split_plain_space_segments(old_slice, original);
      let next_segments = split_plain_space_segments(next_slice, edited);
      if old_segments.len() != next_segments.len() {
        unrememberable = true;
        continue;
      }
      (old_segments.into_iter().zip(next_segments).collect(), false)
    };
    for (old_seg, next_seg) in aligned {
      let (old_seg, next_seg) =
        trim_initial_case_ends(old_seg, original, next_seg, edited);
      if old_seg.is_empty() || next_seg.is_empty() {
        continue;
      }
      if old_seg.len() > max_words || next_seg.len() > max_words {
        too_long_run = true;
        continue;
      }
      let from = as_written(old_seg, original);
      let to = as_written(next_seg, edited);
      if from == to || is_only_initial_decapitalize(&from, &to) {
        continue;
      }
      if from.chars().chain(to.chars()).any(char::is_numeric) {
        unrememberable = true;
        continue;
      }
      if asymmetric && !looks_alike(&from, &to) {
        unrememberable = true;
        continue;
      }
      push_explicit_pair(&mut pairs, Correction { from, to });
    }
  }
  ExplicitFixes {
    pairs,
    too_long_run,
    too_large: false,
    unrememberable,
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
/// recognition, the same words misheard or misspelled ("Prvak" as "Prwak"),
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
    && from.encode_utf16().count() <= contract().max_text_length
    && to.encode_utf16().count() <= contract().max_text_length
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
    let text = "Volal Prvák dnes.";
    for (start, end) in [(8, 12), (12, 6), (0, 99)] {
      assert!(
        edits_of(&DictatedSpan { text, start, end }, "Volal Prvak dnes.").is_empty()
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
    "Prvak",
    "Prwak",
    "smlouva",
    "klient",
    "Stela",
    "stella",
    "Kubernetis",
    "hearing",
    "Plzňák",
    "O’Clock",
    "Dev",
    "Ops",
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

  #[test]
  fn explicit_fixes_finds_user_replacements_and_ignores_noise() {
    // One word, punctuation beside a word.
    assert_eq!(
      explicit_fixes(
        "Dobrý den, pane doktore, posílám návrh smlouvy o dílo. Díky, ahoj čus.",
        "Dobrý den, pane doktore, posílám návrh smlouvy o dílo. Díky, ahoj čau.",
      ),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "čus".to_string(),
          to: "čau".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Phrase of 2 words.
    assert_eq!(
      explicit_fixes("Dobrý den, pane doktore.", "Dobrý den, paní doktorko."),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "pane doktore".to_string(),
          to: "paní doktorko".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Two changes.
    assert_eq!(
      explicit_fixes(
        "Dobrý den, pane doktore. Díky, ahoj čus.",
        "Dobrý den, pane magistře. Díky, ahoj čau.",
      ),
      ExplicitFixes {
        pairs: vec![
          Correction {
            from: "doktore".to_string(),
            to: "magistře".to_string(),
          },
          Correction {
            from: "čus".to_string(),
            to: "čau".to_string(),
          },
        ],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Same pair twice deduplicates to one row.
    assert_eq!(
      explicit_fixes("Ahoj čus, ještě jednou čus.", "Ahoj čau, ještě jednou čau."),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "čus".to_string(),
          to: "čau".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Added only, deleted only, punctuation/line-break only: no rows.
    assert_eq!(
      explicit_fixes("Ahoj světe.", "Ahoj krásný světe."),
      ExplicitFixes::default()
    );
    assert_eq!(
      explicit_fixes("Ahoj krásný světe.", "Ahoj světe."),
      ExplicitFixes::default()
    );
    assert_eq!(
      explicit_fixes("Ahoj, světe.", "Ahoj\nsvěte!"),
      ExplicitFixes::default()
    );

    // Case change counts mid-sentence (lower -> upper), not sentence-initial capital
    // and not first-capital-to-lower-case alone.
    assert_eq!(
      explicit_fixes("pošlu návrh smlouvy", "pošlu Návrh smlouvy"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "návrh".to_string(),
          to: "Návrh".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );
    assert_eq!(
      explicit_fixes("ahoj světe", "Ahoj světe"),
      ExplicitFixes::default()
    );
    assert_eq!(
      explicit_fixes("pošlu Návrh smlouvy", "pošlu návrh smlouvy"),
      ExplicitFixes::default()
    );

    // Diacritics only.
    assert_eq!(
      explicit_fixes("posilam najem dnes", "posilam nájem dnes"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "najem".to_string(),
          to: "nájem".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // 4-word replaced run sets too_long_run and emits no row.
    assert_eq!(
      explicit_fixes("one two three four end", "five six seven eight end"),
      ExplicitFixes {
        pairs: Vec::new(),
        too_long_run: true,
        too_large: false,
        unrememberable: false,
      }
    );

    // Arabic words.
    assert_eq!(
      explicit_fixes("مرحبا بكم اليوم.", "أهلا بكم اليوم."),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "مرحبا".to_string(),
          to: "أهلا".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );
  }

  #[test]
  fn explicit_fixes_splits_at_non_plain_spaces_and_roundtrips_through_apply_learned() {
    use crate::dictation_learned::teach_many_stored;
    use crate::dictation_spelling::{LearnedSpelling, apply_learned};

    // Comma splits a 3-word contiguous hunk into two valid rows.
    let comma = explicit_fixes(
      "Dobrý den, pane doktore, posílám smlouvu.",
      "Dobrý den, paní doktorko, odesílám smlouvu.",
    );
    assert_eq!(
      comma,
      ExplicitFixes {
        pairs: vec![
          Correction {
            from: "pane doktore".to_string(),
            to: "paní doktorko".to_string(),
          },
          Correction {
            from: "posílám".to_string(),
            to: "odesílám".to_string(),
          },
        ],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Equal-length hunk with an added comma splits both sides at that boundary.
    let added_comma = explicit_fixes("myslim ze", "myslím, že");
    assert_eq!(
      added_comma,
      ExplicitFixes {
        pairs: vec![
          Correction {
            from: "myslim".to_string(),
            to: "myslím".to_string(),
          },
          Correction {
            from: "ze".to_string(),
            to: "že".to_string(),
          },
        ],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Equal-length hunk with a moved comma splits at both boundaries so no cross-comma pair forms.
    let moved_comma =
      explicit_fixes("pane doktore, posílám", "paní, doktorko odesílám");
    assert_eq!(
      moved_comma,
      ExplicitFixes {
        pairs: vec![
          Correction {
            from: "pane".to_string(),
            to: "paní".to_string(),
          },
          Correction {
            from: "doktore".to_string(),
            to: "doktorko".to_string(),
          },
          Correction {
            from: "posílám".to_string(),
            to: "odesílám".to_string(),
          },
        ],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Unchanged word next to an added comma gives no row for the unchanged word.
    let partial_comma = explicit_fixes("myslim ze", "myslím, ze");
    assert_eq!(
      partial_comma,
      ExplicitFixes {
        pairs: vec![Correction {
          from: "myslim".to_string(),
          to: "myslím".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Different word counts and mismatched boundaries: no row and unrememberable = true.
    let mismatched = explicit_fixes("pane doktore, posílám", "paní odesílám");
    assert_eq!(
      mismatched,
      ExplicitFixes {
        pairs: Vec::new(),
        too_long_run: false,
        too_large: false,
        unrememberable: true,
      }
    );

    // Joined or split sentences drop initial-case-only words at run ends: no row, no unrememberable.
    assert_eq!(
      explicit_fixes("o dílo. Díky", "o dílo a díky"),
      ExplicitFixes::default()
    );
    assert_eq!(
      explicit_fixes("Pak přijde", "a, pak přijde"),
      ExplicitFixes::default()
    );
    assert_eq!(
      explicit_fixes("o dílo a díky", "o dílo. Díky"),
      ExplicitFixes::default()
    );
    // Real fixes that only add capitals mid-sentence keep all changed words.
    assert_eq!(
      explicit_fixes("přijde novák dnes", "přijde Novák dnes"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "novák".to_string(),
          to: "Novák".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );
    assert_eq!(
      explicit_fixes("zastupuje jan novák dnes", "zastupuje Jan Novák dnes"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "jan novák".to_string(),
          to: "Jan Novák".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );
    assert_eq!(
      explicit_fixes("zastupuje pan novák dnes", "zastupuje pán Novák dnes"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "pan novák".to_string(),
          to: "pán Novák".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: false,
      }
    );

    // Digits on either side give no row and set unrememberable; a good fix beside a number still gives its row.
    assert_eq!(
      explicit_fixes("do 10 dnů", "do 12 dnů"),
      ExplicitFixes {
        pairs: Vec::new(),
        too_long_run: false,
        too_large: false,
        unrememberable: true,
      }
    );
    assert_eq!(
      explicit_fixes("do 10 dnů čus", "do 12 dnů čau"),
      ExplicitFixes {
        pairs: vec![Correction {
          from: "čus".to_string(),
          to: "čau".to_string(),
        }],
        too_long_run: false,
        too_large: false,
        unrememberable: true,
      }
    );

    // Asymmetric boundary with unrelated words: no wrong pair and unrememberable = true.
    assert_eq!(
      explicit_fixes("Děkuji pane, Novák přijde", "Děkuji Nováku zítra přijde",),
      ExplicitFixes {
        pairs: Vec::new(),
        too_long_run: false,
        too_large: false,
        unrememberable: true,
      }
    );

    // Two 2-word fixes on both sides of a full stop do not trigger too_long_run.
    let across_stop = explicit_fixes(
      "Start one two. Three four end.",
      "Start alpha beta. Gamma delta end.",
    );
    assert!(!across_stop.too_long_run);
    assert_eq!(across_stop.pairs.len(), 2);

    // Equal-length hunk across a non-breaking space splits both sides cleanly.
    let nbsp = explicit_fixes("pane\u{a0}doktore", "paní doktorko");
    assert_eq!(
      nbsp.pairs,
      vec![
        Correction {
          from: "pane".to_string(),
          to: "paní".to_string(),
        },
        Correction {
          from: "doktore".to_string(),
          to: "doktorko".to_string(),
        },
      ]
    );

    // End-to-end: every case passes teach_many, lands in the stored list, and
    // applies via apply_learned to rewrite the dictated words.
    for (original, edited, expected_after_apply) in [
      (
        "Dobrý den, pane doktore, posílám smlouvu.",
        "Dobrý den, paní doktorko, odesílám smlouvu.",
        "Dobrý den, paní doktorko, odesílám smlouvu.",
      ),
      ("myslim ze", "myslím, že", "myslím že"),
      (
        "pane doktore, posílám",
        "paní, doktorko odesílám",
        "paní doktorko, odesílám",
      ),
      ("myslim ze", "myslím, ze", "myslím ze"),
      ("pane\u{a0}doktore", "paní doktorko", "paní\u{a0}doktorko"),
      (
        "Start one two. Three four end.",
        "Start alpha beta. Gamma delta end.",
        "Start alpha beta. Gamma delta end.",
      ),
      (
        "pošlu návrh smlouvy",
        "pošlu Návrh smlouvy",
        "pošlu Návrh smlouvy",
      ),
      (
        "posilam najem dnes",
        "posilam nájem dnes",
        "posilam nájem dnes",
      ),
      ("Díky, ahoj čus.", "Díky, ahoj čau.", "Díky, ahoj čau."),
      ("مرحبا بكم اليوم.", "أهلا بكم اليوم.", "أهلا بكم اليوم."),
    ] {
      let found = explicit_fixes(original, edited);
      assert!(!found.pairs.is_empty(), "{original} -> {edited}");
      let taught: Vec<(String, String)> = found
        .pairs
        .iter()
        .map(|Correction { from, to }| (from.clone(), to.clone()))
        .collect();
      let stored = teach_many_stored(&taught).unwrap_or_else(|err| {
        panic!("teach_many failed for {original} -> {edited}: {err:?}")
      });
      assert_eq!(stored.len(), taught.len(), "{original} -> {edited}");
      let spellings: Vec<LearnedSpelling<'_>> = stored
        .iter()
        .map(|fix| LearnedSpelling {
          from: &fix.from,
          to: &fix.to,
        })
        .collect();
      assert_eq!(
        apply_learned(original, &spellings),
        expected_after_apply,
        "{original} -> {edited}"
      );
    }

    // Diff too large sets too_large instead of too_long_run.
    let huge_a = (0..600)
      .map(|i| format!("a{i}"))
      .collect::<Vec<_>>()
      .join(" ");
    let huge_b = (0..600)
      .map(|i| format!("b{i}"))
      .collect::<Vec<_>>()
      .join(" ");
    assert_eq!(
      explicit_fixes(&huge_a, &huge_b),
      ExplicitFixes {
        pairs: Vec::new(),
        too_long_run: false,
        too_large: true,
        unrememberable: false,
      }
    );
  }

  #[test]
  fn explicit_fixes_merges_initial_capital_variants_and_keeps_true_conflicts() {
    use crate::dictation_learned::{Refusal, TeachManyFailure, teach_many_stored};
    use crate::dictation_spelling::{LearnedSpelling, apply_learned};

    // Sentence-start and mid-sentence capital + lowercase variants collapse to one lowercase row.
    for (original, edited) in [
      ("Čus, ahoj čus.", "Čau, ahoj čau."),
      ("Ahoj, Čus a čus.", "Ahoj, Čau a čau."),
      ("Ahoj, čus a Čus.", "Ahoj, čau a Čau."),
      ("Ahoj, Čus a čus a Čus.", "Ahoj, Čau a čau a Čau."),
    ] {
      let found = explicit_fixes(original, edited);
      assert_eq!(
        found.pairs,
        vec![Correction {
          from: "čus".to_string(),
          to: "čau".to_string(),
        }],
        "{original} -> {edited}"
      );
      let taught: Vec<(String, String)> = found
        .pairs
        .iter()
        .map(|Correction { from, to }| (from.clone(), to.clone()))
        .collect();
      let stored = teach_many_stored(&taught).unwrap_or_else(|err| {
        panic!("teach_many failed for {original} -> {edited}: {err:?}")
      });
      let spellings: Vec<LearnedSpelling<'_>> = stored
        .iter()
        .map(|fix| LearnedSpelling {
          from: &fix.from,
          to: &fix.to,
        })
        .collect();
      assert_eq!(
        apply_learned(original, &spellings),
        edited,
        "{original} -> {edited}"
      );
    }

    // Phrases with both sides differing only in the initial capital also collapse to one lowercase row.
    for (original, edited, expected_from, expected_to) in [
      (
        "Ahoj, Pane doktore a pane doktore.",
        "Ahoj, Paní doktorko a paní doktorko.",
        "pane doktore",
        "paní doktorko",
      ),
      (
        "Pane Nováku, ahoj pane Nováku.",
        "Paní Nováková, ahoj paní Nováková.",
        "pane Nováku",
        "paní Nováková",
      ),
    ] {
      let found = explicit_fixes(original, edited);
      assert_eq!(
        found.pairs,
        vec![Correction {
          from: expected_from.to_string(),
          to: expected_to.to_string(),
        }],
        "{original} -> {edited}"
      );
      let taught: Vec<(String, String)> = found
        .pairs
        .iter()
        .map(|Correction { from, to }| (from.clone(), to.clone()))
        .collect();
      let stored = teach_many_stored(&taught).unwrap();
      let spellings: Vec<LearnedSpelling<'_>> = stored
        .iter()
        .map(|fix| LearnedSpelling {
          from: &fix.from,
          to: &fix.to,
        })
        .collect();
      assert_eq!(apply_learned(original, &spellings), edited);
    }

    // If only the capital form occurs mid-sentence, its row stays as it is.
    assert_eq!(
      explicit_fixes("Ahoj, Čus.", "Ahoj, Čau.").pairs,
      vec![Correction {
        from: "Čus".to_string(),
        to: "Čau".to_string(),
      }]
    );

    // True mid-sentence case conflict stays two rows and is refused by teach_many.
    let case_conflict =
      explicit_fixes("přijde novák a pak novák", "přijde Novák a pak NOVÁK");
    assert_eq!(case_conflict.pairs.len(), 2);
    let taught: Vec<(String, String)> = case_conflict
      .pairs
      .iter()
      .map(|Correction { from, to }| (from.clone(), to.clone()))
      .collect();
    assert_eq!(
      teach_many_stored(&taught),
      Err(TeachManyFailure::Refused {
        index: 1,
        reason: Refusal::Conflict,
      })
    );

    // Sides differing in more than the initial capital stay two rows and conflict in teach_many.
    let different_targets = explicit_fixes("Ahoj, Čus a čus.", "Ahoj, Čau a nazdar.");
    assert_eq!(different_targets.pairs.len(), 2);
    let taught: Vec<(String, String)> = different_targets
      .pairs
      .iter()
      .map(|Correction { from, to }| (from.clone(), to.clone()))
      .collect();
    assert_eq!(
      teach_many_stored(&taught),
      Err(TeachManyFailure::Refused {
        index: 1,
        reason: Refusal::Conflict,
      })
    );

    // Only ONE side differing in the initial capital stays two rows.
    let only_to_differs = explicit_fixes("Ahoj, čus a čus.", "Ahoj, Čau a čau.");
    assert_eq!(only_to_differs.pairs.len(), 2);
    let taught: Vec<(String, String)> = only_to_differs
      .pairs
      .iter()
      .map(|Correction { from, to }| (from.clone(), to.clone()))
      .collect();
    assert_eq!(
      teach_many_stored(&taught),
      Err(TeachManyFailure::Refused {
        index: 1,
        reason: Refusal::Conflict,
      })
    );
    let only_from_differs = explicit_fixes("Ahoj, Čus a čus.", "Ahoj, Čau a Čau.");
    assert_eq!(only_from_differs.pairs.len(), 2);

    // Special case-mapping letters (İ, ß, ǆ): no panic, no wrong join.
    let turkish = explicit_fixes("Ahoj, İstanbul a istanbul.", "Ahoj, İzmir a izmir.");
    assert_eq!(turkish.pairs.len(), 2);
    let eszett = explicit_fixes("Ahoj, ßa a SSa.", "Ahoj, ßb a SSb.");
    assert_eq!(eszett.pairs.len(), 2);
    let digraph = explicit_fixes("Ahoj, ǅak a ǆak.", "Ahoj, ǅep a ǆep.");
    assert_eq!(
      digraph.pairs,
      vec![Correction {
        from: "ǆak".to_string(),
        to: "ǆep".to_string(),
      }]
    );
    let digraph_taught: Vec<(String, String)> = digraph
      .pairs
      .iter()
      .map(|Correction { from, to }| (from.clone(), to.clone()))
      .collect();
    let digraph_stored = teach_many_stored(&digraph_taught).unwrap();
    let digraph_spellings: Vec<LearnedSpelling<'_>> = digraph_stored
      .iter()
      .map(|fix| LearnedSpelling {
        from: &fix.from,
        to: &fix.to,
      })
      .collect();
    assert_eq!(
      apply_learned("Ahoj, ǅak a ǆak.", &digraph_spellings),
      "Ahoj, ǅep a ǆep."
    );
  }
}
