//! Ported from Dayflow's Dayflow/Dayflow/App/PauseManager.swift at commit d0d167c9 (MIT, see NOTICE).

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

use crate::activity_capture::{CaptureRecords, StopReason};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PauseDuration {
  #[serde(rename = "fifteenMinutes")]
  Fifteen,
  #[serde(rename = "thirtyMinutes")]
  Thirty,
  #[serde(rename = "sixtyMinutes")]
  Sixty,
}

impl PauseDuration {
  pub(crate) const ALL: [Self; 3] = [Self::Fifteen, Self::Thirty, Self::Sixty];

  pub(crate) const fn minutes(self) -> i64 {
    match self {
      Self::Fifteen => 15,
      Self::Thirty => 30,
      Self::Sixty => 60,
    }
  }

  pub(crate) const fn tray_action(self) -> &'static str {
    match self {
      Self::Fifteen => "activity-pause-15",
      Self::Thirty => "activity-pause-30",
      Self::Sixty => "activity-pause-60",
    }
  }

  pub(crate) fn ending_at(self, now: DateTime<Utc>) -> Pause {
    Pause::Timed {
      resume_at: now + TimeDelta::minutes(self.minutes()),
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
  tag = "type",
  rename_all = "camelCase",
  rename_all_fields = "camelCase"
)]
pub(crate) enum Pause {
  Timed { resume_at: DateTime<Utc> },
  Manual { reason: StopReason },
}

impl Pause {
  pub(crate) fn is_due(self, now: DateTime<Utc>) -> bool {
    matches!(self, Self::Timed { resume_at } if now >= resume_at)
  }
}

/// One account's pause metadata. It lives with the local capture decision so
/// expiry can consume it even when the encrypted timeline cannot be opened.
pub(crate) struct AccountPause {
  pub(crate) namespace: String,
  pub(crate) state: Option<Pause>,
  records: CaptureRecords,
  /// A failed cancellation must keep the recorder paused and retry the write,
  /// even if eligibility changes before the retry.
  pub(crate) pending_cancellation: Option<StopReason>,
}

impl AccountPause {
  pub(crate) fn load(
    records: CaptureRecords,
    namespace: String,
  ) -> Result<Self, String> {
    let state = records.load_pause(&namespace)?;
    Ok(Self {
      namespace,
      state,
      records,
      pending_cancellation: None,
    })
  }

  pub(crate) fn set(&mut self, state: Option<Pause>) -> Result<(), String> {
    if self.state != state || self.pending_cancellation.is_some() {
      self.records.save_pause(&self.namespace, state)?;
      self.state = state;
      self.pending_cancellation = None;
    }
    Ok(())
  }

  pub(crate) fn keep_manual(&mut self, reason: StopReason) {
    let state = Pause::Manual { reason };
    if self.set(Some(state)).is_err() {
      self.state = Some(state);
      self.pending_cancellation = Some(reason);
      tracing::warn!("activity pause could not be saved");
    }
  }

  pub(crate) fn retry(&mut self) {
    if let Some(reason) = self.pending_cancellation
      && self.set(Some(Pause::Manual { reason })).is_err()
    {
      tracing::debug!("activity pause save is still pending");
    }
  }
}
