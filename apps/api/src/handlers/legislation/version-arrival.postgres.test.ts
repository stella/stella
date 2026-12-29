import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { assertProperty, propertyConfig } from "@stll/property-testing";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  legislationDocuments,
  legislationSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { defectiveJunctions } from "@/api/handlers/legislation/version-windows";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

const WRITERS = 4;
const NAMESPACE = "arrival";

const dayAt = (offset: number): string =>
  Temporal.PlainDate.from("2024-02-20").add({ days: offset }).toString();

/** Versions of one act, and the order their writers take them up. */
const arrivals = fc
  .array(
    fc.record({
      days: fc.integer({ min: 1, max: 40 }),
      statesEnd: fc.boolean(),
    }),
    { minLength: 2, maxLength: 7 },
  )
  .chain((versions) =>
    fc.record({
      versions: fc.constant(versions),
      order: fc.shuffledSubarray([...versions.keys()], {
        minLength: versions.length,
        maxLength: versions.length,
      }),
    }),
  );

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "versions of one Work written at once (postgres)",
  () => {
    // Give each history its own Bun deadline. Use offsets into the same
    // seeded stream so we keep all 25 draws, shrinking and seed replay.
    // Nightly scales the number of draws per offset.
    const { path: replay, numRuns = 1 } = propertyConfig({ numRuns: 1 });
    const paths =
      replay === undefined
        ? Array.from({ length: 25 }, (_, index) => String(index * numRuns))
        : [replay];
    test.each(paths)(
      "concurrent legislation versions settle as sequential ones [path %s]",
      async (path) => {
        await withArrivalSource(async ({ openClient, first, sourceId }) => {
          const clients = [
            first,
            ...Array.from({ length: WRITERS - 1 }, () => openClient().db),
          ];
          let act = 0;
          await assertProperty(
            "concurrent legislation versions settle as sequential ones [path %s]",
            fc.asyncProperty(
              arrivals,
              fc.scheduler(),
              async ({ versions, order }, scheduler) => {
                act += 1;
                const documents = historyOf(versions);

                const sequential = arrivalEli(sourceId, act, "sequential");
                for (const document of documents) {
                  await store(first, document(sourceId, sequential));
                }

                const concurrent = arrivalEli(sourceId, act, "concurrent");
                const queue = [...order];
                // The scheduler picks which writer's next transaction starts;
                // ones already started overlap in the database.
                await scheduler.waitFor(
                  Promise.all(
                    clients.map(async (client) => {
                      for (
                        let index = queue.shift();
                        index !== undefined;
                        index = queue.shift()
                      ) {
                        const document =
                          documents[index] ??
                          panic("expected a version to store");
                        await store(
                          client,
                          document(sourceId, concurrent),
                          async () =>
                            await scheduler.schedule(Promise.resolve()),
                        );
                      }
                    }),
                  ),
                );

                const chain = await chainOf(first, concurrent);
                expect(chain).toEqual(await chainOf(first, sequential));
                expect(chain).toHaveLength(versions.length);
                // Edge to edge: each text ends the day the next one opens.
                expect(chain.map(({ validTo }) => validTo)).toEqual([
                  ...chain.slice(1).map(({ validFrom }) => validFrom),
                  null,
                ]);
                expect(
                  defectiveJunctions(
                    chain.map(({ validFrom, validTo }) => ({
                      validFrom: validFrom ?? panic("expected a dated version"),
                      validTo,
                    })),
                  ),
                ).toEqual([]);

                // The audit names every version a successor closed, whichever
                // write did it, and none whose end its publisher states.
                const closed = chain
                  .slice(0, -1)
                  .filter((_, index) => versions[index]?.statesEnd === false)
                  .map(({ validFrom }) => validFrom);
                expect(await closesOf(first, sequential)).toEqual(closed);
                expect(await closesOf(first, concurrent)).toEqual(closed);
              },
            ),
            { numRuns: 1, path },
          );
        });
      },
    );

    test("a new history is isolated while the previous source still awaits cleanup", async () => {
      const [older, newer] = historyOf([
        { days: 10, statesEnd: false },
        { days: 10, statesEnd: false },
      ]);
      if (!older || !newer) {
        panic("expected two versions");
      }
      // Delay cleanup across a second run of the same act number, as when
      // Bun advances to the next test while a timed-out writer is draining.
      await withArrivalSource(async (previous) => {
        const prior = arrivalEli(previous.sourceId, 1, "concurrent");
        await store(previous.first, older(previous.sourceId, prior));
        await withArrivalSource(async ({ first, sourceId }) => {
          const current = arrivalEli(sourceId, 1, "concurrent");
          await store(first, newer(sourceId, current));
          expect(
            (await chainOf(first, current)).map((row) => row.validFrom),
          ).toEqual([dayAt(10)]);
          expect(
            (await chainOf(previous.first, prior)).map((row) => row.validFrom),
          ).toEqual([dayAt(0)]);
        });
      });
    });

    test("a writer that lost a first insert locks its rows in id order", async () => {
      await withArrivalSource(async ({ openClient, first, sourceId }) => {
        const eli = `eli/cz/sb/2041/${sourceId}`;
        const [older, newer] = historyOf([
          { days: 10, statesEnd: false },
          { days: 10, statesEnd: false },
        ]).map((document) => document(sourceId, eli));
        if (older === undefined || newer === undefined) {
          panic("expected two versions");
        }

        // The writer looks the version up, finds nothing, and waits to write.
        const reached = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        let transactions = 0;
        const writing = store(openClient().db, newer, async () => {
          transactions += 1;
          if (transactions === WRITE_TRANSACTION) {
            reached.resolve(undefined);
            await release.promise;
          }
        });
        try {
          await Promise.race([reached.promise, writing]);
          expect(transactions).toBe(WRITE_TRANSACTION);

          // Another writer stores it first, so its id sorts before the id of
          // the older text, which is still open and has to close.
          await store(first, newer);
          await store(first, older);
          const stored = await versionsOf(first, eli);
          const olderId = stored.at(0)?.id ?? panic("expected the older text");
          const newerId = stored.at(1)?.id ?? panic("expected the newer text");
          expect(newerId < olderId).toBe(true);
          await first
            .update(legislationDocuments)
            .set({
              versionValidTo: null,
              metadata: sql`${legislationDocuments.metadata} - 'supersededOn'`,
            })
            .where(eq(legislationDocuments.id, olderId));

          // Whoever holds the first row finds the second one free.
          await openClient().db.transaction(async (holder) => {
            const lockRow = async (id: SafeId<"legislationDocument">) =>
              await holder
                .select({ id: legislationDocuments.id })
                .from(legislationDocuments)
                .where(eq(legislationDocuments.id, id))
                .for("update", { skipLocked: true });
            expect(await lockRow(newerId)).toEqual([{ id: newerId }]);
            release.resolve(undefined);
            await waitForExternalState({
              description: "the writer waits for the row with the first id",
              read: async () =>
                (await countHeldLockWaiters(
                  async (text) => await holder.execute(sql.raw(text)),
                  { locktypes: ["transactionid", "tuple"] },
                )) > 0,
            });
            expect(await lockRow(olderId)).toEqual([{ id: olderId }]);
          });
        } finally {
          release.resolve(undefined);
          await writing;
        }
      });
    });
  },
);

