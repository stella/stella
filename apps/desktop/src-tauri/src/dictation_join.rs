//! How a dictation joins the text right before where it goes, as if typed
//! there: a space where a word meets a word, none before a comma or after an
//! opening bracket, and a capital only where a sentence starts. Mid-sentence
//! the first word loses the capital a speech model gives every transcript,
//! unless it is a custom word or written in capitals, or the language is
//! German, where nouns keep theirs. A mark the text before already ends with
//! is not written twice, and a comma or a full stop goes right after the
//! word before it, so the spaces after that word are taken back.
//!
//! The twin of `joinDictation` in `@stll/transcript/join`: both pass the
//! cases in `packages/transcript/src/join.fixtures.json`. Pure: no field is
//! read, only the text dictation typed itself.

#![cfg_attr(
  not(dictation),
  allow(
    dead_code,
    reason = "only builds with the speech engine type dictations"
  )
)]

use crate::dictation_spelling::{combining, fold};

/// Marks that end a sentence, the Arabic and full-width ones among them.
const SENTENCE_ENDS: &[char] = &['.', '!', '?', '…', '؟', '。', '！', '？'];
/// Quotes and brackets that close what precedes them.
const CLOSING: &[char] = &[')', ']', '}', '»', '”', '“', '’', '\'', '"'];
/// Quotes and brackets that open what follows them.
const OPENING: &[char] = &['(', '[', '{', '«', '„', '‚', '¿', '¡', '/'];
/// Quotes that open or close depending on what stands before them.
const EITHER_QUOTE: &[char] = &['"', '\'', '“', '‘'];
/// Marks that attach to the word before them: no space goes before one.
const ATTACHING: &[char] = &[
  '.', ',', ';', ':', '!', '?', '…', ')', ']', '}', '»', '%', '،', '؛', '؟',
];
/// Marks that are not written twice in a row across the join.
const DOUBLED: &[char] = &['.', ',', ';', ':', '!', '?', '،', '؛', '؟'];

/// What to type: `erase` spaces taken back from the end of the text before
/// first, then `text`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Joined {
  pub erase: usize,
  pub text: String,
}

/// `text` as it joins `before`. `names` keep their capital as a first word,
/// as "Nováka" of "Novák"; `language` is the one spoken.
pub fn join(before: &str, text: &str, names: &[String], language: &str) -> Joined {
  let mut body = text.trim_start();
  let spaces = trailing_spaces(before);
  let prior = &before[..before.len() - spaces];
  let last = prior.chars().next_back();
  let mut leading = body.chars();
  let (first, second) = (leading.next(), leading.next());
  if let (Some(last), Some(first)) = (last, first)
    && first == last
    && second != Some(last)
    && DOUBLED.contains(&last)
  {
    body = body[first.len_utf8()..].trim_start();
  }
  if body.is_empty() {
    return Joined {
      erase: 0,
      text: String::new(),
    };
  }
  let attaches = body
    .chars()
    .next()
    .is_some_and(|first| ATTACHING.contains(&first));
  let erase = if attaches && !prior.is_empty() && !prior.ends_with('\n') {
    spaces
  } else {
    0
  };
  let kept = &before[..before.len() - erase];
  let leading = body
    .chars()
    .take_while(|character| !character.is_alphabetic())
    .collect::<String>();
  let body = if starts_sentence(&format!("{kept}{leading}")) {
    capitalize_first(body)
  } else if language.to_lowercase().starts_with("de") {
    body.to_string()
  } else {
    lowercase_first_word(body, names)
  };
  let text = if needs_space_before(kept, &body) {
    format!(" {body}")
  } else {
    body
  };
  Joined { erase, text }
}

/// How many spaces and tabs `text` ends with, in bytes, one each.
fn trailing_spaces(text: &str) -> usize {
  text.len() - text.trim_end_matches([' ', '\t']).len()
}

/// Whether text typed after `before` starts a sentence: at the start, after
/// a line break or a sentence's end.
fn starts_sentence(before: &str) -> bool {
  let after_break = before
    .rfind('\n')
    .is_some_and(|at| before[at + 1..].chars().all(char::is_whitespace));
  if after_break {
    return true;
  }
  let characters = before.trim_end().chars().collect::<Vec<_>>();
  let mut index = characters.len();
  while index > 0 && CLOSING.contains(&characters[index - 1]) {
    index -= 1;
  }
  index == 0 || SENTENCE_ENDS.contains(&characters[index - 1])
}

fn needs_space_before(before: &str, text: &str) -> bool {
  let mut characters = before.chars().rev();
  let Some(last) = characters.next() else {
    return false;
  };
  if last.is_whitespace()
    || text
      .chars()
      .next()
      .is_some_and(|first| ATTACHING.contains(&first))
    || OPENING.contains(&last)
  {
    return false;
  }
  // A quote right after a space or at the start opens a quotation.
  if EITHER_QUOTE.contains(&last) {
    return characters
      .next()
      .is_some_and(|prior| !prior.is_whitespace());
  }
  true
}

/// Where the first word starts: after what precedes its first letter.
fn first_letter_at(text: &str) -> Option<usize> {
  text
    .char_indices()
    .find(|(_, character)| character.is_alphabetic())
    .map(|(at, _)| at)
}

/// The first word with a capital, unless it has one inside, as "iPhone".
fn capitalize_first(text: &str) -> String {
  let Some(at) = first_letter_at(text) else {
    return text.to_string();
  };
  let word = text[at..]
    .chars()
    .take_while(|character| character.is_alphabetic())
    .collect::<String>();
  if word != word.to_lowercase() {
    return text.to_string();
  }
  with_first_letter(text, at, char::to_uppercase)
}

