//! Which server-gated desktop features exist right now, and why one is off.
//!
//! The decision lives in memory only and starts undecided: a feature is on
//! only after the server said `enabled` for the linked account in this
//! process. This module holds no network code; `feature_access` reads
//! decisions and writes them here, and features read them without reaching
//! the network.

use std::{collections::HashSet, num::NonZeroUsize, sync::RwLock};

use chrono::{DateTime, Utc};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DesktopFeature {
  ActivityTimeline,
  Dictation,
  /// Transcription by stella AI; the audio leaves the computer.
  DictationCloud,
  /// Transcription models whose provider keeps the audio. The server lists
  /// and refuses them; the desktop only refreshes its model list.
  DictationRetainingModels,
  LocalAgents,
}

impl DesktopFeature {
  pub const ALL: &'static [Self] = &[
    Self::ActivityTimeline,
    Self::Dictation,
    Self::DictationCloud,
    Self::DictationRetainingModels,
    Self::LocalAgents,
  ];

  /// The identifier the feature-access contract uses.
  pub const fn id(self) -> &'static str {
    match self {
      Self::ActivityTimeline => "activity-timeline",
      Self::Dictation => "desktop-dictation",
      Self::DictationCloud => "desktop-dictation-cloud",
      Self::DictationRetainingModels => "desktop-dictation-retaining-models",
      Self::LocalAgents => "local-agents",
    }
  }

  pub fn from_id(id: &str) -> Option<Self> {
    Self::ALL.iter().copied().find(|feature| feature.id() == id)
  }
}

/// Whether the member's role may use AI, for AI this computer runs itself:
/// the API checks the same permission for what goes through it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AiUse {
  /// A successful feature response predating the AI role field.
  ServerUpdate,
  /// Nothing says so yet: not read, or not answered.
  #[default]
  Unknown,
  Permitted,
  Withheld,
}

impl AiUse {
  /// Anything but the two answers the contract names says nothing.
  pub fn from_status(status: &str) -> Self {
    match status {
      "permitted" => Self::Permitted,
      "withheld" => Self::Withheld,
      _ => Self::Unknown,
    }
  }
}

/// What one read learned about the linked account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccountDecision {
  /// No account is linked.
  SignedOut,
  /// The saved link cannot be used until the member links again: this
  /// computer's device proof is gone, or the server refused the credential.
  /// The namespace is known when the saved account could be read.
  ReconnectNeeded { namespace: Option<String> },
  /// The saved account was read but the server was not reached since it was
  /// linked or the app started. Nothing is enabled; a feature that may act
  /// on a remembered grant (Activity's local recording) decides for itself.
  Unconfirmed {
    namespace: String,
    expires_at: DateTime<Utc>,
  },
  /// The server answered for this account. A feature it did not enable is
  /// not available.
  Answered {
    namespace: String,
    expires_at: DateTime<Utc>,
    enabled: HashSet<DesktopFeature>,
    ai_use: AiUse,
  },
}

/// Why a feature is off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OffReason {
  /// Nothing has been read for the current account yet.
  Undecided,
  /// Managed policy turned it off, whatever the server decides.
  BlockedByPolicy,
  /// No account is linked, or its credential expired.
  SignedOut,
  ReconnectNeeded,
  /// The server did not enable it for this account.
  NotAvailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeatureAccess {
  Enabled,
  Off(OffReason),
}

/// Whether agents may work on this computer, read from the account decision.
/// They are started and ended by this one value (`desktop_runner::lifecycle`),
/// never by a notice that something changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AgentAccess {
  /// On, for the account this namespace names.
  On { account: String },
  /// Off: turned off, not available to the account, signed out, needs
  /// reconnecting, or blocked by policy.
  Off,
  /// Nothing was read for the account yet, or the server that would say was
  /// not reached. Ends nothing and starts nothing new.
  NotKnown,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum AccountPhase {
  #[default]
  Ready,
  Changing {
    pending: NonZeroUsize,
  },
}

#[derive(Default)]
enum Decision {
  #[default]
  Undecided,
  Read(AccountDecision),
}

#[derive(Default)]
struct GateState {
  phase: AccountPhase,
  generation: u64,
  /// A refresh already under way at a refusal cannot confirm AI use.
  ai_revision: u64,
  decision: Decision,
  /// The features last reported as on. A decision lapses with its credential
  /// without being installed, so changes are reported against what was
  /// applied, not against the old decision read now.
  applied: HashSet<DesktopFeature>,
  /// Off by managed policy, whatever the server decides.
  blocked: HashSet<DesktopFeature>,
}