/** The observation, the lookup, then the write. */
const WRITE_TRANSACTION = 3;

type ArrivalScope = GatedTestClientScope & {
  first: GatedTestDb;
  sourceId: SafeId<"legislationSource">;
};

const withArrivalSource = async (
  run: (scope: ArrivalScope) => Promise<void>,
): Promise<void> => {
  const databaseUrl =
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const first = openClient().db;
    const sourceId = createSafeId<"legislationSource">();
    await first.insert(legislationSources).values({
      id: sourceId,
      adapterKey: `version-arrival-${sourceId}`,
      name: "Version arrival test",
      expressionNamespace: NAMESPACE,
      identityMode: LEGISLATION_IDENTITY_MODES.publisher,
    });
    try {
      await run({ openClient, first, sourceId });
    } finally {
      await first
        .delete(legislationSources)
        .where(eq(legislationSources.id, sourceId));
    }
  });
};

const arrivalEli = (
  sourceId: SafeId<"legislationSource">,
  act: number,
  order: "sequential" | "concurrent",
) => `eli/cz/sb/2040/${sourceId}/${act}-${order}`;

const versionsOf = async (client: GatedTestDb, eli: string) =>
  await client
    .select({
      id: legislationDocuments.id,
      validFrom: legislationDocuments.versionValidFrom,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, eli))
    .orderBy(asc(legislationDocuments.versionValidFrom));

