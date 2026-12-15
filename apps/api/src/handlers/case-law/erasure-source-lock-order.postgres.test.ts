import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawRemovalReconciliationItems,
  caseLawSources,
} from "@/api/db/schema";
import { refreshDecisionCitationStats } from "@/api/handlers/case-law/decisions/citation-stats";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import {
  lockActiveCorpusProjectionSourceTx,
  reconcileCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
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

/** Each transaction on its own client; the first one's backend is reported. */
const scopedDbOf = (client: Client, onFirst?: (pid: number) => void) => {
  let first = true;
  return asTestRaw<ScopedDb>(
    async (run: (tx: Transaction) => Promise<unknown>) =>
      await client.db.transaction(async (raw) => {
        const tx = asTestRaw<Transaction>(raw);
        if (first) {
          first = false;
          onFirst?.(await backendPid(tx));
        }
        return await run(tx);
      }),
  );
};

const sweepRaw = async () => ({
  type: "swept" as const,
  legacy: "none" as const,
});

/** A redaction that retains its recovery, as a publisher removal runs one. */
const retainingRedaction = async ({
  decisionId,
  scopedDb,
  lockSource = lockActiveCorpusProjectionSourceTx,
}: {
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  lockSource?: typeof lockActiveCorpusProjectionSourceTx;
}) =>
  await redactCaseLawDecision({
    reason: "takedown",
    decisionId,
    scopedDb,
    sweepRaw,
    lockSource,
    prepareSupplementHolders: async () => Result.ok(undefined),
  });

/**
 * Hold the first redaction just after its projection fence shares the
 * source: the point at which, were the source not already held
 * exclusively, its later removal lock would upgrade a shared lock while
 * its decision rows are held, and wait on whoever else shares the source.
 */
const pausedAfterProjectionFence = () => {
  const paused = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let first = true;
  const lockSource: typeof lockActiveCorpusProjectionSourceTx = async (
    tx,
    subject,
  ) => {
    const locked = await lockActiveCorpusProjectionSourceTx(tx, subject);
    if (first) {
      first = false;
      paused.resolve(undefined);
      await release.promise;
    }
    return locked;
  };
  return { lockSource, paused: paused.promise, release };
};

const expectRedacted = (
  outcome: Awaited<ReturnType<typeof redactCaseLawDecision>>,
) => {
  if (Result.isError(outcome)) {
    throw outcome.error;
  }
  expect(outcome.value.type).toBe("redacted");
};

if (!databaseUrl || !enabled) {
  describe.skip("case-law source lock order under erasure (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  const withSource = async (
    run: (fixture: {
      openClient: () => Client;
      decisionIds: readonly [
        SafeId<"caseLawDecision">,
        SafeId<"caseLawDecision">,
      ];
    }) => Promise<void>,
  ) =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      // Lock waits are the point; the observer releases them, never a
      // server deadline that can fire while the test is descheduled.
      const open = () => openClient({ connection: { statement_timeout: 0 } });
      const owner = openClient();
      const sourceId = createSafeId<"caseLawSource">();
      const decisionIds = [
        createSafeId<"caseLawDecision">(),
        createSafeId<"caseLawDecision">(),
      ] as const;
      await owner.db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: sourceId,
          adapterKey: `lock-order-${sourceId}`,
          name: "Lock order fixture source",
        }),
      );
      try {
        await owner.db.insert(caseLawDecisions).values(
          decisionIds.map((id, index) => ({
            id,
            sourceId,
            sourceDocumentId: `lock-order-${index}`,
            country: "CZE",
            court: "Lock order fixture court",
            language: "cs",
            caseNumber: `lock-order-${id}`,
            fulltext: `payload ${index}`,
          })),
        );
        await owner.db.insert(caseLawDecisionSourceIdentities).values(
          decisionIds.map((decisionId, index) => ({
            sourceId,
            sourceDocumentId: `lock-order-${index}`,
            decisionId,
          })),
        );
        await run({ openClient: open, decisionIds });
      } finally {
        await owner.db
          .delete(caseLawRemovalReconciliationItems)
          .where(eq(caseLawRemovalReconciliationItems.sourceId, sourceId));
        await owner.db
          .delete(caseLawDecisionSourceIdentities)
          .where(
            inArray(caseLawDecisionSourceIdentities.decisionId, decisionIds),
          );
        await owner.db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds));
        await owner.db
          .delete(caseLawSources)
          .where(eq(caseLawSources.id, sourceId));
      }
    });

  describe("case-law source lock order under erasure (postgres)", () => {
    test("two redactions of one source's decisions serialize on the graph, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [first, second] }) => {
        const observer = openClient();
        const firstPid = Promise.withResolvers<number>();
        const secondPid = Promise.withResolvers<number>();
        const held = pausedAfterProjectionFence();
        const firstRedaction = retainingRedaction({
          decisionId: first,
          scopedDb: scopedDbOf(openClient(), firstPid.resolve),
          lockSource: held.lockSource,
        });
        await held.paused;
        const secondRedaction = retainingRedaction({
          decisionId: second,
          scopedDb: scopedDbOf(openClient(), secondPid.resolve),
        });
        try {
          // The second waits for the graph the first holds, before it takes
          // the source or a decision.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await secondPid.promise,
            holdingPid: await firstPid.promise,
          });
        } finally {
          held.release.resolve(undefined);
        }
        expectRedacted(await firstRedaction);
        expectRedacted(await secondRedaction);
        expect(
          await observer.db
            .select({ redactedAt: caseLawDecisions.redactedAt })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, [first, second])),
        ).toEqual([
          { redactedAt: expect.any(Date) },
          { redactedAt: expect.any(Date) },
        ]);
      });
    }, 30_000); // timeout: two serialized redactions on separate clients, each waiting on the other's commit

    test("a redaction waits for a statistics refresh of a decision citing it, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [cited, citing] }) => {
        const observer = openClient();
        await observer.db.insert(caseLawCitations).values({
          citingDecisionId: citing,
          citedDecisionId: cited,
          citationText: "lock order fixture",
          resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
        });
        const refreshPid = Promise.withResolvers<number>();
        const proceed = Promise.withResolvers<undefined>();
        // The refresh between its row lock and its stripe.
        const refresh = openClient().db.transaction(async (raw) => {
          const tx = testTransaction(raw);
          const pid = await backendPid(tx);
          await tx.execute(
            sql`SELECT id FROM case_law_decisions WHERE id = ${citing}::uuid FOR NO KEY UPDATE`,
          );
          refreshPid.resolve(pid);
          await proceed.promise;
          await refreshDecisionCitationStats({ tx, decisionIds: [citing] });
        });
        const holdingPid = await refreshPid.promise;
        const redactionPid = Promise.withResolvers<number>();
        const redaction = retainingRedaction({
          decisionId: cited,
          scopedDb: scopedDbOf(openClient(), redactionPid.resolve),
        });
        try {
          // Were the redaction to unpublish the cited decision first, it
          // would wait here holding the stripe the refresh takes next.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await redactionPid.promise,
            holdingPid,
          });
        } finally {
          proceed.resolve(undefined);
        }
        await refresh;
        expectRedacted(await redaction);
        expect(
          await observer.db
            .select({ cited: caseLawCitations.citedDecisionId })
            .from(caseLawCitations)
            .where(eq(caseLawCitations.citingDecisionId, citing)),
        ).toEqual([{ cited: null }]);
      });
    }, 30_000); // timeout: a refresh and a redaction on separate clients, the redaction waiting on the refresh's commit

    test("a projection repair of a decision under redaction waits for it, neither deadlocking", async () => {
      await withSource(async ({ openClient, decisionIds: [decisionId] }) => {
        const observer = openClient();
        const redactionPid = Promise.withResolvers<number>();
        const held = pausedAfterProjectionFence();
        const redaction = retainingRedaction({
          decisionId,
          scopedDb: scopedDbOf(openClient(), redactionPid.resolve),
          lockSource: held.lockSource,
        });
        await held.paused;
        const repairPid = Promise.withResolvers<number>();
        const repair = openClient().db.transaction(async (raw) => {
          const tx = asTestRaw<Transaction>(raw);
          repairPid.resolve(await backendPid(tx));
          return await reconcileCorpusProjectionDesiredStateTx(tx, {
            family: "case_law",
            entityId: decisionId,
          });
        });
        try {
          // The repair shares the source and then locks the decision; it
          // waits at the source. Were the source only shared by the
          // redaction, the repair would wait at the decision instead, and
          // the redaction's later exclusive source lock would wait on it.
          await waitForBlockedPid(observer.sql, {
            waitingPid: await repairPid.promise,
            holdingPid: await redactionPid.promise,
          });
        } finally {
          held.release.resolve(undefined);
        }
        expectRedacted(await redaction);
        const repaired = await repair;
        expect(Result.isOk(repaired)).toBe(true);
      });
    }, 30_000); // timeout: a redaction and a repair on separate clients, the repair waiting on the redaction's commit
  });
}