impl GateState {
  fn access(&self, feature: DesktopFeature, now: DateTime<Utc>) -> FeatureAccess {
    if self.blocked.contains(&feature) {
      return FeatureAccess::Off(OffReason::BlockedByPolicy);
    }
    match &self.decision {
      Decision::Undecided => FeatureAccess::Off(OffReason::Undecided),
      Decision::Read(AccountDecision::SignedOut) => {
        FeatureAccess::Off(OffReason::SignedOut)
      }
      Decision::Read(AccountDecision::ReconnectNeeded { .. }) => {
        FeatureAccess::Off(OffReason::ReconnectNeeded)
      }
      Decision::Read(AccountDecision::Unconfirmed { expires_at, .. }) => {
        if *expires_at <= now {
          FeatureAccess::Off(OffReason::SignedOut)
        } else {
          FeatureAccess::Off(OffReason::Undecided)
        }
      }
      Decision::Read(AccountDecision::Answered {
        expires_at,
        enabled,
        ..
      }) => {
        if *expires_at <= now {
          FeatureAccess::Off(OffReason::SignedOut)
        } else if enabled.contains(&feature) {
          FeatureAccess::Enabled
        } else {
          FeatureAccess::Off(OffReason::NotAvailable)
        }
      }
    }
  }

  fn agent_access(&self, now: DateTime<Utc>) -> AgentAccess {
    const AGENTS: DesktopFeature = DesktopFeature::LocalAgents;
    if self.blocked.contains(&AGENTS) {
      return AgentAccess::Off;
    }
    match &self.decision {
      Decision::Undecided | Decision::Read(AccountDecision::Unconfirmed { .. }) => {
        AgentAccess::NotKnown
      }
      Decision::Read(
        AccountDecision::SignedOut | AccountDecision::ReconnectNeeded { .. },
      ) => AgentAccess::Off,
      Decision::Read(AccountDecision::Answered {
        namespace,
        expires_at,
        enabled,
        ..
      }) => {
        if !enabled.contains(&AGENTS) {
          AgentAccess::Off
        } else if *expires_at <= now {
          // The credential lapsed while no server could renew or refuse it.
          AgentAccess::NotKnown
        } else {
          AgentAccess::On {
            account: namespace.clone(),
          }
        }
      }
    }
  }

  fn ai_use(&self, now: DateTime<Utc>) -> AiUse {
    match &self.decision {
      Decision::Read(AccountDecision::Answered {
        expires_at, ai_use, ..
      }) if *expires_at > now => *ai_use,
      Decision::Undecided | Decision::Read(_) => AiUse::Unknown,
    }
  }

  fn namespace(&self) -> Option<&String> {
    match &self.decision {
      Decision::Undecided | Decision::Read(AccountDecision::SignedOut) => None,
      Decision::Read(AccountDecision::ReconnectNeeded { namespace }) => {
        namespace.as_ref()
      }
      Decision::Read(
        AccountDecision::Answered { namespace, .. }
        | AccountDecision::Unconfirmed { namespace, .. },
      ) => Some(namespace),
    }
  }

  fn credential_expiry(&self) -> Option<DateTime<Utc>> {
    match &self.decision {
      Decision::Undecided
      | Decision::Read(
        AccountDecision::SignedOut | AccountDecision::ReconnectNeeded { .. },
      ) => None,
      Decision::Read(
        AccountDecision::Answered { expires_at, .. }
        | AccountDecision::Unconfirmed { expires_at, .. },
      ) => Some(*expires_at),
    }
  }
}

#[derive(Default)]
pub struct FeatureGates(RwLock<GateState>, tokio::sync::Notify);

impl FeatureGates {
  pub fn blocking(blocked: HashSet<DesktopFeature>) -> Self {
    Self(
      RwLock::new(GateState {
        blocked,
        ..GateState::default()
      }),
      tokio::sync::Notify::new(),
    )
  }

  /// Whether the feature is on and, when it is off, why.
  pub fn access_at(
    &self,
    feature: DesktopFeature,
    now: DateTime<Utc>,
  ) -> FeatureAccess {
    self
      .0
      .read()
      .map_or(FeatureAccess::Off(OffReason::Undecided), |state| {
        state.access(feature, now)
      })
  }

