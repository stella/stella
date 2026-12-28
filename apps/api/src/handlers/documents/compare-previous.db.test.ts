import { afterAll, beforeAll, expect, test } from "bun:test";

import { entities, entityVersions } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { readVersionBefore } from "./compare";

const DELETED_AT = new Date("2026-09-01T09:00:00.000Z");

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

test("the previous version is found behind any number of stored comparisons", async () => {
  const documentId = createSafeId<"entity">();
  const original = createSafeId<"entityVersion">();
  const deleted = createSafeId<"entityVersion">();
  const FIRST_COMPARISON = 3;
  const comparisons = LIMITS.versionsPerEntity + 1;
  await testDb.insert(entities).values({
    id: documentId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Compared document",
  });
  const version = { entityId: documentId, workspaceId: ids.wsA1 };
  await testDb.insert(entityVersions).values([
    { ...version, id: original, versionNumber: 1 },
    { ...version, id: deleted, versionNumber: 2, deletedAt: DELETED_AT },
    ...Array.from({ length: comparisons }, (_, index) => ({
      ...version,
      id: createSafeId<"entityVersion">(),
      versionNumber: FIRST_COMPARISON + index,
      source: {
        kind: "comparison" as const,
        baseVersionId: original,
        targetVersionId: original,
        mode: "strict" as const,
        granularity: "word" as const,
        baseTrackedChanges: "keep" as const,
        targetTrackedChanges: "keep" as const,
      },
    })),
  ]);

  const before = async (versionNumber: number) =>
    await testDb.transaction(async (tx) =>
      readVersionBefore(testTransaction(tx), {
        documentId,
        workspaceId: ids.wsA1,
        versionNumber,
        filePropertyId: createSafeId<"property">(),
      }),
    );

  expect((await before(FIRST_COMPARISON + comparisons))?.id).toBe(original);
  expect(await before(1)).toBeUndefined();
});
