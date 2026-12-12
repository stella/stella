import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import nodePath from "node:path";

import {
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { resolveCitationsForDecision } from "@/api/lib/case-law/citation-resolution";
import { addUtcDays, toUtcDateString } from "@/api/lib/dates";
import { CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT } from "@/api/lib/decision-date-bounds-sql";
import { isRecord } from "@/api/lib/type-guards";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { createDecisionDateCeilingRepair } from "./decision-date-ceiling-repair";
import { createUngatedTableGateForTests } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const DECISION_DATE_CEILING_REPAIR = createDecisionDateCeilingRepair({
  sleep: async () => {},
  readVerdict: async () => ({
    kind: "normal",
    signals: [
      {
        indicator: "ebs_balance",
        kind: "normal",
        value: 90,
        threshold: 70,
        observedAt: "2026-10-01T12:00:00.000Z",
        reason: "Injected health for repair semantics",
      },
    ],
  }),
});

// PGlite has one session and no health source, so its validation runs ungated.
const repairOn = async (connection: OnlineMigrationConnection) =>
  await DECISION_DATE_CEILING_REPAIR.repair(
    connection,
    createUngatedTableGateForTests(connection),
  );

/**
 * The ceiling migration and its online repair against a table still carrying
 * the previous constraint, the state an upgraded database is in: the
 * migration swaps the CHECK and touches no row, the repair clears the rows the
 * new ceiling refuses and reopens every citation direction they decided, then
 * validates, and a second run of either changes nothing.
 */

const MIGRATION_PATH = nodePath.resolve(
  import.meta.dir,
  "../../drizzle/20260902100000_case_law_decision_date_ceiling/migration.sql",
);

const PREVIOUS_CONSTRAINT = `
  ALTER TABLE "case_law_decisions"
    ADD CONSTRAINT "${CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT}"
    CHECK (
      "decision_date" IS NULL
      OR (
        "decision_date" >= make_date(1800, 1, 1)
        AND "decision_date" < make_date(
          extract(year from (now() AT TIME ZONE 'UTC'))::int + 2, 1, 1)
      )
    )`;

const SHARED_KEY = "cze:os:2-c-2/2026";

const day = (offset: number) => toUtcDateString(addUtcDays(new Date(), offset));

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;

type ConstraintState = { definition: string; isValidated: boolean };

const constraintState = async (
  db: ReturnType<typeof drizzle>,
): Promise<ConstraintState | null> => {
  const result: unknown = await db.execute(sql`
    SELECT pg_get_constraintdef(oid) AS definition, convalidated AS "isValidated"
      FROM pg_constraint
     WHERE conname = ${CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT}
       AND conrelid = 'case_law_decisions'::regclass
  `);
  let rows: unknown[] = [];
  if (Array.isArray(result)) {
    rows = result;
  } else if (isRecord(result) && Array.isArray(result["rows"])) {
    rows = result["rows"];
  }
  const row = rows.at(0);
  if (
    !isRecord(row) ||
    typeof row["definition"] !== "string" ||
    typeof row["isValidated"] !== "boolean"
  ) {
    return null;
  }
  return { definition: row["definition"], isValidated: row["isValidated"] };
};

type ConnectionOptions = {
  /**
   * Throw instead of running the statement; `count` is how many times it has
   * been seen so far and `transaction` lists the statements since the last
   * BEGIN.
   */
  failOn?: (
    statement: string,
    count: number,
    transaction: readonly string[],
  ) => boolean;
};

/** The migrate entrypoint's reserved connection, over the test database. */
const connectionOver = (
  client: PgliteClient,
  { failOn = () => false }: ConnectionOptions = {},
): OnlineMigrationConnection => {
  const seen = new Map<string, number>();
  let transaction: string[] = [];
  return {
    execute: async (query, params = []) => {
      const count = (seen.get(query) ?? 0) + 1;
      seen.set(query, count);
      if (query.startsWith("BEGIN")) {
        transaction = [];
      }
      if (failOn(query, count, transaction)) {
        throw new Error(`connection dropped at ${query}`);
      }
      transaction.push(query);
      await client.query(query, [...params]);
    },
    query: async (query, params = []) => {
      transaction.push(query);
      return (await client.query(query, [...params])).rows;
    },
    release: () => {},
  };
};

const migrationStatements = async (): Promise<string[]> =>
  (await Bun.file(MIGRATION_PATH).text())
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

const applyMigration = async (db: ReturnType<typeof drizzle>) => {
  for (const statement of await migrationStatements()) {
    await db.execute(sql.raw(statement));
  }
};

const installPreviousConstraint = async (db: ReturnType<typeof drizzle>) => {
  await db.execute(
    sql.raw(
      `ALTER TABLE "case_law_decisions" DROP CONSTRAINT "${CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT}"`,
    ),
  );
  await db.execute(sql.raw(PREVIOUS_CONSTRAINT));
  expect((await constraintState(db))?.definition).toMatch(/extract\(year/iu);
};

const snapshot = async (db: ReturnType<typeof drizzle>) => ({
  citations: await db
    .select({
      citingDecisionId: caseLawCitations.citingDecisionId,
      citedDecisionId: caseLawCitations.citedDecisionId,
      citationText: caseLawCitations.citationText,
      resolutionStatus: caseLawCitations.resolutionStatus,
    })
    .from(caseLawCitations)
    .orderBy(caseLawCitations.citationText),
  decisions: await db
    .select({
      id: caseLawDecisions.id,
      decisionDate: caseLawDecisions.decisionDate,
    })
    .from(caseLawDecisions)
    .orderBy(caseLawDecisions.id),
});

const corruptCount = async (
  db: ReturnType<typeof drizzle>,
): Promise<number> => {
  const rows = await db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      sql`${caseLawDecisions.decisionDate} >= ((now() AT TIME ZONE 'UTC')::date + 2)`,
    );
  return rows.length;
};

test("the migration swaps the CHECK untouched, the repair clears and reopens, both converge", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  const connection = connectionOver(client);
  await installPreviousConstraint(db);

  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values([{ id: sourceId, adapterKey: "cz-regional", name: "cz" }]);
  const keptId = createSafeId<"caseLawDecision">();
  const clearedId = createSafeId<"caseLawDecision">();
  const rederivedId = createSafeId<"caseLawDecision">();
  const twinId = createSafeId<"caseLawDecision">();
  const citingId = createSafeId<"caseLawDecision">();
  const decision = (
    id: typeof keptId,
    caseNumber: string,
    rest: Partial<typeof caseLawDecisions.$inferInsert>,
  ) => ({
    id,
    sourceId,
    caseNumber,
    court: "Okresní soud",
    country: "CZE",
    language: "cs",
    ...rest,
  });
  await db.insert(caseLawDecisions).values([
    decision(keptId, "1 C 1/2026", { decisionDate: day(1) }),
    // Admitted by the previous ceiling, refused by the new one; nothing in
    // the row survives, so it is cleared.
    decision(clearedId, "2 C 2/2026", {
      citationKey: SHARED_KEY,
      decisionDate: day(40),
    }),
    // Refused too, but its own metadata carries the date the ingest lost.
    decision(rederivedId, "4 C 4/2026", {
      decisionDate: day(40),
      metadata: { decisionDate: "2020-05-05" },
    }),
    // Shares the cleared decision's key: an edge drawn to it while the
    // cleared decision was dated out of reach was decided on a wrong filter.
    decision(twinId, "5 C 5/2026", {
      citationKey: SHARED_KEY,
      court: "Krajský soud",
      decisionDate: day(-10),
    }),
    decision(citingId, "3 C 3/2026", { decisionDate: day(0) }),
  ]);
  await db.insert(caseLawCitations).values([
    // Incoming: resolved to the cleared decision under its future date.
    {
      citingDecisionId: citingId,
      citedDecisionId: clearedId,
      citationText: "a incoming",
      resolutionStatus: "resolved",
      resolutionAttemptedAt: new Date("2026-01-01T00:00:00Z"),
    },
    // Untouched: neither side changes.
    {
      citingDecisionId: citingId,
      citedDecisionId: keptId,
      citationText: "b untouched",
      resolutionStatus: "resolved",
    },
    // Outgoing: the cleared decision's own citation, filtered under its date.
    {
      citingDecisionId: clearedId,
      citedDecisionId: keptId,
      citationText: "c outgoing",
      resolutionStatus: "resolved",
    },
    // Unmatched under the cleared decision's key: the time filter excluded it.
    {
      citingDecisionId: citingId,
      citationKey: citationFixtureKeyOf(SHARED_KEY),
      citationText: "d unmatched key",
      resolutionStatus: "unmatched",
    },
    // Resolved to the twin while the cleared decision could not compete.
    {
      citingDecisionId: citingId,
      citedDecisionId: twinId,
      citationKey: citationFixtureKeyOf(SHARED_KEY),
      citationText: "e contested twin",
      resolutionStatus: "resolved",
    },
    // Incoming to the re-derived decision.
    {
      citingDecisionId: citingId,
      citedDecisionId: rederivedId,
      citationText: "f incoming rederived",
      resolutionStatus: "resolved",
      resolutionAttemptedAt: new Date("2026-01-01T00:00:00Z"),
    },
  ]);
  const before = await snapshot(db);

  await applyMigration(db);
  const swapped = await constraintState(db);
  expect(swapped?.definition).toContain("::date + 2");
  expect(swapped?.isValidated).toBe(false);
  // Schema only: every row and every edge is as it was.
  expect(await snapshot(db)).toEqual(before);
  expect(
    await DECISION_DATE_CEILING_REPAIR.readCompletion(connection),
  ).toMatchObject({
    reason: expect.stringContaining("is not validated"),
    type: "incomplete",
  });

  expect(await repairOn(connection)).toEqual({ type: "complete" });
  expect(await DECISION_DATE_CEILING_REPAIR.readCompletion(connection)).toEqual(
    { type: "complete" },
  );
  expect((await constraintState(db))?.isValidated).toBe(true);
  const repaired = await snapshot(db);
  const decisionsById = new Map(repaired.decisions.map((row) => [row.id, row]));
  expect(decisionsById.get(keptId)).toEqual({
    id: keptId,
    decisionDate: day(1),
  });
  expect(decisionsById.get(clearedId)).toEqual({
    id: clearedId,
    decisionDate: null,
  });
  expect(decisionsById.get(rederivedId)).toEqual({
    id: rederivedId,
    decisionDate: "2020-05-05",
  });
  expect(repaired.citations).toEqual([
    {
      citingDecisionId: citingId,
      citedDecisionId: clearedId,
      citationText: "a incoming",
      resolutionStatus: "pending",
    },
    {
      citingDecisionId: citingId,
      citedDecisionId: keptId,
      citationText: "b untouched",
      resolutionStatus: "resolved",
    },
    {
      citingDecisionId: clearedId,
      citedDecisionId: keptId,
      citationText: "c outgoing",
      resolutionStatus: "pending",
    },
    // The shared key waits in the key reopen queue, so both keep their answer
    // until its drain.
    {
      citingDecisionId: citingId,
      citedDecisionId: null,
      citationText: "d unmatched key",
      resolutionStatus: "unmatched",
    },
    {
      citingDecisionId: citingId,
      citedDecisionId: twinId,
      citationText: "e contested twin",
      resolutionStatus: "resolved",
    },
    {
      citingDecisionId: citingId,
      citedDecisionId: rederivedId,
      citationText: "f incoming rederived",
      resolutionStatus: "pending",
    },
  ]);
  const queuedKeys = async () =>
    await db
      .select({
        phase: caseLawCitationKeyReopens.phase,
        matchKey: caseLawCitationKeyReopens.matchKey,
        decisionDate: caseLawCitationKeyReopens.decisionDate,
      })
      .from(caseLawCitationKeyReopens);
  const sharedKeyQueued = [
    {
      phase: "queued" as const,
      matchKey: caseNumberMatchKey(SHARED_KEY),
      decisionDate: null,
    },
  ];
  expect(await queuedKeys()).toEqual(sharedKeyQueued);
  // Requeued keeping their links: the rule and the attempt are cleared, so
  // the walk takes them next as never tried.
  expect(
    await db
      .select({
        citationText: caseLawCitations.citationText,
        ruleId: caseLawCitations.resolutionRuleId,
        attemptedAt: caseLawCitations.resolutionAttemptedAt,
      })
      .from(caseLawCitations)
      .where(
        sql`${caseLawCitations.citationText} IN ('a incoming', 'f incoming rederived')`,
      )
      .orderBy(caseLawCitations.citationText),
  ).toEqual([
    { citationText: "a incoming", ruleId: null, attemptedAt: null },
    { citationText: "f incoming rederived", ruleId: null, attemptedAt: null },
  ]);

  // The batch's reopens are recorded once through the audit owner on the
  // migrate connection: the two decisions with a resolved incoming citation.
  const reopenRuns = async () =>
    (
      await db
        .select({ counts: systemAuditRuns.counts })
        .from(systemAuditRuns)
        .where(eq(systemAuditRuns.actor, "system:case-law-citation-reopen"))
    ).map(({ counts }) => counts);
  expect(await reopenRuns()).toEqual([{ reopenedCitations: 2 }]);

  // Fixed point: another run finds nothing and validates a validated CHECK.
  expect(await repairOn(connection)).toEqual({ type: "complete" });
  expect(await snapshot(db)).toEqual(repaired);
  expect((await constraintState(db))?.isValidated).toBe(true);
  expect(await reopenRuns()).toHaveLength(1);

  // The migration is re-runnable as a pair, and the repair validates again.
  await applyMigration(db);
  expect((await constraintState(db))?.isValidated).toBe(false);
  expect(await repairOn(connection)).toEqual({ type: "complete" });
  expect(await snapshot(db)).toEqual(repaired);
  expect((await constraintState(db))?.isValidated).toBe(true);
  expect(await queuedKeys()).toEqual(sharedKeyQueued);

  // Once the drain reopens the shared key, the cleared decision, undated now,
  // competes with its twin for both citations.
  expect(await drainTestCitationKeyReopens(db)).toMatchObject({ reopened: 2 });
  expect(await queuedKeys()).toEqual([]);
  await runCitationGraphTransaction(transactionScopedDb(db), async (tx) => {
    await resolveCitationsForDecision(tx, citingId);
  });
  expect((await snapshot(db)).citations).toEqual(
    repaired.citations.map((citation) =>
      citation.citationText === "d unmatched key" ||
      citation.citationText === "e contested twin"
        ? { ...citation, citedDecisionId: null, resolutionStatus: "ambiguous" }
        : citation,
    ),
  );
  await client.close();
}, 120_000);

