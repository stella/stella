import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import {
  chatRuntimeMessageWriter,
  createChatRuntime,
  resetChatRequestStateForTests,
  sendThreadChatMessageUntilAccepted,
} from "@/features/chat/chat-runtime";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
import {
  isChatStartedHere,
  markChatStartedHere,
} from "@/features/chat/chat-started-here";
import {
  commandRefusal,
  UNREAD_APPROVAL_CEILING,
} from "@/features/chat/chat-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

// A member sends a message and the connection drops before the server's
// answer arrives. The page sends it again under the same command id; the
// server took the first attempt, so it answers the retry with that turn. The
// page must treat it as sent and follow the turn, never report a failure.

const THREAD_ID = toChatThreadId("thread-command-replay");
const TURN_ID = "018f0000-0000-7000-8000-0000000000f1";
const MESSAGE_ID = toSafeId<"chatMessage">(
  "018f0000-0000-7000-8000-0000000000f2",
);

type Posted = { action: string; commandId: string | null; method: string };

const requestAction = (input: RequestInfo | URL): string => {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname.split("/").at(-1) ?? "";
};

/** The connection fails: the server may have the request or not. */
const lost = (): Response => {
  throw new TypeError("Failed to fetch");
};

const replayed = () =>
  Response.json(
    {
      code: CHAT_COMMAND_ERROR_CODE.replayed,
      message: "The command was accepted earlier; join its turn",
    },
    { headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID }, status: 409 },
  );

/** The API, answering the page's requests in turn. */
const installServer = (
  answers: readonly ((init: RequestInit | undefined) => Response)[],
): Posted[] => {
  const posted: Posted[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      await Promise.resolve();
      posted.push({
        action: requestAction(input),
        commandId: new Headers(init?.headers).get(CHAT_COMMAND_ID_HEADER),
        method: init?.method ?? "GET",
      });
      const answer = answers[posted.length - 1] ?? panic("One post too many");
      return answer(init);
    },
    { preconnect: () => undefined },
  );
  return posted;
};

const openPage = ({
  initialMessages = [],
  threadId = THREAD_ID,
}: Partial<
  Pick<Parameters<typeof createChatRuntime>[0], "initialMessages"> & {
    threadId: typeof THREAD_ID;
  }
> = {}) => {
  const errors: Error[] = [];
  let reloads = 0;
  const runtime = createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: null,
    context: CLOUD_CHAT_SURFACE,
    initialMessages,
    key: { scope: "global", threadId },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    reloadThread: () => {
      reloads += 1;
    },
  });
  return { errors, reloads: () => reloads, runtime };
};

/** Resolves once the page is no longer working on its request. */
const settle = async (runtime: ChatRuntime) => {
  const idle = () => !runtime.getSnapshot().isLoading;
  if (idle()) {
    return;
  }
  const done = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (idle()) {
      done.resolve(undefined);
    }
  });
  try {
    await done.promise;
  } finally {
    unsubscribe();
  }
};

const previousFetch = globalThis.fetch;