/**
 * The starts of the versions the act's window-close runs name. Each run counts
 * what it names, and no transaction records two.
 */
const closesOf = async (client: GatedTestDb, eli: string) => {
  const versions = await versionsOf(client, eli);
  const runs = await client
    .select({
      counts: systemAuditRuns.counts,
      changedIds: systemAuditRuns.changedIds,
      transaction: sql<string>`${systemAuditRuns}.xmin::text`,
    })
    .from(systemAuditRuns)
    .where(
      and(
        sql`${systemAuditRuns.actor} = 'system:legislation-window-close'`,
        sql`${systemAuditRuns.changedIds} && ARRAY(${client
          .select({ id: legislationDocuments.id })
          .from(legislationDocuments)
          .where(eq(legislationDocuments.eli, eli))})`,
      ),
    );
  expect(new Set(runs.map(({ transaction }) => transaction)).size).toBe(
    runs.length,
  );
  const named = new Set<string>();
  for (const { counts, changedIds } of runs) {
    const ids = changedIds ?? panic("expected the run to name its records");
    expect(counts).toEqual({ closedVersions: ids.length });
    for (const id of ids) {
      named.add(id);
    }
  }
  return versions
    .filter(({ id }) => named.has(id))
    .map(({ validFrom }) => validFrom);
};

const historyOf = (
  versions: readonly { days: number; statesEnd: boolean }[],
) => {
  let opensOn = 0;
  return versions.map(({ days, statesEnd }, index) => {
    const validFrom = dayAt(opensOn);
    opensOn += days;
    const closesOn = dayAt(opensOn);
    const end =
      statesEnd && index < versions.length - 1
        ? ({ type: "exclusive", on: closesOn } as const)
        : ({ type: "open" } as const);
    return (
      sourceId: SafeId<"legislationSource">,
      eli: string,
    ): LegislationDocumentInput => ({
      sourceId,
      eli,
      title: "Act written by several writers",
      country: "CZE",
      language: "cs",
      version: { type: "consolidation", validFrom, end },
      expression: { publisherId: `${NAMESPACE}:${eli}/${validFrom}` },
      fulltext: `§ 1 Text from ${validFrom}`,
      rawHash: `raw-${validFrom}`,
    });
  });
};

const store = async (
  client: GatedTestDb,
  document: LegislationDocumentInput,
  /** Settles when the writer's next transaction may start. */
  turn: () => Promise<void> = async () => await Promise.resolve(),
): Promise<void> => {
  const transaction = transactionScopedDb(client);
  const scopedDb: ScopedDb = async (callback) => {
    await turn();
    return await transaction(callback);
  };
  const result = await processSingleLegislationDocument(document, scopedDb, {
    corpus: {
      mode: "off",
      write: async () =>
        await Promise.resolve(Result.ok(panic("corpus storage is off"))),
    },
  });
  if (result.type !== "stored") {
    panic(`expected a stored version, got ${result.type}`);
  }
};

const chainOf = async (client: GatedTestDb, eli: string) =>
  await client
    .select({
      validFrom: legislationDocuments.versionValidFrom,
      validTo: legislationDocuments.versionValidTo,
      supersededOn: sql<
        string | null
      >`${legislationDocuments.metadata}->>'supersededOn'`,
      fulltext: legislationDocuments.fulltext,
    })
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, eli))
    .orderBy(asc(legislationDocuments.versionValidFrom));
