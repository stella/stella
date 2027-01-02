//! Spells the speaker's custom words the way the speaker does after the
//! speech model on this computer transcribed without them. Only when cleanup
//! is off: cleanup gets the words itself.
//!
//! A word or phrase in the text is replaced only when it is close to one
//! custom word and to no other: the same letters with other case,
//! diacritics, apostrophes or hyphens, or, in a longer word, one or two
//! letters off. A Czech or Slovak case ending, or an English possessive, on
//! a name keeps the ending, so "plznaka" of "Plzňák" reads "Plzňáka".
//! Whole words only, never part of one, and short words only when they
//! differ in case or diacritics alone; a word with digits only as written.
//!
//! The forms the speaker says a custom word is misheard as are written as
//! the word by `rewrite_misheard`, matched the same way, whether cleanup is
//! on or off: they are the speaker's own rewrite.
//!
//! The twin of `@stll/transcript/spelling`: both pass the cases in
//! `packages/transcript/src/spelling.fixtures.json`. Pure: tested without a
//! model.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine transcribe")
)]

use std::cmp::Reverse;

use crate::dictation_words::CustomWord;

/// Custom words shorter than this, in letters, are left alone: too many
/// ordinary words are that close to them.
const MIN_LETTERS: usize = 4;
/// From this many letters on, one letter may differ.
const ONE_OFF_LETTERS: usize = 6;
/// From this many letters on, two letters may differ.
const TWO_OFF_LETTERS: usize = 10;

/// Czech and Slovak case endings a name takes: after a word ending in a
/// consonant (Prvák, Prváka, Prvákovi), in place of a final -a, -o or -e
/// (Trubička, Trubičky), and in place of a final -ý or -í (Ponocný,
/// Ponocného). Any word takes the "s" of an English possessive. Written
/// with their accents where only one spelling exists, so an ending spoken
/// without them gets them back; an ending that could be either is kept as
/// spoken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Declension {
  Possessive,
  Vowel,
  Adjective,
  Consonant,
}

impl Declension {
  const fn endings(self) -> &'static [&'static str] {
    match self {
      Self::Possessive => &["s"],
      Self::Vowel => &[
        "a", "y", "e", "u", "ou", "o", "ám", "ách", "ami", "em", "ech", "ům", "i",
      ],
      Self::Adjective => &[
        "ého", "ému", "ým", "ých", "ými", "ího", "ímu", "ím", "á", "é", "ou",
      ],
      Self::Consonant => &[
        "a", "u", "e", "ovi", "em", "om", "ové", "i", "y", "ům", "ech", "och", "ov",
        "ami",
      ],
    }
  }
}

/// Whether a stem keeps the "e" of a final -ek or -ec (Plzňáček, Plzňáčka).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FleetingE {
  Kept,
  Dropped,
}

/// A stem of a custom word that takes case endings: folded, as written, the
/// declension its endings follow, and whether it drops a fleeting "e".
struct Stem {
  folded: String,
  written: String,
  declension: Declension,
  e: FleetingE,
}

/// A piece of a custom word: a word, also folded, or what lies between two.
enum Wanted {
  Word { text: String, folded: String },
  Between(String),
}

/// A custom word or phrase as compared, from its first word on.
struct Target {
  pieces: Vec<Wanted>,
  words: usize,
  letters: usize,
}

/// How one word of the text reads as one word of a custom word.
struct WordMatch {
  distance: usize,
  /// The word as it should be written, its ending kept.
  spelled: String,
  inflected: bool,
}

/// How the pieces at one place read as a custom word.
struct Aligned {
  spelled: String,
  taken: usize,
  distance: usize,
  inflected: usize,
}

