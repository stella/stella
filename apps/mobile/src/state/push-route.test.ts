import { describe, expect, test } from "bun:test";

import { openedPush } from "./push-route";

const routeForPush = (data: unknown) => openedPush(data).href;

describe("where a tapped notification leads", () => {
  test("a mention on a list item opens the item in its matter", () => {
    expect(
      routeForPush({
        stella: {
          entityId: "e1",
          entityType: "entity",
          kind: "mention",
          workspaceId: "w1",
        },
      }),
    ).toEqual({
      params: { entityId: "e1", workspaceId: "w1" },
      pathname: "/matter/[workspaceId]/[entityId]",
    });
  });

  test("a mention in a document's comment opens the document at that comment, in the file that holds it", () => {
    const mention = (documentCommentId: string | null) =>
      routeForPush({
        stella: {
          documentCommentId,
          documentPropertyId: documentCommentId && "p2",
          entityId: "d1",
          entityType: "document",
          kind: "mention",
          workspaceId: "w1",
        },
      });
    expect(mention("5A3B1C2D")).toEqual({
      params: {
        comment: "5A3B1C2D",
        entityId: "d1",
        file: "p2",
        workspaceId: "w1",
      },
      pathname: "/document/[workspaceId]/[entityId]",
    });
    expect(mention(null)).toEqual({
      params: { entityId: "d1", workspaceId: "w1" },
      pathname: "/document/[workspaceId]/[entityId]",
    });
  });

  test("a mention in a task's comment opens the task in its matter", () => {
    expect(
      routeForPush({
        stella: {
          entityId: "t1",
          entityType: "task",
          kind: "mention",
          workspaceId: "w1",
        },
      }),
    ).toEqual({
      params: { entityId: "t1", workspaceId: "w1" },
      pathname: "/matter/[workspaceId]/[entityId]",
    });
  });

  test("news of a comment opens the task at that comment, and names what was read", () => {
    expect(
      openedPush({
        stella: {
          commentId: "c1",
          entityId: "t1",
          entityType: "task",
          kind: "comment",
          notificationId: "n1",
          workspaceId: "w1",
        },
      }),
    ).toEqual({
      href: {
        params: { commentId: "c1", entityId: "t1", workspaceId: "w1" },
        pathname: "/matter/[workspaceId]/[entityId]",
      },
      notificationId: "n1",
    });
  });

  test("a comment in a chat opens the chat at that comment", () => {
    expect(
      routeForPush({
        stella: {
          commentId: "comment-1",
          entityId: "thread-1",
          entityType: "chat_thread",
          kind: "chat_comment",
          workspaceId: null,
        },
      }),
    ).toEqual({
      params: { commentId: "comment-1", threadId: "thread-1" },
      pathname: "/thread/[threadId]",
    });
  });

  test("a chat whose agent limit reset opens that chat, within its matter when it has one", () => {
    const chat = (workspaceId: string | null) =>
      routeForPush({
        stella: {
          entityId: "thread-1",
          entityType: "chat_thread",
          kind: "local_run_limit_reset",
          workspaceId,
        },
      });
    expect(chat("w1")).toEqual({
      params: { matterId: "w1", threadId: "thread-1" },
      pathname: "/thread/[threadId]",
    });
    expect(chat(null)).toEqual({
      params: { threadId: "thread-1" },
      pathname: "/thread/[threadId]",
    });
  });

  test("anything else in a matter opens the matter", () => {
    expect(
      routeForPush({
        stella: {
          entityId: "export-1",
          entityType: "report_export",
          kind: "report_export_succeeded",
          workspaceId: "w1",
        },
      }),
    ).toEqual({
      params: { workspaceId: "w1" },
      pathname: "/matter/[workspaceId]",
    });
  });

  test("a notification outside any matter, or one the app cannot read, opens the app", () => {
    expect(
      routeForPush({ stella: { kind: "announcement", workspaceId: null } }),
    ).toBe("/");
    expect(routeForPush("garbage")).toBe("/");
    expect(routeForPush(undefined)).toBe("/");
  });
});
