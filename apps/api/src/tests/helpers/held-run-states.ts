import { Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import type { getRootWorkflowRunStateStore } from "@/api/lib/workflow/root-run-state-store";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type RunStateStore = ReturnType<typeof getRootWorkflowRunStateStore>;

type HeldRun = {
  requestId: string;
  manifest: unknown;
  targetCount: number;
  completed: Set<string>;
  readVersions: Set<SafeId<"entityVersion">>;
};

type RunKey = { requestId: string; workspaceId: string };

/** The extraction run of each matter, held in memory in place of the shared
 *  store. */
export const heldRunStates = () => {
  const runs = new Map<string, HeldRun>();
  const isCurrent = ({ requestId, workspaceId }: RunKey) =>
    runs.get(workspaceId)?.requestId === requestId;
  const release = async (key: RunKey) =>
    await Promise.resolve(isCurrent(key) && runs.delete(key.workspaceId));
  const nothing = async () => {
    await Promise.resolve();
  };
  const holder = async (workspaceId: string) =>
    await Promise.resolve(runs.get(workspaceId)?.requestId ?? null);

  const store = asTestRaw<RunStateStore>({
    tryClaim: async ({ requestId, workspaceId }: RunKey) => {
      await Promise.resolve();
      if (runs.has(workspaceId)) {
        return false;
      }
      runs.set(workspaceId, {
        requestId,
        manifest: null,
        targetCount: 0,
        completed: new Set(),
        readVersions: new Set(),
      });
      return true;
    },
    isRunning: async (workspaceId: string) =>
      await Promise.resolve(runs.has(workspaceId)),
    getRunningValue: holder,
    getRequestId: holder,
    isCurrentRequest: async (key: RunKey) =>
      await Promise.resolve(isCurrent(key)),
    setRequestId: nothing,
    extendPlanningLease: nothing,
    refreshActiveLease: nothing,
    initializeCompletion: async ({
      manifest,
      targetCount,
      workspaceId,
    }: Pick<HeldRun, "manifest" | "targetCount"> & { workspaceId: string }) => {
      await Promise.resolve();
      const run = runs.get(workspaceId);
      if (run !== undefined) {
        runs.set(workspaceId, { ...run, manifest, targetCount });
      }
    },
    hasCompletedEntity: async ({
      entityId,
      workspaceId,
    }: {
      entityId: string;
      workspaceId: string;
    }) =>
      await Promise.resolve(
        runs.get(workspaceId)?.completed.has(entityId) === true,
      ),
    recordEntityCompletion: async ({
      entityId,
      readVersionId,
      ...key
    }: RunKey & {
      entityId: string;
      readVersionId: SafeId<"entityVersion"> | null;
    }) => {
      await Promise.resolve();
      const run = runs.get(key.workspaceId);
      if (run === undefined || !isCurrent(key)) {
        return { matched: false };
      }
      run.completed.add(entityId);
      if (readVersionId !== null) {
        run.readVersions.add(readVersionId);
      }
      return {
        matched: true,
        completed: run.completed.size,
        total: run.targetCount,
      };
    },
    readReadVersionIds: async (key: RunKey) =>
      await Promise.resolve(
        isCurrent(key)
          ? [...(runs.get(key.workspaceId)?.readVersions ?? [])]
          : null,
      ),
    readFinalizationState: async ({ workspaceId }: RunKey) =>
      await Promise.resolve(
        Result.ok({
          status: "available",
          manifest: runs.get(workspaceId)?.manifest ?? null,
        }),
      ),
    releaseClaim: release,
    endRun: release,
  });
  return { running: () => new Set(runs.keys()), store };
};
