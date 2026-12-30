//! Permission for the dictation that started on this account. The server
//! still decides whether it will process each request.

use std::{future::Future, time::Duration};

use crate::{
  feature_access::{self, RefreshCause},
  feature_gate::{AiUse, FeatureGates},
};

pub(crate) type Binding = (u64, String);

#[derive(Clone, Copy)]
pub(crate) struct Permission<'a> {
  gates: &'a FeatureGates,
  binding: &'a Binding,
  audio: bool,
}

impl<'a> Permission<'a> {
  pub(crate) async fn run<T, F: Future<Output = Option<T>>>(
    gates: &'a FeatureGates,
    binding: &'a Binding,
    start: impl FnOnce(Self) -> F,
  ) -> Option<T> {
    let permission = Self::obtain(gates, binding).await?;
    start(permission).await
  }

  pub(crate) async fn obtain(
    gates: &'a FeatureGates,
    binding: &'a Binding,
  ) -> Option<Self> {
    Self::after_read(gates, binding, async {
      let refreshed = gates.next_decision();
      feature_access::refresh_now(RefreshCause::DictationAiUnknown);
      refreshed.await;
    })
    .await
  }

  async fn after_read(
    gates: &'a FeatureGates,
    binding: &'a Binding,
    refresh: impl Future<Output = ()>,
  ) -> Option<Self> {
    match gates.dictation_ai(binding, false)? {
      AiUse::Withheld | AiUse::ServerUpdate => return None,
      AiUse::Permitted => {}
      AiUse::Unknown => {
        tokio::time::timeout(Duration::from_millis(500), refresh)
          .await
          .ok()?;
        if gates.dictation_ai(binding, false) != Some(AiUse::Permitted) {
          return None;
        }
      }
    }
    Some(Self {
      gates,
      binding,
      audio: false,
    })
  }

  /// Check again after waiting for an account lease or a previous attempt.
  pub(crate) fn allows(self, namespace: &str) -> bool {
    self.binding.1 == namespace
      && self.gates.dictation_ai(self.binding, self.audio) == Some(AiUse::Permitted)
  }

  /// Audio needs a distinct feature decision in addition to the AI role.
  /// A refresh while waiting can change either for this capture.
  pub(crate) fn for_audio(self) -> Self {
    Self {
      audio: true,
      ..self
    }
  }

  /// Build a signed AI request only for a current grant and the account
  /// holding the lease. A refusal also applies to the next piece or retry.
  pub(crate) async fn send_ai<E: From<String>>(
    self,
    account: &crate::account::AccountRequest,
    client: &crate::http_client::DesktopHttpClient,
    path: &str,
    body: impl FnOnce(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
    failure: impl FnOnce(reqwest::Error) -> E,
  ) -> Result<reqwest::Response, E> {
    if !self.allows(&account.local_data_namespace()) {
      return Err("dictation AI is unavailable".to_string().into());
    }
    let response = crate::http_client::device_proof_request(
      body(client.post(format!("{}{}", account.api_base_url, path))),
      &account.device_key,
      Some(&account.credential.key),
      None,
    )?
    .send()
    .await
    .map_err(failure)?;
    self.observe(response.status());
    Ok(response)
  }

  fn observe(self, status: reqwest::StatusCode) {
    if status == reqwest::StatusCode::FORBIDDEN && self.gates.question_ai(self.binding)
    {
      feature_access::refresh_now(RefreshCause::DictationAiRefused);
    }
  }
}

#[cfg(test)]
pub(crate) mod tests {
  use super::*;
  use crate::{
    dictation_local_cleanup::{HEAD_START, Race},
    feature_gate::{AccountDecision, DesktopFeature, answered},
  };
  use std::{cell::Cell, collections::HashSet, future::pending};

  pub(crate) fn decision(namespace: &str, role: AiUse) -> AccountDecision {
    let mut answer = answered(namespace, HashSet::from([DesktopFeature::Dictation]));
    let AccountDecision::Answered { ai_use, .. } = &mut answer else {
      unreachable!();
    };
    *ai_use = role;
    answer
  }

  pub(crate) fn install(gates: &FeatureGates, namespace: &str, role: AiUse) -> Binding {
    gates
      .install(gates.generation().unwrap(), decision(namespace, role))
      .unwrap();
    gates.account_binding(DesktopFeature::Dictation).unwrap()
  }

