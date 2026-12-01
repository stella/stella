import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SsoProtocol } from "@stll/api-contract/sso";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";

import {
  GoogleIcon,
  MicrosoftIcon,
  OktaIcon,
} from "@/components/auth/sign-in-brand-marks";
import { CopyControl } from "@/components/copy-control";
import { env } from "@/env";
import type { TranslationKey } from "@/i18n/types";
import { browserAuthBaseUrl } from "@/lib/api-url";
import { SSO_SETUP_KIND } from "@/routes/_protected.settings/-organization.sso-search.logic";
import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

import { SSO_BRAND } from "./sso-setup.logic";
import type { SsoBrand } from "./sso-setup.logic";

/** The query the SSO settings page reads and every mutation refreshes. */
export const SSO_SETTINGS_QUERY_KEY = ["org-sso-settings"] as const;

/** An identity provider the picker names, with its real logo. */
type SsoNamedProvider = {
  kind: SsoSetupKind;
  name: string;
  brand: SsoBrand;
  /** One quiet line that tells the provider apart. */
  hint: TranslationKey;
};

/** The named providers, in the picker's order. */
export const SSO_NAMED_PROVIDERS = [
  {
    kind: SSO_SETUP_KIND.entra,
    name: "Microsoft Entra ID",
    brand: SSO_BRAND.microsoft,
    hint: "settings.organization.sso.picker.entraHint",
  },
  {
    kind: SSO_SETUP_KIND.google,
    name: "Google Workspace",
    brand: SSO_BRAND.google,
    hint: "settings.organization.sso.picker.googleHint",
  },
  {
    kind: SSO_SETUP_KIND.okta,
    name: "Okta",
    brand: SSO_BRAND.okta,
    hint: "settings.organization.sso.picker.oktaHint",
  },
] as const satisfies readonly SsoNamedProvider[];

/** The named provider a guide is for; none for the generic guides. */
export const namedProvider = (
  kind: SsoSetupKind,
): SsoNamedProvider | undefined =>
  SSO_NAMED_PROVIDERS.find((provider) => provider.kind === kind);

/** Protocol names are standards' names, the same in every language. */
export const SSO_PROTOCOL_NAMES = {
  saml: "SAML 2.0",
  oidc: "OpenID Connect",
} as const satisfies Record<SsoProtocol, string>;

const BRAND_MARKS = {
  microsoft: MicrosoftIcon,
  google: GoogleIcon,
  okta: OktaIcon,
} as const satisfies Record<SsoBrand, () => ReactNode>;

/** An identity provider's own logo. */
export const SsoBrandMark = ({ brand }: { brand: SsoBrand }) => {
  const Mark = BRAND_MARKS[brand];
  return <Mark />;
};

/** The origin Better Auth answers on in this deployment. */
export const ssoAuthOrigin = (): string => browserAuthBaseUrl();

/** The web app's public origin, which serves the sign-in page. */
export const ssoAppOrigin = (): string => env.VITE_PUBLIC_APP_URL;

const boldTag = (chunks: ReactNode) => (
  <strong className="text-foreground font-medium">{chunks}</strong>
);

/**
 * Bold UI names inside a guide's sentences, and the external link a
 * sentence names when the guide has one.
 */
export const useGuideRichText = () => {
  const t = useTranslations();
  return {
    t,
    tags: (href?: string) =>
      href === undefined
        ? { b: boldTag }
        : {
            b: boldTag,
            link: (chunks: ReactNode) => (
              <Button
                render={
                  <a
                    href={sanitizeHref(href)}
                    rel="noreferrer"
                    target="_blank"
                  />
                }
                size="inline"
                variant="link"
              >
                {chunks}
              </Button>
            ),
          },
  };
};

type CopyValueFieldProps = {
  label: ReactNode;
  /** A quiet note beside the label (required, optional, replace...). */
  note?: ReactNode;
  value: string;
};

/** A value an administrator copies elsewhere: its name, the value, Copy. */
export const CopyValueField = ({ label, note, value }: CopyValueFieldProps) => (
  <div className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
      <span className="text-foreground font-medium">{label}</span>
      {note !== undefined && (
        <span className="text-muted-foreground text-xs">{note}</span>
      )}
    </div>
    <div className="border-border flex items-start gap-2 rounded-lg border py-1 ps-3 pe-1">
      {/* The whole value stays readable: long URLs wrap anywhere, never
          past the card edge, and never hide their tail behind an ellipsis. */}
      <code
        className="text-foreground min-w-0 flex-1 py-1 font-mono text-xs wrap-anywhere"
        dir="ltr"
      >
        {value}
      </code>
      <CopyControl size="xs" text={value} variant="ghost" />
    </div>
  </div>
);

type WizardFooterProps = {
  onBack: () => void;
  /** The step's forward action: next, save, or finish. */
  primary: ReactNode;
};

/** A guide step's Back and its forward action. */
export const WizardFooter = ({ onBack, primary }: WizardFooterProps) => {
  const t = useTranslations();
  return (
    <div className="border-border flex flex-wrap items-center justify-between gap-3 border-t pt-4">
      <Button onClick={onBack} type="button" variant="outline">
        {t("common.back")}
      </Button>
      {primary}
    </div>
  );
};
