import { expect, test } from "bun:test";

import {
  canTransitionCorpusIndexIntent,
  CORPUS_INDEX_APPEND_PRODUCING_INTENT_STATUSES,
  CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES,
  CORPUS_INDEX_DELETING_INTENT_STATUSES,
  CORPUS_INDEX_INTENT_APPEND_GATE,
  CORPUS_INDEX_INTENT_LAUNCH_DISPOSITION,
  CORPUS_INDEX_INTENT_STATUSES,
  CORPUS_INDEX_INTENT_TRANSITIONS,
  CORPUS_INDEX_NEVER_ACCEPTED_TRANSITIONS,
  CORPUS_INDEX_QUIESCENT_INTENT_STATUSES,
  type CorpusIndexDesiredProjection,
  type CorpusIndexIntentStatus,
  corpusIndexIntentStatusAfterUnknownAppend,
  isCorpusIndexIntentOutstanding,
  isCorpusIndexProjectionConverged,
} from "@/api/lib/legal-search/corpus-index-projection-contract";

// Treating retained cleanup as terminal would let unresolved revisions launch.
test("every intent lifecycle state has its required launch disposition", () => {
  const expected = {
    reserved: "blocking",
    append_started: "blocking",
    append_committed: "blocking",
    applied: "census_required",
    cleanup_pending: "blocking",
    cleanup_started: "blocking",
    cleanup_committed: "blocking",
    cleanup_stalled: "blocking",
    settled: "terminal",
    cancelled: "terminal",
    withdrawn: "terminal",
  } as const satisfies Record<
    CorpusIndexIntentStatus,
    "blocking" | "census_required" | "terminal"
  >;
  expect(Object.keys(expected).toSorted()).toEqual(
    [...CORPUS_INDEX_INTENT_STATUSES].toSorted(),
  );
  expect(CORPUS_INDEX_INTENT_LAUNCH_DISPOSITION).toEqual(expected);
  for (const status of CORPUS_INDEX_INTENT_STATUSES) {
    expect(
      isCorpusIndexIntentOutstanding({
        status,
        revision: "0198e331-e578-7000-8000-000000000001",
        appliedRevision: "0198e331-e578-7000-8000-000000000001",
      }),
    ).toBe(expected[status] === "blocking");
  }
});

test("intent transitions are total and never reuse an uncertain append", () => {
  expect(Object.keys(CORPUS_INDEX_INTENT_TRANSITIONS).toSorted()).toEqual(
    [...CORPUS_INDEX_INTENT_STATUSES].toSorted(),
  );
  expect(canTransitionCorpusIndexIntent("reserved", "append_started")).toBe(
    true,
  );
  expect(canTransitionCorpusIndexIntent("append_started", "reserved")).toBe(
    false,
  );
  expect(corpusIndexIntentStatusAfterUnknownAppend("append_started")).toBe(
    "cleanup_pending",
  );
  expect(corpusIndexIntentStatusAfterUnknownAppend("append_committed")).toBe(
    "cleanup_pending",
  );
  expect(corpusIndexIntentStatusAfterUnknownAppend("reserved")).toBe(
    "reserved",
  );
});

test("cleanup retries until one retired revision settles", () => {
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.applied).toEqual(["cleanup_pending"]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.cleanup_pending).toEqual([
    "cleanup_started",
    "applied",
    "withdrawn",
  ]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.cleanup_started).toEqual([
    "cleanup_pending",
    "cleanup_committed",
  ]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.cleanup_committed).toEqual([
    "settled",
    "cleanup_pending",
    "cleanup_stalled",
  ]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.cleanup_stalled).toEqual([
    "cleanup_pending",
  ]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.settled).toEqual(["cleanup_pending"]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.cancelled).toEqual([]);
});

