import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import {
  caseLawDecisions,
  caseLawRemovalReconciliationItems,
  caseLawSources,
} from "@/api/db/schema";
import { reconcilePublisherRemovals } from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import {
  moveBackInvalidRetriesTx,
  removalReconciliationCountsQuery,
  retainClaimedErasureTx,
} from "@/api/lib/legal-search/removal-reconciliation-store";
import { logger } from "@/api/lib/observability/logger";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

const NOW = new Date("2026-12-24T00:00:00Z");
const MINUTE_MS = 60_000;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let sourceId: SafeId<"caseLawSource">;
const logged: { event: string; fields: unknown }[] = [];

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

beforeEach(async () => {
  sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: sourceId,
      adapterKey: `removal-retry-${sourceId}`,
    }),
  );
  logged.length = 0;
  const record = (event: string, fields?: unknown) => {
    logged.push({ event, fields });
  };
  spyOn(logger, "info").mockImplementation(record);
  spyOn(logger, "warn").mockImplementation(record);
});

afterEach(() => {
  mock.restore();
});

afterAll(async () => {
  await client.close();
});

const scopedDb: ReturnType<typeof createIngestionRoleScopedDb> = async (
  callback,
) => await createIngestionRoleScopedDb(db)(callback);

const evidenceOf = (decisionId: SafeId<"caseLawDecision">) =>
  ({
    type: "existing-redaction",
    decisionId,
    sourceId,
    sourceDocumentId: `document-${decisionId}`,
    sourceObservedAt: null,
    sourceObservationOrder: null,
    observedAt: NOW.toISOString(),
  }) as const;

type RetryFixture = {
  /** How long the retry has been due: the longest comes first. */
  dueForMs: number;
  attempts?: number;
  payload?: "valid" | "invalid";
};

/** An accepted erasure whose retry is due. */
const insertRetry = async ({
  dueForMs,
  attempts = 0,
  payload = "valid",
}: RetryFixture) => {
  const id = createSafeId<"caseLawRemovalReconciliationItem">();
  const decisionId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    sourceDocumentId: `document-${decisionId}`,
    caseNumber: `case-${decisionId}`,
    country: "GBR",
    court: "UKSC",
    language: "en",
    redactedAt: NOW,
  });
  await db.insert(caseLawRemovalReconciliationItems).values({
    id,
    sourceId,
    decisionId,
    kind: REMOVAL_RETRY_KIND.ERASURE,
    attempts,
    payload:
      payload === "valid"
        ? {
            type: "pending",
            operation: "erase",
            claim: "accepted",
            decisionId,
            reason: REMOVAL_PENDING_REASON.STORES_PENDING,
            evidence: evidenceOf(decisionId),
          }
        : { type: "of-another-version" },
    nextAttemptAt: new Date(NOW.getTime() - dueForMs),
    lastAttemptAt: new Date(NOW.getTime() - dueForMs),
    lastError: REMOVAL_PENDING_REASON.STORES_PENDING,
  });
  return { id, decisionId };
};

const retryRow = async (id: SafeId<"caseLawRemovalReconciliationItem">) =>
  (
    await db
      .select()
      .from(caseLawRemovalReconciliationItems)
      .where(eq(caseLawRemovalReconciliationItems.id, id))
  ).at(0) ?? panic("The retry is gone");

type Remove = NonNullable<
  Parameters<typeof reconcilePublisherRemovals>[0]["remove"]
>;

type RunLaneOptions = {
  remove?: (decisionId: SafeId<"caseLawDecision">) => Promise<void>;
  signal?: AbortSignal;
  clock?: () => number;
};

/** One run of the lane; every erasure it attempts completes. */
const runLane = async ({
  remove = async () => await Promise.resolve(),
  signal = new AbortController().signal,
  clock = () => 0,
}: RunLaneOptions = {}) => {
  const attempted: string[] = [];
  const removeDecision: Remove = async ({ decisionId }) => {
    attempted.push(decisionId);
    await remove(decisionId);
    return Result.ok({ type: "removed" });
  };
  const result = await reconcilePublisherRemovals({
    publisherGate: getPublisherRequestGate(),
    scopedDb,
    sourceId,
    signal,
    mode: "claimed-erasures",
    now: () => NOW,
    clock,
    remove: removeDecision,
  });
  return { result, attempted };
};

const laneCounts = () =>
  logged.flatMap(({ event, fields }) =>
    event.startsWith("case_law.removal_retries") ? [{ event, fields }] : [],
  );

const pendingRemovals = async () =>
  (
    await scopedDb(
      async (tx) => await removalReconciliationCountsQuery(tx, [sourceId]),
    )
  ).at(0)?.pendingRemovals;

