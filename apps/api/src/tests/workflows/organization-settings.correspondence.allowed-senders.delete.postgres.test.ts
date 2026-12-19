import { expect } from "bun:test";
import * as v from "valibot";

import revokeAllowedSender from "@/api/handlers/organization-settings/correspondence/allowed-senders/delete";
import { unwrapStatus } from "@/api/http/status";
import { withAllowedSenderWorkflow } from "@/api/tests/helpers/allowed-sender-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  revokeAllowedSender,
  "revoking a shared mailbox stops filing across matters and retains approval history",
  async (verify, databaseUrl) => {
    await withAllowedSenderWorkflow(
      databaseUrl,
      async ({ context, memberId, targetId, before, read, event }) => {
        const revoke = (actor?: typeof memberId) =>
          createTestHandlerContext<
            Parameters<typeof revokeAllowedSender.handler>[0]
          >({
            ...context(actor),
            params: v.parse(revokeAllowedSender.config.params, {
              senderId: targetId,
            }),
          });
        const success = { id: targetId, revoked: true };
        const after = {
          ...before,
          approvals: new Set(
            [...before.approvals].map((row) => ({
              ...row,
              revoked: row.id === targetId,
            })),
          ),
          filing: { ...before.filing, target: false, otherMatter: false },
          events: [
            {
              ...event,
              field: "correspondenceAllowedSender",
              change: "revoked",
              removedMatterId: null,
            },
          ],
        };
        await verify({
          read,
          before,
          refused: revoke(memberId),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: revoke(),
          success,
          after,
        });
        expect(
          unwrapStatus(await revokeAllowedSender.handler(revoke())).value,
        ).toEqual(success);
        expect(await read()).toEqual(after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
