import { expect, test } from "bun:test";

import { getAuth } from "@/api/lib/auth";
import { HANDOFF_AUTH_ENDPOINT_POLICY } from "@/api/lib/auth/handoff-auth-endpoint-policy";
import { requiresHandoffStepUpForAuthPath } from "@/api/lib/auth/handoff-step-up-policy";
import {
  accountConfirmationPolicy,
  AUTH_ENDPOINT_SCOPE,
  authEndpointDecision,
  sessionScope,
} from "@/api/lib/auth/session-scope";

const independent = { kind: "independent" } as const;
const company = { kind: "company", organizationId: "linden" } as const;

const disabled = { google: false, microsoft: false, apple: false } as const;
const noAlternative = {
  transactionalEmail: false,
  password: false,
  socialProviders: disabled,
};
const code = accountConfirmationPolicy({
  ...noAlternative,
  transactionalEmail: true,
});

test("every mounted endpoint keeps its existing checks for independent sign-ins", () => {
  const paths = new Set(
    Object.values(getAuth().api).flatMap(({ path }) =>
      typeof path === "string" ? [path] : [],
    ),
  );
  expect(new Set(Object.keys(AUTH_ENDPOINT_SCOPE))).toEqual(paths);
  for (const purpose of Object.values(AUTH_ENDPOINT_SCOPE)) {
    expect(
      authEndpointDecision({
        scope: independent,
        purpose,
        confirmation: code,
      }),
    ).toBe("continue");
  }
});

