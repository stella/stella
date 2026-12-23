import { and, asc, eq } from "drizzle-orm";

import { auditLogs, legalListClaimReviewEvents } from "@/api/db/schema";
import createClaimReview from "@/api/handlers/lists/verifications/claim-reviews/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClaimComments } from "@/api/tests/helpers/claim-comment-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createClaimReview,
  "clearing a claim's review note keeps the note in its history and when it was saved",
  async (verify, databaseUrl) => {
    await withClaimComments(databaseUrl, async ({ createContext, target }) => {
      const { scopedDb, user, session, workspaceId } = createContext();
      const {
        verificationClaimId: claimId,
        verificationRunId: runId,
        userId: actorId,
      } = target;
      const savedAt = new Date("2026-01-02T09:00:00Z");
      const saved = { kind: "note" as const, note: "Ask for the minutes." };
      const cleared = { kind: "note" as const, note: "" };
      await scopedDb(async (tx) => {
        await tx.insert(legalListClaimReviewEvents).values({
          id: createSafeId<"legalListClaimReviewEvent">(),
          workspaceId,
          runId,
          claimId,
          kind: saved.kind,
          payload: saved,
          actorId: user.id,
          createdAt: savedAt,
        });
      });
      const input = (
        event: Parameters<typeof createClaimReview.handler>[0]["body"]["event"],
      ) =>
        createTestHandlerContext<
          Parameters<typeof createClaimReview.handler>[0]
        >({ ...createContext(), body: { runId, claimId, event } });

      await verify({
        read: async () =>
          await scopedDb(async (tx) => ({
            history: await tx
              .select({
                claimId: legalListClaimReviewEvents.claimId,
                actorId: legalListClaimReviewEvents.actorId,
                payload: legalListClaimReviewEvents.payload,
              })
              .from(legalListClaimReviewEvents)
              .where(eq(legalListClaimReviewEvents.workspaceId, workspaceId))
              .orderBy(asc(legalListClaimReviewEvents.createdAt))
              .limit(10),
            audited: await tx
              .select({ action: auditLogs.action, runId: auditLogs.resourceId })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, session.activeOrganizationId),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
                  ),
                ),
              ),
          })),
        before: {
          history: [{ claimId, actorId, payload: saved }],
          audited: [],
        },
        refused: input({ kind: "reopen", reason: "It states a date." }),
        refusal: {
          code: 409,
          response: {
            message: "Only a set-aside (not verifiable) claim can be reopened.",
          },
        },
        retry: () => input(cleared),
        replay: "stored-response",
        success: {
          claimId,
          review: {
            status: null,
            statusOrigin: null,
            override: null,
            note: "",
            noteSavedAt: savedAt.toISOString(),
            decidedAt: null,
            decidedBy: null,
            reopened: false,
            recordConflictResolution: null,
            linkedFactIds: [],
            linksChanged: false,
            eventCount: 2,
          },
        },
        after: {
          history: [
            { claimId, actorId, payload: saved },
            { claimId, actorId, payload: cleared },
          ],
          audited: [{ action: AUDIT_ACTION.REVIEW, runId }],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
