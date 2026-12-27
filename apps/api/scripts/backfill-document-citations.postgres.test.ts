import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { backfillDocumentCitations } from "./backfill-document-citations";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: the walk reads every waiting document other suites left behind.
setDefaultTimeout(60_000);

if (!databaseUrl || !enabled) {
  describe.skip("document citation walk (postgres)", () => {
    test("requires fixture Postgres", () =>
      expect(enabled && Boolean(databaseUrl)).toBe(false));
  });
} else {
  describe("document citation walk (postgres)", () => {
    test("the walk's own load check admits it under the migrated roles", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const [access] = await db.execute(
          sql`
            SELECT
              has_table_privilege('stella_ingestion', 'public.document_citations', 'SELECT') AS readable,
              to_regprocedure('public.stella_database_load_indicators(regclass)') IS NOT NULL AS installed
          `,
          "objects",
        );
        expect(access).toEqual({ readable: false, installed: true });

        let pages = 0;
        const report = await backfillDocumentCitations([], {
          database: asTestRaw<typeof rootDb>(db),
          stop: {
            signal: new AbortController().signal,
            sleep: async () => await Promise.resolve(),
          },
          print: () => {
            pages += 1;
          },
        });

        expect(report).toMatchObject({ status: "done", dryRun: true });
        expect(pages).toBeGreaterThan(0);
      });
    });
  });
}
