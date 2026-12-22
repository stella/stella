import * as v from "valibot";

import addAllowedSenderMatter from "@/api/handlers/organization-settings/correspondence/allowed-senders/scope/add";
import { withAllowedSenderWorkflow } from "@/api/tests/helpers/allowed-sender-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  addAllowedSenderMatter,
  "granting a mailbox another matter preserves existing filing access and records one change across retries",
  async (verify, databaseUrl) => {
    await withAllowedSenderWorkflow(
      databaseUrl,
      async ({
        context,
        firmId,
        siblingId,
        otherMatterId,
        before,
        read,
        event,
      }) => {
        const grant = (senderId: typeof siblingId) =>
          createTestHandlerContext<
            Parameters<typeof addAllowedSenderMatter.handler>[0]
          >({
            ...context(),
            params: v.parse(addAllowedSenderMatter.config.params, {
              senderId,
            }),
            body: v.parse(addAllowedSenderMatter.config.body, {
              matterId: otherMatterId,
            }),
          });
        await verify({
          read,
          before,
          refused: grant(firmId),
          refusal: {
            code: 409,
            response: {
              message:
                "Organization-scoped senders do not have matter-specific scope",
            },
          },
          retry: () => grant(siblingId),
          replay: "same-success",
          success: { added: true },
          after: {
            ...before,
            grants: new Set([
              ...before.grants,
              { allowedSenderId: siblingId, workspaceId: otherMatterId },
            ]),
            filing: { ...before.filing, siblingOtherMatter: true },
            events: [
              {
                ...event,
                allowedSenderId: siblingId,
                field: "correspondenceAllowedSenderScope",
                change: null,
                removedMatterId: null,
                addedMatterId: otherMatterId,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
