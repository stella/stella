import { QueryClient } from "@tanstack/react-query";
import { afterAll, describe, expect, test } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import {
  listenForSessionChange,
  SESSION_CHANGE,
  signalSessionChange,
  UNKNOWN_SESSION_CHANGE,
} from "@/lib/account/session-signal";
import type { HeardSessionChange } from "@/lib/account/session-signal";
import { refreshAuthQueries } from "@/lib/auth-queries";

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => {
    await Promise.resolve();
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await nextMacrotask();
  }
};

/** What another tab would receive on the channel. */
const otherTabInbox = () => {
  const received: unknown[] = [];
  const channel = new BroadcastChannel("stella.session");
  channel.addEventListener("message", (event: MessageEvent<unknown>) => {
    received.push(event.data);
  });
  return {
    received,
    post: (message: unknown) => {
      const post = channel.postMessage.bind(channel);
      post(message);
    },
    close: () => {
      channel.close();
    },
  };
};

describe("the note between tabs", () => {
  test("another tab's note is heard, with what it says happened", async () => {
    const heard: HeardSessionChange[] = [];
    const stop = listenForSessionChange((change) => {
      heard.push(change);
    });
    const otherTab = otherTabInbox();

    for (const change of Object.values(SESSION_CHANGE)) {
      otherTab.post({
        type: "session-changed",
        change,
        sender: "other-tab",
        nonce: change,
      });
    }
    await settle();

    expect(heard).toEqual(Object.values(SESSION_CHANGE));
    stop();
    otherTab.close();
  });

  test("a note this tab cannot read is heard as a change it does not know", async () => {
    const heard: HeardSessionChange[] = [];
    const stop = listenForSessionChange((change) => {
      heard.push(change);
    });
    const otherTab = otherTabInbox();
    const unreadable = [
      { type: "session-changed", sender: "other-tab", nonce: "1" },
      {
        type: "session-changed",
        change: "something-else",
        sender: "other-tab",
      },
      { type: "something-else", change: SESSION_CHANGE.signedOut },
      "something-else",
      null,
    ];

    for (const note of unreadable) {
      otherTab.post(note);
    }
    await settle();

    expect(heard).toEqual(unreadable.map(() => UNKNOWN_SESSION_CHANGE));
    stop();
    otherTab.close();
  });

  test("a tab does not hear its own notes", async () => {
    let heard = 0;
    const stop = listenForSessionChange(() => {
      heard += 1;
    });
    const otherTab = otherTabInbox();

    signalSessionChange(SESSION_CHANGE.signedOut);
    await settle();

    expect(heard).toBe(0);
    // The other tab did get this tab's note.
    expect(otherTab.received).toContainEqual(
      expect.objectContaining({
        type: "session-changed",
        change: SESSION_CHANGE.signedOut,
      }),
    );
    stop();
    otherTab.close();
  });

  test("every refresh of the session tells the other tabs", async () => {
    const otherTab = otherTabInbox();

    await refreshAuthQueries(new QueryClient());
    await settle();

    expect(otherTab.received).toHaveLength(1);
    otherTab.close();
  });
});

describe("without channels", () => {
  test("the note travels through storage, and a tab ignores its own", () => {
    const channels = globalThis.BroadcastChannel;
    const storage = new Map<string, string>();
    const events = new EventTarget();
    Object.assign(globalThis, {
      BroadcastChannel: undefined,
      window: Object.assign(events, {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storage.set(key, value);
          },
        },
      }),
    });
    const heard: HeardSessionChange[] = [];
    const stop = listenForSessionChange((change) => {
      heard.push(change);
    });

    signalSessionChange(SESSION_CHANGE.updated);
    const ownNote = storage.get("stella.session-signal") ?? null;
    expect(ownNote).not.toBeNull();
    const otherTabNote = {
      type: "session-changed",
      change: SESSION_CHANGE.updated,
      sender: "other-tab",
      nonce: "2",
    };
    for (const newValue of [
      ownNote,
      JSON.stringify(otherTabNote),
      JSON.stringify({ ...otherTabNote, change: undefined }),
      "not a note",
      // The entry was removed: nobody wrote a note.
      null,
    ]) {
      events.dispatchEvent(
        Object.assign(new Event("storage"), {
          key: "stella.session-signal",
          newValue,
        }),
      );
    }

    expect(heard).toEqual([
      SESSION_CHANGE.updated,
      UNKNOWN_SESSION_CHANGE,
      UNKNOWN_SESSION_CHANGE,
    ]);
    stop();
    Object.assign(globalThis, {
      BroadcastChannel: channels,
      window: undefined,
    });
  });
});
