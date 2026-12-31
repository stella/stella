import { Result } from "better-result";
import * as v from "valibot";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { kanbanPlacementRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, uuidSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FIELD_VALUE_WRITE_PERMISSIONS,
  upsertFieldContentSchema,
  writeFieldValue,
} from "@/api/lib/fields/write-field";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { updateTaskHandler } from "@/api/lib/tasks/update-task";

const fieldAssignmentSchema = v.object({
  expectedFieldId: v.union([uuidSchema, v.literal("empty")]),
  propertyId: resourceIdSchema("property"),
  content: upsertFieldContentSchema,
});

const transactionSafeDb =
  (tx: Transaction): SafeDb =>
  async (operation) =>
    await Result.tryPromise(async () => await operation(tx));

export const createUpdateKanbanPlacement = ({
  flushSearchRepairs = flushEntitySearchRepairs,
}: {
  flushSearchRepairs?: typeof flushEntitySearchRepairs;
} = {}) =>
  createSafeHandler(
    {
      effect: "write",
      contract: "patch",
      description:
        "Move one entity across writable Kanban axes in one transaction. " +
        "The request may change a task status, up to two property values, or both.",
      permissions: FIELD_VALUE_WRITE_PERMISSIONS,
      accountAccess: ACCOUNT_ACCESS.sandbox,
      realtime: kanbanPlacementRealtimeUpdates,
      mcp: {
        type: "capability",
        reason: "workspace_schema",
        consumesServices: false,
      },
      body: v.object({
        entityId: resourceIdSchema("entity"),
        expectedUpdatedAt: expectedUpdatedAtSchema,
        status: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(32))),
        fields: v.pipe(v.array(fieldAssignmentSchema), v.maxLength(2)),
      }),
    },
    async function* ({
      safeDb,
      workspaceId,
      body,
      user,
      memberRole,
      recordAuditEvent,
    }) {
      if (body.status === undefined && body.fields.length === 0) {
        return Result.err(
          new HandlerError({ status: 400, message: "Kanban move is empty" }),
        );
      }

      const propertyIds = new Set(
        body.fields.map(({ propertyId }) => propertyId),
      );
      if (propertyIds.size !== body.fields.length) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Kanban move contains duplicate properties",
          }),
        );
      }
      const status = body.status;

      yield* Result.await(
        resultTx(safeDb, async (tx) => {
          const txSafeDb = transactionSafeDb(tx);

          if (status !== undefined) {
            const taskResult = await Result.gen(() =>
              updateTaskHandler({
                safeDb: txSafeDb,
                workspaceId,
                userId: user.id,
                recordAuditEvent,
                body: {
                  taskId: body.entityId,
                  status,
                  expectedUpdatedAt: body.expectedUpdatedAt,
                },
              }),
            );
            if (Result.isError(taskResult)) {
              return Result.err(taskResult.error);
            }
          }

          // db-await-in-loop: each assignment runs the full field upsert (validation, audit); the schema caps a move at two
          const fieldResults = await Promise.all(
            body.fields.map(
              async (field) =>
                await Result.gen(() =>
                  writeFieldValue({
                    safeDb: txSafeDb,
                    authority: memberRole,
                    workspaceId,
                    userId: user.id,
                    recordAuditEvent,
                    entityId: body.entityId,
                    propertyId: field.propertyId,
                    content: field.content,
                    expectedFieldId: field.expectedFieldId,
                    flushSearchRepairs: false,
                  }),
                ),
            ),
          );
          const fieldError = fieldResults.find(Result.isError);
          if (fieldError) {
            return Result.err(fieldError.error);
          }
          return Result.ok();
        }),
      );

      if (body.fields.length > 0) {
        flushSearchRepairsAfterCommit({
          flush: flushSearchRepairs,
          ids: [body.entityId],
          context: handlerErrorContext(
            "createUpdateKanbanPlacement.flushSearchRepairs",
          ),
        });
      }
      return Result.ok({});
    },
  );

export default createUpdateKanbanPlacement();
