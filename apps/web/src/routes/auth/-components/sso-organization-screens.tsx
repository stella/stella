import { useRef } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isSsoCallbackErrorCode } from "@stll/api-contract/sso";
import type {
  PublicSsoProviderOption,
  SsoCallbackErrorCode,
} from "@stll/api-contract/sso";
import { ORGANIZATION_LOGO_RULES } from "@stll/auth-model";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { Avatar } from "@stll/ui/avatar";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useMountEffect } from "@stll/ui/effects";
import { Separator } from "@stll/ui/separator";

import { SignInOptionButton } from "@/components/auth/sign-in-option-button";
import {
  ssoProviderLook,
  SsoProviderMark,
} from "@/components/auth/sso-provider-mark";
import type { SsoProviderLook } from "@/components/auth/sso-provider-mark";
import { SsoProviderChoice, useSsoLaunch } from "@/components/auth/sso-sign-in";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { ssoProvidersQueryOptions } from "@/features/sso/sso-sign-in";
import type { SsoProviderSource } from "@/features/sso/sso-sign-in.logic";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";

import {
  SsoScreenHeading,
  SsoScreenPending,
} from "./sso-organization-screens.pending";

const COMPANY_DESCRIPTION = {
  microsoft: "auth.sso.company.description.microsoft",
  google: "auth.sso.company.description.google",
  okta: "auth.sso.company.description.okta",
  generic: "auth.sso.company.description.generic",
} as const satisfies Record<SsoProviderLook, TranslationKey>;

const PASSWORD_NOTE = {
  microsoft: "auth.sso.company.passwordNote.microsoft",
  google: "auth.sso.company.passwordNote.google",
  okta: "auth.sso.company.passwordNote.okta",
  generic: "auth.sso.company.passwordNote.generic",
} as const satisfies Record<SsoProviderLook, TranslationKey>;

const RETRY_WITH_ANOTHER_ACCOUNT = {
  microsoft: "auth.sso.retryWithAnotherAccount.microsoft",
  google: "auth.sso.retryWithAnotherAccount.google",
  okta: "auth.sso.retryWithAnotherAccount.okta",
  generic: "auth.sso.retryWithAnotherAccount.generic",
} as const satisfies Record<SsoProviderLook, TranslationKey>;

/** Protocol names are standards' names, the same in every language. */
const SSO_PROTOCOL_LABELS = {
  saml: "SAML 2.0",
  oidc: "OpenID Connect",
} as const satisfies Record<PublicSsoProviderOption["protocol"], string>;

/** An uploaded raster logo; anything else is never put in an image. */
const organizationLogoSrc = (logo: string | null): string | null =>
  logo !== null && ORGANIZATION_LOGO_RULES.pattern.test(logo) ? logo : null;

/** One provider's mark speaks for the screen; several fall back to words. */
const sharedLook = (
  providers: readonly PublicSsoProviderOption[],
): SsoProviderLook => {
  const [first, ...rest] = providers;
  return first !== undefined &&
    rest.every((provider) => provider.brand === first.brand)
    ? ssoProviderLook(first)
    : "generic";
};

const organizationNameOf = (providers: readonly PublicSsoProviderOption[]) =>
  providers.find((provider) => provider.organizationName !== null)
    ?.organizationName ?? null;

