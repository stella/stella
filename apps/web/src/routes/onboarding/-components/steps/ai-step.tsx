import { useId, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { AGENT_HARNESS_SUBSCRIPTIONS } from "@stll/api-contract/ai-execution";
import { useIsMounted, useLatest } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { ChoiceCard, ChoiceGroup } from "@stll/ui/setup-choice";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import { Text } from "@stll/ui/text";
import { cn } from "@stll/ui/utils";

import { isProviderRoleSupported } from "@/components/ai-config-role-models.logic";
import type { ProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import { AIProviderIcon } from "@/components/ai-provider-icons";
import { AIProviderKeyFields } from "@/components/ai-provider-key-fields";
import { OpenAICompatibleFields } from "@/components/ai-provider-openai-compatible-fields";
import { AIProviderRefusal } from "@/components/ai-provider-refusal";
import {
  keyRefusalId,
  providerRefusalId,
} from "@/components/ai-provider-refusal.logic";
import { KEY_ROW_PROVIDER_KEYS } from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { providerSetupErrorCode } from "@/lib/errors/provider-setup-guidance";
import { describeUserError } from "@/lib/errors/user-toast";
import {
  fingerprintProviderDraft,
  isProviderDraftStarted,
  providerValidationBody,
} from "@/routes/onboarding/-components/steps/ai-step.logic";
import type {
  AIChoice,
  KeyCheck,
} from "@/routes/onboarding/-components/steps/ai-step.logic";

type AIStepProps = {
  /** Null until the person chooses: no answer is given for them. */
  choice: AIChoice | null;
  draft: ProviderCredentialDraft;
  onBack: () => void;
  onChoose: (choice: AIChoice) => void;
  onDraftChange: (draft: ProviderCredentialDraft) => void;
  /** Leaves the step with an answer, or without one. */
  onNext: (answer: AIChoice | null) => void;
  /** The provider turned down what the draft holds. */
  onRefused: (draft: ProviderCredentialDraft) => void;
};

/** Whose subscriptions the desktop app can answer with. */
const SUBSCRIPTION_PROVIDERS = Object.values(
  AGENT_HARNESS_SUBSCRIPTIONS,
).filter((provider) => provider !== null) satisfies readonly ProviderValue[];

/** The provider could not be reached to check the key. */
const PROVIDER_UNREACHABLE_STATUS = 502;

/** Whose AI account answers: the person's own subscription, which needs
 *  nothing here, or the team's API key, one to start with; more are added in
 *  Settings. Continue checks a typed key, so it is entered once and there is
 *  one button to press. */
export const AIStep = ({
  choice,
  draft,
  onBack,
  onChoose,
  onDraftChange,
  onNext,
  onRefused,
}: AIStepProps) => {
  const t = useTranslations();
  const [check, setCheck] = useState<KeyCheck>({ status: "idle" });
  // A check settles after an await, against the answer as it is by then.
  const latest = useLatest({ choice, draft });
  // Back leaves a check behind, which must not then move the wizard.
  const isMounted = useIsMounted();
  const formId = useId();
  const fieldsRef = useRef<HTMLDivElement>(null);

  /** What the provider says about `checked`. */
  const askProvider = async (
    checked: ProviderCredentialDraft,
    savedKey: string,
  ): Promise<KeyCheck> => {
    const body = providerValidationBody(checked);
    if (body === null) {
      return { status: "idle" };
    }
    const { data, error } =
      await api["ai-config"]["validate-provider"].post(body);
    if (error) {
      // An unreachable provider says nothing about the key, so it does not
      // hold the person up.
      return error.status === PROVIDER_UNREACHABLE_STATUS
        ? { status: "valid", savedKey }
        : {
            status: "unchecked",
            savedKey,
            message: describeUserError(
              toAPIError(error),
              t("organization.aiConfig.keyNotChecked"),
            ),
          };
    }
    return data.valid
      ? { status: "valid", savedKey }
      : {
          status: "invalid",
          savedKey,
          refusal: {
            provider: checked.provider,
            code: providerSetupErrorCode(data.code),
            message: data.error,
          },
        };
  };

  /** Checks what was typed and moves on once the provider takes it. While
   *  something is missing, it takes the person to it instead. */
  const advance = async () => {
    if (check.status === "checking") {
      return;
    }
    const savedKey = fingerprintProviderDraft(draft);
    if (savedKey === null) {
      const fields = fieldsRef.current;
      const missing =
        fields?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
        fields?.querySelector<HTMLElement>("input:placeholder-shown");
      missing?.focus();
      return;
    }
    if (check.status !== "valid") {
      setCheck({ status: "checking", savedKey });
      const answer = await askProvider(draft, savedKey);
      const now = latest.current;
      // An answer about a key that has since been changed counts for nothing.
      if (
        !isMounted() ||
        now.draft.provider !== draft.provider ||
        fingerprintProviderDraft(now.draft) !== savedKey
      ) {
        return;
      }
      setCheck(answer);
      if (answer.status !== "valid") {
        if (answer.status === "invalid") {
          onRefused(draft);
        }
        return;
      }
      if (now.choice !== "key") {
        return;
      }
    }
    onNext("key");
  };

  const changeDraft = (next: ProviderCredentialDraft) => {
    onDraftChange(next);
    if (
      next.provider !== draft.provider ||
      fingerprintProviderDraft(next) !== check.savedKey
    ) {
      setCheck({ status: "idle" });
    }
  };

  /** Nothing to save yet, or only a key the provider will not take. */
  const isUnanswered =
    choice === null ||
    (choice === "key" &&
      (!isProviderDraftStarted(draft) || check.status === "invalid"));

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
          if (choice === "key") {
            detached(advance(), "ai-step.advance");
          } else if (choice === "subscription") {
            onNext(choice);
          }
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
              onChoose={() => onChoose("subscription")}
              title={t("onboarding.aiSubscription")}
              value="subscription"
            />
            <ChoiceCard
              checked={choice === "key"}
              description={
                choice === "key" &&
                !isProviderRoleSupported(draft.provider, "pdf")
                  ? t("onboarding.aiPdfUnavailable")
                  : t("onboarding.aiKeyBody")
              }
              details={
                <div className="flex flex-col gap-3" ref={fieldsRef}>
                  <div
                    className={cn(
                      // The rows stretch both boxes to the taller one.
                      "grid auto-rows-fr gap-2",
                      // A server's name is longer than half a phone's row.
                      draft.provider !== "openai_compatible" && "grid-cols-2",
                    )}
                  >
                    <AIProviderKeyFields
                      draft={draft}
                      refusalId={keyRefusalId({
                        formId,
                        provider: draft.provider,
                        refusals:
                          check.status === "invalid" ? [check.refusal] : [],
                      })}
                      onChange={changeDraft}
                      options={KEY_ROW_PROVIDER_KEYS}
                    />
                  </div>
                  {draft.provider === "openai_compatible" ? (
                    <OpenAICompatibleFields
                      disabled={false}
                      draft={draft}
                      onChange={changeDraft}
                    />
                  ) : null}
                  {check.status === "invalid" ? (
                    <AIProviderRefusal
                      id={providerRefusalId({
                        formId,
                        provider: check.refusal.provider,
                      })}
                      {...check.refusal}
                    />
                  ) : null}
                  {check.status === "unchecked" && check.message !== null ? (
                    <Text role="alert" variant="error">
                      {check.message}
                    </Text>
                  ) : null}
                </div>
              }
              onChoose={() => onChoose("key")}
              title={t("organization.aiConfig.apiKey")}
              value="key"
            />
          </ChoiceGroup>
        </div>
        <SetupFooter
          back={{ label: t("common.back"), onAct: onBack }}
          primary={
            isUnanswered
              ? {
                  label: t("common.skip"),
                  onAct: () => onNext(null),
                  skips: true,
                }
              : {
                  busy: choice === "key" && check.status === "checking",
                  label: t("onboarding.continue"),
                  submits: true,
                }
          }
        />
      </Form>
    </>
  );
};
