import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";

import {
  apikey,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  session,
  user,
  verification,
} from "@/api/db/auth-schema";
import {
  revokeAllUserApiKeys,
  revokeAllUserDurableCredentials,
  revokeAllUserOAuthTokens,
  revokeAllUserSessions,
  revokeOrganizationMemberAuthArtifacts,
} from "@/api/lib/auth-artifacts";
import { toSafeId } from "@/api/lib/branded-types";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

/**
 * Account deletion soft-deletes the user row, so the `user` cascades on
 * `session` and the OAuth token tables never fire. The account-wide helpers
 * have to end every one of the leaving user's credentials, in every
 * organization and for every client, while leaving other users' rows alone.
 */

const LEAVER = "user-account-wide-leaver";
const OTHER = "user-account-wide-other";
const CLIENT = "client-account-wide";
const ORG_A = "org-account-wide-a";
const ORG_B = "org-account-wide-b";
const IN_AN_HOUR = () => new Date(Date.now() + 60 * 60 * 1000);

let testDb: TestDatabase;

const seedSessions = async (): Promise<void> => {
  await testDb.transaction(async (tx) => {
    await revokeAllUserSessions(tx, toSafeId<"user">(LEAVER));
    await revokeAllUserSessions(tx, toSafeId<"user">(OTHER));
  });
  const sessionRow = (id: string, userId: string, org: string | null) => ({
    activeOrganizationId: org,
    expiresAt: IN_AN_HOUR(),
    id,
    token: `token-${id}`,
    updatedAt: new Date(),
    userId,
  });
  await testDb
    .insert(session)
    .values([
      sessionRow("session-leaver-a", LEAVER, ORG_A),
      sessionRow("session-leaver-b", LEAVER, ORG_B),
      sessionRow("session-leaver-none", LEAVER, null),
      sessionRow("session-other-a", OTHER, ORG_A),
    ]);
};

// Better Auth's pending second-factor sign-ins, as its two-factor plugin
// writes them, beside an unrelated code that happens to hold the user id.
const PENDING_TWO_FACTOR_ROWS = [
  { identifier: "2fa-leaver-pending", value: LEAVER },
  { identifier: "2fa-attempts-2fa-leaver-pending", value: "1" },
  { identifier: "2fa-other-pending", value: OTHER },
  { identifier: "2fa-attempts-2fa-other-pending", value: "0" },
  { identifier: "sign-in-otp-leaver@example.test", value: LEAVER },
] as const;

const seedPendingTwoFactorSignIns = async (): Promise<void> => {
  await testDb.delete(verification).where(
    inArray(
      verification.identifier,
      PENDING_TWO_FACTOR_ROWS.map(({ identifier }) => identifier),
    ),
  );
  await testDb.insert(verification).values(
    PENDING_TWO_FACTOR_ROWS.map((row) => ({
      ...row,
      id: `verification-${row.identifier}`,
      expiresAt: IN_AN_HOUR(),
    })),
  );
};

const verificationIdentifiers = async (): Promise<string[]> =>
  (
    await testDb
      .select({ identifier: verification.identifier })
      .from(verification)
      .where(
        inArray(
          verification.identifier,
          PENDING_TWO_FACTOR_ROWS.map(({ identifier }) => identifier),
        ),
      )
  )
    .map(({ identifier }) => identifier)
    .toSorted(compareCodeUnit);

const seedTokens = async (): Promise<void> => {
  await testDb.transaction(async (tx) => {
    await revokeAllUserOAuthTokens(tx, toSafeId<"user">(LEAVER));
    await revokeAllUserOAuthTokens(tx, toSafeId<"user">(OTHER));
  });
  const tokenRow = (
    id: string,
    userId: string,
    referenceId: string | null,
  ) => ({
    clientId: CLIENT,
    expiresAt: IN_AN_HOUR(),
    id,
    referenceId,
    scopes: ["openid"],
    token: `token-${id}`,
    userId,
  });
  await testDb
    .insert(oauthRefreshToken)
    .values([
      tokenRow("refresh-leaver-a", LEAVER, ORG_A),
      tokenRow("refresh-leaver-b", LEAVER, ORG_B),
      tokenRow("refresh-leaver-none", LEAVER, null),
      tokenRow("refresh-other-a", OTHER, ORG_A),
    ]);
  await testDb
    .insert(oauthAccessToken)
    .values([
      tokenRow("access-leaver-a", LEAVER, ORG_A),
      tokenRow("access-leaver-b", LEAVER, ORG_B),
      tokenRow("access-leaver-none", LEAVER, null),
      tokenRow("access-other-a", OTHER, ORG_A),
    ]);
};

const seedApiKeys = async (): Promise<void> => {
  await testDb.delete(apikey).where(eq(apikey.referenceId, LEAVER));
  await testDb.delete(apikey).where(eq(apikey.referenceId, OTHER));
  await testDb.insert(apikey).values([
    {
      configId: "machine",
      id: "key-leaver-a",
      key: "digest-key-leaver-a",
      metadata: JSON.stringify({ organizationId: ORG_A }),
      referenceId: LEAVER,
    },
    {
      configId: "desktop",
      id: "key-leaver-b",
      key: "digest-key-leaver-b",
      metadata: JSON.stringify({ organizationId: ORG_B }),
      referenceId: LEAVER,
    },
    {
      configId: "machine",
      id: "key-other-a",
      key: "digest-key-other-a",
      metadata: JSON.stringify({ organizationId: ORG_A }),
      referenceId: OTHER,
    },
  ]);
};

const sessionIdsOf = async (userId: string): Promise<string[]> =>
  (
    await testDb
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, userId))
  )
    .map(({ id }) => id)
    .toSorted();

