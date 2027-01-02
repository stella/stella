import type { Href } from "expo-router";
import * as v from "valibot";

import { documentCommentKey } from "@stll/api-contract/document-comment";

import type { NotificationSummary } from "@/state/notifications";

const pointerEntries = {
  commentId: v.nullish(v.string()),
  documentCommentId: v.nullish(v.string()),
  documentPropertyId: v.nullish(v.string()),
  entityId: v.nullish(v.string()),
  entityType: v.nullish(v.string()),
  workspaceId: v.nullish(v.string()),
};

/**
 * What a notification carries for the app to open: opaque ids only, never a
 * matter's or a document's name, since the alert passes through Apple.
 */
const pushDataSchema = v.object({
  ...pointerEntries,
  notificationId: v.nullish(v.string()),
});

const pushSchema = v.object({ stella: pushDataSchema });

/** iOS hands the app all of a push under its trigger and nothing as content. */
const pushTriggerSchema = v.object({
  type: v.literal("push"),
  payload: v.record(v.string(), v.unknown()),
});

/** A notification as the phone hands it over. */
type PushRequest = {
  readonly content: { readonly data?: unknown };
  readonly trigger: unknown;
};

/** What the server put in a push, under `stella` beside `aps`. */
const readPush = ({ content, trigger }: PushRequest) => {
  const pushed = v.safeParse(pushTriggerSchema, trigger);
  return v.safeParse(
    pushSchema,
    pushed.success ? pushed.output.payload : content.data,
  );
};

type NotificationPointer = v.InferOutput<
  v.ObjectSchema<typeof pointerEntries, undefined>
>;

/**
 * Where a pointer leads: the chat, the document or the item it names, in its
 * matter, each at the comment it tells of, else the matter; null for one that
 * names nothing.
 */
const routeForPointer = ({
  commentId,
  documentCommentId,
  documentPropertyId,
  entityId,
  entityType,
  workspaceId,
}: NotificationPointer): Href | null => {
  // A chat opens by its id, inside or outside a matter.
  if (
    entityType === "chat_thread" &&
    entityId !== null &&
    entityId !== undefined
  ) {
    // A matter's chat reads only within its matter.
    return {
      pathname: "/thread/[threadId]",
      params: {
        ...(workspaceId === null || workspaceId === undefined
          ? {}
          : { matterId: workspaceId }),
        ...(commentId === null || commentId === undefined ? {} : { commentId }),
        threadId: entityId,
      },
    };
  }
  if (workspaceId === null || workspaceId === undefined) {
    return null;
  }
  if (
    (entityType === "entity" || entityType === "task") &&
    entityId !== null &&
    entityId !== undefined
  ) {
    return {
      pathname: "/matter/[workspaceId]/[entityId]",
      params:
        commentId === null || commentId === undefined
          ? { entityId, workspaceId }
          : { commentId, entityId, workspaceId },
    };
  }
  if (
    entityType === "document" &&
    entityId !== null &&
    entityId !== undefined
  ) {
    return {
      pathname: "/document/[workspaceId]/[entityId]",
      params: {
        ...(documentCommentId ? { comment: documentCommentId } : {}),
        entityId,
        ...(documentPropertyId ? { file: documentPropertyId } : {}),
        workspaceId,
      },
    };
  }
  return { pathname: "/matter/[workspaceId]", params: { workspaceId } };
};

/** Where a row of the notifications list leads; null for one that leads nowhere. */
export const routeForNotification = ({
  documentComment,
  item,
  ...pointer
}: NotificationSummary): Href | null =>
  item.status === "unavailable"
    ? null
    : routeForPointer({
        ...pointer,
        documentCommentId:
          documentComment === null ? null : documentCommentKey(documentComment),
        documentPropertyId: documentComment?.propertyId,
      });

/**
 * Whether a push only repeats what the person already sees: news of the chat
 * on their screen. A comment may sit out of view there, so it still alerts.
 */
export const isPushOnScreen = (
  request: PushRequest,
  threadOnScreen: string | undefined,
): boolean => {
  const parsed = readPush(request);
  if (!parsed.success || threadOnScreen === undefined) {
    return false;
  }
  const { commentId, entityId, entityType } = parsed.output.stella;
  return (
    entityType === "chat_thread" &&
    entityId === threadOnScreen &&
    (commentId === null || commentId === undefined)
  );
};

/**
 * What a tapped push opens, and the notification it told of. Data the app
 * cannot read opens the app's first tab and nothing more.
 */
export const openedPush = (
  request: PushRequest,
): { href: Href; notificationId: string | null } => {
  const parsed = readPush(request);
  if (!parsed.success) {
    return { href: "/", notificationId: null };
  }
  const { notificationId, ...pointer } = parsed.output.stella;
  return {
    href: routeForPointer(pointer) ?? "/",
    notificationId: notificationId ?? null,
  };
};
