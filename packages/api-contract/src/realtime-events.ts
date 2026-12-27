import * as v from "valibot";

import { apiDateTimeSchema } from "./api-date";
import { FLOW_RUN_STATUSES, FLOW_RUN_STEP_STATUSES } from "./flow-status";
import {
  isResourceRef,
  isResourceType,
  type ResourceRef,
  type ResourceType,
} from "./resource-ref";

export const REALTIME_EVENT_TYPE = {
  CHAT_BACKGROUND_TASKS_CHANGED: "chat-background-tasks.changed",
  CHAT_COMMENTS_CHANGED: "chat-comments.changed",
  LAW_SUGGESTION_COMPUTER_CHANGED: "law-suggestion-computer.changed",
  CHAT_QUEUE_CHANGED: "chat-queue.changed",
  CHAT_RUNS_CHANGED: "chat-runs.changed",
  CHAT_THREADS_CHANGED: "chat-threads.changed",
  DESKTOP_EDIT_SESSION_CLOSED: "__desktop_edit_session_closed__",
  FLOW_RUN_UPDATE: "flow-run-update",
  NEW_NOTIFICATION: "new-notification",
  RESOURCE_DELETED: "resource.deleted",
  RESOURCE_SET_UPDATED: "resource-set.updated",
  RESOURCE_UPDATED: "resource.updated",
  RESOURCES_CHANGED: "resources.changed",
  SESSION_CLOSED: "session-closed",
  SESSION_TAKEN_OVER: "session-taken-over",
  TAKEOVER_REQUESTED: "takeover-requested",
  TIMERS_CHANGED: "timers.changed",
  WORKFLOW_EXTRACTION_PREVIEW: "workflow-extraction-preview",
} as const;

export const RESOURCE_CHANGE_TYPE = {
  DELETED: "deleted",
  UPDATED: "updated",
} as const;

export const MAX_RESOURCE_CHANGES_PER_EVENT = 100;

const nonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));

const resourceRefSchema = v.custom<ResourceRef>(isResourceRef);

export const RESOURCE_MUTATION_ID_HEADER = "x-stella-mutation-id";

const resourceMutationIdSchema = v.pipe(v.string(), v.uuid());

export const parseResourceMutationId = (value: unknown): string | undefined => {
  const result = v.safeParse(resourceMutationIdSchema, value);
  return result.success ? result.output : undefined;
};

const resourceMutationDigestSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{64}$/u),
);

const resourceUpdatedEventSchema = v.object({
  mutationDigest: v.optional(resourceMutationDigestSchema),
  type: v.literal(REALTIME_EVENT_TYPE.RESOURCE_UPDATED),
  resource: resourceRefSchema,
});

const resourceDeletedEventSchema = v.object({
  mutationDigest: v.optional(resourceMutationDigestSchema),
  type: v.literal(REALTIME_EVENT_TYPE.RESOURCE_DELETED),
  resource: resourceRefSchema,
});

const resourceChangeSchema = v.variant("change", [
  v.object({
    change: v.literal(RESOURCE_CHANGE_TYPE.UPDATED),
    resource: resourceRefSchema,
  }),
  v.object({
    change: v.literal(RESOURCE_CHANGE_TYPE.DELETED),
    resource: resourceRefSchema,
  }),
]);

const resourcesChangedEventSchema = v.object({
  mutationDigest: v.optional(resourceMutationDigestSchema),
  type: v.literal(REALTIME_EVENT_TYPE.RESOURCES_CHANGED),
  changes: v.pipe(
    v.array(resourceChangeSchema),
    v.minLength(1),
    v.maxLength(MAX_RESOURCE_CHANGES_PER_EVENT),
  ),
});

const resourceChangeCountSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MAX_RESOURCE_CHANGES_PER_EVENT),
);

const resourceSetUpdatedEventSchema = v.object({
  mutationDigest: v.optional(resourceMutationDigestSchema),
  type: v.literal(REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED),
  resourceType: v.custom<ResourceType>(isResourceType),
});

const resourceRealtimeEventSchema = v.variant("type", [
  resourceUpdatedEventSchema,
  resourceDeletedEventSchema,
  resourcesChangedEventSchema,
  resourceSetUpdatedEventSchema,
]);

const workflowExtractionPreviewEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.WORKFLOW_EXTRACTION_PREVIEW),
  data: v.object({
    entityId: nonEmptyStringSchema,
    entityVersionId: nonEmptyStringSchema,
    propertyId: nonEmptyStringSchema,
    answer: v.nullable(v.string()),
    status: v.picklist(["streaming", "clear"]),
  }),
});

const flowRunUpdateEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.FLOW_RUN_UPDATE),
  data: v.object({
    runId: nonEmptyStringSchema,
    status: v.picklist(FLOW_RUN_STATUSES),
    currentStepIndex: v.number(),
    steps: v.array(
      v.object({
        index: v.number(),
        status: v.picklist(FLOW_RUN_STEP_STATUSES),
      }),
    ),
  }),
});

const workspaceRealtimeEventSchema = v.variant("type", [
  resourceUpdatedEventSchema,
  resourceDeletedEventSchema,
  resourcesChangedEventSchema,
  resourceSetUpdatedEventSchema,
  workflowExtractionPreviewEventSchema,
  flowRunUpdateEventSchema,
]);

const organizationRealtimeEventSchema = resourceSetUpdatedEventSchema;

/**
 * User-channel event announcing that the recipient's notification list
 * changed. Deliberately content-free: the stream fans out to every tab a user
 * has open, including tabs on other organizations, so it carries no row id, no
 * kind and no metadata. The client re-reads the first page and the unread
 * count through the ordinary authorized endpoint.
 */
const newNotificationEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.NEW_NOTIFICATION),
  data: v.null(),
});

/**
 * User-channel event announcing that one of the recipient's chat runs started,
 * started or stopped waiting on them, or ended. Content-free for the same
 * reason as the notification event: the client re-reads its active runs
 * through the ordinary authorized endpoint. A run that ends with an answer
 * also makes its chat unread, so a client showing chat read states re-reads
 * its chat list too.
 */
const chatRunsChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.CHAT_RUNS_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that the recipient marked one of their chats
 * read or unread, or pinned or unpinned it, on any device. Content-free: the
 * client re-reads its chat list through the ordinary authorized endpoint.
 */
const chatThreadsChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.CHAT_THREADS_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that what one of the recipient's computers
 * runs in the background for their chats changed, or that the computer
 * connected or went away. Content-free: an open chat re-reads its own count
 * through the ordinary authorized endpoint.
 */
const chatBackgroundTasksChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.CHAT_BACKGROUND_TASKS_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that people's comments in a chat the
 * recipient reads changed. Content-free: an open chat re-reads its own
 * comments through the ordinary authorized endpoint.
 */
const chatCommentsChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.CHAT_COMMENTS_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that the messages the recipient queued in
 * one of their chats, or what holds that queue, changed: from any device, or
 * by the server sending or holding them. Content-free: an open chat re-reads
 * its own queue through the ordinary authorized endpoint.
 */
const chatQueueChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.CHAT_QUEUE_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that the recipient's answer to writing law
 * suggestions on their computer changed, or that one began or ended there.
 * Content-free: the client re-reads that setting through the ordinary
 * authorized endpoint.
 */
const lawSuggestionComputerChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.LAW_SUGGESTION_COMPUTER_CHANGED),
  data: v.null(),
});

/**
 * User-channel event announcing that the recipient's own timers changed, on
 * any device or by an administrator ending one. Content-free: the client
 * re-reads its timers through the ordinary authorized endpoint.
 */
const timersChangedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.TIMERS_CHANGED),
  data: v.null(),
});

const userRealtimeEventSchema = v.variant("type", [
  newNotificationEventSchema,
  chatRunsChangedEventSchema,
  chatThreadsChangedEventSchema,
  chatBackgroundTasksChangedEventSchema,
  chatCommentsChangedEventSchema,
  chatQueueChangedEventSchema,
  lawSuggestionComputerChangedEventSchema,
  timersChangedEventSchema,
]);

export type ResourceChange = v.InferOutput<typeof resourceChangeSchema>;

export type ResourceRealtimeEvent = v.InferOutput<
  typeof resourceRealtimeEventSchema
