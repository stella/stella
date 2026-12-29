/**
 * The way back into the document queue for a decision whose stored copy
 * readers refuse. Each fixture row differs from the one that qualifies in a
 * single respect, so a selection that loosens any condition fails here.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  BackfillLockWaitError,
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { databaseRelations } from "@/api/db/database-relations";
import {
  CASE_LAW_CORPUS_TOMBSTONE_REASON,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  schedulerJobs,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
  ensureCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { reopenRefusedCopiesTx } from "@/api/lib/legal-search/refused-copy-reopen";
import type { RefusedCopyReopenStep } from "@/api/lib/legal-search/refused-copy-reopen";
import {
  loadPendingDocuments,
  MAX_DOCUMENT_FETCH_ATTEMPTS,
} from "@/api/lib/legal-search/sk-document-backfill";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  createCaseLawRefusedCopyReopenTask,
  REOPEN_CASE_LAW_REFUSED_COPIES_TASK,
} from "./case-law-refused-copy-reopen";

const JOB_ID = SCHEDULER_BACKFILL_IDS.refusedCopies;
const DEFERRED_SOURCE = createSafeId<"caseLawSource">();
const INLINE_SOURCE = createSafeId<"caseLawSource">();
const INLINE_ADAPTER_KEY = "refused-copy-inline-test";
const MARKED_AT = new Date("2026-01-03T00:00:00Z");

const openDb = (client: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client, relations: databaseRelations });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof openDb>;

beforeAll(async () => {
  client = await createTestPglite();
  db = openDb(client);
  await db.insert(caseLawSources).values([
    {
      id: DEFERRED_SOURCE,
      adapterKey: ADAPTER_KEYS.SK_COURTS,
      name: "Deferred documents",
    },
    {
      id: INLINE_SOURCE,
      adapterKey: INLINE_ADAPTER_KEY,
      name: "Documents sent with the decision",
    },
  ]);
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    task: REOPEN_CASE_LAW_REFUSED_COPIES_TASK,
    description: "Refused copy fixture",
    nextRunAt: new Date("2026-12-12T12:00:00Z"),
    schedule: { type: "interval", everyMs: 300_000 },
  });
});

afterAll(async () => await client.close());

beforeEach(async () => {
  await db.delete(caseLawCorpusTombstones).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(caseLawIndexJobs).where(sql`true`);
  await db.delete(systemAuditRuns).where(sql`true`);
  await db.delete(caseLawDecisionAliases).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await client.exec("DELETE FROM database_backfill_states");
});

const MEMBERS = ["text", "sections", "ast"] as const;
type Member = (typeof MEMBERS)[number];

type Copy = "old" | "new";

const digestOf = (id: SafeId<"caseLawDecision">, copy: Copy): string =>
  sha256Hex(`${id}/${copy}`);

const packKeyOf = (id: SafeId<"caseLawDecision">, copy: Copy): string =>
  `legal-corpus/packs/jurisdiction=SVK/${digestOf(id, copy)}.stlpack`;

/** One member of a decision's copy. */
const addressOf = (
  id: SafeId<"caseLawDecision">,
  copy: Copy,
  member: Member,
): string =>
  formatCorpusLocation({
    type: "packed",
    packKey: packKeyOf(id, copy),
    offset: 16 + MEMBERS.indexOf(member) * 100,
    length: 100,
    sha256: digestOf(id, copy),
  });

type Stored = {
  /** The members of the old copy that readers refuse. */
  refused?: readonly Member[];
  /** The copy the row names. */
  names?: Copy;
  row?: Partial<typeof caseLawDecisions.$inferInsert>;
};

