import { Result } from "better-result";
/**
 * A reader's request written against rows another transaction holds. The
 * database ends a request's transaction that waits on the lock before the
 * write's deadline, so the drain never opens the next write beside it.
 *
 * Runs in the Postgres job; skipped elsewhere.
 */
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import {
  createDocumentDemand,
  createDocumentRequestWriter,
  DEMAND_WRITE_TIMEOUT_MS,
} from "@/api/handlers/case-law/decisions/document-demand";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import type { DocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DOCUMENT_URL = "https://example.test/decision.pdf";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("document demand under a held row lock (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("document demand under a held row lock (postgres)", () => {
    // The lock holder, the demand's writer and the observer each take one.
    const database = openGatedTestDatabase(databaseUrl, { max: 4 });
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const sourceId = createSafeId<"caseLawSource">();
    const decisionIds: SafeId<"caseLawDecision">[] = [];

    cleanUp(async () => {
      if (decisionIds.length > 0) {
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds));
      }
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    const seedDecision = async (): Promise<SafeId<"caseLawDecision">> => {
      if (decisionIds.length === 0) {
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey: `document-demand-${sourceId}`,
          name: "Document demand fixture",
          enabled: false,
        });
      }
      const id = createSafeId<"caseLawDecision">();
      decisionIds.push(id);
      await insertProjectedFixtureDecisions(db, [
        {
          id,
          sourceId,
          sourceDocumentId: `document-demand-${id}`,
          country: "SVK",
          court: "Document demand fixture court",
          language: "sk",
          caseNumber: `document-demand-${id}`,
          contentHash: `document-demand-${id}`,
          documentUrl: DOCUMENT_URL,
        },
      ]);
      return id;
    };

    const requestFor = async (
      decisionId: SafeId<"caseLawDecision">,
    ): Promise<DocumentFetchRequest> => {
      const [row] = await db
        .select({
          fingerprint: citationTextRevisionFingerprintSql({
            contentHash: caseLawDecisions.contentHash,
            sections: caseLawDecisions.sections,
          }),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId));
      return {
        decisionId,
        textRevisionFingerprint: row?.fingerprint ?? "",
        documentUrl: DOCUMENT_URL,
      };
    };

    const requestedAt = async (decisionId: SafeId<"caseLawDecision">) =>
      (
        await db
          .select({ at: caseLawDecisions.documentFetchRequestedAt })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, decisionId))
      ).at(0)?.at ?? null;

    /** Sessions inside a transaction whose statement is a request's write. */
    const openDemandTransactions = async () =>
      (
        await db.execute<{ open: number }>(sql`
          SELECT count(*)::integer AS open FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND xact_start IS NOT NULL
            AND query ILIKE '%document_fetch_requested_at%'`)
      ).at(0)?.open ?? 0;

    test(
      "a held row lock never leaves two request transactions open",
      async () => {
        const held = [await seedDecision(), await seedDecision()];
        const free = await seedDecision();
        const requests = [
          ...(await Promise.all(held.map(requestFor))),
          await requestFor(free),
        ];
        const writeRequest = createDocumentRequestWriter(() =>
          createIngestionDb(markRlsDatabase(db)),
        );
        const lostLockWaits: SafeId<"caseLawDecision">[] = [];
        const requestDocument = createDocumentDemand(async (request) => {
          const written = await Result.tryPromise({
            try: async () => await writeRequest(request),
            catch: (error) => error,
          });
          if (Result.isError(written)) {
            if (isPgError(written.error, PG_ERROR.LOCK_NOT_AVAILABLE)) {
              lostLockWaits.push(request.decisionId);
            }
            throw written.error;
          }
        });

        const locked = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const holder = db.transaction(async (tx) => {
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, held))
            .for("update");
          locked.resolve(undefined);
          await release.promise;
        });

        let mostOpen = 0;
        try {
          // A holder that cannot take the lock fails the test with its own
          // error instead of leaving this wait to the test's timeout.
          await Promise.race([locked.promise, holder]);
          for (const request of requests) {
            requestDocument(request);
          }
          await waitForExternalState({
            description:
              "the unlocked request is written, or two writes are open",
            intervalMs: 50,
            timeoutMs: DEMAND_WRITE_TIMEOUT_MS * 3, // timeout: two lock waits in turn, each up to the write deadline
            read: async () => {
              const open = await openDemandTransactions();
              mostOpen = Math.max(mostOpen, open);
              return mostOpen > 1 || (await requestedAt(free)) !== null;
            },
          });
        } finally {
          release.resolve(undefined);
          await holder;
        }

        // A locked write that only the deadline ended would still be open
        // when the drain started the next one.
        expect(mostOpen).toBeLessThanOrEqual(1);
        // Both held writes reached the row and lost their wait for it.
        expect(lostLockWaits).toEqual(held);
        expect(await requestedAt(free)).not.toBeNull();
        expect(await Promise.all(held.map(requestedAt))).toEqual([null, null]);
      },
      DEMAND_WRITE_TIMEOUT_MS * 4, // timeout: two real lock waits in turn, each up to the write deadline when only the deadline bounds it
    );
  });
}
