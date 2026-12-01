//! Credentials and account numbers Activity never keeps: private keys,
//! credentialed URLs, access tokens, IBANs, payment cards and Czech, Slovak
//! and Polish birth numbers in window titles and document names. Each is
//! replaced with one placeholder. Names, companies, company and tax numbers,
//! e-mail addresses, phone numbers and case references stay: they name the
//! matter.
//!
//! New details are scrubbed when they are captured, kept history when it is
//! read or swept (below [`SCRUB_VERSION`]), and AI draft evidence before it
//! leaves the computer, all by this module.
//!
//! Ported from screenpipe's crates/screenpipe-redact/src/adapters/regex.rs at commit 892199f7 (MIT, see NOTICE).
//! Ported from screenpipe's crates/screenpipe-redact/src/adapters/national_id.rs at commit 892199f7 (MIT, see NOTICE).
//! Ported from screenpipe's crates/screenpipe-redact/src/span.rs at commit 892199f7 (MIT, see NOTICE).
//! The birth number and PESEL checks are ported from stella's stdnum
//! (`stella-stdnum-core` 2.3, MIT).

use std::{borrow::Cow, ops::Range, sync::LazyLock};

use regex::{Regex, RegexSet};

use crate::{
  activity::{ActivitySegment, MAX_DETAIL_BYTES},
  foreground_app::bounded_metadata,
};

/// Raised whenever a detector is added or changed: kept history below it is
/// scrubbed again.
pub const SCRUB_VERSION: u32 = 1;

/// The longest text scanned, in bytes. At most [`MAX_DETAIL_BYTES`] of it is
/// kept, and scrubbing never moves text from beyond this bound into those.
const MAX_SCANNED_BYTES: usize = 4096;
/// How far from a number its context word may stand, in bytes.
const CONTEXT_BYTES: usize = 48;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Shared {
  placeholder: String,
}

/// What replaces each hit. `matter-learning.ts` reads the same file and never
/// learns it as a word.
pub static PLACEHOLDER: LazyLock<String> = LazyLock::new(|| {
  serde_json::from_str::<Shared>(include_str!("../../src/activity/activity-scrub.json"))
    .expect("The shared scrub placeholder must be valid")
    .placeholder
});

/// Secrets win an overlap, so a credential never loses to an account
/// number that shares its characters.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
  Secret,
  Identifier,
}

/// What the character before a match may be.
#[derive(Clone, Copy)]
enum Before {
  Any,
  /// Not a letter or digit: a token prefix inside a word ("task-…") is none.
  NotAlphanumeric,
  /// Not a digit: a number is never cut out of a longer one.
  NotDigit,
}

/// The hit inside a match at a range of a text, if the match is one.
type HitCheck = fn(&str, Range<usize>) -> Option<Range<usize>>;

struct Detector {
  pattern: &'static str,
  class: Class,
  before: Before,
  /// Words, in their folded form ([`folded`]), one of which must stand
  /// within [`CONTEXT_BYTES`] of the match; none when empty.
  context: &'static [&'static str],
  /// The hit inside the match at `range` of the text, if the match is
  /// one; without a check, every match is a hit.
  hit: Option<HitCheck>,
}

/// How a birth number is named next to it, folded: "RČ", "r. č.",
/// "rodné číslo", "rodného čísla".
const BIRTH_NUMBER_WORDS: &[&str] =
  &["rc", "r. c.", "r.c.", "rodne cislo", "rodneho cisla"];
const PESEL_WORDS: &[&str] = &["pesel"];

