import { panic } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { eq, inArray, type SQL as SQLChunk, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as fc from "fast-check";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { databaseRelations } from "@/api/db/database-relations";
import {
  caseLawDecisionCitationStatsState,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { createDatabase } from "@/api/db/sql-client";
import type { Transaction } from "@/api/db/types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { recomputeCitationAuthorityBatch } from "@/api/lib/case-law/citation-authority";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { publishedCaseLawDecisionSqlFor } from "@/api/lib/case-law/published-decisions-sql";
import { redistributableCaseLawSourceSqlFor } from "@/api/lib/case-law/redistribution-sql";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";
import type { InterleavingToken } from "@/api/tests/helpers/transaction-interleaving";

import {
  CITATION_TIMELINE_MAX_YEARS,
  EXACT_CITATION_SUMMARY_MAX_ROWS,
  exactDecisionCitationSummaryQuery,
} from "./citation-graph";
import {
  compareDecisionCitationStats,
  reconcileDecisionCitationStats,
  refreshDecisionCitationStats,
} from "./citation-stats";

const databaseUrl = process.env["DATABASE_URL"];
const member = (values: readonly string[], index: number) =>
  values.at(index) ?? panic("Citation stats fixture index is out of bounds");
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// This oracle deliberately reads ordinary edges, never the contribution or recount
// functions. Its visibility predicate is emitted by the public reader's owner.
const compareProjection = async (client: SQL, ids: string[]) => {
  const expected = await client.unsafe(
    `
    WITH contributions AS (
      SELECT e.cited_decision_id AS decision_id, 'incoming' AS direction,
        coalesce(extract(year FROM d.decision_date)::integer, 0) AS related_year,
        d.country AS related_country, d.source_id AS related_source_id,
        coalesce(e.polarity, 'unknown') AS polarity
      FROM case_law_citations e JOIN case_law_decisions d ON d.id = e.citing_decision_id
      WHERE e.kind = 'precedent' AND e.cited_decision_id = ANY($1::uuid[])
        AND ${publishedCaseLawDecisionSqlFor("d")}
      UNION ALL
      SELECT e.citing_decision_id, 'outgoing', 0, d.country, d.source_id,
        coalesce(e.polarity, 'unknown')
      FROM case_law_citations e LEFT JOIN case_law_decisions d ON d.id = e.cited_decision_id
      WHERE e.kind = 'precedent' AND e.citing_decision_id = ANY($1::uuid[])
        AND (e.cited_decision_id IS NULL OR (${publishedCaseLawDecisionSqlFor("d")}))
    ) SELECT decision_id, direction, related_year, related_country, related_source_id,
      polarity, count(*)::text AS count FROM contributions
    GROUP BY decision_id, direction, related_year, related_country, related_source_id, polarity
    ORDER BY decision_id, direction, related_year, related_country, related_source_id, polarity
  `,
    [client.array(ids, "TEXT")],
  );
  const actual =
    await client`SELECT decision_id, direction, related_year, related_country,
    related_source_id, polarity, count::text AS count FROM case_law_decision_citation_stats
    WHERE decision_id = ANY(${client.array(ids, "TEXT")}::uuid[])
    ORDER BY decision_id, direction, related_year, related_country, related_source_id, polarity`;
  return { expected: [...expected], actual: [...actual] };
};

const compareFilteredSummary = async (client: SQL, ids: string[]) => {
  const currentYear = 2026;
  const firstYear = currentYear - (CITATION_TIMELINE_MAX_YEARS - 1);
  const expected = await client.unsafe(
    `
    WITH visible_edges AS (
      SELECT e.cited_decision_id AS decision_id, 'incoming' AS direction,
        CASE WHEN extract(year FROM d.decision_date) BETWEEN $3 AND $4
          THEN extract(year FROM d.decision_date)::integer END AS year,
        coalesce(e.polarity, 'unknown') AS polarity
      FROM case_law_citations e
      JOIN case_law_decisions d ON d.id = e.citing_decision_id
      JOIN case_law_sources source ON source.id = d.source_id
      WHERE e.kind = 'precedent' AND e.cited_decision_id = ANY($1::uuid[])
        AND ${publishedCaseLawDecisionSqlFor("d")}
        AND ${redistributableCaseLawSourceSqlFor("source")}
        AND d.country = ANY($2::text[])
      UNION ALL
      SELECT e.citing_decision_id, 'outgoing', NULL::integer, coalesce(e.polarity, 'unknown')
      FROM case_law_citations e
      LEFT JOIN case_law_decisions d ON d.id = e.cited_decision_id
      LEFT JOIN case_law_sources source ON source.id = d.source_id
      WHERE e.kind = 'precedent' AND e.citing_decision_id = ANY($1::uuid[])
        -- The subject prints it, so it counts whatever the far end's country.
        AND (e.cited_decision_id IS NULL OR (
          ${publishedCaseLawDecisionSqlFor("d")}
          AND ${redistributableCaseLawSourceSqlFor("source")}))
    ) SELECT decision_id, direction, year, polarity,
        count(*)::double precision AS count, false AS capped
      FROM visible_edges GROUP BY decision_id, direction, year, polarity
  `,
    [
      client.array(ids, "TEXT"),
      client.array([...PUBLIC_CASE_LAW_COUNTRIES], "TEXT"),
      firstYear,
      currentYear,
    ],
  );
  const tx = createDatabase({ client, relations: databaseRelations });
  const actual = [];
  for (const decisionId of ids) {
    const rows = await boundedAll({
      invariant: "citation direction/year grouping and stored polarity domain",
      max: EXACT_CITATION_SUMMARY_MAX_ROWS,
      table: "case_law_decision_citation_stats",
      query: (limit) =>
        exactDecisionCitationSummaryQuery({
          tx,
          decisionId: toSafeId<"caseLawDecision">(decisionId),
          currentYear,
          // The oracle above reads the search list; so does this read.
          countries: PUBLIC_CASE_LAW_COUNTRIES,
          limit,
        }),
    });
    for (const row of rows) {
      actual.push({ decision_id: decisionId, ...row });
    }
  }
  const key = (row: {
    decision_id: string;
    direction: string;
    year: number | null;
    polarity: string | null;
  }) =>
    `${row.decision_id}|${row.direction}|${String(row.year)}|${String(row.polarity)}`;
  expect(actual.toSorted((a, b) => compareCodeUnit(key(a), key(b)))).toEqual(
    [...expected].toSorted((a, b) => compareCodeUnit(key(a), key(b))),
  );
};

type CitationStatsFixture = { client: SQL; ids: string[]; sources: string[] };
const withFixture = async (
  run: (fixture: CitationStatsFixture) => Promise<void>,
) => {
  if (!databaseUrl) {
    return;
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    await openClient().sql.begin(async (client) => {
      await client`SAVEPOINT citation_stats_fixture`;
      await client`SET LOCAL lock_timeout = '2s'`;
      await client`SET LOCAL statement_timeout = '5s'`;
      try {
        const db = createDatabase({ client });
        const sources = [0, 1].map(() =>
          caseLawSourceRow({
            adapterKey: `citation-stats-${Bun.randomUUIDv7()}`,
          }),
        );
        await db.insert(caseLawSources).values(sources);
        const ids = [0, 1, 2, 3].map(() => createSafeId<"caseLawDecision">());
        for (const id of ids) {
          await db.insert(caseLawDecisions).values({
            id,
            sourceId:
              sources.at(0)?.id ??
              panic("Citation stats source fixture is empty"),
            country: "CZE",
            court: "Court",
            language: "cs",
            caseNumber: id,
            decisionDate: "2020-01-01",
            metadata: {},
          });
        }
        for (const decisionId of ids) {
          // db-await-in-loop: one decision per refresh, four in all
          await refreshDecisionCitationStats({ tx: db, decisionId });
        }
        await run({ client, ids, sources: sources.map(({ id }) => id) });
      } finally {
        // Includes trigger DDL: mutations must never escape the transaction.
        await client`ROLLBACK TO SAVEPOINT citation_stats_fixture`;
      }
    });
  });
};

type InsertEdgeOptions = { citing: string; cited: string | null; id?: string };
const insertEdge = async (
  client: SQL,
  { citing, cited, id = Bun.randomUUIDv7() }: InsertEdgeOptions,
) => {
  await client`INSERT INTO case_law_citations (id, citing_decision_id, cited_decision_id, citation_text, kind)
    VALUES (${id}::uuid, ${citing}::uuid, ${cited}::uuid, ${id}, 'precedent')`;
  return id;
};

/**
 * Decisions in id order, `low` first. `twin` shares the statistics stripe of
 * `high` and nothing else.
 */
type CrossingIds = Record<
  "low" | "middle" | "twin" | "high",
  SafeId<"caseLawDecision">
>;

const crossingDecisionIds = async (client: SQL): Promise<CrossingIds> => {
  // More ids than there are stripes, so two of them share one.
  const candidates = Array.from({ length: 200 }, () =>
    createSafeId<"caseLawDecision">(),
  ).toSorted(compareCodeUnit);
  const [low, middle, ...rest] = candidates;
  if (!low || !middle) {
    panic("expected decision ids");
  }
  const [pair] = await client<{ twin: string; high: string }[]>`
    WITH striped AS (
      SELECT id, (hashtextextended('decision-citation-stats:' || id, 0) & 127) AS stripe
      FROM unnest(${client.array(rest, "TEXT")}::text[]) AS id
    )
    SELECT a.id AS twin, b.id AS high FROM striped a JOIN striped b USING (stripe)
    WHERE a.id < b.id ORDER BY a.id, b.id LIMIT 1`;
  if (!pair) {
    panic("expected two decisions on one stripe");
  }
  return {
    low,
    middle,
    twin: toSafeId<"caseLawDecision">(pair.twin),
    high: toSafeId<"caseLawDecision">(pair.high),
  };
};

/** The citation count stored on each of the crossing's decisions. */
const storedCounts = async (
  db: ReturnType<typeof createDatabase>,
  ids: CrossingIds,
): Promise<Record<keyof CrossingIds, number | undefined>> => {
  const rows = await db
    .select({ id: caseLawDecisions.id, count: caseLawDecisions.citationCount })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, Object.values(ids)));
  const countOf = (id: string) => rows.find((row) => row.id === id)?.count;
  return {
    low: countOf(ids.low),
    middle: countOf(ids.middle),
    twin: countOf(ids.twin),
    high: countOf(ids.high),
  };
};

