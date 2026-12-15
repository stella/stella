//! The member's matter rules and the weights this computer learned from their
//! confirmed entries (`apps/desktop/src/activity/matter-learning.ts` computes
//! them), for the activity window. Held only in the account's encrypted
//! activity store, never sent anywhere, and naming matters by id only. Each
//! save names the revision it read, so the activity window and Settings
//! (`activity_matter_rules`) never overwrite each other.
//!
//! Nothing is learned from what `detail_scrub` replaces. A rule the
//! member wrote is never changed for it: Settings asks them to review it.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::{
  activity::{self, ActivityAppState},
  activity_commands::lock_error,
  activity_store::ActivityStore,
  detail_scrub::{self, SCRUB_VERSION},
  local_window::{ActivityAccountFeature, ActivityCaller, LocalCaller},
};

// The bounds `MATTER_LEARNING_LIMITS` in `matter-learning.ts` states.
const MAX_RULES: usize = 200;
const MAX_LEARNED: usize = 5000;
const MAX_TALLIES: usize = 500;
const MAX_VALUE_CHARS: usize = 512;
const MAX_TOKEN_CHARS: usize = 128;
const MAX_ID_BYTES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatterRuleField {
  Title,
  DocumentPath,
  BrowserHost,
  App,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatterRuleOp {
  Contains,
  StartsWith,
  Domain,
  /// One document, by its whole path.
  Equals,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TallyStatus {
  Counting,
  Declined,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MatterRule {
  id: String,
  field: MatterRuleField,
  op: MatterRuleOp,
  value: String,
  matter_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LearnedAssociation {
  token: String,
  matter_id: String,
  weight: f64,
  at_ms: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceTally {
  field: MatterRuleField,
  op: MatterRuleOp,
  value: String,
  matter_id: String,
  count: u32,
  status: TallyStatus,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MatterLearning {
  pub(crate) rules: Vec<MatterRule>,
  learned: Vec<LearnedAssociation>,
  tallies: Vec<EvidenceTally>,
}

/// What the store holds: the learning and the revision every save advances.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMatterLearning {
  pub(crate) revision: u64,
  pub(crate) learning: MatterLearning,
  /// The scrub detectors the learning passed; files written before
  /// scrubbing have 0.
  #[serde(default)]
  pub(crate) scrub_version: u32,
}

impl StoredMatterLearning {
  /// Without what was learned from anything scrubbed now.
  pub(crate) fn brought_current(mut self) -> Self {
    if self.scrub_version < SCRUB_VERSION {
      self.learning.drop_scrubbed();
      self.scrub_version = SCRUB_VERSION;
    }
    self
  }
}

#[cfg(test)]
impl StoredMatterLearning {
  pub fn fixture() -> Self {
    Self {
      revision: 3,
      learning: MatterLearning {
        rules: vec![MatterRule {
          id: "rule".into(),
          field: MatterRuleField::DocumentPath,
          op: MatterRuleOp::StartsWith,
          value: "/Matters/2024-017/".into(),
          matter_id: "00000000-0000-4000-8000-000000000001".into(),
        }],
        learned: vec![LearnedAssociation {
          token: "přístavba".into(),
          matter_id: "00000000-0000-4000-8000-000000000001".into(),
          weight: 1.5,
          at_ms: 1_790_000_000_000.0,
        }],
        tallies: vec![],
      },
      scrub_version: SCRUB_VERSION,
    }
  }
}

fn is_valid_id(id: &str) -> bool {
  !id.is_empty() && id.len() <= MAX_ID_BYTES && !id.chars().any(char::is_control)
}

fn is_valid_value(value: &str, max_chars: usize) -> bool {
  !value.trim().is_empty()
    && value.chars().count() <= max_chars
    && !value.chars().any(char::is_control)
}

fn valid_rule_pattern(field: MatterRuleField, op: MatterRuleOp, value: &str) -> bool {
  if !is_valid_value(value, MAX_VALUE_CHARS) {
    return false;
  }
  match (field, op) {
    (MatterRuleField::BrowserHost, MatterRuleOp::Domain) => {
      crate::browser_host::is_canonical_host(value)
    }
    (MatterRuleField::BrowserHost, _) | (_, MatterRuleOp::Domain) => false,
    (MatterRuleField::DocumentPath, MatterRuleOp::Equals) => true,
    (_, MatterRuleOp::Equals) => false,
    _ => true,
  }
}

pub(crate) fn validate_rules(rules: &[MatterRule]) -> Result<(), String> {
  let valid = rules.len() <= MAX_RULES
    && rules.iter().all(|rule| {
      is_valid_id(&rule.id)
        && is_valid_id(&rule.matter_id)
        && valid_rule_pattern(rule.field, rule.op, &rule.value)
    });
  if valid {
    Ok(())
  } else {
    Err("invalid matter rules".into())
  }
}

/// Whether scrubbing changes what `value` names in `field`. App names and
/// site hosts are never scrubbed.
fn names_a_hit(field: MatterRuleField, value: &str) -> bool {
  match field {
    MatterRuleField::Title => detail_scrub::title_has_hit(value),
    MatterRuleField::DocumentPath => detail_scrub::document_has_hit(value),
    MatterRuleField::App | MatterRuleField::BrowserHost => false,
  }
}

impl MatterLearning {
  /// Drops the words and tallies learned from a credential or account
  /// number: scrubbed titles never show them again. Rules stay as the
  /// member wrote them.
  fn drop_scrubbed(&mut self) {
    self
      .learned
      .retain(|association| !detail_scrub::is_scrubbed_word(&association.token));
    self
      .tallies
      .retain(|tally| !names_a_hit(tally.field, &tally.value));
  }

  /// The member's rules that name a credential or account number, which
  /// scrubbed details no longer show: Settings asks to review them.
  pub(crate) fn rules_to_review(&self) -> Vec<String> {
    self
      .rules
      .iter()
      .filter(|rule| names_a_hit(rule.field, &rule.value))
      .map(|rule| rule.id.clone())
      .collect()
  }

  fn validate(&self) -> Result<(), String> {
    validate_rules(&self.rules)?;
    let learned = self.learned.len() <= MAX_LEARNED
      && self.learned.iter().all(|association| {
        is_valid_id(&association.matter_id)
          && is_valid_value(&association.token, MAX_TOKEN_CHARS)
          && association.weight.is_finite()
          && association.weight >= 0.0
          && association.at_ms.is_finite()
      });
    let tallies = self.tallies.len() <= MAX_TALLIES
      && self.tallies.iter().all(|tally| {
        is_valid_id(&tally.matter_id)
          && valid_rule_pattern(tally.field, tally.op, &tally.value)
      });
    if learned && tallies {
      Ok(())
    } else {
      Err("invalid matter learning".into())
    }
  }
}

/// A read of the learning. `Unavailable` when history is not kept in the
/// encrypted store (memory only, or being recovered): nothing is learned
/// then, and nothing is read as empty in its place.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatterLearningRead {
  Stored {
    revision: u64,
    learning: MatterLearning,
  },
  Unavailable,
}

/// A save's outcome: `Conflict` when another window saved since the read the
/// change was made from; the caller reads again and reapplies its change.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MatterLearningSave {
  Saved { revision: u64 },
  Conflict,
  Unavailable,
}

pub(crate) fn read<F: ActivityAccountFeature>(
  app: &AppHandle,
  state: &ActivityAppState,
  caller: &LocalCaller<F>,
) -> Result<Option<StoredMatterLearning>, String> {
  // Saves replace the file whole, so a read needs no lock once it has the
  // store.
  let store = {
    let manager = state.lock().map_err(lock_error)?;
    caller.require_current(app)?;
    manager.require_caller(caller)?;
    manager.encrypted_store().cloned()
  };
  let Some(store) = store else {
    return Ok(None);
  };
  let stored =
    store
      .load_matter_learning_checked()
      .map_err(crate::logging::with_cause_logged(
        "matter learning is unavailable",
      ))?;
  Ok(Some(stored.unwrap_or_default()))
}

/// Applies `change` to the stored learning if it is still at `revision`.
/// The caller holds the activity lock, so no other save interleaves.
fn save_locked(
  store: &ActivityStore,
  revision: u64,
  change: impl FnOnce(&mut MatterLearning),
) -> Result<MatterLearningSave, String> {
  let mut stored = store
    .load_matter_learning_checked()
    .map_err(crate::logging::with_cause_logged(
      "matter learning is unavailable",
    ))?
    .unwrap_or_default();
  if stored.revision != revision {
    return Ok(MatterLearningSave::Conflict);
  }
  change(&mut stored.learning);
  stored.learning.drop_scrubbed();
  stored.learning.validate()?;
  stored.revision += 1;
  store.save_matter_learning(&stored)?;
  Ok(MatterLearningSave::Saved {
    revision: stored.revision,
  })
}

pub(crate) fn save<F: ActivityAccountFeature>(
  app: &AppHandle,
  state: &ActivityAppState,
  caller: &LocalCaller<F>,
  revision: u64,
  change: impl FnOnce(&mut MatterLearning),
) -> Result<MatterLearningSave, String> {
  let outcome = {
    let manager = state.lock().map_err(lock_error)?;
    caller.require_current(app)?;
    manager.require_caller(caller)?;
    match manager.encrypted_store() {
      Some(store) => save_locked(store, revision, change)?,
      None => MatterLearningSave::Unavailable,
    }
  };
  if matches!(outcome, MatterLearningSave::Saved { .. }) {
    activity::emit_changed(app);
  }
  Ok(outcome)
}

#[tauri::command]
pub fn activity_get_matter_learning(
  caller: ActivityCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
) -> Result<MatterLearningRead, String> {
  Ok(match read(&app, &state, &caller)? {
    Some(stored) => MatterLearningRead::Stored {
      revision: stored.revision,
      learning: stored.learning,
    },
    None => MatterLearningRead::Unavailable,
  })
}

#[tauri::command]
pub fn activity_save_matter_learning(
  caller: ActivityCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  revision: u64,
  learning: MatterLearning,
) -> Result<MatterLearningSave, String> {
  learning.validate()?;
  save(&app, &state, &caller, revision, |stored| *stored = learning)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn learning_crosses_the_boundary_as_the_desktop_spells_it() {
    let stored = StoredMatterLearning::fixture();
    let json = serde_json::to_value(&stored).unwrap();
    assert_eq!(json["learning"]["rules"][0]["field"], "documentPath");
    assert_eq!(json["learning"]["rules"][0]["op"], "startsWith");
    assert_eq!(json["learning"]["learned"][0]["atMs"], 1_790_000_000_000.0);
    let parsed: StoredMatterLearning = serde_json::from_value(json).unwrap();
    assert_eq!(parsed, stored);
  }

  #[test]
  fn a_save_never_keeps_a_word_learned_from_an_account_number() {
    let root = std::env::temp_dir()
      .join(format!("stella-matter-learning-{}", uuid::Uuid::new_v4()));
    let store = ActivityStore::new([7; 32], root.clone());
    store
      .save_matter_learning(&StoredMatterLearning::fixture())
      .unwrap();
    let rule = MatterRule {
      id: "card".into(),
      field: MatterRuleField::Title,
      op: MatterRuleOp::Contains,
      value: "Úhrada 4000 0000 0000 0002".into(),
      matter_id: "00000000-0000-4000-8000-000000000001".into(),
    };
    let outcome = save_locked(&store, 3, |learning| {
      learning.learned.push(LearnedAssociation {
        token: "4000000000000002".into(),
        ..learning.learned[0].clone()
      });
      learning.rules.push(rule.clone());
    })
    .unwrap();
    assert_eq!(outcome, MatterLearningSave::Saved { revision: 4 });
    let saved = store.load_matter_learning_checked().unwrap().unwrap();
    assert_eq!(
      saved.learning.learned,
      StoredMatterLearning::fixture().learning.learned
    );
    // The member's rule is kept as written, and flagged.
    assert_eq!(saved.learning.rules.last(), Some(&rule));
    assert_eq!(saved.learning.rules_to_review(), ["card"]);
    ActivityStore::remove(&root).unwrap();
  }

  #[test]
  fn oversized_or_malformed_learning_is_refused() {
    let mut learning = StoredMatterLearning::fixture().learning;
    assert!(learning.validate().is_ok());
    learning.learned[0].weight = f64::NAN;
    assert!(learning.validate().is_err());
    let mut learning = StoredMatterLearning::fixture().learning;
    learning.rules[0].value = " ".into();
    assert!(learning.validate().is_err());
    let rule = learning.rules[0].clone();
    assert!(validate_rules(&vec![rule; MAX_RULES + 1]).is_err());
    assert!(
      serde_json::from_value::<MatterLearning>(serde_json::json!({
        "rules": [], "learned": [], "tallies": [], "titles": []
      }))
      .is_err()
    );
  }

  #[test]
  fn an_exact_rule_names_one_document_and_nothing_else() {
    let mut learning = StoredMatterLearning::fixture().learning;
    learning.rules[0].op = MatterRuleOp::Equals;
    assert!(learning.validate().is_ok());
    let rule = learning.rules[0].clone();
    for field in [
      MatterRuleField::Title,
      MatterRuleField::App,
      MatterRuleField::BrowserHost,
    ] {
      assert!(
        validate_rules(&[MatterRule {
          field,
          ..rule.clone()
        }])
        .is_err()
      );
    }
    let json = serde_json::to_value(&rule).unwrap();
    assert_eq!(json["op"], "equals");
  }
}
