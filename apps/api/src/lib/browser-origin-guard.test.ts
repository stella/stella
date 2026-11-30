import { describe, expect, test } from "bun:test";

import { shouldRejectBrowserMutation } from "@/api/lib/browser-origin-guard";

const allowedOrigins = ["https://my.example.com", /^chrome-extension:\/\//u];
const providerFormPost = {
  origin: "https://idp.example",
  pathname: "/api/auth/callback/idp",
};
const samlAssertionConsumer =
  /^\/api\/auth\/sso\/saml2\/sp\/acs\/[A-Za-z0-9_-]+$/u;
const guard = (
  request: Pick<
    Parameters<typeof shouldRejectBrowserMutation>[0],
    "method" | "origin" | "secFetchSite"
  > & { pathname?: string },
) =>
  shouldRejectBrowserMutation({
    allowedOrigins,
    anyOriginFormPostPaths: [samlAssertionConsumer],
    crossSiteFormPosts: [providerFormPost],
    pathname: "/workspaces",
    ...request,
  });

describe("browser mutation origin guard", () => {
  test("allows safe methods and trusted browser origins", () => {
    expect(
      guard({
        method: "GET",
        origin: "https://attacker.example",
        secFetchSite: "cross-site",
      }),
    ).toBe(false);
    expect(
      guard({
        method: "POST",
        origin: "https://my.example.com",
        secFetchSite: "same-origin",
      }),
    ).toBe(false);
  });

  test("rejects untrusted browser mutations, including sibling sites", () => {
    expect(
      guard({
        method: "POST",
        origin: "https://attacker.example",
        secFetchSite: "cross-site",
      }),
    ).toBe(true);
    expect(
      guard({
        method: "DELETE",
        origin: null,
        secFetchSite: "same-site",
      }),
    ).toBe(true);
  });

  test("keeps non-browser clients and configured extensions working", () => {
    expect(
      guard({
        method: "PATCH",
        origin: null,
        secFetchSite: null,
      }),
    ).toBe(false);
    expect(
      guard({
        method: "PUT",
        origin: "chrome-extension://abcdefghijklmnop",
        secFetchSite: "cross-site",
      }),
    ).toBe(false);
  });

  test("admits a provider's form post only from its origin, to its path, as a POST", () => {
    expect(
      guard({
        method: "POST",
        origin: providerFormPost.origin,
        pathname: providerFormPost.pathname,
        secFetchSite: "cross-site",
      }),
    ).toBe(false);
    // Any other combination stays refused.
    for (const request of [
      {
        origin: "https://attacker.example",
        pathname: providerFormPost.pathname,
      },
      { origin: providerFormPost.origin, pathname: "/workspaces" },
      { origin: providerFormPost.origin, pathname: "/api/auth/callback/other" },
      {
        origin: providerFormPost.origin,
        pathname: `${providerFormPost.pathname}/`,
      },
    ]) {
      expect(
        guard({ method: "POST", secFetchSite: "cross-site", ...request }),
      ).toBe(true);
    }
    expect(
      guard({
        method: "DELETE",
        origin: providerFormPost.origin,
        pathname: providerFormPost.pathname,
        secFetchSite: "cross-site",
      }),
    ).toBe(true);
  });

  test("admits an identity provider's SAML form post from any origin, and only there", () => {
    for (const origin of [
      "https://login.microsoftonline.com",
      "https://tenant.okta.example",
      "null",
      null,
    ]) {
      expect(
        guard({
          method: "POST",
          origin,
          secFetchSite: "cross-site",
          pathname: "/api/auth/sso/saml2/sp/acs/sso_saml_abc123",
        }),
      ).toBe(false);
    }
    expect(
      guard({
        method: "PUT",
        origin: "https://login.microsoftonline.com",
        secFetchSite: "cross-site",
        pathname: "/api/auth/sso/saml2/sp/acs/sso_saml_abc123",
      }),
    ).toBe(true);
    for (const pathname of [
      "/api/auth/sso/saml2/sp/acs/",
      "/api/auth/sso/saml2/sp/acs/a/b",
      "/api/auth/sso/saml2/sp/metadata",
      "/api/auth/sign-in/sso",
      "/x/api/auth/sso/saml2/sp/acs/a",
      "/api/auth/sso/saml2/sp/acs/a%2Fb",
      "/api/auth/sso/saml2/sp/acs/a.b",
    ]) {
      expect(
        guard({
          method: "POST",
          origin: "https://login.microsoftonline.com",
          secFetchSite: "cross-site",
          pathname,
        }),
      ).toBe(true);
    }
  });
});
