import { panic } from "better-result";

import { COMPLETE_ENTITY_SCRIPT } from "@/api/lib/workflow/completion-tracking";
import {
  END_RUN_SCRIPT,
  RELEASE_CLAIM_SCRIPT,
} from "@/api/lib/workflow/run-state-store";

export type WorkflowRunRedisState = {
  strings: Map<string, string>;
  sets: Map<string, Set<string>>;
  ttlSec: Map<string, number>;
};

const arg = (args: readonly string[], index: number): string =>
  args.at(index) ?? panic(`Missing Redis argument at index ${index}`);

const completeEntity = (
  state: WorkflowRunRedisState,
  args: readonly string[],
) => {
  const requestIdKey = arg(args, 2);
  const runningKey = arg(args, 3);
  const completedEntitiesKey = arg(args, 4);
  const totalKey = arg(args, 5);
  const transitionalCompletedKey = arg(args, 6);
  const setModeKey = arg(args, 7);
  const readVersionsKey = arg(args, 8);
  const activeRequestId = arg(args, 9);
  const transitionalRunningLockValue = arg(args, 10);
  const entityId = arg(args, 11);
  const runStateTtlSec = Number(arg(args, 12));
  const readVersionId = arg(args, 13);

  if (
    state.strings.get(requestIdKey) !== activeRequestId ||
    (state.strings.get(runningKey) !== activeRequestId &&
      state.strings.get(runningKey) !== transitionalRunningLockValue)
  ) {
    return [0, 0, 0];
  }
  const total = Number(state.strings.get(totalKey));
  if (!Number.isFinite(total) || total < 1) {
    return [0, 0, 0];
  }

  const completed = state.sets.get(completedEntitiesKey) ?? new Set<string>();
  completed.add(entityId);
  state.sets.set(completedEntitiesKey, completed);
  state.ttlSec.set(completedEntitiesKey, runStateTtlSec);
  if (readVersionId !== "") {
    const readVersions = state.sets.get(readVersionsKey) ?? new Set<string>();
    readVersions.add(readVersionId);
    state.sets.set(readVersionsKey, readVersions);
    state.ttlSec.set(readVersionsKey, runStateTtlSec);
  }
  let completedCount = completed.size;
  if (state.strings.has(setModeKey)) {
    state.ttlSec.set(setModeKey, runStateTtlSec);
  } else {
    completedCount += Number(state.strings.get(transitionalCompletedKey)) || 0;
    state.ttlSec.set(transitionalCompletedKey, runStateTtlSec);
  }
  return [1, Math.min(completedCount, total), total];
};

/** The commands and scripts a workflow run's state uses, held in memory. */
export const createWorkflowRunRedis = (state: WorkflowRunRedisState) => {
  const remove = (keys: readonly string[]) => {
    for (const key of keys) {
      state.strings.delete(key);
      state.sets.delete(key);
      state.ttlSec.delete(key);
    }
  };
  return {
    send: async (command: string, args: string[]): Promise<unknown> => {
      await Promise.resolve();
      const key = arg(args, 0);
      switch (command) {
        case "DEL":
          remove(args);
          return args.length;
        case "GET":
          return state.strings.get(key) ?? null;
        case "SMEMBERS":
          return [...(state.sets.get(key) ?? [])];
        case "SISMEMBER":
          return state.sets.get(key)?.has(arg(args, 1)) ? 1 : 0;
        case "SCARD":
          return state.sets.get(key)?.size ?? 0;
        case "EXPIRE":
          state.ttlSec.set(key, Number(arg(args, 1)));
          return 1;
        case "SET":
          if (args.includes("NX") && state.strings.has(key)) {
            return null;
          }
          state.strings.set(key, arg(args, 1));
          if (args.includes("EX")) {
            state.ttlSec.set(key, Number(arg(args, args.indexOf("EX") + 1)));
          }
          return "OK";
        case "EVAL":
          if (key === COMPLETE_ENTITY_SCRIPT) {
            return completeEntity(state, args);
          }
          if (key === RELEASE_CLAIM_SCRIPT) {
            return state.strings.get(arg(args, 2)) === arg(args, 3) &&
              state.strings.delete(arg(args, 2))
              ? 1
              : 0;
          }
          if (key === END_RUN_SCRIPT) {
            const running = state.strings.get(arg(args, 2));
            const requestId = args.at(-2);
            if (
              running !== requestId &&
              (running !== args.at(-1) ||
                state.strings.get(arg(args, 3)) !== requestId)
            ) {
              return 0;
            }
            remove(args.slice(2, -2));
            return 1;
          }
          return panic("Unexpected Redis script");
        default:
          return panic(`Unexpected Redis command: ${command}`);
      }
    },
  };
};
