import { describe, expect, test } from "bun:test";

import {
  getOauthAccountSwitchHref,
  getOauthContinuationHref,
  getOauthHashFragment,
  getOauthRedirectUrl,
  getOauthRestartHref,
  getSignedOauthQuery,
  getSignedOauthQueryFromHash,
  hasOauthPrompt,
  hasSignedOauthQuery,
  isSignedOauthQueryRefusal,
  OAUTH_RESTART_COOLDOWN_MS,
} from "@/lib/oauth-provider";

describe("hasSignedOauthQuery", () => {
  test("detects Better Auth signed OAuth params", () => {
    expect(
      hasSignedOauthQuery("?client_id=client-123&scope=openid&sig=abc123"),
    ).toBe(true);
  });

  test("ignores ordinary query strings", () => {
    expect(hasSignedOauthQuery("?redirectTo=%2Fdashboard")).toBe(false);
  });
});

describe("getSignedOauthQueryFromHash", () => {
  test("preserves repeated Better Auth signed query params from the hash bridge", () => {
    const query =
      "client_id=client-123&ba_param=client_id&ba_param=scope&scope=openid&sig=abc123";

    expect(getSignedOauthQueryFromHash(getOauthHashFragment(query))).toBe(
      query,
    );
  });

  test("ignores hash fragments without signed OAuth params", () => {
    expect(getSignedOauthQueryFromHash("#oauth_query=redirectTo%3D%252F")).toBe(
      null,
    );
  });
});

describe("getSignedOauthQuery", () => {
  const query = "client_id=client-123&prompt=login&sig=abc123";

  test("reads the hash bridge first", () => {
    expect(
      getSignedOauthQuery({
        hash: `#${getOauthHashFragment(query)}`,
        searchStr: "?client_id=other&sig=other",
      }),
    ).toBe(query);
  });

  test("falls back to a signed page query without its question mark", () => {
    expect(getSignedOauthQuery({ hash: "", searchStr: `?${query}` })).toBe(
      query,
    );
  });

  test("ignores unsigned queries", () => {
    expect(
      getSignedOauthQuery({ hash: "", searchStr: "?redirectTo=%2F" }),
    ).toBe(null);
  });
});

describe("hasOauthPrompt", () => {
  test("finds each prompt value of a space-separated list", () => {
    const query = "client_id=client-123&prompt=consent+login&sig=abc123";
    expect(hasOauthPrompt(query, "login")).toBe(true);
    expect(hasOauthPrompt(query, "select_account")).toBe(false);
  });

  test("matches whole values only", () => {
    expect(hasOauthPrompt("prompt=logins&sig=abc123", "login")).toBe(false);
    expect(
      hasOauthPrompt("prompt=select_account&sig=abc123", "select_account"),
    ).toBe(true);
  });

  test("is false without a signed request or prompt", () => {
    expect(hasOauthPrompt(null, "login")).toBe(false);
    expect(hasOauthPrompt("client_id=client-123&sig=abc123", "login")).toBe(
      false,
    );
  });
});

describe("getOauthAccountSwitchHref", () => {
  test("returns to sign-in with the exact signed OAuth request from the hash bridge", () => {
    const query =
      "client_id=client-123&ba_param=client_id&ba_param=scope&scope=openid%20stella%3Aread&sig=abc%2B123";
    const href = getOauthAccountSwitchHref({
      hash: `#${getOauthHashFragment(query)}`,
      pathname: "/auth/organization",
      search: "",
    });

    const target = new URL(href, "https://my.example");
    expect(target.pathname).toBe("/auth");
    expect(target.search).toBe("");
    expect(getSignedOauthQueryFromHash(target.hash)).toBe(query);
  });

  test("returns to the same page after sign-in when no signed request is bridged", () => {
    const href = getOauthAccountSwitchHref({
      hash: "#oauth_query=redirectTo%3D%252F",
      pathname: "/auth/organization",
      search: "?client_id=client-123&sig=abc123",
    });

    const target = new URL(href, "https://my.example");
    expect(target.pathname).toBe("/auth");
    expect(target.hash).toBe("");
    expect(target.searchParams.get("redirectTo")).toBe(
      "/auth/organization?client_id=client-123&sig=abc123",
    );
  });
});

