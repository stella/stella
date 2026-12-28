import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";

import { citationStyleUserChoices } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import updateMyCitationStyle from "@/api/handlers/organization-settings/my-citation-style/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

// timeout: PGlite database bootstrap and tenant fixture seeding
beforeAll(
  async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseRlsFixture();
});

const choose = async (
  userId: SafeId<"user">,
  style: ReleasedCitationStyleId | null,
) => {
  const scopedDb = driverScopedDb(createScopedDb(testDb, [], ids.orgA, userId));
  return await updateMyCitationStyle.handler(
    createTestHandlerContext<
      Parameters<typeof updateMyCitationStyle.handler>[0]
    >({
      audit: NO_AUDIT,
      scopedDb,
      safeDb: toSafeDbMock(scopedDb),
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      body: { style },
    }),
  );
};

const storedIn = async (userId: SafeId<"user">) =>
  await driverScopedDb(createScopedDb(testDb, [], ids.orgA, userId))(
    async (tx) =>
      await tx
        .select({
          userId: citationStyleUserChoices.userId,
          style: citationStyleUserChoices.style,
        })
        .from(citationStyleUserChoices),
  );

test("a pick replaces the last one, is seen by its owner alone, and null clears it", async () => {
  expect(await choose(ids.userA1, "eu")).toEqual({ style: "eu" });
  expect(await choose(ids.userA1, "oscola")).toEqual({ style: "oscola" });
  expect(await choose(ids.userA2, "cz")).toEqual({ style: "cz" });
  expect(await storedIn(ids.userA1)).toEqual([
    { userId: ids.userA1, style: "oscola" },
  ]);
  expect(await storedIn(ids.userA2)).toEqual([
    { userId: ids.userA2, style: "cz" },
  ]);

  expect(await choose(ids.userA1, null)).toEqual({ style: null });
  expect(
    await testDb
      .select({ style: citationStyleUserChoices.style })
      .from(citationStyleUserChoices)
      .where(eq(citationStyleUserChoices.organizationId, ids.orgA)),
  ).toEqual([{ style: "cz" }]);
  await choose(ids.userA2, null);
});
