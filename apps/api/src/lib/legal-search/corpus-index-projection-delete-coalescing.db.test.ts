import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  claimCoalescedCorpusProjectionCleanupTx,
  type CoalescedCorpusProjectionCleanupClaim,
  recoverExpiredCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { CORPUS_PROJECTION_DELETE_COALESCING } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The cleanup claim sends an index's due deletes as few engine tasks: it
 * waits for more revisions under its generation's window, sends a whole task
 * at once, and never holds an erasure back. The clock of the window is the
 * claim's `testNow`; every revision is due by the database clock.
 */

const STORED = {
  family: "case_law",
  generation: "case_law_v11",
  indexId: "case_law_v11_cze",
  manifest: CORPUS_INDEX_MANIFESTS.case_law_v11,
} as const;
const QUERY_ONLY = {
  family: "legislation",
  generation: "legislation_v2",
  indexId: "legislation_v2_cze",
  manifest: CORPUS_INDEX_MANIFESTS.legislation_v2,
} as const;
type Target = typeof STORED | typeof QUERY_ONLY;

const MINUTE_MS = 60_000;
const STORED_WINDOW_MS = CORPUS_PROJECTION_DELETE_COALESCING.stored.windowMs;
const QUERY_ONLY_WINDOW_MS =
  CORPUS_PROJECTION_DELETE_COALESCING.query_only.windowMs;
/** Past the database clock, so every seeded revision is due. */
const START = Date.parse("2026-08-01T00:00:00Z");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let nextRevision = 1;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  nextRevision = 1;
  for (const { family, generation, manifest } of [STORED, QUERY_ONLY]) {
    await db.insert(corpusIndexGenerations).values({
      family,
      generation,
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(manifest),
      status: "building",
    });
  }
});

afterEach(async () => {
  await client.close();
});

const uuidOf = (prefix: string, n: number) =>
  `00000000-0000-4000-${prefix}-${n.toString(16).padStart(12, "0")}`;

/** `count` unserved revisions queued for cleanup, due from `dueAtMs`. */
const queueCleanups = async (
  target: Target,
  count: number,
  dueAtMs: number,
): Promise<SafeId<"corpusIndexProjectionIntent">[]> => {
  const first = nextRevision;
  nextRevision += count;
  const due = new Date(dueAtMs).toISOString();
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         append_started_at, append_publish_barrier_at, cleanup_not_before,
         created_at, updated_at)
      SELECT
        ('00000000-0000-4000-e000-' || lpad(to_hex(i), 12, '0'))::uuid,
        '${target.family}', '${target.generation}',
        ('00000000-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
        1, lpad(to_hex(i), 64, 'e'), '${target.indexId}', 'cleanup_pending',
        '${due}'::timestamptz, '${due}'::timestamptz, '${due}'::timestamptz,
        '${due}'::timestamptz + (i || ' microseconds')::interval,
        '${due}'::timestamptz
      FROM generate_series(${first}, ${first + count - 1}) AS i
    `),
  );
  return Array.from({ length: count }, (_, index) =>
    toSafeId<"corpusIndexProjectionIntent">(uuidOf("e000", first + index)),
  );
};

/** The entity of `revision` desires an erasure nothing has applied yet. */
const desireErasure = async (target: Target, revision: string) => {
  const entityId = revision.replace("-e000-", "-8000-");
  const at = new Date(START).toISOString();
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         work_status, created_at, updated_at)
      VALUES ('${target.family}', '${target.generation}', '${entityId}',
        'erase', 2, 'eligible', '${at}', '${at}')
    `),
  );
};

const turn = async (
  target: Target,
  nowMs: number,
): Promise<CoalescedCorpusProjectionCleanupClaim> =>
  await db.transaction(
    async (tx) =>
      await claimCoalescedCorpusProjectionCleanupTx(
        asTestRaw<Transaction>(tx),
        {
          family: target.family,
          generation: target.generation,
          indexId: target.indexId,
          leaseMs: 60_000,
          testNow: new Date(nowMs),
        },
      ),
  );

const requestOf = (claim: CoalescedCorpusProjectionCleanupClaim) =>
  claim.request ?? panic("Expected the turn to send a delete task");

// timeout: seeds and claims thousands of rows in PGlite, with no signal to await.
test("a burst of cleanups goes out as whole tasks, one per window for the rest", async () => {
  // Two hours of minute turns. A burst of a task and a half lands at once,
  // then a trickle every minute.
  const burst = CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS + 1000;
  const queued = new Set(await queueCleanups(STORED, burst, START));
  const sent: { atMs: number; size: number }[] = [];
  for (let minute = 0; minute < 120; minute += 1) {
    const nowMs = START + minute * MINUTE_MS;
    if (minute > 0) {
      for (const revision of await queueCleanups(STORED, 3, nowMs)) {
        queued.add(revision);
      }
    }
    const claim = await turn(STORED, nowMs);
    if (claim.request !== null) {
      expect(claim.request.kind).toBe("coalesced");
      expect(claim.request.indexId).toBe(STORED.indexId);
      expect(claim.request.revisions.length).toBeLessThanOrEqual(
        CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
      );
      for (const revision of claim.request.revisions) {
        expect(queued.delete(revision)).toBe(true);
      }
      sent.push({ atMs: nowMs, size: claim.request.revisions.length });
    } else {
      expect(claim.leases).toEqual([]);
    }
  }
  // The whole task goes at once; the rest of the burst waits its window
  // with the trickle behind it, and so on: at most one task per window
  // besides whole ones, never one per turn.
  expect(sent.at(0)).toEqual({
    atMs: START,
    size: CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
  });
  const partial = sent.filter(
    ({ size }) => size < CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
  );
  expect(partial.map(({ atMs }) => atMs - START)).toEqual([STORED_WINDOW_MS]);
  expect(sent).toHaveLength(2);
  // Nothing is lost: what has not gone out is the last window's trickle.
  expect(queued.size).toBe(3 * (120 - STORED_WINDOW_MS / MINUTE_MS - 1));
}, 600_000);

