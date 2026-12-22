//! Reads the text in a picture with the recognition macOS and Windows ship.
//! The picture never leaves the computer.
//!
//! Recognition blocks: call it off the main thread.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as system;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use windows as system;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod system {
  pub(crate) fn read(_: &[u8], _: &str) -> Result<crate::ImageText, String> {
    Err("this system has no text recognition".to_string())
  }
}

/// What one picture says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageText {
  /// One line per line of the picture; empty when it holds no text.
  pub text: String,
  /// Whether the system can read the language asked for. When it cannot, the
  /// text was read with the languages it has and may lack accents.
  pub language: LanguageSupport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LanguageSupport {
  Available,
  /// This macOS reads the language's letters but not all its accents, and has
  /// nothing to add for it.
  Approximate,
  /// Windows has a separate pack per language, and this one is not installed.
  PackMissing,
}

/// Reads an encoded image (PNG), expecting `language` (a BCP 47 tag) first.
pub fn read_image_text(image: &[u8], language: &str) -> Result<ImageText, String> {
  let ImageText {
    text,
    language: support,
  } = system::read(image, language)?;
  Ok(ImageText {
    text: if is_czech_or_slovak(&text, language) {
      join_carons(&text)
    } else {
      text
    },
    language: support,
  })
}

/// Letters of Czech and Slovak that French, Italian and English lack: there an
/// apostrophe after `l`, `d` or `t` is a real one.
const CZECH_OR_SLOVAK: &str = "řěůčšžýňľĺŕťďŘĚŮČŠŽÝŇĽĹŔŤĎ";
/// Accents they share with a few other languages, so they count only when the
/// app itself is in Czech or Slovak.
const SHARED_ACCENTS: &str = "áíúäôÁÍÚÄÔ";

fn is_czech_or_slovak(text: &str, language: &str) -> bool {
  let expected = matches!(language.split('-').next(), Some("cs" | "sk"));
  text.contains(|letter| {
    CZECH_OR_SLOVAK.contains(letter) || (expected && SHARED_ACCENTS.contains(letter))
  })
}

const ENGLISH_ENDINGS: [&str; 5] = ["s", "ll", "d", "re", "ve"];

/// `ľ`, `ď` and `ť` carry a caron drawn like an apostrophe, and recognition
/// often returns it as one: `podl'a` for `podľa`.
fn join_carons(text: &str) -> String {
  let is_apostrophe = |letter: char| matches!(letter, '\'' | '’' | '‘');
  let mut joined = String::with_capacity(text.len());
  let mut letters = text.chars().peekable();
  // Inside `'…'`, where an apostrophe that ends a word closes the quotation.
  let mut quoted = false;
  while let Some(letter) = letters.next() {
    let with_caron = match letter {
      'l' | 'ľ' => 'ľ',
      'L' | 'Ľ' => 'Ľ',
      'd' | 'ď' => 'ď',
      't' | 'ť' => 'ť',
      _ => {
        if is_apostrophe(letter) {
          quoted = !joined.ends_with(char::is_alphanumeric);
        }
        joined.push(letter);
        continue;
      }
    };
    let Some(apostrophe) = letters.next_if(|next| is_apostrophe(*next)) else {
      joined.push(letter);
      continue;
    };
    // Names and English endings keep theirs: `d'Artagnan`, `Lloyd's`, `it'll`.
    let rest: String = letters
      .clone()
      .take_while(|next| next.is_alphabetic())
      .collect();
    let closes_quotation = quoted && rest.is_empty();
    if closes_quotation
      || rest.starts_with(char::is_uppercase)
      || ENGLISH_ENDINGS.contains(&rest.as_str())
    {
      joined.push(letter);
      joined.push(apostrophe);
    } else {
      joined.push(with_caron);
    }
    quoted &= !closes_quotation;
  }
  joined
}

#[cfg(test)]
mod tests {
  use super::{is_czech_or_slovak, join_carons};

  #[test]
  fn a_detached_caron_joins_its_letter() {
    assert_eq!(
      join_carons("podl'a zákona, žrat' kôru, d'atl'ov učeň, žluť'oučký"),
      "podľa zákona, žrať kôru, ďatľov učeň, žluťoučký"
    );
  }

  #[test]
  fn names_and_english_words_keep_their_apostrophe() {
    for text in [
      "Dům pana d'Artagnana",
      "pojistka Lloyd's",
      "Lloyd's, Londýn",
      "Článek 1: don't agree, it'll, that'd, what're",
      "Článek 'text', příloha ‘detail’",
    ] {
      assert_eq!(join_carons(text), text);
    }
  }

  #[test]
  fn only_czech_and_slovak_text_is_repaired() {
    for (text, language, expected) in [
      ("Zmluva uzavretá podl'a zakona", "sk", true),
      ("Zmluva uzavretá podl'a zakona", "en", false),
      ("Smlouva dle občanského zákoníku", "en", true),
      ("The cat's owner didn't object", "cs", false),
      ("l'homme d'affaires, c'est à dire", "sk", false),
    ] {
      assert_eq!(is_czech_or_slovak(text, language), expected, "{text}");
    }
  }
}
