//! The speaker's custom words: names and terms stella should spell the way
//! the speaker does, such as a client's name or an English term in Czech
//! speech. They stay on this computer, one list for each linked account, and
//! go only where dictation already sends text: with each chunk stella AI
//! transcribes, for a model that reads vocabulary, and to AI cleanup as the
//! spellings to use. The speech model on this computer takes them too,
//! within this computer, as terms to favour; without cleanup, its text is
//! also spelled with them afterwards. Like the other dictation preferences
//! they are the speaker's data: never logged, and never sent anywhere else.
//!
//! A new account's list starts with its organization's name and the
//! member's own name, each once: a speaker who removes one never gets it
//! back, because each seeding is remembered for the account apart from the
//! list.
//!
//! Each word may list forms it is misheard as, which dictation writes as
//! the word (`dictation_spelling::rewrite_misheard`). The forms never leave
//! this computer: only the words go where the words go.

use std::{collections::HashSet, sync::OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::{
  device_preference::DevicePreference,
  feature_gate::{DesktopFeature, FeatureGates},
};

/// One file for each account, named by its local data namespace.
const FILE_PREFIX: &str = "dictation-custom-words-";
const CONTROL: &str = "a custom word cannot hold a line break or a control character";
const TOO_LONG: &str = "a custom word is longer than stella AI accepts";
const TOO_MANY: &str = "there are more custom words than stella AI accepts";
const FORM_REFUSED: &str =
  "a misheard form cannot hold a line break, a control character or a |";
const FORM_TOO_LONG: &str = "a misheard form is longer than a custom word may be";
const FORM_WITHOUT_WORD: &str = "a misheard form needs a letter or a digit";
const TOO_MANY_FORMS: &str = "a custom word has more misheard forms than it may";
const NO_ACCOUNT: &str = "custom words need a linked account";
/// Separates a word's forms in a CSV file the speaker exports, so a form
/// cannot hold it.
const FORM_SEPARATOR: char = '|';

/// A custom word and the forms it is misheard as: what a transcript may
/// hold in its place, written as the word after transcription.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomWord {
  pub word: String,
  pub misheard: Vec<String>,
}

/// An item of a stored list. Desktop versions before misheard forms stored
/// each word as a plain string, and those lists must still read; a list is
/// written in the newer shape the next time it is stored. The plain shape
/// can go once no supported desktop version upgrades from one that wrote
/// it.
#[derive(Deserialize)]
#[serde(untagged)]
enum StoredWord {
  Plain(String),
  Misheard(CustomWord),
}

impl From<StoredWord> for CustomWord {
  fn from(stored: StoredWord) -> Self {
    match stored {
      StoredWord::Plain(word) => Self {
        word,
        misheard: Vec::new(),
      },
      StoredWord::Misheard(word) => word,
    }
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
  max_misheard_forms: usize,
}

const CONTRACT: &str =
  include_str!("../../../../packages/api-contract/src/dictation-custom-words.json");

/// How many forms one word may be misheard as; the window reads the same
/// file.
fn max_misheard_forms() -> usize {
  static PARSED: OnceLock<Contract> = OnceLock::new();
  PARSED
    .get_or_init(|| {
      serde_json::from_str(CONTRACT)
        .expect("the committed custom words contract must be valid")
    })
    .max_misheard_forms
}

/// How many words the list holds, and how long each may be in UTF-16 code
/// units, the way the API measures them.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
  pub words: usize,
  pub length: usize,
}

/// A word as stored: trimmed, or none for a blank one. An error names the
/// limit the word breaks, never the word.
fn accepted(word: &str, limits: Limits) -> Result<Option<&str>, &'static str> {
  let word = word.trim();
  if word.is_empty() {
    return Ok(None);
  }
  if word.chars().any(char::is_control) {
    return Err(CONTROL);
  }
  if word.encode_utf16().count() > limits.length {
    return Err(TOO_LONG);
  }
  Ok(Some(word))
}

