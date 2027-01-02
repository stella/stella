import { describe, expect, test } from "bun:test";

import { isPushOnScreen, openedPush } from "./push-route";

/** A push as iOS hands it over: all of it under the trigger. */
const pushed = (payload: unknown) => ({
  content: { data: undefined },
  trigger: { type: "push", payload },
});

const routeForPush = (data: unknown) => openedPush(pushed(data)).href;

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
      openedPush(
        pushed({
          stella: {
            commentId: "c1",
            entityId: "t1",
            entityType: "task",
            kind: "comment",
            notificationId: "n1",
            workspaceId: "w1",
          },
        }),
      ),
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

describe("a push that arrives while the app is open", () => {
  const news = (stella: Record<string, unknown>) =>
    pushed({
      stella: { entityId: "c1", entityType: "chat_thread", ...stella },
    });

  test("data handed over as content is read too", () => {
    const stella = { entityId: "c1", entityType: "chat_thread" };
    const request = { content: { data: { stella } }, trigger: null };
    expect(isPushOnScreen(request, "c1")).toBe(true);
  });

  test("news of the chat on screen raises no alert", () => {
    expect(isPushOnScreen(news({}), "c1")).toBe(true);
    expect(isPushOnScreen(news({ commentId: null }), "c1")).toBe(true);
  });

  test.each([
    { told: "another chat", data: news({}), onScreen: "c2" },
    {
      told: "a chat, with none on screen",
      data: news({}),
      onScreen: undefined,
    },
    { told: "a comment", data: news({ commentId: "m1" }), onScreen: "c1" },
    { told: "a task", data: news({ entityType: "task" }), onScreen: "c1" },
    { told: "nothing readable", data: pushed(null), onScreen: "c1" },
  ])("news of $told still alerts", ({ data, onScreen }) => {
    expect(isPushOnScreen(data, onScreen)).toBe(false);
  });
});