>;

export type WorkspaceRealtimeEvent = v.InferOutput<
  typeof workspaceRealtimeEventSchema
>;
export type OrganizationRealtimeEvent = v.InferOutput<
  typeof organizationRealtimeEventSchema
>;
export type UserRealtimeEvent = v.InferOutput<typeof userRealtimeEventSchema>;

/** A read a client keeps of the person's own state, made again when a user
 * event says it changed. */
export const USER_EVENT_READ = {
  ACTIVE_CHAT_RUNS: "active-chat-runs",
  CHAT_BACKGROUND_TASKS: "chat-background-tasks",
  CHAT_COMMENTS: "chat-comments",
  CHAT_QUEUES: "chat-queues",
  CHAT_THREADS: "chat-threads",
  LAW_SUGGESTION_COMPUTER: "law-suggestion-computer",
  NOTIFICATIONS: "notifications",
  TIMERS: "timers",
} as const;

export type UserEventRead =
  (typeof USER_EVENT_READ)[keyof typeof USER_EVENT_READ];

/**
 * What each user event makes a client read again: the one table every client
 * follows, so none reads less than an event changed. A run that ends with an
 * answer makes its chat unread, so a runs change reads the chats too; a turn
 * that starts may take its message from the chat's queue, and one that ends
 * may hold the queue, so it reads the queues as well.
 */
export const USER_EVENT_READS = {
  [REALTIME_EVENT_TYPE.NEW_NOTIFICATION]: [USER_EVENT_READ.NOTIFICATIONS],
  [REALTIME_EVENT_TYPE.CHAT_RUNS_CHANGED]: [
    USER_EVENT_READ.ACTIVE_CHAT_RUNS,
    USER_EVENT_READ.CHAT_THREADS,
    USER_EVENT_READ.CHAT_QUEUES,
  ],
  [REALTIME_EVENT_TYPE.CHAT_THREADS_CHANGED]: [USER_EVENT_READ.CHAT_THREADS],
  [REALTIME_EVENT_TYPE.CHAT_BACKGROUND_TASKS_CHANGED]: [
    USER_EVENT_READ.CHAT_BACKGROUND_TASKS,
  ],
  [REALTIME_EVENT_TYPE.CHAT_COMMENTS_CHANGED]: [USER_EVENT_READ.CHAT_COMMENTS],
  [REALTIME_EVENT_TYPE.CHAT_QUEUE_CHANGED]: [USER_EVENT_READ.CHAT_QUEUES],
  [REALTIME_EVENT_TYPE.LAW_SUGGESTION_COMPUTER_CHANGED]: [
    USER_EVENT_READ.LAW_SUGGESTION_COMPUTER,
  ],
  [REALTIME_EVENT_TYPE.TIMERS_CHANGED]: [USER_EVENT_READ.TIMERS],
} as const satisfies Record<
  UserRealtimeEvent["type"],
  readonly UserEventRead[]
>;

export const newNotificationRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.NEW_NOTIFICATION,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const chatRunsChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.CHAT_RUNS_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const chatThreadsChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.CHAT_THREADS_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const chatBackgroundTasksChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.CHAT_BACKGROUND_TASKS_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const lawSuggestionComputerChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.LAW_SUGGESTION_COMPUTER_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const chatCommentsChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.CHAT_COMMENTS_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const chatQueueChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.CHAT_QUEUE_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const timersChangedRealtimeEvent = () =>
  ({
    type: REALTIME_EVENT_TYPE.TIMERS_CHANGED,
    data: null,
  }) as const satisfies UserRealtimeEvent;

export const resourceUpdatedRealtimeEvent = (resource: ResourceRef) =>
  ({
    type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
    resource,
  }) as const satisfies ResourceRealtimeEvent;

export const resourceDeletedRealtimeEvent = (resource: ResourceRef) =>
  ({
    type: REALTIME_EVENT_TYPE.RESOURCE_DELETED,
    resource,
  }) as const satisfies ResourceRealtimeEvent;

export const resourceUpdatedChange = (resource: ResourceRef) =>
  ({
    change: RESOURCE_CHANGE_TYPE.UPDATED,
    resource,
  }) as const satisfies ResourceChange;

