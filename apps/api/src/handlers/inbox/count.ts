import { Result } from "better-result";
import * as v from "valibot";

import { inboxAsOfSchema } from "@/api/handlers/inbox/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { countInboxItems } from "@/api/lib/signals/inbox/read";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Count the rows of the caller's Inbox: what needs them, what they put " +
    "off for later, and what is with others. Feeds the navigation badge.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: v.strictObject({ asOf: inboxAsOfSchema }),
} satisfies HandlerConfig;

const countInbox = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, memberRole, query }) {
    const organizationId = session.activeOrganizationId;
    const counts = yield* Result.await(
      safeDb(
        async (tx) =>
          await countInboxItems(tx, {
            organizationId,
            userId: user.id,
            memberRole,
            asOf: await resolveWorkAsOfOnTx(tx, {
              asOf: query.asOf,
              organizationId,
            }),
            now: new Date(),
          }),
      ),
    );
    return Result.ok(counts);
  },
);

export default countInbox;
