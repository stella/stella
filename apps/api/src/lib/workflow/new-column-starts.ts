import { TaggedError } from "better-result";

import { captureError, detached } from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isWorkflowRunning } from "@/api/lib/workflow-queue";

class NewColumnStartNotKeptError extends TaggedError(
  "NewColumnStartNotKeptError",
)<{ message: string }> {}

type NewColumnStartArgs = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  /** The columns a run computes; none keeps nothing. */
  propertyIds: readonly SafeId<"property">[];
  recordAuditEvent: AuditRecorder;
};

/**
 * Columns created while a run holds the matter are not in its plan, and it is
 * the next run they are promised to: keep a start for them. In an idle matter
 * they wait for the run someone asks for, as they always do.
 */
export const keepStartForNewColumns = async (
  { propertyIds, ...request }: NewColumnStartArgs,
  {
    isRunning = isWorkflowRunning,
    keep = requestExtractionRunStore.waitingStarts.keep,
  }: {
    isRunning?: typeof isWorkflowRunning;
    keep?: typeof requestExtractionRunStore.waitingStarts.keep;
  } = {},
): Promise<void> => {
  if (propertyIds.length === 0 || !(await isRunning(request.workspaceId))) {
    return;
  }
  const kept = await keep({
    ...request,
    entityIds: null,
    propertyIds,
    serviceTier: "standard",
  });
  if (kept === "full") {
    captureError(
      new NewColumnStartNotKeptError({
        message: "The matter keeps no more waiting workflow starts",
      }),
      handlerErrorContext("new-column-starts.full", {
        workspaceId: request.workspaceId,
      }),
    );
  }
};

/** Once the columns are committed; the request does not wait for it. */
export const startNewColumnsAfterCommit = (args: NewColumnStartArgs): void => {
  afterCommit(() => {
    detached(
      async () => await keepStartForNewColumns(args),
      "new-column-starts.keep",
    );
  });
};
