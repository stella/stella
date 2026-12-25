import { Result } from "better-result";
import { expect, test } from "bun:test";

import { styleSets } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import deleteStyleSet from "./delete";

// That the row keeps its package keys is shown on a database in
// tests/workflows/style-sets.delete.postgres.test.ts.
test("deleting a style set marks its row and leaves its packages to the scheduled cleanup", async () => {
  const styleSetId = createSafeId<"styleSet">();
  const writes: { table: unknown; values: unknown }[] = [];
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      styleSets: {
        findFirst: async () => ({
          id: styleSetId,
          name: "House style",
          deletedAt: null,
        }),
      },
    },
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: async () => {
          writes.push({ table, values });
        },
      }),
    }),
  });
  const storage = startFakeS3();
  try {
    const result = await Result.tryPromise(
      async () =>
        await deleteStyleSet.handler(
          createTestHandlerContext<
            Parameters<typeof deleteStyleSet.handler>[0]
          >({
            audit: async () => undefined,
            safeDb,
            scopedDb,
            params: { styleSetId },
          }),
        ),
    );
    expect(result.unwrap()).toEqual({});
    expect(writes).toEqual([
      { table: styleSets, values: { deletedAt: expect.any(Date) } },
    ]);
    expect(storage.requests).toEqual([]);
  } finally {
    storage.stop();
  }
});
