import { describe, expect, test } from "bun:test";

import { coordinationKey } from "@stll/redis-config/keys";

import {
  parseEntityCompletionReply,
  recordEntityCompletion,
  resetCompletionState,
  type WorkflowCompletionKeys,
} from "@/api/lib/workflow/completion-tracking";
import {
  createWorkflowRunRedis,
  type WorkflowRunRedisState,
} from "@/api/tests/helpers/workflow-run-redis";

describe("completion reply validation", () => {
  test("accepts bounded integer progress", () => {
    expect(parseEntityCompletionReply([1, 3, 10])).toEqual({
      matched: true,
      completed: 3,
      total: 10,
    });
  });

  test("fails closed for unmatched and malformed replies", () => {
    for (const reply of [
      [0, 0, 0],
      [1, 3],
      [1, "x", 10],
      [1, 3, "y"],
      [1, -1, 10],
      [1, 11, 10],
      [1, 1, 0],
      null,
      undefined,
      "OK",
    ]) {
      expect(parseEntityCompletionReply(reply)).toEqual({ matched: false });
    }
  });
});

describe("entity completion state", () => {
  // Built through the shared key builder rather than spelled out, so the
  // fixture cannot drift from the hashtag layout the script depends on.
  const runKey = (suffix: string) =>
    coordinationKey({ scope: "workflow-run", slot: "ws_1", suffix });
  const keys = {
    requestId: runKey("request-id"),
    running: runKey("running"),
    completedEntities: runKey("completed-entities"),
    total: runKey("total"),
    transitionalCompleted: runKey("completed"),
    setMode: runKey("set-mode"),
    readVersions: runKey("read-versions"),
  } satisfies WorkflowCompletionKeys;
  const activeRequestId = "req_1";
  const transitionalRunningLockValue = "1";

  const seedActiveRun = (total: number): WorkflowRunRedisState => ({
    strings: new Map([
      [keys.requestId, activeRequestId],
      [keys.running, activeRequestId],
      [keys.total, String(total)],
      [keys.setMode, "1"],
    ]),
    sets: new Map(),
    ttlSec: new Map(),
  });

  const complete = async (
    state: WorkflowRunRedisState,
    entityId: string,
    readVersionId: string | null = null,
  ) =>
    await recordEntityCompletion({
      redis: createWorkflowRunRedis(state),
      keys,
      activeRequestId,
      transitionalRunningLockValue,
      entityId,
      readVersionId,
      runStateTtlSec: 3600,
    });

  test("counts each entity once across retries", async () => {
    const state = seedActiveRun(2);
    expect(await complete(state, "entity_a")).toEqual({
      matched: true,
      completed: 1,
      total: 2,
    });
    expect(await complete(state, "entity_a")).toEqual({
      matched: true,
      completed: 1,
      total: 2,
    });
    expect(await complete(state, "entity_b")).toEqual({
      matched: true,
      completed: 2,
      total: 2,
    });
  });

  test("refreshes the completion set lease", async () => {
    const state = seedActiveRun(1);
    await complete(state, "entity_a");
    expect(state.ttlSec.get(keys.completedEntities)).toBe(3600);
  });

  test("keeps the version of a document only when it was read to its end", async () => {
    const state = seedActiveRun(2);
    await complete(state, "entity_a", "version_a");
    await complete(state, "entity_b");
    expect(state.sets.get(keys.readVersions)).toEqual(new Set(["version_a"]));
    expect(state.ttlSec.get(keys.readVersions)).toBe(3600);

    state.strings.set(keys.requestId, "req_2");
    await complete(state, "entity_c", "version_c");
    expect(state.sets.get(keys.readVersions)).toEqual(new Set(["version_a"]));
  });

  test("clears stale completion members before a new run", async () => {
    const state = seedActiveRun(2);
    state.sets.set(keys.completedEntities, new Set(["stale_a", "stale_b"]));
    state.sets.set(keys.readVersions, new Set(["stale_version"]));
    await resetCompletionState({
      redis: createWorkflowRunRedis(state),
      completedEntitiesKey: keys.completedEntities,
      transitionalCompletedKey: keys.transitionalCompleted,
      readVersionsKey: keys.readVersions,
      setModeKey: keys.setMode,
      runStateTtlSec: 3600,
    });
    expect(state.sets.has(keys.completedEntities)).toBe(false);
    expect(state.sets.has(keys.readVersions)).toBe(false);
    expect(state.strings.get(keys.setMode)).toBe("1");
    expect(await complete(state, "entity_a")).toEqual({
      matched: true,
      completed: 1,
      total: 2,
    });
  });

  test("rejects superseded locks", async () => {
    const superseded = seedActiveRun(2);
    superseded.strings.set(keys.requestId, "req_2");
    superseded.strings.set(keys.running, "req_2");
    expect(await complete(superseded, "entity_a")).toEqual({
      matched: false,
    });
  });

  test("finishes a persisted constant-lock run using its prior counter", async () => {
    const transitional = seedActiveRun(2);
    transitional.strings.set(keys.running, transitionalRunningLockValue);
    transitional.strings.delete(keys.setMode);
    transitional.strings.set(keys.transitionalCompleted, "1");

    expect(await complete(transitional, "entity_b")).toEqual({
      matched: true,
      completed: 2,
      total: 2,
    });
    expect(transitional.ttlSec.get(keys.transitionalCompleted)).toBe(3600);
  });

  test("ignores the old counter for a set-mode run", async () => {
    const state = seedActiveRun(2);
    state.strings.set(keys.transitionalCompleted, "99");

    expect(await complete(state, "entity_a")).toEqual({
      matched: true,
      completed: 1,
      total: 2,
    });
  });

  test("rejects missing or invalid totals before mutating completion", async () => {
    await Promise.all(
      ["0", "invalid"].map(async (total) => {
        const state = seedActiveRun(1);
        state.strings.set(keys.total, total);
        expect(await complete(state, "entity_a")).toEqual({ matched: false });
        expect(state.sets.has(keys.completedEntities)).toBe(false);
      }),
    );
  });
});
