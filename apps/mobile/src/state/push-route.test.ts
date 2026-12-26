import { describe, expect, test } from "bun:test";

import { routeForPush } from "./push-route";

describe("where a tapped notification leads", () => {
  test("a mention in a document opens the document in its matter", () => {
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
          entityId: "run-1",
          entityType: "flow_run",
          kind: "flow_run_awaiting_approval",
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
