import { Result } from "better-result";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { passInboxItemOn } from "@/api/handlers/inbox/passed-on/pass-on";
import { inboxAsOfSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { inboxItemRefSchema } from "@/api/lib/signals/inbox/marks";
import { startTaskAssigned } from "@/api/lib/tasks/assignment-notifications";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pass an item of the caller's Inbox on to a colleague who can open it. " +
    "The colleague is told, and the item stays under what is with others " +
    "until it is finished.",
  // permissions-exempt: the item decides which right the write needs;
  // passInboxItemOn asks for entity:update or signal:resolve.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  realtime: noResourceSetUpdates(
    "What a person has seen belongs only to them; the caller reads the list again.",
  ),
  body: v.strictObject({
    item: inboxItemRefSchema,
    toUserId: resourceIdSchema("user"),
    asOf: inboxAsOfSchema,
  }),
  aggregateMutation: {
    type: "independent",
    reason: "Writes one mark the caller owns; the list is read again.",
  },
} satisfies HandlerConfig;

const passOnInboxItem = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    memberRole,
    body,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const result = yield* Result.await(
      resultTx(safeDb, async (tx) =>
        passInboxItemOn({
          tx,
          reader: {
            organizationId,
            userId: user.id,
            memberRole,
            asOf: await resolveWorkAsOfOnTx(tx, {
              asOf: body.asOf,
              organizationId,
            }),
            now: new Date(),
          },
          item: body.item,
          toUserId: body.toUserId,
          recordAuditEvent,
        }),
      ),
    );
    startTaskAssigned(result.owed);
    return Result.ok({ toUserId: result.toUserId });
  },
);

export default passOnInboxItem;
