//! Writes legal citations a speaker dictated as words in their written
//! form: "section two subsection one paragraph a" reads "section 2(1)(a)",
//! "paragrafu dva odstavce jedna písmene a" reads "§ 2 odst. 1 písm. a)".
//! Applied to every dictation, transcribed here or by stella AI, before
//! cleanup, so the text is right with cleanup off.
//!
//! The twin of `@stll/transcript/citations`, function for function: both
//! read the words and layouts from
//! `packages/transcript/src/citations.rules.json` and pass the cases in
//! `citations.fixtures.json`. That module names the drafting rules each
//! language's forms follow. With several languages, each reads the text by
//! its own rules and the one that covers the most of it writes the
//! citation; where equally long readings differ, the words stay as spoken, as
//! does a lone unit that is prose in one of them.
//! Pure: tested without a model.

#![cfg_attr(
  not(dictation),
  allow(dead_code, reason = "only builds with the speech engine transcribe")
)]

use std::{
  cell::{Cell, RefCell},
  collections::{BTreeMap, HashMap},
  rc::Rc,
  sync::OnceLock,
};

use icu_normalizer::ComposingNormalizerBorrowed;
use icu_properties::{
  CodePointMapData,
  props::{GeneralCategory, GeneralCategoryGroup},
};
use serde::Deserialize;

use crate::dictation_spelling::cased_like;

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

/// `text` with its citations as `form` asks, by the rules of the languages of
/// `languages` (language tags).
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
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LanguageRules {
  units: Vec<Unit>,
  /// Between two units of one citation.
  separator: String,
  /// Words between a unit and the higher one after it: "من".
  #[serde(default)]
  links: Vec<String>,
  /// Words between two numbers or letters of one unit: "and".
  joiners: Vec<String>,
  /// Words that make the unit after them prose: "this section two people".
  #[serde(default)]
  determiners: Vec<String>,
  /// Nouns a number counts: "I read an article two weeks ago". A lone unit
  /// and its number stay as spoken before one.
  counted: Vec<String>,
  divisions: Divisions,
  #[serde(default)]
  fractions: Fractions,
  /// Letters that are words too, so no second letter unless marked as one.
  #[serde(default)]
  word_letters: Vec<String>,
  /// Words that belong to the number before them: "2-bis".
  #[serde(default)]
  suffixes: Suffixes,
  act: Act,
  numbers: Numbers,
}

/// The words of larger divisions, sources and acts that own the number after
/// them, so that it counts nothing: "title 17 section 107". A plural owns
/// none ("chapters three sections"). `counted` are the ones that are counted
/// nouns too ("tři stránky"); both are empty where the number stands before
/// such a word.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Divisions {
  spoken: Vec<String>,
  counted: Vec<String>,
}

impl Divisions {
  fn hold(&self, word: &str) -> bool {
    lists(&self.spoken, word) || lists(&self.counted, word)
  }
}

/// The fractions a joiner adds to a number, word by word, and the forms of
/// the counted nouns that only a fraction takes: "dva a půl roku".
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Fractions {
  spoken: Vec<Vec<String>>,
  counted: Vec<String>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Suffixes {
  words: Vec<String>,
  mark: String,
}

/// Whether a unit starts a citation: alone (`Written`), or only with another
/// unit after it, in its written form (`Chained`) or written out (`Spoken`).
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Leading {
  Written,
  Chained,
  Spoken,
  Never,
}

/// Where a unit's word stands by its number or letter.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Layout {
  /// "Absatz 2"
  LabelFirst {},
  /// "(2) bekezdés"
  LabelLast {},
  /// After a higher unit the word goes and `mark` joins them: "2(1)", "6.2".
  Attached { mark: String },
}