test("a withdrawal is never taken from an applied revision's history, and only a census reopens it", () => {
  const into = CORPUS_INDEX_INTENT_STATUSES.filter((from) =>
    canTransitionCorpusIndexIntent(from, "withdrawn"),
  );
  expect(into).toEqual([
    "append_started",
    "append_committed",
    "cleanup_pending",
  ]);
  // From cleanup the guard admits only a revision the engine never accepted,
  // so a copy a state once named never leaves cleanup this way.
  expect(
    Object.entries(CORPUS_INDEX_NEVER_ACCEPTED_TRANSITIONS).filter(
      ([, targets]) => targets.length > 0,
    ),
  ).toEqual([["cleanup_pending", ["withdrawn"]]]);
  expect(CORPUS_INDEX_INTENT_TRANSITIONS.withdrawn).toEqual([
    "cleanup_pending",
  ]);
});
test("an applied intent is quiet only when authoritative state references it", () => {
  const revision = "0198e331-e578-7000-8000-000000000001";
  expect(
    isCorpusIndexIntentOutstanding({
      status: "applied",
      revision,
      appliedRevision: revision,
    }),
  ).toBe(false);
  expect(
    isCorpusIndexIntentOutstanding({
      status: "applied",
      revision,
      appliedRevision: null,
    }),
  ).toBe(true);
  expect(
    isCorpusIndexIntentOutstanding({
      status: "applied",
      revision,
      appliedRevision: "0198e331-e578-7000-8000-000000000002",
    }),
  ).toBe(true);
  expect(
    isCorpusIndexIntentOutstanding({
      status: "settled",
      revision,
      appliedRevision: null,
    }),
  ).toBe(false);
});

test("convergence requires desired state, epoch, fingerprint, and quiet intents", () => {
  const desired = {
    action: "upsert",
    epoch: 8n,
    fingerprint: "a".repeat(64),
    indexId: "case_law_v5_cs_sk",
  } as const satisfies CorpusIndexDesiredProjection;
  const applied = {
    ...desired,
    revision: "0198e331-e578-7000-8000-000000000001",
  };

  expect(
    isCorpusIndexProjectionConverged({
      desired,
      applied,
      outstandingIntentCount: 0,
    }),
  ).toBe(true);
  expect(
    isCorpusIndexProjectionConverged({
      desired,
      applied,
      outstandingIntentCount: 1,
    }),
  ).toBe(false);
  expect(
    isCorpusIndexProjectionConverged({
      desired,
      applied: { ...applied, epoch: 7n },
      outstandingIntentCount: 0,
    }),
  ).toBe(false);
  expect(
    isCorpusIndexProjectionConverged({
      desired,
      applied: { ...applied, fingerprint: "b".repeat(64) },
      outstandingIntentCount: 0,
    }),
  ).toBe(false);
  expect(
    isCorpusIndexProjectionConverged({
      desired,
      applied: { ...applied, indexId: "case_law_v5_eu" },
      outstandingIntentCount: 0,
    }),
  ).toBe(false);
});

test("an erased entity converges without an index revision", () => {
  expect(
    isCorpusIndexProjectionConverged({
      desired: { action: "erase", epoch: 11n },
      applied: { action: "erase", epoch: 11n },
      outstandingIntentCount: 0,
    }),
  ).toBe(true);
  expect(
    isCorpusIndexProjectionConverged({
      desired: { action: "erase", epoch: 11n },
      applied: { action: "missing" },
      outstandingIntentCount: 0,
    }),
  ).toBe(false);
});

// A stored-revision append may run beside exactly the revisions being deleted:
// never beside one that can still create or expose a copy, and never past a
// stall an operator owns. Only a delete the engine committed is told apart:
// its revision can no longer be written whole, only removed.
test("the append gate lets a new revision pass only a delete in flight", () => {
  expect(CORPUS_INDEX_INTENT_APPEND_GATE).toEqual({
    reserved: "holds",
    append_started: "holds",
    append_committed: "holds",
    applied: "holds",
    cleanup_pending: "deleting",
    cleanup_started: "deleting",
    cleanup_committed: "delete_committed",
    cleanup_stalled: "holds",
    settled: "quiescent",
    cancelled: "quiescent",
    withdrawn: "quiescent",
  });
  expect(CORPUS_INDEX_DELETING_INTENT_STATUSES).toEqual([
    "cleanup_pending",
    "cleanup_started",
  ]);
  expect(CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES).toEqual([
    "cleanup_committed",
  ]);
  const gated = (disposition: string) =>
    CORPUS_INDEX_INTENT_STATUSES.filter(
      (status) => CORPUS_INDEX_INTENT_APPEND_GATE[status] === disposition,
    ).toSorted();
  expect(gated("quiescent")).toEqual(
    [...CORPUS_INDEX_QUIESCENT_INTENT_STATUSES].toSorted(),
  );
  for (const status of CORPUS_INDEX_APPEND_PRODUCING_INTENT_STATUSES) {
    expect(CORPUS_INDEX_INTENT_APPEND_GATE[status]).toBe("holds");
  }
  // The launch probe is unchanged: a delete in flight still blocks a launch.
  for (const status of [
    ...CORPUS_INDEX_DELETING_INTENT_STATUSES,
    ...CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES,
  ]) {
    expect(CORPUS_INDEX_INTENT_LAUNCH_DISPOSITION[status]).toBe("blocking");
  }
});
