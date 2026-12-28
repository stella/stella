import { describe, expect, test } from "bun:test";

import {
  NOTIFICATION_ENTITY_TYPES,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import type { DocumentCommentRef } from "@stll/api-contract/notifications";

import { toNotificationListItem } from "@/api/handlers/notifications/read-model";
import { createSafeId } from "@/api/lib/branded-types";

const inFile = (paraId: string): DocumentCommentRef => ({
  date: null,
  paraId,
  propertyId: "property-1",
});

const NEWEST = {
  id: createSafeId<"notification">(),
  kind: NOTIFICATION_KIND.COMMENT,
  metadata: { actorName: "Ada" },
  entityId: "item-1",
  workspaceId: null,
  commentId: createSafeId<"comment">(),
  documentComment: inFile("5A3B1C2D"),
  readAt: null,
  createdAt: new Date("2026-12-01T09:00:00.000Z"),
};
const UNREAD = {
  count: 3,
  told: {
    kind: NOTIFICATION_KIND.MENTION,
    metadata: { actorName: "Tom" },
    commentId: createSafeId<"comment">(),
    documentComment: inFile("5A3B1C2E"),
  },
};
const AVAILABLE = { status: "available", name: null } as const;

describe.each([...NOTIFICATION_ENTITY_TYPES])("a %s's row", (entityType) => {
  const newest = { ...NEWEST, entityType };

  test("takes its words and where it opens from the one event it tells of", () => {
    expect(toNotificationListItem(newest, UNREAD, AVAILABLE)).toMatchObject({
      ...UNREAD.told,
      id: newest.id,
      unreadEventCount: 3,
    });
  });

  test("opens the item when the event it tells of is about no comment", () => {
    const told = { ...UNREAD.told, commentId: null, documentComment: null };
    expect(
      toNotificationListItem(newest, { count: 2, told }, AVAILABLE),
    ).toMatchObject(told);
  });

  test("tells of the newest event once all of them are read", () => {
    const { commentId, documentComment, kind, metadata } = newest;
    expect(toNotificationListItem(newest, undefined, AVAILABLE)).toMatchObject({
      commentId,
      documentComment,
      kind,
      metadata,
      unreadEventCount: 0,
    });
  });

  test("says neither who, what nor where once it cannot be opened", () => {
    expect(
      toNotificationListItem(newest, UNREAD, { status: "unavailable" }),
    ).toMatchObject({
      commentId: null,
      documentComment: null,
      metadata: {},
      unreadEventCount: 1,
    });
  });
});
