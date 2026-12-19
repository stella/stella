import { expect } from "bun:test";
import * as v from "valibot";

import removeAllowedSenderMatter from "@/api/handlers/organization-settings/correspondence/allowed-senders/scope/remove";
import { unwrapStatus } from "@/api/http/status";
import { withAllowedSenderWorkflow } from "@/api/tests/helpers/allowed-sender-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeAllowedSenderMatter,
  "removing a mailbox grant stops filing only for that matter and requires matter-specific scope",
  async (verify, databaseUrl) => {
    await withAllowedSenderWorkflow(
      databaseUrl,
      async ({
        context,
        firmId,
        targetId,
        matterId,
        retained,
        before,
        read,
        event,
      }) => {
        const remove = (senderId: typeof targetId, caller = context()) =>
          createTestHandlerContext<
            Parameters<typeof removeAllowedSenderMatter.handler>[0]
          >({
            ...caller,
            params: v.parse(removeAllowedSenderMatter.config.params, {
              senderId,
            }),
            body: v.parse(removeAllowedSenderMatter.config.body, { matterId }),
          });
        const success = { removed: true };
        const after = {
          ...before,
          grants: new Set(retained),
          filing: { ...before.filing, target: false },
          events: [
            {
              ...event,
              field: "correspondenceAllowedSenderScope",
              change: null,
              removedMatterId: matterId,
            },
          ],
        };
        // An organization-only transaction cannot observe the existing grant.
        expect(
          unwrapStatus(
            await removeAllowedSenderMatter.handler(
              remove(targetId, context(undefined, [])),
            ),
          ),
        ).toEqual({
          code: 404,
          value: { code: "not_found", message: "Matter not found" },
        });
        await verify({
          read,
          before,
          refused: remove(firmId),
          refusal: {
            code: 409,
            response: {
              code: "conflict",
              message:
                "Organization-scoped senders do not have matter-specific scope",
            },
          },
          retry: remove(targetId),
          success,
          after,
        });
        expect(
          unwrapStatus(
            await removeAllowedSenderMatter.handler(remove(targetId)),
          ).value,
        ).toEqual(success);
        expect(await read()).toEqual(after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
