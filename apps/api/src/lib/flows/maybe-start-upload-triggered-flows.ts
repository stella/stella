import { Result, TaggedError } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";
import { uuidV8FromSha256Hex } from "@stll/uuid-codec";

import { flowDefinitions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import {
  deriveFileExtension,
  fileUploadTriggerMatches,
} from "@/api/lib/flows/flow-trigger-logic";
import {
  automatedFlowRunDependencies,
  startAutomatedFlowRun,
} from "@/api/lib/flows/start-automated-flow-run";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedFlowRunId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/**
 * File-upload automation trigger. The USER upload handlers owe it to every new
 * document they create (`uploadFlowsWork`); it starts any enabled flow whose
 * `file-upload` trigger matches the workspace + extension. A repeat finds the
 * runs it already started, one per flow and document.
 *
 * STRUCTURAL LOOP GUARD: the work is owed ONLY by user-facing upload
 * handlers. Documents produced by the `create-document` flow step are written
 * through `createEntityFromBuffer` (see `flow-executor.ts`), which never
 * owes it, so a flow-created document can never re-enter and spawn another
 * run. The guard is call-site separation, not a runtime flag.
 *
 * EXTRACTION RACE: an `ai` step with `includeDocuments` reads
 * `extractedContent`, which `processExtraction` populates asynchronously after
 * the same upload. Step 0 is therefore enqueued with a fixed
 * `FLOW_UPLOAD_TRIGGER_DELAY_MS` delay so extraction usually finishes first.
 * This is a pragmatic best-effort, not a completion-event guarantee: a very
 * large or slow document may still miss its content on the first step. Deferring
 * only the first step keeps later steps prompt.
 *
 * Per-definition skips are settled by `startAutomatedFlowRun`; an error here
 * means a start is still owed.
 */
const FLOW_UPLOAD_TRIGGER_DELAY_MS = 30_000;

export type MaybeStartUploadTriggeredFlowsArgs = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  fileName: string;
};

class UploadFlowsStartError extends TaggedError("UploadFlowsStartError")<{
  message: string;
  cause?: unknown;
}> {}

const uploadFlowRunId = (
  definitionId: SafeId<"flowDefinition">,
  entityId: SafeId<"entity">,
): SafeId<"flowRun"> =>
  brandPersistedFlowRunId(
    uuidV8FromSha256Hex(sha256Hex(`flow.upload.${definitionId}@${entityId}`)),
  );

export const maybeStartUploadTriggeredFlows = async (
  {
    entityId,
    workspaceId,
    organizationId,
    fileName,
  }: MaybeStartUploadTriggeredFlowsArgs,
  database: Pick<SchedulerDb, "query" | "select" | "transaction">,
): Promise<Result<void, UploadFlowsStartError>> => {
  const definitionsResult = await Result.tryPromise({
    try: async () => {
      let definitions: {
        id: (typeof flowDefinitions.$inferSelect)["id"];
        trigger: (typeof flowDefinitions.$inferSelect)["trigger"];
        createdByUserId: (typeof flowDefinitions.$inferSelect)["createdByUserId"];
      }[] = [];
      await withOwnerOrganizationScope(database, organizationId, async (tx) => {
        definitions = await tx
          .select({
            id: flowDefinitions.id,
            trigger: flowDefinitions.trigger,
            createdByUserId: flowDefinitions.createdByUserId,
          })
          .from(flowDefinitions)
          .where(
            and(
              eq(flowDefinitions.organizationId, organizationId),
              eq(flowDefinitions.enabled, true),
              sql`${flowDefinitions.trigger}->>'type' = 'file-upload'`,
            ),
          )
          .limit(LIMITS.flowDefinitionsCount);
      });
      return definitions;
    },
    catch: (cause) => cause,
  });

  if (Result.isError(definitionsResult)) {
    return Result.err(
      new UploadFlowsStartError({
        message: "The organization's flows could not be read",
        cause: definitionsResult.error,
      }),
    );
  }

  const extension = deriveFileExtension(fileName);
  const dependencies = automatedFlowRunDependencies(database);
  let failed = 0;

  for (const definition of definitionsResult.value) {
    if (definition.trigger.type !== "file-upload") {
      continue;
    }
    if (
      !fileUploadTriggerMatches({
        trigger: definition.trigger,
        workspaceId,
        extension,
      })
    ) {
      continue;
    }

    const started = await startAutomatedFlowRun(
      {
        definitionId: definition.id,
        organizationId,
        workspaceId,
        createdByUserId: definition.createdByUserId,
        triggerSource: { type: "file-upload", entityId },
        inputEntityIds: [entityId],
        runId: uploadFlowRunId(definition.id, entityId),
        enqueueDelayMs: FLOW_UPLOAD_TRIGGER_DELAY_MS,
        logContext: {
          definitionId: definition.id,
          workspaceId,
          trigger: "file-upload",
        },
      },
      dependencies,
    );
    // Reported where it failed; the other flows still start.
    failed += started.status === "failed" ? 1 : 0;
  }
  return failed === 0
    ? Result.ok()
    : Result.err(
        new UploadFlowsStartError({
          message: "A flow of this upload did not start",
        }),
      );
};