type CrossingStep = {
  name: string;
  run: (tx: Transaction) => Promise<unknown>;
};
type LockCrossing = {
  edges: { id: string; citing: string; cited: string | null }[];
  a: CrossingStep[];
  b: CrossingStep[];
  schedule: InterleavingToken[];
  /** The stored citation counts a sweep among the steps leaves. */
  authorityCounts?: Record<"low" | "middle" | "high", number>;
};

const SWEEP_INSTANT = new Date("2026-06-05T00:00:00.000Z");
/** One authority batch over the crossing's decisions and no earlier one. */
const sweepBatch = async (
  tx: Parameters<typeof recomputeCitationAuthorityBatch>[0],
  { low }: Pick<CrossingIds, "low">,
) =>
  await recomputeCitationAuthorityBatch(tx, {
    // The ids lead with their millisecond; this is the least one of `low`'s.
    after: `${low.slice(0, 13)}-0000-0000-000000000000`,
    limit: 4,
    now: { type: "pinned", at: SWEEP_INSTANT },
    courtWeightEntries: [],
  });
const sweepOf = (ids: CrossingIds): CrossingStep => ({
  name: "sweep",
  run: async (tx) => await sweepBatch(tx, ids),
});
const named = (name: string, { run }: CrossingStep): CrossingStep => ({
  name,
  run,
});
const lockRows = (...ids: SafeId<"caseLawDecision">[]): CrossingStep => ({
  name: "lock-rows",
  run: async (tx) =>
    await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, ids))
      .orderBy(caseLawDecisions.id)
      .for("no key update"),
});
const lockRowForUpdate = (id: SafeId<"caseLawDecision">): CrossingStep => ({
  name: "lock-rows",
  run: async (tx) => await lockCaseLawDecisionRows({ tx, decisionIds: [id] }),
});
const refreshOf = (id: SafeId<"caseLawDecision">): CrossingStep => ({
  name: "refresh",
  run: async (tx) => await refreshDecisionCitationStats({ tx, decisionId: id }),
});
/** Admits the rest of the transaction to the citation graph. */
const admit: CrossingStep = {
  name: "admit",
  run: async (tx) =>
    await runCitationGraphTransaction(
      async (run) => await run(tx),
      async () => await Promise.resolve(),
    ),
};
const unpublish = (id: SafeId<"caseLawDecision">): CrossingStep => ({
  name: "unpublish",
  run: async (tx) =>
    await tx
      .update(caseLawDecisions)
      .set({ redactedAt: new Date("2026-03-01T00:00:00Z") })
      .where(eq(caseLawDecisions.id, id)),
});
/** One statement over every edge, in the order they were inserted. */
const updateEdges = (
  edges: LockCrossing["edges"],
  set: SQLChunk,
): CrossingStep => ({
  name: "update-edges",
  run: async (tx) =>
    await tx.execute(sql`
      UPDATE case_law_citations SET ${set}
      WHERE id IN (${sql.join(
        edges.map(({ id }) => sql`${id}::uuid`),
        sql`, `,
      )})`),
});

