import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  lockOrgUserIdsForAssignment,
  validateOrgUserId,
  validateOrgUserIds,
} from "@/api/lib/validated-org-user-id";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// `user.id` and `member.user_id` are text columns holding whatever the auth
// provider mints. The default generator produces base62 text, as the fixture's
// members have, and a configured one may produce UUIDs.
const uuidMember = toSafeId<"user">("0191d14d-9a63-7d2e-a021-06053e542c85");

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  await testDb.insert(user).values({
    id: uuidMember,
    name: "Zoë Müller",
    email: `${uuidMember}@example.test`,
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: ids.orgA,
    userId: uuidMember,
    role: "member",
    createdAt: new Date("2026-11-02T08:30:00.000Z"),
  });
});

afterAll(async () => {
  await testDb.delete(user).where(eq(user.id, uuidMember));
  await releaseRlsFixture();
});

const inTransaction = async <T>(run: (tx: Transaction) => Promise<T>) =>
  await testDb.transaction(async (tx) => await run(testTransaction(tx)));

test("one person is confirmed only in an organization they belong to", async () => {
  const validate = async (
    userId: SafeId<"user">,
    organizationId: SafeId<"organization">,
  ) =>
    await inTransaction(
      async (tx) => await validateOrgUserId(tx, userId, organizationId),
    );

  expect(String(await validate(ids.userA1, ids.orgA))).toBe(ids.userA1);
  expect(String(await validate(uuidMember, ids.orgA))).toBe(uuidMember);
  expect(await validate(ids.userB1, ids.orgA)).toBeNull();
  expect(await validate(uuidMember, ids.orgB)).toBeNull();
});

describe.each([
  ["validateOrgUserIds", validateOrgUserIds],
  [
    "lockOrgUserIdsForAssignment",
    async (
      tx: Transaction,
      userIds: readonly SafeId<"user">[],
      organizationId: SafeId<"organization">,
    ) => await lockOrgUserIdsForAssignment({ tx, userIds, organizationId }),
  ],
] as const)("%s", (_name, validate) => {
  const inOrgA = async (userIds: readonly SafeId<"user">[]) =>
    await inTransaction(async (tx) => await validate(tx, userIds, ids.orgA));

  test("confirms every member in the order given", async () => {
    // Both orders: whichever one the database answers in, the other differs.
    const forwards = [ids.userA2, uuidMember, ids.userA1, ids.userA2];
    const backwards = forwards.toReversed();

    expect((await inOrgA(forwards))?.map(String)).toEqual(forwards);
    expect((await inOrgA(backwards))?.map(String)).toEqual(backwards);
  });

  test("one member of another organization refuses the whole list", async () => {
    // Each has one membership, so a read across organizations finds both.
    expect(await inOrgA([ids.userA2, ids.userB1])).toBeNull();
  });

  test("an empty list is confirmed", async () => {
    expect(await inOrgA([])).toEqual([]);
  });
});
