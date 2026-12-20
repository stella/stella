import { setSystemTime } from "bun:test";

import update from "@/api/handlers/organization-settings/billing-drafts/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withBillingDrafts } from "@/api/tests/helpers/billing-drafts-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "saving billing drafts consumes the revision even when two sessions save in the same clock tick",
  async (verify, databaseUrl) => {
    await withBillingDrafts(
      databaseUrl,
      async ({
        start,
        read,
        input,
        organizationId,
        userId,
        verifyClockRollback,
      }) => {
        const expectedUpdatedAt = start.toISOString();
        const updatedAt = new Date(start.getTime() + 1);
        const edit = (
          body: Parameters<typeof update.handler>[0]["body"],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...input(compete),
            body,
          });
        setSystemTime(start);
        try {
          await verify({
            read,
            before: {
              settings: [{ mode: "enabled", minimum: 6, updatedAt: start }],
              events: [],
            },
            refused: edit({
              expectedUpdatedAt: new Date(0).toISOString(),
              mode: "disabled",
            }),
            refusal: {
              code: 409,
              response: {
                message: "Billing draft settings changed; reload and try again",
              },
            },
            retry: edit(
              { expectedUpdatedAt, mode: "disabled" },
              async () =>
                await update.handler(
                  edit({ expectedUpdatedAt, mode: "enabled" }),
                ),
            ),
            success: { updated: true, updatedAt: updatedAt.toISOString() },
            after: {
              settings: [{ mode: "disabled", minimum: 6, updatedAt }],
              events: [
                {
                  userId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                  resourceId: organizationId,
                  changes: {
                    aiBillingDraftsMode: { old: "enabled", new: "disabled" },
                  },
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
        await verifyClockRollback();
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
