/**
 * Records a write to SharePoint a member asked for and hands it to a worker.
 * The upload takes minutes for a large file, longer than a request may wait.
 */
import { panic, type Result } from "better-result";

import {
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { sharepointWriteRuns } from "@/api/db/schema";
import type { NewFileFolder } from "@/api/handlers/sharepoint/sync/save-as-new-file";
import { handoffCommittedSharepointWriteRun } from "@/api/handlers/sharepoint/write-runs/run-queue";
import { detached } from "@/api/lib/analytics/capture";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

export const WRITE_RUN_START_REALTIME = noResourceSetUpdates(
  "The run's worker announces the document once the write has ended.",
);

type SharepointWrite =
  | {
      kind: typeof SHAREPOINT_WRITE_RUN_KIND.create;
      fileName: string;
      folder: NewFileFolder;
      accessWarningConfirmed: boolean;
    }
  | { kind: typeof SHAREPOINT_WRITE_RUN_KIND.update };

const folderColumns = (folder: NewFileFolder) => {
  switch (folder.type) {
    case "folder":
      return { driveId: folder.driveId, parentItemId: folder.parentItemId };
    case "beside":
      return { driveId: folder.driveId, siblingItemId: folder.siblingItemId };
    default:
      folder satisfies never;
      return panic("Unhandled SharePoint folder");
  }
};

const writeColumns = (write: SharepointWrite) => {
  switch (write.kind) {
    case SHAREPOINT_WRITE_RUN_KIND.create:
      return {
        kind: write.kind,
        fileName: write.fileName,
        accessWarningConfirmed: write.accessWarningConfirmed,
        ...folderColumns(write.folder),
      };
    case SHAREPOINT_WRITE_RUN_KIND.update:
      return { kind: write.kind };
    default:
      write satisfies never;
      return panic("Unhandled SharePoint write");
  }
};

type StartSharepointWriteRunOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  entityId: SafeId<"entity">;
  /** The version the member sees as current; the run sends no other. */
  entityVersionId: SafeId<"entityVersion">;
  write: SharepointWrite;
};

type StartedRun = {
  run: {
    id: SafeId<"sharepointWriteRun">;
    status: typeof SHAREPOINT_WRITE_RUN_STATUS.queued;
  };
};

export const startSharepointWriteRun = async ({
  safeDb,
  organizationId,
  workspaceId,
  userId,
  entityId,
  entityVersionId,
  write,
}: StartSharepointWriteRunOptions): Promise<
  Result<StartedRun, SafeDbError>
> => {
  const runId = createSafeId<"sharepointWriteRun">();
  const inserted = await safeDb(async (tx) => {
    // audit: skip - the run is the write's own record; its worker audits what it did to the document
    await tx.insert(sharepointWriteRuns).values({
      id: runId,
      organizationId,
      workspaceId,
      entityId,
      entityVersionId,
      requestedBy: userId,
      ...writeColumns(write),
    });
    afterCommit(() => {
      // recovered-by: sharepoint.reconcileWriteRuns
      detached(
        async () =>
          await handoffCommittedSharepointWriteRun({
            runId,
            organizationId,
            workspaceId,
            userId,
          }),
        "sharepoint.write-run-handoff",
      );
    });
  });
  return inserted.map(() => ({
    run: { id: runId, status: SHAREPOINT_WRITE_RUN_STATUS.queued },
  }));
};
