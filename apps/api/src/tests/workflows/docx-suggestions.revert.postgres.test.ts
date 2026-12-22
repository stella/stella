import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import type { FolioAIEditOperation } from "@stll/folio-core/ai-edits";

import {
  docxSuggestions,
  requestIdempotencyReceipts as receipts,
} from "@/api/db/schema";
import revertSuggestion from "@/api/handlers/docx-suggestions/revert";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  testPostgresWriteWorkflow,
  verifyStoredResponse,
} from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  revertSuggestion,
  "replaying a redline undo preserves a later decision",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ context, workspaceId, target, userId, scopedDb }) => {
        const suggestionId = createSafeId<"docxSuggestion">();
        const entityId = target.id;
        const key = `undo-${suggestionId}`;
        const accepted = {
          status: "accepted",
          appliedMode: "direct",
          resolvedByUserId: userId,
        } as const;
        await scopedDb(async (tx) => {
          await tx.insert(docxSuggestions).values({
            id: suggestionId,
            workspaceId,
            entityId,
            opPayload: {
              id: "redline",
              type: "deleteBlock",
              blockId: "block",
            } satisfies FolioAIEditOperation,
            severity: "medium",
            area: "body",
            ...accepted,
            resolvedAt: new Date("2026-01-01T00:00:00Z"),
          });
        });
        const input = (intent: string) =>
          createTestHandlerContext<
            Parameters<typeof revertSuggestion.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/docx-suggestions/${workspaceId}/entity/${entityId}/suggestion/${suggestionId}/revert`,
                {
                  method: "PATCH",
                  headers: { "Idempotency-Key": intent },
                },
              ),
              "/v1/docx-suggestions/:workspaceId/entity/:entityId/suggestion/:suggestionId/revert",
            ),
            params: { workspaceId, entityId, suggestionId },
            getActiveWorkspaceIds: async () => [workspaceId],
            getAccessibleWorkspaces: async () => [
              { id: workspaceId, status: "active" },
            ],
            getWorkspaceAccess: async () => ({
              id: workspaceId,
              status: "active",
            }),
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            rows: await tx
              .select({
                status: docxSuggestions.status,
                appliedMode: docxSuggestions.appliedMode,
                resolvedByUserId: docxSuggestions.resolvedByUserId,
              })
              .from(docxSuggestions)
              .where(eq(docxSuggestions.id, suggestionId)),
            receipts: await tx
              .select({
                userId: receipts.userId,
                body: receipts.responseBody,
                state: receipts.state,
              })
              .from(receipts)
              .where(eq(receipts.idempotencyKey, key)),
          }));
        const saved = [{ userId, body: { updated: true }, state: "completed" }];
        await verify({
          read,
          before: { rows: [accepted], receipts: [] },
          refused: input("x".repeat(129)),
          refusal: {
            code: 400,
            response: {
              message: "Idempotency-Key must contain 1 to 128 characters.",
            },
          },
          retry: () => input(key),
          replay: "stored-response",
          success: { updated: true },
          after: {
            rows: [
              { status: "pending", appliedMode: null, resolvedByUserId: null },
            ],
            receipts: saved,
          },
        });
        // A late duplicate must not reopen a redline that has since been reviewed again.
        const later = {
          status: "rejected",
          appliedMode: null,
          resolvedByUserId: userId,
        } as const;
        await scopedDb(async (tx) => {
          await tx
            .update(docxSuggestions)
            .set({ ...later, resolvedAt: new Date("2026-01-02T00:00:00Z") })
            .where(eq(docxSuggestions.id, suggestionId));
        });
        await verifyStoredResponse(await revertSuggestion.handler(input(key)), {
          value: { updated: true },
        });
        deepStrictEqual(await read(), { rows: [later], receipts: saved });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