/// A misheard form as stored: trimmed, or none for a blank one. It may be
/// as long as a word, and holds no control character and no separator of
/// the exported file.
fn accepted_form(form: &str, limits: Limits) -> Result<Option<&str>, &'static str> {
  let form = form.trim();
  if form.is_empty() {
    return Ok(None);
  }
  if form
    .chars()
    .any(|character| character.is_control() || character == FORM_SEPARATOR)
  {
    return Err(FORM_REFUSED);
  }
  if form.encode_utf16().count() > limits.length {
    return Err(FORM_TOO_LONG);
  }
  // A form is matched by its words; one without a word never matches.
  if crate::dictation_spelling::words_of(form).is_empty() {
    return Err(FORM_WITHOUT_WORD);
  }
  Ok(Some(form))
}

/// The list from words and forms already accepted: each word once, whatever
/// its case, its first spelling kept with the forms of every spelling; each
/// form once in the list, on the first word that lists it, and none that is
/// a listed word, its own included: a form of two words, or one that is a
/// word, would rewrite nothing or one word as another.
/// Words past `max_words` are left out first, so a form gives way only to a
/// word the list keeps.
fn tidied<'a>(
  accepted: impl IntoIterator<Item = (&'a str, Vec<&'a str>)>,
  max_words: usize,
) -> Vec<CustomWord> {
  let mut kept: Vec<CustomWord> = Vec::new();
  for (word, forms) in accepted {
    let key = word.to_lowercase();
    let forms = forms.into_iter().map(str::to_string);
    match kept
      .iter_mut()
      .find(|known| known.word.to_lowercase() == key)
    {
      Some(known) => known.misheard.extend(forms),
      None => kept.push(CustomWord {
        word: word.to_string(),
        misheard: forms.collect(),
      }),
    }
  }
  kept.truncate(max_words);
  let words = kept
    .iter()
    .map(|custom| custom.word.to_lowercase())
    .collect::<HashSet<_>>();
  let mut seen = HashSet::new();
  for custom in &mut kept {
    custom.misheard.retain(|form| {
      let key = form.to_lowercase();
      !words.contains(&key) && seen.insert(key)
    });
  }
  kept
}

/// The list the speaker asked for, as stored: each word and form trimmed and
/// once, in order, blank ones left out. A word, a form or a list beyond the
/// limits is refused whole, so nothing the speaker typed is dropped without
/// a word; a form that is a listed word is dropped, as it would change
/// nothing or rewrite one word as another.
pub fn normalize(
  words: &[CustomWord],
  limits: Limits,
) -> Result<Vec<CustomWord>, &'static str> {
  let mut accepted_words = Vec::new();
  for custom in words {
    let Some(word) = accepted(&custom.word, limits)? else {
      continue;
    };
    let mut forms = Vec::new();
    for form in &custom.misheard {
      forms.extend(accepted_form(form, limits)?);
    }
    accepted_words.push((word, forms));
  }
  let kept = tidied(accepted_words, usize::MAX);
  if kept.len() > limits.words {
    return Err(TOO_MANY);
  }
  if kept
    .iter()
    .any(|custom| custom.misheard.len() > max_misheard_forms())
  {
    return Err(TOO_MANY_FORMS);
  }
  Ok(kept)
}

/// The words of a list alone, for everything that takes the words: the
/// forms stay on this computer.
fn words_of(list: Vec<CustomWord>) -> Vec<String> {
  list.into_iter().map(|custom| custom.word).collect()
}

/// The fewest letters a term needs before the speech model on this computer
/// takes it. The model's boost rewards only a term's pieces after its first,
/// so a short term gains little and risks rewriting a common short word.
const MIN_LOCAL_TERM_LETTERS: usize = 4;
/// More terms than a stored list holds; the worker refuses a request with
/// more.
pub const MAX_LOCAL_TERMS: usize = 128;

