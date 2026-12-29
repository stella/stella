import { Result } from "better-result";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { SIGNAL_KIND, SIGNAL_STATUS } from "@stll/api-contract/signals";

import { member, user } from "@/api/db/auth-schema";
import { SIGNAL_EVENT_TYPE, signalEvents, signals } from "@/api/db/schema";
import type { SignalEventType } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  defineOwedWork,
  oweWork,
  startOwedWork,
} from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { rolesGranting } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * What each event of an Inbox item tells somebody; null tells nobody. Total
 * over the events, so a new one decides it.
 */
const SIGNAL_EVENT_NEWS = {
  [SIGNAL_EVENT_TYPE.CREATED]: null,
  [SIGNAL_EVENT_TYPE.SNOOZED]: null,
  [SIGNAL_EVENT_TYPE.UNSNOOZED]: null,
  [SIGNAL_EVENT_TYPE.ASSIGNED]: NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
  [SIGNAL_EVENT_TYPE.ACCEPTED]: NOTIFICATION_KIND.REQUEST_ACCEPTED,
  [SIGNAL_EVENT_TYPE.DISMISSED]: NOTIFICATION_KIND.REQUEST_DECLINED,
  [SIGNAL_EVENT_TYPE.REOPENED]: NOTIFICATION_KIND.REQUEST_REOPENED,
} as const satisfies Record<SignalEventType, NewNotification["kind"] | null>;

