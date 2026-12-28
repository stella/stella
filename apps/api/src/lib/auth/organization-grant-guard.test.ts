import { APIError } from "@better-auth/core/error";
import { describe, expect, test } from "bun:test";

import {
  admitAutoConnectGrant,
  organizationGrantRefusalOf,
  organizationGrantRules,
} from "@/api/lib/auth/organization-grant-guard";
import { toSafeId } from "@/api/lib/branded-types";

const ORGANIZATION = toSafeId<"organization">("org-linden");
const OTHER_ORGANIZATION = toSafeId<"organization">("org-harbour");
const PERSON = toSafeId<"user">("user-marta");
const OTHER_PERSON = toSafeId<"user">("user-tomas");
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

const ENFORCED = { kind: "enforced" } as const;
const EXEMPT = {
  kind: "auto_connect_exempt",
  trustedIssuerId: "issuer-1",
} as const;

describe("which sign-in rules a grant's token is held to", () => {
  // Only ORGANIZATION and PERSON were admitted, on the request that carries it.
  test.each([
    {
      name: "the admitted request, organization and person",
      grantType: JWT_BEARER,
      organizationId: ORGANIZATION,
      userId: PERSON,
      sameRequest: true,
      rules: EXEMPT,
    },
    {
      name: "another person",
      grantType: JWT_BEARER,
      organizationId: ORGANIZATION,
      userId: OTHER_PERSON,
      sameRequest: true,
      rules: ENFORCED,
    },
    {
      name: "another organization",
      grantType: JWT_BEARER,
      organizationId: OTHER_ORGANIZATION,
      userId: PERSON,
      sameRequest: true,
      rules: ENFORCED,
    },
    {
      name: "another request",
      grantType: JWT_BEARER,
      organizationId: ORGANIZATION,
      userId: PERSON,
      sameRequest: false,
      rules: ENFORCED,
    },
    {
      name: "a code exchange",
      grantType: "authorization_code",
      organizationId: ORGANIZATION,
      userId: PERSON,
      sameRequest: true,
      rules: ENFORCED,
    },
    {
      name: "a refresh",
      grantType: "refresh_token",
      organizationId: ORGANIZATION,
      userId: PERSON,
      sameRequest: true,
      rules: ENFORCED,
    },
    {
      name: "no named grant",
      grantType: undefined,
      organizationId: ORGANIZATION,
      userId: PERSON,
      sameRequest: true,
      rules: ENFORCED,
    },
  ])(
    "$name: $rules.kind",
    ({ grantType, organizationId, userId, sameRequest, rules }) => {
      const admitted = {};
      admitAutoConnectGrant(admitted, {
        organizationId: ORGANIZATION,
        userId: PERSON,
        trustedIssuerId: "issuer-1",
      });

      expect(
        organizationGrantRules({
          endpoint: sameRequest ? admitted : {},
          grantType,
          organizationId,
          userId,
        }),
      ).toEqual(rules);
    },
  );
});

test.each([
  {
    name: "two-factor setup",
    error: new APIError("BAD_REQUEST", {
      refusal: "two_factor_setup_required",
    }),
    refusal: "two_factor_setup_required",
  },
  {
    name: "an AI assistant the organization does not allow",
    error: new APIError("BAD_REQUEST", {
      refusal: "ai_client_access_not_allowed",
    }),
    refusal: "ai_client_access_not_allowed",
  },
  {
    name: "an unknown refusal",
    error: new APIError("BAD_REQUEST", { refusal: "something_else" }),
    refusal: null,
  },
  {
    name: "an ordinary invalid grant",
    error: new APIError("BAD_REQUEST", { error: "invalid_grant" }),
    refusal: null,
  },
  {
    name: "a failure that is no API error",
    error: { body: { refusal: "two_factor_setup_required" } },
    refusal: null,
  },
])("a token error names its refusal: $name", ({ error, refusal }) => {
  expect(organizationGrantRefusalOf(error)).toBe(refusal);
});