/// What follows a unit's word, and how it is written.
#[derive(Deserialize, PartialEq, Eq)]
#[serde(
  tag = "type",
  rename_all = "lowercase",
  rename_all_fields = "camelCase",
  deny_unknown_fields
)]
enum DesignatorForm {
  /// Digits; `Kept` leaves a number spoken as words in words. `read_mark` is
  /// the mark of an ordinal as transcribed ("2. bekezdés"), not written.
  Number {
    open: String,
    close: String,
    #[serde(default)]
    read_mark: String,
    words: NumberWords,
  },
  /// Digits, with `suffix` on the numbers up to `up_to`: "1er", "9º".
  Ordinal {
    suffix: String,
    up_to: u32,
  },
  Roman {},
  /// One letter; `Spoken` keeps its case.
  Letter {
    open: String,
    close: String,
    case: LetterCase,
  },
  /// One fixed word: "parágrafo único".
  Word {
    word: String,
  },
  /// Nothing: "caput".
  None {},
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum NumberWords {
  Digits,
  Kept,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum LetterCase {
  Lower,
  Spoken,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Unit {
  /// 0 for the basic unit; higher the deeper a unit stands under it.
  rank: u8,
  /// The sign or abbreviation it is written with, or none for its own word.
  written: Option<String>,
  /// The sign or abbreviation before several numbers.
  #[serde(default)]
  plural: Option<String>,
  /// Other written forms, read and left as they stand.
  #[serde(default)]
  also_written: Vec<String>,
  spoken: Vec<String>,
  /// The spoken forms that only name several. Right after a number, one with
  /// a single number is counted: "book 2 sections 3 paragraphs". Where the
  /// number stands before its unit with no mark of an ordinal, "3 straipsniai"
  /// is three and "3 straipsnio" the third.
  #[serde(default)]
  plurals: Vec<String>,
  leading: Leading,
  layout: Layout,
  designator: DesignatorForm,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Act {
  None {},
  Numbered {
    written: String,
    spoken: Vec<String>,
    slash: Vec<String>,
    acts: Vec<String>,
    collections: Vec<Collection>,
  },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Collection {
  written: String,
  spoken: Vec<Vec<String>>,
  from_year: Option<u32>,
  until_year: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Numbers {
  units: BTreeMap<String, u32>,
  teens: BTreeMap<String, u32>,
  tens: BTreeMap<String, u32>,
  /// "hundred" counts what comes before it; "doscientos" is its own value.
  hundreds: BTreeMap<String, u32>,
  thousands: Vec<String>,
  /// Joins a unit before its ten in one word: "einundzwanzig".
  #[serde(default)]
  inverter: Option<String>,
  /// A word inside a number: "one hundred and two".
  #[serde(default)]
  and: Option<And>,
  /// Words that never end a number: "ein", "huszon".
  #[serde(default)]
  leading_only: Vec<String>,
  /// Words that never start one: the article "un" of "vingt et un".
  #[serde(default)]
  trailing_only: Vec<String>,
  /// Words after a number that say it goes on in a way not read here.
  #[serde(default)]
  unread: Vec<String>,
  /// Ordinals, as stems that take each of the endings: none count a unit.
  #[serde(default)]
  ordinals: Option<Ordinals>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct And {
  word: String,
  after: Vec<AndPlace>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum AndPlace {
  Tens,
  Hundreds,
  Thousands,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Ordinals {
  units: BTreeMap<String, u32>,
  teens: BTreeMap<String, u32>,
  tens: BTreeMap<String, u32>,
  #[serde(default)]
  hundreds: BTreeMap<String, u32>,
  /// Tens said after their unit: "الثالثة والعشرون".
  #[serde(default)]
  tens_after_units: BTreeMap<String, u32>,
  endings: Vec<String>,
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
  TenAfter,
  Hundred,
  Thousand,
}

/// Where in a number a word may stand.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Stands {
  Anywhere,
  NotLast,
  NotFirst,
}

/// Whether a number may count, or only names one of several.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Names {
  HowMany,
  Which,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct NumberPart {
  kind: MorphemeKind,
  value: u32,
  names: Names,
  stands: Stands,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Morpheme {
  Number(NumberPart),
  Inverter,
}

struct HeardUnit {
  unit: &'static Unit,
  /// The first unit with its word: a citation names each word once.
  name: usize,
  /// The first unit with its designator: what one reads, all do.
  form: usize,
}

/// One language's rules, ready to match against.
struct Rules {
  language: &'static LanguageRules,
  /// The highest first.
  units: Vec<HeardUnit>,
  /// Number words and the parts compound ones are made of, longest first.
  morphemes: Vec<(String, Morpheme)>,
  /// Number words written with hyphens, as their words, longest first.
  phrases: Vec<(Vec<String>, NumberPart)>,
}

/// What was found at each place of a text, for each kind of thing looked
/// for.
type Found<Kind, Value> = RefCell<HashMap<(Kind, usize), Option<Value>>>;

/// What the words read so far leave for the next ones: the same for all the
/// speaker's languages, as a number belongs to one thing whoever reads it.
#[derive(Default)]
struct Before {
  /// Where the last citation ended, or the last number that belongs to a
  /// unit, a division or an act: its words say nothing of the next one.
  taken_to: Cell<usize>,
  /// Where the last number ended that belongs to none, and so may count.
  count_to: Cell<usize>,
}

/// One language's reading of one text. Every number, letter and list is read
/// once and kept, and a list has a longest length, so a text costs as much
/// per word however often its words repeat.
struct Scan<'t> {
  text: &'t str,
  rules: &'static Rules,
  designators: Found<(usize, DesignatorPlace), Designator>,
  lists: Found<usize, Rc<DesignatorList>>,
  before: Rc<Before>,
  /// How many labels, numbers, letters and joiners it looked for.
  #[cfg(test)]
  looks: Cell<usize>,
}

impl<'t> Scan<'t> {
  fn new(text: &'t str, rules: &'static Rules, before: Rc<Before>) -> Self {
    Self {
      text,
      rules,
      designators: RefCell::default(),
      lists: RefCell::default(),
      before,
      #[cfg(test)]
      looks: Cell::default(),
    }
  }

  /// Counts one look, for the tests that bound the work a text takes.
  #[cfg_attr(not(test), allow(clippy::unused_self, reason = "counts in tests"))]
  fn look(&self) {
    #[cfg(test)]
    self.looks.set(self.looks.get() + 1);
  }
}

/// What `find` finds at a place, looked for there the first time only.
fn find_once<Kind: Eq + std::hash::Hash, Value: Clone>(
  found: &Found<Kind, Value>,
  place: (Kind, usize),
  find: impl FnOnce() -> Option<Value>,
) -> Option<Value> {
  let known = found.borrow().get(&place).cloned();
  if let Some(known) = known {
    return known;
  }
  let value = find();
  found.borrow_mut().insert(place, value.clone());
  value
}

/// A citation as written, and where it ends in the dictation.
struct Match {
  text: String,
  end: usize,
  /// How many units it names: none in an act's number.
  units: usize,
  ends_in: EndsIn,
}

/// Whether a citation ends in a plain number said after its unit's word,
/// which may count the noun after it instead.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EndsIn {
  Number,
  Other,
}

/// `text` with every dictated citation written in citation form: where
/// several of `languages` read one, the reading that covers the most text;
/// equally long readings that differ leave the words as spoken.
fn write_citations(text: &str, languages: &[&str]) -> String {
  read_citations(text, &scans(text, languages))
}

fn scans<'t>(text: &'t str, languages: &[&str]) -> Vec<Scan<'t>> {
  let before = Rc::new(Before::default());
  languages
    .iter()
    .filter_map(|language| prepared_rules().get(*language))
    .map(|rules| Scan::new(text, rules, Rc::clone(&before)))
    .collect()
}

fn read_citations(text: &str, speaker: &[Scan<'_>]) -> String {
  let Some(Scan { before, .. }) = speaker.first() else {
    return text.to_string();
  };
  let mut out = String::with_capacity(text.len());
  let mut at = 0;
  while let Some(character) = text[at..].chars().next() {
    let word = word_at(text, at);
    if word.is_none() && !CITATION_SIGNS.contains(character) {
      out.push(character);
      at += character.len_utf8();
      continue;
    }
    let prose = is_prose(speaker, at);
    let found = (!prose)
      .then(|| longest_reading(text, at, speaker))
      .flatten();
    if let Some(found) = found {
      out.push_str(&found.text);
      at = found.end;
      before.taken_to.set(at);
    } else {
      if !prose {
        pass_number(text, at, speaker, before);
      }
      let end = word.map_or(at + character.len_utf8(), |(_, end)| end);
      out.push_str(&text[at..end]);
      at = end;
    }
  }
  out
}

/// Signs a citation starts with where no word does: "§ 5", "(2) bekezdés".
const CITATION_SIGNS: &str = "§(";

fn longest_reading(text: &str, at: usize, speaker: &[Scan<'_>]) -> Option<Match> {
  let mut best: Option<Match> = None;
  for scan in speaker {
    let Some(found) = act_at(scan, at).or_else(|| chain_at(scan, at)) else {
      continue;
    };
    best = Some(match best {
      Some(kept) if found.end < kept.end => kept,
      Some(kept) if found.end == kept.end && found.text != kept.text => Match {
        text: text[at..found.end].to_string(),
        ..found
      },
      _ => found,
    });
  }
  let best = best?;
  let word = word_at(text, at).map(|(word, _)| key(word));
  let ends_in_number = best.ends_in == EndsIn::Number;
  let prose = || {
    speaker.iter().any(|scan| {
      word
        .as_deref()
        .is_some_and(|word| leaves_alone(word, scan.rules))
        || (ends_in_number && counts_noun_at(scan, best.end))
    })
  };
  (best.units != 1 || !prose()).then_some(best)
}

/// Whether the number that ends at `at` counts what follows it: "two weeks
/// ago", "dva a půl roku". The unit before it has no number then.
fn counts_noun_at(scan: &Scan<'_>, at: usize) -> bool {
  let Scan { text, rules, .. } = *scan;
  let LanguageRules {
    counted,
    divisions,
    fractions,
    joiners,
    ..
  } = rules.language;
  let noun_at = |from: usize, nouns: &[String]| {
    next_word(text, from).is_some_and(|(word, _)| lists(nouns, word))
  };
  let counted_at =
    |from: usize| noun_at(from, counted) || noun_at(from, &divisions.counted);
  if counted_at(at) {
    return true;
  }
  let Some((_, joiner_end)) =
    next_word(text, at).filter(|(word, _)| lists(joiners, word))
  else {
    return false;
  };
  let start = gap_end(text, joiner_end);
  let number = (start != joiner_end)
    .then(|| number_at(scan, start, ""))
    .flatten();
  number.is_some_and(|number| counted_at(number.end))
    || fractions.spoken.iter().any(|fraction| {
      spoken_phrase_at(text, start, fraction)
        .is_some_and(|end| counted_at(end) || noun_at(end, &fractions.counted))
    })
}

/// Whether the word right before that of the unit or division at `at` makes
/// it prose: a number that counts it ("two sections") or a determiner ("this
/// section"). What follows is then no number of its own. Any number counts a
/// plural that has a single one itself, as no citation says "sections 3".
fn is_prose(speaker: &[Scan<'_>], at: usize) -> bool {
  speaker.iter().any(|scan| {
    let Scan { text, rules, .. } = *scan;
    let Some((word, _)) = word_at(text, at) else {
      return false;
    };
    let heard = units_heard(rules, word).collect::<Vec<_>>();
    if heard.is_empty() && !rules.language.divisions.hold(word) {
      return false;
    }
    let follows = |end: usize| end > 0 && end < at && gap_end(text, end) == at;
    let counted_plural = || {
      heard.iter().any(|unit| lists(&unit.unit.plurals, word))
        && !names_several(speaker, at, word)
    };
    follows(scan.before.count_to.get())
      || (follows(scan.before.taken_to.get()) && counted_plural())
      || lists(&rules.language.determiners, word_before(scan, at))
  })
}

/// The units `word` names before their number.
fn units_heard<'a>(
  rules: &'static Rules,
  word: &'a str,
) -> impl Iterator<Item = &'static HeardUnit> + 'a {
  rules.units.iter().filter(move |HeardUnit { unit, .. }| {
    !matches!(unit.layout, Layout::LabelLast {}) && lists(&unit.spoken, word)
  })
}

/// Whether the unit `word` at `at` has a list or a range in any of the
/// speaker's languages: "sections 3 and 4". A plural two languages share is
/// joined by the words of one.
fn names_several(speaker: &[Scan<'_>], at: usize, word: &str) -> bool {
  speaker.iter().any(|scan| {
    units_heard(scan.rules, word).any(|unit| {
      item_at(scan, at, unit).is_some_and(|item| {
        match item.list.designators.as_slice() {
          [only] => is_range(&only.text),
          several => !several.is_empty(),
        }
      })
    })
  })
}

/// From here on a number is a year or an act's, and counts no units.
const MIN_YEAR: u32 = 1000;

/// Notes whose the number at `at` is, where no citation starts there: that
/// of a unit, a division or an act named before it ("odstavce 2 článku 5",
/// "title 17 section 107"), or its own.
fn pass_number(text: &str, at: usize, speaker: &[Scan<'_>], before: &Before) {
  if at < before.taken_to.get() || at < before.count_to.get() {
    return;
  }
  let taken_to = speaker.iter().map(|scan| own_number_end(scan, at)).max();
  if let Some(taken_to) = taken_to.filter(|end| *end > at) {
    before.taken_to.set(taken_to);
    return;
  }
  let signed = follows_number_sign(text, at);
  if let Some(end) = amount_end(text, at) {
    if signed {
      before.taken_to.set(end);
    } else {
      before.count_to.set(end);
    }
    return;
  }
  let mut longest: Option<NumberAt> = None;
  for scan in speaker {
    if let Some(number) = number_at(scan, at, "")
      && longest.as_ref().is_none_or(|kept| number.end > kept.end)
    {
      longest = Some(number);
    }
  }
  let Some(NumberAt {
    tail,
    value,
    end,
    names,
    ..
  }) = longest
  else {
    return;
  };
  let counts = !signed
    && names == Names::HowMany
    && value < MIN_YEAR
    && (tail.is_empty() || is_range(&tail))
    && !goes_on_from_digits(text, at);
  if counts {
    before.count_to.set(end);
  } else {
    before.taken_to.set(end);
  }
}

/// Where the number or letter of the division named at `at` ends: "title 17",
/// "chapitre un", "exhibit a".
fn division_number_end(scan: &Scan<'_>, at: usize) -> Option<usize> {
  let Scan { text, rules, .. } = *scan;
  let (_, end) =
    word_at(text, at).filter(|(word, _)| rules.language.divisions.hold(word))?;
  let start = gap_end(text, end);
  number_at(scan, start, "")
    .map(|number| number.end)
    .or_else(|| number_step_at(scan, start).map(|(_, end)| end))
    .or_else(|| {
      next_word(text, end)
        .filter(|(letter, _)| lists(&rules.language.word_letters, letter))
        .map(|(_, end)| end)
    })
}

/// Where the number of what is named at `at` ends: `at` for none.
fn own_number_end(scan: &Scan<'_>, at: usize) -> usize {
  let Scan { text, rules, .. } = *scan;
  let unit_end = rules
    .units
    .iter()
    .filter(|unit| !matches!(unit.unit.layout, Layout::LabelLast {}))
    .filter_map(|unit| item_at(scan, at, unit))
    .map(|item| item.end)
    .max();
  let act_end = || {
    let act = &rules.language.act;
    let Act::Numbered { slash, .. } = act else {
      return None;
    };
    let (word, word_end) = word_at(text, at)?;
    let label_end = act_label_at(text, at, act)
      .map(|label| label.end)
      .or_else(|| lists(slash, word).then_some(word_end))?;
    let (_, end) = plain_number_at(scan, gap_end(text, label_end))?;
    Some(end)
  };
  unit_end
    .max(act_end())
    .max(division_number_end(scan, at))
    .unwrap_or(at)
}

/// Whether a language hears `word` only as a unit that is no citation alone:
/// its "paragraph 2" is prose, whatever another language would write.
fn leaves_alone(word: &str, rules: &Rules) -> bool {
  let mut heard = rules
    .units
    .iter()
    .filter(|unit| unit.unit.spoken.iter().any(|spoken| spoken == word))
    .peekable();
  heard.peek().is_some() && heard.all(|unit| unit.unit.leading != Leading::Written)
}

/// Every language's rules, prepared once.
fn prepared_rules() -> &'static BTreeMap<&'static str, Rules> {
  static PREPARED: OnceLock<BTreeMap<&'static str, Rules>> = OnceLock::new();
  PREPARED.get_or_init(|| {
    rules_file()
      .languages
      .iter()
      .map(|(language, rules)| (language.as_str(), prepare(rules)))
      .collect()
  })
}

fn prepare(language: &'static LanguageRules) -> Rules {
  let mut ranked = language.units.iter().collect::<Vec<_>>();
  ranked.sort_by_key(|unit| unit.rank);
  let first = |like: &dyn Fn(&Unit) -> bool| {
    ranked
      .iter()
      .position(|unit| like(unit))
      .expect("a unit is like itself")
  };
  let units = ranked
    .iter()
    .map(|&unit| HeardUnit {
      unit,
      name: first(&|other| other.spoken.iter().any(|word| unit.spoken.contains(word))),
      form: first(&|other| other.designator == unit.designator),
    })
    .collect();
  let (hyphenated, single): (Vec<_>, Vec<_>) = number_words_of(language)
    .into_iter()
    .partition(|(word, _)| word.contains(HYPHEN));
  let mut morphemes = single
    .into_iter()
    .map(|(word, part)| (word, Morpheme::Number(part)))
    .chain(
      language
        .numbers
        .inverter
        .iter()
        .map(|word| (word.clone(), Morpheme::Inverter)),
    )
    .collect::<Vec<_>>();
  // Two words of one length never both start the same text, so ties need
  // no order.
  morphemes.sort_by_key(|(word, _)| std::cmp::Reverse(word.chars().count()));
  let mut phrases = hyphenated
    .into_iter()
    .map(|(word, part)| {
      let words = word.split(HYPHEN).map(str::to_string).collect::<Vec<_>>();
      (words, part)
    })
    .collect::<Vec<_>>();
  phrases.sort_by_key(|(words, _)| std::cmp::Reverse(words.len()));
  Rules {
    language,
    units,
    morphemes,
    phrases,
  }
}

/// Every number word of a language and what it counts. Before its unit a
/// cardinal counts it ("két paragrafus", two sections), so there it only
/// starts an ordinal ("huszonharmadik").
fn number_words_of(language: &LanguageRules) -> Vec<(String, NumberPart)> {
  let LanguageRules { numbers, units, .. } = language;
  let label_last = units
    .iter()
    .any(|unit| matches!(unit.layout, Layout::LabelLast {}));
  let cardinal = if label_last {
    Stands::NotLast
  } else {
    Stands::Anywhere
  };
  let part = |kind: MorphemeKind, word: String, value: u32, names: Names| {
    let stands = if numbers.leading_only.contains(&word) {
      Stands::NotLast
    } else if numbers.trailing_only.contains(&word) {
      Stands::NotFirst
    } else {
      match names {
        Names::HowMany => cardinal,
        Names::Which => Stands::Anywhere,
      }
    };
    let part = NumberPart {
      kind,
      value,
      names,
      stands,
    };
    (word, part)
  };
  let mut words = Vec::new();
  for (kind, table) in [
    (MorphemeKind::Unit, &numbers.units),
    (MorphemeKind::Teen, &numbers.teens),
    (MorphemeKind::Ten, &numbers.tens),
    (MorphemeKind::Hundred, &numbers.hundreds),
  ] {
    words.extend(
      table
        .iter()
        .map(|(word, value)| part(kind, word.clone(), *value, Names::HowMany)),
    );
  }
  words.extend(
    numbers
      .thousands
      .iter()
      .map(|word| part(MorphemeKind::Thousand, word.clone(), 1000, Names::HowMany)),
  );
  if let Some(ordinals) = &numbers.ordinals {
    for (kind, stems) in [
      (MorphemeKind::Unit, &ordinals.units),
      (MorphemeKind::Teen, &ordinals.teens),
      (MorphemeKind::Ten, &ordinals.tens),
      (MorphemeKind::Hundred, &ordinals.hundreds),
      (MorphemeKind::TenAfter, &ordinals.tens_after_units),
    ] {
      words.extend(stems.iter().flat_map(|(stem, value)| {
        ordinals.endings.iter().map(move |ending| {
          part(kind, format!("{stem}{ending}"), *value, Names::Which)
        })
      }));
    }
  }
  words
}

/// Whether `words`, a list of the rules, holds `word`. The rules write their
/// words as compared, which a test checks.
fn lists(words: &[String], word: &str) -> bool {
  words.contains(&key(word))
}

/// A word as compared: composed and in lower case.
fn key(word: &str) -> String {
  // ASCII is composed as it stands, and most words and all digits are ASCII.
  if word.is_ascii() {
    return word.to_ascii_lowercase();
  }
  ComposingNormalizerBorrowed::new_nfc()
    .normalize(word)
    .to_lowercase()
}

/// Whether `character` is of one of the Unicode categories of `group`, as
/// the `\p{…}` classes of the TypeScript twin ask.
fn is_of(group: GeneralCategoryGroup, character: char) -> bool {
  group.contains(CodePointMapData::<GeneralCategory>::new().get(character))
}

/// A letter, a mark or a number.
fn word_character(character: char) -> bool {
  is_of(
    GeneralCategoryGroup::Letter
      .union(GeneralCategoryGroup::Mark)
      .union(GeneralCategoryGroup::Number),
    character,
  )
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

/// The word after the spaces from `at` on, and where it ends, when spaces
/// stand there.
fn next_word(text: &str, at: usize) -> Option<(&str, usize)> {
  let start = gap_end(text, at);
  (start != at).then(|| word_at(text, start)).flatten()
}

/// The word before the spaces before `at`, or "" when none or taken.
fn word_before<'t>(scan: &Scan<'t>, at: usize) -> &'t str {
  let text = scan.text;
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
  if start < scan.before.taken_to.get() {
    ""
  } else {
    &text[start..end]
  }
}

/// Where `written` ends when it stands at `at`, in any case and with its
/// accents composed or not, as a whole: a word character never runs on
/// from its last letter.
fn written_at(text: &str, at: usize, written: &str) -> Option<usize> {
  // As many letters as the written form has, each with the accents after it.
  let mut letters = written.chars().count();
  let mut end = at;
  for character in text[at..].chars() {
    let mark = is_of(GeneralCategoryGroup::Mark, character);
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

/// Longer runs of digits number no section.
const MAX_NUMBER_DIGITS: usize = 9;
const HYPHEN: char = '-';
const EN_DASH: char = '–';
/// Between the parts of one number, date or time.
const NUMBER_MARKS: &str = ".,:/-–";
const APOSTROPHES: [char; 2] = ['\'', '’'];
const QUOTES: [char; 10] = ['"', '“', '”', '„', '‟', '«', '»', '\'', '‘', '’'];

fn character_at(text: &str, at: usize) -> Option<char> {
  text[at..].chars().next()
}

/// The value of a digit, Western or Arabic-Indic.
fn digit_value(character: char) -> Option<u32> {
  character.to_digit(10).or_else(|| {
    ('\u{660}'..='\u{669}')
      .contains(&character)
      .then(|| u32::from(character) - 0x660)
  })
}

const fn superscript(character: char) -> bool {
  matches!(
    character,
    '\u{B2}' | '\u{B3}' | '\u{B9}' | '\u{2070}' | '\u{2074}'..='\u{2079}'
  )
}

/// A unit's label was heard as its word, or stood as its written form or
/// another form that stays.
#[derive(Clone, Copy, PartialEq, Eq)]
enum LabelAs {
  Spoken,
  Written,
  AlsoWritten,
}

#[derive(Clone, Copy)]
struct Label<'t> {
  original: &'t str,
  end: usize,
  heard_as: LabelAs,
}

/// Where a sign or abbreviation at `at` ends, when it is not part of a longer
/// one: "§§", or "§-ga" with a case ending.
fn sign_end(text: &str, at: usize, written: &str) -> Option<usize> {
  written_at(text, at, written).filter(|end| {
    let mut after = text[*end..].chars();
    let next = after.next();
    let cased = next == Some(HYPHEN) && after.next().is_some_and(word_character);
    !cased && (next.is_none() || next != written.chars().next_back())
  })
}

/// The sign, abbreviation or word of `unit` at `at`.
fn label_at<'t>(scan: &Scan<'t>, at: usize, unit: &HeardUnit) -> Option<Label<'t>> {
  scan.look();
  let text = scan.text;
  let also = unit
    .unit
    .also_written
    .iter()
    .find_map(|form| sign_end(text, at, form))
    .map(|end| (end, LabelAs::AlsoWritten));
  let written = || {
    let end = sign_end(text, at, unit.unit.written.as_deref()?)?;
    Some((end, LabelAs::Written))
  };
  let spoken = || {
    let (word, end) = word_at(text, at)?;
    lists(&unit.unit.spoken, word).then_some((end, LabelAs::Spoken))
  };
  let (end, heard_as) = also.or_else(written).or_else(spoken)?;
  Some(Label {
    original: &text[at..end],
    end,
    heard_as,
  })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum NumberAs {
  Digits,
  Words,
}

struct NumberAt {
  digits: String,
  /// What follows the digits: "a", "-bis".
  tail: String,
  value: u32,
  end: usize,
  names: Names,
  heard_as: NumberAs,
}

/// A unit's number at `at`: digits with what belongs to them, or number
/// words. `mark` is the ordinal mark that may stand after the digits.
fn number_at(scan: &Scan<'_>, at: usize, mark: &str) -> Option<NumberAt> {
  let Scan { text, rules, .. } = *scan;
  word_at(text, at)?;
  let digits_end = text[at..]
    .char_indices()
    .find(|(_, character)| digit_value(*character).is_none())
    .map_or(text.len(), |(offset, _)| at + offset);
  let digits = &text[at..digits_end];
  if digits.is_empty() {
    let NumberWordsAt { value, end, names } = number_words_at(scan, at)?;
    return with_suffix(
      text,
      rules,
      NumberAt {
        digits: value.to_string(),
        tail: String::new(),
        value,
        end,
        names,
        heard_as: NumberAs::Words,
      },
    );
  }
  if digits.chars().count() > MAX_NUMBER_DIGITS {
    return None;
  }
  let tail_start = if text[digits_end..].starts_with(mark) {
    digits_end + mark.len()
  } else {
    digits_end
  };
  let tail_end = number_tail_end(text, tail_start);
  // The mark of a range's second number: "1º-3º".
  let end =
    if is_range(&text[tail_start..tail_end]) && text[tail_end..].starts_with(mark) {
      tail_end + mark.len()
    } else {
      tail_end
    };
  with_suffix(
    text,
    rules,
    NumberAt {
      digits: digits.to_string(),
      tail: text[tail_start..end].to_string(),
      value: digits
        .chars()
        .filter_map(digit_value)
        .fold(0, |value, digit| value * 10 + digit),
      end,
      names: Names::HowMany,
      heard_as: NumberAs::Digits,
    },
  )
}

/// Where what a section's number carries after its digits ends: "2a",
/// "15AA", "5/A", "103-A", "1-3".
fn number_tail_end(text: &str, at: usize) -> usize {
  let run = |from: usize, most: usize, admits: fn(char) -> bool| {
    from
      + text[from..]
        .chars()
        .take(most)
        .take_while(|character| admits(*character))
        .map(char::len_utf8)
        .sum::<usize>()
  };
  let lower = run(at, 1, |character| character.is_ascii_lowercase());
  let letters = if lower == at {
    run(at, 2, |character| character.is_ascii_uppercase())
  } else {
    lower
  };
  let end = run(letters, usize::MAX, superscript);
  let part = match character_at(text, end) {
    Some('/') => run(end + 1, 1, |character| character.is_ascii_uppercase()),
    Some(dash @ (HYPHEN | EN_DASH)) => {
      let from = end + dash.len_utf8();
      let digits = run(from, usize::MAX, |character| character.is_ascii_digit());
      if digits > from {
        return digits;
      }
      if dash == EN_DASH {
        return end;
      }
      run(from, 1, |character| character.is_ascii_uppercase())
    }
    _ => return end,
  };
  if part == end + 1 { end } else { part }
}

/// Where the end of a range that starts a number's tail ends: 0 for none.
fn range_end(tail: &str) -> usize {
  let digits = tail.trim_start_matches([HYPHEN, EN_DASH]);
  let dash = tail.len() - digits.len();
  let count = digits.chars().take_while(char::is_ascii_digit).count();
  if dash == 0 || count == 0 {
    0
  } else {
    dash + count
  }
}

/// Whether `number` holds the numbers from one to another: "1-3".
fn is_range(number: &str) -> bool {
  number.split([HYPHEN, EN_DASH]).skip(1).any(|after| {
    after
      .chars()
      .next()
      .is_some_and(|digit| digit.is_ascii_digit())
  })
}

/// How many digits stand between two marks of thousands.
const THOUSANDS_GROUP: usize = 3;

/// The most decimals of an amount whose thousands stand ungrouped: more digits
/// after the mark number a regulation ("1910.1200").
const MAX_UNGROUPED_DECIMALS: usize = 2;

/// Where a decimal or a number in groups of thousands that starts at `at`
/// ends: "2.5", "1,500", "1000.0". Other digits with a mark are a date or a
/// number of a law ("2024.05.12", "1910.1200").
fn amount_end(text: &str, at: usize) -> Option<usize> {
  word_at(text, at).filter(|_| !goes_on_from_digits(text, at))?;
  let digits_at = |from: usize| {
    text[from..]
      .chars()
      .take_while(|character| digit_value(*character).is_some())
      .fold((0, from), |(count, end), digit| {
        (count + 1, end + digit.len_utf8())
      })
  };
  let (first, mut end) = digits_at(at);
  if first == 0 {
    return None;
  }
  let mut groups = Vec::new();
  while text[end..].starts_with(['.', ',']) {
    let (count, group_end) = digits_at(end + 1);
    if count == 0 {
      break;
    }
    groups.push(count);
    end = group_end;
  }
  let (last, middle) = groups.split_last()?;
  let in_thousands =
    first <= THOUSANDS_GROUP && middle.iter().all(|count| *count == THOUSANDS_GROUP);
  let ungrouped_decimal = middle.is_empty() && *last <= MAX_UNGROUPED_DECIMALS;
  let runs_on = character_at(text, end)
    .is_some_and(|next| word_character(next) || NUMBER_MARKS.contains(next));
  ((in_thousands || ungrouped_decimal) && !runs_on).then_some(end)
}

/// Whether the number at `at` is a label and counts nothing: "loi n° 78-17",
/// also after "nº", "n.º" and "№".
fn follows_number_sign(text: &str, at: usize) -> bool {
  let label = text[..at].trim_end_matches(gap_character);
  label.ends_with('\u{2116}')
    || label
      .strip_suffix(['\u{B0}', '\u{BA}'])
      .is_some_and(|label| {
        label
          .strip_suffix('.')
          .unwrap_or(label)
          .ends_with(['n', 'N'])
      })
}

/// Whether the digits at `at` are the last of a longer number: "1.5", "10:30".
fn goes_on_from_digits(text: &str, at: usize) -> bool {
  let mut before = text[..at].chars().rev();
  before
    .next()
    .is_some_and(|mark| NUMBER_MARKS.contains(mark))
    && before
      .next()
      .is_some_and(|digit| digit_value(digit).is_some())
}

/// `number` with the suffix word after it ("2 bis"); none when more runs on
/// from it ("2-year").
fn with_suffix(text: &str, rules: &Rules, number: NumberAt) -> Option<NumberAt> {
  let end = number.end;
  let next = character_at(text, end);
  if next.is_some_and(word_character) {
    return None;
  }
  let hyphen = next == Some(HYPHEN);
  let start = if hyphen { end + 1 } else { gap_end(text, end) };
  let Suffixes { words, mark } = &rules.language.suffixes;
  if let Some((word, word_end)) = (start != end).then(|| word_at(text, start)).flatten()
    && lists(words, word)
  {
    return Some(NumberAt {
      tail: format!("{}{mark}{}", number.tail, key(word)),
      end: word_end,
      ..number
    });
  }
  let runs_on = hyphen && start < text.len() && gap_end(text, start) == start;
  (!runs_on).then_some(number)
}

/// `Marked` with its own brackets, full stop or quotation marks; `Bare`
/// digits or a letter without them; `Words` a number spoken as words, and
/// `Kept` one that stays in words.
#[derive(Clone, Copy, PartialEq, Eq)]
enum DesignatorAs {
  Marked,
  Bare,
  Words,
  Kept,
}

impl From<NumberAs> for DesignatorAs {
  fn from(heard_as: NumberAs) -> Self {
    match heard_as {
      NumberAs::Digits => Self::Bare,
      NumberAs::Words => Self::Words,
    }
  }
}

/// A number or letter as it is written after its unit.
#[derive(Clone)]
struct Designator {
  text: String,
  end: usize,
  /// Its number, to tell a list from two numbers side by side.
  value: Option<u32>,
  heard_as: DesignatorAs,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum DesignatorPlace {
  First,
  Joined,
}

/// The number or letter of `unit` at `at`, read once for each place.
fn designator_at(
  scan: &Scan<'_>,
  at: usize,
  unit: &HeardUnit,
  place: DesignatorPlace,
) -> Option<Designator> {
  scan.look();
  find_once(&scan.designators, ((unit.form, place), at), || {
    read_designator(scan, at, &unit.unit.designator, place)
  })
}

fn read_designator(
  scan: &Scan<'_>,
  at: usize,
  form: &DesignatorForm,
  place: DesignatorPlace,
) -> Option<Designator> {
  let Scan { text, rules, .. } = *scan;
  match form {
    DesignatorForm::Number {
      open,
      close,
      read_mark,
      words,
    } => {
      let opened = !open.is_empty() && text[at..].starts_with(open.as_str());
      let start = if opened { at + open.len() } else { at };
      let number = number_at(scan, start, "")?;
      let closed = !close.is_empty() && text[number.end..].starts_with(close.as_str());
      if opened && !closed {
        return None;
      }
      let value = Some(number.value);
      if number.heard_as == NumberAs::Words && *words == NumberWords::Kept {
        return Some(Designator {
          text: text[at..number.end].to_string(),
          end: number.end,
          value,
          heard_as: DesignatorAs::Kept,
        });
      }
      let numbered =
        number.heard_as == NumberAs::Digits && !opened && !read_mark.is_empty();
      let (end, heard_as) =
        if numbered && text[number.end..].starts_with(read_mark.as_str()) {
          (number.end + read_mark.len(), DesignatorAs::Marked)
        } else if opened || (open.is_empty() && closed) {
          (number.end + close.len(), DesignatorAs::Marked)
        } else {
          (number.end, number.heard_as.into())
        };
      Some(Designator {
        text: format!("{open}{}{}{close}", number.digits, number.tail),
        end,
        value,
        heard_as,
      })
    }
    DesignatorForm::Ordinal { suffix, up_to } => {
      let NumberAt {
        digits,
        tail,
        value,
        end,
        heard_as,
        ..
      } = number_at(scan, at, suffix)?;
      let (to, rest) = tail.split_at(range_end(&tail));
      // Both ends of a range take the mark, or neither; a written one stays.
      let marked = value <= *up_to
        && if to.is_empty() {
          tail.is_empty() || tail.starts_with(HYPHEN)
        } else {
          to.trim_start_matches([HYPHEN, EN_DASH])
            .parse::<u32>()
            .is_ok_and(|to| to <= *up_to)
        };
      let written =
        !to.is_empty() && text[at + digits.len()..].starts_with(suffix.as_str());
      let mark = |takes: bool| if takes { suffix.as_str() } else { "" };
      let first = mark(marked || written);
      let last = mark(marked && !to.is_empty() && !rest.starts_with(suffix.as_str()));
      Some(Designator {
        text: format!("{digits}{first}{to}{last}{rest}"),
        end,
        value: Some(value),
        heard_as: heard_as.into(),
      })
    }
    DesignatorForm::Roman {} => roman_designator(scan, at),
    DesignatorForm::Letter { open, close, case } => {
      let letter = LetterForm {
        open,
        close,
        case: *case,
      };
      letter_designator(&letter, text, at, rules, place)
    }
    DesignatorForm::Word { word } => word_at(text, at)
      .filter(|(spoken, _)| key(spoken) == key(word))
      .map(|(_, end)| Designator {
        text: word.clone(),
        end,
        value: None,
        heard_as: DesignatorAs::Bare,
      }),
    DesignatorForm::None {} => None,
  }
}

fn roman_designator(scan: &Scan<'_>, at: usize) -> Option<Designator> {
  if let Some((word, end)) = word_at(scan.text, at)
    && word.chars().all(|character| "IVXLCDM".contains(character))
  {
    return Some(Designator {
      text: word.to_string(),
      end,
      value: None,
      heard_as: DesignatorAs::Bare,
    });
  }
  let number = number_at(scan, at, "")?;
  (number.tail.is_empty() && (1..=MAX_ROMAN).contains(&number.value)).then(|| {
    Designator {
      text: roman_of(number.value),
      end: number.end,
      value: None,
      heard_as: number.heard_as.into(),
    }
  })
}

const ROMAN_NUMERALS: [(&str, u32); 13] = [
  ("M", 1000),
  ("CM", 900),
  ("D", 500),
  ("CD", 400),
  ("C", 100),
  ("XC", 90),
  ("L", 50),
  ("XL", 40),
  ("X", 10),
  ("IX", 9),
  ("V", 5),
  ("IV", 4),
  ("I", 1),
];
/// The largest number Roman numerals write without repeating a letter four
/// times.
const MAX_ROMAN: u32 = 3999;

fn roman_of(value: u32) -> String {
  let mut rest = value;
  let mut out = String::new();
  for (numeral, worth) in ROMAN_NUMERALS {
    while rest >= worth {
      out.push_str(numeral);
      rest -= worth;
    }
  }
  out
}

struct LetterForm<'r> {
  open: &'r str,
  close: &'r str,
  case: LetterCase,
}

/// One letter, with the marks around it when written so. A letter joined to
/// another is none where it is a word of the language, unless marked.
fn letter_designator(
  form: &LetterForm<'_>,
  text: &str,
  at: usize,
  rules: &Rules,
  place: DesignatorPlace,
) -> Option<Designator> {
  let LetterForm { open, close, case } = form;
  let quoted = open
    .chars()
    .next()
    .is_some_and(|mark| QUOTES.contains(&mark));
  let first = character_at(text, at);
  let opened = if quoted {
    first.is_some_and(|mark| QUOTES.contains(&mark))
  } else {
    !open.is_empty() && text[at..].starts_with(open)
  };
  let start = match first {
    Some(mark) if opened => at + mark.len_utf8(),
    _ => at,
  };
  let (word, word_end) = word_at(text, start)?;
  let mut characters = word.chars();
  characters.next().filter(|letter| {
    is_of(GeneralCategoryGroup::Letter, *letter) && characters.next().is_none()
  })?;
  let after = character_at(text, word_end);
  let closed = after.is_some_and(|mark| {
    if quoted {
      QUOTES.contains(&mark)
    } else {
      close.starts_with(mark)
    }
  });
  if opened && !closed {
    return None;
  }
  let marked = opened || (open.is_empty() && closed);
  if !marked {
    // "point d'accès"
    let elided = after.is_some_and(|mark| {
      APOSTROPHES.contains(&mark)
        && character_at(text, word_end + mark.len_utf8()).is_some_and(word_character)
    });
    let is_word =
      place == DesignatorPlace::Joined && lists(&rules.language.word_letters, word);
    if elided || is_word {
      return None;
    }
  }
  let letter = match case {
    LetterCase::Lower => word.to_lowercase(),
    LetterCase::Spoken => word.to_string(),
  };
  Some(Designator {
    text: format!("{open}{letter}{close}"),
    end: match after {
      Some(mark) if marked => word_end + mark.len_utf8(),
      _ => word_end,
    },
    value: None,
    heard_as: if marked {
      DesignatorAs::Marked
    } else {
      DesignatorAs::Bare
    },
  })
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

/// Whether a number's hundreds or thousands were said already.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Counted {
  Open,
  Counted,
}

/// How far a number spoken as words has been read.
#[derive(Clone, Copy)]
struct Reading {
  total: u32,
  group: u32,
  place: Place,
  hundreds: Counted,
  thousands: Counted,
}

const START: Reading = Reading {
  total: 0,
  group: 0,
  place: Place::Start,
  hundreds: Counted::Open,
  thousands: Counted::Open,
};

/// The reading with one more number word, or none when it cannot follow.
fn read(state: Reading, NumberPart { kind, value, .. }: NumberPart) -> Option<Reading> {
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
    MorphemeKind::TenAfter => {
      (place == Place::Units && group < 10).then_some(Reading {
        group: group + value,
        ..state
      })
    }
    MorphemeKind::Hundred => {
      let counted = if state.hundreds == Counted::Counted {
        return None;
      } else if place == Place::Start && group == 0 {
        value
      } else if place == Place::Units && group < 20 && value == 100 {
        group * value
      } else {
        return None;
      };
      Some(Reading {
        group: counted,
        place: Place::Hundreds,
        hundreds: Counted::Counted,
        ..state
      })
    }
    MorphemeKind::Thousand => (state.thousands == Counted::Open).then_some(Reading {
      total: if group == 0 { 1 } else { group } * value,
      thousands: Counted::Counted,
      ..START
    }),
  }
}

/// The number parts a word is made of, in the order they count.
struct NumberWord {
  ordered: Vec<NumberPart>,
  names: Names,
  /// Where its first and last spelled parts may stand.
  first: Stands,
  last: Stands,
}

/// The part of a number at `at`, one word or the words of a hyphenated one,
/// and where it ends.
fn number_step_at(scan: &Scan<'_>, at: usize) -> Option<(NumberWord, usize)> {
  scan.look();
  let Scan { text, rules, .. } = *scan;
  for (words, part) in &rules.phrases {
    if let Some(end) = number_phrase_end(text, at, words) {
      let parts = NumberWord {
        ordered: vec![*part],
        names: part.names,
        first: part.stands,
        last: part.stands,
      };
      return Some((parts, end));
    }
  }
  let (word, end) = word_at(text, at)?;
  Some((morphemes_in(&key(word), &rules.morphemes)?, end))
}

/// Where the next word of a number starts: after spaces or one hyphen.
fn connector_end(text: &str, at: usize) -> usize {
  if text[at..].starts_with(HYPHEN) {
    at + 1
  } else {
    gap_end(text, at)
  }
}

fn number_phrase_end(text: &str, at: usize, words: &[String]) -> Option<usize> {
  let mut end = at;
  for (index, part) in words.iter().enumerate() {
    let start = if index == 0 {
      end
    } else {
      connector_end(text, end)
    };
    if index > 0 && start == end {
      return None;
    }
    let (word, word_end) = word_at(text, start)?;
    if key(word) != *part {
      return None;
    }
    end = word_end;
  }
  Some(end)
}

/// Where in a number its "and" may follow.
fn and_place(reading: Reading) -> Option<AndPlace> {
  match reading.place {
    Place::Start => {
      (reading.thousands == Counted::Counted).then_some(AndPlace::Thousands)
    }
    Place::Hundreds => Some(AndPlace::Hundreds),
    Place::Tens => Some(AndPlace::Tens),
    Place::Units => None,
  }
}

struct NumberWordsAt {
  value: u32,
  end: usize,
  names: Names,
}

fn number_words_at(scan: &Scan<'_>, at: usize) -> Option<NumberWordsAt> {
  let Scan { text, rules, .. } = *scan;
  let read_at = |from: usize, reading: Reading| {
    let (word, end) = number_step_at(scan, from)?;
    let next = word.ordered.iter().copied().try_fold(reading, read)?;
    Some((next, word, end))
  };
  let mut step = read_at(at, START);
  if matches!(&step, Some((_, word, _)) if word.first == Stands::NotFirst) {
    return None;
  }
  let mut found = None;
  while let Some((reading, word, end)) = step {
    if word.last != Stands::NotLast {
      found = Some(NumberWordsAt {
        value: reading.total + reading.group,
        end,
        names: word.names,
      });
    }
    let next = connector_end(text, end);
    if next == end {
      break;
    }
    let and_end = rules
      .language
      .numbers
      .and
      .as_ref()
      .filter(|and| and_place(reading).is_some_and(|place| and.after.contains(&place)))
      .and_then(|and| {
        let (joining, joining_end) = word_at(text, next)?;
        (key(joining) == and.word).then_some(joining_end)
      });
    step = match and_end {
      None => read_at(next, reading),
      Some(and_end) => {
        let from = connector_end(text, and_end);
        if from == and_end {
          None
        } else {
          read_at(from, reading)
        }
      }
    };
  }
  let found = found?;
  let after = gap_end(text, found.end);
  let unread = after != found.end
    && word_at(text, after)
      .is_some_and(|(word, _)| lists(&rules.language.numbers.unread, word));
  (!unread).then_some(found)
}

/// The number words `word` is made of ("dvadsaťjeden", "dvesto"), a unit
/// joined before its ten ("jednadvacet", "einundzwanzig") put after it; none
/// when it is not made of them.
fn morphemes_in(word: &str, morphemes: &[(String, Morpheme)]) -> Option<NumberWord> {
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
    &mut Vec::new(),
  )?;
  let mut ordered = Vec::with_capacity(parts.len());
  let mut index = 0;
  while let Some(part) = parts.get(index) {
    match (part, parts.get(index + 1), parts.get(index + 2)) {
      (
        Morpheme::Number(unit),
        Some(Morpheme::Inverter),
        Some(Morpheme::Number(ten)),
      ) if unit.kind == MorphemeKind::Unit && ten.kind == MorphemeKind::Ten => {
        ordered.push(*ten);
        ordered.push(*unit);
        index += 3;
      }
      (_, Some(Morpheme::Inverter), _) | (Morpheme::Inverter, _, _) => return None,
      (Morpheme::Number(part), _, _) => {
        ordered.push(*part);
        index += 1;
      }
    }
  }
  // A word holds a part, and an inverter never stands at either end.
  let (Some(Morpheme::Number(first)), Some(Morpheme::Number(last))) =
    (parts.first(), parts.last())
  else {
    return None;
  };
  Some(NumberWord {
    ordered,
    names: last.names,
    first: first.stands,
    last: last.stands,
  })
}

/// The parts `rest`, the end of a word, is made of. `unmade` holds the
/// lengths of the ends no parts make up, so each end is split once.
fn split(
  rest: &str,
  morphemes: &[(String, Morpheme)],
  inverter: Option<&str>,
  unmade: &mut Vec<usize>,
) -> Option<Vec<Morpheme>> {
  if rest.is_empty() {
    return Some(Vec::new());
  }
  if unmade.contains(&rest.len()) {
    return None;
  }
  for (spelling, morpheme) in morphemes {
    let Some(after) = rest.strip_prefix(spelling.as_str()) else {
      continue;
    };
    let Some(tail) = split(after, morphemes, inverter, unmade) else {
      continue;
    };
    let mut parts = vec![*morpheme];
    // "jednadvacet": the unit's own last letter joins it to the ten.
    if matches!(morpheme, Morpheme::Number(part) if part.kind == MorphemeKind::Unit)
      && inverter.is_some_and(|joining| spelling.ends_with(joining))
      && matches!(tail.first(), Some(Morpheme::Number(part)) if part.kind == MorphemeKind::Ten)
    {
      parts.push(Morpheme::Inverter);
    }
    parts.extend(tail);
    return Some(parts);
  }
  unmade.push(rest.len());
  None
}

/// The numbers or letters of a unit, joined as spoken ("1 a 2").
struct DesignatorList {
  designators: Vec<Designator>,
  /// Between the designators, with its spaces.
  joints: Vec<String>,
  end: usize,
}

/// A unit with its numbers or letters.
struct Item<'t> {
  unit: &'static HeardUnit,
  label: Label<'t>,
  list: Rc<DesignatorList>,
  /// The word that links it to the lower unit before it.
  link: Option<&'t str>,
  end: usize,
}

/// A citation starting at `at`: the longest one any of the language's units
/// starts there, the highest unit first.
fn chain_at(scan: &Scan<'_>, at: usize) -> Option<Match> {
  let mut best: Option<Match> = None;
  for unit in &scan.rules.units {
    if unit.unit.leading == Leading::Never {
      continue;
    }
    if let Some(found) = chain_from(scan, at, unit)
      && best.as_ref().is_none_or(|kept| found.end > kept.end)
    {
      best = Some(found);
    }
  }
  best
}

/// Which way a citation goes on: to lower units, or over links to higher
/// ones.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Direction {
  Down,
  Up,
}

fn chain_from(scan: &Scan<'_>, at: usize, unit: &'static HeardUnit) -> Option<Match> {
  let Scan { text, rules, .. } = *scan;
  let head = item_at(scan, at, unit)?;
  if is_cut_off(text, at, &head) {
    return None;
  }
  let mut last = Last {
    rank: unit.unit.rank,
    end: head.end,
    // A citation names each word once: "§ 5, § 7" is two sections, though a
    // Polish "§" may stand under "art.".
    named: vec![unit.name],
  };
  let mut items = vec![head];
  let mut direction = None;
  loop {
    let lower = (direction != Some(Direction::Up))
      .then(|| lower_item_after(scan, &last))
      .flatten();
    let (next, towards) = if let Some(item) = lower {
      (item, Direction::Down)
    } else if direction == Some(Direction::Down) {
      break;
    } else if let Some(item) = higher_item_after(scan, &last) {
      (item, Direction::Up)
    } else {
      break;
    };
    direction = Some(towards);
    last.rank = next.unit.unit.rank;
    last.end = next.end;
    last.named.push(next.unit.name);
    items.push(next);
  }
  let ends_in = match items.as_slice() {
    [head] if !stands_alone(text, head) => return None,
    [.., last] => end_of(text, last),
    [] => EndsIn::Other,
  };
  Some(Match {
    text: citation_of(&items, rules),
    end: last.end,
    units: items.len(),
    ends_in,
  })
}

/// How far a citation has been read: its last unit's rank and end, and the
/// words it named.
struct Last {
  rank: u8,
  end: usize,
  named: Vec<usize>,
}

fn end_of(text: &str, item: &Item<'_>) -> EndsIn {
  let plain =
    item
      .list
      .designators
      .last()
      .is_some_and(|designator| match designator.heard_as {
        DesignatorAs::Words => true,
        DesignatorAs::Bare => text[..item.end]
          .chars()
          .next_back()
          .is_some_and(|last| digit_value(last).is_some()),
        DesignatorAs::Marked | DesignatorAs::Kept => false,
      });
  let label_last = matches!(item.unit.unit.layout, Layout::LabelLast {});
  if plain && !label_last && item.label.heard_as == LabelAs::Spoken {
    EndsIn::Number
  } else {
    EndsIn::Other
  }
}

/// Whether a unit starts inside a longer number or word: "sub-section 2".
fn is_cut_off(text: &str, at: usize, head: &Item<'_>) -> bool {
  if matches!(head.unit.unit.layout, Layout::LabelLast {}) {
    return goes_on_from_digits(text, at);
  }
  head.label.heard_as == LabelAs::Spoken
    && text[..at]
      .strip_suffix(HYPHEN)
      .is_some_and(|before| before.chars().next_back().is_some_and(word_character))
}

/// Whether a unit is a citation with no other after it. Spoken leading a
/// citation, one alone stays as spoken: "nový odstavec" may be a command,
/// "v odstavci jedna věc" prose. A number after a label that stands last is
/// its own in another language: "5. § 2".
fn stands_alone(text: &str, head: &Item<'_>) -> bool {
  match head.unit.unit.leading {
    Leading::Written => {
      !matches!(head.unit.unit.layout, Layout::LabelLast {})
        || character_at(text, gap_end(text, head.end))
          .is_none_or(|next| digit_value(next).is_none())
    }
    Leading::Chained | Leading::Spoken => head.label.heard_as == LabelAs::Written,
    Leading::Never => false,
  }
}

/// Where the next unit starts after one ending at `end`: after spaces, or a
/// comma and spaces.
fn item_gap_end(text: &str, end: usize) -> Option<usize> {
  let from = if text[end..].starts_with(',') {
    end + 1
  } else {
    end
  };
  let start = gap_end(text, from);
  (start != from).then_some(start)
}

/// The unit under the last one: the highest that reads, or one written onto
/// it already where only one unit can be meant; the "(1)" of "section 2(1)"
/// may be a subsection or a paragraph, so no guess follows it.
fn lower_item_after<'t>(scan: &Scan<'t>, last: &Last) -> Option<Item<'t>> {
  let mut lower = scan
    .rules
    .units
    .iter()
    .filter(|unit| unit.unit.rank > last.rank && !last.named.contains(&unit.name));
  let Some(start) = item_gap_end(scan.text, last.end) else {
    let mut attached = lower.filter_map(|unit| attached_item_at(scan, last.end, unit));
    let item = attached.next()?;
    return attached.next().is_none().then_some(item);
  };
  lower.find_map(|unit| item_at(scan, start, unit))
}

/// The unit above the last one that a link leads to, the lowest that reads.
fn higher_item_after<'t>(scan: &Scan<'t>, last: &Last) -> Option<Item<'t>> {
  let Scan { text, rules, .. } = *scan;
  let gap = gap_end(text, last.end);
  let (link, link_end) = (gap != last.end)
    .then(|| word_at(text, gap))
    .flatten()
    .filter(|(link, _)| lists(&rules.language.links, link))?;
  let start = gap_end(text, link_end);
  if start == link_end {
    return None;
  }
  rules
    .units
    .iter()
    .rev()
    .filter(|unit| unit.unit.rank < last.rank && !last.named.contains(&unit.name))
    .find_map(|unit| item_at(scan, start, unit))
    .map(|item| Item {
      link: Some(link),
      ..item
    })
}

