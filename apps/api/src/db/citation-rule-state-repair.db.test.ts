import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Verdict } from "@stll/db-load-gate/health";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  databaseBackfillStates,
  systemAuditRuns,
} from "@/api/db/schema";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
  CITATION_RULE_REQUIRES_RESOLVED,
} from "@/api/handlers/case-law/citation-resolution-status";
import type {
  CitationResolutionRule,
  CitationResolutionStatus,
} from "@/api/handlers/case-law/citation-resolution-status";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { createCitationRuleStateRepair } from "./citation-rule-state-repair";
import { createUngatedTableGateForTests } from "./online-ddl";
import type { OnlineTableGate } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const REPAIR_NAME = "case-law-citation-rule-state";
const CLEAR_ACTOR = "system:case-law-citation-rule-clear";
/** Two rows a window, so a dozen rows take several windows and a short one. */
const WINDOW = 2;

const verdictOf = (kind: Verdict["kind"]): Verdict => ({
  kind,
  signals: [
    {
      indicator: "ebs_balance",
      kind,
      value: kind === "normal" ? 90 : 10,
      threshold: 70,
      observedAt: "2026-12-01T12:00:00.000Z",
      reason: "Injected health for repair semantics",
    },
  ],
});

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;
type Db = ReturnType<typeof drizzle>;

/** The migrate entrypoint's reserved connection, over the test database. */
const connectionOver = (client: PgliteClient): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await client.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await client.query(query, [...params])).rows,
  release: () => {},
});

const constraintState = async () => {
  const row = executedRows(
    await db.execute(sql`
      SELECT convalidated AS "isValidated" FROM pg_constraint
       WHERE conname = ${CITATION_RULE_REQUIRES_RESOLVED.constraintName}
         AND conrelid = 'case_law_citations'::regclass`),
  ).at(0);
  return isRecord(row) ? { isValidated: row["isValidated"] } : null;
};

type Seeded = {
  id: SafeId<"caseLawCitation">;
  resolutionStatus: CitationResolutionStatus;
  resolutionRuleId: CitationResolutionRule | null;
};

let client: PgliteClient;
let db: Db;
let connection: OnlineMigrationConnection;

// timeout: building the test database from the full schema outlasts the default budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    connection = connectionOver(client);
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

/** Every third row resolved; the rest unmatched, ambiguous or pending. */
const statusAt = (index: number): CitationResolutionStatus => {
  if (index % 3 === 0) {
    return CITATION_RESOLUTION_STATUS.RESOLVED;
  }
  if (index % 3 === 1) {
    return CITATION_RESOLUTION_STATUS.UNMATCHED;
  }
  return index % 2 === 0
    ? CITATION_RESOLUTION_STATUS.AMBIGUOUS
    : CITATION_RESOLUTION_STATUS.PENDING;
};

/**
 * An upgraded database: the rows were written before the rule was bound to
 * the state, so an unresolved row may still carry one. Twelve citations,
 * every third one resolved; of the rest, every other one carries a stray.
 */
const setUp = async () => {
  for (const statement of [
    `ALTER TABLE case_law_citations DROP CONSTRAINT IF EXISTS "${CITATION_RULE_REQUIRES_RESOLVED.constraintName}"`,
    "DELETE FROM case_law_citations",
    "DELETE FROM case_law_decisions",
    "DELETE FROM case_law_sources",
    `DELETE FROM system_audit_runs WHERE actor = '${CLEAR_ACTOR}'`,
    `DELETE FROM database_backfill_states WHERE name = '${REPAIR_NAME}'`,
  ]) {
    await db.execute(sql.raw(statement));
  }
  expect(await constraintState()).toBeNull();
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values({ id: sourceId, adapterKey: "cz-rule-state", name: "cz" });
  const citing = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId,
    caseNumber: "1 As 1/2026",
    country: "CZE",
    language: "cs",
    court: "Test court",
  });
  const seeded: Seeded[] = Array.from({ length: 12 }, (_, index) => {
    const resolved = index % 3 === 0;
    return {
      id: createSafeId<"caseLawCitation">(),
      resolutionStatus: statusAt(index),
      // Strays on every unresolved state: 2, 4, 8, 10 and the pending 5.
      resolutionRuleId:
        resolved || index % 2 === 0 || index === 5
          ? CITATION_RESOLUTION_RULE.UNIQUE_KEY
          : null,
    };
  });
  await db.insert(caseLawCitations).values(
    seeded.map((row, index) => ({
      ...row,
      citingDecisionId: citing,
      citationText: `sp. zn. ${index + 1} As 2/2026`,
    })),
  );
  return { citing, seeded };
};

const strays = (rows: readonly Seeded[]) =>
  rows.filter(
    ({ resolutionStatus, resolutionRuleId }) =>
      resolutionStatus !== CITATION_RESOLUTION_STATUS.RESOLVED &&
      resolutionRuleId !== null,
  ).length;

