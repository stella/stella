//! Which language a dictation is in. "Automatic" means the languages this
//! user works in on this computer (preferred languages and keyboard input
//! languages), narrowed to the ones the speech model lists; or the user picks
//! one. A chosen language, or the only inferred one, becomes the language
//! hint, which the worker passes only when the loaded model lists it. With
//! several inferred languages there is no hint: one language forced on a
//! dictation that mixes them (Czech with English terms) makes the model spell
//! the other language's words the forced language's way, while without a hint
//! it recognizes each as spoken. Cleanup always learns every language the
//! speaker uses.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine use these")
)]

use serde::Serialize;
use tauri::AppHandle;

/// The languages the pinned speech model lists in its `general.languages`
/// metadata. The model file is pinned by digest, so this list cannot drift
/// from it; the worker still checks each hint against the loaded model.
pub const MODEL_LANGUAGES: &[&str] = &[
  "en", "de", "fr", "es", "it", "pt", "ru", "uk", "hr", "sl", "lv", "lt", "et", "fi",
  "sv", "da", "nl", "pl", "cs", "sk", "hu", "ro", "bg", "el", "mt",
];

const AUTOMATIC: &str = "auto";
const ENGLISH: &str = "en";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Choice {
  Automatic,
  Language(&'static str),
}

impl Choice {
  /// The stored preference; anything unknown reads as automatic.
  pub fn parse(stored: Option<&str>) -> Self {
    stored
      .and_then(|value| {
        MODEL_LANGUAGES
          .iter()
          .copied()
          .find(|language| *language == value)
      })
      .map_or(Self::Automatic, Self::Language)
  }

  pub const fn stored(&self) -> &'static str {
    match *self {
      Self::Automatic => AUTOMATIC,
      Self::Language(language) => language,
    }
  }
}

/// The primary language of each tag the model lists, once each: languages
/// other than English first, in the order found, then English. English is
/// the default display language of many computers whose user speaks
/// something else, so it never outranks a language chosen on purpose.
pub fn infer(tags: impl IntoIterator<Item = String>) -> Vec<&'static str> {
  let mut found = Vec::new();
  for tag in tags {
    let primary = tag
      .split(['-', '_'])
      .next()
      .unwrap_or_default()
      .to_ascii_lowercase();
    if let Some(language) = MODEL_LANGUAGES
      .iter()
      .find(|language| **language == primary)
      && !found.contains(language)
    {
      found.push(*language);
    }
  }
  found.sort_by_key(|language| *language == ENGLISH);
  found
}