/// The first word in lower case when only its first letter is a capital
/// and it is no name; "I" and its contractions stay.
fn lowercase_first_word(text: &str, names: &[String]) -> String {
  let Some(at) = first_letter_at(text) else {
    return text.to_string();
  };
  let word = text[at..]
    .char_indices()
    .take_while(|(offset, character)| {
      *offset == 0
        || character.is_alphabetic()
        || combining(*character)
        || matches!(character, '\'' | '’' | '-')
    })
    .map(|(_, character)| character)
    .collect::<String>();
  let rest = word
    .chars()
    .next()
    .map_or("", |first| &word[first.len_utf8()..]);
  let pronoun = word == "I" || word.starts_with("I'") || word.starts_with("I’");
  if !starts_upper(&word)
    || rest != rest.to_lowercase()
    || pronoun
    || is_name(&word, names)
  {
    return text.to_string();
  }
  with_first_letter(text, at, char::to_lowercase)
}

fn with_first_letter<I: Iterator<Item = char>>(
  text: &str,
  at: usize,
  change: fn(char) -> I,
) -> String {
  let mut characters = text[at..].chars();
  let Some(letter) = characters.next() else {
    return text.to_string();
  };
  let mut out = String::with_capacity(text.len());
  out.push_str(&text[..at]);
  out.extend(change(letter));
  out.push_str(characters.as_str());
  out
}

/// Whether a word is one of the names, or a name with a case ending, as
/// "Nováka" of "Novák".
fn is_name(word: &str, names: &[String]) -> bool {
  let folded = fold(word);
  names.iter().any(|name| {
    let name = name.trim();
    let head = fold(name.split_whitespace().next().unwrap_or_default());
    !head.is_empty() && folded.starts_with(&head) && starts_upper(name)
  })
}

fn starts_upper(word: &str) -> bool {
  word.chars().next().is_some_and(char::is_uppercase)
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Cases shared with `joinDictation` in `@stll/transcript/join`.
  #[derive(serde::Deserialize)]
  struct Case {
    name: String,
    before: String,
    text: String,
    #[serde(default)]
    names: Vec<String>,
    #[serde(default = "czech")]
    locale: String,
    expected: Expected,
  }

  #[derive(serde::Deserialize)]
  struct Expected {
    erase: usize,
    text: String,
  }

  fn czech() -> String {
    "cs".to_string()
  }

  #[test]
  fn the_shared_cases_join_as_in_the_transcript_package() {
    let cases: Vec<Case> = serde_json::from_str(include_str!(
      "../../../../packages/transcript/src/join.fixtures.json"
    ))
    .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
      assert_eq!(
        join(&case.before, &case.text, &case.names, &case.locale),
        Joined {
          erase: case.expected.erase,
          text: case.expected.text,
        },
        "{}",
        case.name
      );
    }
  }

  const WORDS: &[&str] = &[
    "smlouva", "Smlouva", "dílo", "Novák", "NDA", "iPhone", "I'll", "čtvrtek",
  ];
  const MARKS: &[&str] = &["", ".", ",", "?", "!", ";", "…", "(", "„"];
  const GAPS: &[&str] = &["", " ", "  ", "\n", " \n "];

  /// Every passage of up to three pieces over the words, marks and gaps.
  fn passages() -> Vec<String> {
    let pieces = WORDS
      .iter()
      .flat_map(|word| {
        MARKS.iter().flat_map(move |mark| {
          GAPS
            .iter()
            .map(move |gap| format!("{mark}{word}{mark}{gap}"))
        })
      })
      .step_by(7)
      .collect::<Vec<_>>();
    let mut passages = vec![String::new()];
    for first in &pieces {
      passages.push(first.clone());
      for second in pieces.iter().step_by(11) {
        passages.push(format!("{first}{second}"));
      }
    }
    passages
  }

  fn letters(text: &str) -> String {
    text
      .chars()
      .filter(|character| character.is_alphabetic())
      .flat_map(char::to_lowercase)
      .collect()
  }

  #[test]
  fn a_join_keeps_every_letter_erases_only_spaces_and_is_a_fixed_point() {
    let names = ["Novák".to_string()];
    let passages = passages();
    for before in passages.iter().step_by(3) {
      for text in passages.iter().step_by(5) {
        for language in ["cs", "de"] {
          let once = join(before, text, &names, language);
          assert_eq!(letters(&once.text), letters(text), "{before:?} {text:?}");
          let erased = &before[before.len() - once.erase..];
          assert!(
            erased
              .chars()
              .all(|character| matches!(character, ' ' | '\t')),
            "{before:?} {text:?}"
          );
          let kept = &before[..before.len() - once.erase];
          assert_eq!(
            join(kept, &once.text, &names, language),
            Joined {
              erase: 0,
              text: once.text.clone(),
            },
            "{before:?} {text:?}"
          );
        }
      }
    }
  }

  #[test]
  fn after_a_sentence_end_the_next_word_starts_with_a_capital() {
    for before in passages().iter().step_by(13) {
      for end in [".", "!", "?", "…", "؟"] {
        for gap in GAPS {
          for word in ["smlouva", "dílo", "čtvrtek"] {
            let joined = join(&format!("{before}{end}{gap}"), word, &[], "cs");
            let first = joined.text.trim_start().chars().next();
            assert_eq!(
              first,
              word
                .chars()
                .next()
                .and_then(|letter| letter.to_uppercase().next()),
              "{before:?}{end}{gap:?} {word}"
            );
          }
        }
      }
    }
  }
}