  /// Keep an account or policy transition from racing a timed resume.
  pub(crate) fn with_access_at<T>(
    &self,
    feature: DesktopFeature,
    now: DateTime<Utc>,
    apply: impl FnOnce(FeatureAccess, Option<(u64, String)>) -> T,
  ) -> Option<T> {
    let state = self.0.read().ok()?;
    if state.phase != AccountPhase::Ready {
      return None;
    }
    let binding = state
      .namespace()
      .map(|name| (state.generation, name.clone()));
    Some(apply(state.access(feature, now), binding))
  }

  pub fn access(&self, feature: DesktopFeature) -> FeatureAccess {
    self.access_at(feature, Utc::now())
  }

  /// Whether the linked account's role may use AI; unknown whenever that
  /// cannot be read or its credential expired.
  pub fn ai_use(&self) -> AiUse {
    self.ai_use_at(Utc::now())
  }

  fn ai_use_at(&self, now: DateTime<Utc>) -> AiUse {
    self
      .0
      .read()
      .map_or(AiUse::Unknown, |state| state.ai_use(now))
  }

  /// Off whenever the decision cannot be read or its account expired.
  pub fn is_enabled(&self, feature: DesktopFeature) -> bool {
    self.access(feature) == FeatureAccess::Enabled
  }

  pub(crate) fn agent_access(&self) -> AgentAccess {
    self.agent_access_at(Utc::now())
  }

  fn agent_access_at(&self, now: DateTime<Utc>) -> AgentAccess {
    // A poisoned lock says nothing about the account.
    self
      .0
      .read()
      .map_or(AgentAccess::NotKnown, |state| state.agent_access(now))
  }

  pub fn generation(&self) -> Option<u64> {
    self.0.read().ok().map(|state| state.generation)
  }

  pub fn account_binding(&self, feature: DesktopFeature) -> Option<(u64, String)> {
    let state = self.0.read().ok()?;
    if state.access(feature, Utc::now()) != FeatureAccess::Enabled {
      return None;
    }
    Some((state.generation, state.namespace()?.clone()))
  }

  /// The account the last decision was read for, whether or not it enables
  /// anything. It names a local data namespace and grants no access.
  pub fn namespace(&self) -> Option<String> {
    self.0.read().ok()?.namespace().cloned()
  }

  /// The current generation and the account the last decision was read for,
  /// while no account change is under way. It names local data only and
  /// grants no server access.
  pub fn local_binding(&self) -> Option<(u64, String)> {
    let state = self.0.read().ok()?;
    if state.phase != AccountPhase::Ready {
      return None;
    }
    Some((state.generation, state.namespace()?.clone()))
  }

  /// When the credential the last decision was read with expires.
  pub fn credential_expiry(&self) -> Option<DateTime<Utc>> {
    self.0.read().ok()?.credential_expiry()
  }

  /// Closing access and superseding in-flight requests is one atomic change.
  pub fn invalidate(&self) -> Option<String> {
    let mut state = self.0.write().ok()?;
    let namespace = state.namespace().cloned();
    let pending = match state.phase {
      AccountPhase::Ready => NonZeroUsize::MIN,
      AccountPhase::Changing { pending } => pending
        .checked_add(1)
        .expect("account unload count is representable"),
    };
    state.phase = AccountPhase::Changing { pending };
    state.generation = state.generation.wrapping_add(1);
    state.decision = Decision::Undecided;
    state.applied.clear();
    namespace
  }

  /// New-account decisions remain closed until readable feature state has
  /// been unloaded, including periodic refreshes already in progress.
  pub fn finish_account_change(&self) {
    if let Ok(mut state) = self.0.write() {
      state.phase = match state.phase {
        AccountPhase::Changing { pending } => NonZeroUsize::new(pending.get() - 1)
          .map_or(AccountPhase::Ready, |pending| AccountPhase::Changing {
            pending,
          }),
        AccountPhase::Ready => AccountPhase::Ready,
      };
    }
  }

