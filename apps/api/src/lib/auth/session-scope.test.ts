import { expect, test } from "bun:test";

import { sessionScope } from "@/api/lib/auth/session-scope";

const independent = { kind: "independent" } as const;
const company = { kind: "company", organizationId: "linden" } as const;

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