/** A decision the corpus serves, as the canonical store leaves it. */
const store = async ({
  refused = MEMBERS,
  names = "old",
  row = {},
}: Stored = {}): Promise<SafeId<"caseLawDecision">> => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: DEFERRED_SOURCE,
    caseNumber: `1 C ${id}`,
    court: "Krajský súd",
    country: "SVK",
    language: "sk",
    decisionDate: "2026-05-01",
    documentUrl: `https://example.test/${id}.pdf`,
    documentFetchAttempts: MAX_DOCUMENT_FETCH_ATTEMPTS,
    documentFetchAttemptedAt: MARKED_AT,
    contentHash: "a".repeat(64),
    textS3Key: addressOf(id, names, "text"),
    normalizedS3Key: addressOf(id, names, "sections"),
    astS3Key: addressOf(id, names, "ast"),
    fulltextBytes: 100,
    ...row,
  });
  await db.insert(caseLawCorpusPackRefs).values(
    MEMBERS.map((kind) => ({
      decisionId: id,
      kind,
      packKey: packKeyOf(id, names),
      location: addressOf(id, names, kind),
    })),
  );
  if (refused.length > 0) {
    await db.insert(caseLawCorpusTombstones).values(
      refused.map((member) => ({
        location: addressOf(id, "old", member),
        packKey: "refused-copy-fixture",
        decisionId: id,
        reason: CASE_LAW_CORPUS_TOMBSTONE_REASON.WITHDRAWAL,
      })),
    );
  }
  return id;
};

const copyOf = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({
        contentHash: caseLawDecisions.contentHash,
        textKey: caseLawDecisions.textS3Key,
        sectionsKey: caseLawDecisions.normalizedS3Key,
        astKey: caseLawDecisions.astS3Key,
        fulltext: caseLawDecisions.fulltext,
        fulltextBytes: caseLawDecisions.fulltextBytes,
        attempts: caseLawDecisions.documentFetchAttempts,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).at(0) ?? panic(`Fixture decision ${id} is missing`);

const NO_COPY = {
  contentHash: null,
  textKey: null,
  sectionsKey: null,
  astKey: null,
  fulltext: null,
  fulltextBytes: null,
  attempts: 0,
};

const pendingIds = async () =>
  (
    await loadPendingDocuments({
      scopedDb: transactionScopedDb(db),
      adapterKey: ADAPTER_KEYS.SK_COURTS,
      limit: 50,
    })
  ).map(({ id }) => id);

type Logged = { message: string; attributes: unknown };

type RunOptions = {
  verdict?: "normal" | "stop";
  /** What every step throws instead of running. */
  stepFailure?: Error;
};

const runToOutcome = async ({
  verdict = "normal",
  stepFailure,
}: RunOptions = {}) => {
  const schedulerDb = asTestRaw<SchedulerDb>(db);
  const job =
    (await schedulerDb.select().from(schedulerJobs)).at(0) ??
    panic("The fixture job is missing");
  const logged: Logged[] = [];
  const record = (message: string, attributes?: unknown) => {
    logged.push({ message, attributes });
  };
  const result = await createCaseLawRefusedCopyReopenTask({
    createRuntime: (options) => {
      const runtime = createScriptBackfillRuntime({
        ...onSuppliedSlot(options, {
          tryAcquire: async () => await Promise.resolve(true),
          release: () => {},
        }),
        readVerdict: async () =>
          await Promise.resolve({ kind: verdict, signals: [] }),
      });
      return {
        ...runtime,
        step: async (work) => {
          if (stepFailure !== undefined) {
            throw stepFailure;
          }
          return await runtime.step(work);
        },
      };
    },
  })({
    db: schedulerDb,
    job,
    dueAt: DueSlot.of(job),
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => {},
    signal: new AbortController().signal,
    logger: { ...logger, info: record, warn: record },
  });
  if (result === undefined) {
    return panic("The task returned no outcome");
  }
  return { ok: result.isOk(), logged };
};

const runTask = async () => {
  const { ok, logged } = await runToOutcome();
  expect(ok).toBe(true);
  return logged;
};

const finished = (reopened: number, partlyRefused = 0, stop = "complete") => ({
  message: "scheduler.case_law_refused_copies_reopened",
  attributes: {
    "caseLawRefusedCopy.reopened": reopened,
    "caseLawRefusedCopy.partlyRefused": partlyRefused,
    "caseLawRefusedCopy.stop": stop,
  },
});

test("a decision with no readable member goes back to the document queue once", async () => {
  const id = await store();
  expect(await pendingIds()).toEqual([]);

  expect(await runTask()).toEqual([finished(1)]);

  expect(await copyOf(id)).toEqual(NO_COPY);
  expect(await db.$count(caseLawCorpusPackRefs)).toBe(0);
  expect(await pendingIds()).toEqual([id]);
  expect(
    await db
      .select({
        decisionId: caseLawIndexJobs.decisionId,
        operation: caseLawIndexJobs.operation,
      })
      .from(caseLawIndexJobs),
  ).toEqual([{ decisionId: id, operation: "withdraw" }]);
  expect(
    await db.select({ counts: systemAuditRuns.counts }).from(systemAuditRuns),
  ).toEqual([{ counts: { reopenedDecisions: 1 } }]);

  expect(await runTask()).toEqual([finished(0)]);
  expect(await db.$count(caseLawIndexJobs)).toBe(1);
});

test("a reopened decision's search projection follows its row", async () => {
  const generation = "case_law_v6";
  const entityId = await store();
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS[generation],
    ),
    status: "serving",
  });
  await transactionScopedDb(db)(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        tx,
        { family: "case_law", entityId },
        generation,
      ),
  );
  const desired = async () =>
    await db
      .select({
        action: corpusIndexProjectionStates.desiredAction,
        fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, entityId));
  expect(await desired()).toMatchObject([{ action: "upsert" }]);

  expect(await runTask()).toEqual([finished(1)]);

  expect(await desired()).toEqual([{ action: "erase", fingerprint: null }]);
});