/// A unit already written onto the one before it ("2(1)", "6.2"), as it
/// stands.
fn attached_item_at<'t>(
  scan: &Scan<'t>,
  at: usize,
  unit: &'static HeardUnit,
) -> Option<Item<'t>> {
  let text = scan.text;
  let Layout::Attached { mark } = &unit.unit.layout else {
    return None;
  };
  if !text[at..].starts_with(mark.as_str()) {
    return None;
  }
  let start = at + mark.len();
  let found = designator_at(scan, start, unit, DesignatorPlace::First)?;
  // With no mark of its own to join it, only its brackets attach it.
  let attached = match found.heard_as {
    DesignatorAs::Words => false,
    DesignatorAs::Bare => {
      !mark.is_empty() && !matches!(unit.unit.designator, DesignatorForm::Letter { .. })
    }
    DesignatorAs::Marked | DesignatorAs::Kept => true,
  };
  let end = found.end;
  attached.then(|| Item {
    unit,
    label: Label {
      original: "",
      end: start,
      heard_as: LabelAs::Written,
    },
    list: Rc::new(DesignatorList {
      designators: vec![Designator {
        text: text[start..end].to_string(),
        ..found
      }],
      joints: Vec::new(),
      end,
    }),
    link: None,
    end,
  })
}

