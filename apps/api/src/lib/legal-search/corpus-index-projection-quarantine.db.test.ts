/**
 * A case-law row that cannot become projection input is quarantined, not
 * fatal, on every path of the append cycle that derives from it: the
 * material read, the ranking-signal drain and settlement's re-derivation.
 * Each blocks that row's state as `canonical_invalid` with the derivation
 * revision and identifier cap that refused it, and lets the rows beside it
 * proceed; the next cycle passes it by. A derivation under another revision
 * or cap queues it again without an operator step. A failure of the reads
 * themselves still fails the cycle.
 */
import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { asc, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_STORED_MAX_COUNT } from "@stll/legal-ast/decision-identifier";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawRankingSignalChanges,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  type CaseLawRootHandle,
  readOnlyHandles,
} from "@/api/lib/case-law/maintenance-lane";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_PROJECTION_DERIVATION_REVISION,
  CURRENT_CORPUS_PROJECTION_DERIVATION,
  parseCorpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { countBlockedCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-census-store";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { readCaseLawMaterialIdentifiersTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  readQuarantinedCorpusProjectionStatesTx,
  requeueQuarantinedCorpusProjectionStates,
} from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import { settleRejectedCorpusProjectionMaterials } from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  CORPUS_PROJECTION_LEASE_MAX_MS,
  reserveCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { logger } from "@/api/lib/observability/logger";
import {
  runCorpusGenerationCommand,
  type WithCorpusDatabase,
} from "@/api/scripts/corpus-generation";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const GENERATION = "case_law_v7";
const TARGET = { family: "case_law", generation: GENERATION } as const;
const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000901",
);
const decisionId = (index: number): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(
    `0198e331-e578-7000-8000-0000000009${String(index).padStart(2, "0")}`,
  );
const HEALTHY = [decisionId(1), decisionId(3)] as const;
const INVALID = decisionId(2);
const DECISIONS = [decisionId(1), INVALID, decisionId(3)] as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(work: (tx: Transaction) => Promise<T>) =>
  await db.transaction(async (tx) => await work(asTestRaw<Transaction>(tx)));

/** Identifiers of `decision`, each its own case number. */
const identifiersOf = (decision: string, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const value = `${String(index).padStart(4, "0")} Cdo 1/2020`;
    return {
      decisionId: toSafeId<"caseLawDecision">(decision),
      type: "case-number" as const,
      value,
      normalizedValue: value,
    };
  });

const reset = async (): Promise<void> => {
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(caseLawRankingSignalChanges).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);

  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-quarantine",
    name: "Projection quarantine",
  });
  await db.insert(caseLawDecisions).values(
    DECISIONS.map((id, index) => ({
      id,
      sourceId: SOURCE_ID,
      caseNumber: `21 Cdo ${String(index + 1)}/2020`,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      decisionDate: "2020-01-01",
      contentHash: String(index + 1).repeat(64),
      textS3Key: `case-law/projection-quarantine-${String(index + 1)}.txt`,
    })),
  );
  await db.insert(corpusIndexGenerations).values({
    ...TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[GENERATION],
    ),
    status: "building",
  });
  for (const entityId of DECISIONS) {
    // db-await-in-loop: three fixture rows, one desired state each
    await runInTransaction(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          tx,
          { family: "case_law", entityId },
          GENERATION,
        ),
    );
  }
  // Written after its desired state, as a writer past the cap would leave
  // it: the read finds more identifiers than a decision may store.
  await db
    .insert(caseLawDecisionIdentifiers)
    .values(identifiersOf(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 88));
  await db.delete(caseLawRankingSignalChanges).where(sql`true`);
};

const runCycle = async () =>
  await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: { ingestQueuedBatch: async () => committedIngest() },
    pacer: unpacedCorpusProjectionAppendPacer(),
    ...TARGET,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    limit: 8,
    fillWindowMs: 60_000,
    payloadReadConcurrency: 2,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
    payloadReader: async () =>
      Result.ok({
        text: "Nejvyšší soud rozhodl o dovolání.",
        ast: null,
        storedAst: { type: "absent" } as const,
      }),
  });

