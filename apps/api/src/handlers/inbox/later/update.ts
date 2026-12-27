import { Result } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";

import { resultTx } from "@/api/db/safe-db";
import { inboxAsOfSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  inboxItemRefSchema,
  putInboxItemOff,
} from "@/api/lib/signals/inbox/marks";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Put an item of the caller's Inbox off until a later day, or take that " +
    "back with null. It returns on the item's own day at the latest.",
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
    "What a person put off belongs only to them; the caller reads the list again.",
  ),
  body: v.strictObject({
    item: inboxItemRefSchema,
    laterUntil: v.nullable(apiDateSchema),
    asOf: inboxAsOfSchema,
  }),
  aggregateMutation: {
    type: "independent",
    reason: "Writes one mark the caller owns; the list is read again.",
  },
} satisfies HandlerConfig;

const putOffInboxItem = createSafeRootHandler(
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
        putInboxItemOff({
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
          laterUntil: body.laterUntil,
          recordAuditEvent,
        }),
      ),
    );
    return Result.ok(result);
  },
);

export default putOffInboxItem;
