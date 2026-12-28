import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, ne, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { chunk } from "@stll/concurrency/chunk";

import {
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { coalescedGraphCitationReachFor } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { enqueueCitationKeyReopens } from "@/api/lib/case-law/citation-key-reopen";
import {
  claimNextKeyReopen,
  drainKeyReopenPage,
  HOLDER_SEEK_SIZE,
  keyReopenQuery,
} from "@/api/lib/case-law/citation-key-reopen-drain";
import { BEFORE_FIRST_CITATION } from "@/api/lib/case-law/citation-page-read";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { hostReopenPageSql } from "@/api/lib/case-law/citation-resolution-transitions";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readInIndexOrder } from "@/api/lib/db/index-order-read";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { isTimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { isRecord } from "@/api/lib/type-guards";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const databaseUrl = () =>
  process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
const TEST_WAIT_MS = 10_000;
const PLAN_TEST_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 8;
const HOT_ROWS = 128;
// One holder draws a sixteenth of all citations, every one of them among the
// oldest, so a page that leaves its range has the rest of the corpus to read.
const CORPUS_ROWS = HOT_ROWS * 8;
// Each row binds seven values, and one statement binds at most 65,535.
const CITATION_INSERT_ROWS = 4096;

const CITATION_PAGE_INDEXES = new Set([
  "case_law_citations_cited_page_idx",
  "case_law_citations_reopenable_match_key_page_idx",
]);

const plansOf = (value: unknown): Record<string, unknown>[] => {
  if (!isRecord(value)) {
    return panic("Malformed PostgreSQL plan");
  }
  const children = value["Plans"];
  return [value, ...(Array.isArray(children) ? children.flatMap(plansOf) : [])];
};

const assertSeekPlan = (result: unknown, index: string, deep: boolean) => {
  const row = executedRows(result).at(0);
  const plan = isRecord(row) ? row["QUERY PLAN"] : undefined;
  const document = Array.isArray(plan) ? plan.at(0) : undefined;
  const nodes = isRecord(document)
    ? plansOf(document["Plan"])
    : panic("Missing PostgreSQL EXPLAIN document");
  expect(nodes.map((node) => node["Node Type"])).not.toContain("Seq Scan");
  // Only the bounded union or the materialized citation page may be sorted.
  for (const node of nodes) {
    if (
      node["Node Type"] === "Sort" ||
      node["Node Type"] === "Incremental Sort"
    ) {
      const inputs = plansOf(node);
      expect(
        inputs.some(
          (input) =>
            input["Node Type"] === "Limit" || input["CTE Name"] === "page",
        ),
      ).toBe(true);
      if (typeof node["Actual Rows"] === "number") {
        expect(node["Actual Rows"]).toBeLessThanOrEqual(HOLDER_SEEK_SIZE * 3);
      }
    }
  }
  const seeks = nodes.filter((node) => node["Index Name"] === index);
  expect(seeks.length).toBeGreaterThan(0);
  if (deep) {
    expect(
      seeks.some((seek) => /\bid\b.*>/u.test(String(seek["Index Cond"]))),
    ).toBe(true);
  }
  for (const seek of seeks) {
    expect(typeof seek["Index Cond"]).toBe("string");
    if (CITATION_PAGE_INDEXES.has(index)) {
      // The range orders the page by itself. An equality on the value would
      // leave the order to the planner's estimate of the primary key.
      expect(seek["Index Cond"]).toMatch(/ROW\(.+, id\) > ROW\(/u);
      expect(seek["Filter"]).toBeUndefined();
    }
    const visited = seek["Actual Rows"];
    if (typeof visited === "number") {
      expect(visited).toBeLessThanOrEqual(
        index === "case_law_decisions_citation_match_key_all_idx"
          ? HOLDER_SEEK_SIZE
          : PAGE_SIZE,
      );
      expect(seek["Rows Removed by Filter"] ?? 0).toBe(0);
      expect(
        Number(seek["Shared Hit Blocks"] ?? 0) +
          Number(seek["Shared Read Blocks"] ?? 0),
      ).toBeLessThan(64);
    }
  }
};

describe.skipIf(!enabled)("citation key reopen drain (postgres)", () => {
  test("a competing claimant skips the reserved scan while a widening enqueue reaches behind its cursor", async () => {
    await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
      const options = { connection: { statement_timeout: TEST_WAIT_MS } };
      const { db: worker } = openClient(options);
      const { db: peer } = openClient(options);
      const { db: writer } = openClient(options);
      const source = caseLawSourceRow({
        adapterKey: `key-reopen-${Bun.randomUUIDv7()}`,
      });
      const key = `${source.id}/20`;
      const citer = createSafeId<"caseLawDecision">();
      const citation = createSafeId<"caseLawCitation">();
      const enqueue = async (decisionDate: string) =>
        await runCitationGraphTransaction(
          writer.transaction.bind(writer),
          async (tx) =>
            asIngestionRole(tx, async () =>
              enqueueCitationKeyReopens(tx, [
                {
                  decisionId: createSafeId<"caseLawDecision">(),
                  citationKey: key,
                  jurisdiction: "CZE",
                  decisionDate,
                },
              ]),
            ),
        );
      const claim = async (db: GatedTestDb) =>
        await db.transaction(claimNextKeyReopen);
      const runPage = async (
        reservation: NonNullable<Awaited<ReturnType<typeof claim>>>,
      ) =>
        await worker.transaction(async (tx) =>
          drainKeyReopenPage(tx, reservation, { size: 1 }),
        );
      // A claim takes the oldest entry of the whole queue, and the files that
      // ran before this one in the worker's database may have left some.
      await writer.transaction(async (tx) =>
        asIngestionRole(tx, async () => {
          await tx
            .delete(caseLawCitationKeyReopens)
            .where(ne(caseLawCitationKeyReopens.matchKey, key));
        }),
      );
      try {
        await writer.insert(caseLawSources).values(source);
        await writer.insert(caseLawDecisions).values({
          id: citer,
          sourceId: source.id,
          caseNumber: "28 Cdo 6/2020",
          country: "CZE",
          language: "cs",
          court: "Nejvyšší soud",
          decisionDate: "2020-06-01",
        });
        await writer.insert(caseLawCitations).values({
          id: citation,
          citingDecisionId: citer,
          citationText: "31 Cdo 7/2020",
          citationKey: citationFixtureKeyOf(key),
          resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
        });
        await enqueue("2021-01-01");
        const first = (await claim(worker)) ?? expect.unreachable();
        expect(await runPage(first)).toMatchObject({
          type: "paged",
          reopened: 0,
          drained: false,
        });

        const reserved = Promise.withResolvers<typeof first>();
        const release = Promise.withResolvers<undefined>();
        const held = worker.transaction(async (tx) => {
          const next = (await claimNextKeyReopen(tx)) ?? expect.unreachable();
          reserved.resolve(next);
          await release.promise;
          return next;
        });
        const active = Promise.race([reserved.promise, held]);
        try {
          expect((await active).id).toBe(first.id);
          await enqueue("2020-01-01");
          expect(await claim(peer)).toBeNull();
        } finally {
          release.resolve(undefined);
          await held;
        }

        expect(await runPage(await active)).toMatchObject({
          type: "paged",
          reopened: 0,
          drained: true,
        });
        const successor = (await claim(peer)) ?? expect.unreachable();
        expect(successor.id).not.toBe(first.id);
        expect(await runPage(successor)).toMatchObject({
          type: "paged",
          citationIds: [citation],
        });
      } finally {
        await writer.transaction(async (tx) =>
          asIngestionRole(tx, async () => {
            await tx
              .delete(caseLawCitationKeyReopens)
              .where(eq(caseLawCitationKeyReopens.matchKey, key));
          }),
        );
        await writer
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.id, citer));
        await writer
          .delete(caseLawSources)
          .where(eq(caseLawSources.id, source.id));
      }
    });
  });

  // timeout: seed a skewed fixture and measure first and deep seeks under both plan modes.
  test(
    "holder, contest, host and revive seeks use bounded index ranges on a skewed corpus",
    async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({
          connection: { statement_timeout: TEST_WAIT_MS },
        });
        await withQueryPerfRollback(db, async (tx) => {
          const source = caseLawSourceRow({
            adapterKey: `key-reopen-plan-${Bun.randomUUIDv7()}`,
          });
          const key = `${source.id}/20`;
          const idRoot = source.id.replaceAll("-", "").slice(0, 24);
          const indexedId = (ordinal: number) =>
            `${idRoot}${ordinal.toString(16).padStart(8, "0")}`;
          const holder = createSafeId<"caseLawDecision">();
          await tx.insert(caseLawSources).values(source);
          await tx.execute(sql`
          INSERT INTO case_law_decisions (id, source_id, case_number, citation_key, country, court, language, decision_date)
          SELECT (${idRoot} || lpad(to_hex(n), 8, '0'))::uuid, ${source.id}, '31 Cdo 7/2020',
                 CASE WHEN n <= ${HOT_ROWS} THEN ${key} ELSE ${key} || n END,
                 'CZE', 'Nejvyšší soud', 'cs', DATE '2020-06-01'
          FROM generate_series(1, ${CORPUS_ROWS}) n
          UNION ALL
          SELECT ${holder}::uuid, ${source.id}::uuid, '29 Cdo 6/2020', '29cdo/6/2020',
                 'CZE', 'Nejvyšší soud', 'cs', DATE '2020-01-01'
        `);
          const ordinals = Array.from(
            { length: CORPUS_ROWS },
            (_, index) => index + 1,
          );
          const citations = [
            ...ordinals.map((ordinal) => ({
              id: toSafeId<"caseLawCitation">(indexedId(ordinal)),
              citingDecisionId: toSafeId<"caseLawDecision">(indexedId(ordinal)),
              citedDecisionId:
                ordinal <= HOT_ROWS
                  ? holder
                  : toSafeId<"caseLawDecision">(indexedId(ordinal)),
              citationText: "29 Cdo 6/2020",
              citationKey: citationFixtureKeyOf(
                ordinal <= HOT_ROWS ? key : `${key}${ordinal}`,
              ),
              // Half of the holder's links wait for the walk: a page that
              // filtered on the status would read past them.
              resolutionStatus:
                ordinal <= HOT_ROWS && ordinal % 2 === 0
                  ? CITATION_RESOLUTION_STATUS.PENDING
                  : CITATION_RESOLUTION_STATUS.RESOLVED,
            })),
            ...ordinals.map((ordinal) => ({
              id: toSafeId<"caseLawCitation">(indexedId(CORPUS_ROWS + ordinal)),
              citingDecisionId: toSafeId<"caseLawDecision">(indexedId(ordinal)),
              citedDecisionId: null,
              citationText: "31 Cdo 7/2020",
              citationKey: citationFixtureKeyOf(
                ordinal <= HOT_ROWS ? key : `${key}${ordinal}`,
              ),
              resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
            })),
          ];
          for (const batch of chunk(citations, CITATION_INSERT_ROWS)) {
            // db-await-in-loop: the bind limit bounds each fixture insert.
            await tx.insert(caseLawCitations).values(batch);
          }
          await tx.execute(sql`ANALYZE case_law_citations`);
          await tx.execute(sql`ANALYZE case_law_decisions`);
          const measure = async (query: SQL, index: string, deep: boolean) => {
            assertSeekPlan(
              await tx.execute(
                sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
              ),
              index,
              deep,
            );
            const rendered = new PgDialect().sqlToQuery(query);
            assertSeekPlan(
              await tx.execute(
                sql.raw(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${rendered.sql}`),
              ),
              index,
              deep,
            );
          };
          // The last position is the key's own last row, with the rest of the
          // corpus still after it: a plan that walks on would read all of it.
          for (const cursor of [null, HOT_ROWS / 2, HOT_ROWS]) {
            // db-await-in-loop: first, interior and exhausted plans for each seek.
            const decisionDate = "2020-06-01";
            const reach =
              coalescedGraphCitationReachFor({
                jurisdiction: "CZE",
                earliestKnownDate: decisionDate,
              }) ?? expect.unreachable();
            const matchKey = key;
            const instant: string = "2026-12-12 12:00:00+00";
            const activatedAt = isTimestampCasToken(instant)
              ? instant
              : expect.unreachable();
            const measurePage = async (query: SQL, index: string) =>
              await readInIndexOrder(
                tx,
                async () => await measure(query, index, cursor !== null),
              );
            await measure(
              keyReopenQuery({
                type: "holders",
                scan: {
                  matchKey,
                  holderId: cursor === null ? null : indexedId(cursor),
                  holderCountry: cursor === null ? null : "CZE",
                  holderDate: cursor === null ? null : decisionDate,
                  soleHolderId: null,
                },
              }),
              "case_law_decisions_citation_match_key_all_idx",
              cursor !== null,
            );
            await measurePage(
              keyReopenQuery({
                type: "citations",
                targetId: holder,
                reach,
                size: PAGE_SIZE,
                scan: {
                  matchKey,
                  decisionDate,
                  earliestKnownDate: decisionDate,
                  activatedAt,
                  cursorCitationId: cursor === null ? null : indexedId(cursor),
                },
              }),
              "case_law_citations_cited_page_idx",
            );
            // The host drain pages the same index from the host's own cursor.
            await measurePage(
              hostReopenPageSql({
                host: holder,
                cursor: toSafeId<"caseLawCitation">(
                  cursor === null ? BEFORE_FIRST_CITATION : indexedId(cursor),
                ),
                size: PAGE_SIZE,
              }),
              "case_law_citations_cited_page_idx",
            );
            await measurePage(
              keyReopenQuery({
                type: "citations",
                targetId: null,
                reach,
                size: PAGE_SIZE,
                scan: {
                  matchKey,
                  decisionDate,
                  earliestKnownDate: decisionDate,
                  activatedAt,
                  cursorCitationId:
                    cursor === null ? null : indexedId(CORPUS_ROWS + cursor),
                },
              }),
              "case_law_citations_reopenable_match_key_page_idx",
            );
          }
        });
      });
    },
    PLAN_TEST_TIMEOUT_MS,
  );
});