/// A piece of the text: a word, or what lies between two words.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Piece<'a> {
  Word(&'a str),
  Between(&'a str),
}

/// `text` with every close miss of a custom word spelled as in `words`.
pub fn respell(text: &str, words: &[String]) -> String {
  // One target per spelling: the same name twice is no tie.
  let mut spellings: Vec<String> = Vec::new();
  for word in words {
    let spelling = compose(word.trim());
    if !spellings.contains(&spelling) {
      spellings.push(spelling);
    }
  }
  let targets = spellings
    .iter()
    .filter_map(|spelling| target(spelling))
    .collect::<Vec<_>>();
  if targets.is_empty() {
    return text.to_string();
  }
  let pieces = pieces(text);
  let mut out = String::with_capacity(text.len());
  let mut index = 0;
  while index < pieces.len() {
    let found = match pieces[index] {
      Piece::Word(_) => best_match(&pieces, index, &targets),
      Piece::Between(_) => None,
    };
    match found {
      Some((spelled, taken)) => {
        out.push_str(&spelled);
        index += taken;
      }
      None => {
        out.push_str(&joined(&pieces[index..=index]));
        index += 1;
      }
    }
  }
  out
}

/// How many times the misheard forms are looked for in a text at most. A
/// rewrite can complete a longer form or custom word that starts with the
/// word written, so the text is read again until it stays; a second reading
/// settles every list but a contrived one.
const MAX_MISHEARD_PASSES: usize = 4;

/// `text` with every misheard form of a custom word written as the word.
/// A form matches the way `respell` matches a custom word: whole words, any
/// case and diacritics, a longer form a letter or two off, a number only as
/// written, and the punctuation the form holds. A custom word as close as a
/// form of another word leaves that stretch of text alone, as two forms of
/// two words do, or two forms of one word written two ways; a custom word
/// closer than any form, short ones included, leaves it for `respell`. A
/// case ending or possessive on the form's last word goes on the custom
/// word's last word when that word takes the endings of the same
/// declension, dropping the "e" of -ek or -ec only where the form dropped
/// it; otherwise only the form without an ending matches.
pub fn rewrite_misheard(text: &str, words: &[CustomWord]) -> String {
  let entries = misheard_entries(words);
  if entries.iter().all(|entry| entry.forms.is_empty()) {
    return text.to_string();
  }
  let mut current = text.to_string();
  for _ in 0..MAX_MISHEARD_PASSES {
    let next = rewrite_once(&current, &entries);
    if next == current {
      return current;
    }
    current = next;
  }
  // The last rewrite counts only once it settles; a chain of forms that
  // has not settled stays as dictated, as a partial rewrite would change
  // again the next time it is read.
  if rewrite_once(&current, &entries) == current {
    current
  } else {
    text.to_string()
  }
}

/// What one place of the text is written as: the pieces it covers, and how
/// many bytes of the punctuation before it a form's leading punctuation
/// took.
struct Rewrite {
  written: String,
  taken: usize,
  lead: usize,
}

fn rewrite_once(text: &str, entries: &[MisheardEntry]) -> String {
  let pieces = pieces(text);
  let mut out = String::with_capacity(text.len());
  let mut index = 0;
  // Whether the piece before stands as the text has it, so a form's
  // leading punctuation can be taken from it.
  let mut verbatim = false;
  while index < pieces.len() {
    let found = match pieces[index] {
      Piece::Word(_) => heard_at(&pieces, index, entries, verbatim),
      Piece::Between(_) => None,
    };
    match found {
      Some(rewrite) => {
        out.truncate(out.len() - rewrite.lead);
        out.push_str(&rewrite.written);
        index += rewrite.taken;
        verbatim = false;
      }
      None => {
        out.push_str(&joined(&pieces[index..=index]));
        index += 1;
        verbatim = true;
      }
    }
  }
  out
}

/// A custom word as its misheard forms write it, and the forms.
struct MisheardEntry {
  /// The word as `respell` compares it, so text closer to the word than to
  /// a form is left to it; a short word only as written, case and
  /// diacritics aside.
  word: Target,
  /// What stands before the word's first word, as the "#" of "#OpenAI".
  before: String,
  /// Everything from the first word to the last word, the last left out.
  before_last: String,
  last_word: String,
  /// What follows the last word, as the full stop of "s. r. o.".
  after: String,
  /// The stems the last word takes endings on; none for a number.
  stems: Vec<Stem>,
  forms: Vec<HeardForm>,
}

/// A misheard form as compared: the punctuation before its first word, its
/// words and what lies between them, and the punctuation after its last
/// word, as the "++" of "C++".
struct HeardForm {
  lead: String,
  target: Target,
  trail: String,
}

/// The custom words with forms, each spelling once with the forms of every
/// copy of it.
fn misheard_entries(words: &[CustomWord]) -> Vec<MisheardEntry> {
  let mut spellings: Vec<(String, Vec<String>)> = Vec::new();
  for custom in words {
    let spelling = compose(custom.word.trim());
    let forms = custom.misheard.iter().map(|form| compose(form.trim()));
    match spellings.iter_mut().find(|(known, _)| *known == spelling) {
      Some((_, known)) => known.extend(forms),
      None => spellings.push((spelling, forms.collect())),
    }
  }
  spellings
    .iter()
    .filter_map(|(spelling, forms)| misheard_entry(spelling, forms))
    .collect()
}

fn misheard_entry(spelling: &str, forms: &[String]) -> Option<MisheardEntry> {
  let split = pieces(spelling);
  let (first, last) = word_span(&split)?;
  let last_word = joined(&split[last..=last]);
  // A number matches only as written, so it takes no ending.
  let stems = if last_word.chars().any(char::is_numeric) {
    Vec::new()
  } else {
    stems(&last_word, &fold(&last_word))
  };
  Some(MisheardEntry {
    word: compared(spelling),
    before: joined(&split[..first]),
    before_last: joined(&split[first..last]),
    after: joined(&split[last + 1..]),
    last_word,
    stems,
    forms: forms.iter().filter_map(|form| heard_form(form)).collect(),
  })
}

/// Where the first and the last word of `pieces` stand; `None` without a
/// word.
fn word_span(pieces: &[Piece<'_>]) -> Option<(usize, usize)> {
  let first = pieces
    .iter()
    .position(|piece| matches!(piece, Piece::Word(_)))?;
  let last = pieces
    .iter()
    .rposition(|piece| matches!(piece, Piece::Word(_)))?;
  Some((first, last))
}

/// A misheard form as compared. Composed by the caller.
fn heard_form(form: &str) -> Option<HeardForm> {
  let split = pieces(form);
  let (first, last) = word_span(&split)?;
  let pieces = split[first..=last]
    .iter()
    .map(|piece| match piece {
      Piece::Word(text) => Wanted::Word {
        text: (*text).to_string(),
        folded: fold(text),
      },
      Piece::Between(text) => Wanted::Between((*text).to_string()),
    })
    .collect::<Vec<_>>();
  let (letters, words) =
    pieces
      .iter()
      .fold((0, 0), |(letters, words), piece| match piece {
        Wanted::Word { folded, .. } => (letters + folded.chars().count(), words + 1),
        Wanted::Between(_) => (letters, words),
      });
  Some(HeardForm {
    lead: joined(&split[..first]),
    target: Target {
      pieces,
      words,
      letters,
    },
    trail: joined(&split[last + 1..]),
  })
}

/// The closest candidate at one place in the forms pass.
struct Heard {
  entry: usize,
  rank: Rank,
  /// The custom word as written there; `None` for the word itself, which
  /// stays as it is.
  written: Option<String>,
  taken: usize,
  /// Bytes of the punctuation before it the form's leading punctuation
  /// takes.
  lead: usize,
}

/// What the text from `start` on is heard as, written, and how many pieces
/// it covers: a misheard form as its custom word, or a custom word itself,
/// left as it stands. The closest wins, then the one without an ending,
/// then the one with more words; a form wins over its own word. Two equally
/// close that write the text differently leave the longest stretch either
/// covers as it stands. A form with leading punctuation matches only where
/// the piece before stands as the text has it (`verbatim`), and takes that
/// punctuation. `None` when nothing is close.
fn heard_at(
  pieces: &[Piece<'_>],
  start: usize,
  entries: &[MisheardEntry],
  verbatim: bool,
) -> Option<Rewrite> {
  let mut best: Option<Heard> = None;
  let mut tied: Option<usize> = None;
  let mut consider = |candidate: Heard| match &best {
    Some(known) if known.rank < candidate.rank => {}
    Some(known) if known.rank == candidate.rank => {
      let alike = known.entry == candidate.entry
        && (known.written.is_none()
          || candidate.written.is_none()
          || known.written == candidate.written);
      if !alike {
        tied = Some(tied.unwrap_or(known.taken).max(candidate.taken));
      } else if known.written.is_none() && candidate.written.is_some() {
        best = Some(candidate);
      }
    }
    _ => {
      best = Some(candidate);
      tied = None;
    }
  };
  for (id, entry) in entries.iter().enumerate() {
    if let Some(aligned) = align(pieces, start, &entry.word)
      && aligned.distance <= allowed(entry.word.letters)
    {
      consider(Heard {
        entry: id,
        rank: (
          aligned.distance,
          aligned.inflected,
          Reverse(entry.word.words),
        ),
        written: None,
        taken: aligned.taken,
        lead: 0,
      });
    }
    for form in &entry.forms {
      if !form.lead.is_empty() && !verbatim {
        continue;
      }
      let Some(heard) = align_heard(pieces, start, form, &entry.stems) else {
        continue;
      };
      if heard.distance > allowed(form.target.letters) {
        continue;
      }
      let last_word = heard.carried.as_deref().unwrap_or(&entry.last_word);
      // The text's own punctuation stands where the word starts or ends
      // with it; a form's leading punctuation is the form's, not the
      // text's.
      let preceding =
        start
          .checked_sub(1)
          .and_then(|at| pieces.get(at))
          .map_or("", |piece| match piece {
            Piece::Word(text) | Piece::Between(text) => *text,
          });
      let preceding = &preceding[..preceding.len() - form.lead.len()];
      let before = if preceding.ends_with(entry.before.as_str()) {
        ""
      } else {
        entry.before.as_str()
      };
      let following = heard.rest.unwrap_or_else(|| {
        pieces
          .get(start + heard.taken)
          .map_or("", |piece| match piece {
            Piece::Word(text) | Piece::Between(text) => *text,
          })
      });
      let after =
        if !entry.after.is_empty() && following.starts_with(entry.after.as_str()) {
          ""
        } else {
          entry.after.as_str()
        };
      let original = joined(&pieces[start..start + heard.taken]);
      consider(Heard {
        entry: id,
        rank: (
          heard.distance,
          usize::from(heard.carried.is_some()),
          Reverse(form.target.words),
        ),
        written: Some(cased_like(
          &format!(
            "{before}{}{last_word}{after}{}",
            entry.before_last,
            heard.rest.unwrap_or("")
          ),
          &original,
        )),
        taken: heard.taken,
        lead: form.lead.len(),
      });
    }
  }
  if let Some(span) = tied {
    return Some(Rewrite {
      written: joined(&pieces[start..start + span]),
      taken: span,
      lead: 0,
    });
  }
  let heard = best?;
  Some(Rewrite {
    written: heard
      .written
      .unwrap_or_else(|| joined(&pieces[start..start + heard.taken])),
    taken: heard.taken,
    lead: heard.lead,
  })
}

/// How the pieces from `start` on read as a misheard form.
struct HeardAt<'p> {
  distance: usize,
  /// The custom word's last word with the ending the form's last word
  /// carries.
  carried: Option<String>,
  taken: usize,
  /// What is left of the text after the form's own trailing punctuation,
  /// when it has some.
  rest: Option<&'p str>,
}

/// How the pieces from `start` on read as a misheard form: its leading
/// punctuation just before them, each word close to its word, spaces where
/// it has spaces and the same punctuation elsewhere, and its trailing
/// punctuation where the text's starts with it. Only the last word may
/// carry an ending, and only one of a declension the custom word's last
/// word takes too (`stems`). `None` when the pieces do not line up.
fn align_heard<'p>(
  pieces: &[Piece<'p>],
  start: usize,
  form: &HeardForm,
  stems: &[Stem],
) -> Option<HeardAt<'p>> {
  if !form.lead.is_empty() {
    let preceding = start.checked_sub(1).and_then(|at| pieces.get(at))?;
    if !matches!(preceding, Piece::Between(between) if between.ends_with(form.lead.as_str()))
    {
      return None;
    }
  }
  let wanted = &form.target.pieces;
  let last = wanted.len().checked_sub(1)?;
  let mut distance = 0;
  let mut carried = None;
  for (index, want) in wanted.iter().enumerate() {
    let piece = pieces.get(start + index)?;
    match (want, piece) {
      (Wanted::Word { text, folded }, Piece::Word(word)) => {
        let takes = if index == last { stems } else { &[] };
        let (apart, ending) = hear_word(word, text, folded, takes)?;
        distance += apart;
        carried = ending;
      }
      (Wanted::Between(want), Piece::Between(between)) => {
        let lines_up = if want.chars().all(char::is_whitespace) {
          between.chars().all(|character| character == ' ')
        } else {
          between == want
        };
        if !lines_up {
          return None;
        }
      }
      _ => return None,
    }
  }
  if form.trail.is_empty() {
    return Some(HeardAt {
      distance,
      carried,
      taken: wanted.len(),
      rest: None,
    });
  }
  let Some(Piece::Between(between)) = pieces.get(start + wanted.len()) else {
    return None;
  };
  let rest = between.strip_prefix(form.trail.as_str())?;
  // Taking all of the punctuation would join the word written to the next
  // word, as "C++17" would read "C Plus Plus17".
  if rest.is_empty() && pieces.get(start + wanted.len() + 1).is_some() {
    return None;
  }
  Some(HeardAt {
    distance,
    carried,
    taken: wanted.len() + 1,
    rest: Some(rest),
  })
}

/// How `word` reads as one word of a misheard form: the edits apart, and,
/// when it carries an ending the custom word's `word_stems` take, the
/// custom word's last word with it. `None` when the two differ in a word
/// with digits, which must match exactly, and when the word is the form
/// with an ending the custom word cannot take: it is no close miss of the
/// form then, and writing the word would drop the ending.
fn hear_word(
  word: &str,
  spelling: &str,
  form: &str,
  word_stems: &[Stem],
) -> Option<(usize, Option<String>)> {
  if word.chars().chain(spelling.chars()).any(char::is_numeric) {
    return (word.to_lowercase() == spelling.to_lowercase()).then_some((0, None));
  }
  let folded = fold(word);
  let mut best = (distance(&folded, form), None);
  if best.0 == 0 {
    return Some(best);
  }
  let folded_letters = folded.chars().collect::<Vec<_>>();
  let mut foreign_ending = false;
  for stem in stems(spelling, form) {
    // The "e" of -ek or -ec drops where the form dropped it, as the speaker
    // said it; a word without such a stem keeps it.
    let written = word_stems
      .iter()
      .find(|its| its.declension == stem.declension && its.e == stem.e)
      .or_else(|| {
        word_stems
          .iter()
          .find(|its| its.declension == stem.declension)
      });
    for ending in stem.declension.endings() {
      let Some(rest) = without_ending(&folded_letters, ending) else {
        continue;
      };
      let apart = distance(&rest, &stem.folded);
      match written {
        Some(written) if apart < best.0 => {
          best = (
            apart,
            Some(format!(
              "{}{}",
              written.written,
              spoken_ending(word, ending)
            )),
          );
        }
        Some(_) => {}
        None => foreign_ending |= apart == 0,
      }
    }
  }
  if foreign_ending && best.0 > 0 {
    return None;
  }
  Some(best)
}

/// A learned fix that is on: the words as dictated, and as the speaker
/// writes them.
pub struct LearnedSpelling<'a> {
  pub from: &'a str,
  pub to: &'a str,
}

