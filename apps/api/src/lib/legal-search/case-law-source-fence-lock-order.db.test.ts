import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawSources } from "@/api/db/schema";
import { createReceiptedIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queueCitationGraphTransaction,
  runCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  lockCaseLawKeys,
  lockCaseLawSourceRows,
  lockCitationGraphGate,
  ROW_LOCK_MODES,
} from "@/api/lib/db/aggregate-lock";
import {
  withCaseLawSourceIngestionLease,
  withRenewingCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { activeIsirProceedingWriteDb } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { fenceCaseLawSourceTransactions } from "@/api/scripts/eu-ecj-maintenance/journal";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/*
 * Every runner that fences a case-law source, read off the statements it
 * sends. A graph writer holding the gate locks its source next, so a fenced
 * writer that held the source while it asked for the gate would wait on it in
 * a cycle. `case-law-source-fence-lock-order.postgres.test.ts` runs the two
 * writers against each other.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
const statements: string[] = [];

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({
      client,
      logger: {
        logQuery: (query) => {
          statements.push(query);
        },
      },
    });
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const insertSource = async () =>
  (
    await db
      .insert(caseLawSources)
      .values({
        adapterKey: `source-fence-${Bun.randomUUIDv7()}`,
        name: "Source fence order",
      })
      .returning({ id: caseLawSources.id })
  ).at(0)?.id ?? panic("source fixture missing");

const lockOrder = () =>
  statements.flatMap((statement) => {
    // The graph gate is the one advisory lock these writers wait for.
    if (statement.includes("pg_advisory_xact_lock")) {
      return ["graph" as const];
    }
    return /from "case_law_sources".* for (?:no key )?(?:update|key share|share)/u.test(
      statement,
    )
      ? ["source" as const]
      : [];
  });

type UseRunner = (
  sourceId: SafeId<"caseLawSource">,
  write: (runner: ScopedDb) => Promise<void>,
) => Promise<void>;

const RUNNERS: Record<string, UseRunner> = {
  "a renewing lease": async (sourceId, write) => {
    const outcome = await withRenewingCaseLawSourceIngestionLease(
      {
        scopedDb: transactionScopedDb(db),
        sourceId,
        signal: undefined,
        waitForTimer: undefined,
      },
      async ({ lease }) => {
        await write(lease.fencedDb);
      },
    );
    expect(outcome).toMatchObject({ type: "finished" });
  },
  "a maintenance lease": async (sourceId, write) => {
    const scopedDb = transactionScopedDb(db);
    await withCaseLawSourceIngestionLease(
      { scopedDb, sourceId },
      async (lease) => {
        await write(fenceCaseLawSourceTransactions(scopedDb, lease));
      },
    );
  },
  "an insolvency proceeding": async (sourceId, write) => {
    await write(
      activeIsirProceedingWriteDb(transactionScopedDb(db), sourceId, {
        courtCode: "KSOS",
        fileMark: "INS 4182/2024",
      }),
    );
  },
  "an owner receipt": async (sourceId, write) => {
    await write(
      createReceiptedIngestionDb(
        markRlsDatabase({ transaction: transactionScopedDb(db) }),
        {
          before: async (tx) => {
            await lockCaseLawSourceRows({
              tx,
              sourceIds: [sourceId],
              strength: "update",
            });
          },
          after: async () => await Promise.resolve(),
        },
      ),
    );
  },
};

describe.each(Object.entries(RUNNERS))("%s", (_name, useRunner) => {
  test.each([
    ["an ordinary", runCitationGraphTransaction],
    ["an exclusive", runExclusiveCitationGraphTransaction],
    ["a queued", queueCitationGraphTransaction],
  ] as const)(
    "holds the graph before its source for %s graph write",
    async (_mode, admit) => {
      await useRunner(await insertSource(), async (runner) => {
        statements.length = 0;
        await admit(runner, async () => await Promise.resolve());
        expect(lockOrder()).toEqual(["graph", "source"]);
      });
    },
  );
});

test.each(ROW_LOCK_MODES)(
  "a source held %s refuses the locks ranked before it, before their statements",
  async (strength) => {
    const sourceId = await insertSource();
    await transactionScopedDb(db)(async (tx) => {
      await lockCaseLawSourceRows({ tx, sourceIds: [sourceId], strength });
      statements.length = 0;
      expect(
        await rejectionOf(lockCitationGraphGate({ tx, mode: "shared" })),
      ).toMatchObject({
        message: "Take the citationGraph lock before the sourceOwnership lock",
      });
      expect(
        await rejectionOf(
          lockCaseLawKeys({
            tx,
            namespace: "corpusAddress",
            keys: ["legal-corpus/packs/a"],
          }),
        ),
      ).toMatchObject({
        message: "Take the corpusAddress lock before the sourceOwnership lock",
      });
      expect(statements).toEqual([]);
    });
  },
);