const SsoScreenLayout = ({
  logo,
  eyebrow,
  title,
  description,
  alert,
  children,
  footer,
}: {
  logo?: ReactNode;
  eyebrow: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  alert?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) => (
  <div className="flex w-full max-w-md flex-col gap-7">
    <div className="flex flex-col gap-2.5">
      <SsoScreenHeading
        above={<p className="text-muted-foreground text-sm">{eyebrow}</p>}
      >
        <div className="flex items-center gap-3">
          {logo}
          <h2 className="text-foreground min-w-0 flex-1 text-3xl leading-tight font-light tracking-tight text-balance wrap-break-word">
            {title}
          </h2>
        </div>
      </SsoScreenHeading>
      {alert}
      {description !== undefined && (
        <p className="text-muted-foreground text-pretty">{description}</p>
      )}
    </div>
    {children}
    {footer !== undefined && (
      <>
        <Separator />
        {footer}
      </>
    )}
  </div>
);

const OrganizationLogo = ({
  logo,
  organization,
}: {
  logo: string | null;
  organization: string | null;
}) => {
  const t = useTranslations();
  const src = organizationLogoSrc(logo);
  if (src === null || organization === null) {
    return null;
  }
  // Uploads are drawn onto a square canvas (`toOrganizationLogo`), so the
  // avatar's round frame fits every stored logo; the frame keeps its size
  // while the image decodes.
  return (
    <Avatar className="size-10">
      <img
        alt={t("auth.sso.company.logoAlt", { organization })}
        className="size-full object-contain"
        src={src}
      />
    </Avatar>
  );
};

const SignInAnotherWayLink = ({ redirectTo }: { redirectTo: string }) => {
  const t = useTranslations();
  return (
    <p className="text-muted-foreground text-sm">
      {t.rich("auth.sso.company.notMember", {
        link: (chunks) => (
          <Button
            render={<Link search={{ redirectTo }} to="/auth" />}
            size="inline"
            variant="link"
          >
            {chunks}
          </Button>
        ),
      })}
    </p>
  );
};

const SignInAnotherWayButton = ({ redirectTo }: { redirectTo: string }) => {
  const t = useTranslations();
  return (
    <Button
      className="w-full"
      render={<Link search={{ redirectTo }} to="/auth" />}
      size="lg"
    >
      {t("auth.sso.signInAnotherWay")}
    </Button>
  );
};

type OrganizationSignInProps = {
  source: SsoProviderSource;
  redirectTo: string;
  /**
   * The identity provider started this sign-in (`ssoStart`): the linked
   * provider's sign-in starts without waiting for its button.
   */
  providerStart?: boolean | undefined;
};

/** Starts a provider-started sign-in once, when it mounts. */
const StartProviderSignIn = ({ start }: { start: () => void }) => {
  const started = useRef(false);
  useMountEffect(() => {
    if (started.current) {
      return;
    }
    started.current = true;
    start();
  });
  return null;
};

/**
 * An organization's own sign-in link (`/auth?sso=<providerId>`): its name and
 * uploaded logo, one button per provider with the provider's own mark, and a
 * way back to the ordinary sign-in options.
 */
export const OrganizationSignIn = ({
  source,
  redirectTo,
  providerStart = false,
}: OrganizationSignInProps) => {
  const t = useTranslations();
  const launcher = useSsoLaunch(redirectTo);
  const view = queryView(useQuery(ssoProvidersQueryOptions(source)));

  switch (view.type) {
    case "pending":
      return <SsoScreenPending />;
    case "error":
      return <QueryViewFeedback view={view} />;
    case "empty":
      return (
        <SsoScreenLayout
          description={t("auth.sso.company.linkUnavailableDescription")}
          eyebrow={t("auth.sso.company.eyebrow")}
          title={t("auth.sso.company.linkUnavailableTitle")}
        >
          <SignInAnotherWayButton redirectTo={redirectTo} />
        </SsoScreenLayout>
      );
    case "items": {
      const providers = view.items;
      const started =
        providerStart && source.by === "providerId"
          ? providers.find(
              (provider) => provider.providerId === source.providerId,
            )
          : undefined;
      const organization = organizationNameOf(providers);
      const look = sharedLook(providers);
      return (
        <SsoScreenLayout
          description={
            source.by === "member"
              ? t("session.sso.signInRequiredDescription")
              : t(COMPANY_DESCRIPTION[look])
          }
          eyebrow={t("auth.sso.company.eyebrow")}
          footer={<SignInAnotherWayLink redirectTo={redirectTo} />}
          logo={
            <OrganizationLogo
              logo={providers.at(0)?.organizationLogo ?? null}
              organization={organization}
            />
          }
          title={organization ?? t("auth.sso.company.fallbackTitle")}
        >
          <div className="flex flex-col gap-3">
            {started !== undefined && (
              <StartProviderSignIn
                start={() => {
                  detached(
                    launcher.launch({ provider: started, providerStart: true }),
                    "sso-sign-in.provider-started",
                  );
                }}
              />
            )}
            <SsoProviderChoice launcher={launcher} providers={providers} />
            <p className="text-muted-foreground text-xs">
              {t(PASSWORD_NOTE[look])}
            </p>
          </div>
        </SsoScreenLayout>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled SSO provider view");
  }
};

/** What a failed SSO callback offers next. */
type SsoErrorAction = "retry" | "retryWithAnotherAccount" | "signInAnotherWay";

type SsoErrorCopy = {
  title: TranslationKey;
  reason: TranslationKey;
  step: TranslationKey;
  action: SsoErrorAction;
};

const SSO_ERROR_COPY = {
  sso_unavailable: {
    title: "auth.sso.errors.unavailable.title",
    reason: "auth.sso.errors.unavailable.reason",
    step: "auth.sso.errors.unavailable.step",
    action: "signInAnotherWay",
  },
  sso_protocol_unavailable: {
    title: "auth.sso.errors.protocolUnavailable.title",
    reason: "auth.sso.errors.protocolUnavailable.reason",
    step: "auth.sso.errors.protocolUnavailable.step",
    action: "signInAnotherWay",
  },
  sso_email_unverified: {
    title: "auth.sso.errors.emailUnverified.title",
    reason: "auth.sso.errors.emailUnverified.reason",
    step: "auth.sso.errors.emailUnverified.step",
    action: "retry",
  },
  sso_email_domain_not_allowed: {
    title: "auth.sso.errors.emailDomainNotAllowed.title",
    reason: "auth.sso.errors.emailDomainNotAllowed.reason",
    step: "auth.sso.errors.emailDomainNotAllowed.step",
    action: "retryWithAnotherAccount",
  },
  sso_account_link_unavailable: {
    title: "auth.sso.errors.accountLinkUnavailable.title",
    reason: "auth.sso.errors.accountLinkUnavailable.reason",
    step: "auth.sso.errors.accountLinkUnavailable.step",
    action: "signInAnotherWay",
  },
  sso_provider_replaced: {
    title: "auth.sso.errors.providerReplaced.title",
    reason: "auth.sso.errors.providerReplaced.reason",
    step: "auth.sso.errors.providerReplaced.step",
    action: "signInAnotherWay",
  },
  sso_nonce_mismatch: {
    title: "auth.sso.errors.nonceMismatch.title",
    reason: "auth.sso.errors.nonceMismatch.reason",
    step: "auth.sso.errors.nonceMismatch.step",
    action: "retry",
  },
  sso_browser_mismatch: {
    title: "auth.sso.errors.browserMismatch.title",
    reason: "auth.sso.errors.browserMismatch.reason",
    step: "auth.sso.errors.browserMismatch.step",
    action: "retry",
  },
  sso_sign_in_failed: {
    title: "auth.sso.errors.signInFailed.title",
    reason: "auth.sso.errors.signInFailed.reason",
    step: "auth.sso.errors.signInFailed.step",
    action: "retry",
  },
} as const satisfies Record<SsoCallbackErrorCode, SsoErrorCopy>;

/** A code the identity provider path returned that this page has no copy for. */
const UNRECOGNIZED_SSO_ERROR: SsoCallbackErrorCode = "sso_sign_in_failed";

/**
 * Codes come from the URL. Only a code-shaped value is echoed back to an
 * administrator, so a crafted link cannot put arbitrary text on the page.
 */
const DISPLAYABLE_ERROR_CODE = /^[a-z0-9_]{1,64}$/u;

type SsoErrorScreenProps = {
  code: string;
  source: SsoProviderSource | null;
  redirectTo: string;
};

/**
 * A single sign-on attempt that came back with an error: what happened in
 * plain words, what to do next, and the technical code for an administrator.
 */
export const SsoErrorScreen = ({
  code,
  source,
  redirectTo,
}: SsoErrorScreenProps) => {
  const t = useTranslations();
  const launcher = useSsoLaunch(redirectTo);
  const providersQuery = useQuery({
    ...ssoProvidersQueryOptions(source ?? { by: "member" }),
    enabled: source !== null,
  });
  const view = queryView(providersQuery);
  if (source !== null && view.type === "pending") {
    return <SsoScreenPending />;
  }

  const copy =
    SSO_ERROR_COPY[
      isSsoCallbackErrorCode(code) ? code : UNRECOGNIZED_SSO_ERROR
    ];
  const providers = view.type === "items" ? view.items : [];
  const organization = organizationNameOf(providers);
  const retryProvider = providers.length === 1 ? providers.at(0) : undefined;
  const action =
    copy.action !== "signInAnotherWay" && retryProvider !== undefined
      ? copy.action
      : "signInAnotherWay";

  return (
    <SsoScreenLayout
      alert={
        <p className="text-destructive-foreground text-pretty" role="alert">
          {t(copy.reason)}
        </p>
      }
      description={t(copy.step)}
      eyebrow={
        organization === null
          ? t("auth.sso.company.eyebrow")
          : t("auth.sso.company.eyebrowWithOrganization", { organization })
      }
      footer={
        action === "signInAnotherWay" ? undefined : (
          <SignInAnotherWayLink redirectTo={redirectTo} />
        )
      }
      title={t(copy.title)}
    >
      <div className="flex flex-col gap-3">
        {action === "signInAnotherWay" || retryProvider === undefined ? (
          <SignInAnotherWayButton redirectTo={redirectTo} />
        ) : (
          <SignInOptionButton
            disabled={launcher.pendingProviderId !== null}
            disabledReason={t("auth.confirmingHandoff")}
            icon={<SsoProviderMark look={ssoProviderLook(retryProvider)} />}
            label={
              action === "retryWithAnotherAccount"
                ? t(RETRY_WITH_ANOTHER_ACCOUNT[ssoProviderLook(retryProvider)])
                : t("common.tryAgain")
            }
            loading={launcher.pendingProviderId !== null}
            onClick={() => {
              detached(
                launcher.launch({ provider: retryProvider }),
                "sso-error.retry",
              );
            }}
          />
        )}
        <Accordion>
          <AccordionItem>
            <AccordionTrigger size="sm" variant="muted">
              {t("auth.sso.adminDetails")}
            </AccordionTrigger>
            <AccordionPanel size="sm">
              <DetailsGrid orientation="vertical" variant="list">
                <DetailsItem label={t("auth.sso.errorCode")}>
                  {DISPLAYABLE_ERROR_CODE.test(code) ? (
                    <code className="font-mono text-xs break-all">{code}</code>
                  ) : null}
                </DetailsItem>
                {retryProvider === undefined ? null : (
                  <DetailsItem label={t("auth.sso.provider")}>
                    {t("auth.sso.providerDetail", {
                      name:
                        retryProvider.displayName ?? retryProvider.providerId,
                      protocol: SSO_PROTOCOL_LABELS[retryProvider.protocol],
                    })}
                  </DetailsItem>
                )}
              </DetailsGrid>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      </div>
    </SsoScreenLayout>
  );
};
