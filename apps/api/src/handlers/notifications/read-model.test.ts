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
  commentId: createSafeId<"comment">(),
  documentComment: inFile("5A3B1C2E"),
  mentionMetadata: { actorName: "Tom" },
};

describe.each([...NOTIFICATION_ENTITY_TYPES])("a %s's row", (entityType) => {
  const newest = { ...NEWEST, entityType };

  test("opens at the newest unread comment and speaks for the unread mention", () => {
    expect(
      toNotificationListItem(newest, UNREAD, {
        status: "available",
        name: null,
      }),
    ).toMatchObject({
      commentId: UNREAD.commentId,
      documentComment: UNREAD.documentComment,
      kind: NOTIFICATION_KIND.MENTION,
      metadata: UNREAD.mentionMetadata,
      unreadEventCount: 3,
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