/// The terms the speech model on this computer favours: the list in its
/// order, each with enough letters, no more than the worker takes.
pub fn local_vocabulary(words: &[String]) -> Vec<String> {
  words
    .iter()
    .filter(|word| {
      word.chars().filter(|c| c.is_alphabetic()).count() >= MIN_LOCAL_TERM_LETTERS
    })
    .take(MAX_LOCAL_TERMS)
    .cloned()
    .collect()
}

/// A stored list read back. Whatever no longer fits the limits, or a file
/// that is not a list, is left out, so a stored list never stops a
/// dictation.
fn read_back(stored: &str, limits: Limits) -> Vec<CustomWord> {
  // A serde error is never logged: it can quote a word.
  let words = serde_json::from_str::<Vec<StoredWord>>(stored)
    .unwrap_or_default()
    .into_iter()
    .map(CustomWord::from)
    .collect::<Vec<_>>();
  let mut kept = tidied(
    words.iter().filter_map(|custom| {
      let word = accepted(&custom.word, limits).ok()??;
      let forms = custom
        .misheard
        .iter()
        .filter_map(|form| accepted_form(form, limits).ok().flatten())
        .collect();
      Some((word, forms))
    }),
    limits.words,
  );
  for custom in &mut kept {
    custom.misheard.truncate(max_misheard_forms());
  }
  kept
}

fn preference(namespace: &str) -> DevicePreference {
  DevicePreference::in_app_data(&format!("{FILE_PREFIX}{namespace}"))
}

/// A name an account's list starts with, each seeded once.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seed {
  OrganizationName,
  MemberName,
}

impl Seed {
  /// The file recording whether this seeding happened, one for each account.
  const fn file_prefix(self) -> &'static str {
    match self {
      Self::OrganizationName => "dictation-custom-words-seeded-",
      Self::MemberName => "dictation-custom-words-member-seeded-",
    }
  }

  fn preference(self, namespace: &str) -> DevicePreference {
    DevicePreference::in_app_data(&format!("{}{namespace}", self.file_prefix()))
  }

  /// What the seeding file holds once the seeding happened.
  const fn marker(self) -> &'static str {
    match self {
      Self::OrganizationName => "organization-name",
      Self::MemberName => "member-name",
    }
  }
}

/// The list with the name first, or none when the list already has it, has
/// no room, or the name is not a word the list takes.
fn with_seeded_name(
  words: &[CustomWord],
  name: &str,
  limits: Limits,
) -> Option<Vec<CustomWord>> {
  let Ok(Some(name)) = accepted(name, limits) else {
    return None;
  };
  if words.len() >= limits.words {
    return None;
  }
  let seeded = tidied(
    std::iter::once((name, Vec::new())).chain(words.iter().map(|custom| {
      (
        custom.word.as_str(),
        custom.misheard.iter().map(String::as_str).collect(),
      )
    })),
    usize::MAX,
  );
  (seeded.len() > words.len()).then_some(seeded)
}

/// Where one account's list and one of its seedings are kept.
struct SeedFiles {
  seed: Seed,
  words: DevicePreference,
  seeded: DevicePreference,
}

impl SeedFiles {
  fn for_account(seed: Seed, namespace: &str) -> Self {
    Self {
      seed,
      words: preference(namespace),
      seeded: seed.preference(namespace),
    }
  }
}

/// Puts a name into an account's list unless that seeding happened before;
/// a name the list does not take still counts as seeded. The list is written
/// before the seeding is remembered, so a failure never marks a list seeded
/// that lacks the name. Says whether the list changed.
fn seed_once(files: &SeedFiles, name: &str, limits: Limits) -> Result<bool, String> {
  if files.seeded.read_stored()?.is_some() {
    return Ok(false);
  }
  let words = match files.words.read_stored()? {
    Some(stored) => read_back(&stored, limits),
    None => Vec::new(),
  };
  let seeded = with_seeded_name(&words, name, limits);
  if let Some(seeded) = &seeded {
    let stored =
      serde_json::to_string(seeded).map_err(|_error| TOO_MANY.to_string())?;
    files.words.write(&stored)?;
  }
  files.seeded.write(files.seed.marker())?;
  Ok(seeded.is_some())
}

