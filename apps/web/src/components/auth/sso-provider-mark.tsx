import type { ReactNode } from "react";

import type { PublicSsoProviderOption, SsoBrand } from "@stll/api-contract/sso";
import { GoogleIcon, MicrosoftIcon, OktaIcon } from "@stll/ui/brand-icons";

import type { TranslationKey } from "@/i18n/types";

export const BRAND_MARKS = {
  microsoft: MicrosoftIcon,
  google: GoogleIcon,
  okta: OktaIcon,
} as const satisfies Record<SsoBrand, () => ReactNode>;

/** An identity provider's own logo. */
export const SsoBrandMark = ({ brand }: { brand: SsoBrand }) => {
  const Mark = BRAND_MARKS[brand];
  return <Mark />;
};

/**
 * How a sign-in screen presents a provider: by its brand, or in words
 * (`generic`) for a provider stella ships no logo for.
 */
export type SsoProviderLook = SsoBrand | "generic";

export const ssoProviderLook = ({
  brand,
}: Pick<PublicSsoProviderOption, "brand">): SsoProviderLook =>
  brand ?? "generic";

/**
 * The identity provider's own logo, or nothing for a provider without one:
 * a generic connection is named in words, never given a stand-in mark.
 */
export const SsoProviderMark = ({ look }: { look: SsoProviderLook }) =>
  look === "generic" ? null : <SsoBrandMark brand={look} />;

/** "Continue with <provider>", in words for a provider without a mark. */
export const SSO_CONTINUE_LABEL = {
  microsoft: "auth.sso.continueWithProvider.microsoft",
  google: "auth.sso.continueWithProvider.google",
  okta: "auth.sso.continueWithProvider.okta",
  generic: "auth.sso.continueWithProvider.generic",
} as const satisfies Record<SsoProviderLook, TranslationKey>;