test("a run goes on from page to page until the walk ends", async () => {
  // Three refusals each, and one decision more than a page can reach.
  const decisions = Math.ceil(CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE / 3) + 1;
  for (let index = 0; index < decisions; index += 1) {
    await store();
  }

  expect(await runTask()).toEqual([finished(decisions)]);

  expect((await pendingIds()).length).toBe(decisions);
});

test.each([
  ["one", ["text"]],
  ["two", ["sections", "ast"]],
] as const)(
  "a decision with %s refused of three members keeps its copy and is logged",
  async (_count, refused) => {
    const id = await store({ refused });
    const before = await copyOf(id);

    expect(await runTask()).toEqual([
      {
        message: "scheduler.case_law_refused_copies_left",
        attributes: { "caseLawRefusedCopy.decisionIds": id },
      },
      finished(0, 1),
    ]);

    expect(await copyOf(id)).toEqual(before);
    expect(await pendingIds()).toEqual([]);
  },
);

test("a retired decision keeps its stored copy", async () => {
  const id = await store();
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: id,
    canonicalDecisionId: await store({ refused: [] }),
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  const before = await copyOf(id);
  expect(await runTask()).toEqual([finished(0)]);
  expect(await copyOf(id)).toEqual(before);
});

// A redacted row is no case: a check constraint keeps it from naming a copy.
const LEFT_ALONE: Record<string, Stored> = {
  "stored again at another address": { names: "new" },
  withdrawn: { row: { textWithdrawnAt: MARKED_AT } },
  "without a document address": { row: { documentUrl: null } },
  "with its text on the row": { row: { fulltext: "Text rozhodnutia." } },
  "with only its sections on the row": { row: { sections: [] } },
  "with only its document tree on the row": {
    row: { documentAst: EMPTY_AST },
  },
  "whose publisher sends documents itself": {
    row: { sourceId: INLINE_SOURCE },
  },
};

test.each(Object.entries(LEFT_ALONE))(
  "a decision %s is left as it is",
  async (_state, stored) => {
    const id = await store(stored);
    const before = await copyOf(id);

    expect(await runTask()).toEqual([finished(0)]);

    expect(await copyOf(id)).toEqual(before);
  },
);

/** Every step of one walk, each in a transaction of its own. */
const walk = async (
  options: Omit<Parameters<typeof reopenRefusedCopiesTx>[1], "after">,
): Promise<RefusedCopyReopenStep[]> => {
  const steps: RefusedCopyReopenStep[] = [];
  let after: SafeId<"caseLawDecision"> | null = null;
  do {
    const cursor: SafeId<"caseLawDecision"> | null = after;
    const step: RefusedCopyReopenStep = await transactionScopedDb(db)(
      async (tx) =>
        await reopenRefusedCopiesTx(tx, { ...options, after: cursor }),
    );
    steps.push(step);
    after = step.cursor;
  } while (after !== null);
  return steps;
};

test("a walk in pages reaches every refused decision past the ones it leaves", async () => {
  const withdrawn = { row: { textWithdrawnAt: MARKED_AT } };
  await store(withdrawn);
  await store(withdrawn);
  const second = await store();
  await store(withdrawn);
  const last = await store();

  // Three refusals each: both full pages end inside a decision's.
  const steps = await walk({ limit: 5 });

  expect(steps.flatMap(({ reopened }) => reopened)).toEqual([second, last]);
  expect(steps.length).toBe(3);
});

