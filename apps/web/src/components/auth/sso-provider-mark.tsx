import { panic } from "better-result";

import type { SsoProviderKind } from "@stll/api-contract/sso";

import type { TranslationKey } from "@/i18n/types";

import { GoogleIcon, MicrosoftIcon, OktaIcon } from "./sign-in-brand-marks";

/**
 * The identity provider's own logo, or nothing for a provider without one:
 * a generic connection is named in words, never given a stand-in mark.
 */
export const SsoProviderMark = ({ kind }: { kind: SsoProviderKind }) => {
  switch (kind) {
    case "microsoft":
      return <MicrosoftIcon />;
    case "google":
      return <GoogleIcon />;
    case "okta":
      return <OktaIcon />;
    case "generic":
      return null;
    default:
      kind satisfies never;
      return panic("Unhandled SSO provider kind");
  }
};

/** "Continue with <provider>", in words for a provider without a mark. */
export const SSO_CONTINUE_LABEL = {
  microsoft: "auth.sso.continueWithProvider.microsoft",
  google: "auth.sso.continueWithProvider.google",
  okta: "auth.sso.continueWithProvider.okta",
  generic: "auth.sso.continueWithProvider.generic",
} as const satisfies Record<SsoProviderKind, TranslationKey>;
