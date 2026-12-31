import { useState } from "react";
import type { ReactNode } from "react";

import { Link, Navigate, useNavigate, useRouter } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { identifySsoBrand } from "@stll/api-contract/sso";
import type {
  OrganizationSsoProviderSummary,
  OrganizationSsoSettingsResponse,
} from "@stll/api-contract/sso";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon, NewTabIcon } from "@stll/ui/icons";
import { StepProgress } from "@stll/ui/step-progress";

import { SsoBrandMark } from "@/components/auth/sso-provider-mark";
import {
  namedProvider,
  SSO_PROTOCOL_NAMES,
} from "@/features/sso/sso-providers";
import { SSO_SETUP_PICKER } from "@/features/sso/sso-setup-kinds";
import type { SsoSetupKind } from "@/features/sso/sso-setup-kinds";
import { detached } from "@/lib/detached";

import { SsoProvisioningModeField } from "./sso-active";
import {
  OidcConnectStep,
  SamlConnectStep,
  SsoDomainsNeeded,
} from "./sso-connect-steps";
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
  resolveGuideConnection,
  resolveGuideStep,
  samlServiceProviderUrls,
  SSO_GUIDE_STEPS,
  SSO_SETUP_PROTOCOL,
} from "./sso-setup.logic";
import type { SamlServiceProviderUrls, SsoGuideStep } from "./sso-setup.logic";
import {
  CopyValueField,
  ssoAppOrigin,
  ssoAuthOrigin,
  SsoOrganizationLine,
  WizardStep,
} from "./sso-shared";

const SSO_SETTINGS_PATH = "/settings/organization/sso";

