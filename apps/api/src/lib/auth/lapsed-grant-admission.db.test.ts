import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { AI_CLIENT_ACCESS_NOT_ALLOWED_CODE } from "@stll/api-contract/ai-client-access";
import { ACCOUNT_CAPABILITY_SCOPES } from "@stll/api-contract/oauth-consent-scopes";
import { isSignInLapsed } from "@stll/api-contract/oauth-refresh-refusal";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";
import { createTestState } from "@stll/test-state";

import {
  member,
  oauthRefreshToken,
  organizationAiClientPolicy,
  organizationTwoFactorPolicy,
  session,
  user,
} from "@/api/db/auth-schema";
import { env } from "@/api/env";
import type { OrganizationGrantRefusal } from "@/api/lib/auth/organization-grant-guard";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { SSO_ACCESS_STATUS } from "@/api/lib/db/sso-access";
import type { SsoAccess } from "@/api/lib/db/sso-access";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  grantOAuthClient,
  refreshOAuthGrant,
  registerOAuthClient,
} from "@/api/tests/helpers/oauth-grant";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  addMember,
  createOrganization,
  setSsoRequirement,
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

type Person = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};
type Happens = (person: Person) => Promise<unknown>;

const LAPSES = {
  "its token is past its time": { expiresAt: new Date(0) },
  "the answer that renewed it was lost": {
    revoked: new Date(0),
    rotatedAt: new Date(0),
  },
} as const;

/** The answer to a phone whose sign-in lapsed, after `happened` to the person. */
const answerAfter = async (
  lapse: keyof typeof LAPSES,
  ...happened: readonly Happens[]
) => {
  const owner = await signInHuman(`lapsed-owner-${unique()}@stella.dev`);
  const { id } = await createOrganization(owner, "lapsed");
  const associate = await signInHuman(`lapsed-member-${unique()}@stella.dev`);
  await addMember(db, id, associate.userId);
  await associate.setActiveOrganization(id);
  const client = await registerOAuthClient();
  const { refreshToken } = await grantOAuthClient(associate, client);
  const person = {
    organizationId: toSafeId<"organization">(id),
    userId: associate.userId,
  };
  for (const happens of happened) {
    await happens(person);
  }
  await db
    .update(oauthRefreshToken)
    .set(LAPSES[lapse])
    .where(eq(oauthRefreshToken.userId, associate.userId));
  const response = await refreshOAuthGrant({ client, refreshToken });
  return { status: response.status, body: await response.json() };
};

/**
 * How each decision comes to refuse a person whose token row is still there,
 * keyed by the decisions' own lists: a new reason needs its line here.
 */
const ORGANIZATION_REFUSALS = {
  [TWO_FACTOR_SETUP_REQUIRED_CODE]: async ({ organizationId }) =>
    await db
      .insert(organizationTwoFactorPolicy)
      .values({ organizationId, requirement: "required" }),
  [AI_CLIENT_ACCESS_NOT_ALLOWED_CODE]: async ({ organizationId }) =>
    await db
      .insert(organizationAiClientPolicy)
      .values({ organizationId, mode: "allowed_members" }),
} as const satisfies Record<OrganizationGrantRefusal, Happens>;

const SSO_ANSWERS = {
  [SSO_ACCESS_STATUS.signInRequired]: async ({ organizationId }) => {
    await setSsoRequirement(db, organizationId, "required");
  },
  // A refresh is never asked about the scope of its session.
  [SSO_ACCESS_STATUS.outsideScope]: null,
  [SSO_ACCESS_STATUS.notRequired]: null,
  [SSO_ACCESS_STATUS.satisfied]: null,
  [SSO_ACCESS_STATUS.notEvaluated]: null,
} as const satisfies Record<SsoAccess["status"], Happens | null>;

/** What ends a person's access and leaves, or for a moment leaves, the token. */
const ENDED = {
  "the account is deleted": async ({ userId }) =>
    await db
      .update(user)
      .set({ deletedAt: new Date(0) })
      .where(eq(user.id, userId)),
  "the account is paused": async ({ userId }) =>
    await db
      .update(user)
      .set({ accessPauseId: "synthetic-pause" })
      .where(eq(user.id, userId)),
  "the membership ends while the refresh is answered": async ({
    organizationId,
    userId,
  }) =>
    await db
      .delete(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      ),
  "the organization is deleted": async ({ organizationId }) =>
    await deleteOrganizationsForTest(db, [organizationId]),
  "the session is gone from an organization that requires SSO": async ({
    organizationId,
    userId,
  }) => {
    await setSsoRequirement(db, organizationId, "required");
    // What the session's row leaves on the token as it goes.
    await db
      .update(oauthRefreshToken)
      .set({ sessionId: null })
      .where(eq(oauthRefreshToken.userId, userId));
  },
  "the app must be connected again after a company sign-in": async ({
    userId,
  }) => {
    await db
      .update(session)
      .set({ ssoProviderId: "synthetic-provider" })
      .where(eq(session.userId, userId));
    await db
      .update(oauthRefreshToken)
      .set({ scopes: ["offline_access", ...ACCOUNT_CAPABILITY_SCOPES] })
      .where(eq(oauthRefreshToken.userId, userId));
  },
} as const satisfies Record<string, Happens>;

const REFUSED: readonly (readonly [string, Happens])[] = [
  ...Object.entries(ORGANIZATION_REFUSALS),
  ...Object.entries(SSO_ANSWERS).flatMap(([status, happens]) =>
    happens === null ? [] : [[status, happens] as const],
  ),
  ...Object.entries(ENDED),
];

const lapses = Object.keys(LAPSES).filter(
  (lapse): lapse is keyof typeof LAPSES => lapse in LAPSES,
);

test.each(lapses)("a person still let in is told when %s", async (lapse) => {
  const { status, body } = await answerAfter(lapse);
  expect(status).toBe(400);
  expect(isSignInLapsed(body)).toBe(true);
});

test.each(
  lapses.flatMap((lapse) =>
    REFUSED.map(([why, happens]) => ({ lapse, why, happens })),
  ),
)("nothing is added when $lapse and $why", async ({ lapse, happens }) => {
  const { status, body } = await answerAfter(lapse, happens);
  expect(status).toBe(400);
  expect(isSignInLapsed(body)).toBe(false);
});

test("a refresh refused first, whose answer was lost, is not told later", async () => {
  const owner = await signInHuman(`lapsed-owner-${unique()}@stella.dev`);
  const { id } = await createOrganization(owner, "lapsed");
  const associate = await signInHuman(`lapsed-member-${unique()}@stella.dev`);
  await addMember(db, id, associate.userId);
  await associate.setActiveOrganization(id);
  const client = await registerOAuthClient();
  const { refreshToken } = await grantOAuthClient(associate, client);
  await setSsoRequirement(db, id, "required");

  const first = await refreshOAuthGrant({ client, refreshToken });
  expect(first.status).toBe(400);
  // The replay window is over.
  await db
    .update(oauthRefreshToken)
    .set({ revoked: new Date(0), rotatedAt: new Date(0) })
    .where(eq(oauthRefreshToken.userId, associate.userId));
  const again = await refreshOAuthGrant({ client, refreshToken });

  expect(again.status).toBe(400);
  expect(isSignInLapsed(await again.json())).toBe(false);
});
