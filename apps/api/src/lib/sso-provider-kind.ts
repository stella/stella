import { Result } from "better-result";

import type { SsoProviderKind } from "@stll/api-contract/sso";

const MICROSOFT_ISSUER_HOSTS: ReadonlySet<string> = new Set([
  "sts.windows.net",
  "login.microsoftonline.com",
]);
const GOOGLE_ISSUER_HOSTS: ReadonlySet<string> = new Set([
  "accounts.google.com",
]);
const OKTA_ISSUER_HOST_SUFFIXES = [".okta.com", ".oktapreview.com"] as const;

/**
 * The identity provider behind an issuer, read from the issuer URL's host.
 * SAML issuers are entity ids that need not be URLs; any issuer that is not
 * an http(s) URL on a known host is `generic`.
 */
export const ssoProviderKindOfIssuer = (issuer: string): SsoProviderKind => {
  const parsed = Result.try(() => new URL(issuer.trim()));
  if (parsed.isErr()) {
    return "generic";
  }
  const { protocol, hostname } = parsed.value;
  if (protocol !== "https:" && protocol !== "http:") {
    return "generic";
  }
  const host = hostname.toLowerCase();
  if (MICROSOFT_ISSUER_HOSTS.has(host)) {
    return "microsoft";
  }
  if (GOOGLE_ISSUER_HOSTS.has(host)) {
    return "google";
  }
  if (OKTA_ISSUER_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return "okta";
  }
  return "generic";
};
