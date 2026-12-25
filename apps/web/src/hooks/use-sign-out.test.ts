import { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

// The browser this test signs out of: its storage and the sign-out endpoint.
const local = new Map<string, string>();
const memoryStorage = {
  get length() {
    return local.size;
  },
  clear: () => {
    local.clear();
  },
  getItem: (key: string) => local.get(key) ?? null,
  key: (index: number) => [...local.keys()][index] ?? null,
  removeItem: (key: string) => {
    local.delete(key);
  },
  setItem: (key: string, value: string) => {
    local.set(key, value);
  },
};

const originalFetch = globalThis.fetch;
let answer: () => Response = () => Response.json({ success: true });
const refuse = () => Response.json({ message: "unavailable" }, { status: 503 });
globalThis.fetch = Object.assign(
  async () => {
    await Promise.resolve();
    return answer();
  },
  { preconnect: () => undefined },
);

const { leaveOpenWork } = await import("@/hooks/settle-open-work");
const { signOutAndRelease } = await import("@/lib/account/session-change");
const { SESSION_CHANNEL_NAME } = await import("@/lib/account/session-signal");
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");
const { storageOwner, userStorageKey } =
  await import("@/lib/account/user-scoped-storage");

const HISTORY = JSON.stringify([
  { kind: "search", query: "náhrada škody", at: "2026-10-01T10:00:00.000Z" },
]);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const areas = () => ({ local: memoryStorage, session: null });
const signOut = async () =>
  await leaveOpenWork(async (left) => await signOutAndRelease(left, areas()));

const otherTabInbox = () => {
  const received: unknown[] = [];
  const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
  channel.addEventListener("message", (event: MessageEvent<unknown>) => {
    received.push(event.data);
  });
  return { received, close: () => channel.close() };
};
const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await nextMacrotask();
  }
};

describe("signing out", () => {
  test.each([
    {
      server: "ends the session",
      respond: () => Response.json({}),
      change: "signed-out",
    },
    { server: "refuses", respond: refuse, change: "updated" },
    {
      server: "does not answer",
      respond: () => panic("The connection was lost"),
      change: "signed-out",
    },
  ])(
    "tells the other tabs $change when the server $server",
    async ({ respond, change }) => {
      answer = respond;
      const otherTab = otherTabInbox();

      await Result.tryPromise(signOut);
      await settle();

      expect(otherTab.received).toEqual([expect.objectContaining({ change })]);
      otherTab.close();
    },
  );

  test("keeps only the user's own history for them and tells the other tabs, even when the server refuses", async () => {
    const queryClient = new QueryClient();
    installUserScopedStorage(queryClient, areas);
    queryClient.setQueryData(["session"], { user: { id: "user-a" } });
    local.set("law_search_history:u:user-a", HISTORY);
    local.set("stella.report-exports.active:u:user-a", "{}");
    local.set("stella.chat.alwaysApprovedTools:u:user-a", "[]");
    answer = refuse;
    const otherTab = otherTabInbox();

    const outcome = await signOut();
    await settle();

    expect(outcome).toMatchObject({
      type: "ran",
      result: { error: { status: 503 } },
    });
    expect(storageOwner()).toEqual({ kind: "visitor" });
    expect([...local.keys()]).toEqual(["law_search_history:u:user-a"]);
    expect(otherTab.received).toHaveLength(1);
    otherTab.close();

    // Signing back in as the same user finds the history intact; another
    // user signing in on this browser reads none of it.
    queryClient.setQueryData(["session"], { user: { id: "user-b" } });
    expect(local.get(userStorageKey("law_search_history")) ?? null).toBeNull();
    queryClient.setQueryData(["session"], { user: { id: "user-a" } });
    expect(local.get(userStorageKey("law_search_history"))).toBe(HISTORY);
  });
});
