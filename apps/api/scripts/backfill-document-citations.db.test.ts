import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import { extractedContent } from "@/api/db/schema";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import { backfillDocumentCitations } from "./backfill-document-citations";

// timeout: the first suite initializes the shared schema.
setDefaultTimeout(120_000);

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(releaseRlsFixture);

test("the walk's own load check admits it where the ingestion role may not read citations", async () => {
  const { ids, testDb } = fixture;
  const [access] = executedRows(
    await testDb.execute(sql`
      SELECT
        has_table_privilege('stella_ingestion', 'public.document_citations', 'SELECT') AS readable,
        to_regprocedure('public.stella_database_load_indicators(regclass)') IS NOT NULL AS installed
    `),
  );
  expect(access).toEqual({ readable: false, installed: true });
  await testDb
    .update(extractedContent)
    .set({ citationsOutcome: "not_indexed" })
    .where(eq(extractedContent.entityId, ids.entityA1));

  const pages: number[] = [];
  const report = await backfillDocumentCitations([], {
    database: asTestRaw<typeof rootDb>(testDb),
    stop: {
      signal: new AbortController().signal,
      sleep: async () => await Promise.resolve(),
    },
    print: ({ scanned }) => {
      pages.push(scanned);
    },
  });

  expect(report.status).toBe("done");
  expect(report.scanned).toBeGreaterThan(0);
  expect(pages).toEqual([report.scanned]);
});