const storedRules = async () =>
  new Map(
    (
      await db
        .select({
          id: caseLawCitations.id,
          status: caseLawCitations.resolutionStatus,
          rule: caseLawCitations.resolutionRuleId,
        })
        .from(caseLawCitations)
    ).map(({ id, status, rule }) => [id, { status, rule }]),
  );

/** Resolved rows keep their rule; every other row has none. */
const repairedRules = (rows: readonly Seeded[]) =>
  new Map(
    rows.map(({ id, resolutionStatus, resolutionRuleId }) => [
      id,
      {
        status: resolutionStatus,
        rule:
          resolutionStatus === CITATION_RESOLUTION_STATUS.RESOLVED
            ? resolutionRuleId
            : null,
      },
    ]),
  );

const clearedTotal = async () =>
  (
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, CLEAR_ACTOR))
  ).reduce(
    (total, { counts }) =>
      total +
      (isRecord(counts) && typeof counts["clearedRules"] === "number"
        ? counts["clearedRules"]
        : 0),
    0,
  );

const walkCursor = async () =>
  (
    await db
      .select({ cursor: databaseBackfillStates.cursor })
      .from(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, REPAIR_NAME))
  ).at(0)?.cursor;

test("the walk clears every stray over several windows before the CHECK exists, then installs and validates it", async () => {
  const { seeded } = await setUp();
  // Each batch asks for a verdict first; the CHECK must not exist yet.
  const presenceDuringWalk: (object | null)[] = [];
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => {
      presenceDuringWalk.push(await constraintState());
      return verdictOf("normal");
    },
  });
  expect(await repair.readCompletion(connection)).toMatchObject({
    type: "incomplete",
  });
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  // Twelve rows in windows of two: six full windows and the empty one.
  expect(presenceDuringWalk.length).toBeGreaterThanOrEqual(7);
  expect(presenceDuringWalk.every((state) => state === null)).toBe(true);
  expect(await storedRules()).toEqual(repairedRules(seeded));
  expect(await clearedTotal()).toBe(strays(seeded));
  expect(strays(seeded)).toBeGreaterThan(2);
  expect(await constraintState()).toEqual({ isValidated: true });
  expect(await repair.readCompletion(connection)).toEqual({ type: "complete" });

  // Fixed point: a second run walks nothing and records nothing.
  const recorded = await clearedTotal();
  const asked = presenceDuringWalk.length;
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  expect(presenceDuringWalk.length).toBe(asked);
  expect(await clearedTotal()).toBe(recorded);
});

test("a load hold mid-walk defers with its checkpoint pending, and the next pass resumes there", async () => {
  const { seeded } = await setUp();
  // The hold is persisted against the gate's clock; the next pass comes
  // after it ends.
  const heldAt = 1_800_000_000_000;
  let calls = 0;
  const holding = createCitationRuleStateRepair({
    window: WINDOW,
    clock: () => heldAt,
    sleep: async () => {},
    readVerdict: async () => {
      calls += 1;
      return verdictOf(calls >= 3 ? "stop" : "normal");
    },
  });
  const deferred = await holding.repair(
    connection,
    createUngatedTableGateForTests(connection),
  );
  expect(await constraintState()).toBeNull();
  const held = await holding.readCompletion(connection);
  if (held.type !== "pending" || held.holdUntil === null) {
    throw new Error(`expected a held pending walk, got ${held.type}`);
  }
  // Retried when the hold ends, by the gate's clock.
  expect(deferred).toEqual({
    type: "deferred",
    step: REPAIR_NAME,
    retryAfterMs: held.holdUntil - heldAt,
  });
  expect(held.holdUntil - heldAt).toBeGreaterThanOrEqual(1000);
  // Mid-walk: a key, not the finished walk's mark.
  expect(typeof held.cursor).toBe("string");
  expect(held.cursor).not.toBe("walked");
  // Only the windows before the hold were cleared.
  expect(await clearedTotal()).toBeLessThan(strays(seeded));

  const resumed = createCitationRuleStateRepair({
    window: WINDOW,
    clock: () => heldAt + 3_600_000,
    sleep: async () => {},
    readVerdict: async () => verdictOf("normal"),
  });
  expect(
    await resumed.repair(
      connection,
      createUngatedTableGateForTests(connection),
    ),
  ).toEqual({ type: "complete" });
  expect(await storedRules()).toEqual(repairedRules(seeded));
  expect(await clearedTotal()).toBe(strays(seeded));
  expect(await constraintState()).toEqual({ isValidated: true });
});

test("an install deferred by the lock ladder retries on the next pass without walking again", async () => {
  const { seeded } = await setUp();
  let asked = 0;
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => {
      asked += 1;
      return verdictOf("normal");
    },
  });
  const ungated = createUngatedTableGateForTests(connection);
  // The ladder ran out behind a lock holder: the gate defers the ALTER.
  const deferring: OnlineTableGate = {
    run: async ({ target }) => ({
      type: "deferred",
      step: target.name,
      retryAfterMs: 2,
    }),
  };
  expect(await repair.repair(connection, deferring)).toMatchObject({
    type: "deferred",
  });
  expect(await constraintState()).toBeNull();
  expect(await walkCursor()).toBe("walked");
  expect(await repair.readCompletion(connection)).toMatchObject({
    type: "pending",
  });
  const walked = asked;
  expect(await repair.repair(connection, ungated)).toEqual({
    type: "complete",
  });
  expect(asked).toBe(walked);
  expect(await storedRules()).toEqual(repairedRules(seeded));
  expect(await clearedTotal()).toBe(strays(seeded));
  expect(await constraintState()).toEqual({ isValidated: true });
});