const statesOf = async () =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      lastFailureMessage: corpusIndexProjectionStates.lastFailureMessage,
    })
    .from(corpusIndexProjectionStates)
    .orderBy(asc(corpusIndexProjectionStates.entityId));

const stateOf = async (entityId: string) =>
  (await statesOf()).find((state) => state.entityId === entityId) ??
  panic(`No desired state for ${entityId}`);

const rootHandle = (): CaseLawRootHandle =>
  asTestRaw<CaseLawRootHandle>({
    transaction: async <T>(fn: (tx: Transaction) => Promise<T>) =>
      await db.transaction(async (tx) => await fn(asTestRaw<Transaction>(tx))),
    execute: async (query: Parameters<typeof db.execute>[0]) =>
      await db.execute(query),
  });

/** Reads through the production read-only wrapper; the command never writes. */
const readOnlyDatabase: WithCorpusDatabase = async (access, work) =>
  access === "read"
    ? Result.ok(
        await work(
          readOnlyHandles({
            rootDb: rootHandle(),
            ingestionDb: async () =>
              panic("the command uses no ingestion handle"),
          }).rootDb,
        ),
      )
    : panic("projection-quarantine must not ask for write access");

const corpusGeneration = async (args: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCorpusGenerationCommand({
    args: [...args],
    withDatabase: readOnlyDatabase,
    write: (line) => {
      out.push(line);
    },
    writeError: (line) => {
      err.push(line);
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

/** The record the decision over the cap is quarantined under, by any path. */
const OVER_CAP_QUARANTINE = {
  ...CURRENT_CORPUS_PROJECTION_DERIVATION,
  reason: "identifier_count_exceeded",
  detail: `decision ${INVALID} has more than ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
} as const;

/** The event every path logs as it quarantines that decision. */
const QUARANTINED_EVENT = {
  generation: GENERATION,
  indexId: expect.any(String),
  entityId: INVALID,
  reason: "identifier_count_exceeded",
  ...CURRENT_CORPUS_PROJECTION_DERIVATION,
};

/** A requeued state has a fresh eligible shape, and reservation takes it. */
const expectRequeued = async (
  entityId: SafeId<"caseLawDecision">,
): Promise<void> => {
  // The shape of a fresh eligible state, as the states' work check admits.
  expect(await stateOf(entityId)).toEqual({
    entityId,
    workStatus: "eligible",
    retryNotBefore: null,
    failureAttempts: 0,
    lastFailureKind: null,
    lastFailureMessage: null,
  });
  const leases = await runInTransaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(tx, {
        ...TARGET,
        scope: { type: "subjects", entityIds: [entityId] },
        limit: 8,
        leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
      }),
  );
  expect(leases.map(({ entityId: leased }) => leased)).toEqual([entityId]);
};

const intentStatusesOf = async (entityIds: readonly string[]) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]))
  ).map(({ status }) => status);

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Stands up decisions and their desired states as fixtures, then writes identifiers past the cap without a writer, as a defective writer would leave them.",
  });
  db = drizzle({ client });
}, 120_000);

beforeEach(reset);

afterAll(async () => {
  await client.close();
});

describe("a row that cannot become projection input", () => {
  test("is quarantined while its batch mates append, and the next cycle passes it by", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const first = await runCycle();
      expect(first).toMatchObject({
        status: "append_blocked",
        reserved: 3,
        accepted: 2,
        blocked: 1,
        quarantined: 1,
        retryScheduled: 0,
      });
      expect(await intentStatusesOf(HEALTHY)).toEqual([
        "append_committed",
        "append_committed",
      ]);
      expect(await intentStatusesOf([INVALID])).toEqual(["cancelled"]);
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        retryNotBefore: null,
        failureAttempts: 1,
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );

      const second = await runCycle();
      expect(second).toMatchObject({
        status: "idle",
        reserved: 0,
        quarantined: 0,
      });
      expect(await stateOf(INVALID)).toEqual(quarantined);
    } finally {
      warn.mockRestore();
    }
  });

  test("is counted by kind and listed for operators", async () => {
    await runCycle();
    const read = await runInTransaction(async (tx) => ({
      blocked: await countBlockedCorpusProjectionStatesTx(tx, TARGET),
      listed: await readQuarantinedCorpusProjectionStatesTx(tx, {
        ...TARGET,
        limit: 10,
      }),
    }));
    expect(read.blocked).toContainEqual({
      kind: "canonical_invalid",
      count: 1,
    });
    expect(
      read.blocked
        .filter(({ kind }) => kind !== "canonical_invalid")
        .every(({ count }) => count === 0),
    ).toBe(true);
    expect(read.listed).toEqual([
      {
        entityId: INVALID,
        indexId: expect.any(String),
        quarantine: OVER_CAP_QUARANTINE,
        message: expect.any(String),
        since: expect.any(Date),
      },
    ]);
  });

  test("is listed by the operator command, which only reads", async () => {
    await runCycle();
    const before = await statesOf();
    const listing = await corpusGeneration([
      "projection-quarantine",
      "--family",
      "case_law",
      "--generation",
      GENERATION,
    ]);
    expect(listing.code).toBe(0);
    expect(listing.err).toBe("");
    expect(listing.out).toContain("canonical_invalid=1");
    const row =
      listing.out.split("\n").find((line) => line.includes(INVALID)) ??
      panic(`The listing names no ${INVALID}`);
    expect(row.split(/\s+/u).slice(0, 6)).toEqual([
      GENERATION,
      expect.any(String),
      INVALID,
      "identifier_count_exceeded",
      String(CORPUS_PROJECTION_DERIVATION_REVISION),
      String(DECISION_IDENTIFIER_STORED_MAX_COUNT),
    ]);
    expect(await statesOf()).toEqual(before);

    const refused = await corpusGeneration([
      "projection-quarantine",
      "--family",
      "case_law",
      "--generation",
      GENERATION,
      "--apply",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      "projection-quarantine only reads; it takes no --apply or --dry-run.",
    );
  });

  test("is queued again once the derivation revision moves, and only then", async () => {
    await runCycle();
    const quarantined = await stateOf(INVALID);

    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: CURRENT_CORPUS_PROJECTION_DERIVATION,
      }),
    ).toBe(0);
    expect(await stateOf(INVALID)).toEqual(quarantined);

    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: {
          ...CURRENT_CORPUS_PROJECTION_DERIVATION,
          derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION + 1,
        },
      }),
    ).toBe(1);
    await expectRequeued(INVALID);
  });

  test("is queued again once the identifier cap moves, at the same revision", async () => {
    // Quarantined under the running cap; a release whose reader has another
    // cap, lower or higher, judges the row again.
    await runCycle();
    expect(
      parseCorpusProjectionQuarantineMessage(
        (await stateOf(INVALID)).lastFailureMessage ?? panic("No message"),
      )?.identifierCap,
    ).toBe(DECISION_IDENTIFIER_STORED_MAX_COUNT);
    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: {
          ...CURRENT_CORPUS_PROJECTION_DERIVATION,
          identifierCap: 32,
        },
      }),
    ).toBe(1);
    await expectRequeued(INVALID);
  });

  test("is quarantined by the ranking-signal drain while the decisions beside it reconcile and append", async () => {
    const warn = spyOn(logger, "warn");
    try {
      // The decision over the cap and a healthy one both have moved ranking
      // signals, so the cycle's drain derives both in one source batch.
      await db
        .insert(caseLawRankingSignalChanges)
        .values([{ decisionId: decisionId(1) }, { decisionId: INVALID }]);
      const cycle = await runCycle();
      // The drain quarantined the row, so the cycle never reserves it.
      expect(cycle).toMatchObject({
        status: "completed",
        reserved: 2,
        accepted: 2,
        quarantined: 0,
      });
      expect(await intentStatusesOf(HEALTHY)).toEqual([
        "append_committed",
        "append_committed",
      ]);
      expect(await intentStatusesOf([INVALID])).toEqual([]);
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        retryNotBefore: null,
        failureAttempts: 1,
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );
      // Both changes are drained: the quarantined one waits on its row or
      // a new derivation, not on the queue.
      expect(await db.select().from(caseLawRankingSignalChanges)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test("is quarantined by settlement re-derivation while the mismatch beside it is held", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const leases = await runInTransaction(
        async (tx) =>
          await reserveCorpusProjectionIntentsTx(tx, {
            ...TARGET,
            scope: { type: "subjects", entityIds: [decisionId(1), INVALID] },
            limit: 8,
            leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
          }),
      );
      expect(leases.map(({ entityId }) => entityId).toSorted()).toEqual([
        decisionId(1),
        INVALID,
      ]);
      // Both read as canonical mismatches, so settlement re-derives both in
      // one repair batch.
      const settled = await settleRejectedCorpusProjectionMaterials({
        runInTransaction,
        rejected: leases.map((lease) => ({
          lease,
          status: "canonical_input_mismatch" as const,
          reason:
            "projection reservation rejected: its canonical input differs",
        })),
        policy: { retryDelayMs: 5000, payloadRetryLimit: 3 },
      });
      expect(settled).toMatchObject({
        quarantined: 1,
        blocked: 1,
        retryScheduled: 1,
        mismatchHeld: 1,
      });
      expect(await stateOf(decisionId(1))).toMatchObject({
        workStatus: "retry_scheduled",
        lastFailureKind: "canonical_input_mismatch",
      });
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("a failure of the reads themselves still fails the cycle", async () => {
    await db.execute(
      sql`ALTER TABLE case_law_decision_identifiers RENAME TO case_law_decision_identifiers_away`,
    );
    try {
      const cycle = await Result.tryPromise({
        try: async () => await runCycle(),
        catch: (cause: unknown) => cause,
      });
      expect(cycle.isErr()).toBe(true);
      expect(String(cycle.isErr() ? cycle.error : null)).toContain(
        "case_law_decision_identifiers",
      );
    } finally {
      await db.execute(
        sql`ALTER TABLE case_law_decision_identifiers_away RENAME TO case_law_decision_identifiers`,
      );
    }
    expect(
      (await statesOf()).map(({ lastFailureKind }) => lastFailureKind),
    ).toEqual([null, null, null]);
  });
});

describe("readCaseLawMaterialIdentifiersTx", () => {
  test("bounds each decision's identifiers on its own, one past the cap", async () => {
    await db
      .insert(caseLawDecisionIdentifiers)
      .values(identifiersOf(decisionId(1), 2));
    const read = await runInTransaction(
      async (tx) => await readCaseLawMaterialIdentifiersTx(tx, [...DECISIONS]),
    );
    // Ordered by decision, then type and value: the projection input's order.
    // The decision past the cap is read to one identifier past it, the
    // others whole.
    const expected = (decision: string, count: number) =>
      identifiersOf(decision, count).map(({ type, value }) => ({
        decisionId: decision,
        type,
        value,
      }));
    expect(read).toEqual([
      ...expected(decisionId(1), 2),
      ...expected(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1),
    ]);
  });
});

test("the blocked states' partial index can answer the requeue's walk", async () => {
  // A fixture this small is read sequentially by choice; with that choice
  // taken away, the plan shows the walk's predicate matches the index's.
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    return await tx.execute<{ "QUERY PLAN": string }>(sql`
      EXPLAIN SELECT entity_id FROM corpus_index_projection_states
      WHERE family = 'case_law' AND generation = ${GENERATION}
        AND work_status = 'blocked'
        AND last_failure_kind = 'canonical_invalid'
      ORDER BY entity_id
      LIMIT 64
    `);
  });
  expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
    "corpus_index_projection_states_blocked_idx",
  );
});
