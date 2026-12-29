import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { UNREADABLE_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import { stellaToast } from "@stll/ui/toast";

import {
  getProviderValues,
  serializeDecisionModel,
  serializeProviderDrafts,
  serializeRoleOverrides,
} from "@/components/ai-config-role-models.logic";
import type {
  DecisionModelState,
  ProviderCredentialDraft,
  RoleModelOverrides,
} from "@/components/ai-config-role-models.logic";
import { providerRefusalsFromThrown } from "@/components/ai-provider-refusal.logic";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { api } from "@/lib/api";
import { keysOf } from "@/lib/arrays";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import {
  isAIConfigConflict,
  readAIConfigAgain,
} from "@/lib/organization/ai-config-cache";
import {
  aiAvailabilityOptions,
  updateCachedAIAvailability,
} from "@/lib/organization/ai-config-queries";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { useAISettingsKeys } from "@/routes/_protected.settings/organization/-hooks/use-ai-settings-keys";
import { useAISettingsToggles } from "@/routes/_protected.settings/organization/-hooks/use-ai-settings-toggles";

import {
  aiSaveBarState,
  canSaveAIConfig,
  hasAIConfigEdits,
  savedEverySection,
} from "./ai-config-form.logic";
import type { AIConfigFeedback } from "./ai-config-form.logic";
import type { SectionSaveOutcome } from "./ai-settings-section";
import { useAIConfigDefaults } from "./use-ai-config-defaults";
import { useAIConfigDrafts } from "./use-ai-config-drafts";
import type { SavedAIConfigChange } from "./use-ai-config-drafts";

export type AIConfigReadState =
  | { status: "ready"; config: OrganizationAIConfig }
  | { status: "unreadable"; onRetry: () => void };

type UseAIConfigFormOptions = {
  readState: AIConfigReadState;
  organizationId: string;
  userId: string;
};

type SaveAIConfigBody = Parameters<
  (typeof api)["organization-settings"]["ai-config"]["post"]
>[0];

type AIConfigChange =
  | { type: "remove"; revision: string }
  | { type: "save"; body: SaveAIConfigBody };

const AI_CONFIG_MUTATION_OPTIONS = {
  exceptionScope: {
    type: "handler",
    handlerId: "useAIConfigForm.aiMutation.useSettingsMutation",
  },
  saveOrder: SETTINGS_SAVE_ORDER.aiConfig,
} as const;

type AIConfigChangeOptions = {
  revision: string;
  providers: ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
  decisionState: DecisionModelState;
  recoveryAction: "keep" | "remove";
  invalidModelMessage: string;
};

const aiConfigChange = ({
  revision,
  providers,
  roleModels,
  decisionState,
  recoveryAction,
  invalidModelMessage,
}: AIConfigChangeOptions): Result<AIConfigChange, APIError> => {
  // Recovery removes a configuration that could not be read.
  if (recoveryAction === "remove") {
    return Result.ok({
      type: "remove",
      revision: UNREADABLE_AI_CONFIG_REVISION,
    });
  }
  if (providers.length === 0) {
    return Result.ok({ type: "remove", revision });
  }
  const serialized = serializeRoleOverrides({
    providers,
    overrides: roleModels,
  });
  if (serialized.kind === "invalid") {
    return Result.err(
      new APIError({
        code: "ai_config_model_invalid",
        status: 400,
        message: invalidModelMessage,
      }),
    );
  }
  const decision = serializeDecisionModel(decisionState);
  return Result.ok({
    type: "save",
    body: {
      revision,
      providers: serializeProviderDrafts(providers),
      overrideModels: serialized.overrides,
      ...(decision === undefined ? {} : { decision }),
    },
  });
};

const sendAIConfigChange = async (
  change: AIConfigChange,
): Promise<SavedAIConfigChange> => {
  switch (change.type) {
    case "remove":
      return {
        type: "removed",
        revision: unwrapApiResponse(
          await api["organization-settings"]["ai-config"].delete({
            revision: change.revision,
          }),
        ).revision,
      };
    case "save":
      return {
        type: "saved",
        config: unwrapApiResponse(
          await api["organization-settings"]["ai-config"].post(change.body),
        ),
      };
    default:
      change satisfies never;
      return panic("Unhandled AI configuration change");
  }
};

/** What a failed save shows: the API's message where it gave one. */
const saveFailureFeedback = (
  error: unknown,
  fallbackMessage: string,
): AIConfigFeedback =>
  APIError.is(error)
    ? {
        status: "error",
        message: error.rawMessage ?? error.message,
        refusals: providerRefusalsFromThrown(error),
      }
    : { status: "error", message: fallbackMessage, refusals: [] };

/**
 * Sole owner of the AI settings page's edit, dirty and save model: the
 * provider/model/decision state and the auxiliary key and toggle sections all
 * save through `saveSettings`.
 */
export const useAIConfigForm = ({
  readState,
  organizationId,
  userId,
}: UseAIConfigFormOptions) => {
  const config = readState.status === "ready" ? readState.config : null;
  const t = useTranslations("organization");
  const common = useTranslations("common");
  const queryClient = useQueryClient();
  const keySections = useAISettingsKeys();
  const toggleSections = useAISettingsToggles();
  const [saveState, setSaveState] = useState<"idle" | "saving">("idle");
  const {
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
    ...handlers
  } = useAIConfigDrafts({ config, isReady: readState.status === "ready" });

  const { defaultModels, providerDefaultModels, defaultsView } =
    useAIConfigDefaults({
      config,
      organizationId,
      providers: getProviderValues(providers),
    });

  const hasAIEdits = hasAIConfigEdits({
    providers,
    storedProviders,
    roleModels,
    savedRoles,
    decisionState,
  });
  const isAIDirty =
    recoveryAction === "remove" || (readState.status === "ready" && hasAIEdits);
  const auxiliarySections = { ...keySections, ...toggleSections };
  const dirtyAuxiliaryNames = keysOf(auxiliarySections).filter(
    (name) => auxiliarySections[name].isDirty,
  );
  const dirtyAuxiliarySections = dirtyAuxiliaryNames.map(
    (name) => auxiliarySections[name],
  );
  // A refused save keeps its reason beside the setting until that is edited.
  const saveRefused =
    feedback.status === "error" ||
    dirtyAuxiliarySections.some(
      (section) => section.feedback.status === "error",
    );
  const hasChangesToSave = isAIDirty || dirtyAuxiliarySections.length > 0;
  const blocker = useUnsavedWork({
    surface: "ai-provider-settings",
    guard: "confirm-navigation",
    isDirty:
      hasAIEdits ||
      recoveryAction === "remove" ||
      dirtyAuxiliarySections.length > 0,
  });
  const canSaveAI =
    recoveryAction === "remove" ||
    canSaveAIConfig({ providers, roleModels, decisionState, storedDecision });
  const canSaveSettings =
    (!isAIDirty || canSaveAI) &&
    dirtyAuxiliarySections.every((section) => section.canSave);

  // Chat can use the change at once; the declared write reads the rest again.
  const showSavedProvider = () => {
    if (config !== null) {
      queryClient.setQueryData(
        aiAvailabilityOptions({ organizationId, userId }).queryKey,
        (current) =>
          updateCachedAIAvailability({
            current,
            instanceProvisioned: config.instanceProvisioned,
            orgConfigured: true,
          }),
      );
    }
  };

  const saveAIConfig = resourceMutation({
    mutation: "changeOrganizationAIConfig",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendAIConfigChange,
  });
  const aiMutation = useSettingsMutation({
    ...AI_CONFIG_MUTATION_OPTIONS,
    mutationFn: saveAIConfig,
  });
  const saveAI = async (): Promise<SectionSaveOutcome> => {
    setFeedback({ status: "saving" });
    const sent = await Result.tryPromise({
      try: async () =>
        await aiMutation.mutateAsync(
          readQueryResult(
            aiConfigChange({
              revision: baseRevision,
              providers,
              roleModels,
              decisionState,
              recoveryAction,
              invalidModelMessage: t("aiConfig.selectModelForEachRole"),
            }),
          ),
        ),
      catch: (error: unknown) => error,
    });

    if (Result.isError(sent)) {
      let failure = sent.error;
      if (isAIConfigConflict(failure)) {
        const latest = await readAIConfigAgain(queryClient, organizationId);
        if (latest.isOk()) {
          rebaseOnto(latest.value);
          setFeedback({
            status: "error",
            message: t("aiConfig.changedMeanwhile"),
            refusals: [],
          });
          return "failed";
        }
        failure = latest.error;
      }
      setFeedback(saveFailureFeedback(failure, common("somethingWentWrong")));
      return "failed";
    }
    takeSaved(sent.value);
    // After removal only the server knows whether the firm can use
    // instance models. Keep the answer from the resource refetch.
    if (sent.value.type === "saved") {
      showSavedProvider();
    }
    setFeedback({ status: "idle" });
    return "saved";
  };
  const saveSettings = async () => {
    setSaveState("saving");
    const outcomes = await Promise.all([
      ...(isAIDirty ? [saveAI()] : []),
      ...dirtyAuxiliarySections.map(async (section) => await section.save()),
    ]);
    setSaveState("idle");
    if (savedEverySection(outcomes)) {
      stellaToast.success(common("saved"));
    }
  };

  return {
    config,
    keySections,
    toggleSections,
    blocker,
    saving: saveState === "saving",
    /** What the page's one save would write; the page's other texts have
     *  saves of their own. */
    saveBar: aiSaveBarState({
      refused: saveRefused,
      saving: saveState === "saving",
      unsavedSections: [
        ...(isAIDirty ? (["providers"] as const) : []),
        ...dirtyAuxiliaryNames,
      ],
    }),
    canClickSave: hasChangesToSave && canSaveSettings,
    saveSettings,
    feedback,
    providers,
    storedProviders,
    roleModels,
    defaultModels,
    providerDefaultModels,
    defaultsView,
    decisionState,
    storedDecision,
    recoveryAction,
    ...handlers,
  };
};
