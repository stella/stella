import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { AGENT_HARNESS_SUBSCRIPTIONS } from "@stll/api-contract/ai-execution";
import { useIsMounted, useLatest } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { InfoIcon } from "@stll/ui/icons";
import { ChoiceCard, ChoiceGroup } from "@stll/ui/setup-choice";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import { Text } from "@stll/ui/text";

import { AIConfigProvidersEditor } from "@/components/ai-config-providers-editor";
import type { ProviderRowStatus } from "@/components/ai-config-providers-editor";
import {
  getProviderValues,
  isProviderDraftReadyToCheck,
} from "@/components/ai-config-role-models.logic";
import type {
  ProviderCredentialDraft,
  ProviderValue,
} from "@/components/ai-config-role-models.logic";
import { AIProviderIcon } from "@/components/ai-provider-icons";
import { useProviderLabel } from "@/components/use-provider-label";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import {
  type AIChoice,
  fingerprintProviderDraft,
  isProviderRowConfirmed,
  providerValidationBody,
  type RowStateMap,
  servesRequiredRoles,
  unservedOptionalRoles,
} from "@/routes/onboarding/-components/steps/ai-step.logic";

type AIStepProps = {
  choice: AIChoice;
  /** Whether this device can run the desktop app a subscription answers
   *  through. */
  hasDesktopApp: boolean;
  onBack: () => void;
  onChoose: (choice: AIChoice) => void;
  onNext: () => void;
  onProvidersChange: (providers: ProviderCredentialDraft[]) => void;
  /** The provider turned down what this row holds. */
  onRefused: (draft: ProviderCredentialDraft) => void;
  /** Unset once the person takes their subscription, which asks for nothing;
   *  until then nobody has to answer to get past the question. */
  onSkip: (() => void) | undefined;
  providers: ProviderCredentialDraft[];
};

/** Whose subscriptions the desktop app can answer with. */
const SUBSCRIPTION_PROVIDERS = Object.values(
  AGENT_HARNESS_SUBSCRIPTIONS,
).filter((provider) => provider !== null) satisfies readonly ProviderValue[];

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

/** Whose AI account answers: the person's own subscription, which needs
 *  nothing here, or the team's API key. Continue checks a typed key, so it is
 *  entered once and there is one button to press. */
