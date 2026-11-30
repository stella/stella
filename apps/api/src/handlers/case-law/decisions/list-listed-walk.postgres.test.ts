import { panic, TaggedError } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, not, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import fc from "fast-check";
import * as v from "valibot";

import { parseCaseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import {
  DECISION_LIST_SORTS,
  type DecisionListSort,
} from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import {
  decisionFilterConditions,
  listDecisionsPageQuery,
} from "@/api/handlers/case-law/decisions/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  DECISION_DATE_BANDS,
  type DecisionDateBand,
  decisionDateBandOrderBySql,
  decisionDateBandSql,
} from "@/api/lib/case-law/decision-date-order";
import { languageVersionRankSql } from "@/api/lib/case-law/decision-language-sql";
import {
  redistributableCaseLawSource,
  redistributableCaseLawSourceFor,
} from "@/api/lib/case-law/redistribution";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { mirrorSourceRedistributionStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const LISTED_WALK_TIMEOUT_MS = 240_000;
/** Larger than any generated corpus, so a page holds every row of a walk. */
const WHOLE_WALK = 10_000;

class ListedWalkFixtureRollback extends TaggedError(
  "ListedWalkFixtureRollback",
)<{ message: string }> {}

type Tx = CaseLawPublicReadTransaction;

const oracleSibling = alias(publishedCaseLawDecisions, "oracle_sibling");
const oracleSiblingSource = alias(caseLawSources, "oracle_sibling_source");

/**
 * The walk before the listing indexes, kept only as this test's oracle: the
 * published rows of redistributable sources, by the source join alone.
 */
const publishedWalkOracle = (
  tx: Tx,
  query: { country: string; court?: string; language?: string },
  sort: DecisionListSort,
  band: DecisionDateBand,
) => {
  const columns = {
    decisionDate: publishedCaseLawDecisions.decisionDate,
    id: publishedCaseLawDecisions.id,
  };
  const readingLanguages = parseCaseLawReadingLanguages(undefined);
  const earlierSibling = tx
    .select({ id: oracleSibling.id })
    .from(oracleSibling)
    .innerJoin(
      oracleSiblingSource,
      eq(oracleSiblingSource.id, oracleSibling.sourceId),
    )
    .where(
      and(
        eq(
          oracleSibling.languageGroupKey,
          publishedCaseLawDecisions.languageGroupKey,
        ),
        sql`(${languageVersionRankSql(oracleSibling, readingLanguages)}, ${oracleSibling.createdAt}, ${oracleSibling.id}) < (${languageVersionRankSql(publishedCaseLawDecisions, readingLanguages)}, ${publishedCaseLawDecisions.createdAt}, ${publishedCaseLawDecisions.id})`,
        redistributableCaseLawSourceFor(oracleSiblingSource.descriptor),
        ...decisionFilterConditions(query, oracleSibling),
      ),
    )
    .limit(1);
  const conditions = [
    redistributableCaseLawSource,
    ...decisionFilterConditions(query, publishedCaseLawDecisions),
    decisionDateBandSql(band, columns.decisionDate),
    not(sql`exists (${earlierSibling} offset 0)`),
  ];
  return tx
    .select({ id: publishedCaseLawDecisions.id })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(and(...conditions))
    .orderBy(...decisionDateBandOrderBySql(sort, columns))
    .limit(WHOLE_WALK);
};

const descriptorFor = (
  allowsRedistribution: boolean,
): CorpusSourceDescriptor => ({
  license: allowsRedistribution ? "public-domain" : "restricted",
  attribution: null,
  allowsRedistribution,
  allowsDerivedAi: false,
});

const COURTS = ["Nejvyšší soud", "Krajský soud v Brně"] as const;
const LANGUAGES = ["cs", "en"] as const;

/** One generated decision: every population a public listing must reject. */
const decisionArbitrary = fc.record({
  source: fc.nat(2),
  country: fc.constantFrom("CZE", "SVK"),
  court: fc.constantFrom(...COURTS),
  language: fc.constantFrom(...LANGUAGES),
  group: fc.option(fc.nat(3), { nil: null }),
  day: fc.option(fc.nat(40), { nil: null }),
  publication: fc.constantFrom("published", "listing-only", "redacted"),
});

const operationArbitrary = fc.oneof(
  fc.record({
    type: fc.constant("insert" as const),
    decisions: fc.array(decisionArbitrary, { minLength: 1, maxLength: 6 }),
  }),
  fc.record({
    type: fc.constant("policy" as const),
    source: fc.nat(2),
    allowsRedistribution: fc.boolean(),
  }),
  fc.record({
    type: fc.constant("mirror" as const),
    steps: fc.integer({ min: 1, max: 3 }),
  }),
);

const QUERIES = [
  { country: "CZE" },
  { country: "CZE", court: COURTS[1] },
  { country: "CZE", language: "en" },
  { country: "SVK" },
] as const;

describe.skipIf(!enabled)("the listing walk", () => {
  test(
    "lists what the published walk lists once the mirror has settled, and never more",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("The listing walk proof requires DATABASE_URL");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        await assertProperty(
          "lists what the published walk lists once the mirror has settled, and never more",
          fc.asyncProperty(
            fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
            fc.array(operationArbitrary, { minLength: 1, maxLength: 10 }),
            async (initialPolicies, operations) => {
              const rollback = new ListedWalkFixtureRollback({
                message: "Roll back the listing walk fixture",
              });
              expect(
                await rejectionOf(
                  db.transaction(async (raw) => {
                    // SAFETY: the fixture transaction supplies the select surface the read uses.
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
                    const tx = raw as unknown as Tx;
                    const sources = initialPolicies.map(() =>
                      createSafeId<"caseLawSource">(),
                    );
                    await raw.insert(caseLawSources).values(
                      sources.map((id, index) =>
                        caseLawSourceRow({
                          id,
                          adapterKey: `listing-walk-${String(index)}`,
                          name: `Listing walk ${id}`,
                          descriptor: descriptorFor(
                            initialPolicies[index] ?? true,
                          ),
                        }),
                      ),
                    );
                    const mine = new Set<string>();
                    const sourceAt = (index: number) =>
                      sources.at(index) ?? panic("generated source");
                    let cursor: string | null = null;
                    let counter = 0;
                    for (const operation of operations) {
                      switch (operation.type) {
                        case "insert":
                          for (const decision of operation.decisions) {
                            const id = createSafeId<"caseLawDecision">();
                            mine.add(id);
                            counter += 1;
                            // db-await-in-loop: a handful of generated rows, each with its own shape.
                            await raw.execute(sql`
                              INSERT INTO case_law_decisions
                                (id, source_id, case_number, country, court, language,
                                 language_group_key, decision_date, metadata, redacted_at)
                              VALUES (
                                ${id}::uuid, ${sourceAt(decision.source)}::uuid,
                                ${`7 Tdo ${String(counter)}/2023`}, ${decision.country},
                                ${decision.court}, ${decision.language},
                                ${decision.group === null ? null : `listing-walk:${String(decision.group)}`},
                                ${decision.day === null ? null : sql`DATE '2023-01-01' + ${decision.day}::integer`},
                                ${decision.publication === "listing-only" ? '{"_stellaPartialObservation":{"isListingOnly":true}}' : "{}"}::text::jsonb,
                                ${decision.publication === "redacted" ? sql`TIMESTAMPTZ '2026-01-01'` : null}
                              )
                            `);
                          }
                          break;
                        case "policy":
                          // db-await-in-loop: the operations are a sequence.
                          await raw.execute(sql`
                            UPDATE case_law_sources
                            SET descriptor = ${JSON.stringify(descriptorFor(operation.allowsRedistribution))}::text::jsonb
                            WHERE id = ${sourceAt(operation.source)}::uuid
                          `);
                          break;
                        case "mirror":
                          for (
                            let step = 0;
                            step < operation.steps;
                            step += 1
                          ) {
                            // db-await-in-loop: the mirror's steps are sequential by design.
                            const next = await mirrorSourceRedistributionStep(
                              raw,
                              cursor,
                              2,
                            );
                            cursor =
                              next.walk === null
                                ? null
                                : JSON.stringify(next.walk);
                          }
                          break;
                        default:
                          operation satisfies never;
                      }
                      // db-await-in-loop: the invariant holds after every operation.
                      const owed = v.parse(
                        v.object({ owed: v.number() }),
                        executedRows(
                          await raw.execute(sql`
                            SELECT count(*)::integer AS owed FROM case_law_sources
                            WHERE id = ANY(string_to_array(${sources.join(",")}, ',')::uuid[])
                              AND redistribution_mirrored_epoch < redistribution_epoch
                          `),
                        ).at(0),
                      ).owed;
                      for (const query of QUERIES) {
                        for (const sort of DECISION_LIST_SORTS) {
                          for (const band of DECISION_DATE_BANDS) {
                            // db-await-in-loop: one fixed query matrix per state.
                            const listed = (
                              await listDecisionsPageQuery({
                                query,
                                sort,
                                band,
                                take: WHOLE_WALK,
                                position: undefined,
                                tx,
                              })
                            )
                              .map(({ id }) => String(id))
                              .filter((id) => mine.has(id));
                            // db-await-in-loop: one fixed query matrix per state.
                            const published = (
                              await publishedWalkOracle(tx, query, sort, band)
                            )
                              .map(({ id }) => String(id))
                              .filter((id) => mine.has(id));
                            if (owed === 0) {
                              expect(listed).toEqual(published);
                            } else {
                              // While the mirror catches up a row may wait,
                              // but no row of a withheld source, and no row
                              // the publication gate refuses, ever shows.
                              // db-await-in-loop: one fixed query matrix per state.
                              const refused = v.parse(
                                v.object({ refused: v.number() }),
                                executedRows(
                                  await raw.execute(sql`
                                    SELECT count(*)::integer AS refused
                                    FROM case_law_decisions AS decision
                                    JOIN case_law_sources AS source ON source.id = decision.source_id
                                    WHERE decision.id = ANY(string_to_array(${listed.join(",")}, ',')::uuid[])
                                      AND NOT (
                                        ${redistributableCaseLawSourceFor(sql.raw("source.descriptor"))}
                                        AND decision.id IN (SELECT id FROM case_law_published_decisions)
                                      )
                                  `),
                                ).at(0),
                              ).refused;
                              expect(refused).toBe(0);
                            }
                          }
                        }
                      }
                    }
                    abortTransaction(rollback);
                  }),
                ),
              ).toBe(rollback);
            },
          ),
          { numRuns: 30 },
        );
      });
    },
    LISTED_WALK_TIMEOUT_MS, // timeout: every generated state runs a matrix of walks against the shared test database.
  );
});
