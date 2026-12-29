/**
 * Notifications: per-user, transient awareness pointers ("you were mentioned",
 * "you were assigned a task", "your export finished", "your computer's agent
 * can continue", "announcement").
 *
 * A notification carries no actionable work state and never represents a
 * deadline or governed work — that is the signals/obligations system. Its only
 * state is read/unread.
 *
 * The database stores the KIND, never an i18n key. The web maps kind to a
 * translation key. `NOTIFICATION_METADATA` binds each kind to the exact set of
 * ICU parameters its message renders, so a producer cannot send parameters the
 * message does not use and a new kind cannot land without deciding both.
 */

export const NOTIFICATION_KIND = {
  MENTION: "mention",
  COMMENT: "comment",
  CHAT_COMMENT: "chat_comment",
  CHAT_SHARED: "chat_shared",
  TASK_ASSIGNED: "task_assigned",
  INBOX_ITEM_PASSED_ON: "inbox_item_passed_on",
  REQUEST_ACCEPTED: "request_accepted",
  REQUEST_DECLINED: "request_declined",
  REQUEST_REOPENED: "request_reopened",
  REPORT_EXPORT_SUCCEEDED: "report_export_succeeded",
  REPORT_EXPORT_FAILED: "report_export_failed",
  LOCAL_RUN_LIMIT_RESET: "local_run_limit_reset",
  INBOUND_EMAIL_REFUSED: "inbound_email_refused",
  DRAFT_KEPT: "draft_kept",
  ANNOUNCEMENT: "announcement",
} as const;
export type NotificationKind =
  (typeof NOTIFICATION_KIND)[keyof typeof NOTIFICATION_KIND];
export const NOTIFICATION_KINDS = [
  NOTIFICATION_KIND.MENTION,
  NOTIFICATION_KIND.COMMENT,
  NOTIFICATION_KIND.CHAT_COMMENT,
  NOTIFICATION_KIND.CHAT_SHARED,
  NOTIFICATION_KIND.TASK_ASSIGNED,
  NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
  NOTIFICATION_KIND.REQUEST_ACCEPTED,
  NOTIFICATION_KIND.REQUEST_DECLINED,
  NOTIFICATION_KIND.REQUEST_REOPENED,
  NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
  NOTIFICATION_KIND.REPORT_EXPORT_FAILED,
  NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET,
  NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
  NOTIFICATION_KIND.DRAFT_KEPT,
  NOTIFICATION_KIND.ANNOUNCEMENT,
] as const satisfies readonly NotificationKind[];

/**
 * Kinds nothing files any more. Rows filed under them stay stored, and no
 * list, count, alert or email reads them.
 */
export const RETIRED_NOTIFICATION_KINDS = [
  "flow_run_completed",
  "flow_run_failed",
  "flow_run_awaiting_approval",
] as const;
export type RetiredNotificationKind =
  (typeof RETIRED_NOTIFICATION_KINDS)[number];

/** Every kind a stored row may have. The database's check lists them in this
 *  order, so a change here is a migration. */
export const STORED_NOTIFICATION_KINDS = [
  NOTIFICATION_KIND.MENTION,
  NOTIFICATION_KIND.COMMENT,
  NOTIFICATION_KIND.CHAT_COMMENT,
  NOTIFICATION_KIND.CHAT_SHARED,
  NOTIFICATION_KIND.TASK_ASSIGNED,
  NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
  NOTIFICATION_KIND.REQUEST_ACCEPTED,
  NOTIFICATION_KIND.REQUEST_DECLINED,
  NOTIFICATION_KIND.REQUEST_REOPENED,
  NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED,
  NOTIFICATION_KIND.REPORT_EXPORT_FAILED,
  ...RETIRED_NOTIFICATION_KINDS,
  NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET,
  NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
  NOTIFICATION_KIND.DRAFT_KEPT,
  NOTIFICATION_KIND.ANNOUNCEMENT,
] as const satisfies readonly (NotificationKind | RetiredNotificationKind)[];

