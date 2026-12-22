import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { correspondenceAllowedSenderMatters } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockSharedMailboxSender } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const bodySchema = v.object({ matterId: resourceIdSchema("workspace") });
const paramsSchema = v.object({
  senderId: resourceIdSchema("correspondenceAllowedSender"),
});
const config = {
  effect: "write",
  contract: "patch",
  description: "Remove one matter from a shared mailbox sender's filing scope.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: {
    type: "capability",
    reason: "correspondence",
    consumesServices: false,
  },
  params: paramsSchema,
  body: bodySchema,
} satisfies HandlerConfig;

const removeAllowedSenderMatter = createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, recordAuditEvent }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const sender = await lockSharedMailboxSender(tx, {
          organizationId: session.activeOrganizationId,
          senderId: params.senderId,
        });
        if (!sender) {
          return { kind: "missing_sender" as const };
        }

        if (sender.scope !== "matters") {
          return { kind: "organization_scope" as const };
        }

        const removed = await tx
          .delete(correspondenceAllowedSenderMatters)
          .where(
            and(
              eq(
                correspondenceAllowedSenderMatters.organizationId,
                session.activeOrganizationId,
              ),
              eq(correspondenceAllowedSenderMatters.allowedSenderId, sender.id),
              eq(correspondenceAllowedSenderMatters.workspaceId, body.matterId),
            ),
          )
          .returning({ id: correspondenceAllowedSenderMatters.id });
        if (removed.length === 0) {
          // A hidden grant and an already removed grant both return no rows.
          // Only a visible matter can confirm the idempotent result.
          const workspace = await tx.query.workspaces.findFirst({
            where: {
              id: { eq: body.matterId },
              organizationId: { eq: session.activeOrganizationId },
            },
            columns: { id: true },
          });
          if (!workspace) {
            return { kind: "missing_workspace" as const };
          }
        } else {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: session.activeOrganizationId,
            metadata: {
              field: "correspondenceAllowedSenderScope",
              allowedSenderId: sender.id,
              removedMatterId: body.matterId,
            },
          });
        }
        return { kind: "removed" as const };
      }),
    );

    if (result.kind === "missing_sender") {
      return Result.err(
        new HandlerError({ status: 404, message: "Allowed sender not found" }),
      );
    }
    if (result.kind === "organization_scope") {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "conflict",
          message:
            "Organization-scoped senders do not have matter-specific scope",
        }),
      );
    }
    if (result.kind === "missing_workspace") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Matter not found",
        }),
      );
    }
    return Result.ok({ removed: true });
  },
);

export default removeAllowedSenderMatter;
