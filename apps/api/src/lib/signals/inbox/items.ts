import { panic } from "better-result";
import { and, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import {
  TASK_CLOSED_STATUSES,
  TASK_STATUS,
} from "@stll/api-contract/entity-options";
import {
  INBOX_DAYS_AHEAD,
  INBOX_DONE_DAYS,
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type {
  InboxGroup,
  InboxItemType,
  InboxList,
  InboxReason,
} from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SIGNAL_STATUS } from "@stll/api-contract/signals";
import type { SignalKind } from "@stll/api-contract/signals";
import {
  WORK_OBLIGATION_STATUS,
  WORK_OBLIGATION_TYPE,
} from "@stll/api-contract/workflow-status";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  entities,
  inboxItemMarks,
  SIGNAL_EVENT_TYPE,
  signalEvents,
  signals,
  taskAssignees,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditReadChangesSql } from "@/api/lib/audit-log-details";
import type { SafeId } from "@/api/lib/branded-types";
import { AGENDA_ITEM_KIND } from "@/api/lib/entity-constants";
import { rolesGranting } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { signalVisibilityCondition } from "@/api/lib/signals/read";
import { workTask } from "@/api/lib/tasks/work-task";
import { memberMattersSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * The Inbox of one person: the only owner of what is on it. The list, the
 * number in the menu and every "is this still theirs" question read these
 * relations, so they cannot disagree.
 *
 * What the rules guarantee together: an unfinished item with a date that is
 * close or past is on the list of at least one person who can open it. It
 * leaves only when a person finishes it, or marks as seen what nobody can
 * finish.
 *
 * - An item belongs to the people named on it who can still open it. When
 *   there are none (never named, left, lost access), it belongs to everyone
 *   responsible for the matter, and without such people to everyone who can
 *   open it.
 * - Putting an item off never outlasts its day.
 * - Row policies apply throughout: nobody's list holds what they cannot open.
 */
export type InboxReader = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  /** The civil day "today" is, from `resolveWorkAsOf`. */
  asOf: string;
  now: Date;
};

const INBOX_OUTCOME = {
  DONE: "done",
  ACCEPTED: "accepted",
  DISMISSED: "dismissed",
  SEEN: "seen",
} as const;
export type InboxOutcome = (typeof INBOX_OUTCOME)[keyof typeof INBOX_OUTCOME];

