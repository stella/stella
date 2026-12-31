import { Result } from "better-result";
import * as v from "valibot";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";

import { inboxAsOfSchema, inboxViewSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { INBOX_ITEM_REF_ENTRIES } from "@/api/lib/signals/inbox/marks";
import { readInboxItem } from "@/api/lib/signals/inbox/read";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const viewEntries = { view: inboxViewSchema, asOf: inboxAsOfSchema };

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one item as the given view of the caller's Inbox lists it: null " +
    "once the view no longer holds it.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: v.variant("type", [
    v.strictObject({
      ...INBOX_ITEM_REF_ENTRIES[INBOX_ITEM_TYPE.TASK],
      ...viewEntries,
    }),
    v.strictObject({
      ...INBOX_ITEM_REF_ENTRIES[INBOX_ITEM_TYPE.SIGNAL],
      ...viewEntries,
    }),
  ]),
} satisfies HandlerConfig;

const getInboxItem = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, memberRole, query }) {
    const organizationId = session.activeOrganizationId;
    const item = yield* Result.await(
      safeDb(
        async (tx) =>
          await readInboxItem(tx, {
            view: query.view,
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
            item: query,
          }),
      ),
    );
    return Result.ok({ item });
  },
);

export default getInboxItem;
