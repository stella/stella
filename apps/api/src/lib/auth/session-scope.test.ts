import { expect, test } from "bun:test";

import { getAuth } from "@/api/lib/auth";
import {
  accountConfirmationPolicy,
  AUTH_ENDPOINT_SCOPE,
  authEndpointDecision,
  sessionScope,
} from "@/api/lib/auth/session-scope";

const independent = { kind: "independent" } as const;
const company = { kind: "company", organizationId: "linden" } as const;

test("every mounted endpoint keeps its existing checks for independent sign-ins", () => {
  const paths = new Set(
    Object.values(getAuth().api).flatMap(({ path }) =>
      typeof path === "string" ? [path] : [],
    ),
  );
  expect(new Set(Object.keys(AUTH_ENDPOINT_SCOPE))).toEqual(paths);
  for (const purpose of Object.values(AUTH_ENDPOINT_SCOPE)) {
    expect(authEndpointDecision(independent, purpose, "available")).toBe(
      "continue",
    );
  }
});

test("only the generation recorded on the session establishes company sign-in", () => {
  expect(
    sessionScope({
      ssoProviderId: null,
      originConsentId: null,
      scopeOrganizationId: null,
    }),
  ).toEqual(independent);
  expect(
    sessionScope({
      ssoProviderId: "generation",
      originConsentId: null,
      scopeOrganizationId: "linden",
    }),
  ).toEqual(company);
  expect(
    sessionScope({
      ssoProviderId: "generation",
      originConsentId: null,
      scopeOrganizationId: null,
    }),
  ).toEqual({ kind: "unavailable" });
  expect(
    sessionScope({
      ssoProviderId: null,
      originConsentId: "consent",
      scopeOrganizationId: "birch",
    }),
  ).toEqual({ kind: "handoff", organizationId: "birch" });
});

test("an installation with only company sign-in keeps account controls and still scopes organization choices", () => {
  const settings = { emailCode: false, password: false, socialProviders: {} };
  const policy = accountConfirmationPolicy(settings);
  expect(
    authEndpointDecision(
      company,
      AUTH_ENDPOINT_SCOPE["/list-sessions"],
      policy,
    ),
  ).toBe("continue");
  expect(
    authEndpointDecision(
      company,
      AUTH_ENDPOINT_SCOPE["/organization/list"],
      policy,
    ),
  ).toBe("organization");
  for (const configured of [
    { emailCode: true },
    { password: true },
    { socialProviders: { google: {} } },
  ]) {
    const available = accountConfirmationPolicy({ ...settings, ...configured });
    for (const path of [
      "/list-sessions",
      "/update-user",
      "/organization/create",
      "/two-factor/disable",
      "/link-social",
    ] as const) {
      expect(
        authEndpointDecision(company, AUTH_ENDPOINT_SCOPE[path], available),
        path,
      ).toBe("confirm");
    }
    expect(
      authEndpointDecision(
        company,
        AUTH_ENDPOINT_SCOPE["/sign-out"],
        available,
      ),
    ).toBe("continue");
  }
});

test("organization, grant and challenge requests retain their own target checks", () => {
  for (const [path, decision] of [
    ["/organization/set-active", "organization"],
    ["/organization/accept-invitation", "organization"],
    ["/api-key/create", "organization"],
    ["/oauth2/authorize", "grant"],
    ["/oauth2/continue", "grant"],
    ["/oauth2/token", "grant"],
    ["/mcp-handoff/redeem", "grant"],
    ["/two-factor/verify-totp", "challenge"],
    ["/callback/:id", "challenge"],
  ] as const) {
    expect(
      authEndpointDecision(company, AUTH_ENDPOINT_SCOPE[path], "available"),
      path,
    ).toBe(decision);
  }
});

test("recovery stays open without allowing account control from a handoff or a missing origin", () => {
  for (const scope of [
    { kind: "unavailable" },
    { kind: "handoff", organizationId: "birch" },
  ] as const) {
    for (const policy of ["available", "company-only"] as const) {
      expect(
        authEndpointDecision(
          scope,
          AUTH_ENDPOINT_SCOPE["/list-accounts"],
          policy,
        ),
      ).toBe("refuse");
      expect(
        authEndpointDecision(
          scope,
          AUTH_ENDPOINT_SCOPE["/two-factor/verify-otp"],
          policy,
        ),
      ).toBe("challenge");
      for (const path of [
        "/sign-in/email-otp",
        "/sign-in/sso",
        "/get-session",
        "/sign-out",
      ] as const) {
        expect(
          authEndpointDecision(scope, AUTH_ENDPOINT_SCOPE[path], policy),
          path,
        ).toBe("continue");
      }
    }
  }
});
