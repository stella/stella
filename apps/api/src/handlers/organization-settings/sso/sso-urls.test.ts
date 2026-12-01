import { describe, expect, test } from "bun:test";

import { createSsoProviderUrls } from "./sso-urls";

const authEndpointOn = (apiOrigin: string) => (path: string) =>
  new URL(path, `${apiOrigin}/api/auth/`).toString();

describe("createSsoProviderUrls", () => {
  test("links sign-in to the web app when the API has its own origin", () => {
    const urls = createSsoProviderUrls({
      frontendUrl: "https://app.example.test",
      authEndpointUrl: authEndpointOn("https://api.example.test"),
    });

    expect(urls.launchUrlFor("sso_saml_0a1b2c3d")).toBe(
      "https://app.example.test/auth?sso=sso_saml_0a1b2c3d",
    );
    expect(urls.acsUrlFor("sso_saml_0a1b2c3d")).toBe(
      "https://api.example.test/api/auth/sso/saml2/sp/acs/sso_saml_0a1b2c3d",
    );
    expect(urls.spMetadataUrlFor("sso_saml_0a1b2c3d")).toBe(
      "https://api.example.test/api/auth/sso/saml2/sp/metadata?providerId=sso_saml_0a1b2c3d",
    );
    expect(urls.callbackUrlFor("sso_oidc_0a1b2c3d")).toBe(
      "https://api.example.test/api/auth/sso/callback/sso_oidc_0a1b2c3d",
    );
  });

  test("keeps a single-origin deployment on its one host", () => {
    const urls = createSsoProviderUrls({
      frontendUrl: "https://stella.example.test/",
      authEndpointUrl: authEndpointOn("https://stella.example.test"),
    });

    expect(urls.launchUrlFor("sso_saml_0a1b2c3d")).toBe(
      "https://stella.example.test/auth?sso=sso_saml_0a1b2c3d",
    );
    expect(urls.acsUrlFor("sso_saml_0a1b2c3d")).toBe(
      "https://stella.example.test/api/auth/sso/saml2/sp/acs/sso_saml_0a1b2c3d",
    );
  });

  test("encodes the provider id in the sign-in link", () => {
    const urls = createSsoProviderUrls({
      frontendUrl: "http://localhost:3000",
      authEndpointUrl: authEndpointOn("http://localhost:3001"),
    });

    expect(urls.launchUrlFor("sso a&b")).toBe(
      "http://localhost:3000/auth?sso=sso+a%26b",
    );
  });
});
