import { describe, expect, test } from "bun:test";

import { NOTIFICATION_ENTITY_TYPE } from "@stll/api-contract/notifications";

import { notificationAppPath } from "@/api/lib/email/notification-app-path";

const ORIGIN = "https://app.example.test";
const WORKSPACE_ID = "019a0000-0000-7000-8000-000000000701";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000702";
const FIELD_ID = "019a0000-0000-7000-8000-000000000703";
// Every character that would end or split a path segment or a query value.
const RESERVED = "a/b?c&d=e#f %+";

describe("the path a mention opens", () => {
  test("a document mention opens the document's page on its file", () => {
    expect(
      notificationAppPath({
        commentId: null,
        documentComment: null,
        documentFieldId: FIELD_ID,
        entityId: ENTITY_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
        workspaceId: WORKSPACE_ID,
      }),
    ).toBe(
      `/workspaces/${WORKSPACE_ID}/all/document?entity=${ENTITY_ID}&field=${FIELD_ID}`,
    );
  });

  test("a mention in a document's comment opens at the comment", () => {
    expect(
      notificationAppPath({
        commentId: null,
        documentComment: {
          date: "2026-12-01T09:00:00Z",
          paraId: "5A3B1C2D",
          propertyId: ENTITY_ID,
        },
        documentFieldId: FIELD_ID,
        entityId: ENTITY_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
        workspaceId: WORKSPACE_ID,
      }),
    ).toBe(
      `/workspaces/${WORKSPACE_ID}/all/document?entity=${ENTITY_ID}&field=${FIELD_ID}&comment=5A3B1C2D%402026-12-01T09%3A00%3A00Z`,
    );
  });

  test("a document mention without a file opens nothing", () => {
    expect(
      notificationAppPath({
        commentId: null,
        documentComment: null,
        documentFieldId: null,
        entityId: ENTITY_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
        workspaceId: WORKSPACE_ID,
      }),
    ).toBeNull();
  });

  test("a list item mention still opens Lists", () => {
    expect(
      notificationAppPath({
        commentId: null,
        documentComment: null,
        documentFieldId: null,
        entityId: ENTITY_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.ENTITY,
        workspaceId: WORKSPACE_ID,
      }),
    ).toBe(`/workspaces/${WORKSPACE_ID}/lists`);
  });

  test("a chat comment opens its chat at the comment, in its matter or outside one", () => {
    const pathIn = (workspaceId: string | null, commentId: string | null) =>
      notificationAppPath({
        commentId,
        documentComment: null,
        documentFieldId: null,
        entityId: ENTITY_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
        workspaceId,
      });
    expect(pathIn(WORKSPACE_ID, FIELD_ID)).toBe(
      `/chat/workspaces/${WORKSPACE_ID}/${ENTITY_ID}?comment=${FIELD_ID}`,
    );
    expect(pathIn(null, FIELD_ID)).toBe(
      `/chat/${ENTITY_ID}?comment=${FIELD_ID}`,
    );
    expect(pathIn(null, null)).toBe(`/chat/${ENTITY_ID}`);
    const reserved = new URL(pathIn(null, RESERVED) ?? "", ORIGIN);
    expect([...reserved.searchParams]).toEqual([["comment", RESERVED]]);
    expect(reserved.hash).toBe("");
  });

  test("an Inbox item opens the Inbox, in a matter or outside one", () => {
    for (const workspaceId of [WORKSPACE_ID, null]) {
      expect(
        notificationAppPath({
          commentId: null,
          documentComment: null,
          documentFieldId: null,
          entityId: ENTITY_ID,
          entityType: NOTIFICATION_ENTITY_TYPE.SIGNAL,
          workspaceId,
        }),
      ).toBe("/inbox");
    }
  });

  test("reserved characters stay inside the document link's own parts", () => {
    const path = notificationAppPath({
      commentId: null,
      documentComment: {
        date: RESERVED,
        paraId: RESERVED,
        propertyId: RESERVED,
      },
      documentFieldId: RESERVED,
      entityId: RESERVED,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      workspaceId: RESERVED,
    });
    const url = new URL(path ?? "", ORIGIN);

    expect(
      url.pathname.split("/").map((part) => decodeURIComponent(part)),
    ).toEqual(["", "workspaces", RESERVED, "all", "document"]);
    expect([...url.searchParams]).toEqual([
      ["entity", RESERVED],
      ["field", RESERVED],
      ["comment", `${RESERVED}@${RESERVED}`],
    ]);
    expect(url.hash).toBe("");
  });

  test("reserved characters stay inside the Lists link's matter segment", () => {
    const path = notificationAppPath({
      commentId: null,
      documentComment: null,
      documentFieldId: null,
      entityId: RESERVED,
      entityType: NOTIFICATION_ENTITY_TYPE.ENTITY,
      workspaceId: RESERVED,
    });
    const url = new URL(path ?? "", ORIGIN);

    expect(
      url.pathname.split("/").map((part) => decodeURIComponent(part)),
    ).toEqual(["", "workspaces", RESERVED, "lists"]);
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
  });

  test("a mention whose matter is gone opens nothing", () => {
    for (const entityType of [
      NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      NOTIFICATION_ENTITY_TYPE.ENTITY,
    ]) {
      expect(
        notificationAppPath({
          commentId: null,
          documentComment: null,
          documentFieldId: FIELD_ID,
          entityId: ENTITY_ID,
          entityType,
          workspaceId: null,
        }),
      ).toBeNull();
    }
  });
});
