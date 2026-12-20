import { eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import type { FolioAIEditOperation } from "@stll/folio-core/ai-edits";

import {
  docxSuggestions,
  requestIdempotencyReceipts as receipts,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import resolveSuggestion from "@/api/handlers/docx-suggestions/resolve";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

testWriteWorkflow(
  resolveSuggestion,
  "a lost redline acceptance replays its receipt and another decision leaves the accepted suggestion intact",
  async (verify) => {
    const { testDb, ids } = await getRlsFixture();
    const {
      orgA: organizationId,
      wsA1: workspaceId,
      userA1: userId,
      entityA1: entityId,
    } = ids;
    const suggestionId = createSafeId<"docxSuggestion">();
    const key = `accept-${suggestionId}`;
    const competing = `reject-${suggestionId}`;
    const keys = [key, competing];
    try {
      await testDb.insert(docxSuggestions).values({
        id: suggestionId,
        workspaceId,
        entityId,
        opPayload: {
          id: "redline",
          type: "replaceInBlock",
          blockId: "block-1",
          find: "before",
          replace: "after",
        } satisfies FolioAIEditOperation,
        severity: "medium",
        area: "body",
        status: "pending",
      });
      const input = (
        intent: string,
        decision: "accepted" | "rejected" = "accepted",
      ) =>
        createTestHandlerContext<
          Parameters<typeof resolveSuggestion.handler>[0]
        >({
          request: new Request(
            `https://example.test/v1/docx-suggestions/${workspaceId}/entity/${entityId}/suggestion/${suggestionId}/resolve`,
            {
              method: "PATCH",
              headers: { "Idempotency-Key": intent },
            },
          ),
          route:
            "/v1/docx-suggestions/:workspaceId/entity/:entityId/suggestion/:suggestionId/resolve",
          workspaceId,
          params: { workspaceId, entityId, suggestionId },
          body:
            decision === "accepted"
              ? { status: decision, appliedMode: "direct" }
              : { status: decision },
          user: { id: userId },
          session: { activeOrganizationId: organizationId },
          getActiveWorkspaceIds: async () => [workspaceId],
          getAccessibleWorkspaces: async () => [
            { id: workspaceId, status: "active" },
          ],
          getWorkspaceAccess: async () => ({
            id: workspaceId,
            status: "active",
          }),
          safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
          scopedDb: createScopedDb(
            testDb,
            [workspaceId],
            organizationId,
            userId,
          ),
          audit: NO_AUDIT,
        });
      const read = async () => ({
        suggestions: await testDb
          .select({
            id: docxSuggestions.id,
            status: docxSuggestions.status,
            appliedMode: docxSuggestions.appliedMode,
            resolvedByUserId: docxSuggestions.resolvedByUserId,
          })
          .from(docxSuggestions)
          .where(eq(docxSuggestions.id, suggestionId)),
        receipts: await testDb
          .select({
            key: receipts.idempotencyKey,
            userId: receipts.userId,
            organizationId: receipts.organizationId,
            state: receipts.state,
            code: receipts.responseCode,
            body: receipts.responseBody,
          })
          .from(receipts)
          .where(inArray(receipts.idempotencyKey, keys))
          .orderBy(receipts.idempotencyKey),
      });
      const accepted = {
        id: suggestionId,
        status: "accepted",
        appliedMode: "direct",
        resolvedByUserId: userId,
      };
      const receipt = {
        key,
        userId,
        organizationId,
        state: "completed",
        code: 200,
        body: { updated: true },
      };
      const after = { suggestions: [accepted], receipts: [receipt] };
      await verify({
        read,
        before: {
          suggestions: [
            {
              id: suggestionId,
              status: "pending",
              appliedMode: null,
              resolvedByUserId: null,
            },
          ],
          receipts: [],
        },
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
        after,
      });
      deepStrictEqual(
        await resolveSuggestion.handler(input(competing, "rejected")),
        { updated: false },
      );
      deepStrictEqual(await read(), {
        suggestions: [accepted],
        receipts: [
          receipt,
          { ...receipt, key: competing, body: { updated: false } },
        ],
      });
    } finally {
      await testDb
        .delete(receipts)
        .where(inArray(receipts.idempotencyKey, keys));
      await testDb
        .delete(docxSuggestions)
        .where(eq(docxSuggestions.id, suggestionId));
      await releaseRlsFixture();
    }
  },
);
