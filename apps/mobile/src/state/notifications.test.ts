import { describe, expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import {
  appendNotifications,
  listNotifications,
  markNotificationRead,
} from "@/state/notifications";
import type { NotificationSummary } from "@/state/notifications";
import { routeForNotification } from "@/state/push-route";
import { readTaskMuteState, setTaskMuteState } from "@/state/task-comments";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

/** A signed-in phone whose server answers every request with `answer`. */
const phoneAnswering = (answer: unknown) => {
  const sent: string[] = [];
  const fetch: Fetch = async (input, init) => {
    sent.push(
      `${init?.method ?? "GET"} ${input.replace(SESSION.serverUrl, "")}`,
    );
    return Response.json(answer);
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
  return { fetch, sent, source };
};

const row = (
  changes: Partial<NotificationSummary> = {},
): NotificationSummary => ({
  id: "n1",
  kind: "comment",
  metadata: { actorName: "Eva Nova" },
  entityType: "task",
  entityId: "t1",
  workspaceId: "w1",
  commentId: "c1",
  documentComment: null,
  readAt: null,
  createdAt: "2026-12-01T09:00:00.000Z",
  item: { status: "available", name: "Draft the lease" },
  unreadEventCount: 2,
  muteState: "unmuted",
  ...changes,
});

describe("the notifications list", () => {
  test("a page continues where the last one ended, and its row opens at the comment", async () => {
    const { fetch, sent, source } = phoneAnswering({
      items: [row()],
      nextCursor: null,
      unreadCount: 1,
    });
    const page = await listNotifications({ cursor: "a b", fetch, source });
    const first = page.isOk() ? page.value.items.at(0) : undefined;
    expect(first).toEqual(row());
    expect(first && routeForNotification(first)).toEqual({
      pathname: "/matter/[workspaceId]/[entityId]",
      params: { commentId: "c1", entityId: "t1", workspaceId: "w1" },
    });
    expect(sent).toEqual(["GET /v1/notifications?cursor=a%20b"]);
  });

  test("a document and a chat open at the comment their row tells of, and neither once it cannot be opened", () => {
    const document = row({
      commentId: null,
      documentComment: {
        date: "2026-12-01T09:00:00Z",
        paraId: "5A3B1C2D",
        propertyId: "p2",
      },
      entityId: "d1",
      entityType: "document",
      kind: "mention",
    });
    const chat = row({
      entityId: "thread-1",
      entityType: "chat_thread",
      kind: "chat_comment",
      workspaceId: null,
    });
    expect([document, chat].map(routeForNotification)).toEqual([
      {
        pathname: "/document/[workspaceId]/[entityId]",
        params: {
          comment: "5A3B1C2D@2026-12-01T09:00:00Z",
          entityId: "d1",
          file: "p2",
          workspaceId: "w1",
        },
      },
      {
        pathname: "/thread/[threadId]",
        params: { commentId: "c1", threadId: "thread-1" },
      },
    ]);
    const item = { status: "unavailable" } as const;
    expect(
      [document, chat, row()].map((shown) =>
        routeForNotification({ ...shown, item }),
      ),
    ).toEqual([null, null, null]);
  });

  test("a kind and an item type of a newer server keep their row", async () => {
    const { fetch, source } = phoneAnswering({
      items: [{ ...row(), entityType: "clause", kind: "clause_shared" }],
      nextCursor: null,
      unreadCount: 1,
    });
    const page = await listNotifications({ fetch, source });
    expect(page.isOk() && page.value.items).toEqual([
      row({ entityType: null, kind: null }),
    ]);
  });

  test("a row is read through its newest notification", async () => {
    const { fetch, sent, source } = phoneAnswering({ unreadCount: 0 });
    const read = await markNotificationRead({
      fetch,
      notificationId: "n1",
      source,
    });
    expect(read.isOk()).toBe(true);
    expect(sent).toEqual(["PATCH /v1/notifications/n1/read"]);
  });

  test("an item a later page repeats keeps its first row; what points at nothing never merges", () => {
    const newest = row();
    const told = row({ id: "n2", entityId: null, entityType: null });
    const toldAgain = row({ id: "n3", entityId: null, entityType: null });
    expect(
      appendNotifications(
        [newest, told],
        [row({ id: "n0", unreadEventCount: 1 }), toldAgain],
      ),
    ).toEqual([newest, told, toldAgain]);
  });

  test("a task is silenced at its own address, and read there", async () => {
    const task = { matterId: "w1", taskId: "t/1" };
    const written = phoneAnswering({ muteState: "muted" });
    const outcome = await setTaskMuteState({ ...task, ...written }, "muted");
    expect(outcome.isOk()).toBe(true);
    expect(written.sent).toEqual(["PATCH /v1/tasks/w1/t%2F1/mute-state"]);

    const reading = phoneAnswering({ muteState: "muted" });
    const read = await readTaskMuteState({ ...task, ...reading });
    expect(read.isOk() && read.value).toBe("muted");
    expect(reading.sent).toEqual(["GET /v1/tasks/w1/t%2F1/mute-state"]);
  });
});
