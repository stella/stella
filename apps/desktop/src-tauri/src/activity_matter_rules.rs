//! The member's matter rules and local preview evidence for Settings.
//! Learned weights remain with the activity window (`activity_matter_learning`).

use std::collections::BTreeMap;

use chrono::DateTime;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::{
  activity::{self, ActivityAppState, ActivitySegment},
  activity_commands::lock_error,
  activity_matter_learning::{
    MatterLearningSave, MatterRule, read, save, validate_rules,
  },
  local_window::ActivitySettingsCaller,
};

/// The rules alone, for Settings: never the learned weights, which come from
/// window titles.
#[derive(Debug, Serialize)]
#[serde(
  tag = "type",
  rename_all = "camelCase",
  rename_all_fields = "camelCase"
)]
pub enum MatterRulesRead {
  Stored {
    revision: u64,
    rules: Vec<MatterRule>,
    /// Rules that name a credential or account number, which recorded
    /// details no longer show.
    review_rule_ids: Vec<String>,
  },
  Unavailable,
}

#[tauri::command]
pub fn activity_get_matter_rules(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
) -> Result<MatterRulesRead, String> {
  Ok(match read(&app, &state, &caller)? {
    Some(stored) => MatterRulesRead::Stored {
      revision: stored.revision,
      review_rule_ids: stored.learning.rules_to_review(),
      rules: stored.learning.rules,
    },
    None => MatterRulesRead::Unavailable,
  })
}

/// Replaces the rules only; what was learned stays.
#[tauri::command]
pub fn activity_save_matter_rules(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  revision: u64,
  rules: Vec<MatterRule>,
) -> Result<MatterLearningSave, String> {
  validate_rules(&rules)?;
  save(&app, &state, &caller, revision, |stored| {
    stored.rules = rules;
  })
}

/// Local rule evidence and duration only. Settings does not need the timeline,
/// matter ids, or evidence from protected ranges to run the preview.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatterRulePreviewDay {
  evidence: Vec<PreviewEvidence>,
  protected_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewEvidence {
  app: String,
  title: Option<String>,
  document_path: Option<String>,
  browser_host: Option<String>,
  duration_ms: i64,
}

impl MatterRulePreviewDay {
  pub(crate) fn from_day<'a>(
    segments: Vec<ActivitySegment>,
    protected: impl Iterator<Item = (&'a String, &'a String)>,
    capture_details: bool,
  ) -> Result<Self, String> {
    let ranges = protected
      .map(|(start, end)| Ok((preview_instant(start)?, preview_instant(end)?)))
      .collect::<Result<Vec<_>, String>>()?;
    let ranges = merge_protected_ranges(ranges);
    let mut durations = BTreeMap::new();
    let mut protected_ms = 0;
    for segment in segments {
      let start = segment.start.timestamp_millis();
      let end = segment.end.timestamp_millis();
      if end <= start {
        continue;
      }
      let duration = end - start;
      let protected = if segment
        .matter_id
        .as_deref()
        .is_some_and(|id| !id.is_empty())
      {
        duration
      } else {
        let first = ranges.partition_point(|&(_, range_end)| range_end <= start);
        ranges[first..]
          .iter()
          .take_while(|&&(range_start, _)| range_start < end)
          .map(|&(range_start, range_end)| end.min(range_end) - start.max(range_start))
          .sum()
      };
      protected_ms += protected;
      if protected < duration {
        let (title, document_path, browser_host) = if capture_details {
          (segment.window_title, segment.document, segment.browser_host)
        } else {
          (None, None, None)
        };
        *durations
          .entry((segment.app_name, title, document_path, browser_host))
          .or_default() += duration - protected;
      }
    }
    let evidence = durations
      .into_iter()
      .map(
        |((app, title, document_path, browser_host), duration_ms)| PreviewEvidence {
          app,
          title,
          document_path,
          browser_host,
          duration_ms,
        },
      )
      .collect();
    Ok(Self {
      evidence,
      protected_ms,
    })
  }
}

fn preview_instant(value: &str) -> Result<i64, String> {
  DateTime::parse_from_rfc3339(value)
    .map(|instant| instant.timestamp_millis())
    .map_err(|error| format!("activity preview range is invalid: {error}"))
}

fn merge_protected_ranges(mut ranges: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
  ranges.sort_unstable();
  let mut merged: Vec<(i64, i64)> = Vec::new();
  for (start, end) in ranges {
    if end <= start {
      continue;
    }
    if let Some(last) = merged.last_mut()
      && last.1 >= start
    {
      last.1 = last.1.max(end);
    } else {
      merged.push((start, end));
    }
  }
  merged
}

#[tauri::command]
pub fn activity_get_matter_rule_preview_day(
  caller: ActivitySettingsCaller,
  app: AppHandle,
  state: State<'_, ActivityAppState>,
  date: String,
) -> Result<MatterRulePreviewDay, String> {
  let date = activity::parse_date(&date)?;
  let manager = state.lock().map_err(lock_error)?;
  caller.require_current(&app)?;
  manager.require_caller(&caller)?;
  manager.matter_rule_preview_day(date)
}

#[cfg(test)]
mod tests {
  use super::*;
  use chrono::Utc;

  #[test]
  fn preview_excludes_protected_ranges_and_aggregates_remaining_evidence() {
    let at = |minute| format!("2026-03-10T09:{minute:02}:00Z");
    let segment =
      |start, end, title: &str, matter_id: Option<String>| ActivitySegment {
        app_identifier: "com.microsoft.Word".into(),
        app_name: "Microsoft Word".into(),
        window_title: Some(title.into()),
        document: Some("/Hartwell/Lease.docx".into()),
        browser_host: None,
        matter_id,
        call: false,
        start: at(start).parse::<DateTime<Utc>>().unwrap(),
        end: at(end).parse::<DateTime<Utc>>().unwrap(),
      };
    let segments = [
      segment(0, 20, "Hartwell lease renewal", None),
      segment(20, 25, "Hartwell lease renewal", None),
      segment(25, 30, "Hartwell signed amendment", Some("lease".into())),
    ];
    // Manual assignment and receipt overlap. The overlap counts only once.
    let protected = [(at(2), at(8)), (at(6), at(11)), (at(15), at(20))];
    for capture_details in [true, false] {
      let preview = MatterRulePreviewDay::from_day(
        segments.to_vec(),
        protected.iter().map(|(start, end)| (start, end)),
        capture_details,
      )
      .unwrap();
      assert_eq!(preview.protected_ms, 19 * 60_000);
      assert_eq!(preview.evidence.len(), 1);
      let evidence = &preview.evidence[0];
      assert_eq!(evidence.duration_ms, 11 * 60_000);
      assert_eq!(
        evidence.title.as_deref(),
        capture_details.then_some("Hartwell lease renewal")
      );
      assert_eq!(
        evidence.document_path.as_deref(),
        capture_details.then_some("/Hartwell/Lease.docx")
      );
    }
  }
}
