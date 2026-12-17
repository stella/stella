import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { waitFor } from "@stll/test-kit";

import {
  caseLawDecisions,
  caseLawSources,
  caseLawWithdrawalHolds,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockAbsorptionRowsTx } from "@/api/handlers/case-law/ingestion/absorption-row-locks";
import { absorbStandaloneSupplementRow } from "@/api/handlers/case-law/ingestion/supplement-absorption";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  ABSORBED_INTO_METADATA_KEY,
  DECISION_ABSORBED_ROWS_MAX,
  decisionAbsorbedIntoSql,
} from "@/api/lib/case-law/decision-absorption";
import {
  lockCaseLawDecisionRows,
  lockCaseLawDecisionRowsForRemoval,
} from "@/api/lib/db/aggregate-lock";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const FUNCTION = "case_law_decision_absorption_one_hop";

type DecisionId = SafeId<"caseLawDecision">;

/** A decision id whose last digit is its place in the id order. */
const idAt = (place: number): DecisionId =>
  toSafeId<"caseLawDecision">(`0198e331-e578-7000-8000-00000000000${place}`);

/** The row being absorbed, with a row of its own absorbed into it earlier. */
const ROW = idAt(5);
const NAMES_ROW = idAt(3);
/** A row absorbed into the target earlier. */
const NAMES_TARGET = idAt(7);

/** What the other writer does with the rows the absorption takes. */
type OtherWriter = {
  /** The citations it reads its rows from, as citing and cited decision. */
  citations?: readonly (readonly [DecisionId, DecisionId])[];
  lock: (tx: Transaction) => Promise<unknown>;
  write: (tx: Transaction) => Promise<unknown>;
};

const uuids = (ids: readonly DecisionId[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/** An erasure: every row it redacts, taken by the shared lock. */
const erasureOf = (ids: readonly DecisionId[]): OtherWriter => ({
  lock: async (tx) => await lockCaseLawDecisionRows({ tx, decisionIds: ids }),
  write: async (tx) =>
    await tx.execute(
      sql`UPDATE case_law_decisions SET redacted_at = now() WHERE id IN (${uuids(ids)})`,
    ),
});

/**
 * A removal: the removed row and the neighbours that cite it, taken by the
 * shared lock; then the removed row is deleted.
 */
const removalOf = (
  removed: DecisionId,
  neighbours: readonly DecisionId[],
): OtherWriter => ({
  citations: neighbours.map((id) => [id, removed]),
  lock: async (tx) =>
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [removed] }),
  write: async (tx) => {
    await tx.execute(
      sql`DELETE FROM case_law_decisions WHERE id = ${removed}::uuid`,
    );
  },
});