test("an empty table records its walk as finished, so a deferred install reads pending like a walked one", async () => {
  await setUp();
  await db.execute(sql.raw("DELETE FROM case_law_citations"));
  let asked = 0;
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => {
      asked += 1;
      return verdictOf("normal");
    },
  });
  const deferring: OnlineTableGate = {
    run: async ({ target }) => ({
      type: "deferred",
      step: target.name,
      retryAfterMs: 2,
    }),
  };
  expect(await repair.repair(connection, deferring)).toMatchObject({
    type: "deferred",
  });
  expect(await constraintState()).toBeNull();
  expect(await walkCursor()).toBe("walked");
  expect(await repair.readCompletion(connection)).toMatchObject({
    type: "pending",
  });
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  expect(asked).toBe(0);
  expect(await constraintState()).toEqual({ isValidated: true });
});

test("a stray the walk could not see fails validation once, and the next walk clears it under the CHECK", async () => {
  const { citing, seeded } = await setUp();
  // Below every generated key, so it lands behind the walk's cursor.
  const behind: Seeded = {
    // SAFETY: a literal UUID chosen to sort below every generated key.
    id: "00000000-0000-7000-8000-000000000001" as SafeId<"caseLawCitation">,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
  };
  let calls = 0;
  // The constraint as each batch of either walk saw it.
  const seen: (object | null)[] = [];
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => {
      calls += 1;
      seen.push(await constraintState());
      if (calls === 3) {
        await db.insert(caseLawCitations).values({
          ...behind,
          citingDecisionId: citing,
          citationText: "sp. zn. 99 As 2/2026",
        });
      }
      return verdictOf("normal");
    },
  });
  expect(
    await repair.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  // The first walk ran before the CHECK; the second ran under it, unvalidated.
  expect(seen.at(0)).toBeNull();
  expect(seen).toContainEqual({ isValidated: false });
  const all = [...seeded, behind];
  expect(await storedRules()).toEqual(repairedRules(all));
  expect(await clearedTotal()).toBe(strays(all));
  expect(await constraintState()).toEqual({ isValidated: true });
});

/** The test connection, refusing statements that match like a lost lock wait. */
const refusingLocks = (
  matches: (statement: string) => boolean,
): { connection: OnlineMigrationConnection; release: () => void } => {
  let held = true;
  const refuse = (statement: string) => {
    if (held && matches(statement)) {
      throw Object.assign(
        new Error("canceling statement due to lock timeout"),
        { code: "55P03" },
      );
    }
  };
  return {
    connection: {
      execute: async (statement, params = []) => {
        refuse(statement);
        await connection.execute(statement, params);
      },
      query: async (statement, params = []) => {
        refuse(statement);
        return await connection.query(statement, params);
      },
      release: () => {},
    },
    release: () => {
      held = false;
    },
  };
};

test("a walk that keeps losing the citation graph lock defers with nothing durable, and completes once it is free", async () => {
  const { seeded } = await setUp();
  const graphLock = refusingLocks((statement) =>
    statement.includes("pg_advisory_xact_lock"),
  );
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => verdictOf("normal"),
  });
  expect(
    await repair.repair(
      graphLock.connection,
      createUngatedTableGateForTests(graphLock.connection),
    ),
  ).toEqual({ type: "deferred", step: REPAIR_NAME, retryAfterMs: 1000 });
  expect(await walkCursor()).toBeUndefined();
  expect(await clearedTotal()).toBe(0);
  expect(await constraintState()).toBeNull();
  expect(await repair.readCompletion(connection)).toMatchObject({
    type: "incomplete",
  });

  graphLock.release();
  expect(
    await repair.repair(
      graphLock.connection,
      createUngatedTableGateForTests(graphLock.connection),
    ),
  ).toEqual({ type: "complete" });
  expect(await storedRules()).toEqual(repairedRules(seeded));
  expect(await constraintState()).toEqual({ isValidated: true });
});

test("a first pass whose emptiness probe loses its lock wait defers instead of failing", async () => {
  await setUp();
  const probe = refusingLocks((statement) =>
    statement.startsWith("SELECT 1 FROM public.case_law_citations LIMIT 1"),
  );
  const repair = createCitationRuleStateRepair({
    window: WINDOW,
    sleep: async () => {},
    readVerdict: async () => verdictOf("normal"),
  });
  expect(
    await repair.repair(
      probe.connection,
      createUngatedTableGateForTests(probe.connection),
    ),
  ).toEqual({ type: "deferred", step: REPAIR_NAME, retryAfterMs: 1000 });
  expect(await walkCursor()).toBeUndefined();
  expect(await constraintState()).toBeNull();
});
