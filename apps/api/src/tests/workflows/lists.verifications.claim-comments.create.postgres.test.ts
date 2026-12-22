import { deepStrictEqual } from "node:assert";

import createComment from "@/api/handlers/lists/verifications/claim-comments/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClaimComments } from "@/api/tests/helpers/claim-comment-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createComment,
  "retrying a claim comment stores one private note on the correct passage",
  async (verify, databaseUrl) => {
    await withClaimComments(
      databaseUrl,
      async ({ read, createContext, before, event, target }) => {
        const requestId = createSafeId<"legalReaderAnnotation">();
        const body = "Verify the attendees.";
        const input = (runId: typeof target.verificationRunId) =>
          createTestHandlerContext<Parameters<typeof createComment.handler>[0]>(
            {
              ...createContext(),
              body: {
                runId,
                claimId: target.verificationClaimId,
                requestId,
                body,
              },
            },
          );
        const success = { groupId: null, id: requestId, ids: [requestId] };
        await verify({
          read,
          before,
          refused: input(createSafeId<"legalListVerificationRun">()),
          refusal: { code: 404, response: { message: "Claim not found" } },
          retry: () => input(target.verificationRunId),
          replay: "stored-response",
          success,
          after: {
            ...before,
            author: new Set([
              ...before.author,
              { ...target, id: requestId, body },
            ]),
            events: [
              {
                ...event,
                action: AUDIT_ACTION.CREATE,
                metadata: {
                  ...event.metadata,
                  annotationId: requestId,
                  targetId: target.targetId,
                  targetType: target.targetType,
                  kind: target.kind,
                  spanCount: 1,
                  visibility: target.visibility,
                },
              },
            ],
          },
        });
        // The comment's own requestId also protects callers without an HTTP receipt.
        const saved = await read();
        deepStrictEqual(
          await createComment.handler(input(target.verificationRunId)),
          success,
        );
        deepStrictEqual(await read(), saved);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