/// Seeds one name into the account's list; the error names a limit or a
/// file, never a word. Says whether the list changed.
fn seed_logged(files: &SeedFiles, name: &str) -> bool {
  match seed_once(files, name, crate::dictation_cloud::vocabulary_limits()) {
    Ok(changed) => changed,
    Err(error) => {
      tracing::warn!(error = %error, seed = ?files.seed, "dictation words were not seeded");
      false
    }
  }
}

/// Seeds the custom words of the linked account with the member's own name
/// and its organization's name, each once per account. The member's name is
/// the one the account was linked with; the organization's comes from the
/// registry configuration, and an API that does not send it leaves that
/// seeding for the next start.
pub fn seed_account_names(app: &AppHandle) {
  let Some(state) = app.try_state::<crate::account::AccountState>() else {
    return;
  };
  let state = std::sync::Arc::clone(&state);
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    let Ok(Some(request)) = crate::account::request_account(&state).await else {
      return;
    };
    let namespace = request.local_data_namespace();
    let member = SeedFiles::for_account(Seed::MemberName, &namespace);
    let mut changed = request
      .account
      .name
      .as_deref()
      .is_some_and(|name| seed_logged(&member, name));
    let organization = SeedFiles::for_account(Seed::OrganizationName, &namespace);
    if organization.seeded.read().is_none() {
      let config = crate::registry::request(
        request.request_auth(),
        serde_json::json!({"type":"config"}),
      )
      .await;
      drop(request);
      match config {
        Ok(config) => {
          if let Some(name) = config
            .get("organizationName")
            .and_then(serde_json::Value::as_str)
          {
            changed |= seed_logged(&organization, name);
          }
        }
        Err(error) => {
          tracing::warn!(error = %error, "dictation words were not seeded: configuration unavailable");
        }
      }
    }
    // An open settings or onboarding screen reads the list again.
    if changed {
      crate::dictation::publish(&app);
    }
  });
}

/// The account dictation runs for, by its local data namespace.
pub(crate) fn dictation_namespace(app: &AppHandle) -> Option<String> {
  app
    .try_state::<FeatureGates>()?
    .account_binding(DesktopFeature::Dictation)
    .map(|(_, namespace)| namespace)
}

/// The custom words of the account a namespace names, with their misheard
/// forms.
pub fn custom_words_for(namespace: &str) -> Vec<CustomWord> {
  preference(namespace)
    .read()
    .map(|stored| read_back(&stored, crate::dictation_cloud::vocabulary_limits()))
    .unwrap_or_default()
}

/// The custom words of the account a namespace names.
pub fn stored_for(namespace: &str) -> Vec<String> {
  words_of(custom_words_for(namespace))
}

/// The custom words of the account dictation runs for, with their misheard
/// forms; none without one.
pub fn custom_words(app: &AppHandle) -> Vec<CustomWord> {
  dictation_namespace(app)
    .map(|namespace| custom_words_for(&namespace))
    .unwrap_or_default()
}

/// The custom words of the account dictation runs for; none without one.
pub fn words(app: &AppHandle) -> Vec<String> {
  words_of(custom_words(app))
}

/// Stores the list for the account dictation runs for, and returns it as
/// stored.
pub fn store(app: &AppHandle, words: &[CustomWord]) -> Result<Vec<CustomWord>, String> {
  let namespace = dictation_namespace(app).ok_or(NO_ACCOUNT)?;
  let kept = normalize(words, crate::dictation_cloud::vocabulary_limits())?;
  let stored = serde_json::to_string(&kept).map_err(|_error| TOO_MANY.to_string())?;
  preference(&namespace).write(&stored)?;
  Ok(kept)
}

#[cfg(test)]
mod tests {
  use super::*;

  const LIMITS: Limits = Limits {
    words: 3,
    length: 10,
  };

