//! Ported from screenpipe's crates/screenpipe-core/src/window_pattern.rs at commit 892199f7 (MIT, see NOTICE).

use icu_casemap::CaseMapper;
use icu_normalizer::DecomposingNormalizerBorrowed;
use icu_properties::{
  CodePointMapData, CodePointSetData,
  props::{Diacritic, GeneralCategory, GeneralCategoryGroup},
};
use serde::{Deserialize, Serialize};

use crate::foreground_app::AppExclusion;

const MAX_KEYWORD_BYTES: usize = 512;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedExclusion {
  pub(crate) app: AppExclusion,
  pub(crate) keyword: String,
}

impl ScopedExclusion {
  pub(crate) fn new(app: &AppExclusion, keyword: &str) -> Result<Self, String> {
    let app = AppExclusion::new(&app.identifier, &app.name)
      .ok_or_else(|| "activity application is invalid".to_string())?;
    let keyword = keyword.trim();
    if keyword.len() > MAX_KEYWORD_BYTES
      || keyword.chars().any(char::is_control)
      || comparable(keyword).trim().is_empty()
    {
      return Err("activity title keyword is invalid".to_string());
    }
    Ok(Self {
      app,
      keyword: keyword.into(),
    })
  }

  pub(crate) fn same_rule(&self, other: &Self) -> bool {
    self.app.matches_identifier(&other.app.identifier)
      && comparable(&self.keyword) == comparable(&other.keyword)
  }
}

/// One policy for both platform reads and the preview. A known title is
/// compared as a literal substring. When an app has rules and its title is
/// unavailable, no detail can be retained safely for that sample.
pub(crate) fn hides_details(
  rules: &[ScopedExclusion],
  app_identifier: &str,
  title: Option<&str>,
) -> bool {
  if rules.is_empty() {
    return false;
  }
  let identifier = app_identifier.trim().to_lowercase();
  let mut rules = rules
    .iter()
    .filter(|rule| rule.app.identifier == identifier)
    .peekable();
  if rules.peek().is_none() {
    return false;
  }
  let Some(title) = title else {
    return true;
  };
  let title = comparable(title);
  rules.any(|rule| {
    let keyword = comparable(&rule.keyword);
    !keyword.is_empty() && title.contains(&keyword)
  })
}

/// Text as Activity compares it: case-, accent- and width-insensitive
/// (compatibility decomposition folds full-width forms), so "Ｉｎｃｏｇｎｉｔｏ",
/// "INCOGNITO" and "incognito" compare equal.
pub(crate) fn comparable(value: &str) -> String {
  let diacritics = CodePointSetData::new::<Diacritic>();
  let categories = CodePointMapData::<GeneralCategory>::new();
  let unaccented: String = DecomposingNormalizerBorrowed::new_nfkd()
    .normalize_iter(value.chars())
    .filter(|&character| {
      !(diacritics.contains(character)
        && GeneralCategoryGroup::Mark.contains(categories.get(character)))
    })
    .collect();
  CaseMapper::new().fold_string(&unaccented).into_owned()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn scoped_exclusions_compare_literal_keywords_with_unicode_case_folding() {
    let app = AppExclusion::new("OUTLOOK.EXE", "Microsoft Outlook").unwrap();
    let rules = [
      ScopedExclusion::new(&app, "Straße").unwrap(),
      ScopedExclusion::new(&app, "Osobní").unwrap(),
      ScopedExclusion::new(&app, "#jednání").unwrap(),
    ];
    assert!(hides_details(
      &rules,
      "Outlook.exe",
      Some("STRASSE – Pošta")
    ));
    assert!(hides_details(
      &rules,
      "outlook.exe",
      Some("OSOBNI\u{301} – Pošta")
    ));
    assert!(hides_details(
      &rules,
      "outlook.exe",
      Some("Poznámky k #JEDNÁNÍ")
    ));
    assert!(!hides_details(
      &rules,
      "outlook.exe",
      Some("Poznámky k jednání")
    ));
    assert!(!hides_details(
      &rules,
      "other-outlook.exe",
      Some("OSOBNÍ – Pošta")
    ));
    assert!(ScopedExclusion::new(&app, "  \u{301}  ").is_err());
  }
}
