/**
 * Two publisher documents claim one decision stored without a publisher id.
 * Whichever commits first keeps it, also when it does so between the read
 * that matched the row and the read of the whole row.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  readDecisions,
  resolveDocument,
  seedLegacyDecision,
} from "@/api/tests/helpers/legacy-docket-adoption";
import { withLockThenWriteRace } from "@/api/tests/helpers/lock-then-write-race";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

/** `tx`, whose first read of a whole decision row by its id awaits `pause`. */
const pausingBeforeRowRead = (
  tx: Transaction,
  pause: () => Promise<void>,
): Transaction => {
  let paused = false;
  const pausing = new Proxy(tx.query.caseLawDecisions, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key, target);
      if (key !== "findFirst" || typeof member !== "function") {
        return member;
      }
      return async (config: { where: object }): Promise<unknown> => {
        if (!paused && "id" in config.where) {
          paused = true;
          await pause();
        }
        return await Reflect.apply(member, target, [config]);
      };
    },
  });
  const query = new Proxy(tx.query, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key, target);
      return key === "caseLawDecisions" ? pausing : member;
    },
  });
  return new Proxy(tx, {
    get: (target, key) => {
      if (key === "query") {
        return query;
      }
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(member, target, args)
        : member;
    },
  });
};

describe.skipIf(!enabled)("two documents claiming one stored decision", () => {
  test("the document that commits first keeps the decision", async () => {
    const url = databaseUrl ?? panic("Expected a database");
    await withGatedTestClients(url, async ({ openClient }) => {
      const { db } = openClient();
      const contender = openClient().db;
      const scopedDb: ScopedDb = async (run) =>
        await db.transaction(async (tx) => await run(tx));
      const { decisionId, sourceId } = await seedLegacyDecision(scopedDb);
      try {
        const { a: second, b: first } = await withLockThenWriteRace({
          transactions: {
            a: async (run) => await db.transaction(run),
            b: async (run) => await contender.transaction(run),
          },
          a: async (tx, pause) =>
            await resolveDocument(
              pausingBeforeRowRead(tx, pause),
              sourceId,
              "second",
            ),
          b: async (tx) => await resolveDocument(tx, sourceId, "first"),
        });

        expect(first).toEqual({ decisionId, existing: decisionId });
        expect(second.existing).toBeUndefined();
        expect(second.decisionId).not.toBe(decisionId);
        expect(await readDecisions(scopedDb, sourceId)).toEqual([
          { id: decisionId, sourceDocumentId: "first" },
        ]);
      } finally {
        await db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
    });
  });
});