  fn list(values: &[&str]) -> Vec<String> {
    values.iter().map(ToString::to_string).collect()
  }

  /// Words without misheard forms.
  fn entries(values: &[&str]) -> Vec<CustomWord> {
    values.iter().map(|word| misheard(word, &[])).collect()
  }

  fn misheard(word: &str, forms: &[&str]) -> CustomWord {
    CustomWord {
      word: (*word).to_string(),
      misheard: list(forms),
    }
  }

  #[test]
  fn misheard_forms_are_stored_trimmed_once_and_never_as_a_listed_word() {
    assert_eq!(
      normalize(
        &[
          misheard("Dvořák", &[" vorzak ", "VORZAK", "", "dvořák", "novák"]),
          misheard("Novák", &["nowak", "Vorzak"]),
          // A word listed twice keeps its first spelling and both forms.
          misheard("dvořák", &["dvorschak"]),
        ],
        LIMITS
      ),
      Ok(vec![
        misheard("Dvořák", &["vorzak", "dvorschak"]),
        misheard("Novák", &["nowak"]),
      ])
    );
  }

  #[test]
  fn misheard_forms_beyond_the_limits_are_refused_whole() {
    let forms = ["a", "b", "c", "d", "e", "f"];
    assert_eq!(forms.len(), max_misheard_forms() + 1);
    assert_eq!(
      normalize(&[misheard("Dvořák", &forms)], LIMITS),
      Err(TOO_MANY_FORMS)
    );
    assert!(normalize(&[misheard("Dvořák", &forms[1..])], LIMITS).is_ok());
    assert_eq!(
      normalize(&[misheard("Dvořák", &["x".repeat(11).as_str()])], LIMITS),
      Err(FORM_TOO_LONG)
    );
    assert_eq!(
      normalize(&[misheard("Dvořák", &["..."])], LIMITS),
      Err(FORM_WITHOUT_WORD)
    );
    assert!(normalize(&[misheard("Cpp", &["C++"])], LIMITS).is_ok());
    for refused in ["line\nbreak", "tab\there", "a|b"] {
      assert_eq!(
        normalize(&[misheard("Dvořák", &[refused])], LIMITS),
        Err(FORM_REFUSED),
        "{refused:?}"
      );
    }
  }

  #[test]
  fn a_list_with_forms_reads_back_as_stored_and_the_words_alone_go_on() {
    let stored = vec![misheard("Dvořák", &["vorzak"]), misheard("NDA", &[])];
    let read = read_back(&serde_json::to_string(&stored).unwrap(), LIMITS);
    assert_eq!(read, stored);
    assert_eq!(words_of(read), list(&["Dvořák", "NDA"]));
    // A form gives way only to a word the list keeps.
    assert_eq!(
      read_back(
        r#"[{"word": "Vltava", "misheard": ["beta"]}, "Gamma", "Delta", "Beta"]"#,
        LIMITS
      ),
      vec![
        misheard("Vltava", &["beta"]),
        misheard("Gamma", &[]),
        misheard("Delta", &[])
      ]
    );
    // Forms past the limit or refused are left out when read back.
    assert_eq!(
      read_back(
        r#"[{"word": "Dvořák", "misheard": ["a", "b|c", "d", "e", "f", "g", "h"]}, "NDA"]"#,
        LIMITS
      ),
      vec![
        misheard("Dvořák", &["a", "d", "e", "f", "g"]),
        misheard("NDA", &[])
      ]
    );
  }

  #[test]
  fn the_local_model_gets_terms_with_four_letters_or_more() {
    assert_eq!(
      local_vocabulary(&list(&[
        "ČEZ",
        "Kovářová",
        "a.s.",
        "KPMG",
        "Ing.",
        "22 Cdo",
        "s.r.o.",
        "Ďurišová & spol."
      ])),
      list(&["Kovářová", "KPMG", "Ďurišová & spol."])
    );
  }

