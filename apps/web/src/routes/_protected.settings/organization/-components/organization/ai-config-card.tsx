import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { SettingsPanel } from "@stll/ui/settings";

import {
  hasUsableOpenAIKey,
  roleModelsFromOverrideModels,
  rolesRequiringPick,
} from "@/components/ai-config-role-models.logic";
import { CopyControl } from "@/components/copy-control";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { providerSetupGuidance } from "@/lib/errors/provider-setup-guidance";
import {
  aiAvailabilityOptions,
  aiConfigOptions,
} from "@/lib/organization/ai-config-queries";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { SettingsSaveBar } from "@/routes/_protected.settings/-components/settings-save-bar";
import { AIProviderRows } from "@/routes/_protected.settings/organization/-components/organization/ai-provider-rows";

import { AIConfigAdvanced } from "./ai-config-advanced";
import {
  AIConfigCardPending,
  AIConfigFormLayout,
} from "./ai-config-card.pending";
import {
  hasCustomAIModels,
  resolveProviderKeyNeed,
  sameProviderSet,
} from "./ai-config-form.logic";
import type { AIConfigFeedback } from "./ai-config-form.logic";
import { AIProviderRowsFrame } from "./ai-provider-rows.pending";
import { AIProviderSettingsBoundary } from "./ai-provider-settings-boundary";
import {
  DOCUMENT_PROCESSING_CARD,
  MEMORY_EXTRACTION_CARD,
  PROMPT_CACHING_CARD,
} from "./ai-toggle-card.pending";
import { DocumentProcessingCard } from "./document-processing-card";
import { LawSuggestionsCard } from "./law-suggestions-card";
import { MemoryExtractionCard } from "./memory-extraction-card";
import { OrganizationInstructionsCard } from "./organization-instructions-card";
import { OtherServicesSection } from "./other-services-section";
import { DEEPL_KEY, WEB_SEARCH_KEYS } from "./other-services-section.pending";
import { PromptCachingCard } from "./prompt-caching-card";
import { useAIConfigForm } from "./use-ai-config-form";
import type { AIConfigReadState } from "./use-ai-config-form";
import { VerificationDecisionModelCard } from "./verification-decision-model-card";

export const AIConfigCard = () => (
  <AIProviderSettingsBoundary pending={<AIConfigCardPending />}>
    <AIConfigCardContent />
  </AIProviderSettingsBoundary>
);

const AIConfigCardContent = () => {
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const {
    data: config,
    isError,
    refetch,
  } = useQuery(aiConfigOptions({ organizationId: activeOrganizationId }));

  if (isError) {
    return (
      <AIConfigForm
        key={activeOrganizationId}
        organizationId={activeOrganizationId}
        readState={{
          status: "unreadable",
          onRetry: () => detached(refetch(), "ai-config-card.refetch"),
        }}
      />
    );
  }

  if (!config) {
    return <AIConfigCardPending />;
  }

  return (
    <AIConfigForm
      readState={{ status: "ready", config }}
      key={activeOrganizationId}
      organizationId={activeOrganizationId}
    />
  );
};

type AIConfigFormProps = {
  readState: AIConfigReadState;
  organizationId: string;
};

type AIConfigFormState = ReturnType<typeof useAIConfigForm>;

type UnreadableRecoveryProps = {
  form: AIConfigFormState;
  onRetry: () => void;
};

const UnreadableRecovery = ({ form, onRetry }: UnreadableRecoveryProps) => {
  const common = useTranslations("common");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-destructive text-sm">{common("somethingWentWrong")}</p>
      <div className="flex items-center gap-2">
        <Button
          disabled={form.saving}
          disabledReason={common("saving")}
          onClick={onRetry}
          size="sm"
          variant="outline"
        >
          {common("retry")}
        </Button>
        <Button
          disabled={form.saving}
          disabledReason={common("saving")}
          onClick={form.toggleRecovery}
          size="sm"
          variant="ghost"
        >
          {common(form.recoveryAction === "keep" ? "remove" : "cancel")}
        </Button>
      </div>
      {form.recoveryAction === "remove" && (
        <p className="text-muted-foreground text-xs">
          {common("unsavedChanges")}
        </p>
      )}
    </div>
  );
};