/// A unit at `at` with its numbers or letters, on the side its layout asks.
fn item_at<'t>(
  scan: &Scan<'t>,
  at: usize,
  unit: &'static HeardUnit,
) -> Option<Item<'t>> {
  let text = scan.text;
  if matches!(unit.unit.layout, Layout::LabelLast {}) {
    let list = list_at(scan, at, unit)?;
    let start = gap_end(text, list.end);
    let label = (start != list.end)
      .then(|| label_at(scan, start, unit))
      .flatten()
      .filter(|label| !counts_label(unit.unit, label, &list))?;
    return Some(Item {
      unit,
      label,
      list,
      link: None,
      end: label.end,
    });
  }
  let label = label_at(scan, at, unit)?;
  if matches!(unit.unit.designator, DesignatorForm::None {}) {
    return Some(Item {
      unit,
      label,
      list: Rc::new(DesignatorList {
        designators: Vec::new(),
        joints: Vec::new(),
        end: label.end,
      }),
      link: None,
      end: label.end,
    });
  }
  let start = gap_end(text, label.end);
  // A number follows a written form without a space, a spoken one never.
  if start == label.end && label.heard_as == LabelAs::Spoken {
    return None;
  }
  let list = list_at(scan, start, unit)?;
  let end = list.end;
  Some(Item {
    unit,
    label,
    list,
    link: None,
    end,
  })
}