const DETECTORS: &[Detector] = &[
  // Private key blocks, with the key that follows the header.
  Detector {
    pattern: r"-----BEGIN[A-Z ]*(?:PRIVATE KEY|SECRET|ENCRYPTED[A-Z ]*KEY)[A-Z ]*-----\s*[A-Za-z0-9+/=]*",
    class: Class::Secret,
    before: Before::Any,
    context: &[],
    hit: None,
  },
  // A URL or connection string with a password: postgres://user:pass@host.
  Detector {
    pattern: r"[A-Za-z][A-Za-z0-9+.-]*://[^\s/:@]+:[^\s/@]{3,}@\S+",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // JSON web tokens.
  Detector {
    pattern: r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // Bearer tokens: the word stays, the token goes.
  Detector {
    pattern: r"(?i)bearer\s+[A-Za-z0-9._~+/-]{16,}=*",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: Some(bearer_token),
  },
  // OpenAI and Anthropic keys (sk-…, sk-proj-…, sk-ant-…).
  Detector {
    pattern: r"sk-[A-Za-z0-9_-]{20,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: Some(random_token),
  },
  // Stripe secret and restricted keys.
  Detector {
    pattern: r"(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // GitHub tokens.
  Detector {
    pattern: r"gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // Slack tokens.
  Detector {
    pattern: r"xox[abeprs]-[A-Za-z0-9-]{10,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // AWS access key ids.
  Detector {
    pattern: r"AKIA[0-9A-Z]{16}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: Some(ends_a_word),
  },
  // Google OAuth access tokens and API keys.
  Detector {
    pattern: r"ya29\.[A-Za-z0-9_-]{20,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  Detector {
    pattern: r"AIza[0-9A-Za-z_-]{35}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: Some(ends_a_word),
  },
  // Hugging Face tokens.
  Detector {
    pattern: r"hf_[A-Za-z0-9]{30,}",
    class: Class::Secret,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: None,
  },
  // IBANs, contiguous or in groups of four: the country's length and the
  // mod-97 check decide.
  Detector {
    pattern: r"[A-Z]{2}[0-9]{2}",
    class: Class::Identifier,
    before: Before::NotAlphanumeric,
    context: &[],
    hit: Some(iban),
  },
  // Payment cards: a run of digit groups, of which a card is one or more
  // whole groups with one separator.
  Detector {
    pattern: r"[0-9]{3,}(?:[ -][0-9]{3,})+|[0-9]{12,}",
    class: Class::Identifier,
    before: Before::NotDigit,
    context: &[],
    hit: Some(payment_card),
  },
  // Birth numbers in their written form, YYMMDD/XXXX.
  Detector {
    pattern: r"[0-9]{6}/[0-9]{3,4}",
    class: Class::Identifier,
    before: Before::NotDigit,
    context: &[],
    hit: Some(birth_number),
  },
  // Birth numbers in any other form, only next to their name.
  Detector {
    pattern: r"[0-9]{6}[- ]?[0-9]{3,4}",
    class: Class::Identifier,
    before: Before::NotDigit,
    context: BIRTH_NUMBER_WORDS,
    hit: Some(birth_number),
  },
  // PESEL, only next to its name.
  Detector {
    pattern: r"[0-9]{11}",
    class: Class::Identifier,
    before: Before::NotDigit,
    context: PESEL_WORDS,
    hit: Some(pesel),
  },
];

struct Engine {
  /// One pass tells which detectors can match at all.
  set: RegexSet,
  patterns: Vec<Regex>,
}

static ENGINE: LazyLock<Engine> = LazyLock::new(|| Engine {
  set: RegexSet::new(DETECTORS.iter().map(|detector| detector.pattern))
    .expect("scrub detectors compile"),
  patterns: DETECTORS
    .iter()
    .map(|detector| Regex::new(detector.pattern).expect("scrub detector compiles"))
    .collect(),
});

fn ends_a_word(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  (!text[range.end..]
    .chars()
    .next()
    .is_some_and(char::is_alphanumeric))
  .then_some(range)
}

/// A generated key mixes digits with both cases; a file named
/// "sk-preklad-smlouvy-2024" does not.
fn random_token(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  let token = &text[range.clone()];
  (token.bytes().any(|byte| byte.is_ascii_digit())
    && token.bytes().any(|byte| byte.is_ascii_lowercase())
    && token.bytes().any(|byte| byte.is_ascii_uppercase()))
  .then_some(range)
}

fn bearer_token(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  let matched = &text[range.clone()];
  let start = matched
    .char_indices()
    .skip("bearer".len())
    .find(|(_, character)| !character.is_whitespace())
    .map(|(index, _)| range.start + index)?;
  let token = &text[start..range.end];
  (token.bytes().any(|byte| byte.is_ascii_digit())
    && token.bytes().any(|byte| byte.is_ascii_alphabetic()))
  .then_some(start..range.end)
}

/// IBAN lengths by country (ISO 13616 registry).
const IBAN_LENGTHS: &[(&str, usize)] = &[
  ("AD", 24),
  ("AE", 23),
  ("AL", 28),
  ("AT", 20),
  ("AZ", 28),
  ("BA", 20),
  ("BE", 16),
  ("BG", 22),
  ("BH", 22),
  ("BR", 29),
  ("BY", 28),
  ("CH", 21),
  ("CR", 22),
  ("CY", 28),
  ("CZ", 24),
  ("DE", 22),
  ("DK", 18),
  ("DO", 28),
  ("EE", 20),
  ("EG", 29),
  ("ES", 24),
  ("FI", 18),
  ("FO", 18),
  ("FR", 27),
  ("GB", 22),
  ("GE", 22),
  ("GI", 23),
  ("GL", 18),
  ("GR", 27),
  ("GT", 28),
  ("HR", 21),
  ("HU", 28),
  ("IE", 22),
  ("IL", 23),
  ("IQ", 23),
  ("IS", 26),
  ("IT", 27),
  ("JO", 30),
  ("KW", 30),
  ("KZ", 20),
  ("LB", 28),
  ("LC", 32),
  ("LI", 21),
  ("LT", 20),
  ("LU", 20),
  ("LV", 21),
  ("LY", 25),
  ("MC", 27),
  ("MD", 24),
  ("ME", 22),
  ("MK", 19),
  ("MR", 27),
  ("MT", 31),
  ("MU", 30),
  ("NL", 18),
  ("NO", 15),
  ("PK", 24),
  ("PL", 28),
  ("PS", 29),
  ("PT", 25),
  ("QA", 29),
  ("RO", 24),
  ("RS", 22),
  ("SA", 24),
  ("SC", 31),
  ("SE", 24),
  ("SI", 19),
  ("SK", 24),
  ("SM", 27),
  ("ST", 25),
  ("SV", 28),
  ("TL", 23),
  ("TN", 24),
  ("TR", 26),
  ("UA", 29),
  ("VA", 22),
  ("VG", 24),
  ("XK", 20),
];

/// ISO 7064 mod-97: the first four characters moved to the end, letters as
/// 10 to 35, must leave 1.
fn iban_checksum(compact: &[u8]) -> bool {
  let (head, body) = compact.split_at(4);
  let mut remainder = 0_u32;
  for &byte in body.iter().chain(head) {
    let shifted = if byte.is_ascii_digit() {
      remainder * 10 + u32::from(byte - b'0')
    } else {
      remainder * 100 + u32::from(byte - b'A') + 10
    };
    remainder = shifted % 97;
  }
  remainder == 1
}

/// The IBAN starting at `range`: exactly its country's length of letters
/// and digits, spaced only between groups of four, then no further letter
/// or digit.
fn iban(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  let country = &text[range.start..range.start + 2];
  let length = IBAN_LENGTHS
    .iter()
    .find_map(|(code, length)| (*code == country).then_some(*length))?;
  let bytes = text.as_bytes();
  let mut compact = Vec::with_capacity(length);
  let mut at = range.start;
  while compact.len() < length {
    let byte = *bytes.get(at)?;
    if byte.is_ascii_uppercase() || byte.is_ascii_digit() {
      compact.push(byte);
    } else if byte != b' ' || !compact.len().is_multiple_of(4) {
      return None;
    }
    at += 1;
  }
  if bytes.get(at).is_some_and(u8::is_ascii_alphanumeric) {
    return None;
  }
  iban_checksum(&compact).then_some(range.start..at)
}

/// Luhn over digits 0 to 9, check digit included.
fn luhn(digits: &[u8]) -> bool {
  digits
    .iter()
    .rev()
    .enumerate()
    .map(|(position, &digit)| {
      let digit = u32::from(digit);
      if position % 2 == 1 {
        let doubled = digit * 2;
        if doubled > 9 { doubled - 9 } else { doubled }
      } else {
        digit
      }
    })
    .sum::<u32>()
    .is_multiple_of(10)
}

/// A card number: an issuer's prefix, that issuer's length, and Luhn.
fn is_payment_card(digits: &[u8]) -> bool {
  let length = digits.len();
  if !(12..=19).contains(&length) || !luhn(digits) {
    return false;
  }
  let prefix = |count: usize| {
    digits[..count]
      .iter()
      .fold(0_u32, |number, &digit| number * 10 + u32::from(digit))
  };
  let (two, three, four, six) = (prefix(2), prefix(3), prefix(4), prefix(6));
  let visa = digits[0] == 4 && matches!(length, 13 | 16 | 19);
  let mastercard =
    ((51..=55).contains(&two) || (2221..=2720).contains(&four)) && length == 16;
  let amex = matches!(two, 34 | 37) && length == 15;
  let discover = (four == 6011 || two == 65 || (644..=649).contains(&three))
    && matches!(length, 16 | 19);
  let diners = (matches!(two, 36 | 38) || (300..=305).contains(&three))
    && matches!(length, 14 | 16);
  let jcb = (3528..=3589).contains(&four) && matches!(length, 16 | 19);
  let unionpay = (622_126..=622_925).contains(&six) || (two == 62 && length >= 16);
  visa || mastercard || amex || discover || diners || jcb || unionpay
}

/// The card among the digit groups at `range`: whole groups only, so no
/// card is cut out of a longer number. One group of 12 to 19 digits, or up
/// to six groups of 3 to 6 digits joined by one kind of separator.
fn payment_card(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  let run = &text[range.clone()];
  let mut groups = Vec::new();
  let mut separators = Vec::new();
  let mut start = 0;
  for (index, byte) in run.bytes().enumerate() {
    if matches!(byte, b' ' | b'-') {
      groups.push(start..index);
      separators.push(byte);
      start = index + 1;
    }
  }
  groups.push(start..run.len());
  for first in 0..groups.len() {
    for last in (first..groups.len().min(first + 6)).rev() {
      let chosen = &groups[first..=last];
      let length: usize = chosen.iter().map(ExactSizeIterator::len).sum();
      if !(12..=19).contains(&length) {
        continue;
      }
      if first != last
        && (chosen.iter().any(|group| !(3..=6).contains(&group.len()))
          || separators[first..last]
            .iter()
            .any(|separator| *separator != separators[first]))
      {
        continue;
      }
      let digits: Vec<u8> = run[chosen[0].start..chosen[chosen.len() - 1].end]
        .bytes()
        .filter(u8::is_ascii_digit)
        .map(|byte| byte - b'0')
        .collect();
      if is_payment_card(&digits) {
        return Some(
          range.start + chosen[0].start..range.start + chosen[chosen.len() - 1].end,
        );
      }
    }
  }
  None
}

const fn is_leap_year(year: u32) -> bool {
  (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

const fn is_valid_date(year: u32, month: u32, day: u32) -> bool {
  let days = match month {
    1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
    4 | 6 | 9 | 11 => 30,
    2 if is_leap_year(year) => 29,
    2 => 28,
    _ => return false,
  };
  day > 0 && day <= days
}

fn number(digits: &[u8]) -> u32 {
  digits
    .iter()
    .fold(0_u32, |number, &digit| number * 10 + u32::from(digit))
}

/// A Czech or Slovak birth number (rodné číslo): nine digits before 1954,
/// ten since, with the month raised by 50 for women (and by 20 or 70 when a
/// day ran out of numbers, since 2004), a real date, and since 1954 a check
/// digit making the number divisible by 11 (0 where the remainder is 10).
fn is_birth_number(digits: &[u8]) -> bool {
  let length = digits.len();
  if !matches!(length, 9 | 10) {
    return false;
  }
  let mut year = 1900 + number(&digits[..2]);
  if length == 9 {
    if year >= 1980 {
      year -= 100;
    }
    if year > 1953 {
      return false;
    }
  } else if year < 1954 {
    year += 100;
  }
  let raw_month = number(&digits[2..4]);
  let offsets: &[u32] = if length == 10 && year >= 2004 {
    &[0, 50, 20, 70]
  } else {
    &[0, 50]
  };
  let Some(month) = offsets.iter().find_map(|offset| {
    raw_month
      .checked_sub(*offset)
      .filter(|month| (1..=12).contains(month))
  }) else {
    return false;
  };
  if !is_valid_date(year, month, number(&digits[4..6])) {
    return false;
  }
  length == 9 || u64::from(number(&digits[..9])) % 11 % 10 == u64::from(digits[9])
}

/// A Polish PESEL: the birth date, its century in the month, and a weighted
/// check digit.
fn is_pesel(digits: &[u8]) -> bool {
  if digits.len() != 11 {
    return false;
  }
  let raw_month = number(&digits[2..4]);
  let (century, month) = match raw_month {
    81..=92 => (1800, raw_month - 80),
    1..=12 => (1900, raw_month),
    21..=32 => (2000, raw_month - 20),
    41..=52 => (2100, raw_month - 40),
    61..=72 => (2200, raw_month - 60),
    _ => return false,
  };
  if !is_valid_date(century + number(&digits[..2]), month, number(&digits[4..6])) {
    return false;
  }
  let sum: u32 = digits[..10]
    .iter()
    .zip([1, 3, 7, 9, 1, 3, 7, 9, 1, 3])
    .map(|(&digit, weight)| u32::from(digit) * weight)
    .sum();
  (10 - sum % 10) % 10 == u32::from(digits[10])
}

fn digits_of(text: &str) -> Vec<u8> {
  text
    .bytes()
    .filter(u8::is_ascii_digit)
    .map(|byte| byte - b'0')
    .collect()
}

fn before_a_non_digit(text: &str, range: &Range<usize>) -> bool {
  !text[range.end..].starts_with(|character: char| character.is_ascii_digit())
}

fn birth_number(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  (before_a_non_digit(text, &range)
    && is_birth_number(&digits_of(&text[range.clone()])))
  .then_some(range)
}

fn pesel(text: &str, range: Range<usize>) -> Option<Range<usize>> {
  (before_a_non_digit(text, &range) && is_pesel(&digits_of(&text[range.clone()])))
    .then_some(range)
}

/// `text` lowercased without its accents, so "RČ", "rč" and "rc" read
/// alike, whether the accent is its own character or not.
fn folded(text: &str) -> String {
  text
    .chars()
    .flat_map(char::to_lowercase)
    .filter(|character| !('\u{300}'..='\u{36f}').contains(character))
    .map(|character| match character {
      'á' | 'ä' => 'a',
      'č' => 'c',
      'ď' => 'd',
      'é' | 'ě' => 'e',
      'í' => 'i',
      'ň' => 'n',
      'ó' | 'ô' => 'o',
      'ř' => 'r',
      'š' => 's',
      'ť' => 't',
      'ú' | 'ů' => 'u',
      'ý' => 'y',
      'ž' => 'z',
      other => other,
    })
    .collect()
}

fn contains_word(text: &str, word: &str) -> bool {
  text.match_indices(word).any(|(index, _)| {
    !text[..index]
      .chars()
      .next_back()
      .is_some_and(char::is_alphanumeric)
      && !text[index + word.len()..]
        .chars()
        .next()
        .is_some_and(char::is_alphanumeric)
  })
}

fn floor_boundary(text: &str, mut index: usize) -> usize {
  while !text.is_char_boundary(index) {
    index -= 1;
  }
  index
}

fn ceil_boundary(text: &str, mut index: usize) -> usize {
  while !text.is_char_boundary(index) {
    index += 1;
  }
  index
}

/// Whether one of `words` stands as a whole word just before or after
/// `range`.
fn has_context(text: &str, range: &Range<usize>, words: &[&str]) -> bool {
  let before = folded(
    &text[floor_boundary(text, range.start.saturating_sub(CONTEXT_BYTES))..range.start],
  );
  let after = folded(
    &text[range.end..ceil_boundary(text, (range.end + CONTEXT_BYTES).min(text.len()))],
  );
  words
    .iter()
    .any(|word| contains_word(&before, word) || contains_word(&after, word))
}

fn starts_cleanly(text: &str, start: usize, before: Before) -> bool {
  let previous = text[..start].chars().next_back();
  match before {
    Before::Any => true,
    Before::NotAlphanumeric => !previous.is_some_and(char::is_alphanumeric),
    Before::NotDigit => !previous.is_some_and(|character| character.is_ascii_digit()),
  }
}

/// Every hit in `text`, in order and without overlaps.
fn hits(text: &str) -> Vec<Range<usize>> {
  let candidates = ENGINE.set.matches(text);
  if !candidates.matched_any() {
    return Vec::new();
  }
  let mut found = Vec::new();
  for index in candidates.iter() {
    let detector = &DETECTORS[index];
    let mut at = 0;
    while let Some(matched) = ENGINE.patterns[index].find_at(text, at) {
      let range = matched.range();
      let hit = (starts_cleanly(text, range.start, detector.before)
        && (detector.context.is_empty()
          || has_context(text, &range, detector.context)))
      .then(|| {
        detector
          .hit
          .map_or(Some(range.clone()), |hit| hit(text, range.clone()))
      })
      .flatten();
      at = match hit {
        Some(hit) => {
          let end = hit.end;
          found.push((detector.class, index, hit));
          end
        }
        None => range.end,
      };
    }
  }
  found.sort_by_key(|(class, index, hit)| (*class, *index, hit.start));
  let mut kept: Vec<Range<usize>> = Vec::new();
  for (_, _, hit) in found {
    if kept
      .iter()
      .all(|other| other.end <= hit.start || hit.end <= other.start)
    {
      kept.push(hit);
    }
  }
  kept.sort_by_key(|hit| hit.start);
  kept
}

/// `text` without control characters, bounded to [`MAX_SCANNED_BYTES`].
fn scanned(text: &str) -> Cow<'_, str> {
  let bounded = &text[..floor_boundary(text, text.len().min(MAX_SCANNED_BYTES))];
  if bounded.chars().any(char::is_control) {
    Cow::Owned(
      bounded
        .chars()
        .filter(|character| !character.is_control())
        .collect(),
    )
  } else {
    Cow::Borrowed(bounded)
  }
}

/// `text` with every hit replaced, again until none is left: what is kept
/// never holds one, and scrubbing it again changes nothing.
fn scrubbed(text: Cow<'_, str>) -> Cow<'_, str> {
  let mut current = text;
  loop {
    let found = hits(&current);
    if found.is_empty() {
      return current;
    }
    let mut next = String::with_capacity(current.len());
    let mut at = 0;
    for hit in found {
      next.push_str(&current[at..hit.start]);
      next.push_str(&PLACEHOLDER);
      at = hit.end;
    }
    next.push_str(&current[at..]);
    current = Cow::Owned(next);
  }
}

/// A window title or document name, scrubbed.
pub fn title(text: &str) -> Cow<'_, str> {
  scrubbed(scanned(text))
}

/// A document path scrubbed name by name: a folder without a hit keeps its
/// exact name, so a rule on the folder still matches.
pub fn document(path: &str) -> Cow<'_, str> {
  let path = scanned(path);
  if hits(&path).is_empty() {
    return path;
  }
  let mut kept = String::with_capacity(path.len());
  let mut rest: &str = &path;
  while !rest.is_empty() {
    let end = rest.find(['/', '\\']).map_or(rest.len(), |index| index + 1);
    let (piece, after) = rest.split_at(end);
    let name = piece.trim_end_matches(['/', '\\']);
    kept.push_str(&scrubbed(Cow::Borrowed(name)));
    kept.push_str(&piece[name.len()..]);
    rest = after;
  }
  Cow::Owned(kept)
}

/// Whether scrubbing would change a title.
pub fn title_has_hit(text: &str) -> bool {
  !hits(&scanned(text)).is_empty()
}

/// Whether scrubbing would change a document path.
pub fn document_has_hit(path: &str) -> bool {
  let path = scanned(path);
  path.split(['/', '\\']).any(|name| !hits(name).is_empty())
}

/// Whether a word learned from titles and documents comes from a hit, or is
/// the placeholder itself. Learned words are lowercase, so an account
/// number is also read in capitals.
pub fn is_scrubbed_word(word: &str) -> bool {
  let placeholder: String = PLACEHOLDER
    .chars()
    .filter(|character| character.is_alphanumeric())
    .collect();
  word == placeholder || title_has_hit(word) || title_has_hit(&word.to_uppercase())
}

/// A kept title in its scrubbed, bounded form.
pub fn kept_title(text: &str) -> Option<String> {
  bounded_metadata(&title(text), MAX_DETAIL_BYTES)
}

/// A kept document path in its scrubbed, bounded form.
pub fn kept_document(path: &str) -> Option<String> {
  bounded_metadata(&document(path), MAX_DETAIL_BYTES)
}

/// Segments kept before the current detectors, scrubbed. Neighbours that
/// scrubbing made the same stretch become one, so what each moment shows
/// is exactly its scrubbed self and no moment is gained or lost.
pub(crate) fn scrubbed_segments(
  segments: Vec<ActivitySegment>,
) -> Vec<ActivitySegment> {
  let mut kept: Vec<ActivitySegment> = Vec::with_capacity(segments.len());
  for mut segment in segments {
    segment.window_title = segment.window_title.as_deref().and_then(kept_title);
    segment.document = segment.document.as_deref().and_then(kept_document);
    if let Some(last) = kept.last_mut()
      && last.continues_into(&segment)
    {
      last.end = segment.end;
      continue;
    }
    kept.push(segment);
  }
  kept
}

#[cfg(test)]
mod tests {
  use chrono::{DateTime, Duration, Utc};

  use super::*;

  // Tokens are built from parts, so no source line reads as a live key.
  fn token(prefix: &str, body: &str) -> String {
    format!("{prefix}{body}")
  }

  /// Every class, as it reaches a title: (title, the value that must go).
  fn positives() -> Vec<(String, String)> {
    let github = token("gh", "p_4mQ9zR2xT7vL1kW8bN3cJ6hY0sD5fG2aE9uI");
    let openai = token("sk-", "proj-Q7mZ2rT9xL4kW1bN8cJ3hY6sD0fG5aE");
    let slack = token("xo", "xb-2048713946-5817203946172-Qm7Zr2Tx9Lk4W1bN");
    let aws = token("AK", "IA4Q7ZJ2MLX9RT3B6W");
    let google = token("AI", "zaSyD4mQ9zR2xT7vL1kW8bN3cJ6hY0sD5fG2a");
    let jwt = token(
      "eyJ",
      "hbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.Qm7Zr2Tx9Lk4W1bN8cJ3",
    );
    vec![
      (format!("Terminál — git push {github}"), github),
      (
        format!("export OPENAI_KEY={openai} - Visual Studio Code"),
        openai,
      ),
      (format!("{slack} | Slack"), slack),
      (format!("aws configure ({aws})"), aws),
      (format!("maps.js?key={google} - Notepad"), google),
      (format!("Authorization: Bearer {jwt}"), jwt),
      (
        "psql postgres://spravce:Tajne-Heslo-77@db.kancelar.local/spisy".into(),
        "Tajne-Heslo-77".into(),
      ),
      (
        "id_rsa: -----BEGIN OPENSSH PRIVATE KEY-----b3BlbnNzaC1rZXktdjE".into(),
        "b3BlbnNzaC1rZXktdjE".into(),
      ),
      (
        "Platba IBAN CZ65 0800 0000 1920 0014 5399 – podklady".into(),
        "1920 0014 5399".into(),
      ),
      (
        "Výpis_SK3112000000198742637541.pdf".into(),
        "198742637541".into(),
      ),
      (
        "Przelew PL61109010140000071219812874 — Outlook".into(),
        "109010140000071219812874".into(),
      ),
      (
        "GB82 WEST 1234 5698 7654 32 statement".into(),
        "5698 7654".into(),
      ),
      (
        "Card 4000 0000 0000 0002 declined".into(),
        "0000 0002".into(),
      ),
      (
        "Úhrada kartou 5500-0000-0000-0004".into(),
        "0000-0004".into(),
      ),
      ("Amex 3782 822463 10005 receipt".into(), "822463".into()),
      ("RČ 855210/1239 – podklady".into(), "855210/1239".into()),
      ("Plná moc 905101/4566.docx".into(), "905101/4566".into()),
      ("Plna_moc_rc_855210-1239.docx".into(), "855210-1239".into()),
      ("Rodné číslo: 8552101239".into(), "8552101239".into()),
      (
        "rodného čísla 905101 4566 ověření".into(),
        "905101 4566".into(),
      ),
      // An accent written as its own character, as some file names keep it.
      ("Žádost rc\u{30c} 8552101239".into(), "8552101239".into()),
      (
        "Wniosek PESEL 92031507658 — Word".into(),
        "92031507658".into(),
      ),
      ("02210703843 (pesel) wezwanie".into(), "02210703843".into()),
    ]
  }

  /// What a lawyer's titles name a matter by, which must stay.
  const NEGATIVES: &[&str] = &[
    "15 C 123/2024 - rozsudek.pdf",
    "Spis 2024-017 Dvořáková v. Kovotes",
    "29 Cdo 4567/2023 – dovolání",
    "8Cdo/123/2023",
    "I C 1234/24 Sąd Rejonowy",
    "IČO 47115289, DIČ CZ47115289",
    "DIČ: CZ8552101239",
    "Smlouva o dílo 15.03.2024",
    "Faktura 2024-03-15 č. 20240315",
    "Hovor +420 603 123 456",
    "zuzana.dvorakova@kancelar.cz - Outlook",
    "sk-preklad-smlouvy-final-verze.docx",
    "risk-assessment-checklist-final-2024.xlsx",
    "Faktura 8552101239",
    "Platba CZ65 0800 0000 1920 0014 5398",
    "Card 4000 0000 0000 0003",
    "Objednávka 40000000000000020001",
    "RČ 855210/1230",
    "Pesel 92031507659",
    "Order 12345678901234567890",
    "ISO9001 certifikát",
    "Bearer token documentation",
    "https://portal.justice.cz/Justice2/Uvod/uvod.aspx",
    "Výroční zpráva (2024) [Compatibility Mode]",
  ];

  #[test]
  fn credentials_and_account_numbers_leave_titles() {
    for (title, secret) in positives() {
      let scrubbed = super::title(&title);
      assert!(
        title.contains(&secret),
        "the fixture holds its value: {title}"
      );
      assert!(!scrubbed.contains(&secret), "{title} -> {scrubbed}");
      assert!(
        scrubbed.contains(PLACEHOLDER.as_str()),
        "{title} -> {scrubbed}"
      );
      assert!(title_has_hit(&title), "{title}");
    }
    // The words around a hit stay.
    assert_eq!(
      super::title("Platba IBAN CZ65 0800 0000 1920 0014 5399 – podklady"),
      "Platba IBAN [redacted] – podklady"
    );
    assert_eq!(
      super::title("Authorization: Bearer x7Kd9mQ2rT5vL8wZ3nB6"),
      "Authorization: Bearer [redacted]"
    );
  }

  #[test]
  fn names_case_references_dates_and_company_numbers_stay() {
    for title in NEGATIVES {
      assert_eq!(super::title(title), *title, "{title}");
      assert!(!title_has_hit(title), "{title}");
    }
  }

  #[test]
  fn validators_accept_only_real_numbers() {
    // Since 1954, women's months raised by 50, and the 2004 extension.
    assert!(is_birth_number(&digits_of("8552101239")));
    assert!(is_birth_number(&digits_of("9051014566")));
    // Before 1954: nine digits and a real date, no check digit.
    assert!(is_birth_number(&digits_of("530115123")));
    assert!(!is_birth_number(&digits_of("540115123")));
    // A remainder of ten takes the check digit 0.
    let front = (0..1000)
      .map(|serial| format!("850101{serial:03}"))
      .find(|front| front.parse::<u64>().unwrap() % 11 == 10)
      .unwrap();
    assert!(is_birth_number(&digits_of(&format!("{front}0"))));
    assert!(!is_birth_number(&digits_of(&format!("{front}1"))));
    // Months raised by 20 only since 2004.
    let raised = |year: &str| {
      let front = format!("{year}2201123");
      let check = front.parse::<u64>().unwrap() % 11 % 10;
      format!("{front}{check}")
    };
    assert!(is_birth_number(&digits_of(&raised("05"))));
    assert!(!is_birth_number(&digits_of(&raised("85"))));
    // No such dates.
    assert!(!is_birth_number(&digits_of("8502301239")));
    assert!(!is_birth_number(&digits_of("8513011230")));
    assert!(is_pesel(&digits_of("92031507658")));
    assert!(is_pesel(&digits_of("02210703843")));
    assert!(!is_pesel(&digits_of("92131507658")));
    assert!(luhn(&digits_of("4000000000000002")));
    assert!(!luhn(&digits_of("4000000000000003")));
    // A Luhn-valid number without an issuer's prefix is no card.
    assert!(luhn(&digits_of("9000000000000001")));
    assert!(!is_payment_card(&digits_of("9000000000000001")));
    assert!(iban_checksum(b"CZ6508000000192000145399"));
    assert!(!iban_checksum(b"CZ6508000000192000145398"));
  }

  #[test]
  fn document_paths_keep_folders_without_a_hit() {
    let path =
      "/Users/zuzana/Spisy/2024-017 Dvořáková/Platba CZ6508000000192000145399.pdf";
    assert_eq!(
      super::document(path),
      "/Users/zuzana/Spisy/2024-017 Dvořáková/Platba [redacted].pdf"
    );
    assert!(document_has_hit(path));
    let windows = r"C:\Spisy\RČ 8552101239\Plná moc.docx";
    assert_eq!(
      super::document(windows),
      r"C:\Spisy\RČ [redacted]\Plná moc.docx"
    );
    for clean in [
      "/Users/zuzana/Spisy/15 C 123-2024/rozsudek.pdf",
      r"C:\Spisy\2024-017\Smlouva o dílo.docx",
    ] {
      assert_eq!(super::document(clean), clean);
      assert!(!document_has_hit(clean));
    }
  }

  /// A seeded generator, so every run checks the same titles.
  struct SplitMix(u64);

  impl SplitMix {
    fn next(&mut self) -> u64 {
      self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
      let mut value = self.0;
      value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
      value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
      value ^ (value >> 31)
    }

    fn below(&mut self, bound: usize) -> usize {
      usize::try_from(self.next() % u64::try_from(bound).unwrap()).unwrap()
    }
  }

  const SEPARATORS: &[&str] = &[" ", " - ", " — ", "_", "/", ": ", ", ", "", "\u{7}"];

  fn generated(random: &mut SplitMix) -> String {
    let positives = positives();
    let mut title = String::new();
    for _ in 0..1 + random.below(5) {
      title.push_str(SEPARATORS[random.below(SEPARATORS.len())]);
      if random.below(2) == 0 {
        title.push_str(&positives[random.below(positives.len())].0);
      } else {
        title.push_str(NEGATIVES[random.below(NEGATIVES.len())]);
      }
    }
    title
  }

  #[test]
  fn scrubbing_is_a_fixed_point_and_leaves_nothing_to_find() {
    let mut random = SplitMix(0x5c2b);
    let mut reached = 0;
    for _ in 0..4000 {
      let title = generated(&mut random);
      let once = super::title(&title).into_owned();
      reached += usize::from(once.contains(PLACEHOLDER.as_str()));
      assert_eq!(super::title(&once), once, "{title:?}");
      assert!(!title_has_hit(&once), "{title:?} -> {once:?}");
      assert!(!once.chars().any(char::is_control), "{title:?}");
      let document = super::document(&title).into_owned();
      assert_eq!(super::document(&document), document, "{title:?}");
      assert!(!document_has_hit(&document), "{title:?} -> {document:?}");
    }
    assert!(
      reached > 1000,
      "the generator reaches the detectors: {reached}"
    );
  }

  #[test]
  fn a_hit_beside_the_cap_is_never_kept_in_part() {
    for (title, secret) in positives() {
      for padding in [400, 480, MAX_DETAIL_BYTES - 6, MAX_DETAIL_BYTES - 2] {
        let title = format!("{} {title}", "ž".repeat(padding / 2));
        let kept = kept_title(&title).unwrap();
        assert!(kept.len() <= MAX_DETAIL_BYTES);
        // No start of the value that the cap could have left behind.
        let head: String = secret.chars().take(6).collect();
        assert!(!kept.contains(&head), "{secret} at {padding}: {kept}");
      }
    }
  }

  fn at(seconds: i64) -> DateTime<Utc> {
    DateTime::<Utc>::UNIX_EPOCH + Duration::seconds(1_790_000_000 + seconds)
  }

  fn segment(
    title: Option<String>,
    matter: Option<&str>,
    start: i64,
    end: i64,
  ) -> ActivitySegment {
    ActivitySegment {
      app_identifier: "com.microsoft.Outlook".into(),
      app_name: "Outlook".into(),
      window_title: title,
      document: None,
      matter_id: matter.map(Into::into),
      call: false,
      start: at(start),
      end: at(end),
    }
  }

  fn covering(
    segments: &[ActivitySegment],
    instant: DateTime<Utc>,
  ) -> Option<&ActivitySegment> {
    segments
      .iter()
      .find(|segment| segment.start <= instant && instant < segment.end)
  }

  #[test]
  fn scrubbing_kept_segments_keeps_every_moment() {
    let mut random = SplitMix(0x7a11);
    let mut merged = 0;
    for _ in 0..400 {
      let mut segments = Vec::new();
      let mut clock = 0;
      for _ in 0..1 + random.below(12) {
        // Neighbours touch or leave a gap.
        clock += i64::try_from(random.below(2) * random.below(90)).unwrap();
        let length = 1 + i64::try_from(random.below(600)).unwrap();
        let title = match random.below(4) {
          0 => None,
          1 => Some(NEGATIVES[random.below(3)].to_string()),
          // Different before scrubbing, the same after it.
          _ => Some(format!(
            "Platba {} – podklady",
            [
              "CZ65 0800 0000 1920 0014 5399",
              "SK3112000000198742637541",
              "4000 0000 0000 0002",
            ][random.below(3)]
          )),
        };
        let matter = ["matter-a", "matter-b"].get(random.below(3)).copied();
        segments.push(segment(title, matter, clock, clock + length));
        clock += length;
      }
      let scrubbed = scrubbed_segments(segments.clone());
      merged += segments.len() - scrubbed.len();
      assert_eq!(scrubbed_segments(scrubbed.clone()), scrubbed);
      let instants = segments
        .iter()
        .flat_map(|segment| {
          [
            segment.start,
            segment.end,
            segment.end - Duration::milliseconds(1),
          ]
        })
        .chain([at(-1), at(clock + 1)]);
      for instant in instants {
        let before = covering(&segments, instant);
        let after = covering(&scrubbed, instant);
        assert_eq!(before.is_some(), after.is_some(), "{instant}");
        if let (Some(before), Some(after)) = (before, after) {
          assert_eq!(
            after.window_title,
            before.window_title.as_deref().and_then(kept_title)
          );
          assert_eq!(after.matter_id, before.matter_id);
          assert_eq!(after.app_identifier, before.app_identifier);
        }
      }
      let total = |segments: &[ActivitySegment]| {
        segments
          .iter()
          .map(|segment| segment.end - segment.start)
          .sum::<Duration>()
      };
      assert_eq!(total(&scrubbed), total(&segments));
    }
    assert!(merged > 0, "some neighbours became one stretch");
  }

  #[test]
  #[ignore = "measures the release build: cargo test --release scrub_cost -- --ignored"]
  fn scrub_cost() {
    // An ordinary title with references and two hits, and one made of
    // nothing but hits.
    let ordinary = format!(
      "{} Platba CZ65 0800 0000 1920 0014 5399, RČ 855210/1239 - Outlook",
      "Re: Smlouva o dílo 15 C 123/2024 Dvořáková ".repeat(12)
    );
    let dense =
      "RČ 855210/1239, CZ6508000000192000145399, 4000 0000 0000 0002; ".repeat(9);
    for repeated in [ordinary, dense] {
      let title =
        &repeated[ceil_boundary(&repeated, repeated.len() - MAX_DETAIL_BYTES)..];
      let rounds = 20_000;
      let started = std::time::Instant::now();
      for _ in 0..rounds {
        std::hint::black_box(super::title(std::hint::black_box(title)));
      }
      let each = started.elapsed() / rounds;
      assert!(
        each < std::time::Duration::from_micros(50),
        "{each:?} per {}-byte title",
        title.len()
      );
    }
  }
}
