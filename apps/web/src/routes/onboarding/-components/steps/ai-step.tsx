import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  useIsMounted,
  useLatest,
  useMountLayoutEffect,
} from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { InfoIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { AIConfigProvidersEditor } from "@/components/ai-config-providers-editor";
import type { ProviderRowStatus } from "@/components/ai-config-providers-editor";
import { getProviderValues } from "@/components/ai-config-role-models.logic";
import type {
  ProviderCredentialDraft,
  ProviderPreview,
} from "@/components/ai-config-role-models.logic";
import { useProviderLabel } from "@/components/use-provider-label";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import {
  canContinueWithProviderConfiguration,
  createProviderPreview,
  fingerprintProviderDraft,
  isProviderRowConfirmed,
  isProviderRowKnown,
  providerValidationBody,
  type RowStateMap,
  unservedOptionalRoles,
} from "@/routes/onboarding/-components/steps/ai-step.logic";

type AIStepProps = {
  providers: ProviderCredentialDraft[];
  onProvidersChange: (providers: ProviderCredentialDraft[]) => void;
  onPreviewChange?: (preview: readonly ProviderPreview[]) => void;
  onNext: () => void;
  onSkip: () => void;
};

const INITIAL_ROW_STATES: RowStateMap = {
  google: { status: "idle" },
  anthropic: { status: "idle" },
  openai: { status: "idle" },
  openrouter: { status: "idle" },
  mistral: { status: "idle" },
  bedrock: { status: "idle" },
  azure_foundry: { status: "idle" },
  openai_compatible: { status: "idle" },
};

export const AIStep = ({
  providers,
  onProvidersChange,
  onPreviewChange,
  onNext,
  onSkip,
}: AIStepProps) => {
  const t = useTranslations();
  const tOrganization = useTranslations("organization");
  const providerLabel = useProviderLabel();

  const [rowStates, setRowStates] = useState<RowStateMap>(INITIAL_ROW_STATES);
  const rowStatesRef = useRef(rowStates);
  // A save settles after an await, against whatever providers are committed
  // by then.
  const latestProviders = useLatest(providers);
  // A save that settles after the step has gone (Skip, Back) must not bring
  // its provider back into the wizard's preview.
  const isMounted = useIsMounted();
  // The preview follows the providers and their row states: it is reported
  // where either changes, never from an effect watching them.
  const commitRowStates = (
    next: RowStateMap,
    nextProviders?: readonly ProviderCredentialDraft[],
  ) => {
    rowStatesRef.current = next;
    setRowStates(next);
    if (!isMounted()) {
      return;
    }
    onPreviewChange?.(
      createProviderPreview(nextProviders ?? latestProviders.current, next),
    );
  };
  // The step reports the preview it opens with before it paints.
  useMountLayoutEffect(() => {
    onPreviewChange?.(createProviderPreview(providers, rowStates));
  });

  const allProvidersConfirmed = providers.every((draft) =>
    isProviderRowConfirmed(draft, rowStates[draft.provider]),
  );
  const hasAnyConfirmed = providers.some((draft) =>
    isProviderRowKnown(draft, rowStates[draft.provider]),
  );
  const providerValues = getProviderValues(providers);
  const canContinue = canContinueWithProviderConfiguration({
    providers: providerValues,
    hasAnyConfirmed,
    allProvidersConfirmed,
  });
  const showsPdfUnavailable =
    canContinue && unservedOptionalRoles(providerValues).includes("pdf");

  // Created once and mutated in place (never reassigned), so a stable
  // useState value works without the rebuild-every-render cost of
  // `useRef(new Set())`.
  const [toasted] = useState(() => new Set<string>());

  // An OpenAI-compatible server is checked on its address and models as
  // well as its key, so its failure does not blame the key alone.
  const checkFailedTitle = (draft: ProviderCredentialDraft) =>
    draft.provider === "openai_compatible"
      ? tOrganization("aiConfig.openAICompatible.checkFailed")
      : tOrganization("aiConfig.providerKeyInvalid", {
          provider: providerLabel(draft.provider),
        });

  // Whenever a key changes against its saved fingerprint, reset
  // that row to idle so the user must save again.
  const saveRow = async (index: number) => {
    const draft = providers[index];
    if (!draft) {
      return;
    }
    const fp = fingerprintProviderDraft(draft);
    const body = providerValidationBody(draft);
    if (!fp || body === null) {
      return;
    }
    commitRowStates({
      ...rowStatesRef.current,
      [draft.provider]: { status: "checking", savedKey: fp },
    });

    const response = await api["ai-config"]["validate-provider"].post(body);

    if (response.error) {
      // Provider unreachable (502) — treat as soft pass so the
      // user can proceed; otherwise show invalid.
      if (response.error.status === 502) {
        commitRowStates({
          ...rowStatesRef.current,
          [draft.provider]: { status: "valid", savedKey: fp },
        });
        return;
      }
      commitRowStates({
        ...rowStatesRef.current,
        [draft.provider]: { status: "invalid", savedKey: fp },
      });
      stellaToast.add({ title: checkFailedTitle(draft), type: "warning" });
      return;
    }

    if (!response.data.valid) {
      commitRowStates({
        ...rowStatesRef.current,
        [draft.provider]: { status: "invalid", savedKey: fp },
      });
      const toastKey = `${draft.provider}:${fp}`;
      if (!toasted.has(toastKey)) {
        toasted.add(toastKey);
        stellaToast.add({
          title: checkFailedTitle(draft),
          description: response.data.error,
          type: "warning",
        });
      }
      return;
    }

    commitRowStates({
      ...rowStatesRef.current,
      [draft.provider]: { status: "valid", savedKey: fp },
    });
  };

  const updateProviders = (next: ProviderCredentialDraft[]) => {
    onProvidersChange(next);
    // Drop validation entries for providers no longer in the draft list.
    const stillPresent = new Set(getProviderValues(next));
    const current = rowStatesRef.current;
    const nextRowStates: RowStateMap = {
      google: stillPresent.has("google") ? current.google : { status: "idle" },
      anthropic: stillPresent.has("anthropic")
        ? current.anthropic
        : { status: "idle" },
      openai: stillPresent.has("openai") ? current.openai : { status: "idle" },
      openrouter: stillPresent.has("openrouter")
        ? current.openrouter
        : { status: "idle" },
      mistral: stillPresent.has("mistral")
        ? current.mistral
        : { status: "idle" },
      bedrock: stillPresent.has("bedrock")
        ? current.bedrock
        : { status: "idle" },
      azure_foundry: stillPresent.has("azure_foundry")
        ? current.azure_foundry
        : { status: "idle" },
      openai_compatible: stillPresent.has("openai_compatible")
        ? current.openai_compatible
        : { status: "idle" },
    };
    const resetProviders = new Map<
      keyof RowStateMap,
      RowStateMap[keyof RowStateMap]
    >();
    for (const draft of next) {
      const fingerprint = fingerprintProviderDraft(draft);
      const state = nextRowStates[draft.provider];
      const changedSavedKey =
        state.status !== "idle" &&
        fingerprint !== null &&
        fingerprint !== state.savedKey;
      const clearedKey =
        fingerprint === null && state.status !== "idle" && !draft.apiKeyMasked;
      if (changedSavedKey || clearedKey) {
        resetProviders.set(draft.provider, { status: "idle" });
      }
    }
    commitRowStates(
      {
        ...nextRowStates,
        ...Object.fromEntries(resetProviders),
      },
      next,
    );
  };

  const rowStatusList: ProviderRowStatus[] = providers.map(
    (draft) => rowStates[draft.provider].status,
  );

  return (
    <>
      <h1 className="text-foreground text-3xl font-light tracking-tight">
        {t("onboarding.aiTitle")}
      </h1>
      <p className="text-muted-foreground mt-2 text-sm">
        {t("onboarding.aiSubtitle")}
      </p>

      {/* display:contents keeps the existing flex layout; the form only
          exists so Enter advances when the provider configuration is valid.
          The provider editor's own buttons are type="button", so a
          key/save keypress never triggers this submit. */}
      <Form
        className="flex-1"
        layout="sections"
        onSubmit={(e) => {
          e.preventDefault();
          if (canContinue) {
            onNext();
          }
        }}
      >
        <div className="mt-8 flex flex-col gap-3">
          <AIConfigProvidersEditor
            compact
            onProvidersChange={updateProviders}
            onSaveRow={(index) => {
              detached(saveRow(index), "ai-step.save-row");
            }}
            providers={providers}
            rowStatuses={rowStatusList}
          />
          {showsPdfUnavailable && (
            <p
              className="text-muted-foreground flex items-start gap-2 text-sm"
              role="status"
            >
              <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                {t("onboarding.aiPdfUnavailable")}
              </span>
            </p>
          )}
        </div>

        <div className="mt-auto flex items-center justify-between gap-3 pt-6">
          <Button onClick={onSkip} type="button" variant="ghost">
            {t("onboarding.skipStep")}
          </Button>
          <Button
            disabled={!canContinue}
            disabledReason={t("organization.aiConfig.selectModelForEachRole")}
            type="submit"
          >
            {t("common.next")}
          </Button>
        </div>
      </Form>
    </>
  );
};