describe("a send whose response was lost and whose retry is a replay", () => {
  beforeEach(() => {
    resetChatRequestStateForTests();
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  test("is sent, shows no error, and the page reads the thread to follow its turn", async () => {
    const posted = installServer([lost, replayed]);
    markChatStartedHere(THREAD_ID);
    const page = openPage();
    const unsubscribe = page.runtime.subscribe(() => undefined);
    try {
      const acceptance = await sendThreadChatMessageUntilAccepted(
        page.runtime,
        { content: "Summarise the lease", id: MESSAGE_ID },
      );
      await settle(page.runtime);

      expect(acceptance).toEqual({ status: "accepted" });
      // One member action: two attempts under one command id.
      expect(posted.map(({ action, method }) => `${method} ${action}`)).toEqual(
        ["POST chat", "POST chat"],
      );
      expect(posted[0]?.commandId).not.toBeNull();
      expect(posted[1]?.commandId).toBe(posted[0]?.commandId ?? "");
      // The thread as stored holds the turn; the page reads it again.
      expect(page.reloads()).toBe(1);
      expect(page.runtime.getSnapshot()).toMatchObject({
        error: undefined,
        turnAbandoned: true,
      });
      expect(page.errors).toEqual([]);
      // The first message is the server's: the next one goes to that chat.
      expect(isChatStartedHere(THREAD_ID)).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});

// The repeat of a lost send can be refused before the server looks for what
// became of the first attempt. The page then knows no more than before, so the
// member's next try of the same message must reach the server as the same
// command, or it could be answered twice.
describe("a send whose response was lost and whose repeat is refused", () => {
  beforeEach(() => {
    resetChatRequestStateForTests();
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  const NEXT_MESSAGE_ID = toSafeId<"chatMessage">(
    "018f0000-0000-7000-8000-0000000000f3",
  );
  const LAST_MESSAGE_ID = toSafeId<"chatMessage">(
    "018f0000-0000-7000-8000-0000000000f4",
  );
  const WORDS = "Summarise the lease";

  /** A page and the member's sends on it, each concluded before the next. */
  const openSender = (opened?: Parameters<typeof openPage>[0]) => {
    const page = openPage(opened);
    const unsubscribe = page.runtime.subscribe(() => undefined);
    const post = async (content: string, id = NEXT_MESSAGE_ID) => {
      const acceptance = await sendThreadChatMessageUntilAccepted(
        page.runtime,
        { content, id },
      );
      await settle(page.runtime);
      return acceptance;
    };
    const send = async (...said: Parameters<typeof post>) =>
      (await post(...said)).status;
    return { ...page, close: unsubscribe, post, send };
  };

  const refusedEarly = (status: number) => () =>
    Response.json({ message: "Refused" }, { status });
  const refusedWithoutReceipt = (init: RequestInit | undefined) =>
    commandRefusal(init, { code: "forbidden", message: "Refused" }, 403);

  test.each([401, 403, 429, 500, 503])(
    "goes out as the same command when the member sends it again (%d)",
    async (status) => {
      const posted = installServer([lost, refusedEarly(status), replayed]);
      const { close, reloads, send } = openSender();
      try {
        expect(await send(WORDS, MESSAGE_ID)).toBe("failed");
        const readBefore = reloads();
        expect(await send(WORDS)).toBe("accepted");
        expect(posted).toHaveLength(3);
        expect(new Set(posted.map(({ commandId }) => commandId)).size).toBe(1);
        // The page reads the thread to follow the turn of the first attempt.
        expect(reloads()).toBe(readBefore + 1);
      } finally {
        close();
      }
    },
  );

  // The lost attempt may still be on its way through the server.
  test("goes out as the same command after a server that held no receipt of it", async () => {
    const posted = installServer([lost, refusedWithoutReceipt, replayed]);
    const { close, send } = openSender();
    try {
      expect(await send(WORDS, MESSAGE_ID)).toBe("failed");
      expect(await send(WORDS)).toBe("accepted");
      expect(posted).toHaveLength(3);
      expect(new Set(posted.map(({ commandId }) => commandId)).size).toBe(1);
    } finally {
      close();
    }
  });

  test("may have arrived, unlike one that was only refused", async () => {
    installServer([lost, refusedEarly(409), refusedEarly(409)]);
    const { close, post } = openSender();
    try {
      expect(await post(WORDS, MESSAGE_ID)).toMatchObject({
        status: "failed",
        undelivered: "unknown",
      });
      expect(await post("Summarise the annex")).toMatchObject({
        status: "failed",
        undelivered: "not_sent",
      });
    } finally {
      close();
    }
  });

  test("shares its command with no other message", async () => {
    const refused = refusedEarly(429);
    const posted = installServer([lost, refused, refused, replayed]);
    const { close, send } = openSender();
    try {
      expect(await send(WORDS, MESSAGE_ID)).toBe("failed");
      expect(await send("Summarise the annex")).toBe("failed");
      expect(await send(WORDS)).toBe("accepted");
      const [first, , other, again] = posted.map(({ commandId }) => commandId);
      expect(other).not.toBe(first);
      expect(again).toBe(first ?? "");
    } finally {
      close();
    }
  });

  // The page builds a thread's runtime anew when it reads something newer.
  test("goes out as the same command from a runtime built later", async () => {
    const posted = installServer([lost, refusedEarly(503), replayed]);
    const first = openSender();
    expect(await first.send(WORDS, MESSAGE_ID)).toBe("failed");
    first.close();
    const later = openSender();
    try {
      expect(await later.send(WORDS)).toBe("accepted");
      expect(new Set(posted.map(({ commandId }) => commandId)).size).toBe(1);
    } finally {
      later.close();
    }
  });

  test("is another message in another thread, and from a runtime built on the first", async () => {
    const posted = installServer([lost, refusedEarly(503), replayed, replayed]);
    const first = openSender();
    expect(await first.send(WORDS, MESSAGE_ID)).toBe("failed");
    first.close();
    const elsewhere = openSender({ threadId: toChatThreadId("thread-other") });
    expect(await elsewhere.send(WORDS)).toBe("accepted");
    elsewhere.close();
    const later = openSender({
      initialMessages: [
        {
          id: MESSAGE_ID,
          parts: [{ content: WORDS, type: "text" }],
          role: "user",
        },
      ],
    });
    try {
      expect(await later.send(WORDS, LAST_MESSAGE_ID)).toBe("accepted");
      const ids = posted.map(({ commandId }) => commandId);
      expect(new Set(ids.slice(1)).size).toBe(3);
      expect(ids[1]).toBe(ids[0] ?? "");
    } finally {
      later.close();
    }
  });

  test("is another message once the thread shows the first", async () => {
    const posted = installServer([lost, refusedEarly(503), replayed]);
    const { close, runtime, send } = openSender();
    try {
      expect(await send(WORDS, MESSAGE_ID)).toBe("failed");
      chatRuntimeMessageWriter(runtime).showStored([
        {
          id: MESSAGE_ID,
          parts: [{ content: WORDS, type: "text" }],
          role: "user",
        },
      ]);
      expect(await send(WORDS)).toBe("accepted");
      expect(posted.at(-1)?.commandId).not.toBe(posted[0]?.commandId);
    } finally {
      close();
    }
  });

  test("goes out as the same command after the server took a later one", async () => {
    const posted = installServer([lost, refusedEarly(503), replayed, replayed]);
    const { close, send } = openSender();
    try {
      expect(await send(WORDS, MESSAGE_ID)).toBe("failed");
      expect(await send("Summarise the annex")).toBe("accepted");
      expect(await send(WORDS, LAST_MESSAGE_ID)).toBe("accepted");
      const [first, , later, again] = posted.map(({ commandId }) => commandId);
      expect(later).not.toBe(first);
      expect(again).toBe(first ?? "");
    } finally {
      close();
    }
  });
});
