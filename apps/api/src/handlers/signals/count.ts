import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { SIGNAL_VIEW } from "@stll/api-contract/signals";

import { entities, signals } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { signalListConditions } from "@/api/lib/signals/read";
import { dueAssignedTaskCondition } from "@/api/lib/tasks/assigned";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Count what needs the caller in the Inbox: open signals visible to them " +
    "plus their unfinished tasks due on or before `asOf`; feeds the " +
    "navigation badge.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: v.object({
    asOf: v.optional(
      v.pipe(
        v.string(),
        v.isoDate(),
        API_CALENDAR_DATE_CHECK,
        v.description(
          "The caller's calendar day (YYYY-MM-DD); defaults to the organization's day in its time zone",
        ),
      ),
    ),
  }),
} satisfies HandlerConfig;

const countInbox = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, memberRole, query }) {
    const organizationId = session.activeOrganizationId;
    // One transaction, and one statement for both halves: the badge polls on
    // every page.
    const rows = yield* Result.await(
      safeDb(async (tx) => {
        const asOf = await resolveWorkAsOfOnTx(tx, {
          asOf: query.asOf,
          organizationId,
        });
        return await tx
          .select({
            openSignals: tx.$count(
              signals,
              signalListConditions({
                organizationId,
                memberRole,
                view: SIGNAL_VIEW.OPEN,
                now: new Date(),
              }),
            ),
            dueTasks: tx.$count(
              entities,
              dueAssignedTaskCondition({
                organizationId,
                userId: user.id,
                asOf,
              }),
            ),
          })
          .from(sql`(VALUES (1)) AS badge(one)`);
      }),
    );
    const counts = rows.at(0) ?? panic("Badge count returned no row");
    return Result.ok({ count: counts.openSignals + counts.dueTasks });
  },
);

export default countInbox;