describe.skipIf(!enabled)("two absorptions for the last place", () => {
  /** What a refused absorption must leave as it was. */
  const rowsOf = async (db: GatedTestDb, ids: readonly DecisionId[]) =>
    await db
      .select({
        id: caseLawDecisions.id,
        fulltext: caseLawDecisions.fulltext,
        withdrawnAt: caseLawDecisions.textWithdrawnAt,
        sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        metadata: caseLawDecisions.metadata,
      })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, [...ids]));

  test.each([
    { order: "the decision between them", places: ["a", "target", "b"] },
    { order: "the decision first", places: ["target", "a", "b"] },
    { order: "the decision last", places: ["a", "b", "target"] },
  ] as const)(
    "one takes it and the other is refused untouched, in id order $order",
    async ({ places }) => {
      if (databaseUrl === undefined) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const observer = openClient().db;
        const sourceId = createSafeId<"caseLawSource">();
        const ordered = places
          .map(() => createSafeId<"caseLawDecision">())
          .toSorted(compareCodeUnit);
        const idOf = (name: (typeof places)[number]) =>
          ordered[places.indexOf(name)] ?? panic("every place has an id");
        const target = idOf("target");
        const decision = (id: DecisionId, sourceDocumentId: string) => ({
          id,
          sourceId,
          sourceDocumentId,
          caseNumber: `${sourceDocumentId}/20`,
          court: "Test Court",
          country: "POL",
          language: "pl",
        });
        try {
          await observer.insert(caseLawSources).values({
            id: sourceId,
            adapterKey: `absorption-race-${sourceId}`,
            name: "Absorption race fixture",
          });
          await observer.insert(caseLawDecisions).values([
            { ...decision(target, "target"), fulltext: "Wyrok." },
            { ...decision(idOf("a"), "a"), fulltext: "Uzasadnienie A." },
            { ...decision(idOf("b"), "b"), fulltext: "Uzasadnienie B." },
          ]);
          await observer.insert(caseLawDecisions).values(
            Array.from({ length: DECISION_ABSORBED_ROWS_MAX - 1 }, (_, n) => ({
              ...decision(createSafeId<"caseLawDecision">(), `filled-${n}`),
              metadata: {
                [ABSORBED_INTO_METADATA_KEY]: {
                  decisionId: target,
                  kind: "reasons",
                  sourceDocumentId: `filled-${n}`,
                },
              },
            })),
          );
          const before = await rowsOf(observer, [idOf("a"), idOf("b")]);

          // Past its mark, an absorption waits until the other has ended, or
          // is past its own mark too.
          const marked: string[] = [];
          const bothMarked = Promise.withResolvers<undefined>();
          const ended = {
            a: Promise.withResolvers<undefined>(),
            b: Promise.withResolvers<undefined>(),
          };
          const run = (name: "a" | "b") => {
            const { db, sql: session } = openClient();
            return {
              pid: async () => {
                const [backend] = await session<
                  { pid: number }[]
                >`SELECT pg_backend_pid() AS pid`;
                return backend?.pid ?? panic("a session has a backend");
              },
              absorb: async () => {
                try {
                  return await absorbStandaloneSupplementRow({
                    scopedDb: async (callback) =>
                      await db.transaction(callback),
                    sourceId,
                    kind: "reasons",
                    sourceDocumentId: name,
                    judgmentId: target,
                    observationOrder: 1n,
                    eraseRaw: async () => {
                      marked.push(name);
                      if (marked.length === 2) {
                        bothMarked.resolve(undefined);
                      }
                      await Promise.race([
                        ended[name === "a" ? "b" : "a"].promise,
                        bothMarked.promise,
                      ]);
                      return Result.ok(undefined);
                    },
                  });
                } finally {
                  ended[name].resolve(undefined);
                }
              },
            };
          };
          const a = run("a");
          const b = run("b");
          const pids = [await a.pid(), await b.pid()];
          // Both wait for the decision's row before either can take the place.
          const holder = openClient().db;
          const racing = await holder.transaction(async (tx) => {
            await lockCaseLawDecisionRows({ tx, decisionIds: [target] });
            const started = Promise.all([a.absorb(), b.absorb()]);
            await waitFor(
              async () => {
                const waiting = await observer
                  .select({ pid: sql<number>`pid` })
                  .from(sql`pg_stat_activity`)
                  .where(
                    and(inArray(sql`pid`, pids), sql`wait_event_type = 'Lock'`),
                  );
                return waiting.length === pids.length ? true : undefined;
              },
              { description: "both absorptions to wait for the decision" },
            );
            return { started };
          });
          const [ofA, ofB] = await racing.started;

          expect(marked).toHaveLength(1);
          const aWon = Result.isOk(ofA);
          const [won, refused] = aWon ? [ofA, ofB] : [ofB, ofA];
          const [winner, loser] = aWon
            ? [idOf("a"), idOf("b")]
            : [idOf("b"), idOf("a")];
          expect(won).toEqual(
            Result.ok({ type: "absorbed", decisionId: winner }),
          );
          if (!Result.isError(refused)) {
            expect.unreachable("One place takes one row");
          }
          expect(refused.error).toMatchObject({
            _tag: "DecisionAbsorptionFullError",
            decisionId: loser,
            judgmentId: target,
          });
          expect(await rowsOf(observer, [loser])).toEqual(
            before.filter(({ id }) => id === loser),
          );
          expect(
            await observer
              .select({
                decisionId: caseLawWithdrawalHolds.decisionId,
                state: caseLawWithdrawalHolds.state,
              })
              .from(caseLawWithdrawalHolds)
              .where(eq(caseLawWithdrawalHolds.sourceId, sourceId)),
          ).toEqual([{ decisionId: winner, state: "absorbed" }]);
          expect(
            await observer.$count(
              caseLawDecisions,
              eq(decisionAbsorbedIntoSql(caseLawDecisions.metadata), target),
            ),
          ).toBe(DECISION_ABSORBED_ROWS_MAX);
        } finally {
          await observer
            .delete(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId));
          await observer
            .delete(caseLawSources)
            .where(eq(caseLawSources.id, sourceId));
        }
      });
    },
  );
});