test("an attempt cut off midway moves back its own row and no other", async () => {
  const first = await insertRetry({ dueForMs: 2 * MINUTE_MS });
  const second = await insertRetry({ dueForMs: MINUTE_MS });
  const [firstBefore, secondBefore] = [
    await retryRow(first.id),
    await retryRow(second.id),
  ];
  const stop = new AbortController();

  const cutOff = await runLane({
    signal: stop.signal,
    remove: async () => {
      stop.abort();
      await Promise.resolve();
      stop.signal.throwIfAborted();
    },
  });

  expect(cutOff.result.isErr()).toBe(true);
  expect(cutOff.attempted).toEqual([first.decisionId]);
  expect(await retryRow(first.id)).toEqual({
    ...firstBefore,
    nextAttemptAt: new Date(NOW.getTime() + MINUTE_MS),
    lastAttemptAt: NOW,
  });
  expect(await retryRow(second.id)).toEqual(secondBefore);
  expect(laneCounts()).toEqual([
    {
      event: "case_law.removal_retries",
      fields: {
        sourceId,
        "removalRetries.settled": 0,
        "removalRetries.movedBack": 1,
        "removalRetries.notTried": 1,
      },
    },
  ]);
  expect(await pendingRemovals()).toBe(2);

  expect((await runLane()).attempted).toEqual([second.decisionId]);
});

test("rows a run has no time left for keep their due time", async () => {
  const first = await insertRetry({ dueForMs: 2 * MINUTE_MS });
  // A move by this row's own attempts would put it off by seven days.
  const second = await insertRetry({ dueForMs: MINUTE_MS, attempts: 6 });
  const before = await retryRow(second.id);
  let elapsed = 0;

  const run = await runLane({
    clock: () => elapsed,
    remove: async () => {
      elapsed = 60 * MINUTE_MS;
      await Promise.resolve();
    },
  });

  expect(run.result.isOk()).toBe(true);
  expect(run.attempted).toEqual([first.decisionId]);
  expect(await retryRow(second.id)).toEqual(before);
  expect(laneCounts()).toEqual([
    {
      event: "case_law.removal_retries",
      fields: {
        sourceId,
        "removalRetries.settled": 1,
        "removalRetries.movedBack": 0,
        "removalRetries.notTried": 1,
      },
    },
  ]);
});

test("a retry another worker took over in between is neither moved nor attempted", async () => {
  const first = await insertRetry({ dueForMs: 2 * MINUTE_MS });
  const second = await insertRetry({ dueForMs: MINUTE_MS });

  const run = await runLane({
    remove: async () => {
      await db
        .update(caseLawRemovalReconciliationItems)
        .set({ attempts: 1 })
        .where(eq(caseLawRemovalReconciliationItems.id, second.id));
    },
  });

  expect(run.result.isOk()).toBe(true);
  expect(run.attempted).toEqual([first.decisionId]);
  expect(await retryRow(second.id)).toEqual(
    expect.objectContaining({
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - MINUTE_MS),
    }),
  );
});

test("a retry whose payload cannot be read is moved back whole and stays counted", async () => {
  const invalid = await insertRetry({
    dueForMs: 2 * MINUTE_MS,
    payload: "invalid",
  });
  const behind = await insertRetry({ dueForMs: MINUTE_MS });
  const before = await retryRow(invalid.id);

  const run = await runLane();

  expect(run.result.isOk()).toBe(true);
  expect(run.attempted).toEqual([behind.decisionId]);
  expect(await retryRow(invalid.id)).toEqual({
    ...before,
    attempts: 1,
    nextAttemptAt: new Date(NOW.getTime() + MINUTE_MS),
    lastAttemptAt: NOW,
    lastError: "invalid-payload",
  });
  expect(laneCounts().at(0)).toEqual({
    event: "case_law.removal_retries_invalid",
    fields: { sourceId, "removalRetries.movedBack": 1 },
  });
  expect(await pendingRemovals()).toBe(1);
});

test("moving back no invalid retry moves no retry", async () => {
  const due = await insertRetry({ dueForMs: MINUTE_MS });
  const before = await retryRow(due.id);

  expect(
    await scopedDb(
      async (tx) => await moveBackInvalidRetriesTx(tx, { items: [], now: NOW }),
    ),
  ).toBe(0);
  expect(await retryRow(due.id)).toEqual(before);
});

test.each([
  { claim: "its own retry", own: true, dueInMs: MINUTE_MS },
  { claim: "another erasure", own: false, dueInMs: 0 },
])("a claim by $claim is due in $dueInMs ms", async ({ own, dueInMs }) => {
  const { id, decisionId } = await insertRetry({ dueForMs: -MINUTE_MS });
  const row = await retryRow(id);

  await scopedDb(
    async (tx) =>
      await retainClaimedErasureTx(tx, {
        sourceId,
        decisionId,
        evidence: evidenceOf(decisionId),
        now: NOW,
        retryItem: own
          ? {
              id,
              decisionId,
              attempts: row.attempts,
              payload: {
                type: "pending",
                operation: "erase",
                claim: "accepted",
                decisionId,
                reason: REMOVAL_PENDING_REASON.STORES_PENDING,
                evidence: evidenceOf(decisionId),
              },
            }
          : undefined,
      }),
  );

  expect((await retryRow(id)).nextAttemptAt).toEqual(
    new Date(NOW.getTime() + dueInMs),
  );
});