/// Whether digits before a label count it, as a cardinal in words does:
/// where the language marks an ordinal, with no mark ("5 paragrafus");
/// elsewhere, one number before a plural ("3 straipsniai"). A range names
/// its units.
fn counts_label(unit: &Unit, label: &Label<'_>, list: &DesignatorList) -> bool {
  let DesignatorForm::Number {
    close, read_mark, ..
  } = &unit.designator
  else {
    return false;
  };
  match list.designators.as_slice() {
    [.., last] if is_range(&last.text) => false,
    _ if close.is_empty() && read_mark.is_empty() => {
      list.designators.len() == 1 && lists(&unit.plurals, label.original)
    }
    [.., last] => last.heard_as == DesignatorAs::Bare,
    [] => false,
  }
}

/// More numbers or letters than one unit of a citation lists: the rest
/// stays.
const MAX_LISTED: usize = 24;

/// The numbers or letters of `unit` from `at` on: one, or several joined
/// ("2 and 3", "8, 9 und 20"), each number above the one before it.
fn list_at(scan: &Scan<'_>, at: usize, unit: &HeardUnit) -> Option<Rc<DesignatorList>> {
  find_once(&scan.lists, (unit.form, at), || {
    read_list(scan, at, unit).map(Rc::new)
  })
}

