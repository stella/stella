import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawIndexJobs,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
} from "@/api/db/schema";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { settleReplacementTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import type { GraphTurn } from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { settleRereadItemTx } from "@/api/lib/case-law/reread-store";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { replacementFixture } from "@/api/tests/helpers/decision-reread";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
if (!databaseUrl || process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true") {
  test.skip("replacement interleavings require the Postgres service", () => {});
} else {
  describe("replacement interleavings", () => {
    const database = openGatedTestDatabase(databaseUrl);
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const scopedDb = transactionScopedDb(db);
    const sourceId = createSafeId<"caseLawSource">();
    const ids: SafeId<"caseLawDecision">[] = [];
    const contract = async () =>
      await Promise.resolve(sourceContractForAdapter("cz-ns"));

    beforeAll(async () => {
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: "cz-ns",
        name: "Nejvyšší soud",
        enabled: false,
      });
    });
    cleanUp(async () => {
      await db
        .delete(caseLawRereadRuns)
        .where(eq(caseLawRereadRuns.sourceId, sourceId));
      if (ids.length > 0) {
        await db
          .delete(caseLawDroppedCopies)
          .where(inArray(caseLawDroppedCopies.decisionId, ids));
        await db
          .delete(caseLawIndexJobs)
          .where(inArray(caseLawIndexJobs.decisionId, ids));
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, ids));
      }
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    const seed = async () => {
      const fixture = replacementFixture(sourceId, scopedDb);
      ids.push(fixture.row.id);
      await insertProjectedFixtureDecisions(db, [fixture.row]);
      const options = await fixture.protect();
      expect(options.gate.type).toBe("allow");
      const item = async () =>
        (
          await db
            .select()
            .from(caseLawRereadItems)
            .where(eq(caseLawRereadItems.runId, options.item.runId))
        ).at(0);
      const decision = async () =>
        (
          await db
            .select()
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, options.decisionId))
        ).at(0);
      return { options, item, decision };
    };

    test("an item settlement that matches no row rolls the preceding decision update back", async () => {
      const { options, item, decision } = await seed();
      await scopedDb(
        async (tx) =>
          await settleReplacementTx(tx, options.item, { state: "unchanged" }),
      );
      const before = await decision();
      const error = await rejectionOf(
        scopedDb(async (tx) => {
          const updated = await tx
            .update(caseLawDecisions)
            .set({ metadata: { revision: 3 } })
            .where(eq(caseLawDecisions.id, options.decisionId))
            .returning({ id: caseLawDecisions.id });
          expect(updated).toHaveLength(1);
          await settleReplacementTx(tx, options.item, { state: "moved" });
        }),
      );
      expect(error).toBeInstanceOf(TransactionRollbackError);
      expect(await decision()).toEqual(before);
      expect((await item())?.state).toBe("unchanged");
    });

    test("two plans ready for the same item commit one decision and its matching prior state", async () => {
      const { options, item, decision } = await seed();
      const ready = Promise.withResolvers<undefined>();
      let arrivals = 0;
      const graphTurn: GraphTurn = async (write) => {
        arrivals++;
        if (arrivals === 2) {
          ready.resolve(undefined);
        }
        await ready.promise;
        return await write();
      };
      const workers = await Promise.all(
        [20n, 21n].map(
          async (observationOrder) =>
            await processStoredDecision(
              { ...options, observationOrder, graphTurn },
              contract,
            ),
        ),
      );
      for (const worker of workers) {
        worker.unwrap();
      }
      expect(arrivals).toBe(2);
      const stored = await decision();
      const recorded = await item();
      expect(stored?.fulltext).toBe(options.input.fulltext);
      expect(recorded?.state).toBe("done");
      expect(recorded?.priorSnapshot?.observationOrder).toBe("10");
      expect(recorded?.priorSnapshot?.newObservationOrder).toBe(
        stored?.sourceObservationOrder?.toString(),
      );
    });

    for (const change of [
      "settled",
      "metadata",
      "identity",
      "hash",
      "withdrawn",
      "erased",
    ] as const) {
      test(`a competing ${change} change after planning survives admission`, async () => {
        const { options, item, decision } = await seed();
        let winner: Awaited<ReturnType<typeof decision>>;
        const graphTurn: GraphTurn = async (write) => {
          if (change === "settled") {
            expect(
              await scopedDb(
                async (tx) =>
                  await settleRereadItemTx(tx, {
                    ...options.item,
                    outcome: {
                      state: "refused",
                      refusalReason: "original_text_mismatch",
                    },
                  }),
              ),
            ).toBe(true);
          } else {
            const update = () => {
              switch (change) {
                case "metadata":
                  return { metadata: { appeal: { deadline: 5 } } };
                case "identity":
                  return { decisionType: "usnesení" };
                case "hash":
                  return { sourceHash: "a".repeat(64) };
                case "withdrawn":
                  return { textWithdrawnAt: sql`now()` };
                case "erased":
                  return { redactedAt: sql`now()` };
                default:
                  change satisfies never;
                  return panic("Unknown competing write");
              }
            };
            await db
              .update(caseLawDecisions)
              .set(update())
              .where(eq(caseLawDecisions.id, options.decisionId));
          }
          winner = await decision();
          return await write();
        };
        (
          await processStoredDecision({ ...options, graphTurn }, contract)
        ).unwrap();
        expect(winner).toBeDefined();
        expect(await decision()).toEqual(winner);
        const recorded = await item();
        expect(recorded?.state).toBe(
          change === "settled" ? "refused" : "moved",
        );
        expect(recorded?.priorSnapshot).toBeNull();
      });
    }
  });
}