test("a step reopens the copies of one source and ends before the next one's", async () => {
  const inline = { row: { sourceId: INLINE_SOURCE } };
  const first = await store();
  const partly = await store({ ...inline, refused: ["text"] });
  const second = await store();
  const other = await store(inline);
  const last = await store();

  const steps = await walk({
    limit: 50,
    adapterKeys: [ADAPTER_KEYS.SK_COURTS, INLINE_ADAPTER_KEY],
  });

  expect(steps).toEqual([
    { cursor: second, reopened: [first, second], partlyRefused: [partly] },
    { cursor: other, reopened: [other], partlyRefused: [] },
    { cursor: null, reopened: [last], partlyRefused: [] },
  ]);
});

type Landing = {
  lands: (id: SafeId<"caseLawDecision">) => SQL;
  names: Record<Member, Copy>;
  /** Whether the step reports the row as one it leaves partly refused. */
  reported: boolean;
};

const LANDING: Record<string, Landing> = {
  "a withdrawal": {
    lands: (id) =>
      sql`UPDATE case_law_decisions SET text_withdrawn_at = now() WHERE id = ${id}::uuid`,
    names: { text: "old", sections: "old", ast: "old" },
    reported: false,
  },
  "a copy stored again": {
    lands: (id) =>
      sql`UPDATE case_law_decisions SET text_s3_key = ${addressOf(id, "new", "text")}, normalized_s3_key = ${addressOf(id, "new", "sections")}, ast_s3_key = ${addressOf(id, "new", "ast")} WHERE id = ${id}::uuid`,
    names: { text: "new", sections: "new", ast: "new" },
    reported: false,
  },
  "a copy stored again in part": {
    lands: (id) =>
      sql`UPDATE case_law_decisions SET text_s3_key = ${addressOf(id, "new", "text")} WHERE id = ${id}::uuid`,
    names: { text: "new", sections: "old", ast: "old" },
    reported: true,
  },
};

test.each(Object.entries(LANDING))(
  "%s that lands before the row lock keeps its row",
  async (_write, { lands, names, reported }) => {
    const id = await store();
    const before = await copyOf(id);

    const step = await transactionScopedDb(db)(async (tx) => {
      let landed = false;
      const racing = new Proxy(tx, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") {
            return value;
          }
          if (key !== "execute") {
            const bound: unknown = value.bind(target);
            return bound;
          }
          // The walk has read the row by its first lock; the other write
          // commits before the lock is granted.
          return async (...args: unknown[]): Promise<unknown> => {
            if (!landed) {
              landed = true;
              await target.execute(lands(id));
            }
            return await Reflect.apply(value, target, args);
          };
        },
      });
      const reopen = await reopenRefusedCopiesTx(racing, {
        after: null,
        limit: 10,
      });
      expect(landed).toBe(true);
      return reopen;
    });

    expect(step.reopened).toEqual([]);
    expect(step.partlyRefused).toEqual(reported ? [id] : []);
    expect(await copyOf(id)).toEqual({
      ...before,
      textKey: addressOf(id, names.text, "text"),
      sectionsKey: addressOf(id, names.sections, "sections"),
      astKey: addressOf(id, names.ast, "ast"),
    });
  },
);

const STOPPED: Record<string, { run: RunOptions; ok: boolean; stop: string }> =
  {
    "the load governor holds back": {
      run: { verdict: "stop" },
      ok: true,
      stop: "held",
    },
    "another writer's lock outlasts": {
      run: {
        stepFailure: new BackfillLockWaitError({
          message: "Backfill batch waited on a lock past its timeout",
          relation: "case_law_sources",
          cause: undefined,
        }),
      },
      ok: true,
      stop: "lockWait",
    },
    "an error ends": {
      run: { stepFailure: new TypeError("Fixture step failure") },
      ok: false,
      stop: "failed",
    },
  };

test.each(Object.entries(STOPPED))(
  "a run %s changes nothing and says why it stopped",
  async (_cause, { run, ok, stop }) => {
    const id = await store();
    const before = await copyOf(id);

    expect(await runToOutcome(run)).toEqual({
      ok,
      logged: [finished(0, 0, stop)],
    });

    expect(await copyOf(id)).toEqual(before);
  },
);