fn read_list(scan: &Scan<'_>, at: usize, unit: &HeardUnit) -> Option<DesignatorList> {
  let first = designator_at(scan, at, unit, DesignatorPlace::First)?;
  let mut last = (first.end, first.value);
  let mut designators = vec![first];
  let mut joints = Vec::new();
  // What commas joined belongs to the list once a joiner closes it.
  let mut closed = 1;
  let mut end = last.0;
  while designators.len() < MAX_LISTED {
    let Some((joint, joint_end, kind)) = joint_at(scan, last.0) else {
      break;
    };
    let Some(next) = designator_at(scan, joint_end, unit, DesignatorPlace::Joined)
      .filter(|next| {
        next
          .value
          .zip(last.1)
          .is_none_or(|(value, before)| value >= before)
      })
    else {
      break;
    };
    last = (next.end, next.value);
    designators.push(next);
    joints.push(joint);
    if kind == JointKind::Joiner {
      closed = designators.len();
      end = last.0;
    }
  }
  designators.truncate(closed);
  joints.truncate(closed - 1);
  Some(DesignatorList {
    designators,
    joints,
    end,
  })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JointKind {
  Comma,
  Joiner,
}

/// What joins two numbers or letters at `at`: a comma, or a joiner.
fn joint_at(scan: &Scan<'_>, at: usize) -> Option<(String, usize, JointKind)> {
  scan.look();
  let Scan { text, rules, .. } = *scan;
  if text[at..].starts_with(',') {
    let end = gap_end(text, at + 1);
    return (end != at + 1).then(|| (", ".to_string(), end, JointKind::Comma));
  }
  let start = gap_end(text, at);
  let (word, word_end) = (start != at)
    .then(|| word_at(text, start))
    .flatten()
    .filter(|(word, _)| lists(&rules.language.joiners, word))?;
  let end = gap_end(text, word_end);
  (end != word_end).then(|| (format!(" {word} "), end, JointKind::Joiner))
}

fn citation_of(items: &[Item<'_>], rules: &Rules) -> String {
  let mut out = String::new();
  for (index, item) in items.iter().enumerate() {
    let leads = index == 0;
    let unit = item.unit.unit;
    let DesignatorList {
      designators,
      joints,
      ..
    } = item.list.as_ref();
    let mut list = String::new();
    for (position, designator) in designators.iter().enumerate() {
      if position > 0 {
        list.push_str(joints.get(position - 1).map_or("", String::as_str));
      }
      list.push_str(&designator.text);
    }
    if !leads && let Layout::Attached { mark } = &unit.layout {
      out.push_str(mark);
      out.push_str(&list);
      continue;
    }
    if !leads {
      match item.link {
        None => out.push_str(&rules.language.separator),
        Some(link) => {
          out.push(' ');
          out.push_str(link);
          out.push(' ');
        }
      }
    }
    let label = label_of(item, leads);
    let Some(last) = designators.last() else {
      out.push_str(&label);
      continue;
    };
    if matches!(unit.layout, Layout::LabelLast {}) {
      out.push_str(&list);
      // A number left in words is a word of the phrase, not a sign in it.
      out.push(if last.heard_as == DesignatorAs::Kept {
        ' '
      } else {
        NO_BREAK_SPACE
      });
      out.push_str(&label);
    } else {
      out.push_str(&label);
      out.push(NO_BREAK_SPACE);
      out.push_str(&list);
    }
  }
  out
}

/// How a unit is written: as spoken when it leads a citation it is written
/// out in, or has no abbreviation; otherwise its abbreviation, capitalised
/// where the speaker's word was.
fn label_of(item: &Item<'_>, leads: bool) -> String {
  let Item { label, list, .. } = item;
  let unit = item.unit.unit;
  match unit.written.as_deref() {
    Some(written)
      if label.heard_as != LabelAs::AlsoWritten
        && !(leads && unit.leading == Leading::Spoken) =>
    {
      let several = label.heard_as == LabelAs::Spoken && list.designators.len() > 1;
      let plural = unit.plural.as_deref().filter(|_| several);
      cased_like(plural.unwrap_or(written), label.original)
    }
    _ => label.original.to_string(),
  }
}

/// The digits or number words of an act's number or year.
fn plain_number_at(scan: &Scan<'_>, at: usize) -> Option<(String, usize)> {
  let (word, end) = word_at(scan.text, at)?;
  if word
    .chars()
    .any(|character| digit_value(character).is_some())
  {
    return word
      .chars()
      .all(|character| character.is_ascii_digit())
      .then(|| (word.to_string(), end));
  }
  let NumberWordsAt { value, end, .. } = number_words_at(scan, at)?;
  Some((value.to_string(), end))
}

/// The word or abbreviation an act's number follows, at `at`.
fn act_label_at<'t>(text: &'t str, at: usize, act: &Act) -> Option<Label<'t>> {
  let Act::Numbered {
    written, spoken, ..
  } = act
  else {
    return None;
  };
  let (end, heard_as) = written_at(text, at, written)
    .map(|end| (end, LabelAs::Written))
    .or_else(|| {
      let (word, end) = word_at(text, at)?;
      lists(spoken, word).then_some((end, LabelAs::Spoken))
    })?;
  Some(Label {
    original: &text[at..end],
    end,
    heard_as,
  })
}

