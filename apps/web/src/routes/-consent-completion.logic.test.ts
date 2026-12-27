import { describe, expect, test } from "bun:test";

import { MOBILE_REDIRECT_URIS } from "@stll/api-contract/mobile-client";

import type { ConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import { queryView } from "@/lib/query-view.logic";
import {
  consentAllowBlocked,
  consentCompletion,
  isConsentAiClientRefused,
} from "@/routes/-consent-completion.logic";

const stellaCli: ConsentClientIdentity = {
  type: "verified",
  brand: "stella_cli",
  name: "stella CLI",
  publisher: "stella",
};

describe("consent completion", () => {
  test.each([...MOBILE_REDIRECT_URIS])(
    "returns directly to the approved mobile app at %s",
    (uri) => {
      const redirectUrl = `${uri}?code=grant&state=nonce`;
      const request = { accept: true, redirectUrl, organizationName: "Firm" };
      expect(
        consentCompletion({
          ...request,
          client: {
            type: "verified",
            brand: "stella_ios",
            name: "stella for iOS",
            publisher: "stella",
          },
        }),
      ).toEqual({ status: "redirect", redirectUrl });
      expect(
        consentCompletion({
          ...request,
          client: { type: "unverified", name: "stella for iOS" },
        }),
      ).toEqual({ status: "connected", redirectUrl });
    },
  );

  test.each([
    "http://127.0.0.1:4567/callback",
    "http://[::1]:4567/callback",
    "http://localhost:4567/callback",
  ])(
    "returns immediately to the loopback completion screen at %s",
    (target) => {
      const redirectUrl = `${target}?code=grant&state=nonce`;
      const completion = consentCompletion({
        accept: true,
        redirectUrl,
        client: stellaCli,
        organizationName: "Novák & Partners",
      });
      expect(completion.status).toBe("redirect");
      const url = new URL(completion.redirectUrl);
      expect(url.origin + url.pathname).toBe(target);
      expect(url.searchParams.get("code")).toBe("grant");
      expect(url.searchParams.get("state")).toBe("nonce");
      expect(url.searchParams.get("organization_name")).toBe(
        "Novák & Partners",
      );
    },
  );

  test.each([
    "https://chatgpt.com/connector/callback?code=grant",
    "https://claude.ai/callback?code=grant",
    "https://localhost.example/callback?code=grant",
    "https://example.com/callback?code=grant",
  ])("keeps the connected screen for %s", (redirectUrl) => {
    expect(
      consentCompletion({
        accept: true,
        redirectUrl,
        client: stellaCli,
        organizationName: "Firm",
      }),
    ).toEqual({ status: "connected", redirectUrl });
  });

  test("returns a decline unchanged and does not disclose the organization", () => {
    const redirectUrl = "http://127.0.0.1:4567/callback?error=access_denied";
    expect(
      consentCompletion({
        accept: false,
        redirectUrl,
        client: stellaCli,
        organizationName: "Firm",
      }),
    ).toEqual({ status: "redirect", redirectUrl });
  });

  test.each<ConsentClientIdentity>([
    {
      type: "verified",
      brand: "claude_code",
      name: "Claude Code",
      publisher: "Anthropic",
    },
    { type: "verified", brand: "codex", name: "Codex", publisher: "OpenAI" },
    { type: "verified_unbranded", name: "Desktop tool" },
    { type: "unverified", name: "stella CLI" },
    { type: "unknown", name: "App" },
  ])(
    "does not disclose the organization to another loopback client ($name)",
    (client) => {
      const redirectUrl = "http://127.0.0.1:4567/callback?code=grant";
      const completion = consentCompletion({
        accept: true,
        redirectUrl,
        client,
        organizationName: "Firm",
      });
      expect(completion.status).toBe("redirect");
      const url = new URL(completion.redirectUrl);
      expect(url.searchParams.get("code")).toBe("grant");
      expect(url.searchParams.has("organization_name")).toBe(false);
    },
  );

  test("omits an unknown organization", () => {
    const redirectUrl = "http://127.0.0.1:4567/callback?code=grant";
    expect(
      consentCompletion({
        accept: true,
        redirectUrl,
        client: stellaCli,
        organizationName: null,
      }),
    ).toEqual({ status: "redirect", redirectUrl });
  });
});

describe("consent Allow", () => {
  const sessionReadError = new Error("Session read failed");
  const refetch = async () => {
    throw sessionReadError;
  };
  const previousSession = { session: { activeOrganizationId: "org-previous" } };
  const currentSession = queryView({
    status: "success",
    fetchStatus: "idle",
    data: previousSession,
    error: null,
    isPlaceholderData: false,
    refetch,
  });

  test("is enabled with client details and a current session read", () => {
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: true,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: true,
        session: currentSession,
      }),
    ).toBeNull();
  });

  test("says so when every permission is switched off", () => {
    const answer = {
      clientInfoFailed: false,
      clientInfoLoaded: true,
      aiClientRefused: false,
      nothingOn: true,
      organizationKnown: true,
      session: currentSession,
    };
    expect(consentAllowBlocked(answer)).toBe("nothing_on");
    // Missing details come first: they may bring permissions back.
    expect(consentAllowBlocked({ ...answer, clientInfoLoaded: false })).toBe(
      "details",
    );
  });

  test("stays disabled when the session refetch after an organization switch fails", () => {
    // The cached session still names the previous organization, so the page
    // would show it while the server binds the grant to the new one.
    const staleSession = queryView({
      status: "error",
      fetchStatus: "idle",
      data: previousSession,
      error: sessionReadError,
      isPlaceholderData: false,
      refetch,
    });
    expect(staleSession.type).toBe("items");
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: true,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: true,
        session: staleSession,
      }),
    ).toBe("details");
  });

  test("stays disabled when the session cannot be read", () => {
    const failedSession = queryView({
      status: "error",
      fetchStatus: "idle",
      data: undefined,
      error: sessionReadError,
      isPlaceholderData: false,
      refetch,
    });
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: true,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: true,
        session: failedSession,
      }),
    ).toBe("details");
  });

  test("waits until the page names the organization the app will work in", () => {
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: true,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: false,
        session: currentSession,
      }),
    ).toBe("details");
  });

  test("stays disabled when the organization does not let the member connect the app", () => {
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: true,
        aiClientRefused: true,
        nothingOn: false,
        organizationKnown: true,
        session: currentSession,
      }),
    ).toBe("details");
  });

  test("stays disabled until the client details load", () => {
    expect(
      consentAllowBlocked({
        clientInfoFailed: false,
        clientInfoLoaded: false,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: true,
        session: currentSession,
      }),
    ).toBe("details");
    expect(
      consentAllowBlocked({
        clientInfoFailed: true,
        clientInfoLoaded: false,
        aiClientRefused: false,
        nothingOn: false,
        organizationKnown: true,
        session: currentSession,
      }),
    ).toBe("details");
  });
});

describe("consent for an organization that limits AI assistants", () => {
  test("explains a refusal only once the server says the member is not allowed", () => {
    expect(isConsentAiClientRefused({ aiClientAccess: "not_allowed" })).toBe(
      true,
    );
    expect(isConsentAiClientRefused({ aiClientAccess: "allowed" })).toBe(false);
    expect(isConsentAiClientRefused(undefined)).toBe(false);
    expect(isConsentAiClientRefused(null)).toBe(false);
  });
});
