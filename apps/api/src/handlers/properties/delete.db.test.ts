import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { properties, propertyDependencies } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import deleteProperty from "./delete";

// timeout: the first case boots the migrated schema.
setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

test("a column another column reads is refused, unaudited, and stays with its dependency", async () => {
  // The fixture's first column of the matter reads this one.
  const propertyId = ids.propertyA1dep;
  const read = async () => ({
    columns: await testDb
      .select()
      .from(properties)
      .where(eq(properties.id, propertyId)),
    readBy: await testDb
      .select({ propertyId: propertyDependencies.propertyId })
      .from(propertyDependencies)
      .where(eq(propertyDependencies.dependsOnPropertyId, propertyId)),
  });
  const before = await read();
  expect(before.columns).toHaveLength(1);
  expect(before.readBy).toEqual([{ propertyId: ids.propertyA1 }]);

  expect(
    await deleteProperty.handler(
      createTestHandlerContext<Parameters<typeof deleteProperty.handler>[0]>({
        audit: NO_AUDIT,
        params: { workspaceId: ids.wsA1, propertyId },
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        workspaceId: ids.wsA1,
      }),
    ),
  ).toEqual({
    code: 400,
    response: { message: "Property is referenced by other properties" },
  });
  expect(await read()).toEqual(before);
});
