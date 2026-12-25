import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { AUDIT_ACTION } from "@stll/api-contract/audit-log";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import {
  member,
  oauthConsent,
  organizationAiClientPolicy,
  organizationTwoFactorPolicy,
} from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import { env } from "@/api/env";
import {
  ENFORCED_GRANT_RULES,
  refuseGrantUnlessOrganizationAdmits,
} from "@/api/lib/auth/organization-grant-guard";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  consentOAuthClient,
  grantOAuthClient,
  refreshOAuthGrant,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import {
  addMember,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real email-code sign-ins and OAuth grants on an in-process database.
setDefaultTimeout(180_000);

const testState = createTestState({ file: import.meta.path, config: env });

let db: TestDatabase;

testState.beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(releaseAgentAuthTestDb);

/** A plain member, without two-factor, whose organization is open. */
const createAssociate = async () => {
  const owner = await signInHuman(`grant-owner-${unique()}@stella.dev`);
  const organization = await createOrganization(owner, "grants");
  const associate = await signInHuman(`grant-member-${unique()}@stella.dev`);
  await addMember(db, organization.id, associate.userId);
  await associate.setActiveOrganization(organization.id);
  return {
    associate,
    organizationId: toSafeId<"organization">(organization.id),
  };
};

const POLICIES = {
  "requires two-factor": async (organizationId: SafeId<"organization">) => {
    await db
      .insert(organizationTwoFactorPolicy)
      .values({ organizationId, requirement: "required" });
  },
  "limits AI assistants": async (organizationId: SafeId<"organization">) => {
    await db
      .insert(organizationAiClientPolicy)
      .values({ organizationId, mode: "allowed_members" });
  },
} as const;

const refusalsOf = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) =>
  (
    await db
      .select({ action: auditLogs.action, metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.userId, userId),
          inArray(auditLogs.action, [
            AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED,
            AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED,
          ]),
        ),
      )
  ).map(({ action, metadata }) => ({
    action,
    surface: metadata?.["surface"],
    credential: metadata?.["credential"],
  }));

describe("an organization that starts to refuse a member", () => {
  test.each([
    {
      policy: "requires two-factor",
      code: "two_factor_setup_required",
      action: AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED,
    },
    {
      policy: "limits AI assistants",
      code: "ai_client_access_not_allowed",
      action: AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED,
    },
  ] as const)(
    "and $policy: consent is refused, stores nothing and is audited",
    async ({ policy, code, action }) => {
      const { associate, organizationId } = await createAssociate();
      const { redirect: consentPage } = await authorizeOAuthClient(
        associate,
        await registerOAuthClient(),
      );
      await POLICIES[policy](organizationId);

      // The consent step alone: the token step refuses with the same code.
      const refusal = String(
        await rejectionOf(
          consentOAuthClient({ browser: associate, consentPage }),
        ),
      );

      expect(refusal).toContain("403");
      expect(refusal).toContain(code);
      expect(
        await db
          .select({ id: oauthConsent.id })
          .from(oauthConsent)
          .where(eq(oauthConsent.userId, associate.userId)),
      ).toEqual([]);
      expect(await refusalsOf(organizationId, associate.userId)).toEqual([
        { action, surface: "oauth_grant", credential: "session" },
      ]);
    },
  );

  test.each([
    {
      policy: "requires two-factor",
      action: AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED,
      credential: "session",
    },
    {
      policy: "limits AI assistants",
      action: AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED,
      credential: "app_token",
    },
  ] as const)(
    "and $policy: a connected app's refresh is refused and audited",
    async ({ policy, action, credential }) => {
      const { associate, organizationId } = await createAssociate();
      const client = await registerOAuthClient();
      const { refreshToken } = await grantOAuthClient(associate, client);
      await POLICIES[policy](organizationId);

      const refreshed = await refreshOAuthGrant({ client, refreshToken });

      expect(refreshed.status).toBe(400);
      expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
      expect(await refusalsOf(organizationId, associate.userId)).toEqual([
        { action, surface: "oauth_grant", credential },
      ]);
    },
  );
});

test("a grant that names no app is decided as a third party's, and stella's own apps are spared", async () => {
  const { associate, organizationId } = await createAssociate();
  await POLICIES["limits AI assistants"](organizationId);
  const grant = async (clientId: string | null) => {
    await refuseGrantUnlessOrganizationAdmits(
      { organizationId, userId: associate.userId, sessionId: null, clientId },
      null,
      ENFORCED_GRANT_RULES,
    );
    return "granted";
  };

  // stella's own apps are known by their address on an https deployment.
  testState.setConfig("FRONTEND_URL", "https://stella.example");
  const documents = "https://stella.example/v1/mcp/oauth";
  for (const ownApp of ["mobile", "outlook"]) {
    expect(
      await grant(`${documents}/${ownApp}-client-metadata.json`),
      ownApp,
    ).toBe("granted");
  }
  // The CLI hands its tokens to coding agents, so it counts as an assistant.
  for (const assistant of [
    null,
    "client-of-another-company",
    `${documents}/cli-client-metadata.json`,
  ]) {
    expect(await rejectionOf(grant(assistant))).toMatchObject({
      body: { refusal: "ai_client_access_not_allowed" },
    });
  }

  const allowed = await db
    .update(member)
    .set({ aiClientAccess: true })
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, associate.userId),
      ),
    )
    .returning({ id: member.id });
  if (allowed.length !== 1) {
    panic("the fixture member is missing");
  }
  expect(await grant(null)).toBe("granted");
});
