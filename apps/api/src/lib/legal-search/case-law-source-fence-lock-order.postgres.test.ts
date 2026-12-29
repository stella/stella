import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawDecisions,
  caseLawRereadRuns,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  lockCaseLawSourceRows,
  lockFreeCaseLawDecisionRows,
} from "@/api/lib/db/aggregate-lock";
import { withRenewingCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { withDeferredDocumentSourceOwnership } from "@/api/lib/legal-search/deferred-document-source-ownership";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { insertProjectedFixtureDecisions } from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { replacementFixture } from "@/api/tests/helpers/decision-reread";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Client = ReturnType<GatedTestClientScope["openClient"]>;

const backendPid = async (tx: Transaction) => {
  const pid = (
    await tx.execute(sql`SELECT pg_backend_pid() AS pid`, "objects")
  ).at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

/** The client's runner, and the backend of the next transaction it opens. */
const observedDb = ({ db }: Client) => {
  const runner = transactionScopedDb(db);
  let opened = Promise.withResolvers<number>();
  const scopedDb: ScopedDb = async (run) =>
    await runner(async (tx) => {
      opened.resolve(await backendPid(tx));
      return await run(tx);
    });
  return {
    scopedDb,
    nextPid: async () => {
      opened = Promise.withResolvers<number>();
      return await opened.promise;
    },
  };
};

if (!databaseUrl || !enabled) {
  describe.skip("case-law source fence lock order (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("case-law source fence lock order (postgres)", () => {
    for (const [peer, strength] of [
      ["restore", "update"],
      ["held attachment", "share"],
    ] as const) {
      test(`reread waits before taking the decision beside a ${peer}`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const observer = openClient();
          const writer = observedDb(openClient());
          const sourceId = createSafeId<"caseLawSource">();
          await db
            .insert(caseLawSources)
            .values(caseLawSourceRow({ id: sourceId, enabled: false }));
          const run = async () => {
            const fixture = replacementFixture(sourceId, writer.scopedDb);
            const { id } = fixture.row;
            await insertProjectedFixtureDecisions(db, [fixture.row]);
            try {
              const options = await fixture.protect();
              let available = false;
              const result = await processStoredDecision(
                {
                  ...options,
                  graphTurn: async (write) => {
                    // Pause the peer between its source and decision locks. Skip a
                    // busy decision so an inverted order fails without a deadlock.
                    const { pending: writing } = await transactionScopedDb(db)(
                      async (tx) => {
                        await lockCaseLawSourceRows({
                          tx,
                          sourceIds: [sourceId],
                          strength,
                        });
                        const holdingPid = await backendPid(tx);
                        const waiting = writer.nextPid();
                        const pending = write();
                        await waitForBlockedPid(observer.sql, {
                          holdingPid,
                          waitingPid: await waiting,
                        });
                        available = (
                          await lockFreeCaseLawDecisionRows({
                            tx,
                            decisionIds: [id],
                          })
                        ).has(id);
                        return { pending };
                      },
                    );
                    return await writing;
                  },
                },
                async () =>
                  await Promise.resolve(sourceContractForAdapter("cz-ns")),
              );
              result.unwrap();
              expect(available).toBe(true);
            } finally {
              await db
                .delete(caseLawRereadRuns)
                .where(eq(caseLawRereadRuns.sourceId, sourceId));
              await db
                .delete(caseLawDecisions)
                .where(eq(caseLawDecisions.id, id));
            }
          };
          try {
            for (let attempt = 0; attempt < 20; attempt++) {
              // db-await-in-loop: each interleaving needs an idle source and its own graph turn.
              await run();
            }
          } finally {
            await db
              .delete(caseLawSources)
              .where(eq(caseLawSources.id, sourceId));
          }
        });
      }, 120_000); // timeout: twenty server-observed lock waits
    }

    test("a leased graph write and a deferred document store of one source both finish", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        // Lock waits are the point; the observer releases them, never a
        // server deadline that can fire while the test is descheduled.
        const open = () => openClient({ connection: { statement_timeout: 0 } });
        const owner = open();
        const observer = open();
        const leased = observedDb(open());
        const deferred = observedDb(open());
        const sourceId = createSafeId<"caseLawSource">();
        const decisionId = createSafeId<"caseLawDecision">();
        await owner.db.insert(caseLawSources).values(
          caseLawSourceRow({
            id: sourceId,
            adapterKey: `source-fence-${sourceId}`,
            name: "Source fence fixture",
          }),
        );
        try {
          await owner.db.insert(caseLawDecisions).values({
            id: decisionId,
            sourceId,
            country: "SVK",
            court: "Okresný súd Trnava",
            language: "sk",
            caseNumber: "14C/27/2025",
          });
          const stored = await withDeferredDocumentSourceOwnership({
            decisionId,
            scopedDb: deferred.scopedDb,
            timeoutMs: 20_000,
            operation: async (fence) =>
              await withRenewingCaseLawSourceIngestionLease(
                {
                  scopedDb: leased.scopedDb,
                  sourceId,
                  signal: undefined,
                  waitForTimer: undefined,
                },
                async ({ lease }) => {
                  const held = Promise.withResolvers<number>();
                  const release = Promise.withResolvers<undefined>();
                  const blocker = transactionScopedDb(owner.db)(async (tx) => {
                    await lockCaseLawSourceRows({
                      tx,
                      sourceIds: [sourceId],
                      strength: "update",
                    });
                    held.resolve(await backendPid(tx));
                    await release.promise;
                  });
                  const finished: Promise<string>[] = [];
                  try {
                    const blockerPid = await held.promise;
                    const leasedPid = leased.nextPid();
                    finished.push(
                      runCitationGraphTransaction(
                        lease.fencedDb,
                        async () => await Promise.resolve("leased"),
                      ),
                    );
                    // First in line for the source, so it gets it next.
                    await waitForBlockedPid(observer.sql, {
                      waitingPid: await leasedPid,
                      holdingPid: blockerPid,
                    });
                    const deferredPid = deferred.nextPid();
                    finished.push(
                      fence.graphDb(
                        async () => await Promise.resolve("deferred"),
                      ),
                    );
                    // It waits for the leased write at the graph, holding
                    // nothing. Were the leased write yet to ask for the
                    // graph, this store would hold it while it waits behind
                    // the leased write for the source, and neither could end.
                    await waitForBlockedPid(observer.sql, {
                      waitingPid: await deferredPid,
                      holdingPid: await leasedPid,
                    });
                  } finally {
                    release.resolve(undefined);
                    await blocker;
                  }
                  return await Promise.all(finished);
                },
              ),
          });
          expect(stored).toEqual({
            status: "completed",
            value: { type: "finished", value: ["leased", "deferred"] },
          });
        } finally {
          await owner.db
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId));
          await owner.db
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
        }
      });
    }, 30_000); // timeout: two lock-ordered transactions on separate clients, each bounded by the observer's waits
  });
}
