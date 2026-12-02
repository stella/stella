import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { deferred } from "@stll/test-kit";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { runCitationGraphTransaction } from "@/api/handlers/case-law/citation-graph-transaction";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { fenceCaseLawSourceTransactions } from "@/api/scripts/eu-ecj-maintenance/journal";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (databaseUrl === undefined || !runPostgres) {
  describe.skip("EU maintenance fence (postgres)", () => {
    test("requires a gated PostgreSQL test database", () => {});
  });
} else {
  // timeout: Bound the concurrent database operations and their cleanup. Each lock wait has its own five-second limit.
  test(
    "EU maintenance fence admits a graph writer and refuses a superseded decision",
    async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db: operator } = openClient({
          connection: { lock_timeout: 5000 },
        });
        const { db: scheduled } = openClient({
          connection: { lock_timeout: 5000 },
        });
        const operatorDb = createIngestionDb(markRlsDatabase(operator));
        const scheduledDb = createIngestionDb(markRlsDatabase(scheduled));
        const source = caseLawSourceRow({
          adapterKey: `ecj-maintenance-${Bun.randomUUIDv7()}`,
        });
        const scheduledId = "62021CJ0128:fr";
        const staleId = "62021CJ0128:en";
        const decision = (sourceDocumentId: string, language: string) => ({
          sourceId: source.id,
          sourceDocumentId,
          caseNumber: "C-128/21",
          country: "EU",
          court: "Court of Justice",
          language,
        });
        await operator.insert(caseLawSources).values(source);
        try {
          const finished = await withCaseLawSourceIngestionLease(
            { scopedDb: operatorDb, sourceId: source.id },
            async (lease) => {
              const held = await operator
                .select({ id: caseLawDecisions.id })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.sourceId, source.id));
              expect(held).toEqual([]);
              const order = await allocateSourceObservationOrder({
                scopedDb: operatorDb,
                sourceId: source.id,
                leaseToken: lease.leaseToken,
              });
              const graphHeld = deferred();
              const sourceFenced = deferred();
              const graphWriter = runCitationGraphTransaction(
                scheduledDb,
                async (tx) => {
                  graphHeld.resolve();
                  await sourceFenced.promise;
                  // Same graph -> decision FK order as the scheduled pipeline.
                  await tx
                    .insert(caseLawDecisions)
                    .values(decision(scheduledId, "fr"));
                },
              );
              const fencedDb = fenceCaseLawSourceTransactions(
                operatorDb,
                lease,
              );
              const maintenance = async () => {
                await graphHeld.promise;
                await runCitationGraphTransaction(
                  async (work) =>
                    await fencedDb(async (tx) => {
                      sourceFenced.resolve();
                      return await work(tx);
                    }),
                  () => Promise.resolve(),
                );
              };
              await Promise.all([graphWriter, maintenance()]);
              await lease.release();
              const takeover = await withCaseLawSourceIngestionLease(
                { scopedDb: scheduledDb, sourceId: source.id },
                async (replacement) => {
                  expect(replacement.leaseToken).not.toBe(lease.leaseToken);
                  expect(
                    await rejectionOf(
                      runCitationGraphTransaction(fencedDb, async (tx) => {
                        await tx.insert(caseLawDecisions).values({
                          ...decision(staleId, "en"),
                          sourceObservationOrder: order,
                        });
                      }),
                    ),
                  ).toBeInstanceOf(ConcurrentModificationError);
                  return true;
                },
              );
              return (
                takeover ?? panic("Expected the fixture lease to be taken over")
              );
            },
          );
          expect(finished).toBe(true);
          const rows = await operator
            .select({ identity: caseLawDecisions.sourceDocumentId })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, source.id));
          expect(rows).toEqual([{ identity: scheduledId }]);
        } finally {
          await operator
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, source.id));
        }
      });
    },
    HAPPY_PATH_TIMEOUT_MS,
  );
}