/// `text` with every whole-word, case-insensitive match of a learned fix's
/// words written as the speaker writes them: the longest phrase first, a
/// match only where a word starts, words apart only by spaces, and a capital
/// kept where the match had one. The twin of `applyLearnedFixes` in
/// `@stll/transcript/corrections`; both pass the cases in
/// `fixtures/dictation-learned-fixes.json`.
pub fn apply_learned(text: &str, fixes: &[LearnedSpelling<'_>]) -> String {
  let mut active = fixes
    .iter()
    .filter_map(|fix| {
      // Only words apart by spaces can match: a fix whose dictated words
      // hold punctuation, as `C++`, would otherwise match its words alone.
      let (before, words, after) = phrase_words(fix.from)?;
      if !before.is_empty() || !after.is_empty() {
        return None;
      }
      let keys = pieces(words)
        .into_iter()
        .filter_map(|piece| match piece {
          Piece::Word(word) => Some(learned_key(word)),
          Piece::Between(_) => None,
        })
        .collect::<Vec<_>>();
      Some((keys, fix.to))
    })
    .collect::<Vec<_>>();
  if active.is_empty() {
    return text.to_string();
  }
  // Stable, so of two phrases as long the first listed wins.
  active.sort_by_key(|(keys, _)| Reverse(keys.len()));
  let pieces = pieces(text);
  let mut out = String::with_capacity(text.len());
  let mut index = 0;
  while index < pieces.len() {
    let rest = &pieces[index..];
    let found = match rest[0] {
      Piece::Word(_) => active.iter().find_map(|(keys, to)| {
        let (words, taken) = leading_words(rest, keys.len())?;
        words
          .iter()
          .zip(keys)
          .all(|(word, key)| learned_key(word) == *key)
          .then_some((*to, taken))
      }),
      Piece::Between(_) => None,
    };
    match found {
      Some((to, taken)) => {
        out.push_str(&cased_like(to, &joined(&rest[..taken])));
        index += taken;
      }
      None => {
        out.push_str(joined(&rest[..1]).as_str());
        index += 1;
      }
    }
  }
  out
}

/// `phrase` as the punctuation before its first word, its words, and the
/// punctuation after its last word. `None` without a word, or when anything
/// but spaces stands between two of its words.
pub fn phrase_words(phrase: &str) -> Option<(&str, &str, &str)> {
  let parts = pieces(phrase);
  let first = parts
    .iter()
    .position(|piece| matches!(piece, Piece::Word(_)))?;
  let last = parts
    .iter()
    .rposition(|piece| matches!(piece, Piece::Word(_)))?;
  let spaced = parts[first..=last].iter().all(|piece| match piece {
    Piece::Word(_) => true,
    Piece::Between(between) => between.chars().all(|character| character == ' '),
  });
  if !spaced {
    return None;
  }
  let before = joined(&parts[..first]).len();
  let after = phrase.len() - joined(&parts[last + 1..]).len();
  Some((&phrase[..before], &phrase[before..after], &phrase[after..]))
}

/// The words of `text`, split as the spelling passes split them.
pub fn words_of(text: &str) -> Vec<String> {
  pieces(text)
    .into_iter()
    .filter_map(|piece| match piece {
      Piece::Word(word) => Some(word.to_string()),
      Piece::Between(_) => None,
    })
    .collect()
}

/// How a learned fix's words compare: in lower case, curly apostrophes made
/// straight.
pub(crate) fn learned_key(word: &str) -> String {
  word.to_lowercase().replace('’', "'")
}

/// A custom word as `respell` compares it: none shorter than `MIN_LETTERS`.
fn target(spelling: &str) -> Option<Target> {
  Some(compared(spelling)).filter(|target| target.letters >= MIN_LETTERS)
}

/// A custom word as compared, from its first word on; what follows its last
/// word stays, as the full stop of "s.r.o.". Composed by the caller, so its
/// last letter is one character.
fn compared(spelling: &str) -> Target {
  let split = pieces(spelling);
  let start = split
    .iter()
    .position(|piece| matches!(piece, Piece::Word(_)))
    .unwrap_or(0);
  let wanted = split[start..]
    .iter()
    .map(|piece| match piece {
      Piece::Word(text) => Wanted::Word {
        text: (*text).to_string(),
        folded: fold(text),
      },
      Piece::Between(text) => Wanted::Between((*text).to_string()),
    })
    .collect::<Vec<_>>();
  let letters = wanted
    .iter()
    .map(|piece| match piece {
      Wanted::Word { folded, .. } => folded.chars().count(),
      Wanted::Between(_) => 0,
    })
    .sum();
  let words = wanted
    .iter()
    .filter(|piece| matches!(piece, Wanted::Word { .. }))
    .count();
  Target {
    pieces: wanted,
    words,
    letters,
  }
}

/// Splits `text` into words and what lies between them. A word is a run of
/// letters and digits, with an apostrophe or a hyphen inside it and the
/// combining accents that follow its letters.
pub(crate) fn pieces(text: &str) -> Vec<Piece<'_>> {
  let mut pieces = Vec::new();
  let mut start = 0;
  let mut in_word = false;
  let chars = text.char_indices().collect::<Vec<_>>();
  for (position, &(offset, character)) in chars.iter().enumerate() {
    let joins = joiner(character)
      && in_word
      && chars
        .get(position + 1)
        .is_some_and(|(_, next)| next.is_alphanumeric());
    let wordlike =
      character.is_alphanumeric() || joins || (in_word && combining(character));
    if wordlike != in_word && offset > start {
      pieces.push(piece(&text[start..offset], in_word));
      start = offset;
    }
    in_word = wordlike;
  }
  if start < text.len() {
    pieces.push(piece(&text[start..], in_word));
  }
  pieces
}