export const resourceDeletedChange = (resource: ResourceRef) =>
  ({
    change: RESOURCE_CHANGE_TYPE.DELETED,
    resource,
  }) as const satisfies ResourceChange;

export const resourcesChangedRealtimeEvent = (
  changes: readonly ResourceChange[],
): ResourceRealtimeEvent => {
  v.parse(resourceChangeCountSchema, changes.length);
  return {
    type: REALTIME_EVENT_TYPE.RESOURCES_CHANGED,
    changes: [...changes],
  };
};

export const resourceSetUpdatedRealtimeEvent = (
  resourceType: ResourceType,
  mutationDigest?: string,
) =>
  ({
    type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
    resourceType,
    ...(mutationDigest === undefined ? {} : { mutationDigest }),
  }) as const satisfies ResourceRealtimeEvent;

const takeoverRequestedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.TAKEOVER_REQUESTED),
  data: v.object({
    requestedBy: nonEmptyStringSchema,
    requestedAt: apiDateTimeSchema,
  }),
});

const sessionTakenOverEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.SESSION_TAKEN_OVER),
  data: v.object({ message: nonEmptyStringSchema }),
});

const sessionClosedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.SESSION_CLOSED),
  data: v.object({ reason: nonEmptyStringSchema }),
});

const desktopEditSessionClosedEventSchema = v.object({
  type: v.literal(REALTIME_EVENT_TYPE.DESKTOP_EDIT_SESSION_CLOSED),
  data: v.null(),
});

const desktopEditSessionRealtimeEventSchema = v.variant("type", [
  takeoverRequestedEventSchema,
  sessionTakenOverEventSchema,
  sessionClosedEventSchema,
  desktopEditSessionClosedEventSchema,
]);

export type DesktopEditSessionRealtimeEvent = v.InferOutput<
  typeof desktopEditSessionRealtimeEventSchema
>;

/**
 * Every event kind each realtime channel carries, read off the channel's own
 * schema so the list is the channel's contract rather than a copy of it. The
 * keys are the channels the API fans events out on.
 */
export const REALTIME_CHANNEL_EVENT_TYPES = {
  workspace: workspaceRealtimeEventSchema.options.map(
    (option) => option.entries.type.literal,
  ),
  organization: [organizationRealtimeEventSchema.entries.type.literal],
  user: userRealtimeEventSchema.options.map(
    (option) => option.entries.type.literal,
  ),
  session: desktopEditSessionRealtimeEventSchema.options.map(
    (option) => option.entries.type.literal,
  ),
} as const satisfies {
  workspace: readonly WorkspaceRealtimeEvent["type"][];
  organization: readonly OrganizationRealtimeEvent["type"][];
  user: readonly UserRealtimeEvent["type"][];
  session: readonly DesktopEditSessionRealtimeEvent["type"][];
};

export type RealtimeChannel = keyof typeof REALTIME_CHANNEL_EVENT_TYPES;
export type DesktopEditSessionClientEvent = Exclude<
  DesktopEditSessionRealtimeEvent,
  { type: typeof REALTIME_EVENT_TYPE.DESKTOP_EDIT_SESSION_CLOSED }
>;

export const parseWorkspaceRealtimeEvent = (
  input: unknown,
): WorkspaceRealtimeEvent | null => {
  const result = v.safeParse(workspaceRealtimeEventSchema, input);
  return result.success ? result.output : null;
};

export const parseOrganizationRealtimeEvent = (
  input: unknown,
): OrganizationRealtimeEvent | null => {
  const result = v.safeParse(organizationRealtimeEventSchema, input);
  return result.success ? result.output : null;
};

export const parseUserRealtimeEvent = (
  input: unknown,
): UserRealtimeEvent | null => {
  const result = v.safeParse(userRealtimeEventSchema, input);
  return result.success ? result.output : null;
};

export const parseDesktopEditSessionRealtimeEvent = (
  input: unknown,
): DesktopEditSessionRealtimeEvent | null => {
  const result = v.safeParse(desktopEditSessionRealtimeEventSchema, input);
  return result.success ? result.output : null;
};