type SettingsErrorProps = {
  error: Extract<AIConfigFeedback, { status: "error" }>;
};

const SettingsError = ({ error }: SettingsErrorProps) => {
  const translate = useTranslations("organization.aiConfig");
  const setupGuidance =
    error.code === undefined ? undefined : providerSetupGuidance(error.code);
  return (
    <div
      role="alert"
      className="text-destructive flex items-start gap-2 text-sm"
    >
      <div className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
        <p>{error.message}</p>
        {setupGuidance && (
          <p>
            {translate(setupGuidance.guidance)}{" "}
            <a
              className="underline"
              href={sanitizeHref(setupGuidance.url)}
              target="_blank"
              rel="noreferrer"
            >
              {translate(setupGuidance.linkLabel)}
            </a>
          </p>
        )}
      </div>
      <CopyControl text={error.message} />
    </div>
  );
};

type SaveBarState = AIConfigFormState["saveBar"];
type UnsavedSectionName = Extract<
  SaveBarState,
  { type: "unsaved" }
>["sections"][number];

/** What the page's one save says: each section it covers goes by the name it
 *  has on the page. */
const useSaveBarStatus = () => {
  const t = useTranslations();
  const names = {
    providers: t("organization.aiConfig.providersPanel"),
    deepl: DEEPL_KEY.name,
    search: WEB_SEARCH_KEYS.search.name,
    fetch: WEB_SEARCH_KEYS.fetch.name,
    promptCaching: t(PROMPT_CACHING_CARD.title),
    documentProcessing: t(DOCUMENT_PROCESSING_CARD.title),
    memoryExtraction: t(MEMORY_EXTRACTION_CARD.title),
  } satisfies Record<UnsavedSectionName, string>;
  const format = useFormatter();
  return (state: Exclude<SaveBarState, { type: "hidden" }>) => {
    switch (state.type) {
      case "saving":
        return t("common.saving");
      case "refused":
        return t("settings.organization.aiPage.saveIncomplete");
      case "unsaved":
        return t("settings.organization.aiPage.unsavedSections", {
          sections: format.list(state.sections.map((name) => names[name])),
        });
      default:
        state satisfies never;
        return panic("Unhandled state of the page's save");
    }
  };
};

/** Shown only where Anchor Verification is offered to the organization. */
const VerificationDecisionModelSection = ({
  setting,
}: {
  setting: OrganizationAIConfig["verificationDecisionModel"];
}) =>
  useCallerFeatureEnabled(CALLER_FEATURE.verification) ? (
    <VerificationDecisionModelCard setting={setting} />
  ) : null;