const fn piece(text: &str, word: bool) -> Piece<'_> {
  if word {
    Piece::Word(text)
  } else {
    Piece::Between(text)
  }
}

fn joined(pieces: &[Piece<'_>]) -> String {
  pieces
    .iter()
    .map(|piece| match piece {
      Piece::Word(text) | Piece::Between(text) => *text,
    })
    .collect()
}

/// How close a custom word is: fewer edits first, then fewer endings, then
/// more words.
type Rank = (usize, usize, Reverse<usize>);

/// The custom word the words from `start` on are a close miss of, spelled,
/// and how many pieces it covers; the closest wins, then the one without
/// endings, then the longest phrase. A match already spelled right is still
/// returned, so its words are not matched again one by one. `None` when none
/// is close or when two are equally close.
fn best_match(
  pieces: &[Piece<'_>],
  start: usize,
  targets: &[Target],
) -> Option<(String, usize)> {
  let mut best: Option<(String, usize, Rank)> = None;
  let mut tied = false;
  for target in targets {
    let Some(aligned) = align(pieces, start, target) else {
      continue;
    };
    if aligned.distance > allowed(target.letters) {
      continue;
    }
    let rank = (aligned.distance, aligned.inflected, Reverse(target.words));
    match &best {
      Some((_, _, known)) if *known < rank => {}
      Some((_, _, known)) if *known == rank => tied = true,
      _ => {
        let original = joined(&pieces[start..start + aligned.taken]);
        best = Some((cased_like(&aligned.spelled, &original), aligned.taken, rank));
        tied = false;
      }
    }
  }
  let (spelled, taken, _) = best.filter(|_| !tied)?;
  Some((spelled, taken))
}

/// How the pieces from `start` on read as the custom word: each word close
/// to its word, spaces where it has spaces and the same punctuation where it
/// has punctuation; a full stop it ends with may be followed by more. `None`
/// when the pieces do not line up.
fn align(pieces: &[Piece<'_>], start: usize, target: &Target) -> Option<Aligned> {
  let mut aligned = Aligned {
    spelled: String::new(),
    taken: target.pieces.len(),
    distance: 0,
    inflected: 0,
  };
  for (index, want) in target.pieces.iter().enumerate() {
    let piece = pieces.get(start + index)?;
    match (want, piece) {
      (Wanted::Word { text, folded }, Piece::Word(word)) => {
        let matched = match_word(word, text, folded)?;
        aligned.spelled.push_str(&matched.spelled);
        aligned.distance += matched.distance;
        aligned.inflected += usize::from(matched.inflected);
      }
      (Wanted::Between(want), Piece::Between(between)) => {
        if want.chars().all(char::is_whitespace) {
          if !between.chars().all(|character| character == ' ') {
            return None;
          }
          aligned.spelled.push_str(want);
        } else if index == target.pieces.len() - 1 && between.starts_with(want.as_str())
        {
          aligned.spelled.push_str(between);
        } else if between == want {
          aligned.spelled.push_str(want);
        } else {
          return None;
        }
      }
      _ => return None,
    }
  }
  Some(aligned)
}

/// How `word` reads as one word of a custom word: as it stands, or as its
/// stem with a case ending. `None` when the two differ in a word with digits,
/// such as a section or standard number, which must match exactly.
fn match_word(word: &str, spelling: &str, custom: &str) -> Option<WordMatch> {
  // A number matches only as written: folding would drop the hyphen of
  // "27-001".
  if word.chars().chain(spelling.chars()).any(char::is_numeric) {
    return (word.to_lowercase() == spelling.to_lowercase()).then(|| WordMatch {
      distance: 0,
      spelled: spelling.to_string(),
      inflected: false,
    });
  }
  let folded = fold(word);
  let mut best = WordMatch {
    distance: distance(&folded, custom),
    spelled: spelling.to_string(),
    inflected: false,
  };
  if best.distance == 0 {
    return Some(best);
  }
  let folded_letters = folded.chars().collect::<Vec<_>>();
  for stem in stems(spelling, custom) {
    for ending in stem.declension.endings() {
      let Some(rest) = without_ending(&folded_letters, ending) else {
        continue;
      };
      let apart = distance(&rest, &stem.folded);
      if apart < best.distance {
        best = WordMatch {
          distance: apart,
          spelled: format!("{}{}", stem.written, spoken_ending(word, ending)),
          inflected: true,
        };
      }
    }
  }
  Some(best)
}

/// The folded letters of a word before `ending`, when the word ends with it
/// and has more letters.
fn without_ending(letters: &[char], ending: &str) -> Option<String> {
  let key = fold(ending).chars().collect::<Vec<_>>();
  (letters.len() > key.len() && letters.ends_with(&key))
    .then(|| letters[..letters.len() - key.len()].iter().collect())
}

/// The stems a custom word takes endings on: the whole word after a
/// consonant or before a possessive, the word without its final vowel, and
/// the word without the "e" of a final -ek or -ec (Plzňáček, Plzňáčka).
/// Only stems of at least `MIN_LETTERS` letters, so a short word does not
/// become an ending away from ordinary words.
fn stems(spelling: &str, custom: &str) -> Vec<Stem> {
  let letters = spelling.chars().collect::<Vec<_>>();
  let custom_letters = custom.chars().collect::<Vec<_>>();
  let without = |list: &[char], count: usize| -> String {
    list[..list.len().saturating_sub(count)].iter().collect()
  };
  let stem = |folded: String, written: String, declension| Stem {
    folded,
    written,
    declension,
    e: FleetingE::Kept,
  };
  let mut found = vec![stem(
    custom.to_string(),
    spelling.to_string(),
    Declension::Possessive,
  )];
  match custom_letters.last() {
    Some('a' | 'e' | 'o') => found.push(stem(
      without(&custom_letters, 1),
      without(&letters, 1),
      Declension::Vowel,
    )),
    Some('y' | 'i') => found.push(stem(
      without(&custom_letters, 1),
      without(&letters, 1),
      Declension::Adjective,
    )),
    Some(&last) if last.is_alphabetic() => {
      found.push(stem(
        custom.to_string(),
        spelling.to_string(),
        Declension::Consonant,
      ));
      let before_last = letters
        .len()
        .checked_sub(2)
        .and_then(|at| letters.get(at))
        .map(|letter| fold(&letter.to_string()));
      if (custom.ends_with("ek") || custom.ends_with("ec"))
        && before_last.as_deref() == Some("e")
      {
        let mut folded = without(&custom_letters, 2);
        folded.push(last);
        let mut written = without(&letters, 2);
        written.extend(letters.last());
        found.push(Stem {
          e: FleetingE::Dropped,
          ..stem(folded, written, Declension::Consonant)
        });
      }
    }
    _ => {}
  }
  found
    .into_iter()
    .filter(|stem| stem.folded.chars().count() >= MIN_LETTERS)
    .collect()
}

/// The ending of `word` as spoken, with the apostrophe before an English
/// "s"; spoken without accents, as written in `ending`, in the case spoken.
fn spoken_ending(word: &str, ending: &str) -> String {
  let spoken = last_letters(word, fold(ending).chars().count());
  // Accents or an apostrophe: the ending was spoken in full.
  if fold(&spoken) != spoken.to_lowercase() {
    return spoken;
  }
  if spoken == spoken.to_uppercase() && spoken != spoken.to_lowercase() {
    ending.to_uppercase()
  } else {
    ending.to_string()
  }
}

/// The last `letters` letters of `word`, with their accents and the
/// apostrophe or hyphen before them.
fn last_letters(word: &str, letters: usize) -> String {
  let characters = word.chars().collect::<Vec<_>>();
  let mut start = characters.len();
  let mut counted = 0;
  while start > 0 && counted < letters {
    start -= 1;
    if !combining(characters[start]) && !joiner(characters[start]) {
      counted += 1;
    }
  }
  while start > 0 && joiner(characters[start - 1]) {
    start -= 1;
  }
  characters[start..].iter().collect()
}

const fn joiner(character: char) -> bool {
  matches!(character, '\'' | '’' | '-')
}

/// `text` with each Latin letter the dictation languages use, written as a
/// letter and its combining accent, as the one composed letter (NFC), so a
/// custom word's last letter is one character. Other text stays as written.
pub(crate) fn compose(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut characters = text.chars().peekable();
  while let Some(character) = characters.next() {
    let composed = characters.peek().and_then(|&mark| {
      COMPOSED
        .binary_search_by(|(base, accent, _)| (*base, *accent).cmp(&(character, mark)))
        .ok()
        .map(|at| COMPOSED[at].2)
    });
    match composed {
      Some(letter) => {
        out.push(letter);
        characters.next();
      }
      None => out.push(character),
    }
  }
  out
}

/// Letter, combining accent, and the letter they compose, sorted by the
/// first two.
const COMPOSED: &[(char, char, char)] = &[
  ('A', '\u{300}', 'À'),
  ('A', '\u{301}', 'Á'),
  ('A', '\u{302}', 'Â'),
  ('A', '\u{303}', 'Ã'),
  ('A', '\u{304}', 'Ā'),
  ('A', '\u{306}', 'Ă'),
  ('A', '\u{308}', 'Ä'),
  ('A', '\u{30a}', 'Å'),
  ('A', '\u{328}', 'Ą'),
  ('C', '\u{301}', 'Ć'),
  ('C', '\u{30c}', 'Č'),
  ('C', '\u{327}', 'Ç'),
  ('D', '\u{30c}', 'Ď'),
  ('E', '\u{300}', 'È'),
  ('E', '\u{301}', 'É'),
  ('E', '\u{302}', 'Ê'),
  ('E', '\u{304}', 'Ē'),
  ('E', '\u{307}', 'Ė'),
  ('E', '\u{308}', 'Ë'),
  ('E', '\u{30c}', 'Ě'),
  ('E', '\u{328}', 'Ę'),
  ('G', '\u{327}', 'Ģ'),
  ('I', '\u{300}', 'Ì'),
  ('I', '\u{301}', 'Í'),
  ('I', '\u{302}', 'Î'),
  ('I', '\u{304}', 'Ī'),
  ('I', '\u{308}', 'Ï'),
  ('I', '\u{328}', 'Į'),
  ('K', '\u{327}', 'Ķ'),
  ('L', '\u{301}', 'Ĺ'),
  ('L', '\u{30c}', 'Ľ'),
  ('L', '\u{327}', 'Ļ'),
  ('N', '\u{301}', 'Ń'),
  ('N', '\u{303}', 'Ñ'),
  ('N', '\u{30c}', 'Ň'),
  ('N', '\u{327}', 'Ņ'),
  ('O', '\u{300}', 'Ò'),
  ('O', '\u{301}', 'Ó'),
  ('O', '\u{302}', 'Ô'),
  ('O', '\u{303}', 'Õ'),
  ('O', '\u{304}', 'Ō'),
  ('O', '\u{308}', 'Ö'),
  ('O', '\u{30b}', 'Ő'),
  ('R', '\u{301}', 'Ŕ'),
  ('R', '\u{30c}', 'Ř'),
  ('S', '\u{301}', 'Ś'),
  ('S', '\u{30c}', 'Š'),
  ('S', '\u{326}', 'Ș'),
  ('S', '\u{327}', 'Ş'),
  ('T', '\u{30c}', 'Ť'),
  ('T', '\u{326}', 'Ț'),
  ('T', '\u{327}', 'Ţ'),
  ('U', '\u{300}', 'Ù'),
  ('U', '\u{301}', 'Ú'),
  ('U', '\u{302}', 'Û'),
  ('U', '\u{304}', 'Ū'),
  ('U', '\u{308}', 'Ü'),
  ('U', '\u{30a}', 'Ů'),
  ('U', '\u{30b}', 'Ű'),
  ('U', '\u{328}', 'Ų'),
  ('Y', '\u{301}', 'Ý'),
  ('Y', '\u{308}', 'Ÿ'),
  ('Z', '\u{301}', 'Ź'),
  ('Z', '\u{307}', 'Ż'),
  ('Z', '\u{30c}', 'Ž'),
  ('a', '\u{300}', 'à'),
  ('a', '\u{301}', 'á'),
  ('a', '\u{302}', 'â'),
  ('a', '\u{303}', 'ã'),
  ('a', '\u{304}', 'ā'),
  ('a', '\u{306}', 'ă'),
  ('a', '\u{308}', 'ä'),
  ('a', '\u{30a}', 'å'),
  ('a', '\u{328}', 'ą'),
  ('c', '\u{301}', 'ć'),
  ('c', '\u{30c}', 'č'),
  ('c', '\u{327}', 'ç'),
  ('d', '\u{30c}', 'ď'),
  ('e', '\u{300}', 'è'),
  ('e', '\u{301}', 'é'),
  ('e', '\u{302}', 'ê'),
  ('e', '\u{304}', 'ē'),
  ('e', '\u{307}', 'ė'),
  ('e', '\u{308}', 'ë'),
  ('e', '\u{30c}', 'ě'),
  ('e', '\u{328}', 'ę'),
  ('g', '\u{327}', 'ģ'),
  ('i', '\u{300}', 'ì'),
  ('i', '\u{301}', 'í'),
  ('i', '\u{302}', 'î'),
  ('i', '\u{304}', 'ī'),
  ('i', '\u{308}', 'ï'),
  ('i', '\u{328}', 'į'),
  ('k', '\u{327}', 'ķ'),
  ('l', '\u{301}', 'ĺ'),
  ('l', '\u{30c}', 'ľ'),
  ('l', '\u{327}', 'ļ'),
  ('n', '\u{301}', 'ń'),
  ('n', '\u{303}', 'ñ'),
  ('n', '\u{30c}', 'ň'),
  ('n', '\u{327}', 'ņ'),
  ('o', '\u{300}', 'ò'),
  ('o', '\u{301}', 'ó'),
  ('o', '\u{302}', 'ô'),
  ('o', '\u{303}', 'õ'),
  ('o', '\u{304}', 'ō'),
  ('o', '\u{308}', 'ö'),
  ('o', '\u{30b}', 'ő'),
  ('r', '\u{301}', 'ŕ'),
  ('r', '\u{30c}', 'ř'),
  ('s', '\u{301}', 'ś'),
  ('s', '\u{30c}', 'š'),
  ('s', '\u{326}', 'ș'),
  ('s', '\u{327}', 'ş'),
  ('t', '\u{30c}', 'ť'),
  ('t', '\u{326}', 'ț'),
  ('t', '\u{327}', 'ţ'),
  ('u', '\u{300}', 'ù'),
  ('u', '\u{301}', 'ú'),
  ('u', '\u{302}', 'û'),
  ('u', '\u{304}', 'ū'),
  ('u', '\u{308}', 'ü'),
  ('u', '\u{30a}', 'ů'),
  ('u', '\u{30b}', 'ű'),
  ('u', '\u{328}', 'ų'),
  ('y', '\u{301}', 'ý'),
  ('y', '\u{308}', 'ÿ'),
  ('z', '\u{301}', 'ź'),
  ('z', '\u{307}', 'ż'),
  ('z', '\u{30c}', 'ž'),
];

/// The first `count` words of `pieces` when only spaces separate them, and
/// how many pieces they span.
fn leading_words<'p>(
  pieces: &[Piece<'p>],
  count: usize,
) -> Option<(Vec<&'p str>, usize)> {
  let mut words = Vec::with_capacity(count);
  let mut taken = 0;
  for piece in pieces {
    match piece {
      Piece::Word(word) => words.push(*word),
      Piece::Between(between) if between.chars().all(|c| c == ' ') => {}
      Piece::Between(_) => return None,
    }
    taken += 1;
    if words.len() == count {
      return Some((words, taken));
    }
  }
  None
}

/// How many letters may differ in a custom word of `letters` letters.
const fn allowed(letters: usize) -> usize {
  if letters >= TWO_OFF_LETTERS {
    2
  } else if letters >= ONE_OFF_LETTERS {
    1
  } else {
    0
  }
}

/// The titlecase form of a one-character digraph, which differs from its
/// uppercase form.
const fn titlecase_digraph(letter: char) -> Option<char> {
  match letter {
    'ǆ' => Some('ǅ'),
    'ǉ' => Some('ǈ'),
    'ǌ' => Some('ǋ'),
    'ǳ' => Some('ǲ'),
    _ => None,
  }
}

const fn is_titlecase_digraph(letter: char) -> bool {
  matches!(letter, 'ǅ' | 'ǈ' | 'ǋ' | 'ǲ')
}

/// `spelling` as the speaker wrote it, with a capital first letter when the
/// replaced text had one and the custom word starts in lower case, as at the
/// start of a sentence.
pub(crate) fn cased_like(spelling: &str, original: &str) -> String {
  let starts_capital = original
    .chars()
    .next()
    .is_some_and(|c| c.is_uppercase() || is_titlecase_digraph(c));
  let starts_lower = spelling.chars().next().is_some_and(char::is_lowercase);
  if starts_capital && starts_lower {
    let mut chars = spelling.chars();
    chars.next().map_or_else(String::new, |first| {
      if let Some(title) = titlecase_digraph(first) {
        std::iter::once(title).chain(chars).collect()
      } else {
        first.to_uppercase().chain(chars).collect()
      }
    })
  } else {
    spelling.to_string()
  }
}

/// Lower case, without diacritics and without apostrophes or hyphens.
pub(crate) fn fold(word: &str) -> String {
  word
    .chars()
    .filter(|character| !joiner(*character) && !combining(*character))
    .flat_map(char::to_lowercase)
    .map(base_letter)
    .collect()
}

/// A combining accent, written after the letter it belongs to.
pub(crate) const fn combining(character: char) -> bool {
  matches!(
    character as u32,
    0x0300..=0x036F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF | 0xFE20..=0xFE2F
  )
}

/// The letter without its diacritic, for the Latin letters the dictation
/// languages use.
const fn base_letter(letter: char) -> char {
  match letter {
    'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' | 'ā' | 'ą' | 'ă' => 'a',
    'č' | 'ć' | 'ç' => 'c',
    'ď' | 'đ' => 'd',
    'é' | 'è' | 'ê' | 'ë' | 'ě' | 'ē' | 'ę' | 'ė' => 'e',
    'ģ' => 'g',
    'í' | 'ì' | 'î' | 'ï' | 'ī' | 'į' => 'i',
    'ķ' => 'k',
    'ĺ' | 'ľ' | 'ł' | 'ļ' => 'l',
    'ň' | 'ń' | 'ñ' | 'ņ' => 'n',
    'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ő' | 'ø' | 'ō' => 'o',
    'ŕ' | 'ř' => 'r',
    'š' | 'ś' | 'ş' | 'ș' => 's',
    'ť' | 'ţ' | 'ț' => 't',
    'ú' | 'ù' | 'û' | 'ü' | 'ů' | 'ű' | 'ū' | 'ų' => 'u',
    'ý' | 'ÿ' => 'y',
    'ž' | 'ź' | 'ż' => 'z',
    other => other,
  }
}

/// Edits between two words, a swap of neighbouring letters counted once.
pub(crate) fn distance(left: &str, right: &str) -> usize {
  let left = left.chars().collect::<Vec<_>>();
  let right = right.chars().collect::<Vec<_>>();
  let width = right.len() + 1;
  let mut table = vec![0usize; (left.len() + 1) * width];
  for (row, cell) in table.iter_mut().step_by(width).enumerate() {
    *cell = row;
  }
  for (column, cell) in table.iter_mut().take(width).enumerate() {
    *cell = column;
  }
  for row in 1..=left.len() {
    for column in 1..=right.len() {
      let cost = usize::from(left[row - 1] != right[column - 1]);
      let mut best = (table[(row - 1) * width + column] + 1)
        .min(table[row * width + column - 1] + 1)
        .min(table[(row - 1) * width + column - 1] + cost);
      if row > 1
        && column > 1
        && left[row - 1] == right[column - 2]
        && left[row - 2] == right[column - 1]
      {
        best = best.min(table[(row - 2) * width + column - 2] + 1);
      }
      table[row * width + column] = best;
    }
  }
  table[left.len() * width + right.len()]
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Cases shared with `applyLearnedFixes` in `@stll/transcript`.
  #[derive(serde::Deserialize)]
  struct LearnedCase {
    name: String,
    text: String,
    fixes: Vec<LearnedCaseFix>,
    expected: String,
  }

  #[derive(serde::Deserialize)]
  struct LearnedCaseFix {
    from: String,
    to: String,
  }

  #[test]
  fn learned_fixes_rewrite_the_shared_cases() {
    let cases: Vec<LearnedCase> =
      serde_json::from_str(include_str!("../fixtures/dictation-learned-fixes.json"))
        .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
      let fixes = case
        .fixes
        .iter()
        .map(|fix| LearnedSpelling {
          from: &fix.from,
          to: &fix.to,
        })
        .collect::<Vec<_>>();
      assert_eq!(
        apply_learned(&case.text, &fixes),
        case.expected,
        "{}",
        case.name
      );
    }
  }

  #[test]
  fn a_phrase_splits_into_its_edge_punctuation_and_words() {
    assert_eq!(phrase_words("Prvak,"), Some(("", "Prvak", ",")));
    assert_eq!(phrase_words("(ad hok)"), Some(("(", "ad hok", ")")));
    assert_eq!(phrase_words("C++"), Some(("", "C", "++")));
    assert_eq!(phrase_words("o'clock"), Some(("", "o'clock", "")));
    assert_eq!(phrase_words("No. Five"), None);
    assert_eq!(phrase_words("..."), None);
  }

  /// Cases shared with `respell` in `@stll/transcript/spelling`.
  #[derive(serde::Deserialize)]
  struct SpellingCase {
    name: String,
    text: String,
    words: Vec<CaseWord>,
    expected: String,
  }

  /// A custom word of a shared case: a plain string, or the word with its
  /// misheard forms.
  #[derive(serde::Deserialize)]
  #[serde(untagged)]
  enum CaseWord {
    Plain(String),
    Misheard(CustomWord),
  }

  impl From<CaseWord> for CustomWord {
    fn from(word: CaseWord) -> Self {
      match word {
        CaseWord::Plain(word) => Self {
          word,
          misheard: Vec::new(),
        },
        CaseWord::Misheard(word) => word,
      }
    }
  }

  /// What the desktop does with the speech model's text and cleanup off:
  /// the misheard forms first, then the custom words.
  fn spelled(text: &str, words: &[CustomWord]) -> String {
    let plain = words
      .iter()
      .map(|custom| custom.word.clone())
      .collect::<Vec<_>>();
    respell(&rewrite_misheard(text, words), &plain)
  }

  #[test]
  fn custom_words_respell_the_shared_cases() {
    let cases: Vec<SpellingCase> = serde_json::from_str(include_str!(
      "../../../../packages/transcript/src/spelling.fixtures.json"
    ))
    .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
      let words = case
        .words
        .into_iter()
        .map(CustomWord::from)
        .collect::<Vec<_>>();
      assert_eq!(spelled(&case.text, &words), case.expected, "{}", case.name);
    }
  }

  fn misheard(word: &str, forms: &[&str]) -> CustomWord {
    CustomWord {
      word: word.to_string(),
      misheard: forms.iter().map(ToString::to_string).collect(),
    }
  }

  /// Every text of up to five words drawn from the forms, the custom words,
  /// their endings, near misses and ordinary words, apart by spaces or
  /// punctuation; a fixed walk, so a failure names its text.
  fn generated_texts(pool: &[&str]) -> Vec<String> {
    const SEPARATORS: &[&str] = &[" ", ", ", ". ", " "];
    let mut texts = Vec::new();
    let mut state: u64 = 0x2545_f491_4f6c_dd1d;
    let mut next = |bound: usize| {
      state ^= state << 13;
      state ^= state >> 7;
      state ^= state << 17;
      usize::try_from(state % u64::try_from(bound).unwrap()).unwrap()
    };
    for _ in 0..4000 {
      let count = 1 + next(5);
      let mut text = String::new();
      for index in 0..count {
        if index > 0 {
          text.push_str(SEPARATORS[next(SEPARATORS.len())]);
        }
        text.push_str(pool[next(pool.len())]);
      }
      texts.push(text);
    }
    texts
  }

  const PROPERTY_WORDS: &[(&str, &[&str])] = &[
    ("Plzňák", &["lznrak", "plznschak"]),
    ("Plzňáček", &["lznracek"]),
    ("Zámek Groš", &["zamik groz"]),
    ("Wholesale", &["holsal"]),
    ("s. r. o.", &["esero"]),
    ("ISO 27001", &["iso 27 001"]),
    ("e-mailem", &["imejlem"]),
    ("Kubernetes", &["cooper nettis"]),
    ("Trubička", &[]),
    ("Prvák", &["prvacek"]),
    ("Prváček", &[]),
  ];

  const PROPERTY_POOL: &[&str] = &[
    "lznrak",
    "Lznrakem",
    "lznrakovi",
    "plznschak",
    "lznracka",
    "zamik",
    "groz",
    "zamik groz",
    "holsal's",
    "esero",
    "iso",
    "27",
    "001",
    "002",
    "imejlem",
    "cooper",
    "nettis",
    "prvacek",
    "prvacka",
    "prvak",
    "Plzňák",
    "plznak",
    "trubicka",
    "Wholesale",
    "pan",
    "a",
    "smlouva",
    "volal",
  ];

  fn property_words() -> Vec<CustomWord> {
    PROPERTY_WORDS
      .iter()
      .map(|(word, forms)| misheard(word, forms))
      .collect()
  }

  // The forms pass is the desktop's whole pass with cleanup on, and with
  // `respell` after it the pass with cleanup off: both leave text they
  // wrote as it is.
  #[test]
  fn writing_misheard_forms_is_idempotent() {
    let words = property_words();
    for text in generated_texts(PROPERTY_POOL) {
      let once = rewrite_misheard(&text, &words);
      assert_eq!(rewrite_misheard(&once, &words), once, "{text}");
      let spelled_once = spelled(&text, &words);
      assert_eq!(spelled(&spelled_once, &words), spelled_once, "{text}");
    }
  }

  #[test]
  fn text_without_a_form_or_a_near_miss_stays() {
    let words = property_words();
    for text in generated_texts(&["pan", "a", "smlouva", "volal", "zítra", "Praha"]) {
      assert_eq!(rewrite_misheard(&text, &words), text);
      assert_eq!(spelled(&text, &words), text);
    }
  }

  #[test]
  fn a_list_without_forms_changes_nothing_in_the_forms_pass() {
    let words = vec![misheard("Plzňák", &[]), misheard("Prvák", &[])];
    assert_eq!(rewrite_misheard("pan plznak", &words), "pan plznak");
  }

  #[test]
  fn composing_joins_a_letter_and_its_accent_and_leaves_the_rest() {
    assert_eq!(compose("Plzn\u{30c}a\u{301}k"), "Plzňák");
    assert_eq!(compose("Ponocny\u{301}"), "Ponocný");
    assert_eq!(compose("q\u{301}"), "q\u{301}");
    assert!(
      COMPOSED
        .windows(2)
        .all(|pair| (pair[0].0, pair[0].1) < (pair[1].0, pair[1].1))
    );
  }

  #[test]
  fn a_swap_of_two_letters_is_one_edit() {
    assert_eq!(distance("prvka", "prvak"), 1);
    assert_eq!(distance("kitten", "sitting"), 3);
  }
}