/// An act's number starting at `at` ("číslo 89 lomeno 2012", "č. 89/2012"),
/// with the collection it was published in: after a word naming an act, or
/// before its collection.
fn act_at(scan: &Scan<'_>, at: usize) -> Option<Match> {
  let Scan { text, rules, .. } = *scan;
  let Act::Numbered {
    written: act_written,
    slash: slash_words,
    acts,
    collections,
    ..
  } = &rules.language.act
  else {
    return None;
  };
  let Label {
    original,
    end: label_end,
    heard_as,
  } = act_label_at(text, at, &rules.language.act)?;
  let number_start = gap_end(text, label_end);
  if number_start == label_end && heard_as == LabelAs::Spoken {
    return None;
  }
  let (number, number_end) = plain_number_at(scan, number_start)?;
  let slash = gap_end(text, number_end);
  let year_start = if text[slash..].starts_with('/') {
    gap_end(text, slash + 1)
  } else {
    let (_, spoken_end) = (slash != number_end)
      .then(|| word_at(text, slash))
      .flatten()
      .filter(|(word, _)| lists(slash_words, word))?;
    let start = gap_end(text, spoken_end);
    if start == spoken_end {
      return None;
    }
    start
  };
  let (year, year_end) = plain_number_at(scan, year_start)?;
  if year.len() != 4 {
    return None;
  }
  let year_value = year.parse::<u32>().ok()?;
  let collection_start = gap_end(text, year_end);
  let collection = (collection_start != year_end)
    .then(|| collection_at(text, collection_start, collections, year_value))
    .flatten();
  if collection.is_none() && !lists(acts, word_before(scan, at)) {
    return None;
  }
  let label = format!(
    "{}{NO_BREAK_SPACE}{number}/{year}",
    cased_like(act_written, original)
  );
  let (text, end) = match collection {
    None => (label, year_end),
    Some((written, end)) => (format!("{label} {written}"), end),
  };
  Some(Match {
    text,
    end,
    units: 0,
    ends_in: EndsIn::Other,
  })
}

