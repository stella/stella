/*
 * The SSO setups a URL can open (`?setup=`), apart from the settings route so
 * the header trail and the route's search schema share them.
 */

/** The identity providers the setup guide walks through. */
export const SSO_SETUP_KIND = {
  entra: "entra",
  google: "google",
  okta: "okta",
  saml: "saml",
  oidc: "oidc",
} as const;
export type SsoSetupKind = (typeof SSO_SETUP_KIND)[keyof typeof SSO_SETUP_KIND];

/** `setup` value that opens the provider picker. */
export const SSO_SETUP_PICKER = "picker";
