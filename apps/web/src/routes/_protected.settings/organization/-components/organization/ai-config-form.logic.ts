import { panic } from "better-result";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";

import {
  hasProviderCredentialChanges,
  hasUsableDecisionModel,
  hasUsableOpenAIKey,
  hasUsableProviderDrafts,
  haveSameRoleModelSelections,
  providerDraftsFromStoredProviders,
  ROLE_KEYS,
  roleOverridesFromStoredModels,
  serializeRoleOverrides,
} from "@/components/ai-config-role-models.logic";
import type {
  DecisionModelState,
  ProviderCredentialDraft,
  RoleModelOverrides,
  RoleModelSelections,
  RoleValue,
  StoredDecisionModel,
} from "@/components/ai-config-role-models.logic";
import type { ProviderRefusal } from "@/components/ai-provider-refusal.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

import type {
  SectionFeedback,
  SectionSaveOutcome,
} from "./ai-settings-section";

/**
 * Whether one Save click is reported as saved: something saved and no
 * section failed. A failed section shows its own error beside it.
 */
export const savedEverySection = (
  outcomes: readonly SectionSaveOutcome[],
): boolean => outcomes.includes("saved") && !outcomes.includes("failed");

export type AIConfigFeedback =
  | Exclude<SectionFeedback, { status: "error" }>
  | {
      status: "error";
      message: string;
      /** The providers that turned the save down, if any did. */
      refusals: readonly ProviderRefusal[];
    };

type InitialAIConfig = {
  /** The stored configuration the rest was read from; a save names it. */
  revision: string;
  storedProviders: ProviderCredentialDraft[];
  providers: ProviderCredentialDraft[];
  roles: RoleModelOverrides;
  decision: StoredDecisionModel | null;
};

export const deriveInitialAIConfig = (
  config: OrganizationAIConfig | null,
): InitialAIConfig => {
  // No rows until the admin adds one: a pre-added blank row reads as a
  // provider the organization chose and still has to fill.
  if (config?.configured !== true) {
    return {
      revision: ABSENT_AI_CONFIG_REVISION,
      storedProviders: [],
      providers: [],
      roles: {},
      decision: null,
    };
  }
  const stored = providerDraftsFromStoredProviders(config.providers);
  return {
    revision: config.revision,
    storedProviders: stored,
    providers: stored,
    roles: roleOverridesFromStoredModels({
      overrideModels: config.overrideModels,
      providers: stored,
    }),
    decision: config.decision,
  };
};

type AIEditsOptions = {
  providers: ProviderCredentialDraft[];
  storedProviders: ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
  savedRoles: RoleModelOverrides;
  decisionState: DecisionModelState;
};

export const hasAIConfigEdits = ({
  providers,
  storedProviders,
  roleModels,
  savedRoles,
  decisionState,
}: AIEditsOptions) => {
  const removedProvider = storedProviders.some(
    (stored) => !providers.some((draft) => draft.provider === stored.provider),
  );
  const changedProvider = providers.some((draft) =>
    hasProviderCredentialChanges({
      draft,
      stored: storedProviders.find(
        (saved) => saved.provider === draft.provider,
      ),
    }),
  );
  return (
    removedProvider ||
    changedProvider ||
    decisionState.kind !== "untouched" ||
    !haveSameRoleModelSelections({ current: roleModels, baseline: savedRoles })
  );
};

type CanSaveAIOptions = {
  providers: ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
  decisionState: DecisionModelState;
  storedDecision: StoredDecisionModel | null;
};

export const canSaveAIConfig = ({
  providers,
  roleModels,
  decisionState,
  storedDecision,
}: CanSaveAIOptions) =>
  providers.length === 0 ||
  (hasUsableProviderDrafts(providers) &&
    serializeRoleOverrides({ providers, overrides: roleModels }).kind ===
      "valid" &&
    hasUsableDecisionModel({
      state: decisionState,
      stored: storedDecision,
      hasOpenAIKey: hasUsableOpenAIKey(providers),
    }));

type HasCustomOptions = {
  roleModels: RoleModelOverrides;
  decisionState: DecisionModelState;
  storedDecision: StoredDecisionModel | null;
};

export const countCustomAIModels = ({
  roleModels,
  decisionState,
  storedDecision,
}: HasCustomOptions) => {
  const decisionChanged =
    decisionState.kind === "untouched"
      ? storedDecision !== null
      : decisionState.kind === "set";
  return Object.keys(roleModels).length + (decisionChanged ? 1 : 0);
};

/**
 * What the organization's own provider keys mean for it: AI already runs on
 * the models stella provides (`builtIn`), needs a key first (`keyRequired`),
 * or runs on the saved keys (`ownKeys`). `reading` until availability is
 * read; `unknown` when it cannot tell (a member without an AI seat, an
 * unreadable config) or its read failed.
 */
export type ProviderKeyNeed =
  "builtIn" | "keyRequired" | "ownKeys" | "reading" | "unknown";

type ProviderKeyNeedOptions = {
  configured: boolean;
  /** `undefined` when the read failed. */
  availability: OrganizationAIAvailability | "reading" | undefined;
};

export const resolveProviderKeyNeed = ({
  configured,
  availability,
}: ProviderKeyNeedOptions): ProviderKeyNeed => {
  if (configured) {
    return "ownKeys";
  }
  if (availability === "reading") {
    return "reading";
  }
  if (availability === undefined) {
    return "unknown";
  }
  if (availability.available) {
    return "builtIn";
  }
  switch (availability.unavailableReason) {
    case "own_key_required":
    case "provider_not_configured":
      return "keyRequired";
    case "member_assignment_required":
    case "unreadable":
    case null:
      return "unknown";
    default:
      availability.unavailableReason satisfies never;
      return panic("Unhandled AI unavailable reason");
  }
};

/** The modes (chat, fast, reasoning, PDF) a provider serves, in mode order. */
export const providerModes = (
  selections: RoleModelSelections,
  provider: ProviderValue,
): RoleValue[] =>
  ROLE_KEYS.filter((role) => selections[role]?.provider === provider);

/** Whether two provider lists name the same providers, in any order. */
export const sameProviderSet = (
  left: readonly ProviderCredentialDraft[],
  right: readonly ProviderCredentialDraft[],
) =>
  left.length === right.length &&
  left.every((draft) =>
    right.some((other) => other.provider === draft.provider),
  );

/** What the page's one save says. `unsaved` names at least one section. */
export type AISaveBarState<Section extends string> =
  | { type: "hidden" }
  | { type: "saving" }
  | { type: "refused" }
  | { type: "unsaved"; sections: readonly [Section, ...Section[]] };

type AISaveBarStateOptions<Section extends string> = {
  saving: boolean;
  /** A save was refused and its reason still stands beside a setting. */
  refused: boolean;
  unsavedSections: readonly Section[];
};

/** A saved section leaves the list before the whole save has ended, so a
 *  save under way is told as such, never by what is left of the list. */
export const aiSaveBarState = <Section extends string>({
  refused,
  saving,
  unsavedSections,
}: AISaveBarStateOptions<Section>): AISaveBarState<Section> => {
  if (saving) {
    return { type: "saving" };
  }
  const [first, ...rest] = unsavedSections;
  if (first === undefined) {
    return { type: "hidden" };
  }
  return refused
    ? { type: "refused" }
    : { type: "unsaved", sections: [first, ...rest] };
};
