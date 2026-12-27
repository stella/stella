import { Result } from "better-result";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { INBOX_LIST } from "@stll/api-contract/inbox";

import { resultTx } from "@/api/db/safe-db";
import { inboxAsOfSchema, inboxViewSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  paginationLimitSchema,
} from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { readInboxPage } from "@/api/lib/signals/inbox/read";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List what waits for the caller: their tasks and deadlines that are " +
    "overdue or due within a week, requests to them, new hearings they have " +
    "not seen, and what nobody else has. `view` also lists what they put off " +
    "for later, passed on to others, or finished lately.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  access: "read",
  query: v.strictObject({
    view: v.optional(inboxViewSchema),
    asOf: inboxAsOfSchema,
    limit: v.exactOptional(
      numberFromString(paginationLimitSchema(LIMITS.inboxPageSizeMax)),
    ),
    cursor: v.exactOptional(paginationCursorSchema()),
  }),
} satisfies HandlerConfig;

const listInbox = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, memberRole, query }) {
    const organizationId = session.activeOrganizationId;
    const page = yield* Result.await(
      resultTx(safeDb, async (tx) =>
        readInboxPage(tx, {
          view: query.view ?? INBOX_LIST.NEEDS_YOU,
          reader: {
            organizationId,
            userId: user.id,
            memberRole,
            asOf: await resolveWorkAsOfOnTx(tx, {
              asOf: query.asOf,
              organizationId,
            }),
            now: new Date(),
          },
          limit: normalizeTenantPageLimit(
            query.limit ?? LIMITS.inboxPageSizeMax,
          ),
          cursor: query.cursor,
        }),
      ),
    );
    return Result.ok(page);
  },
);

export default listInbox;
