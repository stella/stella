import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { toSafeId } from "@/api/lib/branded-types";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  readSearchPreview,
  runStoredTextStatementReadOnly,
} from "@/api/lib/search/preview";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** Far past the preview's deadline: finished, it would return a row. */
const SLOW_STATEMENT_SECONDS = 3;

const decisionId = "00000000-0000-4000-8000-000000000004";
const { scopedDb } = createScopedDbMock({
  execute: async () =>
    await Promise.resolve([
      {
        id: decisionId,
        case_number: "25 Cdo 1234/2024",
        court: "Nejvyšší soud",
        ecli: null,
        identifiers: [],
        language: "cs",
        fulltext: null,
        text_s3_key: null,
        content_hash: null,
        payload_generation: "2026-03-01 12:00:00+00",
        redacted_at: null,
        text_withdrawn_at: null,
      },
    ]),
});

const previewRunning = async (
  runStoredTextStatement?: (
    statement: SQL,
  ) => Promise<Record<string, unknown>[]>,
) => {
  const preview = (
    await readSearchPreview(
      {
        query: "škody",
        resultId: decisionId,
        type: "case-law",
        organizationId: toSafeId<"organization">("org_preview"),
        userId: toSafeId<"user">("user_preview"),
        accessibleWorkspaceIds: [],
      },
      scopedDb,
      {
        provider: "corpus-index",
        readCaseLawText: async () =>
          await Promise.resolve(
            Result.ok("Žalobce se domáhal náhrady škody za vadné plnění."),
          ),
        ...(runStoredTextStatement === undefined
          ? {}
          : { runStoredTextStatement }),
      },
    )
  ).unwrap();
  return preview === null || preview.type === "chat-messages"
    ? panic("A decision previews as text")
    : preview;
};

if (!databaseUrl || !runPostgres) {
  describe.skip("stored text preview deadline (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("stored text preview deadline (postgres)", () => {
    test("the public read-only role runs the preview's own statement", async () => {
      const preview = await previewRunning();
      expect(preview.type).toBe("highlighted-html");
      expect(preview.content).toContain("<mark>škody</mark>");

      expect(
        await runStoredTextStatementReadOnly(
          sql`SELECT current_setting('transaction_read_only') AS read_only,
                     current_setting('statement_timeout') AS deadline`,
        ),
      ).toEqual([{ read_only: "on", deadline: "300ms" }]);
    });

    test("a statement past the deadline is cancelled and answers with the beginning", async () => {
      const slow = sql`SELECT pg_sleep(${SLOW_STATEMENT_SECONDS})`;
      // Restoring the settings of the aborted transaction fails as well; the
      // caller still sees why the statement ended.
      const cancelled = await Result.tryPromise(
        async () => await runStoredTextStatementReadOnly(slow),
      );
      expect(
        cancelled.isErr() &&
          isPgError(cancelled.error, PG_ERROR.QUERY_CANCELED),
      ).toBe(true);

      const preview = await previewRunning(
        async () => await runStoredTextStatementReadOnly(slow),
      );
      expect(preview.type).toBe("beginning-only");
      expect(preview.content).toContain("náhrady škody");
      // The cancelled transaction leaves its connection usable.
      expect((await previewRunning()).type).toBe("highlighted-html");
    });
  });
}