test("in the consent organization a handoff keeps the existing decision on every mounted path", () => {
  const scope = { kind: "handoff", organizationId: "birch" } as const;
  const previous = new Map(Object.entries(HANDOFF_AUTH_ENDPOINT_POLICY));
  for (const [path, purpose] of Object.entries(AUTH_ENDPOINT_SCOPE)) {
    const decision = authEndpointDecision({
      scope,
      purpose,
      confirmation: code,
      body: { locale: "de" },
    });
    if (purpose === "profile" || purpose === "account") {
      expect(decision, path).toBe("handoff-policy");
    }
    const blocked =
      decision === "sign-in-again" ||
      typeof decision === "object" ||
      requiresHandoffStepUpForAuthPath(path);
    expect(blocked, path).toBe(previous.get(path) === "refused");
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

test("without mail delivery password and social settings alone do not gate account actions", () => {
  for (const password of [false, true]) {
    const confirmation = accountConfirmationPolicy({
      transactionalEmail: false,
      password,
      socialProviders: { ...disabled, google: true },
    });
    expect(
      authEndpointDecision({
        scope: company,
        purpose: AUTH_ENDPOINT_SCOPE["/list-sessions"],
        confirmation,
      }),
    ).toBe("continue");
    expect(
      authEndpointDecision({
        scope: company,
        purpose: AUTH_ENDPOINT_SCOPE["/organization/list"],
        confirmation,
      }),
    ).toBe("organization");
  }
});

test("an installation with only company sign-in keeps account controls and still scopes organization choices", () => {
  const settings = noAlternative;
  const policy = accountConfirmationPolicy(settings);
  expect(
    authEndpointDecision({
      scope: company,
      purpose: AUTH_ENDPOINT_SCOPE["/list-sessions"],
      confirmation: policy,
    }),
  ).toBe("continue");
  expect(
    authEndpointDecision({
      scope: company,
      purpose: AUTH_ENDPOINT_SCOPE["/organization/list"],
      confirmation: policy,
    }),
  ).toBe("organization");
  for (const [configured, methods] of [
    [{ transactionalEmail: true }, ["email-code"]],
    [{ transactionalEmail: true, password: true }, ["email-code", "password"]],
    [
      {
        transactionalEmail: true,
        socialProviders: { ...disabled, google: true },
      },
      ["email-code", "google"],
    ],
    [
      {
        transactionalEmail: true,
        password: true,
        socialProviders: { ...disabled, apple: true },
      },
      ["email-code", "password", "apple"],
    ],
  ] as const) {
    const available = accountConfirmationPolicy({ ...settings, ...configured });

    for (const path of [
      "/list-sessions",
      "/update-user",
      "/organization/create",
      "/two-factor/disable",
      "/link-social",
    ] as const) {
      expect(
        authEndpointDecision({
          scope: company,
          purpose: AUTH_ENDPOINT_SCOPE[path],
          confirmation: available,
        }),
        path,
      ).toEqual({ kind: "confirm", methods });
    }
    expect(
      authEndpointDecision({
        scope: company,
        purpose: AUTH_ENDPOINT_SCOPE["/sign-out"],
        confirmation: available,
      }),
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
    ["/oauth2/token", "continue"],
    ["/mcp-handoff/redeem", "grant"],
    ["/two-factor/verify-totp", "challenge"],
    ["/callback/:id", "challenge"],
  ] as const) {
    expect(
      authEndpointDecision({
        scope: company,
        purpose: AUTH_ENDPOINT_SCOPE[path],
        confirmation: code,
      }),
      path,
    ).toBe(decision);
  }
});

test("recovery stays open while account reads retain their origin checks", () => {
  for (const scope of [
    { kind: "unavailable" },
    { kind: "handoff", organizationId: "birch" },
  ] as const) {
    for (const policy of [code, accountConfirmationPolicy(noAlternative)]) {
      expect(
        authEndpointDecision({
          scope,
          purpose: AUTH_ENDPOINT_SCOPE["/list-accounts"],
          confirmation: policy,
        }),
      ).toBe(scope.kind === "handoff" ? "handoff-policy" : "sign-in-again");
      expect(
        authEndpointDecision({
          scope,
          purpose: AUTH_ENDPOINT_SCOPE["/two-factor/verify-otp"],
          confirmation: policy,
        }),
      ).toBe("challenge");
      for (const path of [
        "/sign-in/email-otp",
        "/sign-in/sso",
        "/get-session",
        "/sign-out",
      ] as const) {
        expect(
          authEndpointDecision({
            scope,
            purpose: AUTH_ENDPOINT_SCOPE[path],
            confirmation: policy,
          }),
          path,
        ).toBe("continue");
      }
    }
  }
});

test("personal preferences stay editable and identity fields require confirmation even in a batch", () => {
  const update = (body: unknown) =>
    authEndpointDecision({
      scope: company,
      purpose: AUTH_ENDPOINT_SCOPE["/update-user"],
      confirmation: code,
      body,
    });
  const preferences = {
    locale: "de",
    timezoneId: "Europe/Berlin",
    readerAnswerLanguage: "de",
    memoryInAnswers: false,
    checkCitationsWhileWriting: true,
    wordEditShortcut: "K",
    userShortcuts: "{}",
  };
  expect(update(preferences)).toBe("continue");
  for (const field of [
    "name",
    "image",
    "preferredName",
    "email",
    "newField",
    "guideProgress",
    "detectedCountry",
  ]) {
    expect(update({ ...preferences, [field]: "changed" }), field).toEqual({
      kind: "confirm",
      methods: ["email-code"],
    });
  }
});

test("the scope check adds no restriction to ending access or using client credentials", () => {
  for (const path of [
    "/oauth2/end-session",
    "/oauth2/end-session/confirm",
    "/oauth2/revoke",
    "/oauth2/token",
    "/oauth2/introspect",
    "/oauth2/userinfo",
  ] as const) {
    for (const scope of [
      company,
      independent,
      { kind: "unavailable" },
      { kind: "handoff", organizationId: "birch" },
    ] as const) {
      expect(
        authEndpointDecision({
          scope,
          purpose: AUTH_ENDPOINT_SCOPE[path],
          confirmation: code,
        }),
        path,
      ).toBe("continue");
    }
  }
});

test("a stale browser can redeem a new handoff or start sign-in again", () => {
  const stale = { kind: "unavailable" } as const;
  expect(
    authEndpointDecision({
      scope: stale,
      purpose: AUTH_ENDPOINT_SCOPE["/mcp-handoff/redeem"],
      confirmation: code,
    }),
  ).toBe("continue");
  for (const path of [
    "/oauth2/authorize",
    "/token",
    "/oauth2/consent",
    "/organization/list",
    "/list-sessions",
  ] as const) {
    expect(
      authEndpointDecision({
        scope: stale,
        purpose: AUTH_ENDPOINT_SCOPE[path],
        confirmation: code,
      }),
      path,
    ).toBe("sign-in-again");
  }
});