  // Over lists of every size around the cap, with short and long terms
  // mixed: the result keeps the list's order, holds only terms with enough
  // letters, stops at the cap, and drops no qualifying term before it.
  #[test]
  fn local_vocabulary_is_an_ordered_capped_selection() {
    let cap = MAX_LOCAL_TERMS;
    for size in [0, 1, 3, cap - 1, cap, cap + 1, 2 * cap + 7] {
      for short_every in [1, 2, 3, 5, usize::MAX] {
        let words: Vec<String> = (0..size)
          .map(|index| {
            if index % short_every == 0 {
              format!("ab{}", index % 10)
            } else {
              format!("Term{index}")
            }
          })
          .collect();
        let local = local_vocabulary(&words);
        let qualifying: Vec<&String> = words
          .iter()
          .filter(|word| word.chars().filter(|c| c.is_alphabetic()).count() >= 4)
          .collect();
        assert_eq!(
          local.len(),
          qualifying.len().min(cap),
          "{size} {short_every}"
        );
        assert!(
          local
            .iter()
            .zip(&qualifying)
            .all(|(kept, wanted)| kept == *wanted),
          "{size} {short_every}"
        );
      }
    }
  }

  #[test]
  fn a_list_is_stored_trimmed_once_each_in_order() {
    assert_eq!(
      normalize(&entries(&[" Libeňská ", "", "NDA", "nda", "  "]), LIMITS),
      Ok(entries(&["Libeňská", "NDA"]))
    );
    assert_eq!(normalize(&[], LIMITS), Ok(Vec::new()));
  }

  #[test]
  fn a_list_beyond_the_limits_is_refused_whole() {
    assert_eq!(
      normalize(&entries(&["a", "b", "c", "d"]), LIMITS),
      Err(TOO_MANY)
    );
    // The same word twice counts once.
    assert_eq!(
      normalize(&entries(&["a", "b", "c", "C"]), LIMITS),
      Ok(entries(&["a", "b", "c"]))
    );
    assert_eq!(
      normalize(&entries(&["x".repeat(11).as_str()]), LIMITS),
      Err(TOO_LONG)
    );
    assert_eq!(normalize(&entries(&["line\nbreak"]), LIMITS), Err(CONTROL));
    assert_eq!(normalize(&entries(&["tab\there"]), LIMITS), Err(CONTROL));
  }

  #[test]
  fn length_is_measured_in_utf16_code_units_as_the_api_measures_it() {
    // Five emoji are five characters but ten code units.
    assert!(normalize(&entries(&["😀😀😀😀😀"]), LIMITS).is_ok());
    assert_eq!(
      normalize(&entries(&["😀😀😀😀😀😀"]), LIMITS),
      Err(TOO_LONG)
    );
    assert!(normalize(&entries(&["čřžýáíéůúě"]), LIMITS).is_ok());
  }

  fn seed_files() -> (std::path::PathBuf, SeedFiles) {
    let root = std::env::temp_dir()
      .join(format!("stella-dictation-seed-{}", uuid::Uuid::new_v4()));
    let files = SeedFiles {
      seed: Seed::OrganizationName,
      words: DevicePreference::at(root.join("words")),
      seeded: DevicePreference::at(root.join("seeded")),
    };
    (root, files)
  }

  /// The member seeding of the same list `files` seeds.
  fn member_files(root: &std::path::Path) -> SeedFiles {
    SeedFiles {
      seed: Seed::MemberName,
      words: DevicePreference::at(root.join("words")),
      seeded: DevicePreference::at(root.join("member-seeded")),
    }
  }

