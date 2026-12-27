import { Result } from "better-result";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { inboxAsOfSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  inboxItemRefSchema,
  markInboxItemSeen,
} from "@/api/lib/signals/inbox/marks";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Mark a new hearing, or a task nobody can change any more, as seen by " +
    "the caller, or take that back. Refused for anything that has to be " +
    "finished or dismissed.",
  // permissions-exempt: the write touches only the caller's own mark on an
  // item already on their list; workspace:read is the access floor.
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
    seen: v.boolean(),
    asOf: inboxAsOfSchema,
  }),
  aggregateMutation: {
    type: "independent",
    reason: "Writes one mark the caller owns; the list is read again.",
  },
} satisfies HandlerConfig;

const markInboxItemSeenHandler = createSafeRootHandler(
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
        markInboxItemSeen({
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
          seen: body.seen,
          recordAuditEvent,
        }),
      ),
    );
    return Result.ok(result);
  },
);

export default markInboxItemSeenHandler;