  /// A rejected, superseded read must not wake a dictation waiting for a fresh one.
  pub(crate) fn next_decision(&self) -> impl Future<Output = ()> + '_ {
    self.1.notified()
  }

  pub(crate) fn read_version(&self) -> Option<(u64, u64)> {
    let state = self.0.read().ok()?;
    Some((state.generation, state.ai_revision))
  }

  /// One read so a different account's role can never authorize a dictation.
  pub(crate) fn dictation_ai(
    &self,
    binding: &(u64, String),
    audio: bool,
  ) -> Option<AiUse> {
    let state = self.0.read().ok()?;
    let now = Utc::now();
    (state.generation == binding.0
      && state.namespace() == Some(&binding.1)
      && state.access(DesktopFeature::Dictation, now) == FeatureAccess::Enabled
      && (!audio
        || state.access(DesktopFeature::DictationCloud, now) == FeatureAccess::Enabled))
      .then(|| state.ai_use(now))
  }

  /// A forbidden response alone does not identify a role restriction.
  /// Require an answer read after it, without invalidating the account.
  pub(crate) fn question_ai(&self, binding: &(u64, String)) -> bool {
    let Ok(mut state) = self.0.write() else {
      return false;
    };
    if state.generation != binding.0 || state.namespace() != Some(&binding.1) {
      return false;
    }
    let Decision::Read(AccountDecision::Answered { ai_use, .. }) = &mut state.decision
    else {
      return false;
    };
    if *ai_use == AiUse::Permitted {
      *ai_use = AiUse::Unknown;
    }
    state.ai_revision = state.ai_revision.wrapping_add(1);
    true
  }

  #[cfg(test)]
  pub fn install(
    &self,
    generation: u64,
    decision: AccountDecision,
  ) -> Option<Vec<DesktopFeature>> {
    self.install_read((generation, self.read_version()?.1), decision)
  }

  /// Proof-only stand-in for a runner without a signed-in Stella account.
  /// Enables the named features as an answered account decision so feature-gated
  /// desktop flows (such as AI sign-in expiry notices) can run through their
  /// real code paths during Windows proof runs.
  #[cfg(feature = "proof-windows-dictation")]
  pub(crate) fn enable_for_proof(&self, features: HashSet<DesktopFeature>) {
    if let Ok(mut state) = self.0.write() {
      state.decision = Decision::Read(AccountDecision::Answered {
        namespace: "proof".to_owned(),
        expires_at: Utc::now() + chrono::Duration::hours(1),
        enabled: features,
        ai_use: AiUse::Permitted,
      });
      state.phase = AccountPhase::Ready;
    }
  }

  /// A decision can be installed only in the generation that requested it.
  /// An unconfirmed account never replaces an answer: the last decision
  /// stands while the server cannot be reached. Returns the features that
  /// turned on or off.
  pub(crate) fn install_read(
    &self,
    (generation, revision): (u64, u64),
    decision: AccountDecision,
  ) -> Option<Vec<DesktopFeature>> {
    let mut state = self.0.write().ok()?;
    if generation != state.generation
      || revision != state.ai_revision
      || state.phase != AccountPhase::Ready
    {
      return None;
    }
    if matches!(decision, AccountDecision::Unconfirmed { .. })
      && matches!(
        state.decision,
        Decision::Read(
          AccountDecision::SignedOut
            | AccountDecision::ReconnectNeeded { .. }
            | AccountDecision::Answered { .. }
        )
      )
    {
      return Some(Vec::new());
    }
    let now = Utc::now();
    state.decision = Decision::Read(decision);
    let enabled = DesktopFeature::ALL
      .iter()
      .copied()
      .filter(|feature| state.access(*feature, now) == FeatureAccess::Enabled)
      .collect::<HashSet<_>>();
    let changed = DesktopFeature::ALL
      .iter()
      .copied()
      .filter(|feature| state.applied.contains(feature) != enabled.contains(feature))
      .collect();
    state.applied = enabled;
    drop(state);
    self.1.notify_waiters();
    Some(changed)
  }

  #[cfg(test)]
  fn replace(&self, enabled: HashSet<DesktopFeature>) -> Vec<DesktopFeature> {
    self
      .install(self.generation().unwrap(), answered("fixture", enabled))
      .unwrap()
  }
}