/// The language hint for one run: the chosen language, or with automatic
/// the only inferred language. Several inferred languages give none, so the
/// model recognizes each word in the language it was spoken in; the pinned
/// local model has no language prompt and always does. Never a language
/// outside the inferred set.
pub fn hint(choice: &Choice, inferred: &[&'static str]) -> Option<&'static str> {
  match choice {
    Choice::Language(language) => Some(*language),
    Choice::Automatic => match inferred {
      [only] => Some(*only),
      [] | [_, _, ..] => None,
    },
  }
}

/// The languages the speaker uses, for cleanup.
pub fn speaker_languages(
  choice: &Choice,
  inferred: &[&'static str],
) -> Vec<&'static str> {
  match choice {
    Choice::Language(language) => vec![*language],
    Choice::Automatic => inferred.to_vec(),
  }
}

/// Maps a lowercase token (ISO 639-1, ISO 639-2/B, ISO 639-2/T, ISO 639-3,
/// or English language name) to a canonical lowercase ISO 639-1 code.
fn canonical_code(token: &str) -> Option<&'static str> {
  Some(match token {
    "en" | "eng" | "english" => "en",
    "de" | "deu" | "ger" | "german" => "de",
    "fr" | "fra" | "fre" | "french" => "fr",
    "es" | "spa" | "spanish" => "es",
    "it" | "ita" | "italian" => "it",
    "pt" | "por" | "portuguese" => "pt",
    "ru" | "rus" | "russian" => "ru",
    "uk" | "ukr" | "ukrainian" => "uk",
    "hr" | "hrv" | "croatian" => "hr",
    "sl" | "slv" | "slovenian" | "slovene" => "sl",
    "lv" | "lav" | "latvian" => "lv",
    "lt" | "lit" | "lithuanian" => "lt",
    "et" | "est" | "estonian" => "et",
    "fi" | "fin" | "finnish" => "fi",
    "sv" | "swe" | "swedish" => "sv",
    "da" | "dan" | "danish" => "da",
    "nl" | "nld" | "dut" | "dutch" => "nl",
    "pl" | "pol" | "polish" => "pl",
    "cs" | "ces" | "cze" | "czech" => "cs",
    "sk" | "slk" | "slo" | "slovak" => "sk",
    "hu" | "hun" | "hungarian" => "hu",
    "ro" | "ron" | "rum" | "romanian" => "ro",
    "bg" | "bul" | "bulgarian" => "bg",
    "el" | "ell" | "gre" | "greek" => "el",
    "mt" | "mlt" | "maltese" => "mt",
    // Non-local-model languages that cloud models may report.
    "ar" | "ara" | "arabic" => "ar",
    "zh" | "zho" | "chi" | "cmn" | "chinese" | "mandarin" => "zh",
    "ja" | "jpn" | "japanese" => "ja",
    "ko" | "kor" | "korean" => "ko",
    "hi" | "hin" | "hindi" => "hi",
    "tr" | "tur" | "turkish" => "tr",
    "vi" | "vie" | "vietnamese" => "vi",
    "th" | "tha" | "thai" => "th",
    "he" | "iw" | "heb" | "hebrew" => "he",
    "id" | "in" | "ind" | "indonesian" => "id",
    "no" | "nb" | "nn" | "nor" | "nob" | "nno" | "norwegian" | "norwegian bokmal"
    | "norwegian nynorsk" => "no",
    "ca" | "cat" | "catalan" => "ca",
    "sr" | "srp" | "serbian" => "sr",
    "be" | "bel" | "belarusian" => "be",
    "mk" | "mkd" | "mac" | "macedonian" => "mk",
    "bs" | "bos" | "bosnian" => "bs",
    "sq" | "sqi" | "alb" | "albanian" => "sq",
    "is" | "isl" | "ice" | "icelandic" => "is",
    "ga" | "gle" | "irish" => "ga",
    "cy" | "cym" | "wel" | "welsh" => "cy",
    "eu" | "eus" | "baq" | "basque" => "eu",
    "gl" | "glg" | "galician" => "gl",
    "af" | "afr" | "afrikaans" => "af",
    "fa" | "fas" | "per" | "persian" | "farsi" => "fa",
    "ur" | "urd" | "urdu" => "ur",
    "bn" | "ben" | "bengali" => "bn",
    "ta" | "tam" | "tamil" => "ta",
    "te" | "tel" | "telugu" => "te",
    "ms" | "msa" | "may" | "malay" => "ms",
    "tl" | "tgl" | "fil" | "tagalog" | "filipino" => "tl",
    "kk" | "kaz" | "kazakh" => "kk",
    "az" | "aze" | "azerbaijani" => "az",
    "ka" | "kat" | "geo" | "georgian" => "ka",
    "hy" | "hye" | "arm" | "armenian" => "hy",
    "uz" | "uzb" | "uzbek" => "uz",
    "mn" | "mon" | "mongolian" => "mn",
    "la" | "lat" | "latin" => "la",
    "sw" | "swa" | "swahili" => "sw",
    "yi" | "ji" | "yid" | "yiddish" => "yi",
    _ => return None,
  })
}

/// Normalizes a server-reported `detectedLanguage` (ISO 639-1, ISO 639-2/3,
/// BCP-47 tag, or English language name) to a lowercase ISO 639-1 code.
/// Unknown or empty values return `None`.
pub fn normalize_detected(raw: Option<&str>) -> Option<&'static str> {
  let trimmed = raw?.trim();
  if trimmed.is_empty() {
    return None;
  }
  let lowered = trimmed.to_ascii_lowercase();
  if let Some(code) = canonical_code(&lowered) {
    return Some(code);
  }
  let primary = lowered.split(['-', '_']).next().unwrap_or_default();
  canonical_code(primary)
}

