import { describe, expect, test } from "bun:test";

import { ssoProviderKindOfIssuer } from "./sso-provider-kind";

describe("ssoProviderKindOfIssuer", () => {
  test.each([
    [
      "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
      "microsoft",
    ],
    [
      "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0",
      "microsoft",
    ],
    ["https://LOGIN.microsoftonline.com/tenant/v2.0", "microsoft"],
    ["https://accounts.google.com", "google"],
    ["https://accounts.google.com/o/saml2?idpid=C0000000", "google"],
    ["http://www.okta.com/exk0000000000000000", "okta"],
    ["https://example-tenant.okta.com", "okta"],
    ["https://example-tenant.oktapreview.com/oauth2/default", "okta"],
    ["https://idp.example.test/realms/firm", "generic"],
    ["urn:example:idp", "generic"],
    ["not a url", "generic"],
    ["", "generic"],
  ] as const)("%s is %s", (issuer, kind) => {
    expect(ssoProviderKindOfIssuer(issuer)).toBe(kind);
  });

  test("a host that only contains a provider's name is generic", () => {
    expect(ssoProviderKindOfIssuer("https://okta.com.example.test")).toBe(
      "generic",
    );
    expect(ssoProviderKindOfIssuer("https://notokta.com")).toBe("generic");
    expect(
      ssoProviderKindOfIssuer("https://accounts.google.com.example.test"),
    ).toBe("generic");
    expect(
      ssoProviderKindOfIssuer("https://sts.windows.net.example.test"),
    ).toBe("generic");
  });

  test("a non-web scheme on a known host is generic", () => {
    expect(ssoProviderKindOfIssuer("ftp://accounts.google.com")).toBe(
      "generic",
    );
  });
});