type OweSignalEventOptions = {
  organizationId: SafeId<"organization">;
  signalEventId: SafeId<"signalEvent">;
  type: SignalEventType;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Records the news of an event in the transaction that writes it, and starts
 * it once that has committed.
 */
export const oweSignalEvent = async (
  tx: Pick<Transaction, "insert">,
  { organizationId, signalEventId, type, workspaceId }: OweSignalEventOptions,
): Promise<void> => {
  if (SIGNAL_EVENT_NEWS[type] === null) {
    return;
  }
  await oweWork(tx, {
    kind: "signal_event",
    sourceId: signalEventId,
    organizationId,
    payload: { signalEventId, workspaceId },
  });
  startOwedWork(signalEventWork, { sourceId: signalEventId });
};

const passedOn = alias(signalEvents, "passed_on");

/**
 * The event that gave the item to whoever has it now. Passed on and back
 * again, only the last time is news; given again to the same person, only the
 * first.
 */
const lastChangeOfHolder = sql`(
  SELECT change.id FROM (
    SELECT ${passedOn.id} AS id, ${passedOn.createdAt} AS created_at,
      ${passedOn.payload} ->> 'assigneeUserId' AS holder,
      lag(${passedOn.payload} ->> 'assigneeUserId')
        OVER (ORDER BY ${passedOn.createdAt}, ${passedOn.id}) AS holder_before
    FROM ${signalEvents} ${sql.identifier("passed_on")}
    WHERE ${passedOn.signalId} = ${signals.id}
      AND ${passedOn.type} = ${SIGNAL_EVENT_TYPE.ASSIGNED}
  ) change
  WHERE change.holder IS DISTINCT FROM change.holder_before
  ORDER BY change.created_at DESC, change.id DESC
  LIMIT 1
)`;

/** Whom an event is news for: the colleague it names, or whoever asked. */
const recipient = sql`CASE ${signalEvents.type}
  WHEN ${SIGNAL_EVENT_TYPE.ASSIGNED} THEN ${signals.assigneeUserId}
  ELSE ${signals.createdByUserId}
END`;

const stillWith = and(
  eq(signalEvents.type, SIGNAL_EVENT_TYPE.ASSIGNED),
  inArray(signals.status, [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED]),
  // Its own list decides whom a law change concerns.
  ne(signals.kind, SIGNAL_KIND.LAW_CHANGE),
  sql`${signalEvents.payload} ->> 'assigneeUserId' = ${signals.assigneeUserId}`,
  sql`${signalEvents.id} = ${lastChangeOfHolder}`,
);

const decision = alias(signalEvents, "decision");

/** Decided, reopened and decided again, only the last of these is news. */
const lastDecision = sql`(
  SELECT ${decision.id} FROM ${signalEvents} ${sql.identifier("decision")}
  WHERE ${decision.signalId} = ${signals.id}
    AND ${inArray(decision.type, [
      SIGNAL_EVENT_TYPE.ACCEPTED,
      SIGNAL_EVENT_TYPE.DISMISSED,
      SIGNAL_EVENT_TYPE.REOPENED,
    ])}
  ORDER BY ${decision.createdAt} DESC, ${decision.id} DESC
  LIMIT 1
)`;

const stillDecided = and(
  or(
    and(
      eq(signalEvents.type, SIGNAL_EVENT_TYPE.ACCEPTED),
      eq(signals.status, SIGNAL_STATUS.ACCEPTED),
    ),
    and(
      eq(signalEvents.type, SIGNAL_EVENT_TYPE.DISMISSED),
      eq(signals.status, SIGNAL_STATUS.DISMISSED),
    ),
    and(
      eq(signalEvents.type, SIGNAL_EVENT_TYPE.REOPENED),
      inArray(signals.status, [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED]),
    ),
  ),
  eq(signals.kind, SIGNAL_KIND.REQUEST_SUBMITTED),
  sql`${signalEvents.id} = ${lastDecision}`,
);

/**
 * Tells the colleague an item was passed on to, or the person who asked for
 * it what was decided. Read when the work runs: an item passed on again,
 * decided or reopened since is no news, and neither is one whose matter the
 * person can no longer open. Outside a matter an item opens for those who may
 * triage, while the answer reaches whoever asked. News names who acted, so
 * one who has left the organization since announces nothing.
 */
export const signalEventWork = defineOwedWork(
  "signal_event",
  async (owed, db) => {
    const {
      organizationId,
      payload: { signalEventId },
    } = owed;
    const actor = alias(user, "actor");
    const actorMember = alias(member, "actor_member");
    const [news] = await db
      .select({
        type: signalEvents.type,
        actorName: actor.name,
        signalId: signals.id,
        userId: member.userId,
        workspaceId: signals.workspaceId,
      })
      .from(signalEvents)
      .innerJoin(
        signals,
        and(
          eq(signals.id, signalEvents.signalId),
          eq(signals.organizationId, signalEvents.organizationId),
        ),
      )
      .innerJoin(actor, eq(actor.id, signalEvents.actorUserId))
      .innerJoin(
        actorMember,
        and(
          eq(actorMember.userId, actor.id),
          eq(actorMember.organizationId, signalEvents.organizationId),
        ),
      )
      .innerJoin(
        member,
        and(
          eq(member.organizationId, signalEvents.organizationId),
          eq(member.userId, recipient),
        ),
      )
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(signalEvents.id, signalEventId),
          eq(signalEvents.organizationId, organizationId),
          isNull(user.deletedAt),
          ne(member.userId, actor.id),
          or(stillWith, stillDecided),
          sql`CASE WHEN ${signals.workspaceId} IS NULL
            THEN ${or(
              ne(signalEvents.type, SIGNAL_EVENT_TYPE.ASSIGNED),
              inArray(member.role, rolesGranting({ signal: ["triage"] })),
            )}
            ELSE ${memberReachesMatterSql(
              { organizationId, userId: member.userId },
              signals.workspaceId,
            )} END`,
        ),
      )
      .limit(1);
    if (news === undefined) {
      return Result.ok();
    }
    const kind = SIGNAL_EVENT_NEWS[news.type];
    if (kind === null) {
      return Result.ok();
    }
    await fanOutNotifications(
      [
        {
          kind,
          metadata: { actorName: news.actorName },
          entityType: NOTIFICATION_ENTITY_TYPE.SIGNAL,
          entityId: news.signalId,
          workspaceId: news.workspaceId,
          organizationId,
          userId: brandPersistedUserId(news.userId),
          idempotencyKey: `signal-event:${signalEventId}`,
        },
      ],
      db,
    );
    return Result.ok();
  },
);