/// The speaker's languages for Automatic cloud dictation: every language of
/// this computer, also those the local model lacks, plus stella's interface
/// language, with English last. Empty when a language was explicitly chosen,
/// when the computer names none, or when it names one whose script is not
/// known here: no answer can then be ruled out by its script.
pub fn automatic_speaker_languages(
  choice: &Choice,
  tags: &[String],
  interface_locale: &str,
) -> Vec<&'static str> {
  if !matches!(choice, Choice::Automatic) {
    return Vec::new();
  }
  let mut languages = Vec::new();
  for tag in tags
    .iter()
    .map(String::as_str)
    .filter(|tag| tag.chars().any(char::is_alphanumeric))
  {
    let Some(language) = normalize_detected(Some(tag)) else {
      return Vec::new();
    };
    if tag_script(tag).is_some_and(|script| !language_uses_script(language, script)) {
      return Vec::new();
    }
    if !languages.contains(&language) {
      languages.push(language);
    }
  }
  if languages.is_empty() {
    return languages;
  }
  if let Some(ui) = normalize_detected(Some(interface_locale))
    && !languages.contains(&ui)
  {
    languages.push(ui);
  }
  languages.sort_by_key(|language| *language == ENGLISH);
  languages
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Script {
  Latin,
  Cyrillic,
  Greek,
  Arabic,
  Hebrew,
  Cjk,
  Other,
}

fn char_script(ch: char) -> Script {
  match ch as u32 {
    0x0041..=0x007A
    | 0x00C0..=0x024F
    | 0x1E00..=0x1EFF
    | 0x2C60..=0x2C7F
    | 0xA720..=0xA7FF => Script::Latin,
    0x0400..=0x052F | 0x2DE0..=0x2DFF | 0xA640..=0xA69F => Script::Cyrillic,
    0x0370..=0x03FF | 0x1F00..=0x1FFF => Script::Greek,
    0x0600..=0x06FF | 0x0750..=0x077F | 0x08A0..=0x08FF => Script::Arabic,
    0x0590..=0x05FF => Script::Hebrew,
    0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7AF => {
      Script::Cjk
    }
    _ => Script::Other,
  }
}

/// The script a language tag names, such as `Cyrl` in `az-Cyrl-AZ`.
fn tag_script(tag: &str) -> Option<Script> {
  let subtag = tag.split(['-', '_']).skip(1).find(|subtag| {
    subtag.len() == 4 && subtag.chars().all(|ch| ch.is_ascii_alphabetic())
  })?;
  Some(match subtag.to_ascii_lowercase().as_str() {
    "latn" => Script::Latin,
    "cyrl" => Script::Cyrillic,
    "grek" => Script::Greek,
    "arab" => Script::Arabic,
    "hebr" => Script::Hebrew,
    "hans" | "hant" | "hani" | "jpan" | "hira" | "kana" | "kore" | "hang" => {
      Script::Cjk
    }
    _ => Script::Other,
  })
}

fn language_uses_script(language: &str, script: Script) -> bool {
  match language {
    "ru" | "uk" | "bg" | "be" | "mk" | "kk" | "mn" => script == Script::Cyrillic,
    "sr" | "bs" | "uz" | "az" => matches!(script, Script::Cyrillic | Script::Latin),
    "el" => script == Script::Greek,
    "ar" | "fa" | "ur" => script == Script::Arabic,
    "he" | "yi" => script == Script::Hebrew,
    "zh" | "ja" | "ko" => script == Script::Cjk,
    "hi" | "bn" | "ta" | "te" | "th" | "ka" | "hy" => script == Script::Other,
    _ => script == Script::Latin,
  }
}

