/**
 * An interrupted replacement against a real PostgreSQL, each test in its own
 * copy of the case-law tables: the cases the in-process suite runs too, on
 * the server whose row locks and transactions a load meets.
 */
import { afterAll, beforeAll, describe, test } from "bun:test";

import { createSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  cloneCaseLawSchema,
  dropCaseLawSchema,
  emptyCaseLawSchema,
  insertIngestSource,
  schemaScopedDb,
} from "@/api/tests/helpers/case-law-ingest-schema";
import { registerReplaceInterruptionCases } from "@/api/tests/helpers/case-law-replace-interruption-cases";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

if (!databaseUrl || !enabled) {
  describe.skip("interrupted bulk replacement (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  describe("interrupted bulk replacement (postgres)", () => {
    let store: FakeS3;

    beforeAll(() => {
      store = startFakeS3();
    });

    afterAll(() => {
      store.stop();
    });

    registerReplaceInterruptionCases({
      // The in-process suite cuts at every transaction.
      cutEvery: 4,
      // timeout: one case clones the tables, then loads the corpus anew for each cut.
      timeoutMs: 120_000,
      runIn: async (body) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const admin = openClient({ max: 1 });
          const { db } = openClient({ max: 4 });
          const schemaName = `replace_cut_${Bun.randomUUIDv7().replaceAll("-", "")}`;
          const tables = await cloneCaseLawSchema(admin.db, schemaName);
          try {
            const scopedDb = schemaScopedDb(db, schemaName);
            await body(async () => {
              await emptyCaseLawSchema(admin.db, schemaName, tables);
              const sourceId = createSafeId<"caseLawSource">();
              await insertIngestSource(scopedDb, sourceId);
              return { scopedDb, sourceId };
            });
          } finally {
            await dropCaseLawSchema(admin.db, schemaName);
          }
        });
      },
    });
  });
}
