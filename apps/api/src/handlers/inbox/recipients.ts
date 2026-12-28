import { panic, Result } from "better-result";
import { and, asc, eq, isNull, ne } from "drizzle-orm";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import { SIGNAL_KIND } from "@stll/api-contract/signals";

import { member, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import {
  canFinishItem,
  canTriageRequest,
} from "@/api/handlers/inbox/passed-on/pass-on";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readBounded } from "@/api/lib/db/read-bounded";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { LIMITS } from "@/api/lib/limits";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { InboxReader } from "@/api/lib/signals/inbox/items";
import { inboxItemRefSchema, waitingItem } from "@/api/lib/signals/inbox/marks";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import { resolveWorkAsOfOnTx } from "@/api/lib/work-obligations/at-risk";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the colleagues who can receive one item waiting in the caller's Inbox.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: inboxItemRefSchema,
} satisfies HandlerConfig;

export const readInboxRecipients = async (
  tx: Pick<Transaction, "select">,
  reader: InboxReader,
  item: InboxItemRef,
) => {
  const { organizationId, userId, memberRole } = reader;
  const waiting = await waitingItem(tx, reader, item);
  if (!waiting || waiting.signalKind === SIGNAL_KIND.LAW_CHANGE) {
    return [];
  }
  if (item.type === INBOX_ITEM_TYPE.TASK) {
    if (
      !waiting.finishable ||
      !waiting.workspaceId ||
      !hasMemberPermission(memberRole, { entity: ["update"] })
    ) {
      return [];
    }
  } else if (!hasMemberPermission(memberRole, { signal: ["resolve"] })) {
    return [];
  }

  const eligible = and(ne(member.userId, userId), canFinishItem(item));
  if (waiting.workspaceId !== null) {
    const { people } = await readMentionablePeople(tx, {
      organizationId,
      viewerId: userId,
      workspaceId: waiting.workspaceId,
      where: eligible,
    });
    return people.map((person) => ({
      userId: person.userId,
      name: person.name,
    }));
  }
  const read = await readBounded(
    tx
      .select({ userId: member.userId, name: user.name })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, organizationId),
          isNull(user.deletedAt),
          eligible,
          canTriageRequest(),
        ),
      )
      .orderBy(asc(user.name), asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  return read.type === "overflow"
    ? panic("Organization members exceed the membership limit")
    : read.rows;
};

const listInboxRecipients = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user: viewer, memberRole, query }) {
    const organizationId = session.activeOrganizationId;
    const people = yield* Result.await(
      safeDb(
        async (tx) =>
          await readInboxRecipients(
            tx,
            {
              organizationId,
              userId: viewer.id,
              memberRole,
              asOf: await resolveWorkAsOfOnTx(tx, {
                organizationId,
                asOf: undefined,
              }),
              now: new Date(),
            },
            query,
          ),
      ),
    );
    return Result.ok({ people });
  },
);
export default listInboxRecipients;