/// Whether `text` is mostly written in a script that none of `allowed_languages`
/// uses (for example Cyrillic or Greek when the speaker's languages are Latin).
/// Latin never counts: names and terms in it are said in every language.
pub fn text_mostly_foreign_script(text: &str, allowed_languages: &[&str]) -> bool {
  let mut total = 0usize;
  let mut foreign = 0usize;
  for ch in text.chars() {
    if !ch.is_alphabetic() {
      continue;
    }
    total += 1;
    let script = char_script(ch);
    if script != Script::Latin
      && !allowed_languages
        .iter()
        .any(|language| language_uses_script(language, script))
    {
      foreign += 1;
    }
  }
  total > 0 && foreign * 2 > total
}

/// The language to ask for again when `text` is in a script the speaker never
/// uses, so it cannot be what they said. Any answer in their own script is
/// kept, whatever language was detected: Czech and Slovak are both everyday
/// languages here, and text alone cannot tell a misheard word from one said
/// on purpose.
pub fn language_to_ask_again(
  text: &str,
  detected: Option<&str>,
  own: &[&'static str],
) -> Option<&'static str> {
  if detected.is_some_and(|language| own.contains(&language))
    || !text_mostly_foreign_script(text, own)
  {
    return None;
  }
  own.first().copied()
}

/// Each model language in its own name, the way a language menu lists it
/// whatever the interface language.
pub const fn autonym(language: &str) -> Option<&'static str> {
  Some(match language.as_bytes() {
    b"en" => "English",
    b"de" => "Deutsch",
    b"fr" => "Français",
    b"es" => "Español",
    b"it" => "Italiano",
    b"pt" => "Português",
    b"ru" => "Русский",
    b"uk" => "Українська",
    b"hr" => "Hrvatski",
    b"sl" => "Slovenščina",
    b"lv" => "Latviešu",
    b"lt" => "Lietuvių",
    b"et" => "Eesti",
    b"fi" => "Suomi",
    b"sv" => "Svenska",
    b"da" => "Dansk",
    b"nl" => "Nederlands",
    b"pl" => "Polski",
    b"cs" => "Čeština",
    b"sk" => "Slovenčina",
    b"hu" => "Magyar",
    b"ro" => "Română",
    b"bg" => "Български",
    b"el" => "Ελληνικά",
    b"mt" => "Malti",
    _ => return None,
  })
}