// Where each kind sits, by who causes it: someone asking something of you
// first, then your own work's results, then what the organization posts. A
// kind added to the contract fails to compile here until it has a place.
const NOTIFICATION_KIND_RANK = {
  [NOTIFICATION_KIND.MENTION]: 1,
  [NOTIFICATION_KIND.COMMENT]: 2,
  [NOTIFICATION_KIND.CHAT_COMMENT]: 3,
  [NOTIFICATION_KIND.TASK_ASSIGNED]: 4,
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: 5,
  [NOTIFICATION_KIND.CHAT_SHARED]: 6,
  [NOTIFICATION_KIND.DRAFT_KEPT]: 7,
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: 8,
  [NOTIFICATION_KIND.REQUEST_DECLINED]: 9,
  [NOTIFICATION_KIND.REQUEST_REOPENED]: 10,
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: 11,
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: 12,
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: 13,
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: 14,
  [NOTIFICATION_KIND.ANNOUNCEMENT]: 15,
} as const satisfies Record<NotificationKind, number>;

/**
 * A comment in a document's file, as a notification points at it. `paraId` is
 * the `w14:paraId` the file names the comment by; it stays across versions. A
 * later comment can take the id of a deleted one, so `date`, as the file spells
 * it, tells the two apart; null in a comment that has none.
 */
export type DocumentCommentRef = {
  date: string | null;
  paraId: string;
  propertyId: string;
};

/** The key each kind's title and description sit under in every client's
 *  messages (`notifications.preferences.kinds.<key>`), so the web and the
 *  phone name a kind with the same words. */
export const NOTIFICATION_KIND_MESSAGE_KEY = {
  [NOTIFICATION_KIND.MENTION]: "mention",
  [NOTIFICATION_KIND.COMMENT]: "comment",
  [NOTIFICATION_KIND.CHAT_COMMENT]: "chatComment",
  [NOTIFICATION_KIND.CHAT_SHARED]: "chatShared",
  [NOTIFICATION_KIND.TASK_ASSIGNED]: "taskAssigned",
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: "inboxItemPassedOn",
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: "requestAccepted",
  [NOTIFICATION_KIND.REQUEST_DECLINED]: "requestDeclined",
  [NOTIFICATION_KIND.REQUEST_REOPENED]: "requestReopened",
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: "reportExportSucceeded",
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: "reportExportFailed",
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: "localRunLimitReset",
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: "inboundEmailRefused",
  [NOTIFICATION_KIND.DRAFT_KEPT]: "draftKept",
  [NOTIFICATION_KIND.ANNOUNCEMENT]: "announcement",
} as const satisfies Record<NotificationKind, string>;

/** The order kinds are listed in where a person chooses how each reaches
 *  them, on every client. */
export const NOTIFICATION_KIND_ORDER: readonly NotificationKind[] = [
  ...NOTIFICATION_KINDS,
].sort(
  (left, right) => NOTIFICATION_KIND_RANK[left] - NOTIFICATION_KIND_RANK[right],
);

const INBOX_NOTIFICATION_KINDS: ReadonlySet<NotificationKind> = new Set([
  NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
  NOTIFICATION_KIND.REQUEST_ACCEPTED,
  NOTIFICATION_KIND.REQUEST_DECLINED,
  NOTIFICATION_KIND.REQUEST_REOPENED,
]);

/** The kinds a client lists: those of the Inbox only where it has one. */
export const listedNotificationKinds = ({
  inbox,
}: {
  inbox: boolean;
}): readonly NotificationKind[] =>
  inbox
    ? NOTIFICATION_KIND_ORDER
    : NOTIFICATION_KIND_ORDER.filter(
        (kind) => !INBOX_NOTIFICATION_KINDS.has(kind),
      );

/**
 * The entity a notification points at. Closed so a pointer can only name a
 * shape the client knows how to resolve; `null` is the announcement case,
 * which points at nothing.
 */
export const NOTIFICATION_ENTITY_TYPE = {
  CHAT_THREAD: "chat_thread",
  CORRESPONDENCE_DROP: "correspondence_drop",
  DOCUMENT: "document",
  ENTITY: "entity",
  RECOVERY_DRAFT: "recovery_draft",
  REPORT_EXPORT: "report_export",
  SIGNAL: "signal",
  TASK: "task",
} as const;
export type NotificationEntityType =
  (typeof NOTIFICATION_ENTITY_TYPE)[keyof typeof NOTIFICATION_ENTITY_TYPE];
export const NOTIFICATION_ENTITY_TYPES = [
  NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
  NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP,
  NOTIFICATION_ENTITY_TYPE.DOCUMENT,
  NOTIFICATION_ENTITY_TYPE.ENTITY,
  NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT,
  NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT,
  NOTIFICATION_ENTITY_TYPE.SIGNAL,
  NOTIFICATION_ENTITY_TYPE.TASK,
] as const satisfies readonly NotificationEntityType[];