const tokenIdsOf = async (userId: string): Promise<string[]> => {
  const access = await testDb
    .select({ id: oauthAccessToken.id })
    .from(oauthAccessToken)
    .where(eq(oauthAccessToken.userId, userId));
  const refresh = await testDb
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId));
  return [...access, ...refresh].map(({ id }) => id).toSorted();
};

const apiKeysOf = async (userId: string) =>
  await testDb
    .select({ enabled: apikey.enabled, id: apikey.id })
    .from(apikey)
    .where(eq(apikey.referenceId, userId))
    .then((rows) =>
      rows.toSorted((left, right) => compareCodeUnit(left.id, right.id)),
    );

beforeAll(async () => {
  testDb = await getTestDb();

  await testDb
    .insert(user)
    .values([
      { email: `${LEAVER}@example.test`, id: LEAVER, name: "Leaver" },
      { email: `${OTHER}@example.test`, id: OTHER, name: "Other" },
    ])
    .onConflictDoNothing();
  await testDb
    .insert(oauthClient)
    .values({ clientId: CLIENT, id: CLIENT, redirectUris: [] })
    .onConflictDoNothing();
});

afterAll(async () => {
  await releaseTestDb();
});

test("membership revocation ends only that member’s organization sessions and OAuth grants", async () => {
  await seedSessions();
  await seedTokens();
  const grants = [
    { id: "consent-leaver-a", userId: LEAVER, referenceId: ORG_A },
    { id: "consent-leaver-b", userId: LEAVER, referenceId: ORG_B },
    { id: "consent-leaver-none", userId: LEAVER, referenceId: null },
    { id: "consent-other-a", userId: OTHER, referenceId: ORG_A },
  ];
  await testDb.insert(oauthConsent).values(
    grants.map((grant) => ({
      ...grant,
      clientId: CLIENT,
      scopes: ["openid"],
    })),
  );

  await testDb.transaction(
    async (tx) =>
      await revokeOrganizationMemberAuthArtifacts(testTransaction(tx), {
        organizationId: toSafeId<"organization">(ORG_A),
        userId: toSafeId<"user">(LEAVER),
      }),
  );

  expect(await sessionIdsOf(LEAVER)).toEqual([
    "session-leaver-b",
    "session-leaver-none",
  ]);
  expect(await sessionIdsOf(OTHER)).toEqual(["session-other-a"]);
  expect(await tokenIdsOf(LEAVER)).toEqual([
    "access-leaver-b",
    "access-leaver-none",
    "refresh-leaver-b",
    "refresh-leaver-none",
  ]);
  expect(await tokenIdsOf(OTHER)).toEqual([
    "access-other-a",
    "refresh-other-a",
  ]);
  const remaining = await testDb
    .select({ id: oauthConsent.id })
    .from(oauthConsent)
    .where(eq(oauthConsent.clientId, CLIENT));
  expect(remaining.map(({ id }) => id).toSorted()).toEqual([
    "consent-leaver-b",
    "consent-leaver-none",
    "consent-other-a",
  ]);
});

describe("account-wide auth revocation", () => {
  test("ends every session the user holds, in any organization or none", async () => {
    await seedSessions();

    await testDb.transaction(
      async (tx) => await revokeAllUserSessions(tx, toSafeId<"user">(LEAVER)),
    );

    expect(await sessionIdsOf(LEAVER)).toEqual([]);
    expect(await sessionIdsOf(OTHER)).toEqual(["session-other-a"]);
  });

  test("revokes every access and refresh token the user holds", async () => {
    await seedTokens();

    await testDb.transaction(
      async (tx) =>
        await revokeAllUserOAuthTokens(tx, toSafeId<"user">(LEAVER)),
    );

    expect(await tokenIdsOf(LEAVER)).toEqual([]);
    expect(await tokenIdsOf(OTHER)).toEqual([
      "access-other-a",
      "refresh-other-a",
    ]);
  });

  test("disables every API key the user holds across organizations and configurations", async () => {
    await seedApiKeys();

    await testDb.transaction(
      async (tx) => await revokeAllUserApiKeys(tx, toSafeId<"user">(LEAVER)),
    );

    expect(await apiKeysOf(LEAVER)).toEqual([
      { enabled: false, id: "key-leaver-a" },
      { enabled: false, id: "key-leaver-b" },
    ]);
    expect(await apiKeysOf(OTHER)).toEqual([
      { enabled: true, id: "key-other-a" },
    ]);
  });

  test("access recovery revokes every session and durable credential owned by the user", async () => {
    await seedSessions();
    await seedApiKeys();
    await seedTokens();
    await seedPendingTwoFactorSignIns();

    await testDb.transaction(
      async (tx) =>
        await revokeAllUserDurableCredentials(
          testTransaction(tx),
          toSafeId<"user">(LEAVER),
        ),
    );

    expect(await apiKeysOf(LEAVER)).toEqual([
      { enabled: false, id: "key-leaver-a" },
      { enabled: false, id: "key-leaver-b" },
    ]);
    expect(await tokenIdsOf(LEAVER)).toEqual([]);
    expect(await sessionIdsOf(LEAVER)).toEqual([]);
    expect(await sessionIdsOf(OTHER)).toEqual(["session-other-a"]);
    expect(await verificationIdentifiers()).toEqual([
      "2fa-attempts-2fa-other-pending",
      "2fa-other-pending",
      "sign-in-otp-leaver@example.test",
    ]);
    expect(await apiKeysOf(OTHER)).toEqual([
      { enabled: true, id: "key-other-a" },
    ]);
    expect(await tokenIdsOf(OTHER)).toEqual([
      "access-other-a",
      "refresh-other-a",
    ]);
  });
});