/// The choices a quick switch offers: automatic, this computer's languages,
/// and the chosen language when it is none of them, once each.
pub fn quick_choices(choice: &Choice, inferred: &[&'static str]) -> Vec<Choice> {
  let mut choices = vec![Choice::Automatic];
  choices.extend(inferred.iter().copied().map(Choice::Language));
  if !choices.contains(choice) {
    choices.push(choice.clone());
  }
  choices
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageSnapshot {
  choice: &'static str,
  inferred: Vec<&'static str>,
  supported: &'static [&'static str],
}

impl LanguageSnapshot {
  pub fn new(choice: &Choice, inferred: Vec<&'static str>) -> Self {
    Self {
      choice: choice.stored(),
      inferred,
      supported: MODEL_LANGUAGES,
    }
  }
}

/// The language tags this user works in on this computer.
#[cfg(target_os = "macos")]
pub fn device_tags(app: &AppHandle) -> Vec<String> {
  let mut tags = stella_desktop_macos::preferred_languages();
  // Input sources answer on the main thread only; a command already runs
  // there, the dictation thread hops over and waits at most a second.
  if let Some(main_thread) = objc2::MainThreadMarker::new() {
    tags.extend(stella_desktop_macos::keyboard_languages(main_thread));
    return tags;
  }
  let (sender, receiver) = std::sync::mpsc::sync_channel(1);
  let asked = app.run_on_main_thread(move || {
    if let Some(main_thread) = objc2::MainThreadMarker::new() {
      crate::logging::best_effort(
        sender.send(stella_desktop_macos::keyboard_languages(main_thread)),
        "keyboard language lookup had no waiter",
      );
    }
  });
  if asked.is_ok()
    && let Ok(keyboards) = receiver.recv_timeout(std::time::Duration::from_secs(1))
  {
    tags.extend(keyboards);
  }
  tags
}

#[cfg(target_os = "windows")]
pub fn device_tags(_app: &AppHandle) -> Vec<String> {
  let mut tags = stella_desktop_macos::preferred_languages();
  tags.extend(stella_desktop_macos::keyboard_languages());
  tags
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn device_tags(_app: &AppHandle) -> Vec<String> {
  Vec::new()
}

/// The inferred languages of this computer.
pub fn inferred(app: &AppHandle) -> Vec<&'static str> {
  infer(device_tags(app))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn every_model_language_has_its_own_name() {
    for language in MODEL_LANGUAGES {
      assert!(
        autonym(language).is_some_and(|name| !name.is_empty()),
        "{language}"
      );
    }
    assert_eq!(autonym("cs"), Some("Čeština"));
    assert_eq!(autonym("xx"), None);
  }

  #[test]
  fn the_quick_switch_offers_automatic_the_inferred_languages_and_the_choice() {
    assert_eq!(
      quick_choices(&Choice::Automatic, &["cs", "en"]),
      vec![
        Choice::Automatic,
        Choice::Language("cs"),
        Choice::Language("en")
      ]
    );
    assert_eq!(
      quick_choices(&Choice::Language("de"), &["cs", "en"]),
      vec![
        Choice::Automatic,
        Choice::Language("cs"),
        Choice::Language("en"),
        Choice::Language("de"),
      ]
    );
    assert_eq!(
      quick_choices(&Choice::Language("cs"), &["cs"]),
      vec![Choice::Automatic, Choice::Language("cs")]
    );
  }

  fn tags(values: &[&str]) -> Vec<String> {
    values.iter().map(ToString::to_string).collect()
  }

  #[test]
  fn an_english_display_with_a_czech_keyboard_infers_czech_then_english() {
    assert_eq!(infer(tags(&["en-CZ", "cs-CZ", "cs"])), vec!["cs", "en"]);
  }

  #[test]
  fn inference_keeps_only_model_languages_once_each() {
    assert_eq!(
      infer(tags(&["ja-JP", "sk_SK", "SK", "de-AT", "zh-Hans"])),
      vec!["sk", "de"]
    );
    assert!(infer(tags(&["ja", "", "-"])).is_empty());
  }

  #[test]
  fn automatic_hints_only_the_one_language_it_inferred() {
    assert_eq!(hint(&Choice::Automatic, &["en"]), Some("en"));
    assert_eq!(hint(&Choice::Automatic, &["cs"]), Some("cs"));
    assert_eq!(hint(&Choice::Automatic, &[]), None);
  }

  #[test]
  fn automatic_with_several_languages_hints_none_and_cleanup_gets_them_all() {
    // Czech speech with English terms: a forced Czech hint spells the
    // English words the Czech way.
    for inferred in [vec!["cs", "en"], vec!["cs", "sk"], vec!["pl", "de", "en"]] {
      assert_eq!(hint(&Choice::Automatic, &inferred), None, "{inferred:?}");
      assert_eq!(speaker_languages(&Choice::Automatic, &inferred), inferred);
    }
  }

  #[test]
  fn automatic_never_hints_a_language_outside_the_inferred_set() {
    for inferred in [vec![], vec!["en"], vec!["pl", "en"], vec!["cs", "sk"]] {
      if let Some(language) = hint(&Choice::Automatic, &inferred) {
        assert!(inferred.contains(&language), "{inferred:?}");
      }
    }
  }

  #[test]
  fn a_chosen_language_is_the_hint_and_the_speaker_language() {
    let choice = Choice::parse(Some("sk"));
    assert_eq!(choice, Choice::Language("sk"));
    assert_eq!(hint(&choice, &["cs", "en"]), Some("sk"));
    assert_eq!(speaker_languages(&choice, &["cs", "en"]), vec!["sk"]);
    assert_eq!(
      speaker_languages(&Choice::Automatic, &["cs", "en"]),
      vec!["cs", "en"]
    );
  }

  #[test]
  fn an_unknown_stored_choice_reads_as_automatic() {
    for stored in [None, Some("auto"), Some("ja"), Some(""), Some("CS")] {
      assert_eq!(Choice::parse(stored), Choice::Automatic, "{stored:?}");
    }
    assert_eq!(Choice::parse(Some("cs")).stored(), "cs");
    assert_eq!(Choice::Automatic.stored(), "auto");
  }

  #[test]
  fn model_languages_are_unique_lowercase_codes() {
    for language in MODEL_LANGUAGES {
      assert_eq!(language.len(), 2);
      assert_eq!(*language, language.to_ascii_lowercase());
      assert_eq!(
        MODEL_LANGUAGES
          .iter()
          .filter(|other| *other == language)
          .count(),
        1
      );
    }
  }

  #[test]
  fn normalize_detected_handles_iso639_1_iso639_3_names_tags_and_unknown() {
    assert_eq!(normalize_detected(Some("cs")), Some("cs"));
    assert_eq!(normalize_detected(Some("CS")), Some("cs"));
    assert_eq!(normalize_detected(Some("ces")), Some("cs"));
    assert_eq!(normalize_detected(Some("cze")), Some("cs"));
    assert_eq!(normalize_detected(Some("czech")), Some("cs"));
    assert_eq!(normalize_detected(Some(" Czech ")), Some("cs"));
    assert_eq!(normalize_detected(Some("cs-CZ")), Some("cs"));
    assert_eq!(normalize_detected(Some("pt_BR")), Some("pt"));
    assert_eq!(normalize_detected(Some("ukr")), Some("uk"));
    assert_eq!(normalize_detected(Some("ukrainian")), Some("uk"));
    assert_eq!(normalize_detected(Some("eng")), Some("en"));
    assert_eq!(normalize_detected(Some("English")), Some("en"));
    assert_eq!(normalize_detected(Some("slk")), Some("sk"));
    assert_eq!(normalize_detected(Some("slovak")), Some("sk"));
    assert_eq!(normalize_detected(Some("ell")), Some("el"));
    assert_eq!(normalize_detected(Some("greek")), Some("el"));
    assert_eq!(normalize_detected(Some("jpn")), Some("ja"));
    assert_eq!(normalize_detected(Some("japanese")), Some("ja"));
    assert_eq!(normalize_detected(None), None);
    assert_eq!(normalize_detected(Some("")), None);
    assert_eq!(normalize_detected(Some("   ")), None);
    assert_eq!(normalize_detected(Some("unknown-lang")), None);
  }

  #[test]
  fn automatic_speaker_languages_are_those_of_the_computer_and_the_interface() {
    for (device, interface, expected) in [
      (&["cs-CZ", "en-US"][..], "en", &["cs", "en"][..]),
      (&["cs", "en"], "sk", &["cs", "sk", "en"]),
      (&["en"], "cs", &["cs", "en"]),
      (&["cs", "en", "", "-"], "pt-BR", &["cs", "pt", "en"]),
      (&["cs-CZ", "en-US", "zh-Hans-CZ"], "en", &["cs", "zh", "en"]),
      (&["ar", "cs"], "cs", &["ar", "cs"]),
      (&["ja-JP"], "en", &["ja", "en"]),
      (&[], "cs", &[]),
      (&["zh-Hant-TW", "sr-Latn-RS"], "en", &["zh", "sr", "en"]),
      (&["az-Cyrl-AZ", "bs-Cyrl-BA"], "en", &["az", "bs", "en"]),
      // A script stella does not know, or does not expect for the language,
      // may be the right one.
      (&["cs", "mn-Mong-CN"], "cs", &[]),
      (&["cs", "kk_Arab_CN"], "cs", &[]),
      (&["cs", "am-ET"], "cs", &[]),
    ] {
      assert_eq!(
        automatic_speaker_languages(&Choice::Automatic, &tags(device), interface),
        expected,
        "{device:?}"
      );
    }
    assert!(
      automatic_speaker_languages(&Choice::Language("cs"), &tags(&["cs", "en"]), "en")
        .is_empty()
    );
  }

  #[test]
  fn a_language_only_stella_ai_knows_is_never_questioned() {
    for (device, text, detected) in [
      ("zh-Hans", "你好世界", "zh"),
      ("ja-JP", "こんにちは", "ja"),
      ("ko-KR", "안녕하세요", "ko"),
      ("ar", "مرحبا بك", "ar"),
      ("he-IL", "שלום", "he"),
      ("hi-IN", "नमस्ते", "hi"),
      ("bs-Cyrl-BA", "Добар дан", "sr"),
      ("az-Cyrl-AZ", "Салам", "ru"),
    ] {
      let own = automatic_speaker_languages(
        &Choice::Automatic,
        &tags(&["cs-CZ", "en-US", device]),
        "en",
      );
      for detected in [Some(detected), None] {
        assert_eq!(
          language_to_ask_again(text, detected, &own),
          None,
          "{device}"
        );
      }
      assert_eq!(language_to_ask_again("Γεια", Some("el"), &own), Some("cs"));
    }
  }

  #[test]
  fn latin_words_are_never_questioned() {
    for own in [&["ar"][..], &["uk"], &["zh", "ja"]] {
      assert_eq!(
        language_to_ask_again("Microsoft Word", Some("en"), own),
        None
      );
      assert_eq!(language_to_ask_again("Microsoft Word", None, own), None);
    }
  }

  #[test]
  fn text_mostly_foreign_script_detects_cyrillic_and_greek_for_latin_speakers() {
    assert!(text_mostly_foreign_script("Привіт світ", &["cs", "en"]));
    assert!(text_mostly_foreign_script("Γεια σας", &["cs", "en"]));
    assert!(!text_mostly_foreign_script("Dobrý den", &["cs", "en"]));
    assert!(!text_mostly_foreign_script("Привіт світ", &["uk", "en"]));
    assert!(!text_mostly_foreign_script("Γεια σας", &["el", "en"]));
    assert!(!text_mostly_foreign_script("test α", &["cs", "en"]));
    assert!(!text_mostly_foreign_script("12345 ...", &["cs", "en"]));
    assert!(!text_mostly_foreign_script("", &["cs", "en"]));
  }

  #[test]
  fn only_a_script_the_speaker_never_uses_questions_an_answer() {
    let own = &["cs", "en"];
    for detected in [Some("uk"), Some("ru"), Some("bg"), None] {
      assert_eq!(language_to_ask_again("Агов", detected, own), Some("cs"));
    }
    assert_eq!(language_to_ask_again("Γεια", Some("el"), own), Some("cs"));
    for (text, detected) in [
      ("Dobrý den", Some("cs")),
      ("Dobrý den", None),
      ("Ďakujem pekne", Some("sk")),
      ("Dziękuję", Some("pl")),
      ("Guten Tag", Some("de")),
      ("Pacta sunt servanda", Some("la")),
    ] {
      assert_eq!(language_to_ask_again(text, detected, own), None, "{text}");
    }
    assert_eq!(language_to_ask_again("Агов", Some("uk"), &[]), None);
  }

  #[test]
  fn czech_and_slovak_never_question_each_other() {
    for (own, text, detected) in [
      ("cs", "Ďakujem, vidíme sa zajtra", "sk"),
      ("sk", "Děkuji, uvidíme se zítra", "cs"),
    ] {
      for own in [vec![own], vec![own, "en"]] {
        assert_eq!(language_to_ask_again(text, Some(detected), &own), None);
        assert_eq!(language_to_ask_again(text, None, &own), None);
      }
    }
  }
}