/** Each of three decisions cited once, so a sweep has a value for each. */
const citedInACircle = ({
  low,
  middle,
  high,
}: CrossingIds): LockCrossing["edges"] => [
  { id: Bun.randomUUIDv7(), citing: middle, cited: low },
  { id: Bun.randomUUIDv7(), citing: high, cited: middle },
  { id: Bun.randomUUIDv7(), citing: low, cited: high },
];

/**
 * Two transactions that meet on decision rows and statistics stripes, each
 * under the protocol its kind follows: a writer takes its rows by id before
 * the stripes, and a second writer waits at the graph's gate. Neither may end
 * in a deadlock.
 */
const LOCK_CROSSINGS: readonly {
  name: string;
  arrange: (ids: CrossingIds) => LockCrossing;
}[] = [
  {
    name: "a statement over edges of descending decisions against a holder of the first that refreshes the last",
    arrange: ({ low, middle, high }) => {
      const edges = [
        { id: Bun.randomUUIDv7(), citing: high, cited: null },
        { id: Bun.randomUUIDv7(), citing: low, cited: middle },
      ];
      return {
        edges,
        a: [updateEdges(edges, sql`polarity = 'positive'`)],
        b: [lockRows(low), refreshOf(high)],
        schedule: [
          "b.lock-rows",
          "a.update-edges",
          "b.refresh",
          "b.commit",
          "a.commit",
        ],
      };
    },
  },
  {
    name: "a statement over several edges against a refresh that shares only a stripe",
    arrange: ({ low, twin, high }) => {
      const edges = [
        { id: Bun.randomUUIDv7(), citing: high, cited: null },
        { id: Bun.randomUUIDv7(), citing: low, cited: null },
      ];
      return {
        edges,
        a: [updateEdges(edges, sql`polarity = 'positive'`)],
        b: [lockRows(low), refreshOf(twin)],
        schedule: [
          "b.lock-rows",
          "a.update-edges",
          "b.refresh",
          "b.commit",
          "a.commit",
        ],
      };
    },
  },
  {
    name: "unpublishing a decision and then updating its edge against a refresh of its neighbour",
    arrange: ({ low, high }) => {
      const edges = [{ id: Bun.randomUUIDv7(), citing: low, cited: high }];
      return {
        edges,
        a: [unpublish(low), updateEdges(edges, sql`polarity = 'positive'`)],
        b: [refreshOf(high)],
        schedule: [
          "a.unpublish",
          "b.refresh",
          "a.update-edges",
          "a.commit",
          "b.commit",
        ],
      };
    },
  },
  {
    name: "two writers whose edges move to each other's decision, outside the rows they locked",
    arrange: ({ low, middle, high }) => {
      const first = { id: Bun.randomUUIDv7(), citing: high, cited: middle };
      const second = { id: Bun.randomUUIDv7(), citing: low, cited: null };
      return {
        edges: [first, second],
        a: [
          admit,
          lockRows(middle, high),
          unpublish(middle),
          updateEdges([first], sql`cited_decision_id = ${low}::uuid`),
        ],
        b: [
          admit,
          lockRows(low),
          updateEdges([second], sql`cited_decision_id = ${high}::uuid`),
        ],
        schedule: [
          "a.admit",
          "b.admit",
          "a.lock-rows",
          "a.unpublish",
          "a.update-edges",
          "a.commit",
          "b.lock-rows",
          "b.update-edges",
          "b.commit",
        ],
      };
    },
  },
  {
    name: "unpublishing a decision against a holder of its earlier neighbour that refreshes it",
    arrange: ({ low, high }) => ({
      edges: [{ id: Bun.randomUUIDv7(), citing: high, cited: low }],
      a: [unpublish(high)],
      b: [lockRows(low), refreshOf(high)],
      schedule: [
        "b.lock-rows",
        "a.unpublish",
        "b.refresh",
        "a.commit",
        "b.commit",
      ],
    }),
  },
  {
    // The refresh's foreign keys wait for a row held for update, so it asks
    // for the row before the stripe the holder takes next.
    name: "unpublishing a decision locked for update against a refresh of it",
    arrange: ({ low, high }) => ({
      edges: [{ id: Bun.randomUUIDv7(), citing: low, cited: high }],
      a: [lockRowForUpdate(high), unpublish(high)],
      b: [refreshOf(high)],
      schedule: [
        "a.lock-rows",
        "b.refresh",
        "a.unpublish",
        "a.commit",
        "b.commit",
      ],
    }),
  },
  {
    name: "a writer that takes its rows by id against an authority sweep of all of them",
    arrange: (ids) => {
      const { low, high } = ids;
      return {
        edges: citedInACircle(ids),
        a: [lockRows(low), named("lock-high", lockRows(high))],
        b: [sweepOf(ids)],
        schedule: [
          "a.lock-rows",
          "b.sweep",
          "a.lock-high",
          "b.commit",
          "a.commit",
        ],
        authorityCounts: { low: 0, middle: 1, high: 1 },
      };
    },
  },
  {
    name: "a writer whose edge moves to an earlier decision against an authority sweep that holds it",
    arrange: (ids) => {
      const { low, middle, high } = ids;
      const edges = citedInACircle(ids);
      const moved = edges.filter(({ cited }) => cited === middle);
      return {
        edges,
        a: [
          admit,
          lockRows(middle, high),
          updateEdges(moved, sql`cited_decision_id = ${low}::uuid`),
        ],
        b: [sweepOf(ids)],
        schedule: [
          "a.admit",
          "a.lock-rows",
          "b.sweep",
          "a.update-edges",
          "b.commit",
          "a.commit",
        ],
        // The edge arrives after the sweep's value; the next pass counts it.
        authorityCounts: { low: 1, middle: 0, high: 0 },
      };
    },
  },
];