describe("getOauthRedirectUrl", () => {
  test("reads Better Auth client action redirects", () => {
    expect(
      getOauthRedirectUrl({ url: "https://client.example/callback" }),
    ).toBe("https://client.example/callback");
  });

  test("reads raw OAuth endpoint redirect URIs", () => {
    expect(
      getOauthRedirectUrl({
        redirect_uri: "https://client.example/callback?code=123",
      }),
    ).toBe("https://client.example/callback?code=123");
  });
});

describe("getOauthContinuationHref", () => {
  const signed = "client_id=client-123&scope=openid&sig=abc123";

  test("resumes a destination that carries the signed request", () => {
    const bridged = `/auth/organization#${getOauthHashFragment(signed)}`;
    expect(getOauthContinuationHref(bridged)).toBe(bridged);
    expect(getOauthContinuationHref(`/auth/organization?${signed}`)).toBe(
      `/auth/organization?${signed}`,
    );
  });

  test("leaves ordinary and unsigned destinations alone", () => {
    expect(getOauthContinuationHref(undefined)).toBeNull();
    expect(getOauthContinuationHref("/")).toBeNull();
    expect(getOauthContinuationHref("/workspaces?tab=open")).toBeNull();
    expect(
      getOauthContinuationHref(
        `/auth/organization#${getOauthHashFragment("client_id=client-123")}`,
      ),
    ).toBeNull();
  });

  test("never leaves this site, whatever the destination carries", () => {
    const fragment = getOauthHashFragment(signed);
    for (const elsewhere of [
      `//elsewhere.example/auth/organization#${fragment}`,
      `https://elsewhere.example/auth/organization#${fragment}`,
      `https://elsewhere.example/?${signed}`,
    ]) {
      expect(getOauthContinuationHref(elsewhere)).toBeNull();
    }
  });
});

describe("getOauthRestartHref", () => {
  const signed =
    "client_id=client-123&code_challenge=abc&resource=https%3A%2F%2Fapi.example.test%2Fmcp&scope=read%3Amatters+write%3Amatters&state=s1&exp=1700000000&ba_iat=1699999400000&ba_param=client_id&ba_param=exp&sig=abc123";
  const authBaseUrl = "https://api.example.test/api/auth";
  const now = 1_800_000_000_000;

  test("sends the page's request to the authorization endpoint without its signature", () => {
    const href = getOauthRestartHref({
      authBaseUrl,
      hash: `#${getOauthHashFragment(signed)}`,
      searchStr: "",
      lastRestartAt: null,
      now,
    });
    const url = new URL(href ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(
      `${authBaseUrl}/oauth2/authorize`,
    );
    expect([...url.searchParams]).toEqual([
      ["client_id", "client-123"],
      ["code_challenge", "abc"],
      ["resource", "https://api.example.test/mcp"],
      ["scope", "read:matters write:matters"],
      ["state", "s1"],
    ]);
  });

  test("reads a request the page holds in its query", () => {
    expect(
      getOauthRestartHref({
        authBaseUrl,
        hash: "",
        searchStr: `?${signed}`,
        lastRestartAt: null,
        now,
      }),
    ).not.toBeNull();
  });

  test("a page without a signed request has nothing to restart", () => {
    expect(
      getOauthRestartHref({
        authBaseUrl,
        hash: "",
        searchStr: "?redirectTo=%2F",
        lastRestartAt: null,
        now,
      }),
    ).toBeNull();
  });

  test("restarts at most once per cooldown", () => {
    const page = {
      authBaseUrl,
      hash: `#${getOauthHashFragment(signed)}`,
      searchStr: "",
    };
    expect(
      getOauthRestartHref({
        ...page,
        lastRestartAt: now - OAUTH_RESTART_COOLDOWN_MS + 1,
        now,
      }),
    ).toBeNull();
    expect(
      getOauthRestartHref({
        ...page,
        lastRestartAt: now - OAUTH_RESTART_COOLDOWN_MS,
        now,
      }),
    ).not.toBeNull();
  });
});

describe("isSignedOauthQueryRefusal", () => {
  test("recognizes the provider's refusal of a signed request", () => {
    expect(
      isSignedOauthQueryRefusal({ error: "invalid_signature", status: 400 }),
    ).toBe(true);
  });

  test("ignores other refusals", () => {
    expect(
      isSignedOauthQueryRefusal({ error: "invalid_request", status: 400 }),
    ).toBe(false);
    expect(isSignedOauthQueryRefusal(null)).toBe(false);
  });
});