  #[test]
  fn the_member_name_is_seeded_once_even_into_a_list_seeded_before() {
    let (root, organization) = seed_files();
    assert!(seed_once(&organization, "Acme Law", LIMITS).unwrap());
    let member = member_files(&root);
    assert!(seed_once(&member, " Jan Novák ", LIMITS).unwrap());
    assert_eq!(stored(&member), list(&["Jan Novák", "Acme Law"]));
    assert_eq!(
      member.seeded.read().as_deref(),
      Some(Seed::MemberName.marker())
    );

    // The speaker removes it; neither seeding brings it back.
    member
      .words
      .write(&serde_json::to_string(&list(&["Acme Law"])).unwrap())
      .unwrap();
    assert!(!seed_once(&member, "Jan Novák", LIMITS).unwrap());
    assert!(!seed_once(&organization, "Acme Law", LIMITS).unwrap());
    assert_eq!(stored(&member), list(&["Acme Law"]));
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn each_seed_remembers_itself_in_its_own_file() {
    assert_ne!(
      Seed::OrganizationName.file_prefix(),
      Seed::MemberName.file_prefix()
    );
    assert_ne!(Seed::OrganizationName.marker(), Seed::MemberName.marker());
  }

  fn stored(files: &SeedFiles) -> Vec<String> {
    words_of(read_back(&files.words.read().unwrap_or_default(), LIMITS))
  }

  #[test]
  fn the_organization_name_is_seeded_once_and_stays_removed() {
    let (root, files) = seed_files();
    assert!(seed_once(&files, " Acme Law ", LIMITS).unwrap());
    assert_eq!(stored(&files), list(&["Acme Law"]));

    // The speaker removes it; seeding again leaves it out.
    files
      .words
      .write(&serde_json::to_string(&list(&["NDA"])).unwrap())
      .unwrap();
    assert!(!seed_once(&files, "Acme Law", LIMITS).unwrap());
    assert_eq!(stored(&files), list(&["NDA"]));
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn the_name_goes_first_counts_toward_the_limit_and_is_never_doubled() {
    let (root, files) = seed_files();
    files
      .words
      .write(&serde_json::to_string(&list(&["NDA", "acme law"])).unwrap())
      .unwrap();
    assert!(!seed_once(&files, "Acme Law", LIMITS).unwrap());
    assert_eq!(stored(&files), list(&["NDA", "acme law"]));
    std::fs::remove_dir_all(root).unwrap();

    assert_eq!(
      with_seeded_name(&entries(&["a", "b"]), "Org", LIMITS),
      Some(entries(&["Org", "a", "b"]))
    );
    // A full list keeps the speaker's words; the name does not push one out.
    assert_eq!(
      with_seeded_name(&entries(&["a", "b", "c"]), "Org", LIMITS),
      None
    );
    // The speaker's forms stay, but never as a listed word.
    assert_eq!(
      with_seeded_name(
        &[misheard("a", &["org", "b"]), misheard("c", &[])],
        "Org",
        LIMITS
      ),
      Some(vec![
        misheard("Org", &[]),
        misheard("a", &["b"]),
        misheard("c", &[])
      ])
    );
    // A name the list would refuse is not seeded.
    assert_eq!(with_seeded_name(&[], &"x".repeat(11), LIMITS), None);
    assert_eq!(with_seeded_name(&[], "  ", LIMITS), None);
  }

  #[test]
  fn a_name_that_cannot_be_seeded_still_counts_as_seeded() {
    let (root, files) = seed_files();
    assert!(!seed_once(&files, &"x".repeat(11), LIMITS).unwrap());
    assert_eq!(
      files.seeded.read().as_deref(),
      Some(Seed::OrganizationName.marker())
    );
    assert!(files.words.read().is_none());
    std::fs::remove_dir_all(root).unwrap();
  }

  #[test]
  fn a_stored_list_reads_back_within_the_limits_whatever_the_file_holds() {
    // A list as released versions stored it: plain words.
    assert_eq!(
      read_back(
        r#"["Novák", "novák", "", "line\nbreak", "a", "b", "c"]"#,
        LIMITS
      ),
      entries(&["Novák", "a", "b"])
    );
    assert!(read_back("not a list", LIMITS).is_empty());
    assert!(read_back(r#"{"words": ["Novák"]}"#, LIMITS).is_empty());
    assert!(read_back("[1, 2]", LIMITS).is_empty());
  }
}
