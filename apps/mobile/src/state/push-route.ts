import type { Href } from "expo-router";
import * as v from "valibot";

const pointerEntries = {
  commentId: v.nullish(v.string()),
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

type NotificationPointer = v.InferOutput<
  v.ObjectSchema<typeof pointerEntries, undefined>
>;

/**
 * Where a notification leads: the chat it points at, or the item it points at
 * in its matter, at the comment it tells of, else the matter; null for one
 * that points at nothing.
 */
export const routeForNotification = ({
  commentId,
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
      params:
        workspaceId === null || workspaceId === undefined
          ? { threadId: entityId }
          : { matterId: workspaceId, threadId: entityId },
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
  return { pathname: "/matter/[workspaceId]", params: { workspaceId } };
};

/**
 * What a tapped push opens, and the notification it told of. Data the app
 * cannot read opens the app's first tab and nothing more.
 */
export const openedPush = (
  data: unknown,
): { href: Href; notificationId: string | null } => {
  // The server puts its part beside `aps`, under `stella`.
  const parsed = v.safeParse(pushSchema, data);
  if (!parsed.success) {
    return { href: "/", notificationId: null };
  }
  const { notificationId, ...pointer } = parsed.output.stella;
  return {
    href: routeForNotification(pointer) ?? "/",
    notificationId: notificationId ?? null,
  };
};