export const AIConfigForm = ({
  readState,
  organizationId,
}: AIConfigFormProps) => {
  const common = useTranslations("common");
  const { id: userId } = useAuthenticatedUser();
  const form = useAIConfigForm({ readState, organizationId, userId });
  const t = useTranslations("organization.aiConfig");
  const saveBarStatus = useSaveBarStatus();
  // A failed read leaves the providers without their line.
  const availabilityView = queryView(
    useQuery(aiAvailabilityOptions({ organizationId, userId })),
  );
  useQueryViewError(availabilityView, "AIConfigForm:availability");
  const settingsError = form.feedback.status === "error" ? form.feedback : null;
  const { keySections, saving, toggleSections } = form;
  // Shown only where the organization has AI memory.
  const memoryEnabled = useCallerFeatureEnabled(CALLER_FEATURE.aiMemory);
  const keyNeed = resolveProviderKeyNeed({
    configured: form.storedProviders.length > 0,
    availability: (() => {
      switch (availabilityView.type) {
        case "items":
          return availabilityView.items;
        case "pending":
          return "reading";
        case "empty":
        case "error":
          return undefined;
        default:
          availabilityView satisfies never;
          return panic("Unhandled AI availability view");
      }
    })(),
  });
  // The effective model per mode, read only while the rows match what is
  // saved: the defaults of an unsaved provider set describe a future state.
  const roleSelections =
    form.defaultModels !== null &&
    sameProviderSet(form.providers, form.storedProviders)
      ? roleModelsFromOverrideModels({
          overrideModels: form.roleModels,
          defaultModels: form.defaultModels,
          providers: form.providers,
        })
      : null;
  // An organization on Azure deployments alone has no defaults: its admin
  // picks a deployment per mode before the first save, so the pickers show.
  const requiresRolePicks = rolesRequiringPick(form.providers).length > 0;
  const resolveAiConfigSaveDisabledReason = () => {
    if (form.saving) {
      return common("saving");
    }
    return t("resolveErrorsBeforeSaving");
  };

  const providerDetails = (
    <>
      {readState.status === "ready" &&
        form.providers.length > 0 &&
        (form.storedProviders.length > 0 || requiresRolePicks) && (
          <AIConfigAdvanced
            disabled={form.saving}
            defaultOpen={requiresRolePicks}
            providers={form.providers}
            hasOpenAIKey={hasUsableOpenAIKey(form.providers)}
            roleModels={form.roleModels}
            defaultModels={form.defaultModels}
            providerDefaultModels={form.providerDefaultModels}
            defaultsFeedback={<QueryViewFeedback view={form.defaultsView} />}
            onRoleChange={form.changeRole}
            onRoleReset={form.resetRole}
            decisionState={form.decisionState}
            storedDecision={form.storedDecision}
            onDecisionChange={form.changeDecision}
            decisionInstanceProvisioned={
              form.config?.decisionInstanceProvisioned ?? false
            }
            custom={hasCustomAIModels(form)}
          />
        )}
      {settingsError && (
        <SettingsPanel>
          <SettingsError error={settingsError} />
        </SettingsPanel>
      )}
    </>
  );

  return (
    <AIConfigFormLayout
      documentProcessing={
        <DocumentProcessingCard
          {...toggleSections.documentProcessing}
          disabled={saving}
        />
      }
      instructions={<OrganizationInstructionsCard />}
      lawSuggestions={
        readState.status === "ready" ? (
          <LawSuggestionsCard setting={readState.config.lawSuggestions} />
        ) : undefined
      }
      memoryExtraction={
        memoryEnabled ? (
          <MemoryExtractionCard
            {...toggleSections.memoryExtraction}
            disabled={saving}
          />
        ) : undefined
      }
      promptCaching={
        <PromptCachingCard
          {...toggleSections.promptCaching}
          disabled={saving}
        />
      }
      providers={
        readState.status === "unreadable" ? (
          <AIProviderRowsFrame>
            <SettingsPanel>
              <UnreadableRecovery form={form} onRetry={readState.onRetry} />
            </SettingsPanel>
            {providerDetails}
          </AIProviderRowsFrame>
        ) : (
          <AIProviderRows
            storedProviders={form.storedProviders}
            providers={form.providers}
            disabled={form.saving}
            keyNeed={keyNeed}
            roleSelections={roleSelections}
            setupErrorCode={settingsError?.code}
            onChange={form.changeProviders}
            onRemove={form.removeProvider}
          >
            {providerDetails}
          </AIProviderRows>
        )
      }
      services={
        <OtherServicesSection
          deepl={{ ...keySections.deepl, disabled: saving }}
          fetch={{ ...keySections.fetch, disabled: saving }}
          search={{ ...keySections.search, disabled: saving }}
        />
      }
      verification={
        readState.status === "ready" ? (
          <VerificationDecisionModelSection
            setting={readState.config.verificationDecisionModel}
          />
        ) : undefined
      }
    >
      {form.saveBar.type !== "hidden" && (
        <SettingsSaveBar status={saveBarStatus(form.saveBar)}>
          <Button
            size="sm"
            disabled={!form.canClickSave || form.saving}
            disabledReason={resolveAiConfigSaveDisabledReason()}
            loading={form.saving}
            onClick={() =>
              detached(form.saveSettings(), "ai-config.save-settings")
            }
          >
            {common("saveChanges")}
          </Button>
        </SettingsSaveBar>
      )}
      <UnsavedWorkDialog blocker={form.blocker} />
    </AIConfigFormLayout>
  );
};