/** What a row of a retired kind points at. */
export const RETIRED_NOTIFICATION_ENTITY_TYPE = "flow_run";

/** Every entity type a stored row may point at, in the order the database's
 *  check lists them. */
export const STORED_NOTIFICATION_ENTITY_TYPES = [
  NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
  NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP,
  NOTIFICATION_ENTITY_TYPE.DOCUMENT,
  NOTIFICATION_ENTITY_TYPE.ENTITY,
  RETIRED_NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT,
  NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT,
  NOTIFICATION_ENTITY_TYPE.SIGNAL,
  NOTIFICATION_ENTITY_TYPE.TASK,
] as const satisfies readonly (
  NotificationEntityType | typeof RETIRED_NOTIFICATION_ENTITY_TYPE
)[];

/**
 * One value per item an inbox lists: what its rows point at, or the row itself
 * when it points at nothing. An item keeps it while its newest event changes.
 */
export const notificationItemKey = ({
  entityId,
  entityType,
  id,
}: {
  entityId: string | null;
  entityType: NotificationEntityType | null;
  id: string;
}): string =>
  entityType === null || entityId === null ? id : `${entityType}:${entityId}`;

/** Whether a person silenced an item: then only a mention of them reaches them. */
export const NOTIFICATION_MUTE_STATE = {
  muted: "muted",
  unmuted: "unmuted",
} as const;
export type NotificationMuteState =
  (typeof NOTIFICATION_MUTE_STATE)[keyof typeof NOTIFICATION_MUTE_STATE];

/**
 * How long an email waits for its notification to be read in the app. The
 * wait is the job's own, kept in the queue, so a restart neither loses nor
 * restarts it.
 */
export const NOTIFICATION_EMAIL_DELAY_SECONDS = 120;

/**
 * Values a message parameter may take. Deliberately narrow: metadata is
 * message input, not a payload, so it can never carry nested state.
 */
export type NotificationMetadataValue = Record<string, string | number>;

/**
 * Compile-time totality gate for the metadata map below. A kind added to
 * `NOTIFICATION_KIND` without a metadata shape fails this constraint, so the
 * two can never drift.
 */
type TotalMetadataMap<
  T extends Record<NotificationKind, NotificationMetadataValue>,
> = T;

/**
 * Per kind, the exact ICU parameters its message renders. Adding a field here
 * without adding the placeholder (or the reverse) is caught by the web's
 * `i18n:check` on the message and by the producer's own call site here.
 */
export type NotificationMetadataByKind = TotalMetadataMap<{
  [NOTIFICATION_KIND.MENTION]: { actorName: string };
  // Who wrote it, never the words: the link opens the comment as it is now.
  [NOTIFICATION_KIND.COMMENT]: { actorName: string };
  [NOTIFICATION_KIND.CHAT_COMMENT]: { actorName: string };
  // Who shared it, never the chat's title.
  [NOTIFICATION_KIND.CHAT_SHARED]: { actorName: string };
  // Who assigned it, never the task's name: like a mention, the row is a
  // pointer, and the link opens the task as it is now rather than a title
  // frozen at the moment of assignment.
  [NOTIFICATION_KIND.TASK_ASSIGNED]: { actorName: string };
  // Who passed it on or decided it, never what the item says.
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: { actorName: string };
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: { actorName: string };
  [NOTIFICATION_KIND.REQUEST_DECLINED]: { actorName: string };
  [NOTIFICATION_KIND.REQUEST_REOPENED]: { actorName: string };
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: Record<string, never>;
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: Record<string, never>;
  // Points at the chat; the reset time already passed when it is filed.
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: Record<string, never>;
  // Whose email it was: the member's name, or the shared mailbox's address.
  // Nothing of the email: the matter's list names its attachment and reason.
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: { actorName: string };
  // Who ended the edit, and until when its text is kept, in epoch
  // milliseconds; never the document's name.
  [NOTIFICATION_KIND.DRAFT_KEPT]: { actorName: string; keptUntil: number };
  [NOTIFICATION_KIND.ANNOUNCEMENT]: { title: string };
}>;

/** The kind plus the metadata that kind's message needs, as one union. */
export type NotificationContent = {
  [K in NotificationKind]: {
    kind: K;
    metadata: NotificationMetadataByKind[K];
  };
}[NotificationKind];

/** Longest announcement title the operator endpoint accepts. */
export const ANNOUNCEMENT_TITLE_MAX_LENGTH = 200;