  // Ordinary dictation uses send_ai. Recording, filing and learned
  // correction requests are separate from the shortcut and tray paths.
  #[test]
  fn ordinary_dictation_ai_posts_require_permission() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    for entry in std::fs::read_dir(root).unwrap() {
      let path = entry.unwrap().path();
      let name = path.file_name().unwrap().to_str().unwrap();
      if !name.ends_with(".rs")
        || !(name.starts_with("dictation") || name.contains("recording"))
      {
        continue;
      }
      let source = std::fs::read_to_string(path.as_path()).unwrap();
      let compact: String = source
        .split("mod tests {")
        .next()
        .unwrap()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
      let allowed = match name {
        "dictation_ai.rs" | "dictation_cleanup.rs" | "dictation_learned.rs" => 1,
        "dictation_cloud.rs" => 2,
        _ => 0,
      };
      assert_eq!(
        compact.matches(".post(").count(),
        allowed,
        "{name}: use Permission::send_ai for AI requests"
      );
    }
  }

  #[tokio::test]
  async fn a_local_miss_can_start_one_cloud_request_only_when_permitted() {
    let gates = FeatureGates::default();
    for (role, expected) in [
      (AiUse::Withheld, 0),
      (AiUse::ServerUpdate, 0),
      (AiUse::Permitted, 1),
    ] {
      let binding = install(&gates, "a", role);
      let local = Cell::new(0);
      let cloud = Cell::new(0);
      let mut race = Race::start();
      let result = Permission::run(&gates, &binding, |_| {
        race.run(
          HEAD_START,
          async {
            local.set(local.get() + 1);
            Err(())
          },
          async {
            cloud.set(cloud.get() + 1);
            Ok::<_, ()>(())
          },
        )
      })
      .await;
      assert_eq!(local.get(), expected);
      assert_eq!(cloud.get(), expected);
      assert_eq!(result.is_some(), expected == 1);
    }
  }

  #[tokio::test(start_paused = true)]
  async fn only_unknown_waits_for_a_content_free_answer_and_only_briefly() {
    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Unknown);
    assert!(
      Permission::after_read(&gates, &binding, async {})
        .await
        .is_none()
    );
    assert!(
      Permission::after_read(&gates, &binding, pending())
        .await
        .is_none()
    );
    let permitted = Permission::after_read(&gates, &binding, async {
      install(&gates, "a", AiUse::Permitted);
    })
    .await;
    assert!(permitted.unwrap().allows("a"));
    assert!(
      Permission::after_read(&gates, &binding, async { panic!("already known") })
        .await
        .is_some()
    );
  }

  #[tokio::test]
  async fn a_refusal_requires_a_newer_read_without_assuming_the_role() {
    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Permitted);
    let read = gates.read_version().unwrap();
    let permission = Permission::obtain(&gates, &binding).await.unwrap();
    permission.observe(reqwest::StatusCode::UNPROCESSABLE_ENTITY);
    assert!(permission.allows("a"));
    permission.observe(reqwest::StatusCode::FORBIDDEN);
    assert!(!permission.allows("a"));
    assert_eq!(gates.ai_use(), AiUse::Unknown);
    let next = gates.next_decision();
    tokio::pin!(next);
    assert!(
      gates
        .install_read(read, decision("a", AiUse::Permitted))
        .is_none()
    );
    tokio::select! {
      biased;
      () = &mut next => panic!("a stale read ended the wait"),
      () = std::future::ready(()) => {}
    }
    install(&gates, "a", AiUse::Withheld);
    tokio::select! {
      biased;
      () = &mut next => {}
      () = std::future::ready(()) => panic!("a new decision did not end the wait"),
    }
    assert!(Permission::obtain(&gates, &binding).await.is_none());
    install(&gates, "a", AiUse::Permitted);
    assert!(Permission::obtain(&gates, &binding).await.is_some());
  }

  #[tokio::test]
  async fn a_switch_during_refresh_or_before_retry_never_transfers_permission() {
    let gates = FeatureGates::default();
    let binding = install(&gates, "a", AiUse::Unknown);
    let result = Permission::after_read(&gates, &binding, async {
      gates.invalidate();
      gates.finish_account_change();
      install(&gates, "b", AiUse::Permitted);
    })
    .await;
    assert!(result.is_none());
    let next = install(&gates, "b", AiUse::Permitted);
    let permit = Permission::obtain(&gates, &next).await.unwrap();
    assert!(!permit.allows("a"));
    gates.invalidate();
    gates.finish_account_change();
    install(&gates, "b", AiUse::Permitted);
    assert!(!permit.allows("b"));
    permit.observe(reqwest::StatusCode::FORBIDDEN);
    assert_eq!(gates.ai_use(), AiUse::Permitted);
  }
}
