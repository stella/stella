import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import fc from "fast-check";

import { LEGISLATION_IDENTITY_MODES } from "@stll/api-contract/legislation-expression";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { defectiveJunctions } from "@/api/handlers/legislation/version-windows";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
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
    test("concurrent legislation versions settle as sequential ones", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const clients = Array.from({ length: WRITERS }, () => openClient().db);
        const first = clients.at(0) ?? panic("expected a client");
        const sourceId = createSafeId<"legislationSource">();
        await first.insert(legislationSources).values({
          id: sourceId,
          adapterKey: `version-arrival-${sourceId}`,
          name: "Version arrival test",
          expressionNamespace: NAMESPACE,
          identityMode: LEGISLATION_IDENTITY_MODES.publisher,
        });
        try {
          let act = 0;
          await assertProperty(
            "concurrent legislation versions settle as sequential ones",
            fc.asyncProperty(
              arrivals,
              fc.scheduler(),
              async ({ versions, order }, scheduler) => {
                act += 1;
                const documents = historyOf(versions);

                const sequential = `eli/cz/sb/2040/${act}-sequential`;
                for (const document of documents) {
                  await store(first, document(sourceId, sequential));
                }

                const concurrent = `eli/cz/sb/2040/${act}-concurrent`;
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
              },
            ),
            { numRuns: 25 },
          );
        } finally {
          await first
            .delete(legislationSources)
            .where(eq(legislationSources.id, sourceId));
        }
      });
    });
  },
);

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
