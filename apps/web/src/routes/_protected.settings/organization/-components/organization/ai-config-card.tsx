import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { SettingsPanel } from "@stll/ui/settings";

import {
  hasUsableOpenAIKey,
  roleModelsFromOverrideModels,
  rolesRequiringPick,
} from "@/components/ai-config-role-models.logic";
import { CopyControl } from "@/components/copy-control";
import { QueryViewFeedback } from "@/components/query-view-feedback";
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
import { SettingsDetails } from "@/routes/_protected.settings/-components/settings-fold";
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
import { DocumentProcessingCard } from "./document-processing-card";
import { MemoryExtractionCard } from "./memory-extraction-card";
import { OrganizationInstructionsCard } from "./organization-instructions-card";
import { OtherServicesSection } from "./other-services-section";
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

type LeaveGuardProps = {
  blocker: AIConfigFormState["blocker"];
};

const LeaveGuard = ({ blocker }: LeaveGuardProps) => {
  const common = useTranslations("common");
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") {
          blocker.reset();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{common("confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {common("unsavedLeaveConfirm")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {common("goBackToEditing")}
          </AlertDialogClose>
          <Button
            onClick={() => {
              if (blocker.status === "blocked") {
                blocker.proceed();
              }
            }}
          >
            {common("confirm")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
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

/** The full wording behind the rows of "How AI works". */
const BehaviourDetails = ({ memory }: { memory: boolean }) => {
  const t = useTranslations("settings.organization");
  return (
    <SettingsDetails
      details={[
        {
          text: t("promptCaching.description"),
          title: t("promptCaching.title"),
        },
        ...(memory
          ? [
              {
                text: t("memoryExtraction.description"),
                title: t("memoryExtraction.title"),
              },
            ]
          : []),
      ]}
    />
  );
};

export const AIConfigForm = ({
  readState,
  organizationId,
}: AIConfigFormProps) => {
  const common = useTranslations("common");
  const { id: userId } = useAuthenticatedUser();
  const form = useAIConfigForm({ readState, organizationId, userId });
  const t = useTranslations("organization.aiConfig");
  const pageT = useTranslations("settings.organization.aiPage");
  // A failed read keeps the providers' generic line; nothing else needs it.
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
    availability:
      availabilityView.type === "items" ? availabilityView.items : undefined,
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
      behaviourDetails={<BehaviourDetails memory={memoryEnabled} />}
      documentProcessing={
        <DocumentProcessingCard
          {...toggleSections.documentProcessing}
          disabled={saving}
        />
      }
      instructions={<OrganizationInstructionsCard />}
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
      {(form.hasChangesToSave || form.saving) && (
        <SettingsSaveBar
          status={
            form.saveRefused && !form.saving
              ? pageT("saveIncomplete")
              : common("unsavedChanges")
          }
        >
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
      <LeaveGuard blocker={form.blocker} />
    </AIConfigFormLayout>
  );
};