if (!databaseUrl || !runPostgresTests) {
  describe.skip("decision citation statistics (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("decision citation statistics (postgres)", () => {
    test("decision citation projections equal full recount after arbitrary graph transitions", async () => {
      await assertProperty(
        "decision citation projections equal full recount after arbitrary graph transitions",
        fc.asyncProperty(
          fc.array(
            fc.record({
              operation: fc.integer({ min: 0, max: 15 }),
              node: fc.integer({ min: 0, max: 3 }),
              value: fc.integer({ min: 0, max: 6 }),
            }),
            { minLength: 15, maxLength: 35 },
          ),
          async (operations) => {
            await withFixture(async ({ client, ids, sources }) => {
              const redacted = new Set<string>();
              const edges = [
                await insertEdge(client, {
                  citing: member(ids, 0),
                  cited: member(ids, 1),
                }),
                await insertEdge(client, {
                  citing: member(ids, 1),
                  cited: member(ids, 2),
                }),
                await insertEdge(client, {
                  citing: member(ids, 2),
                  cited: null,
                }),
                await insertEdge(client, {
                  citing: member(ids, 3),
                  cited: member(ids, 3),
                }),
              ];
              const initial = await compareProjection(client, ids);
              expect(initial.actual).toEqual(initial.expected);
              await compareFilteredSummary(client, ids);
              for (const { operation, node, value } of operations) {
                const decision = member(ids, node);
                const edge = edges.at(value % Math.max(1, edges.length));
                switch (operation) {
                  case 0:
                    edges.push(
                      await insertEdge(client, {
                        citing: decision,
                        cited: value % 2 ? null : member(ids, (node + 1) % 4),
                      }),
                    );
                    break;
                  case 1:
                    if (edge) {
                      await client`DELETE FROM case_law_citations WHERE id = ${edge}::uuid`;
                      edges.splice(edges.indexOf(edge), 1);
                    }
                    break;
                  case 2:
                    if (edge) {
                      await client`UPDATE case_law_citations SET cited_decision_id = ${value % 2 ? null : decision}::uuid WHERE id = ${edge}::uuid`;
                    }
                    break;
                  case 3:
                    if (edge) {
                      await client`UPDATE case_law_citations SET citing_decision_id = ${decision}::uuid WHERE id = ${edge}::uuid`;
                    }
                    break;
                  case 4:
                    if (edge) {
                      await client`UPDATE case_law_citations SET kind = ${value % 2 ? "procedural" : "precedent"} WHERE id = ${edge}::uuid`;
                    }
                    break;
                  case 5:
                    if (edge) {
                      await client`UPDATE case_law_citations SET polarity = ${["positive", "negative", "neutral", "supportive", "mixed", "unknown", null].at(value) ?? null} WHERE id = ${edge}::uuid`;
                    }
                    break;
                  case 6:
                    await client`UPDATE case_law_decisions SET metadata = ${JSON.stringify(value % 2 ? { _stellaPartialObservation: { isListingOnly: true } } : {})}::text::jsonb WHERE id = ${decision}::uuid`;
                    break;
                  case 7:
                    await client`UPDATE case_law_decisions SET decision_date = ${[null, "1966-02-01", "1967-02-01", "2020-02-01", "2026-02-01", "2024-02-01", "2025-02-01"].at(value) ?? null}::date WHERE id = ${decision}::uuid`;
                    break;
                  case 8:
                    await client`UPDATE case_law_decisions SET country = ${value % 2 ? "USA" : "CZE"}, court_id = ${value % 2 ? "scotus" : null} WHERE id = ${decision}::uuid`;
                    break;
                  case 9:
                    await client`UPDATE case_law_decisions SET source_id = ${member(sources, value % 2)}::uuid WHERE id = ${decision}::uuid`;
                    break;
                  case 10: {
                    const beforePolicyChange = await compareProjection(
                      client,
                      ids,
                    );
                    await client`UPDATE case_law_sources SET descriptor = ${JSON.stringify({ license: "restricted", allowsDerivedAi: false, attribution: null, allowsRedistribution: value % 2 === 0 })}::text::jsonb WHERE id = ${member(sources, node % 2)}::uuid`;
                    const afterPolicyChange = await compareProjection(
                      client,
                      ids,
                    );
                    expect(afterPolicyChange.actual).toEqual(
                      beforePolicyChange.actual,
                    );
                    break;
                  }
                  case 11: {
                    // Redaction keeps the row and its edges but unpublishes it.
                    const redactedAt =
                      value % 2 ? "2026-03-01T00:00:00Z" : null;
                    if (redactedAt === null && redacted.has(decision)) {
                      await client`SAVEPOINT refused_clear`;
                      const refused = await rejectionOf(
                        client`UPDATE case_law_decisions SET redacted_at = NULL WHERE id = ${decision}::uuid`,
                      );
                      await client`ROLLBACK TO SAVEPOINT refused_clear`;
                      await client`RELEASE SAVEPOINT refused_clear`;
                      expect(Bun.inspect(refused)).toContain(
                        "Cannot clear redacted_at on an erased case-law decision",
                      );
                      break;
                    }
                    await client`UPDATE case_law_decisions SET redacted_at = ${redactedAt}::timestamptz WHERE id = ${decision}::uuid`;
                    if (redactedAt !== null) {
                      redacted.add(decision);
                    }
                    break;
                  }
                  // One statement over many edges, each row moving its own way.
                  case 12: {
                    const added = await client<{ id: string }[]>`
                      INSERT INTO case_law_citations (id, citing_decision_id, cited_decision_id, citation_text, kind)
                      SELECT gen_random_uuid(), ${decision}::uuid, cited::uuid, 'batch-' || gen_random_uuid()::text, 'precedent'
                      FROM unnest(${client.array(ids, "TEXT")}::text[]) AS cited
                      RETURNING id`;
                    edges.push(...added.map(({ id }) => id));
                    break;
                  }
                  case 13:
                    await client`
                      UPDATE case_law_citations SET
                        cited_decision_id = CASE WHEN cited_decision_id IS NULL THEN ${decision}::uuid END,
                        polarity = CASE WHEN polarity IS NULL THEN 'negative' END
                      WHERE id = ANY(${client.array(edges, "TEXT")}::uuid[])`;
                    break;
                  case 14:
                    // Moves nothing the statistics count on most of its rows.
                    await client`
                      UPDATE case_law_citations SET citing_decision_id = ${decision}::uuid, citation_text = citation_text || '+'
                      WHERE id = ANY(${client.array(edges, "TEXT")}::uuid[])`;
                    break;
                  case 15: {
                    const removed = await client<{ id: string }[]>`
                      DELETE FROM case_law_citations
                      WHERE id = ANY(${client.array(edges, "TEXT")}::uuid[]) AND citing_decision_id = ${decision}::uuid
                      RETURNING id`;
                    for (const { id } of removed) {
                      edges.splice(edges.indexOf(id), 1);
                    }
                    break;
                  }
                  default:
                    panic(`No graph transition ${String(operation)}`);
                }
                const comparison = await compareProjection(client, ids);
                expect(comparison.actual).toEqual(comparison.expected);
                await compareFilteredSummary(client, ids);
              }
              // Force both deletion FK paths regardless of the generated trace.
              await insertEdge(client, {
                citing: member(ids, 0),
                cited: member(ids, 1),
              });
              await insertEdge(client, {
                citing: member(ids, 1),
                cited: member(ids, 2),
              });
              await client`DELETE FROM case_law_decisions WHERE id = ${member(ids, 1)}::uuid`;
              const comparison = await compareProjection(client, ids);
              expect(comparison.actual).toEqual(comparison.expected);
              await compareFilteredSummary(client, ids);
            });
          },
        ),
        { numRuns: 12 },
      );
    }, 60_000);

    test("comparison reports drift without writing and repair restores exact independently recounted buckets", async () => {
      await withFixture(async ({ client, ids }) => {
        const tx = createDatabase({ client });
        const decisionIds = ids.map((id) => toSafeId<"caseLawDecision">(id));
        const compareAll = async () => {
          const results = [];
          for (const decisionId of decisionIds) {
            // db-await-in-loop: one decision per comparison, four in all
            results.push(
              await compareDecisionCitationStats({ tx, decisionId }),
            );
          }
          return results;
        };
        const reconcileAll = async (mode: "compare" | "repair") => {
          const results = [];
          for (const decisionId of decisionIds) {
            // db-await-in-loop: one decision per reconcile, four in all
            results.push(
              await reconcileDecisionCitationStats({ tx, decisionId, mode }),
            );
          }
          return results;
        };
        await insertEdge(client, {
          citing: member(ids, 0),
          cited: member(ids, 1),
        });
        await client`UPDATE case_law_decision_citation_stats SET count = count + 7 WHERE decision_id = ${member(ids, 1)}::uuid`;
        const corrupted = await compareProjection(client, ids);
        expect(corrupted.actual).not.toEqual(corrupted.expected);
        const comparison = await compareAll();
        expect(
          comparison.find(({ decisionId }) => decisionId === member(ids, 1)),
        ).toMatchObject({ status: "drift", mismatchedBuckets: 2 });
        expect(await reconcileAll("compare")).toEqual(comparison);
        const afterCompare = await compareProjection(client, ids);
        expect(afterCompare.actual).toEqual(corrupted.actual);
        expect(await reconcileAll("repair")).toEqual(comparison);
        const repaired = await compareProjection(client, ids);
        expect(repaired.actual).toEqual(repaired.expected);
        expect((await compareAll()).map(({ status }) => status)).toEqual(
          ids.map(() => "consistent"),
        );
        const states = await tx
          .select({ status: caseLawDecisionCitationStatsState.status })
          .from(caseLawDecisionCitationStatsState)
          .where(
            inArray(caseLawDecisionCitationStatsState.decisionId, decisionIds),
          );
        expect(states.map(({ status }) => status)).toEqual(
          ids.map(() => "exact"),
        );
      });
    });

    test("pending projections never claim an exact zero and explicit refresh completes them", async () => {
      await withFixture(async ({ client, ids }) => {
        const tx = createDatabase({ client });
        const pending = toSafeId<"caseLawDecision">(member(ids, 1));
        const subject = { tx, decisionId: pending };
        await client`DELETE FROM case_law_decision_citation_stats_state WHERE decision_id = ${pending}::uuid`;
        await insertEdge(client, { citing: member(ids, 0), cited: pending });
        const before = await compareProjection(client, ids);
        expect(before.actual).not.toEqual(before.expected);
        expect(await compareDecisionCitationStats(subject)).toEqual({
          status: "pending",
          decisionId: pending,
        });
        expect(
          await reconcileDecisionCitationStats({ ...subject, mode: "repair" }),
        ).toEqual({ status: "pending", decisionId: pending });
        const stillPending = await compareProjection(client, ids);
        expect(stillPending.actual).toEqual(before.actual);
        await client`INSERT INTO case_law_decision_citation_stats_state (decision_id, status) VALUES (${pending}::uuid, 'pending')`;
        expect(await compareDecisionCitationStats(subject)).toEqual({
          status: "pending",
          decisionId: pending,
        });
        await refreshDecisionCitationStats(subject);
        const refreshed = await compareProjection(client, ids);
        expect(refreshed.actual).toEqual(refreshed.expected);
        expect(await compareDecisionCitationStats(subject)).toEqual({
          status: "consistent",
          decisionId: pending,
        });
      });
    });

    for (const competingOperation of ["edge", "visibility"] as const) {
      for (const firstOperation of ["refresh", "competitor"] as const) {
        test(`${firstOperation} serializes refresh with ${competingOperation} and preserves the full recount`, async () => {
          if (!databaseUrl) {
            return;
          }
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const { sql: observer, db } = openClient();
            const first = openClient().sql;
            const second = openClient().sql;
            const source = caseLawSourceRow({
              adapterKey: `citation-overlap-${Bun.randomUUIDv7()}`,
            });
            const ids = [
              createSafeId<"caseLawDecision">(),
              createSafeId<"caseLawDecision">(),
            ];
            const refreshed = member(ids, 0);
            const far = member(ids, 1);
            const firstDone = Promise.withResolvers<undefined>();
            const releaseFirst = Promise.withResolvers<undefined>();
            const secondBlocked = Promise.withResolvers<boolean>();
            const tasks: Promise<unknown>[] = [];
            const refresh = async (client: SQL) => {
              await client`SELECT refresh_decision_citation_stats(${refreshed}::uuid)`;
            };
            const competitor = async (client: SQL) => {
              if (competingOperation === "edge") {
                await insertEdge(client, { citing: far, cited: refreshed });
                return;
              }
              await client`UPDATE case_law_decisions SET metadata = '{"_stellaPartialObservation":{"isListingOnly":true}}'::jsonb WHERE id = ${far}::uuid`;
            };
            try {
              await db.insert(caseLawSources).values(source);
              for (const id of ids) {
                await db.insert(caseLawDecisions).values({
                  id,
                  sourceId: source.id,
                  country: "CZE",
                  court: "Court",
                  language: "cs",
                  caseNumber: id,
                  decisionDate: "2020-01-01",
                  metadata: {},
                });
                await observer`SELECT refresh_decision_citation_stats(${id}::uuid)`;
              }
              await insertEdge(observer, { citing: far, cited: refreshed });
              const firstTask = first.begin(async (client) => {
                await client`SET LOCAL statement_timeout = '5s'`;
                await (firstOperation === "refresh"
                  ? refresh(client)
                  : competitor(client));
                firstDone.resolve(undefined);
                await releaseFirst.promise;
              });
              tasks.push(firstTask);
              await Promise.race([firstDone.promise, firstTask]);
              const secondTask = second.begin(async (client) => {
                await client`SET LOCAL statement_timeout = '5s'`;
                // Both contenders must take the refreshed anchor's advisory lock;
                // test the lock itself so a scheduler delay cannot prove overlap.
                const probe = await client<
                  { blocked: boolean }[]
                >`SELECT NOT pg_try_advisory_xact_lock(19053, (hashtextextended('decision-citation-stats:' || ${refreshed}::text, 0) & 127)::integer) AS blocked`;
                secondBlocked.resolve(probe.at(0)?.blocked === true);
                await (firstOperation === "refresh"
                  ? competitor(client)
                  : refresh(client));
              });
              tasks.push(secondTask);
              expect(
                await Promise.race([
                  secondBlocked.promise,
                  secondTask.then(() => false),
                ]),
              ).toBe(true);
              releaseFirst.resolve(undefined);
              await Promise.all(tasks);
              const comparison = await compareProjection(observer, ids);
              expect(comparison.actual).toEqual(comparison.expected);
            } finally {
              releaseFirst.resolve(undefined);
              await Promise.allSettled(tasks);
              await observer`DELETE FROM case_law_decisions WHERE source_id = ${source.id}::uuid`;
              await observer`DELETE FROM case_law_sources WHERE id = ${source.id}::uuid`;
            }
          });
        }, 15_000);
      }
    }

    test.each(["citing", "cited"] as const)(
      "deleting the %s endpoint locks far rows before stripes used by refresh",
      async (deletedEndpoint) => {
        if (!databaseUrl) {
          return;
        }
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { sql: observer, db } = openClient();
          const source = caseLawSourceRow({
            adapterKey: `citation-delete-refresh-${Bun.randomUUIDv7()}`,
          });
          const ids = [
            createSafeId<"caseLawDecision">(),
            createSafeId<"caseLawDecision">(),
          ];
          const far = member(ids, 0);
          const deleted = member(ids, 1);
          try {
            await db.insert(caseLawSources).values(source);
            for (const id of ids) {
              await db.insert(caseLawDecisions).values({
                id,
                sourceId: source.id,
                country: "CZE",
                court: "Court",
                language: "cs",
                caseNumber: id,
                decisionDate: "2020-01-01",
                metadata: {},
              });
              await observer`SELECT refresh_decision_citation_stats(${id}::uuid)`;
            }
            await insertEdge(observer, {
              citing: deletedEndpoint === "citing" ? deleted : far,
              cited: deletedEndpoint === "cited" ? deleted : far,
            });
            await withInterleaving({
              databaseUrl,
              a: {
                steps: [
                  {
                    name: "lock-far-row",
                    run: (tx) =>
                      tx.execute(
                        sql`SELECT id FROM case_law_decisions WHERE id = ${far}::uuid FOR NO KEY UPDATE`,
                      ),
                  },
                  {
                    name: "refresh-far",
                    run: (tx) =>
                      tx.execute(
                        sql`SELECT refresh_decision_citation_stats(${far}::uuid)`,
                      ),
                  },
                ],
              },
              b: {
                steps: [
                  {
                    name: "delete-decision",
                    run: (tx) =>
                      tx.execute(
                        sql`DELETE FROM case_law_decisions WHERE id = ${deleted}::uuid`,
                      ),
                  },
                ],
              },
              // Deletion must block before owning the far endpoint's stripe;
              // the row owner can then refresh and commit without a retry.
              schedules: [
                [
                  "a.lock-far-row",
                  "b.delete-decision",
                  "a.refresh-far",
                  "a.commit",
                  "b.commit",
                ],
              ],
              reset: async () => {},
              readState: async () => compareProjection(observer, ids),
              invariant: async ({ outcomes, blocked, state }) => {
                expect(blocked).toContain("b.delete-decision");
                expect(outcomes.a.status).toBe("committed");
                expect(outcomes.b.status).toBe("committed");
                expect(state.actual).toEqual(state.expected);
                const remaining =
                  await observer`SELECT id FROM case_law_decisions WHERE id = ${deleted}::uuid`;
                expect(remaining).toHaveLength(0);
              },
              timeoutMs: 10_000,
            });
          } finally {
            await observer`DELETE FROM case_law_decisions WHERE source_id = ${source.id}::uuid`;
            await observer`DELETE FROM case_law_sources WHERE id = ${source.id}::uuid`;
          }
        });
      },
      20_000,
    );

    test("a refresh passes the row a publisher holds, and the publication waits for its stripe", async () => {
      if (!databaseUrl) {
        return;
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: observer, db } = openClient();
        const source = caseLawSourceRow({
          adapterKey: `citation-mixed-batch-${Bun.randomUUIDv7()}`,
        });
        const published = createSafeId<"caseLawDecision">();
        const listingOnly = createSafeId<"caseLawDecision">();
        const ids = [published, listingOnly];
        try {
          await db.insert(caseLawSources).values(source);
          for (const id of ids) {
            await db.insert(caseLawDecisions).values({
              id,
              sourceId: source.id,
              country: "CZE",
              court: "Court",
              language: "cs",
              caseNumber: id,
              decisionDate: "2020-01-01",
              metadata:
                id === listingOnly
                  ? { _stellaPartialObservation: { isListingOnly: true } }
                  : {},
            });
            await observer`SELECT refresh_decision_citation_stats(${id}::uuid)`;
          }
          await insertEdge(observer, {
            citing: published,
            cited: listingOnly,
          });
          await withInterleaving({
            databaseUrl,
            a: {
              steps: [
                {
                  name: "refresh",
                  run: async (tx) =>
                    await refreshDecisionCitationStats({
                      tx,
                      decisionId: listingOnly,
                    }),
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "lock-listing-only-row",
                  run: (tx) =>
                    tx.execute(
                      sql`SELECT id FROM case_law_decisions WHERE id = ${listingOnly}::uuid FOR NO KEY UPDATE`,
                    ),
                },
                {
                  name: "publish-listing-only",
                  run: (tx) =>
                    tx.execute(
                      sql`UPDATE case_law_decisions SET metadata = '{}'::jsonb WHERE id = ${listingOnly}::uuid`,
                    ),
                },
              ],
            },
            // The refresh shares the row with the publisher instead of
            // waiting for it, as it recounts one decision and takes no other
            // lock a publisher may hold. The publication then waits for the
            // stripe, so it counts on top of a finished recount.
            schedules: [
              [
                "b.lock-listing-only-row",
                "a.refresh",
                "b.publish-listing-only",
                "a.commit",
                "b.commit",
              ],
            ],
            reset: async () => {},
            readState: async () => compareProjection(observer, ids),
            invariant: ({ outcomes, blocked, state }) => {
              expect(blocked).toEqual(["b.publish-listing-only"]);
              expect(outcomes.a.status).toBe("committed");
              expect(outcomes.b.status).toBe("committed");
              expect(state.actual).toEqual(state.expected);
            },
            timeoutMs: 10_000,
          });
        } finally {
          await observer`DELETE FROM case_law_decisions WHERE source_id = ${source.id}::uuid`;
          await observer`DELETE FROM case_law_sources WHERE id = ${source.id}::uuid`;
        }
      });
    }, 20_000);

    test("decision deletion and an edge tuple writer recover from a deadlock without projection drift", async () => {
      if (!databaseUrl) {
        return;
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: observer, db } = openClient();
        const source = caseLawSourceRow({
          adapterKey: `citation-delete-overlap-${Bun.randomUUIDv7()}`,
        });
        const ids = [
          createSafeId<"caseLawDecision">(),
          createSafeId<"caseLawDecision">(),
        ];
        const citing = member(ids, 0);
        const cited = member(ids, 1);
        const edge = Bun.randomUUIDv7();
        try {
          await db.insert(caseLawSources).values(source);
          for (const id of ids) {
            await db.insert(caseLawDecisions).values({
              id,
              sourceId: source.id,
              country: "CZE",
              court: "Court",
              language: "cs",
              caseNumber: id,
              decisionDate: "2020-01-01",
              metadata: {},
            });
            await observer`SELECT refresh_decision_citation_stats(${id}::uuid)`;
          }
          await insertEdge(observer, { citing, cited, id: edge });
          await withInterleaving({
            databaseUrl,
            a: {
              steps: [
                {
                  name: "lock-edge",
                  run: (tx) =>
                    tx.execute(
                      sql`SELECT id FROM case_law_citations WHERE id = ${edge}::uuid FOR UPDATE`,
                    ),
                },
                {
                  name: "delete-edge",
                  run: (tx) =>
                    tx.execute(
                      sql`DELETE FROM case_law_citations WHERE id = ${edge}::uuid`,
                    ),
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "lock-decision",
                  run: (tx) =>
                    tx.execute(
                      sql`SELECT id FROM case_law_decisions WHERE id = ${cited}::uuid FOR UPDATE`,
                    ),
                },
                {
                  name: "delete-decision",
                  run: (tx) =>
                    tx.execute(
                      sql`DELETE FROM case_law_decisions WHERE id = ${cited}::uuid`,
                    ),
                },
              ],
            },
            schedules: [
              [
                "a.lock-edge",
                "b.lock-decision",
                "a.delete-edge",
                "b.delete-decision",
                "a.commit",
                "b.commit",
              ],
            ],
            reset: async () => {},
            readState: async () => compareProjection(observer, ids),
            invariant: async ({ outcomes, state }) => {
              expect(
                Object.values(outcomes)
                  .map(({ status }) => status)
                  .toSorted(),
              ).toEqual(["committed", "deadlock"]);
              expect(state.actual).toEqual(state.expected);
              // PostgreSQL aborts a complete participant transaction. Retry its
              // operation once the survivor commits, as a transactional caller must.
              if (outcomes.a.status === "deadlock") {
                await observer`DELETE FROM case_law_citations WHERE id = ${edge}::uuid`;
              } else {
                await observer`DELETE FROM case_law_decisions WHERE id = ${cited}::uuid`;
              }
              const afterRetry = await compareProjection(observer, ids);
              expect(afterRetry.actual).toEqual(afterRetry.expected);
            },
            timeoutMs: 10_000,
          });
        } finally {
          await observer`DELETE FROM case_law_decisions WHERE source_id = ${source.id}::uuid`;
          await observer`DELETE FROM case_law_sources WHERE id = ${source.id}::uuid`;
        }
      });
    }, 20_000);

    test.each(LOCK_CROSSINGS)(
      "$name commits both transactions and keeps the full recount",
      async ({ arrange }) => {
        if (!databaseUrl) {
          return;
        }
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { sql: observer, db } = openClient();
          const source = caseLawSourceRow({
            adapterKey: `citation-lock-crossing-${Bun.randomUUIDv7()}`,
          });
          try {
            await db.insert(caseLawSources).values(source);
            const ids = await crossingDecisionIds(observer);
            await db.insert(caseLawDecisions).values(
              Object.values(ids).map((id) => ({
                id,
                sourceId: source.id,
                country: "CZE" as const,
                court: "Court",
                language: "cs",
                caseNumber: id,
                decisionDate: "2020-01-01",
                metadata: {},
              })),
            );
            for (const decisionId of Object.values(ids)) {
              // db-await-in-loop: one decision per refresh, four in all
              await refreshDecisionCitationStats({ tx: db, decisionId });
            }
            const { edges, a, b, schedule, authorityCounts } = arrange(ids);
            for (const edge of edges) {
              // db-await-in-loop: the statement under test meets the edges in this order
              await insertEdge(observer, edge);
            }
            await withInterleaving({
              databaseUrl,
              a: { steps: a },
              b: { steps: b },
              schedules: [schedule],
              reset: async () => {},
              readState: async () =>
                compareProjection(observer, Object.values(ids)),
              invariant: ({ outcomes, state }) => {
                expect({
                  a: outcomes.a.status,
                  b: outcomes.b.status,
                }).toEqual({ a: "committed", b: "committed" });
                expect(state.actual).toEqual(state.expected);
              },
              timeoutMs: 10_000,
            });
            if (authorityCounts) {
              const { low, middle, high } = await storedCounts(db, ids);
              expect({ low, middle, high }).toEqual(authorityCounts);
            }
          } finally {
            await db
              .delete(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, source.id));
            await db
              .delete(caseLawSources)
              .where(eq(caseLawSources.id, source.id));
          }
        });
      },
      20_000, // timeout: a crossing is found only after the server's deadlock timeout
    );

    test("an authority batch counts a citation another session commits before it locks", async () => {
      if (!databaseUrl) {
        return;
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: writer, db } = openClient();
        const { db: sweeper } = openClient();
        const source = caseLawSourceRow({
          adapterKey: `citation-authority-race-${Bun.randomUUIDv7()}`,
        });
        try {
          await db.insert(caseLawSources).values(source);
          const ids = await crossingDecisionIds(writer);
          await db.insert(caseLawDecisions).values(
            Object.values(ids).map((id) => ({
              id,
              sourceId: source.id,
              country: "CZE" as const,
              court: "Court",
              language: "cs",
              caseNumber: id,
              decisionDate: "2020-01-01",
              metadata: {},
            })),
          );
          for (const edge of citedInACircle(ids)) {
            // db-await-in-loop: three edges
            await insertEdge(writer, edge);
          }
          let arrivals = 0;
          const batch = await sweeper.transaction(
            async (tx) =>
              await sweepBatch(
                {
                  execute: async (statement) => {
                    const result = await tx.execute(statement);
                    const { sql: text } = new PgDialect().sqlToQuery(statement);
                    if (text.includes("AS moved")) {
                      arrivals += 1;
                      await insertEdge(writer, {
                        citing: ids.high,
                        cited: ids.low,
                      });
                    }
                    return result;
                  },
                },
                ids,
              ),
          );
          expect(arrivals).toBe(1);
          expect(batch).toMatchObject({ written: 3, skipped: [] });
          expect(await storedCounts(db, ids)).toEqual({
            low: 2,
            middle: 1,
            twin: 0,
            high: 1,
          });
        } finally {
          await db
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, source.id));
          await db
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, source.id));
        }
      });
    });

    test("visibility changes preserve exact projections across 2049 distinct citing decisions", async () => {
      if (!databaseUrl) {
        return;
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: client } = openClient();
        const source = caseLawSourceRow({
          adapterKey: `citation-fan-in-${Bun.randomUUIDv7()}`,
        });
        const target = createSafeId<"caseLawDecision">();
        const citingIds = Array.from({ length: 2049 }, () =>
          createSafeId<"caseLawDecision">(),
        );
        const allIds = [target, ...citingIds];
        try {
          await client.begin(async (tx) => {
            await tx`SET LOCAL statement_timeout = '30s'`;
            await createDatabase({ client: tx })
              .insert(caseLawSources)
              .values(source);
            await tx`INSERT INTO case_law_decisions (id, source_id, country, court, language, case_number, decision_date, metadata)
            SELECT id, ${source.id}::uuid, 'CZE', 'Court', 'cs', 'fan-in-' || id::text, '2020-01-01'::date, '{}'::jsonb
            FROM unnest(${tx.array(allIds, "TEXT")}::uuid[]) AS fixture(id)`;
            await tx`SELECT refresh_decision_citation_stats(id) FROM case_law_decisions WHERE id = ANY(${tx.array(allIds, "TEXT")}::uuid[])`;
            await tx`INSERT INTO case_law_citations (id, citing_decision_id, cited_decision_id, citation_text, kind)
            SELECT gen_random_uuid(), id, ${target}::uuid, 'fan-in-' || id::text, 'precedent'
            FROM case_law_decisions WHERE id = ANY(${tx.array(citingIds, "TEXT")}::uuid[])`;
            const initial = await compareProjection(tx, allIds);
            expect(initial.actual).toEqual(initial.expected);
          });
          for (const visibility of ["listing", "published"] as const) {
            await client.begin(async (tx) => {
              await tx`SET LOCAL lock_timeout = '2s'`;
              await tx`SET LOCAL statement_timeout = '30s'`;
              const before = await tx<
                { count: number }[]
              >`SELECT count(*)::integer AS count FROM pg_locks
                WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND classid = 19053`;
              expect(before.at(0)?.count).toBe(0);
              const started = performance.now();
              await tx`UPDATE case_law_decisions SET metadata = ${JSON.stringify(visibility === "listing" ? { _stellaPartialObservation: { isListingOnly: true } } : {})}::text::jsonb WHERE id = ${target}::uuid`;
              const durationMs = performance.now() - started;
              const locks = await tx<
                { count: number }[]
              >`SELECT count(*)::integer AS count FROM pg_locks
                WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND classid = 19053`;
              const advisoryLockCount =
                locks.at(0)?.count ??
                panic("Advisory lock census returned no row");
              expect(advisoryLockCount).toBeGreaterThan(0);
              expect(advisoryLockCount).toBeLessThanOrEqual(128);
              console.info(
                JSON.stringify({
                  event: "citation-stats-fan-in-visibility",
                  fanIn: citingIds.length,
                  visibility,
                  durationMs,
                  advisoryLockCount,
                }),
              );
              const comparison = await compareProjection(tx, allIds);
              expect(comparison.actual).toEqual(comparison.expected);
            });
          }
        } finally {
          await client`DELETE FROM case_law_decisions WHERE source_id = ${source.id}::uuid`;
          await client`DELETE FROM case_law_sources WHERE id = ${source.id}::uuid`;
        }
      });
    }, 60_000);

    const mutations = [
      {
        trigger: "case_law_citation_stats_edge_insert",
        table: "case_law_citations",
        operation: "insert",
      },
      {
        trigger: "case_law_citation_stats_edge_delete",
        table: "case_law_citations",
        operation: "delete",
      },
      {
        trigger: "case_law_citation_stats_edge_update",
        table: "case_law_citations",
        operation: "update",
      },
      {
        trigger: "case_law_citation_stats_decision_update",
        table: "case_law_decisions",
        operation: "decision-update",
      },
      {
        trigger: "case_law_citation_stats_decision_delete",
        table: "case_law_decisions",
        operation: "decision-delete",
      },
    ] as const;
    for (const mutation of mutations) {
      test(`full recount detects removal of ${mutation.trigger}`, async () => {
        await withFixture(async ({ client, ids }) => {
          const edge = await insertEdge(client, {
            citing: member(ids, 0),
            cited: member(ids, 1),
          });
          const before = await compareProjection(client, ids);
          expect(before.actual).toEqual(before.expected);
          await client.unsafe(
            `DROP TRIGGER ${mutation.trigger} ON ${mutation.table}`,
          );
          switch (mutation.operation) {
            case "insert":
              await insertEdge(client, {
                citing: member(ids, 2),
                cited: member(ids, 1),
              });
              break;
            case "delete":
              await client`DELETE FROM case_law_citations WHERE id = ${edge}::uuid`;
              break;
            case "update":
              await client`UPDATE case_law_citations SET polarity = 'negative' WHERE id = ${edge}::uuid`;
              break;
            case "decision-update":
              await client`UPDATE case_law_decisions SET decision_date = '2025-01-01' WHERE id = ${member(ids, 0)}::uuid`;
              break;
            case "decision-delete":
              await client`DELETE FROM case_law_decisions WHERE id = ${member(ids, 0)}::uuid`;
              break;
          }
          const after = await compareProjection(client, ids);
          expect(after.actual).not.toEqual(after.expected);
        });
      }, 15_000);
    }
  });
}
