import { useState } from "react";
import type { ReactNode } from "react";

import { Link, Navigate, useNavigate, useRouter } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type {
  OrganizationSsoProviderSummary,
  OrganizationSsoSettingsResponse,
} from "@stll/api-contract/sso";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowLeftIcon, CheckIcon, ExternalLinkIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";
import { SSO_SETUP_PICKER } from "@/routes/_protected.settings/-organization.sso-search.logic";
import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

import { OidcConnectStep, SamlConnectStep } from "./sso-connect-steps";
import {
  AttributesStep,
  GuideIntro,
  guideStepLabels,
  InstructionStep,
  SpValuesStep,
} from "./sso-guide-content";
import {
  afterGuideSave,
  draftSamlProviderId,
  guideConnectionId,
  guideStepConfirmed,
  resolveGuideConnection,
  resolveGuideStep,
  samlServiceProviderUrls,
  SSO_GUIDE_STEPS,
  SSO_SETUP_PROTOCOL,
  stepNeedsConnection,
} from "./sso-setup.logic";
import type { SamlServiceProviderUrls, SsoGuideStep } from "./sso-setup.logic";
import {
  CopyValueField,
  namedProvider,
  SSO_PROTOCOL_NAMES,
  ssoAppOrigin,
  ssoAuthOrigin,
  SsoBrandMark,
  WizardFooter,
} from "./sso-shared";

const SSO_SETTINGS_PATH = "/settings/organization/sso";

type StepMarkState = "done" | "current" | "upcoming";

const stepMarkState = ({
  current,
  done,
}: {
  current: boolean;
  done: boolean;
}): StepMarkState => {
  if (done) {
    return "done";
  }
  return current ? "current" : "upcoming";
};

const STEP_MARK_CLASS = {
  done: "border-success text-success",
  current: "border-foreground text-foreground",
  upcoming: "border-border text-muted-foreground",
} as const satisfies Record<StepMarkState, string>;

type SsoSetupWizardProps = {
  kind: SsoSetupKind;
  /** The URL's 1-based step. */
  requestedStep: number | undefined;
  /** The URL's provider id. */
  connectionId: string | undefined;
  settings: OrganizationSsoSettingsResponse;
  onChanged: () => Promise<void>;
};

/** The service-provider values a SAML guide shows: saved, or drafted. */
const spUrlsFor = (
  provider: OrganizationSsoProviderSummary | undefined,
  providerId: string,
): SamlServiceProviderUrls => {
  const draft = samlServiceProviderUrls({
    appOrigin: ssoAppOrigin(),
    authOrigin: ssoAuthOrigin(),
    providerId,
  });
  if (provider === undefined) {
    return draft;
  }
  return {
    entityId: provider.spMetadataUrl ?? draft.entityId,
    acsUrl: provider.acsUrl ?? draft.acsUrl,
    launchUrl: provider.launchUrl,
  };
};

/**
 * One identity provider's setup guide: a rail of numbered steps and one step
 * per screen. The step and the provider id live in the URL, so Back, reload
 * and a shared link land on the same screen with the same values.
 */