#[cfg(test)]
pub(crate) fn answered(
  namespace: &str,
  enabled: HashSet<DesktopFeature>,
) -> AccountDecision {
  AccountDecision::Answered {
    namespace: namespace.into(),
    expires_at: Utc::now() + chrono::Duration::hours(1),
    enabled,
    ai_use: AiUse::Unknown,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn overlapping_account_unloads_keep_decisions_closed_until_all_complete() {
    for pending in 2..=4 {
      let gates = FeatureGates::default();
      for _ in 0..pending {
        let _ = gates.invalidate();
      }
      let generation = gates.generation().unwrap();
      let activity = || HashSet::from([DesktopFeature::ActivityTimeline]);
      for _ in 1..pending {
        gates.finish_account_change();
        assert!(
          gates
            .install(generation, answered("current", activity()))
            .is_none()
        );
        assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
        assert!(
          gates
            .account_binding(DesktopFeature::ActivityTimeline)
            .is_none()
        );
      }
      gates.finish_account_change();
      assert!(
        gates
          .install(generation, answered("current", activity()))
          .is_some()
      );
      assert!(gates.is_enabled(DesktopFeature::ActivityTimeline));
      assert!(
        gates
          .install(generation - 1, answered("stale", activity()))
          .is_none()
      );
    }
  }

  #[test]
  fn features_start_closed_and_report_only_changes() {
    let gates = FeatureGates::default();
    assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
    assert_eq!(
      gates.access(DesktopFeature::ActivityTimeline),
      FeatureAccess::Off(OffReason::Undecided)
    );

    let on = HashSet::from([DesktopFeature::ActivityTimeline]);
    assert_eq!(
      gates.replace(on.clone()),
      [DesktopFeature::ActivityTimeline]
    );
    assert!(gates.is_enabled(DesktopFeature::ActivityTimeline));
    assert!(gates.replace(on).is_empty());
    assert_eq!(
      gates.replace(HashSet::new()),
      [DesktopFeature::ActivityTimeline]
    );
    assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
  }

  #[test]
  fn every_decision_names_why_a_feature_is_off() {
    let now = Utc::now();
    let cases = [
      (AccountDecision::SignedOut, OffReason::SignedOut, None),
      (
        AccountDecision::ReconnectNeeded { namespace: None },
        OffReason::ReconnectNeeded,
        None,
      ),
      (
        AccountDecision::ReconnectNeeded {
          namespace: Some("a".into()),
        },
        OffReason::ReconnectNeeded,
        Some("a"),
      ),
      (
        answered("a", HashSet::from([DesktopFeature::LocalAgents])),
        OffReason::NotAvailable,
        Some("a"),
      ),
      (
        AccountDecision::Answered {
          namespace: "a".into(),
          expires_at: now - chrono::Duration::seconds(1),
          enabled: HashSet::from([DesktopFeature::ActivityTimeline]),
          ai_use: AiUse::Permitted,
        },
        OffReason::SignedOut,
        Some("a"),
      ),
    ];
    for (decision, reason, namespace) in cases {
      let gates = FeatureGates::default();
      gates
        .install(gates.generation().unwrap(), decision.clone())
        .unwrap();
      assert_eq!(
        gates.access_at(DesktopFeature::ActivityTimeline, now),
        FeatureAccess::Off(reason),
        "{decision:?}"
      );
      assert_eq!(gates.namespace().as_deref(), namespace, "{decision:?}");
      assert!(
        gates
          .account_binding(DesktopFeature::ActivityTimeline)
          .is_none()
      );
    }
  }

  #[test]
  fn agents_are_on_or_off_by_an_answer_and_not_known_without_one() {
    let now = Utc::now();
    let later = now + chrono::Duration::hours(1);
    let enabled = HashSet::from([DesktopFeature::LocalAgents]);
    let on = AgentAccess::On {
      account: "a".into(),
    };
    for (decision, access, after_expiry) in [
      (
        AccountDecision::SignedOut,
        AgentAccess::Off,
        AgentAccess::Off,
      ),
      (
        AccountDecision::ReconnectNeeded { namespace: None },
        AgentAccess::Off,
        AgentAccess::Off,
      ),
      (
        AccountDecision::Unconfirmed {
          namespace: "a".into(),
          expires_at: later,
        },
        AgentAccess::NotKnown,
        AgentAccess::NotKnown,
      ),
      (
        AccountDecision::Answered {
          namespace: "a".into(),
          expires_at: later,
          enabled: HashSet::new(),
          ai_use: AiUse::Unknown,
        },
        AgentAccess::Off,
        AgentAccess::Off,
      ),
      (
        AccountDecision::Answered {
          namespace: "a".into(),
          expires_at: later,
          enabled: enabled.clone(),
          ai_use: AiUse::Unknown,
        },
        on.clone(),
        AgentAccess::NotKnown,
      ),
    ] {
      let blocked =
        FeatureGates::blocking(HashSet::from([DesktopFeature::LocalAgents]));
      let gates = FeatureGates::default();
      assert_eq!(gates.agent_access_at(now), AgentAccess::NotKnown);
      for gates in [&gates, &blocked] {
        gates
          .install(gates.generation().unwrap(), decision.clone())
          .unwrap();
      }
      assert_eq!(gates.agent_access_at(now), access, "{decision:?}");
      assert_eq!(gates.agent_access_at(later), after_expiry, "{decision:?}");
      assert_eq!(blocked.agent_access_at(now), AgentAccess::Off);
      // An account change says nothing about the next account.
      gates.invalidate();
      assert_eq!(gates.agent_access_at(now), AgentAccess::NotKnown);
    }
  }

  #[test]
  fn an_unconfirmed_account_names_its_data_but_never_replaces_an_answer() {
    let gates = FeatureGates::default();
    let expires_at = Utc::now() + chrono::Duration::hours(1);
    let unconfirmed = || AccountDecision::Unconfirmed {
      namespace: "a".into(),
      expires_at,
    };
    gates
      .install(gates.generation().unwrap(), unconfirmed())
      .unwrap();
    assert_eq!(
      gates.access(DesktopFeature::ActivityTimeline),
      FeatureAccess::Off(OffReason::Undecided)
    );
    assert_eq!(gates.local_binding(), Some((0, "a".into())));
    assert_eq!(gates.credential_expiry(), Some(expires_at));
    assert!(
      gates
        .account_binding(DesktopFeature::ActivityTimeline)
        .is_none()
    );
    assert_eq!(
      gates.access_at(DesktopFeature::ActivityTimeline, expires_at),
      FeatureAccess::Off(OffReason::SignedOut)
    );
    for answer in [
      answered("a", HashSet::from([DesktopFeature::ActivityTimeline])),
      answered("a", HashSet::new()),
      AccountDecision::ReconnectNeeded {
        namespace: Some("a".into()),
      },
    ] {
      let gates = FeatureGates::default();
      gates
        .install(gates.generation().unwrap(), answer.clone())
        .unwrap();
      let before = gates.access(DesktopFeature::ActivityTimeline);
      assert_eq!(
        gates.install(gates.generation().unwrap(), unconfirmed()),
        Some(Vec::new())
      );
      assert_eq!(
        gates.access(DesktopFeature::ActivityTimeline),
        before,
        "{answer:?}"
      );
    }
    let _ = gates.invalidate();
    assert_eq!(gates.local_binding(), None);
  }

  #[test]
  fn an_answer_stops_enabling_a_feature_once_its_credential_expires() {
    let gates = FeatureGates::default();
    let expires_at = Utc::now() + chrono::Duration::hours(1);
    gates
      .install(
        gates.generation().unwrap(),
        AccountDecision::Answered {
          namespace: "a".into(),
          expires_at,
          enabled: HashSet::from([DesktopFeature::ActivityTimeline]),
          ai_use: AiUse::Permitted,
        },
      )
      .unwrap();
    assert_eq!(
      gates.access_at(
        DesktopFeature::ActivityTimeline,
        expires_at - chrono::Duration::seconds(1)
      ),
      FeatureAccess::Enabled
    );
    assert_eq!(
      gates.access_at(DesktopFeature::ActivityTimeline, expires_at),
      FeatureAccess::Off(OffReason::SignedOut)
    );
    assert_eq!(
      gates.ai_use_at(expires_at - chrono::Duration::seconds(1)),
      AiUse::Permitted
    );
    assert_eq!(gates.ai_use_at(expires_at), AiUse::Unknown);
  }

  #[test]
  fn ai_use_is_unknown_until_answered_and_again_once_the_account_changes() {
    let gates = FeatureGates::default();
    assert_eq!(gates.ai_use(), AiUse::Unknown);
    for answer in [AiUse::Permitted, AiUse::Withheld] {
      let install = |decision| {
        gates
          .install(gates.generation().unwrap(), decision)
          .unwrap()
      };
      install(AccountDecision::Answered {
        namespace: "a".into(),
        expires_at: Utc::now() + chrono::Duration::hours(1),
        enabled: HashSet::new(),
        ai_use: answer,
      });
      assert_eq!(gates.ai_use(), answer);
      // The server is not reached: the last answer stands.
      install(AccountDecision::Unconfirmed {
        namespace: "a".into(),
        expires_at: Utc::now() + chrono::Duration::hours(1),
      });
      assert_eq!(gates.ai_use(), answer);
      gates.invalidate();
      assert_eq!(gates.ai_use(), AiUse::Unknown);
      gates.finish_account_change();
    }
  }

  #[test]
  fn a_decision_that_lapsed_with_its_credential_still_reports_turning_off() {
    let gates = FeatureGates::default();
    let generation = gates.generation().unwrap();
    gates
      .install(
        generation,
        answered("a", HashSet::from([DesktopFeature::ActivityTimeline])),
      )
      .unwrap();
    // The credential expires between two reads.
    gates.0.write().unwrap().decision = Decision::Read(AccountDecision::Answered {
      namespace: "a".into(),
      expires_at: Utc::now() - chrono::Duration::seconds(1),
      enabled: HashSet::from([DesktopFeature::ActivityTimeline]),
      ai_use: AiUse::Unknown,
    });
    assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
    assert_eq!(
      gates
        .install(generation, AccountDecision::SignedOut)
        .unwrap(),
      [DesktopFeature::ActivityTimeline]
    );
    assert!(
      gates
        .install(generation, AccountDecision::SignedOut)
        .unwrap()
        .is_empty()
    );
  }

  #[test]
  fn a_blocked_feature_stays_off_when_the_server_enables_it() {
    let gates =
      FeatureGates::blocking(HashSet::from([DesktopFeature::ActivityTimeline]));
    assert_eq!(
      gates.access(DesktopFeature::ActivityTimeline),
      FeatureAccess::Off(OffReason::BlockedByPolicy)
    );
    let changed = gates.replace(HashSet::from([
      DesktopFeature::ActivityTimeline,
      DesktopFeature::LocalAgents,
    ]));
    assert_eq!(changed, [DesktopFeature::LocalAgents]);
    assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
    assert_eq!(
      gates.access(DesktopFeature::ActivityTimeline),
      FeatureAccess::Off(OffReason::BlockedByPolicy)
    );
    assert!(
      gates
        .account_binding(DesktopFeature::ActivityTimeline)
        .is_none()
    );
    assert!(gates.is_enabled(DesktopFeature::LocalAgents));
  }

  #[tokio::test]
  async fn delayed_account_decisions_cannot_reopen_after_unlink_or_relink() {
    for replacement in [
      None,
      Some(HashSet::new()),
      Some(HashSet::from([DesktopFeature::ActivityTimeline])),
    ] {
      let gates = std::sync::Arc::new(FeatureGates::default());
      let generation_a = gates.generation().unwrap();
      let activity = || HashSet::from([DesktopFeature::ActivityTimeline]);
      gates
        .install(generation_a, answered("a", activity()))
        .unwrap();
      let (complete, delayed) = tokio::sync::oneshot::channel();
      let stale_gates = std::sync::Arc::clone(&gates);
      let stale = tokio::spawn(async move {
        delayed.await.unwrap();
        stale_gates.install(generation_a, answered("a", activity()))
      });
      let _ = gates.invalidate();
      assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
      assert!(
        gates
          .account_binding(DesktopFeature::ActivityTimeline)
          .is_none()
      );
      assert_eq!(gates.namespace(), None);
      // Even a fast B response is rejected until A's readable state is gone.
      assert!(
        gates
          .install(gates.generation().unwrap(), answered("b", activity()))
          .is_none()
      );
      assert!(!gates.is_enabled(DesktopFeature::ActivityTimeline));
      gates.finish_account_change();
      if let Some(decision) = replacement.as_ref() {
        gates
          .install(gates.generation().unwrap(), answered("b", decision.clone()))
          .unwrap();
      }
      complete.send(()).unwrap();
      assert!(stale.await.unwrap().is_none());
      let expected = replacement
        .is_some_and(|decision| decision.contains(&DesktopFeature::ActivityTimeline));
      assert_eq!(gates.is_enabled(DesktopFeature::ActivityTimeline), expected);
      if expected {
        assert_eq!(
          gates
            .account_binding(DesktopFeature::ActivityTimeline)
            .unwrap()
            .1,
          "b"
        );
      }
    }
  }

  #[test]
  fn identifiers_round_trip() {
    for feature in DesktopFeature::ALL {
      assert_eq!(DesktopFeature::from_id(feature.id()), Some(*feature));
    }
    assert_eq!(DesktopFeature::from_id("unknown"), None);
  }
}