/** The columns every Inbox relation has, by the name it gives them. */
export const INBOX_ITEM_COLUMNS = {
  type: sql<InboxItemType>`item.type`,
  id: sql<string>`item.id`,
  workspaceId: sql<SafeId<"workspace"> | null>`item.workspace_id`,
  title: sql<string>`item.title`,
  updatedAt: sql<string>`to_char(item.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  isDeadline: sql<boolean>`item.is_deadline`,
  signalKind: sql<SignalKind | null>`item.signal_kind`,
  day: sql<string | null>`item.day`,
  group: sql<InboxGroup | null>`item.day_group`,
  reason: sql<InboxReason | null>`item.reason`,
  /** Who passed it on to the reader. */
  passedOnBy: sql<SafeId<"user"> | null>`item.passed_on_by`,
  finishable: sql<boolean>`item.finishable`,
  outcome: sql<InboxOutcome | null>`item.outcome`,
  sortKey: sql<string>`item.sort_key`,
};

/** Rows that report on a task that has its own row, never rows themselves. */
const REPORTS_ON_A_TASK = [
  SIGNAL_KIND.WORK_UNACKNOWLEDGED,
  SIGNAL_KIND.WORK_DEADLINE_AT_RISK,
];
const OPEN_SIGNAL_STATUSES = [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED];

const compiled = (condition: SQL | undefined): SQL =>
  condition ?? panic("Inbox condition compiled to nothing");

const taskOpen = compiled(
  or(
    isNull(entities.status),
    notInArray(entities.status, [...TASK_CLOSED_STATUSES]),
  ),
);

/** Only a writable task in an active matter can be finished. */
const taskFinishableIn = (matterStatus: SQLWrapper): SQL =>
  sql`(NOT ${entities.readOnly} AND ${matterStatus} = ${WORKSPACE_STATUS.active})`;

/** The nearer of the working date and the hard deadline; both can be alone. */
const taskDay = sql`LEAST(${entities.dueDate}, ${workObligations.hardDeadlineDate})::text`;
const isDeadline = sql`(${entities.agendaKind} IS NOT DISTINCT FROM ${AGENDA_ITEM_KIND.DEADLINE} OR ${workObligations.hardDeadlineDate} IS NOT NULL OR ${workObligations.type} IS NOT DISTINCT FROM ${WORK_OBLIGATION_TYPE.DEADLINE})`;

/**
 * Every task the reader is on, in any role, or answers for. Read from the
 * person, so its size is theirs and not the firm's.
 */
const readerTaskCte = ({ userId }: InboxReader): SQL => sql`
  reader_task AS MATERIALIZED (
    SELECT ${taskAssignees.entityId} AS id FROM ${taskAssignees}
    WHERE ${taskAssignees.userId} = ${userId}
    UNION
    SELECT ${workObligations.entityId} FROM ${workObligations}
    WHERE ${workObligations.ownerUserId} = ${userId}
  )`;

const readerOnTask = sql`EXISTS (SELECT 1 FROM reader_task WHERE reader_task.id = ${entities.id})`;

/** A personal mark ends at the next reopening, even for the same reader. */
export const reopenedSince = (signalId: SQLWrapper, moment: SQLWrapper) =>
  sql<boolean>`coalesce(${moment} <= (
    SELECT max(${signalEvents.createdAt}) FROM ${signalEvents}
    WHERE ${signalEvents.signalId} = ${signalId}
      AND ${signalEvents.type} = ${SIGNAL_EVENT_TYPE.REOPENED}
  ), false)`;

/**
 * What every part below asks of the reader's matters and marks, read once:
 * each mention of a table brings its row policies into the plan again.
 *
 * `matter.place` is how the reader stands to an item nobody named has: one of
 * the matter's people, one of everyone because it has no people, or neither.
 * A matter's lead counts among its people; whether the lead can still open it
 * is asked separately.
 */
const markCte = ({ organizationId, userId }: InboxReader): SQL => sql`
  mark AS MATERIALIZED (
    SELECT * FROM ${inboxItemMarks}
    WHERE ${inboxItemMarks.organizationId} = ${organizationId}
      AND (${inboxItemMarks.userId} = ${userId} OR ${inboxItemMarks.passedOnTo} = ${userId})
  ),
  handed_over AS MATERIALIZED (
    SELECT coalesce(mark.entity_id, mark.signal_id) AS item_id, max(mark.passed_on_at) AS at
    FROM mark WHERE mark.passed_on_to = ${userId}
    GROUP BY 1
  ),
  -- What the reader did with an item before a colleague passed it on to them
  -- hides nothing: somebody relies on them seeing it.
  own_mark AS MATERIALIZED (
    SELECT mine.entity_id, mine.signal_id, mine.passed_on_at,
      CASE WHEN (handed_over.at IS NULL OR mine.seen_at > handed_over.at)
        AND NOT ${reopenedSince(sql`mine.signal_id`, sql`mine.seen_at`)}
        THEN mine.seen_at END AS seen_at,
      CASE WHEN (handed_over.at IS NULL OR mine.updated_at > handed_over.at)
        AND NOT ${reopenedSince(sql`mine.signal_id`, sql`mine.updated_at`)}
        THEN mine.later_until END AS later_until
    FROM mark mine
    LEFT JOIN handed_over ON handed_over.item_id = coalesce(mine.entity_id, mine.signal_id)
    WHERE mine.user_id = ${userId}
  )`;

const readerCtes = (reader: InboxReader): SQL => {
  const { organizationId, userId } = reader;
  return sql`${readerTaskCte(reader)}, ${markCte(reader)},
  matter AS MATERIALIZED (
    SELECT ${workspaces.id} AS id,
      ${workspaces.leadUserId} AS lead_user_id,
      ${workspaces.status} AS status,
      CASE
        WHEN ${workspaces.leadUserId} = ${userId}
          OR coalesce(bool_or(${workspaceMembers.userId} = ${userId}), false)
          THEN 'responsible'
        WHEN count(${member.userId}) = 0 THEN 'unless-lead'
        ELSE 'other'
      END AS place
    FROM ${workspaces}
    LEFT JOIN ${workspaceMembers} ON ${workspaceMembers.workspaceId} = ${workspaces.id}
    LEFT JOIN ${member} ON ${member.userId} = ${workspaceMembers.userId}
      AND ${member.organizationId} = ${organizationId}
    WHERE ${workspaces.organizationId} = ${organizationId}
      AND ${ne(workspaces.status, WORKSPACE_STATUS.deleting)}
    GROUP BY ${workspaces.id}
  )`;
};

/** Who passed the item on to the reader last, while it is still so. */
const passedOnBy = ({ userId }: InboxReader, item: SQL): SQL => sql`(
  SELECT handed.user_id FROM mark handed
  WHERE handed.passed_on_to = ${userId} AND ${item}
  ORDER BY handed.passed_on_at DESC LIMIT 1
)`;

/**
 * Put off, while the day it returns has not come. The item's own day wins:
 * on it, and after it, nothing is put off.
 */
const putOff = ({
  reader: { asOf },
  until,
  day,
}: {
  reader: InboxReader;
  until: SQLWrapper;
  day: SQLWrapper;
}): SQL =>
  sql`coalesce(${until} > ${asOf}::date AND (${day} IS NULL OR ${day} > ${asOf}), false)`;

const horizon = ({ asOf }: InboxReader): SQL =>
  sql`(${asOf}::date + ${INBOX_DAYS_AHEAD}::int)`;

/** Only a request the reader took can bring an otherwise undated task.
 * Follow the stored result, never a title or a source description. */
const acceptedUndatedTasks = ({
  organizationId,
  userId,
}: InboxReader): SQL => sql`
  SELECT ${entities.id} AS id
  FROM (
    SELECT ${signals.acceptedResult}->'result'->>'entityId' AS entity_id
    FROM ${signalEvents}
    INNER JOIN ${signals} ON ${signals.id} = ${signalEvents.signalId}
    WHERE ${signalEvents.actorUserId} = ${userId}
      AND ${signalEvents.organizationId} = ${organizationId}
      AND ${signalEvents.type} = ${SIGNAL_EVENT_TYPE.ACCEPTED}
      AND ${signals.organizationId} = ${organizationId}
      AND ${signals.kind} = ${SIGNAL_KIND.REQUEST_SUBMITTED}
      AND ${signals.status} = ${SIGNAL_STATUS.ACCEPTED}
  ) accepted
  INNER JOIN ${entities} ON ${entities.id} = CASE WHEN pg_input_is_valid(accepted.entity_id, 'uuid')
    THEN accepted.entity_id::uuid END
  LEFT JOIN ${workObligations} ON ${workObligations.entityId} = ${entities.id}
  WHERE ${entities.dueDate} IS NULL AND ${workObligations.hardDeadlineDate} IS NULL`;

/** Unfinished tasks the reader could have on the list, before asking whose. */
const waitingTasks = (reader: InboxReader): SQL => {
  const { organizationId, userId } = reader;
  const finishable = taskFinishableIn(sql`matter.status`);
  return sql`
    SELECT
      ${entities.id} AS id,
      ${entities.workspaceId} AS workspace_id,
      ${entities.displayName} AS title,
      ${isDeadline} AS is_deadline,
      ${taskDay} AS day,
      ${entities.createdAt} AS created_at,
      coalesce(${entities.updatedAt}, ${entities.createdAt}) AS updated_at,
      matter.lead_user_id,
      ${readerOnTask} AS named,
      matter.place,
      ${passedOnBy(reader, sql`handed.entity_id = ${entities.id}`)} AS passed_on_by,
      ${finishable} AS finishable,
      ${putOff({ reader, until: sql`mine.later_until`, day: taskDay })} AS put_off,
      mine.seen_at IS NOT NULL AND NOT ${finishable} AS seen
    FROM (
      SELECT ${entities.id} AS id FROM ${entities}
      WHERE ${entities.dueDate} <= ${horizon(reader)}
      UNION
      -- Whatever the state of the obligation: the task decides what is open.
      SELECT ${workObligations.entityId} FROM ${workObligations}
      WHERE ${workObligations.hardDeadlineDate} <= ${horizon(reader)}
      UNION
      SELECT ${workObligations.entityId} FROM ${workObligations}
      WHERE ${workObligations.ownerUserId} = ${userId}
        AND ${workObligations.status} = ${WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT}
      UNION
      ${acceptedUndatedTasks(reader)}
      UNION
      -- A warning has no row of its own, so it always brings its task.
      SELECT CASE WHEN pg_input_is_valid(warning.entity_id, 'uuid')
        THEN warning.entity_id::uuid END
      FROM (
        SELECT ${signals.evidence}->>'obligationEntityId' AS entity_id FROM ${signals}
        WHERE ${signals.organizationId} = ${organizationId}
          AND ${inArray(signals.status, OPEN_SIGNAL_STATUSES)}
          AND ${inArray(signals.kind, REPORTS_ON_A_TASK)}
      ) warning
      UNION
      SELECT handed.entity_id FROM mark handed
      WHERE handed.passed_on_to = ${userId} AND handed.entity_id IS NOT NULL
    ) near
    INNER JOIN ${entities} ON ${entities.id} = near.id
    INNER JOIN matter ON matter.id = ${entities.workspaceId}
    LEFT JOIN ${workObligations} ON ${workObligations.entityId} = ${entities.id}
    LEFT JOIN own_mark mine ON mine.entity_id = ${entities.id}
    WHERE ${workTask(entities)}
      AND ${taskOpen}`;
};

/** The day a signal is about, as text: a stored value may not be a date. */
const signalDay = sql`CASE ${signals.kind}
  WHEN ${SIGNAL_KIND.DEADLINE_DETECTED} THEN nullif(left(${signals.evidence}->>'dueAt', 10), '')
  WHEN ${SIGNAL_KIND.HEARING_CHANGED} THEN nullif(left(${signals.evidence}->>'currentAt', 10), '')
END`;

/** Open signals the reader can see, before asking whose they are. */
const waitingSignals = (reader: InboxReader): SQL => {
  const { organizationId, userId, memberRole, now } = reader;
  const snoozed = sql`(coalesce(${signals.snoozedUntil} > ${now.toISOString()}::timestamptz, false)
    AND (${signalDay} IS NULL OR ${signalDay} > ${reader.asOf}))`;
  return sql`
    SELECT
      ${signals.id} AS id,
      ${signals.workspaceId} AS workspace_id,
      ${signals.title} AS title,
      ${signals.updatedAt} AS updated_at,
      ${signals.kind} AS kind,
      ${signalDay} AS day,
      CASE WHEN ${snoozed} THEN ${signals.snoozedUntil} END AS snoozed_until,
      ${signals.createdAt} AS created_at,
      ${signals.assigneeUserId} AS assignee_user_id,
      ${signals.createdByUserId} AS created_by_user_id,
      matter.lead_user_id,
      ${signals.assigneeUserId} IS NOT DISTINCT FROM ${userId}
        OR ${signals.kind} = ${SIGNAL_KIND.LAW_CHANGE} AS named,
      CASE WHEN ${signals.workspaceId} IS NULL THEN 'responsible'
        ELSE matter.place END AS place,
      ${passedOnBy(reader, sql`handed.signal_id = ${signals.id}`)} AS passed_on_by,
      mine.passed_on_at IS NOT NULL AS passed_on,
      ${putOff({ reader, until: sql`mine.later_until`, day: signalDay })}
        OR ${snoozed} AS put_off,
      mine.seen_at IS NOT NULL
        AND ${signals.kind} = ${SIGNAL_KIND.HEARING_CHANGED} AS seen
    FROM ${signals}
    LEFT JOIN matter ON matter.id = ${signals.workspaceId}
    LEFT JOIN own_mark mine ON mine.signal_id = ${signals.id}
    WHERE ${and(
      eq(signals.organizationId, organizationId),
      signalVisibilityCondition(memberRole),
      inArray(signals.status, OPEN_SIGNAL_STATUSES),
      notInArray(signals.kind, REPORTS_ON_A_TASK),
      or(isNull(signals.workspaceId), sql`matter.id IS NOT NULL`),
    )}`;
};

/** The reader stands in for people who are missing or cannot open the item. */
const responsible = (row: SQL): SQL =>
  // sql-perf-allow: bounded by the waiting rows and by reach, both in memory
  sql`(${row}.place = 'responsible' OR (${row}.place = 'unless-lead' AND NOT EXISTS (
    SELECT 1 FROM reach r
    WHERE r.user_id = ${row}.lead_user_id AND r.workspace_id = ${row}.workspace_id
  )))`;

/**
 * The tasks and signals of `waitingTasks` and `waitingSignals`, each with
 * whether it is the reader's. The people named on them are asked once each
 * what they can open, by the database's own access rule.
 */
const audienceCtes = (reader: InboxReader): SQL => {
  const { organizationId } = reader;
  // sql-perf-allow: bounded by the rows of waiting_task, already in memory
  const taskIsReaders = sql`t.named OR (NOT EXISTS (
    SELECT 1 FROM task_person p
    INNER JOIN reach r USING (user_id, workspace_id)
    WHERE p.id = t.id
  ) AND ${responsible(sql`t`)})`;
  // sql-perf-allow: bounded by the rows of waiting_signal, already in memory
  const signalIsReaders = sql`s.named OR (NOT CASE
    WHEN s.workspace_id IS NULL THEN EXISTS (
      SELECT 1 FROM ${member}
      WHERE ${member.organizationId} = ${organizationId}
        AND ${member.userId} = s.assignee_user_id
        AND ${inArray(member.role, rolesGranting({ signal: ["triage"] }))}
    ) ELSE EXISTS (
      SELECT 1 FROM reach r
      WHERE r.user_id = s.assignee_user_id AND r.workspace_id = s.workspace_id
    ) END AND ${responsible(sql`s`)})`;
  return sql`${readerCtes(reader)},
    waiting_task AS MATERIALIZED (${waitingTasks(reader)}),
    waiting_signal AS MATERIALIZED (${waitingSignals(reader)}),
    task_person AS MATERIALIZED (
      SELECT t.id, t.workspace_id, ${taskAssignees.userId} AS user_id
      FROM waiting_task t
      INNER JOIN ${taskAssignees} ON ${taskAssignees.entityId} = t.id
      WHERE NOT t.named
      UNION
      SELECT t.id, t.workspace_id, ${workObligations.ownerUserId}
      FROM waiting_task t
      INNER JOIN ${workObligations} ON ${workObligations.entityId} = t.id
      WHERE NOT t.named AND ${workObligations.ownerUserId} IS NOT NULL
    ),
    reach AS MATERIALIZED (
      SELECT person.user_id, matter.workspace_id
      FROM (
        SELECT user_id FROM task_person
        UNION SELECT lead_user_id FROM waiting_task WHERE NOT named AND place = 'unless-lead'
        UNION SELECT lead_user_id FROM waiting_signal WHERE NOT named AND place = 'unless-lead'
        UNION SELECT assignee_user_id FROM waiting_signal WHERE NOT named
      ) person
      CROSS JOIN LATERAL ${memberMattersSql({
        organizationId,
        userId: sql`person.user_id`,
      })} matter
      WHERE person.user_id IS NOT NULL
    ),
    audience_task AS MATERIALIZED (
      SELECT t.*, (${taskIsReaders}) AS readers
      FROM waiting_task t
    ),
    audience_signal AS MATERIALIZED (
      SELECT s.*, (${signalIsReaders}) AS readers
      FROM waiting_signal s
    )`;
};

const reasonOf = (row: SQL): SQL => sql`CASE
  WHEN NOT ${row}.named THEN ${INBOX_REASON.NOBODYS}
  WHEN ${row}.passed_on_by IS NOT NULL THEN ${INBOX_REASON.PASSED_ON}
  ELSE ${INBOX_REASON.YOURS}
END`;

/** A dated warning outside the coming week asks for a decision now. */
const taskGroup = (reader: InboxReader): SQL => sql`CASE
  WHEN t.day IS NULL THEN ${INBOX_GROUP.NO_DATE}
  WHEN t.day < ${reader.asOf} THEN ${INBOX_GROUP.OVERDUE}
  WHEN t.day > ${reader.asOf} AND t.day <= ${horizon(reader)}::text THEN ${INBOX_GROUP.NEXT_DAYS}
  ELSE ${INBOX_GROUP.TODAY}
END`;

/** A found deadline is late once its day is past; other signals are new. */
const signalGroup = (reader: InboxReader): SQL => sql`CASE
  WHEN s.kind = ${SIGNAL_KIND.DEADLINE_DETECTED} AND s.day < ${reader.asOf}
    THEN ${INBOX_GROUP.OVERDUE}
  ELSE ${INBOX_GROUP.TODAY}
END`;

const GROUP_RANK = sql`CASE item.day_group
  WHEN ${INBOX_GROUP.OVERDUE} THEN '0'
  WHEN ${INBOX_GROUP.TODAY} THEN '1'
  WHEN ${INBOX_GROUP.NEXT_DAYS} THEN '2'
  ELSE '3'
END`;

const instantKey = (instant: SQLWrapper): SQL =>
  sql`to_char(${instant} AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS')`;

/** Everything that waits for the reader, put off or not. */
const waitingRows = (reader: InboxReader): SQL => sql`
  SELECT item.*, (${GROUP_RANK} || coalesce(item.day, '9999-12-31') || ${instantKey(sql`item.created_at`)}) COLLATE "C" AS sort_key
  FROM (
    SELECT ${INBOX_ITEM_TYPE.TASK} AS type, t.id, t.workspace_id, t.title,
      t.is_deadline, NULL::text AS signal_kind, t.day, ${taskGroup(reader)} AS day_group,
      ${reasonOf(sql`t`)} AS reason, t.passed_on_by, t.finishable,
      NULL::text AS outcome, t.created_at, t.put_off, NULL::timestamptz AS snoozed_until, t.updated_at
    FROM audience_task t WHERE t.readers AND NOT t.seen
    UNION ALL
    SELECT ${INBOX_ITEM_TYPE.SIGNAL}, s.id, s.workspace_id, s.title, false,
      s.kind, s.day, ${signalGroup(reader)}, ${reasonOf(sql`s`)},
      s.passed_on_by, true, NULL::text, s.created_at, s.put_off, s.snoozed_until, s.updated_at
    FROM audience_signal s WHERE s.readers AND NOT s.seen
  ) item`;

/**
 * The tasks the reader waits for: passed on by them, or made from a request
 * they wrote or passed on. An answer names its task in stored text.
 */
const tasksWithOthers = ({ organizationId, userId }: InboxReader): SQL => sql`
  SELECT handed.entity_id AS id FROM mark handed
  WHERE handed.user_id = ${userId} AND handed.passed_on_at IS NOT NULL
    AND handed.entity_id IS NOT NULL
  UNION
  SELECT CASE WHEN pg_input_is_valid(answered.entity_id, 'uuid')
    THEN answered.entity_id::uuid END
  FROM (
    SELECT ${signals.acceptedResult}->'result'->>'entityId' AS entity_id
    FROM (
      SELECT ${signals.id} AS id FROM ${signals}
      WHERE ${signals.createdByUserId} = ${userId}
      UNION
      SELECT handed.signal_id FROM mark handed
      WHERE handed.user_id = ${userId} AND handed.passed_on_at IS NOT NULL
        AND handed.signal_id IS NOT NULL
    ) asked
    INNER JOIN ${signals} ON ${signals.id} = asked.id
    WHERE ${signals.organizationId} = ${organizationId}
      AND ${signals.status} = ${SIGNAL_STATUS.ACCEPTED}
  ) answered`;

/** What the reader passed on or asked for, until it is finished. */
const rowsWithOthers = (reader: InboxReader): SQL => {
  const { userId } = reader;
  return sql`
    SELECT item.*, (coalesce(item.day, '9999-12-31') || ${instantKey(sql`item.created_at`)}) COLLATE "C" AS sort_key
    FROM (
      SELECT ${INBOX_ITEM_TYPE.TASK} AS type, ${entities.id} AS id,
        ${entities.workspaceId} AS workspace_id, ${entities.displayName} AS title,
        ${isDeadline} AS is_deadline, NULL::text AS signal_kind, ${taskDay} AS day, NULL::text AS day_group,
        NULL::text AS reason, NULL::text AS passed_on_by,
        ${taskFinishableIn(sql`matter.status`)} AS finishable, NULL::text AS outcome,
        ${entities.createdAt} AS created_at, coalesce(${entities.updatedAt}, ${entities.createdAt}) AS updated_at
      FROM (${tasksWithOthers(reader)}) asked_task
      INNER JOIN ${entities} ON ${entities.id} = asked_task.id
      INNER JOIN matter ON matter.id = ${entities.workspaceId}
      LEFT JOIN ${workObligations} ON ${workObligations.entityId} = ${entities.id}
      WHERE ${workTask(entities)}
        AND ${taskOpen}
        AND NOT ${readerOnTask}
        AND NOT EXISTS (SELECT 1 FROM audience_task t WHERE t.id = ${entities.id} AND t.readers)
      UNION ALL
      SELECT ${INBOX_ITEM_TYPE.SIGNAL}, s.id, s.workspace_id, s.title, false, s.kind,
        s.day, NULL::text, NULL::text, NULL::text, true, NULL::text, s.created_at, s.updated_at
      FROM audience_signal s
      WHERE NOT s.readers AND (s.passed_on OR s.created_by_user_id = ${userId})
    ) item`;
};

/** What the reader finished, answered or saw lately, newest first. */
const finishedItems = (reader: InboxReader): SQL => {
  const { organizationId, userId, memberRole, now } = reader;
  const taskFinishable = taskFinishableIn(sql`${workspaces.status}`);
  const finishedLately = sql`item.finished_at >= ${now.toISOString()}::timestamptz - make_interval(days => ${INBOX_DONE_DAYS}::int)`;
  const taskSeen = sql`(${taskOpen} AND NOT ${taskFinishable} AND own_mark.seen_at IS NOT NULL)`;
  const signalSeen = sql`(${inArray(signals.status, OPEN_SIGNAL_STATUSES)}
    AND ${signals.kind} = ${SIGNAL_KIND.HEARING_CHANGED} AND own_mark.seen_at IS NOT NULL)`;
  // The user/time index finds unassigned work I closed. For each candidate
  // check the latest status change by resource, including changes by others.
  const changes = auditReadChangesSql({
    principal: { organizationId, userId },
    featureAccessSnapshot: undefined,
  });
  const nextStatus = sql`(${changes})->'status'->>'new'`;
  const changedStatus = sql`${auditLogs.organizationId} = ${organizationId}
    AND ${inArray(auditLogs.resourceType, [AUDIT_RESOURCE_TYPE.ENTITY, AUDIT_RESOURCE_TYPE.WORK_OBLIGATION])}
    AND ${inArray(auditLogs.action, [AUDIT_ACTION.UPDATE, AUDIT_ACTION.CANCEL])}
    AND (${nextStatus} IS NOT NULL
      -- A later obligation update with hidden details makes an earlier
      -- completion uncertain. Keep its place without inferring a status.
      OR (${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.WORK_OBLIGATION}
        AND (${changes}) IS NULL))`;
  // `theirs` is false for an item they only marked, for example put off.
  return sql`
    WITH ${readerTaskCte(reader)}, ${markCte(reader)},
    touched_task AS MATERIALIZED (
      SELECT touched.id, bool_or(touched.theirs) AS theirs
      FROM (
        SELECT reader_task.id, true AS theirs FROM reader_task
        UNION ALL
        SELECT CASE WHEN pg_input_is_valid(${auditLogs.resourceId}, 'uuid')
          THEN ${auditLogs.resourceId}::uuid END, false
        FROM ${auditLogs}
        CROSS JOIN (SELECT ${now.toISOString()}::timestamptz - make_interval(days => ${INBOX_DONE_DAYS}::int) AS since) window_start
        WHERE ${changedStatus} AND ${auditLogs.userId} = ${userId}
          AND ${auditLogs.createdAt} >= window_start.since
          AND ${nextStatus} IN (${TASK_STATUS.DONE}, ${TASK_STATUS.CANCELLED}, ${WORK_OBLIGATION_STATUS.COMPLETED})
        UNION ALL
        SELECT waited.id, true FROM (${tasksWithOthers(reader)}) waited
        UNION ALL
        SELECT own_mark.entity_id, false FROM own_mark
        WHERE own_mark.entity_id IS NOT NULL
      ) touched
      GROUP BY touched.id
    ),
    touched_signal AS MATERIALIZED (
      SELECT touched.id, bool_or(touched.theirs) AS theirs
      FROM (
        SELECT ${signals.id} AS id, true AS theirs FROM ${signals}
        WHERE ${signals.createdByUserId} = ${userId}
        UNION ALL
        SELECT ${signalEvents.signalId}, true FROM ${signalEvents}
        WHERE ${signalEvents.actorUserId} = ${userId}
          AND ${inArray(signalEvents.type, [
            SIGNAL_EVENT_TYPE.ACCEPTED,
            SIGNAL_EVENT_TYPE.DISMISSED,
          ])}
        UNION ALL
        SELECT own_mark.signal_id, own_mark.passed_on_at IS NOT NULL FROM own_mark
        WHERE own_mark.signal_id IS NOT NULL
      ) touched
      GROUP BY touched.id
    )
    SELECT item.*, ${instantKey(sql`item.finished_at`)} COLLATE "C" AS sort_key
    FROM (
      SELECT ${INBOX_ITEM_TYPE.TASK} AS type, ${entities.id} AS id,
        ${entities.workspaceId} AS workspace_id, ${entities.displayName} AS title,
        ${isDeadline} AS is_deadline, NULL::text AS signal_kind, ${taskDay} AS day, NULL::text AS day_group,
        NULL::text AS reason, NULL::text AS passed_on_by,
        ${taskFinishable} AS finishable,
        CASE WHEN ${taskSeen} THEN ${INBOX_OUTCOME.SEEN}
          ELSE ${INBOX_OUTCOME.DONE} END AS outcome,
        coalesce(${entities.updatedAt}, ${entities.createdAt}) AS updated_at,
        CASE WHEN ${taskSeen} THEN own_mark.seen_at ELSE coalesce(last_change.at, ${entities.updatedAt}) END AS finished_at,
        CASE WHEN ${entities.status} = ${TASK_STATUS.DONE}
          AND last_change.previous IN (${TASK_STATUS.OPEN}, ${TASK_STATUS.IN_PROGRESS}, ${TASK_STATUS.IN_REVIEW})
          THEN last_change.previous END AS restore_status,
        ${entities.status} IS NOT DISTINCT FROM ${TASK_STATUS.CANCELLED} AS cancelled
      FROM touched_task
      INNER JOIN ${entities} ON ${entities.id} = touched_task.id
      LEFT JOIN LATERAL (
        SELECT ${auditLogs.userId} AS actor, ${auditLogs.createdAt} AS at,
          CASE WHEN ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.ENTITY}
            THEN (${changes})->'status'->>'old' END AS previous,
          CASE WHEN ${nextStatus} = ${WORK_OBLIGATION_STATUS.COMPLETED} THEN ${TASK_STATUS.DONE}
            ELSE ${nextStatus} END AS next_status
        FROM ${auditLogs}
        WHERE ${changedStatus} AND ${auditLogs.resourceId} = ${entities.id}::text
        -- A task update writes both records in the same transaction. Only
        -- the entity record has the task's previous status.
        ORDER BY ${auditLogs.createdAt} DESC, (${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.ENTITY}) DESC, ${auditLogs.id} DESC LIMIT 1
      ) last_change ON last_change.next_status = ${entities.status}
      INNER JOIN ${workspaces} ON ${workspaces.id} = ${entities.workspaceId}
      LEFT JOIN ${workObligations} ON ${workObligations.entityId} = ${entities.id}
      LEFT JOIN own_mark ON own_mark.entity_id = ${entities.id}
      WHERE ${workspaces.organizationId} = ${organizationId}
        AND ${ne(workspaces.status, WORKSPACE_STATUS.deleting)}
        AND ${workTask(entities)}
        AND (${taskSeen} OR (
          ${inArray(entities.status, [...TASK_CLOSED_STATUSES])}
          AND (touched_task.theirs OR last_change.actor = ${userId})
        ))
      UNION ALL
      SELECT ${INBOX_ITEM_TYPE.SIGNAL}, ${signals.id}, ${signals.workspaceId},
        ${signals.title}, false, ${signals.kind}, ${signalDay}, NULL::text, NULL::text,
        NULL::text, true,
        CASE WHEN ${signalSeen} THEN ${INBOX_OUTCOME.SEEN} ELSE ${signals.status} END, ${signals.updatedAt},
        CASE WHEN ${signalSeen} THEN own_mark.seen_at ELSE ${signals.resolvedAt} END, NULL::text, false
      FROM touched_signal
      INNER JOIN ${signals} ON ${signals.id} = touched_signal.id
      LEFT JOIN own_mark ON own_mark.signal_id = ${signals.id}
      WHERE ${and(
        eq(signals.organizationId, organizationId),
        signalVisibilityCondition(memberRole),
        notInArray(signals.kind, REPORTS_ON_A_TASK),
      )}
        AND (${signalSeen} OR (
          ${inArray(signals.status, [SIGNAL_STATUS.ACCEPTED, SIGNAL_STATUS.DISMISSED])}
          -- A signal that became a task is shown as that task.
          AND ${signals.acceptedResult}->'result'->>'entityId' IS NULL
          AND touched_signal.theirs
        ))
    ) item
    WHERE ${finishedLately}`;
};

/** Everything that waits for the reader now or later, aliased `item`. */
export const waitingInboxItems = (reader: InboxReader): SQL =>
  sql`(WITH ${audienceCtes(reader)} ${waitingRows(reader)}) item`;

/** The rows of one view, aliased `item`, to select `INBOX_ITEM_COLUMNS` from. */
export const inboxItems = (view: InboxList, reader: InboxReader): SQL => {
  switch (view) {
    case INBOX_LIST.NEEDS_YOU:
      return sql`(WITH ${audienceCtes(reader)} SELECT * FROM (${waitingRows(reader)}) waiting WHERE NOT waiting.put_off) item`;
    case INBOX_LIST.LATER:
      return sql`(WITH ${audienceCtes(reader)} SELECT * FROM (${waitingRows(reader)}) waiting WHERE waiting.put_off) item`;
    case INBOX_LIST.WITH_OTHERS:
      return sql`(WITH ${audienceCtes(reader)} ${rowsWithOthers(reader)}) item`;
    case INBOX_LIST.DONE:
      return sql`(${finishedItems(reader)}) item`;
    default: {
      view satisfies never;
      return panic(`Unhandled inbox view: ${String(view)}`);
    }
  }
};

/** The size of each unfinished view: the rows of `inboxItems`, read in one go. */
export const inboxCounts = (reader: InboxReader): SQL => sql`(
  WITH ${audienceCtes(reader)}
  SELECT
    count(*) FILTER (WHERE NOT waiting.put_off)::int AS needs_you,
    count(*) FILTER (WHERE waiting.put_off)::int AS later,
    (SELECT count(*)::int FROM (${rowsWithOthers(reader)}) others) AS with_others
  FROM (${waitingRows(reader)}) waiting
) counts`;