type SsoSetupWizardProps = {
  kind: SsoSetupKind;
  /** The URL's 1-based step. */
  requestedStep: number | undefined;
  /** The URL's provider id. */
  connectionId: string | undefined;
  settings: OrganizationSsoSettingsResponse;
  /** The organization the connection is saved into; none while it loads. */
  organizationName: string | undefined;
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
 * One identity provider's setup guide: the step progress across the top and
 * one step per screen. The step and the provider id live in the URL, so Back, reload
 * and a shared link land on the same screen with the same values.
 */
export const SsoSetupWizard = ({
  connectionId,
  kind,
  onChanged,
  organizationName,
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
    <div className="flex max-w-2xl flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          aria-label={t("common.goBack")}
          onClick={goBack}
          size="icon-sm"
          variant="muted"
        >
          <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
        </Button>
        {named !== undefined && <SsoBrandMark brand={named.brand} />}
        <div className="flex min-w-0 flex-col">
          {name !== null && (
            <span className="text-foreground text-sm font-medium">{name}</span>
          )}
          <span className="text-muted-foreground text-xs">
            {SSO_PROTOCOL_NAMES[protocol]}
          </span>
        </div>
        {/* The setup opens in whichever organization is active, so every
            step names the one the connection is saved into. */}
        <SsoOrganizationLine
          className="ms-auto min-w-0 text-xs"
          organizationName={organizationName}
        />
      </div>
      <StepProgress
        currentStep={index}
        label={t("settings.organization.sso.wizard.stepsLabel")}
        steps={steps.map((entry) => ({
          key: entry,
          label: t(guideStepLabels(kind, entry).rail),
        }))}
      />
      <section className="flex min-w-0 flex-col gap-6">
        <Heading level={1} variant="title">
          {t(guideStepLabels(kind, step).title)}
        </Heading>
        <WizardStepBody
          first={index === 0}
          goNext={next}
          kind={kind}
          onChanged={onChanged}
          onSavedAt={saveAndAdvance}
          provider={provider}
          providerId={providerId}
          providerName={name}
          settings={settings}
          step={step}
          verifiedDomains={verifiedDomains}
        />
      </section>
    </div>
  );
};

type WizardStepBodyProps = {
  /** The guide's first step, where a missing domain is said first. */
  first: boolean;
  kind: SsoSetupKind;
  step: SsoGuideStep;
  provider: OrganizationSsoProviderSummary | undefined;
  providerId: string | undefined;
  providerName: string | null;
  verifiedDomains: readonly string[];
  settings: OrganizationSsoSettingsResponse;
  goNext: ReactNode;
  onChanged: () => Promise<void>;
  /** After the connect step saved; carries the saved provider's id. */
  onSavedAt: (connection: string | undefined) => Promise<void>;
};

/** The open step's content and its action, in the one step frame. */
const WizardStepBody = ({
  first,
  goNext,
  kind,
  onChanged,
  onSavedAt,
  provider,
  providerId,
  providerName,
  settings,
  step,
  verifiedDomains,
}: WizardStepBodyProps) => {
  const t = useTranslations();
  const domainsTruncated = settings.truncatedLists.includes("domains");
  // Saving the connection needs a verified domain; the guide says so on its
  // first step, where DNS can start propagating while the provider is set up.
  const domainsNeeded = first &&
    provider === undefined &&
    verifiedDomains.length === 0 && (
      <SsoDomainsNeeded
        domains={settings.domains}
        domainsTruncated={domainsTruncated}
        onChanged={onChanged}
      />
    );
  switch (step) {
    case "createApp":
    case "downloadMetadata":
    case "assign":
      return (
        <WizardStep primary={goNext}>
          {domainsNeeded}
          <InstructionStep kind={kind} step={step} />
        </WizardStep>
      );
    case "spValues":
    case "attributes": {
      if (kind === "oidc" || providerId === undefined) {
        return null;
      }
      return (
        <WizardStep primary={goNext}>
          {step === "spValues" ? (
            <SpValuesStep kind={kind} urls={spUrlsFor(provider, providerId)} />
          ) : (
            <AttributesStep kind={kind} />
          )}
        </WizardStep>
      );
    }
    case "connect":
      if (provider !== undefined) {
        return (
          <WizardStep primary={goNext}>
            <SavedConnection
              onChanged={onChanged}
              provider={provider}
              providerName={providerName}
              settings={settings}
            />
          </WizardStep>
        );
      }
      if (kind === "oidc") {
        return (
          <OidcConnectStep
            domains={settings.domains}
            domainsTruncated={domainsTruncated}
            onChanged={onChanged}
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
          domains={settings.domains}
          domainsTruncated={domainsTruncated}
          kind={kind}
          onChanged={onChanged}
          onSaved={onSavedAt}
          providerId={providerId}
          serviceProviderUrls={spUrlsFor(provider, providerId)}
          verifiedDomains={verifiedDomains}
        />
      );
    case "redirect":
      return provider === undefined ? null : (
        <WizardStep primary={goNext}>
          <GuideIntro messageKey="settings.organization.sso.oidc.redirectIntro" />
          <CopyValueField
            label={t("settings.organization.sso.connect.redirectUriLabel")}
            value={provider.callbackUrl}
          />
        </WizardStep>
      );
    case "test":
      return provider === undefined ? null : (
        <WizardStep
          primary={
            <Button render={<Link to={SSO_SETTINGS_PATH} />}>
              {t("settings.organization.sso.wizard.finish")}
            </Button>
          }
        >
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
              <NewTabIcon />
              {t("settings.organization.sso.wizard.testAction")}
              <span className="sr-only"> {t("common.openInNewTab")}</span>
            </Button>
          </div>
        </WizardStep>
      );
    default:
      step satisfies never;
      return panic(`Unhandled SSO guide step ${String(step)}`);
  }
};

type SavedConnectionProps = {
  provider: OrganizationSsoProviderSummary;
  providerName: string | null;
  settings: OrganizationSsoSettingsResponse;
  onChanged: () => Promise<void>;
};

/**
 * The connect step once its connection is saved: what was saved, how a first
 * sign-in by someone new is handled, and what comes next.
 */
const SavedConnection = ({
  onChanged,
  provider,
  providerName,
  settings,
}: SavedConnectionProps) => {
  const t = useTranslations();
  const brand = identifySsoBrand(provider.issuer);
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <span className="text-success">
          {t("settings.organization.sso.wizard.connectionSaved")}
        </span>{" "}
        <span className="text-muted-foreground">
          {t("settings.organization.sso.wizard.savedNext")}
        </span>
      </p>
      <DetailsGrid labelWidth="lg" variant="list">
        <DetailsItem
          label={t("settings.organization.sso.wizard.savedProvider")}
        >
          <span className="flex min-w-0 items-center gap-2">
            {brand !== null && <SsoBrandMark brand={brand} />}
            <span>
              {provider.displayName ?? providerName ?? provider.providerId}
              {" · "}
              {SSO_PROTOCOL_NAMES[provider.protocol]}
            </span>
          </span>
        </DetailsItem>
        <DetailsItem
          label={
            provider.protocol === "saml"
              ? t("settings.organization.sso.connect.idpEntityIdLabel")
              : t("settings.organization.sso.connect.issuerLabel")
          }
        >
          <bdi className="font-mono text-xs" dir="ltr">
            {provider.issuer}
          </bdi>
        </DetailsItem>
        <DetailsItem
          label={t("settings.organization.sso.connect.domainsLabel")}
        >
          <bdi dir="ltr">{provider.domains.join(", ")}</bdi>
        </DetailsItem>
      </DetailsGrid>
      <CopyValueField
        label={t("settings.organization.sso.active.signInLink")}
        value={provider.launchUrl}
      />
      <div className="flex flex-col gap-2">
        <SsoProvisioningModeField
          onChanged={onChanged}
          provisioningMode={settings.provisioningMode}
        />
        <p className="text-muted-foreground text-sm">
          {t("settings.organization.sso.active.provisioningDescription")}
        </p>
      </div>
    </div>
  );
};