export const SsoSetupWizard = ({
  connectionId,
  kind,
  onChanged,
  requestedStep,
  settings,
}: SsoSetupWizardProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const router = useRouter();
  const protocol = SSO_SETUP_PROTOCOL[kind];
  const [draftId] = useState(() =>
    draftSamlProviderId((buffer) => crypto.getRandomValues(buffer)),
  );
  const connection = resolveGuideConnection({
    kind,
    connectionId,
    providers: settings.providers,
  });
  const provider =
    connection.type === "saved" ? connection.provider : undefined;
  const providerId = guideConnectionId(connection);
  const connected = provider !== undefined;
  const steps: readonly SsoGuideStep[] = SSO_GUIDE_STEPS[kind];
  const index = resolveGuideStep({ connected, kind, requested: requestedStep });
  const step =
    steps.at(index) ?? panic(`SSO guide step ${index} is out of range`);
  const verifiedDomains = settings.domains
    .filter((domain) => domain.status === "verified")
    .map((domain) => domain.domain);
  const named = namedProvider(kind);
  const name = named?.name ?? provider?.displayName ?? null;

  const goTo = (target: number, id = providerId) => {
    detached(
      navigate({
        to: SSO_SETTINGS_PATH,
        search: {
          setup: kind,
          step: String(target + 1),
          ...(id === undefined ? {} : { connection: id }),
        },
      }),
      "sso-setup.open-step",
    );
  };
  const goBack = () => {
    if (index === 0) {
      detached(
        navigate({
          to: SSO_SETTINGS_PATH,
          search: { setup: SSO_SETUP_PICKER },
        }),
        "sso-setup.back-to-picker",
      );
      return;
    }
    goTo(index - 1);
  };
  const next = (
    <Button onClick={() => goTo(index + 1)} type="button">
      {t("settings.organization.sso.wizard.next")}
    </Button>
  );

  const saveAndAdvance = async (savedId: string | undefined) => {
    const savedAt = index;
    await onChanged();
    const { search } = router.state.location;
    const outcome = afterGuideSave({
      kind,
      savedAt,
      current: {
        setup: search.setup,
        step:
          search.step === undefined
            ? undefined
            : parseIntegerToken(search.step, { sign: "unsigned" }).unwrapOr(
                undefined,
              ),
      },
    });
    if (outcome === "advance") {
      goTo(savedAt + 1, savedId);
    } else if (outcome === "keepConnection" && savedId !== undefined) {
      detached(
        navigate({
          to: SSO_SETTINGS_PATH,
          search: (previous) => ({ ...previous, connection: savedId }),
          replace: true,
        }),
        "sso-setup.keep-connection",
      );
    }
  };

  if (connection.type === "needsDraft" || connection.type === "mismatch") {
    // Before any step renders, the URL gets the id the guide's values are
    // built from: a SAML guide's draft id, and no id for a link that named
    // a provider of the other protocol. The current entry is replaced, so
    // Back does not return to the URL without it.
    return (
      <Navigate
        replace
        search={{
          setup: kind,
          ...(requestedStep === undefined
            ? {}
            : { step: String(requestedStep) }),
          ...(protocol === "saml" ? { connection: draftId } : {}),
        }}
        to={SSO_SETTINGS_PATH}
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Button
          render={
            <Link search={{ setup: SSO_SETUP_PICKER }} to={SSO_SETTINGS_PATH} />
          }
          size="sm"
          variant="ghost"
        >
          <DirectionalIcon icon={ArrowLeftIcon} />
          {t("settings.organization.sso.wizard.chooseAnother")}
        </Button>
      </div>
      <div className="flex flex-col gap-8 md:flex-row">
        <nav
          aria-label={t("settings.organization.sso.wizard.stepsLabel")}
          className="flex shrink-0 flex-col gap-3 md:w-60"
        >
          <div className="flex items-center gap-3 px-2">
            {named !== undefined && <SsoBrandMark brand={named.brand} />}
            <div className="flex min-w-0 flex-col">
              {name !== null && (
                <span className="text-foreground text-sm font-medium">
                  {name}
                </span>
              )}
              <span className="text-muted-foreground text-xs">
                {SSO_PROTOCOL_NAMES[protocol]}
              </span>
            </div>
          </div>
          <ol className="flex flex-col gap-0.5">
            {steps.map((entry, position) => {
              const current = position === index;
              const done = guideStepConfirmed(kind, position, connected);
              const locked = !connected && stepNeedsConnection(kind, position);
              return (
                <li key={entry}>
                  <Button
                    aria-current={current ? "step" : undefined}
                    className="w-full justify-start"
                    disabled={locked}
                    disabledReason={t(
                      "settings.organization.sso.wizard.lockedStep",
                    )}
                    onClick={() => goTo(position)}
                    selected={current}
                    size="row"
                    type="button"
                    variant="ghost"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "text-2xs flex size-5 shrink-0 items-center justify-center rounded-full border tabular-nums",
                        STEP_MARK_CLASS[stepMarkState({ current, done })],
                      )}
                    >
                      {done ? <CheckIcon className="size-3" /> : position + 1}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1",
                        !current && !done && "text-muted-foreground",
                      )}
                    >
                      {t(guideStepLabels(kind, entry).rail)}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ol>
        </nav>
        <section className="flex min-w-0 flex-1 flex-col gap-6">
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-sm">
              {t("common.stepCounter", {
                current: String(index + 1),
                total: String(steps.length),
              })}
            </span>
            <h1 className="text-xl font-semibold">
              {t(guideStepLabels(kind, step).title)}
            </h1>
          </div>
          <WizardStepBody
            goBack={goBack}
            goNext={next}
            kind={kind}
            onChanged={onChanged}
            onSavedAt={saveAndAdvance}
            provider={provider}
            providerId={providerId}
            providerName={name}
            step={step}
            verifiedDomains={verifiedDomains}
          />
        </section>
      </div>
    </div>
  );
};

type WizardStepBodyProps = {
  kind: SsoSetupKind;
  step: SsoGuideStep;
  provider: OrganizationSsoProviderSummary | undefined;
  providerId: string | undefined;
  providerName: string | null;
  verifiedDomains: readonly string[];
  goBack: () => void;
  goNext: ReactNode;
  onChanged: () => Promise<void>;
  /** After the connect step saved; carries the saved provider's id. */
  onSavedAt: (connection: string | undefined) => Promise<void>;
};

/** The open step's content and its footer. */
const WizardStepBody = ({
  goBack,
  goNext,
  kind,
  onSavedAt,
  provider,
  providerId,
  providerName,
  step,
  verifiedDomains,
}: WizardStepBodyProps) => {
  const t = useTranslations();
  switch (step) {
    case "createApp":
    case "downloadMetadata":
    case "assign":
      return (
        <>
          <InstructionStep kind={kind} step={step} />
          <WizardFooter onBack={goBack} primary={goNext} />
        </>
      );
    case "spValues":
    case "attributes": {
      if (kind === "oidc" || providerId === undefined) {
        return null;
      }
      return (
        <>
          {step === "spValues" ? (
            <SpValuesStep kind={kind} urls={spUrlsFor(provider, providerId)} />
          ) : (
            <AttributesStep kind={kind} />
          )}
          <WizardFooter onBack={goBack} primary={goNext} />
        </>
      );
    }
    case "connect":
      if (provider !== undefined) {
        return (
          <>
            <p className="text-success text-sm">
              {t("settings.organization.sso.wizard.connectionSaved")}
            </p>
            <WizardFooter onBack={goBack} primary={goNext} />
          </>
        );
      }
      if (kind === "oidc") {
        return (
          <OidcConnectStep
            onBack={goBack}
            onSaved={onSavedAt}
            verifiedDomains={verifiedDomains}
          />
        );
      }
      if (providerId === undefined) {
        return null;
      }
      return (
        <SamlConnectStep
          kind={kind}
          onBack={goBack}
          onSaved={onSavedAt}
          providerId={providerId}
          verifiedDomains={verifiedDomains}
        />
      );
    case "redirect":
      return provider === undefined ? null : (
        <>
          <GuideIntro messageKey="settings.organization.sso.oidc.redirectIntro" />
          <CopyValueField
            label={t("settings.organization.sso.connect.redirectUriLabel")}
            value={provider.callbackUrl}
          />
          <WizardFooter onBack={goBack} primary={goNext} />
        </>
      );
    case "test":
      return provider === undefined ? null : (
        <>
          <p className="text-muted-foreground text-sm">
            {t("settings.organization.sso.wizard.testBody", {
              provider: providerName ?? provider.displayName ?? provider.issuer,
            })}
          </p>
          <div>
            <Button
              render={
                <a
                  href={sanitizeHref(provider.launchUrl)}
                  rel="noreferrer"
                  target="_blank"
                />
              }
              variant="outline"
            >
              <ExternalLinkIcon />
              {t("settings.organization.sso.wizard.testAction")}
            </Button>
          </div>
          <WizardFooter
            onBack={goBack}
            primary={
              <Button render={<Link to={SSO_SETTINGS_PATH} />}>
                {t("settings.organization.sso.wizard.finish")}
              </Button>
            }
          />
        </>
      );
    default:
      step satisfies never;
      return panic(`Unhandled SSO guide step ${String(step)}`);
  }
};
