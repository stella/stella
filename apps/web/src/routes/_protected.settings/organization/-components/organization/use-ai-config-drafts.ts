import { useState } from "react";

import {
  rebaseAIConfigDrafts,
  rebaseDecisionModel,
  retainRoleOverridesForProviders,
} from "@/components/ai-config-role-models.logic";
import type {
  DecisionModelState,
  ModelSelection,
  ProviderCredentialDraft,
  RoleValue,
} from "@/components/ai-config-role-models.logic";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

import { deriveInitialAIConfig } from "./ai-config-form.logic";
import type { AIConfigFeedback } from "./ai-config-form.logic";

type UseAIConfigDraftsOptions = {
  config: OrganizationAIConfig | null;
  isReady: boolean;
};

/** Draft state and edit handlers; saving and dirtiness live in `useAIConfigForm`. */
export const useAIConfigDrafts = ({
  config,
  isReady,
}: UseAIConfigDraftsOptions) => {
  const initial = deriveInitialAIConfig(config);
  const [initialization, setInitialization] = useState<
    "awaiting-config" | "initialized"
  >(config === null ? "awaiting-config" : "initialized");
  const [recoveryAction, setRecoveryAction] = useState<"keep" | "remove">(
    "keep",
  );
  const [baseRevision, setBaseRevision] = useState(initial.revision);
  const [storedProviders, setStoredProviders] = useState(
    initial.storedProviders,
  );
  const [providers, setProviders] = useState(initial.providers);
  const [roleModels, setRoleModels] = useState(initial.roles);
  const [savedRoles, setSavedRoles] = useState(initial.roles);
  const [decisionState, setDecisionState] = useState<DecisionModelState>({
    kind: "untouched",
  });
  const [storedDecision, setStoredDecision] = useState(initial.decision);
  const [feedback, setFeedback] = useState<AIConfigFeedback>({
    status: "idle",
  });

  const hasConfig = config !== null;
  const [prevHasConfig, setPrevHasConfig] = useState(hasConfig);
  if (prevHasConfig !== hasConfig) {
    setPrevHasConfig(hasConfig);
    if (initialization === "awaiting-config" && hasConfig) {
      setInitialization("initialized");
      setBaseRevision(initial.revision);
      setStoredProviders(initial.storedProviders);
      setProviders(initial.providers);
      setRoleModels(initial.roles);
      setSavedRoles(initial.roles);
      setStoredDecision(initial.decision);
      setDecisionState({ kind: "untouched" });
      setFeedback({ status: "idle" });
    }
  }
  const [prevIsReady, setPrevIsReady] = useState(isReady);
  if (prevIsReady !== isReady) {
    setPrevIsReady(isReady);
    if (isReady && recoveryAction === "remove") {
      setRecoveryAction("keep");
      setFeedback({ status: "idle" });
    }
  }

  /** Moves the member's edits onto the configuration stored now. */
  const rebaseOnto = (latest: OrganizationAIConfig) => {
    const stored = deriveInitialAIConfig(latest);
    const rebased = rebaseAIConfigDrafts({
      base: { providers: storedProviders, roleModels: savedRoles },
      current: { providers, roleModels },
      stored: { providers: stored.storedProviders, roleModels: stored.roles },
    });
    setInitialization("initialized");
    setRecoveryAction("keep");
    setBaseRevision(stored.revision);
    setStoredProviders(stored.storedProviders);
    setProviders(rebased.providers);
    setSavedRoles(stored.roles);
    setRoleModels(rebased.roleModels);
    setDecisionState(
      rebaseDecisionModel({
        base: storedDecision,
        state: decisionState,
        stored: stored.decision,
      }),
    );
    setStoredDecision(stored.decision);
  };

  const clearFeedback = () => setFeedback({ status: "idle" });
  const changeProviders = (next: ProviderCredentialDraft[]) => {
    setProviders(next);
    setRoleModels((current) =>
      retainRoleOverridesForProviders({ providers: next, overrides: current }),
    );
    clearFeedback();
  };
  const removeProvider = (draft: ProviderCredentialDraft) => {
    const next = providers.filter(
      (provider) => provider.provider !== draft.provider,
    );
    setProviders(next);
    setRoleModels((current) =>
      retainRoleOverridesForProviders({ providers: next, overrides: current }),
    );
    clearFeedback();
  };
  const changeRole = (role: RoleValue, model: ModelSelection | null) => {
    setRoleModels((previous) => ({ ...previous, [role]: model }));
    clearFeedback();
  };
  const resetRole = (role: RoleValue) => {
    setRoleModels((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([key]) => key !== role),
      ),
    );
    clearFeedback();
  };
  const changeDecision = (next: DecisionModelState) => {
    setDecisionState(next);
    clearFeedback();
  };
  const toggleRecovery = () => {
    setRecoveryAction(recoveryAction === "keep" ? "remove" : "keep");
    clearFeedback();
  };

  return {
    recoveryAction,
    setRecoveryAction,
    baseRevision,
    setBaseRevision,
    rebaseOnto,
    storedProviders,
    setStoredProviders,
    providers,
    setProviders,
    roleModels,
    setRoleModels,
    savedRoles,
    setSavedRoles,
    decisionState,
    setDecisionState,
    storedDecision,
    setStoredDecision,
    feedback,
    setFeedback,
    changeProviders,
    removeProvider,
    changeRole,
    resetRole,
    changeDecision,
    toggleRecovery,
  };
};