export const AIStep = ({
  choice,
  hasDesktopApp,
  onBack,
  onChoose,
  onNext,
  onProvidersChange,
  onRefused,
  onSkip,
  providers,
}: AIStepProps) => {
  const t = useTranslations();
  const tOrganization = useTranslations("organization");
  const providerLabel = useProviderLabel();

  const [rowStates, setRowStates] = useState<RowStateMap>(INITIAL_ROW_STATES);
  const rowStatesRef = useRef(rowStates);
  // A check settles after an await, against whatever providers are committed
  // by then.
  const latestProviders = useLatest(providers);
  // Skip and Back leave a check behind, which must not then move the wizard.
  const isMounted = useIsMounted();
  const editorRef = useRef<HTMLDivElement>(null);
  const commitRowStates = (next: RowStateMap) => {
    rowStatesRef.current = next;
    setRowStates(next);
  };

  const providerValues = getProviderValues(providers);
  const everyRowReady = providers.every(isProviderDraftReadyToCheck);
  const rolesServed = servesRequiredRoles(providerValues);
  const isChecking = providers.some(
    ({ provider }) => rowStates[provider].status === "checking",
  );
  const showsPdfUnavailable =
    everyRowReady &&
    rolesServed &&
    unservedOptionalRoles(providerValues).includes("pdf");

  // An OpenAI-compatible server is checked on its address and models as
  // well as its key, so its failure does not blame the key alone.
  const checkFailedTitle = (draft: ProviderCredentialDraft) =>
    draft.provider === "openai_compatible"
      ? tOrganization("aiConfig.openAICompatible.checkFailed")
      : tOrganization("aiConfig.providerKeyInvalid", {
          provider: providerLabel(draft.provider),
        });

  const checkRow = async (draft: ProviderCredentialDraft) => {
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
        [draft.provider]: { status: "invalid", savedKey: fp, refusal: null },
      });
      onRefused(draft);
      return;
    }

    if (!response.data.valid) {
      commitRowStates({
        ...rowStatesRef.current,
        [draft.provider]: {
          status: "invalid",
          savedKey: fp,
          refusal: response.data.error,
        },
      });
      onRefused(draft);
      return;
    }

    commitRowStates({
      ...rowStatesRef.current,
      [draft.provider]: { status: "valid", savedKey: fp },
    });
  };

  /** Checks what was typed and moves on once every provider answers. While
   *  something is missing, it takes the person to it instead. */
  const advance = async () => {
    if (!everyRowReady) {
      const editor = editorRef.current;
      const missing =
        editor?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
        editor?.querySelector<HTMLElement>("input:placeholder-shown");
      missing?.focus();
      return;
    }
    await Promise.all(
      providers
        .filter(
          (draft) => !isProviderRowConfirmed(draft, rowStates[draft.provider]),
        )
        .map(checkRow),
    );
    const confirmed = latestProviders.current.every((draft) =>
      isProviderRowConfirmed(draft, rowStatesRef.current[draft.provider]),
    );
    if (confirmed && isMounted()) {
      onNext();
    }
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
    commitRowStates({
      ...nextRowStates,
      ...Object.fromEntries(resetProviders),
    });
  };

  const rowStatusList: ProviderRowStatus[] = providers.map(
    (draft) => rowStates[draft.provider].status,
  );

  return (
    <>
      <SetupHeading
        reason={t("onboarding.aiSubtitle")}
        title={t("onboarding.aiTitle")}
      />
      <Form
        className="flex-1"
        layout="sections"
        onSubmit={(e) => {
          e.preventDefault();
          if (choice === "subscription") {
            onNext();
            return;
          }
          detached(advance(), "ai-step.advance");
        }}
      >
        <div className="mt-8">
          <ChoiceGroup label={t("onboarding.aiTitle")}>
            <ChoiceCard
              checked={choice === "subscription"}
              description={t("onboarding.aiSubscriptionBody")}
              marks={SUBSCRIPTION_PROVIDERS.map((provider) => (
                <AIProviderIcon
                  className="size-5"
                  key={provider}
                  provider={provider}
                />
              ))}
              note={
                hasDesktopApp ? undefined : t("onboarding.desktopNeedsComputer")
              }
              onChoose={() => onChoose("subscription")}
              title={t("onboarding.aiSubscription")}
              value="subscription"
            />
            <ChoiceCard
              checked={choice === "key"}
              description={t("onboarding.aiKeyBody")}
              details={
                choice === "key" ? (
                  <div className="flex flex-col gap-3" ref={editorRef}>
                    <AIConfigProvidersEditor
                      compact
                      onProvidersChange={updateProviders}
                      providers={providers}
                      rowStatuses={rowStatusList}
                    />
                    {providers.map((draft) => {
                      const state = rowStates[draft.provider];
                      return state.status === "invalid" ? (
                        <div
                          className="flex flex-col gap-0.5"
                          key={draft.provider}
                          role="alert"
                        >
                          <Text variant="error">{checkFailedTitle(draft)}</Text>
                          {state.refusal === null ? null : (
                            <Text variant="caption">
                              <bdi>{state.refusal}</bdi>
                            </Text>
                          )}
                        </div>
                      ) : null;
                    })}
                    {showsPdfUnavailable && (
                      <p
                        className="text-muted-foreground flex items-start gap-2 text-sm"
                        role="status"
                      >
                        <InfoIcon
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0"
                        />
                        <span className="min-w-0 flex-1">
                          {t("onboarding.aiPdfUnavailable")}
                        </span>
                      </p>
                    )}
                  </div>
                ) : undefined
              }
              onChoose={() => onChoose("key")}
              title={t("onboarding.aiKey")}
              value="key"
            />
          </ChoiceGroup>
        </div>
        <SetupFooter
          back={{ label: t("common.back"), onAct: onBack }}
          primary={{
            busy: isChecking,
            label: t("onboarding.continue"),
            submits: true,
            waitingFor:
              choice === "key" && everyRowReady && !rolesServed
                ? t("organization.aiConfig.selectModelForEachRole")
                : undefined,
          }}
          secondary={
            onSkip === undefined
              ? undefined
              : { label: t("common.skip"), onAct: onSkip }
          }
        />
      </Form>
    </>
  );
};