/// The collection an act was published in, at `at`: as written, or as
/// spoken, the longest phrase first, for an act of `year`. A spoken one
/// takes the full stop that ends a sentence after it.
fn collection_at(
  text: &str,
  at: usize,
  collections: &[Collection],
  year: u32,
) -> Option<(String, usize)> {
  let mut best: Option<(String, usize)> = None;
  let mut offer = |written: &str, end: usize| {
    if best.as_ref().is_none_or(|(_, best_end)| end > *best_end) {
      best = Some((written.to_string(), end));
    }
  };
  for collection in collections {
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
  use std::collections::BTreeSet;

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

  /// `lists` compares the rules' words as they stand.
  #[test]
  fn the_rules_write_their_words_as_compared() {
    for (language, rules) in &rules_file().languages {
      let act = match &rules.act {
        Act::None {} => Vec::new(),
        Act::Numbered {
          spoken,
          slash,
          acts,
          ..
        } => [spoken, slash, acts].into_iter().flatten().collect(),
      };
      let words = [
        &rules.links,
        &rules.joiners,
        &rules.determiners,
        &rules.counted,
        &rules.divisions.spoken,
        &rules.divisions.counted,
        &rules.fractions.counted,
        &rules.word_letters,
        &rules.suffixes.words,
        &rules.numbers.unread,
      ]
      .into_iter()
      .flatten()
      .chain(rules.fractions.spoken.iter().flatten())
      .chain(rules.units.iter().flat_map(|unit| &unit.spoken))
      .chain(rules.units.iter().flat_map(|unit| &unit.plurals))
      .chain(act);
      for word in words {
        assert_eq!(*word, key(word), "{language}");
      }
      for (word, _) in number_words_of(rules) {
        assert_eq!(word, key(&word), "{language}");
      }
    }
  }

  /// Three equal stretches of one text: the last takes about as many looks
  /// as the one before it, where a cost that grows with the length would add
  /// two thirds. The bound per character covers what is read more than once.
  #[test]
  fn a_repeated_phrase_costs_the_same_each_time() {
    /// A stretch says its phrase as often as the longest list takes.
    const STRETCH: usize = MAX_LISTED;
    const MAX_LOOKS_PER_CHARACTER: usize = 40;
    for (language, rules) in &rules_file().languages {
      let looks_at = |text: &str| {
        let scans = scans(text, &[language.as_str()]);
        read_citations(text, &scans);
        scans.iter().map(|scan| scan.looks.get()).sum::<usize>()
      };
      for phrase in repeated_phrases_of(rules) {
        let length = phrase.chars().count() * STRETCH;
        let [one, two, three] =
          [1, 2, 3].map(|stretches| looks_at(&phrase.repeat(STRETCH * stretches)));
        assert!(
          three <= MAX_LOOKS_PER_CHARACTER * length * 3,
          "{language}: {phrase:?} over and over took {three} looks"
        );
        assert!(
          (three - two) * 10 <= (two - one) * 11,
          "{language}: {phrase:?} over and over took {one}, {two}, {three} looks"
        );
      }
    }
  }

  /// What one language's lists and citations are made of.
  fn repeated_phrases_of(rules: &LanguageRules) -> BTreeSet<String> {
    let words = number_words_of(rules);
    let numbers = ["1", "1.", "(1)", "a"]
      .into_iter()
      .chain(words.last().map(|(word, _)| word.as_str()));
    let labels = rules
      .units
      .iter()
      .flat_map(|unit| unit.spoken.first().into_iter().chain(&unit.written))
      .collect::<BTreeSet<_>>();
    let mut phrases = BTreeSet::new();
    for number in numbers {
      phrases.extend([format!("{number} "), format!("{number}, ")]);
      phrases.extend(
        rules
          .joiners
          .iter()
          .map(|joiner| format!("{number} {joiner} ")),
      );
    }
    for label in labels {
      for number in ["1", "1."] {
        phrases.extend([format!("{label} {number} "), format!("{number} {label} ")]);
      }
    }
    phrases
  }

  /// Every unit and division of a language whose number follows it, counted by a word
  /// and by digits, and another counted right after it.
  #[test]
  fn counted_units_in_a_row_never_change() {
    for (language, rules) in &rules_file().languages {
      if rules
        .units
        .iter()
        .any(|unit| matches!(unit.layout, Layout::LabelLast {}))
      {
        continue;
      }
      let words = number_words_of(rules);
      let word = words
        .iter()
        .find(|(_, part)| part.names == Names::HowMany && part.value == 5)
        .map_or("5", |(word, _)| word.as_str());
      let units = rules
        .units
        .iter()
        .flat_map(|unit| &unit.spoken)
        .chain(&rules.divisions.spoken)
        .chain(&rules.divisions.counted)
        .collect::<BTreeSet<_>>();
      for (first, second) in units.iter().zip(units.iter().cycle().skip(1)) {
        let text =
          format!("{word} {first} 3 {second} {word} {first}, 999 {second} {word}");
        assert_eq!(write_citations(&text, &[language]), text);
      }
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
      write("paragraf dva", CitationForm::Written, &["en", "ja"]),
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