test("an interrupted repair keeps its committed batches and resumes by running again", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await installPreviousConstraint(db);

  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values([{ id: sourceId, adapterKey: "cz-regional", name: "cz" }]);
  const population = 120;
  await db.insert(caseLawDecisions).values(
    Array.from({ length: population }, (_, index) => ({
      id: createSafeId<"caseLawDecision">(),
      sourceId,
      caseNumber: `${String(index)} C ${String(index)}/2026`,
      court: "Okresní soud",
      country: "CZE",
      language: "cs",
      decisionDate: day(40),
    })),
  );
  await applyMigration(db);
  expect(await corruptCount(db)).toBe(population);

  // The connection drops while the second batch commits: the first batch
  // stays committed, the second is rolled back, nothing is validated. Only
  // checkpoint transactions count; health reads commit on their own.
  let batchCommits = 0;
  const dropped = connectionOver(client, {
    failOn: (statement, _count, transaction) => {
      if (
        statement !== "COMMIT" ||
        !transaction.some((query) => query.includes("database_backfill_states"))
      ) {
        return false;
      }
      batchCommits += 1;
      return batchCommits === 2;
    },
  });
  const rejection: unknown = await repairOn(dropped).then(
    () => null,
    (error: unknown) => error,
  );
  expect(rejection).toBeInstanceOf(Error);
  expect(
    rejection instanceof Error ? rejection.message : String(rejection),
  ).toContain("connection dropped at COMMIT");
  expect(await corruptCount(db)).toBe(population - 50);
  expect((await constraintState(db))?.isValidated).toBe(false);
  expect(await DECISION_DATE_CEILING_REPAIR.readCompletion(dropped)).toEqual({
    reason: expect.stringContaining("is not validated"),
    type: "pending",
    cursor: null,
    heldSince: null,
    holdUntil: null,
  });

  expect(await repairOn(connectionOver(client))).toEqual({
    type: "complete",
  });
  expect(await corruptCount(db)).toBe(0);
  expect((await constraintState(db))?.isValidated).toBe(true);
  const cleared = await db
    .select({ decisionDate: caseLawDecisions.decisionDate })
    .from(caseLawDecisions)
    .where(sql`${caseLawDecisions.decisionDate} IS NULL`);
  expect(cleared.length).toBe(population);
  await client.close();
}, 120_000);
