import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { cellMetadata } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { playbookRunFailureDetails } from "@/api/lib/document-review/playbook-run-refusal";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { requestExtractionRunStore } from "@/api/lib/extraction-runs/request-run-store";
import { isWorkflowRunning, startWorkflow } from "@/api/lib/workflow-queue";
import { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import { columnRunRefusal } from "@/api/lib/workflow/materialize-playbook-run";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Re-run the AI extraction for one cell, meaning one document's value for " +
    "one AI column, in a matter. Refused when the property is not " +
    "AI-extracted, when the document is read-only, when the cell is locked, " +
    "and while another workflow is already running in the matter.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  body: v.object({
    entityId: resourceIdSchema("entity"),
    propertyId: resourceIdSchema("property"),
  }),
} satisfies WorkspaceHandlerConfig;

const cellRetry = createSafeHandler(
  config,
  async function* ({
    workspaceId,
    session,
    user,
    scopedDb,
    safeDb,
    body,
    getOrgAISettings,
  }) {
    const { entityId, propertyId } = body;

    const preflight = yield* Result.await(
      safeDb(async (tx) => {
        const property = await tx.query.properties.findFirst({
          columns: { id: true, tool: true },
          where: {
            id: { eq: propertyId },
            workspaceId: { eq: workspaceId },
          },
        });
        if (!property) {
          return { status: "property-not-found" as const };
        }
        if (property.tool.type !== "ai-model") {
          return { status: "not-ai-extracted" as const };
        }

        const entity = await tx.query.entities.findFirst({
          columns: { id: true, currentVersionId: true, readOnly: true },
          where: {
            id: { eq: entityId },
            workspaceId: { eq: workspaceId },
          },
        });
        if (!entity?.currentVersionId) {
          return { status: "entity-not-found" as const };
        }
        if (entity.readOnly) {
          return { status: "read-only" as const };
        }

        // Fail fast on locked cells so the user sees an explicit 409
        // instead of a silent no-op (the worker also skips locked cells
        // inside `processOneBatch`, so omitting this check would still be
        // safe — just user-hostile).
        const lockedRows = await tx
          .select({ metadata: cellMetadata.metadata })
          .from(cellMetadata)
          .where(
            and(
              eq(cellMetadata.entityVersionId, entity.currentVersionId),
              eq(cellMetadata.propertyId, propertyId),
            ),
          );
        if (lockedRows.at(0)?.metadata.locked === true) {
          return { status: "locked" as const };
        }

        const refusal = await columnRunRefusal({
          tx,
          workspaceId,
          organizationId: session.activeOrganizationId,
          propertyIds: [propertyId],
        });
        return refusal === null
          ? { status: "ready" as const }
          : { status: "column-refused" as const, refusal };
      }),
    );

    if (preflight.status === "property-not-found") {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Property not found in workspace",
        }),
      );
    }
    if (preflight.status === "not-ai-extracted") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Property is not AI-extracted",
        }),
      );
    }
    if (preflight.status === "entity-not-found") {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Entity not found in workspace",
        }),
      );
    }
    if (preflight.status === "read-only") {
      return Result.err(
        new HandlerError({
          status: 409,
          message: "Entity is read-only",
        }),
      );
    }
    if (preflight.status === "locked") {
      return Result.err(
        new HandlerError({ status: 409, message: "Cell is locked" }),
      );
    }
    if (preflight.status === "column-refused") {
      return Result.err(
        new HandlerError(playbookRunFailureDetails(preflight.refusal)),
      );
    }

    const authorized = await authorizeExtractionStart({
      db: scopedDb,
      getOrgAISettings,
      organizationId: session.activeOrganizationId,
      serviceTier: "standard",
      userId: user.id,
      workspaceId,
    });
    if (Result.isError(authorized)) {
      return Result.err(authorized.error.answer);
    }

    // Reject upfront when a workspace-wide workflow is already
    // running. Catches the common case without mutating the cell so
    // the user can retry once the workflow finishes. (A startWorkflow
    // call racing in afterwards is still handled below.)
    if (await isWorkflowRunning(workspaceId)) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "workflow_already_running",
          message: "A workflow is already running in this matter",
        }),
      );
    }

    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await startWorkflow({
            authority: authorized.value,
            scopedDb,
            entityIds: [entityId],
            propertyIds: [propertyId],
            extractionRunStore: requestExtractionRunStore,
            // Answered 409 below, so it must not run later as well.
            whenBusy: "refuse",
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );

    if (
      result.status === "already-running" ||
      result.status === "refused" ||
      result.status === "waiting-list-full"
    ) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "workflow_already_running",
          message: "A workflow is already running in this matter",
        }),
      );
    }
    if (result.status === "failed") {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to enqueue retry",
        }),
      );
    }

    return Result.ok(result);
  },
);

export default cellRetry;