// timeout: seeds and claims rows in PGlite, with no signal to await.
test("a due erasure goes out on its first turn, ahead of any backlog", async () => {
  const waiting = await queueCleanups(STORED, 20, START);
  const quiet = await turn(STORED, START + MINUTE_MS);
  expect(quiet.dispatch).toEqual({
    type: "coalescing",
    dispatchAt: new Date(START + STORED_WINDOW_MS),
  });
  expect(quiet.request).toBeNull();

  const erased =
    (await queueCleanups(STORED, 1, START + 2 * MINUTE_MS)).at(0) ??
    panic("Expected one revision");
  await desireErasure(STORED, erased);
  const prompt = await turn(STORED, START + 2 * MINUTE_MS);
  expect(prompt.dispatch).toEqual({ type: "dispatch", reason: "erasure" });
  const request = requestOf(prompt);
  expect(request.kind).toBe("erasure");
  // The erasure's task names its entity alone; the backlog keeps its window.
  expect(request.revisions).toEqual([erased]);
  expect((await turn(STORED, START + 3 * MINUTE_MS)).request).toBeNull();
  expect(
    requestOf(
      await turn(STORED, START + STORED_WINDOW_MS),
    ).revisions.toSorted(),
  ).toEqual(waiting.toSorted());
}, 600_000);

// timeout: seeds and claims rows in PGlite, with no signal to await.
test("an erasure behind more than a whole task is not held back by it", async () => {
  const { taskRevisions } = CORPUS_PROJECTION_DELETE_COALESCING.query_only;
  await queueCleanups(QUERY_ONLY, taskRevisions + 72, START);
  const erased =
    (await queueCleanups(QUERY_ONLY, 1, START + MINUTE_MS)).at(0) ??
    panic("Expected one revision");
  await desireErasure(QUERY_ONLY, erased);

  const prompt = await turn(QUERY_ONLY, START + MINUTE_MS);
  expect(prompt.dispatch).toEqual({ type: "dispatch", reason: "erasure" });
  expect(requestOf(prompt).revisions).toEqual([erased]);
  // A query_only task is one settlement chunk.
  const full = await turn(QUERY_ONLY, START + MINUTE_MS);
  expect(full.dispatch).toEqual({ type: "dispatch", reason: "full" });
  expect(requestOf(full).revisions).toHaveLength(taskRevisions);
}, 600_000);

// timeout: seeds, claims and recovers rows in PGlite, with no signal to await.
test("an expired task comes back a page at a time and goes out again as one", async () => {
  const queued = await queueCleanups(STORED, 300, START);
  const first = await turn(STORED, START + STORED_WINDOW_MS);
  expect(requestOf(first).revisions).toHaveLength(300);
  // Its lease (60 s from the claim's clock) is long past by the database's.
  const recoverAt = START + STORED_WINDOW_MS + 2 * MINUTE_MS;
  let recovered = 0;
  for (let page = 0; recovered < 300; page += 1) {
    recovered += (
      await db.transaction(
        async (tx) =>
          await recoverExpiredCorpusProjectionIntentsTx(
            asTestRaw<Transaction>(tx),
            {
              family: STORED.family,
              generation: STORED.generation,
              limit: 128,
              testNow: new Date(recoverAt + page * MINUTE_MS),
            },
          ),
      )
    ).length;
    // Between recovery pages the returned revisions wait their new window.
    expect(
      (await turn(STORED, recoverAt + page * MINUTE_MS)).request,
    ).toBeNull();
  }
  const again = await turn(
    STORED,
    recoverAt + STORED_WINDOW_MS + 2 * MINUTE_MS,
  );
  expect(again.dispatch).toEqual({ type: "dispatch", reason: "aged" });
  expect(requestOf(again).revisions.toSorted()).toEqual(queued.toSorted());
}, 600_000);

// timeout: seeds and claims rows in PGlite, with no signal to await.
test("a query_only generation waits its short window, a stored one its long one", async () => {
  // Nothing queued, or nothing due yet by the database clock: no task.
  expect((await turn(QUERY_ONLY, START)).dispatch).toEqual({ type: "idle" });
  await queueCleanups(QUERY_ONLY, 10, Date.parse("2099-01-01T00:00:00Z"));
  expect((await turn(QUERY_ONLY, START)).dispatch).toEqual({ type: "idle" });
  await queueCleanups(QUERY_ONLY, 10, START);
  await queueCleanups(STORED, 10, START);
  const justBefore = START + QUERY_ONLY_WINDOW_MS - 1;
  expect((await turn(QUERY_ONLY, justBefore)).request).toBeNull();
  expect((await turn(STORED, justBefore)).request).toBeNull();

  const queryOnly = await turn(QUERY_ONLY, START + QUERY_ONLY_WINDOW_MS);
  expect(queryOnly.dispatch).toEqual({ type: "dispatch", reason: "aged" });
  expect(requestOf(queryOnly).revisions).toHaveLength(10);
  expect((await turn(STORED, START + QUERY_ONLY_WINDOW_MS)).request).toBeNull();
  expect(
    requestOf(await turn(STORED, START + STORED_WINDOW_MS)).revisions,
  ).toHaveLength(10);
  expect(QUERY_ONLY_WINDOW_MS).toBeLessThan(STORED_WINDOW_MS);
}, 600_000);
