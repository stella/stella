import { SSO_BRAND } from "@stll/api-contract/sso";
import type { SsoBrand, SsoProtocol } from "@stll/api-contract/sso";

import type { TranslationKey } from "@/i18n/types";
import {
  SSO_SETUP_KIND,
  SSO_SETUP_PICKER,
} from "@/routes/_protected.settings/-organization.sso-search.logic";
import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

/*
 * The providers the setup names, apart from the setup's components, so the
 * header trail can name an open setup without loading them.
 */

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

/** The guides for providers stella has no logo for, by protocol. */
export const SSO_GENERIC_PROVIDERS = [
  {
    kind: SSO_SETUP_KIND.saml,
    title: "settings.organization.sso.picker.otherSaml",
    hint: "settings.organization.sso.picker.otherSamlHint",
  },
  {
    kind: SSO_SETUP_KIND.oidc,
    title: "settings.organization.sso.picker.otherOidc",
    hint: "settings.organization.sso.picker.otherOidcHint",
  },
] as const satisfies readonly {
  kind: SsoSetupKind;
  title: TranslationKey;
  hint: TranslationKey;
}[];

/** Protocol names are standards' names, the same in every language. */
export const SSO_PROTOCOL_NAMES = {
  saml: "SAML 2.0",
  oidc: "OpenID Connect",
} as const satisfies Record<SsoProtocol, string>;

/** What an open setup is called: a provider's own name, or a label. */
export type SsoSetupName =
  { type: "name"; name: string } | { type: "label"; labelKey: TranslationKey };

/** The name of the setup `?setup=` opens: the picker or a provider's guide. */
export const ssoSetupName = (
  setup: SsoSetupKind | typeof SSO_SETUP_PICKER,
): SsoSetupName => {
  if (setup === SSO_SETUP_PICKER) {
    return {
      type: "label",
      labelKey: "settings.organization.sso.picker.title",
    };
  }
  const named = namedProvider(setup);
  if (named !== undefined) {
    return { type: "name", name: named.name };
  }
  const generic = SSO_GENERIC_PROVIDERS.find(
    (provider) => provider.kind === setup,
  );
  return generic === undefined
    ? { type: "name", name: SSO_PROTOCOL_NAMES.saml }
    : { type: "label", labelKey: generic.title };
};
