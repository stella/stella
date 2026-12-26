import { useState } from "react";

import { panic } from "better-result";

import {
  isDecisionModelAsSeen,
  providerDraftsFromStoredProviders,
  rebaseAIConfigDrafts,
  rebaseDecisionModel,
  retainRoleOverridesForProviders,
  roleOverridesFromStoredModels,
} from "@/components/ai-config-role-models.logic";
import type {
  DecisionModelState,
  ModelSelection,
  ProviderCredentialDraft,
  RoleValue,
} from "@/components/ai-config-role-models.logic";
import type {
  OrganizationAIConfig,
  SavedOrganizationAIConfig,
} from "@/lib/organization/ai-config-queries";

import { deriveInitialAIConfig } from "./ai-config-form.logic";
import type { AIConfigFeedback } from "./ai-config-form.logic";

type UseAIConfigDraftsOptions = {
  config: OrganizationAIConfig | null;
  isReady: boolean;
};

/** What a save left stored: nothing, or this configuration. */
export type SavedAIConfigChange =
  | { type: "removed"; revision: SavedOrganizationAIConfig["revision"] }
  | { type: "saved"; config: SavedOrganizationAIConfig };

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
    // A save without providers removes the decision model with them. One stored
    // since the member looked is not theirs to remove, so the page shows the
    // providers stored now.
    const keepsStoredProviders =
      rebased.providers.length === 0 &&
      stored.decision !== null &&
      !isDecisionModelAsSeen(stored.decision, storedDecision);
    setInitialization("initialized");
    setRecoveryAction("keep");
    setBaseRevision(stored.revision);
    setStoredProviders(stored.storedProviders);
    setProviders(
      keepsStoredProviders ? stored.storedProviders : rebased.providers,
    );
    setSavedRoles(stored.roles);
    setRoleModels(keepsStoredProviders ? stored.roles : rebased.roleModels);
    // An edit goes only with the member's own removal of every provider; one
    // made beside a provider they kept is still theirs to save.
    setDecisionState(
      keepsStoredProviders && providers.length === 0
        ? { kind: "untouched" }
        : rebaseDecisionModel({
            base: storedDecision,
            state: decisionState,
            stored: stored.decision,
          }),
    );
    setStoredDecision(stored.decision);
  };

  /** Shows what a save stored, with no edits left. */
  const takeSaved = (sent: SavedAIConfigChange) => {
    setDecisionState({ kind: "untouched" });
    switch (sent.type) {
      case "removed":
        setBaseRevision(sent.revision);
        setStoredProviders([]);
        setProviders([]);
        setRecoveryAction("keep");
        setRoleModels({});
        setSavedRoles({});
        setStoredDecision(null);
        return;
      case "saved": {
        const saved = providerDraftsFromStoredProviders(sent.config.providers);
        const savedOverrides = roleOverridesFromStoredModels({
          overrideModels: sent.config.overrideModels,
          providers: saved,
        });
        setBaseRevision(sent.config.revision);
        setStoredProviders(saved);
        setProviders(saved);
        setRoleModels(savedOverrides);
        setSavedRoles(savedOverrides);
        setStoredDecision(sent.config.decision);
        return;
      }
      default:
        sent satisfies never;
        panic("Unhandled AI configuration result");
    }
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
    baseRevision,
    rebaseOnto,
    takeSaved,
    storedProviders,
    providers,
    roleModels,
    savedRoles,
    decisionState,
    storedDecision,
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