type StoredRow = { id: string; into: string | null; redacted: boolean };

describe.skipIf(!enabled)("the rows an absorption locks", () => {
  /**
   * Every order of an absorption of `ROW` into `target` and another writer,
   * on a table of the columns both read, under the installed one-hop rule.
   */
  const interleave = async (target: DecisionId, other: OtherWriter) => {
    if (databaseUrl === undefined) {
      panic("DATABASE_URL required");
    }
    return await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient().sql;
      const schema = `absorb_locks_${Bun.randomUUIDv7().replaceAll("-", "")}`;
      const table = `${schema}.case_law_decisions`;
      const citations = `${schema}.case_law_citations`;
      const installed = await client.unsafe<{ definition: string }[]>(
        `SELECT pg_get_functiondef('public.${FUNCTION}()'::regprocedure) AS definition
         UNION ALL
         SELECT pg_get_triggerdef(oid) FROM pg_trigger
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND tgfoid = 'public.${FUNCTION}()'::regprocedure`,
      );
      // The function, its insert trigger and its update trigger.
      expect(installed).toHaveLength(3);
      await client.unsafe(`CREATE SCHEMA ${schema}`);
      try {
        await client.unsafe(
          `CREATE TABLE ${table} (id uuid PRIMARY KEY, metadata jsonb, redacted_at timestamptz, language_group_key text)`,
        );
        await client.unsafe(
          `CREATE TABLE ${citations} (citing_decision_id uuid, cited_decision_id uuid)`,
        );
        for (const [citing, cited] of other.citations ?? []) {
          await client.unsafe(
            `INSERT INTO ${citations} VALUES ('${citing}', '${cited}')`,
          );
        }
        for (const { definition } of installed) {
          await client.unsafe(
            definition
              .replaceAll("public.case_law_", () => `${schema}.case_law_`)
              .replaceAll(
                `EXECUTE FUNCTION ${FUNCTION}`,
                () => `EXECUTE FUNCTION ${schema}.${FUNCTION}`,
              ),
          );
        }
        const inSchema =
          (run: (tx: Transaction) => Promise<unknown>) =>
          async (tx: Transaction) => {
            await tx.execute(
              sql`SELECT set_config('search_path', ${schema}, true)`,
            );
            return await run(tx);
          };
        const record = (into: DecisionId) =>
          sql`jsonb_build_object('_stellaAbsorbedInto', jsonb_build_object(
                'kind', 'reasons', 'sourceDocumentId', 'doc', 'decisionId', ${into}::text))`;
        const answers: (DecisionId | null)[] = [];
        const results = await withInterleaving({
          databaseUrl,
          a: {
            steps: [
              {
                name: "lock",
                run: inSchema(async (tx) => {
                  const locked = await runExclusiveCitationGraphTransaction(
                    async <T>(run: (held: Transaction) => Promise<T>) =>
                      await run(tx),
                    async (graphTx) =>
                      await lockAbsorptionRowsTx(graphTx, {
                        rowId: ROW,
                        judgmentId: target,
                      }),
                  );
                  answers.push(locked?.decisionId ?? null);
                }),
              },
              {
                name: "write",
                run: inSchema(async (tx) => {
                  if (answers.at(-1) === null) {
                    return;
                  }
                  // As the absorption writes: the rows naming the row first.
                  await tx.execute(sql`
                    UPDATE case_law_decisions SET metadata = ${record(target)}
                     WHERE metadata -> '_stellaAbsorbedInto' ->> 'decisionId' = ${ROW}::text`);
                  await tx.execute(sql`
                    UPDATE case_law_decisions SET metadata = ${record(target)}
                     WHERE id = ${ROW}::uuid`);
                  // Deciding the row's citations again writes its neighbours.
                  await tx.execute(sql`
                    UPDATE case_law_decisions SET redacted_at = redacted_at
                     WHERE id IN (
                       SELECT citing_decision_id FROM case_law_citations
                        WHERE cited_decision_id = ${ROW}::uuid)`);
                }),
              },
            ],
          },
          b: {
            steps: [
              { name: "lock", run: inSchema(other.lock) },
              { name: "write", run: inSchema(other.write) },
            ],
          },
          reset: async () => {
            await client.unsafe(`TRUNCATE ${table}`);
            await client.unsafe(
              `INSERT INTO ${table} (id) VALUES ('${ROW}'), ('${target}')`,
            );
            for (const [id, into] of [
              [NAMES_ROW, ROW],
              [NAMES_TARGET, target],
            ] as const) {
              await client.unsafe(
                `INSERT INTO ${table} (id, metadata) VALUES ('${id}', jsonb_build_object(
                   '_stellaAbsorbedInto', jsonb_build_object(
                     'kind', 'reasons', 'sourceDocumentId', 'doc', 'decisionId', '${into}')))`,
              );
            }
            await client.unsafe(
              `INSERT INTO ${table} (id) SELECT DISTINCT citing_decision_id FROM ${citations} ON CONFLICT DO NOTHING`,
            );
          },
          readState: async () => ({
            answer: answers.at(-1) ?? null,
            rows: [
              ...(await client.unsafe<StoredRow[]>(
                `SELECT id::text AS id,
                        metadata -> '_stellaAbsorbedInto' ->> 'decisionId' AS into,
                        redacted_at IS NOT NULL AS redacted
                   FROM ${table} ORDER BY id`,
              )),
            ],
          }),
          invariant: ({ blocked, outcomes }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            // Only a lock waits: every row a write touches is held by then.
            expect(blocked.filter((token) => !token.endsWith(".lock"))).toEqual(
              [],
            );
          },
        });
        // Two locks, two writes, two commits: every order, and those where
        // the second lock runs while the first is held do wait.
        expect(results).toHaveLength(20);
        expect(
          results.filter(({ blocked }) => blocked.length > 0).length,
        ).toBeGreaterThan(0);
        return results;
      } finally {
        await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      }
    });
  };

  const TARGETS = [
    { place: "before", target: idAt(1) },
    { place: "after", target: idAt(9) },
  ] as const;

  test.each(TARGETS)(
    "against an erasure, the target $place the row",
    async ({ target }) => {
      const ids = [target, ROW, NAMES_ROW, NAMES_TARGET];
      const results = await interleave(target, erasureOf(ids));
      for (const { state } of results) {
        expect(state.answer).toBe(target);
        expect(state.rows).toEqual(
          ids
            .map((id) => ({
              id: String(id),
              into: id === target ? null : String(target),
              redacted: true,
            }))
            .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
        );
      }
    },
  );

  test.each([
    { place: "before", citing: idAt(2) },
    { place: "after", citing: idAt(8) },
  ] as const)(
    "against an erasure of the row and a decision that cites it, the citing one $place the row",
    async ({ citing }) => {
      const target = idAt(9);
      const results = await interleave(target, {
        ...erasureOf([citing, ROW]),
        citations: [[citing, ROW]],
      });
      for (const { state } of results) {
        expect(state.answer).toBe(target);
        expect(
          state.rows
            .filter(({ redacted }) => redacted)
            .map(({ id }) => id)
            .toSorted(compareCodeUnit),
        ).toEqual([citing, ROW].map(String).toSorted(compareCodeUnit));
        expect(state.rows.find(({ id }) => id === ROW)?.into).toBe(target);
      }
    },
  );

  test.each(TARGETS)(
    "against the removal of the target, the target $place the row",
    async ({ target }) => {
      const results = await interleave(
        target,
        removalOf(target, [ROW, NAMES_ROW, NAMES_TARGET]),
      );
      for (const { state } of results) {
        expect(state.rows.map(({ id }) => id)).not.toContain(String(target));
        // Removed first, the absorption finds no decision and writes nothing.
        expect(state.rows.find(({ id }) => id === ROW)?.into).toBe(
          state.answer,
        );
        expect(state.rows.find(({ id }) => id === NAMES_ROW)?.into).toBe(
          state.answer ?? ROW,
        );
      }
      expect(new Set(results.map(({ state }) => state.answer))).toEqual(
        new Set([target, null]),
      );
    },
  );

  test.each(TARGETS)(
    "against the removal of the row, the target $place the row",
    async ({ target }) => {
      const results = await interleave(
        target,
        removalOf(ROW, [target, NAMES_ROW, NAMES_TARGET]),
      );
      for (const { state } of results) {
        expect(state.answer).toBe(target);
        expect(state.rows).toEqual(
          [target, NAMES_ROW, NAMES_TARGET]
            .map((id) => ({
              id: String(id),
              into: id === target ? null : String(target),
              redacted: false,
            }))
            .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
        );
      }
    },
  );
});
