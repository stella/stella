import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import type { ChatEditorController } from "@/components/chat-editor-provider";
import type { ChatSendPlace } from "@/components/chat/chat-send-gate";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatQueueItem } from "@/features/chat/chat-queue";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

// The network, for this file. Installed before the app loads, so a client
// that keeps a reference to `fetch` keeps this one.
const originalFetch = globalThis.fetch;
let routeRequest:
  | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
  | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) =>
    routeRequest === undefined
      ? Response.json({ message: "No server" }, { status: 503 })
      : await routeRequest(input, init),
  { preconnect: () => undefined },
);

const { ChatClient } = await import("@tanstack/ai-client");
const { act } = await import("react");
const { cleanup, waitFor, within } = await import("@testing-library/react");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const {
  __resetChatRequestStateForTests,
  currentChatRuntime,
  showReadChatMessages,
} = await import("@/features/chat/chat-runtime-registry");
const { nextChatThreadTick } = await import("@/features/chat/queries");
const { CHAT_SEND_KEPT, CHAT_SEND_SENT, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { toSafeId } = await import("@/lib/safe-id");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { EditorContent } = await import("@tiptap/react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");

afterEach(async () => {
  mock.restore();
  await act(async () => cleanup());
  routeRequest = undefined;
  __resetChatRequestStateForTests();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const API_ORIGIN = "http://localhost:3001";
const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
const THREAD_ID = "00000000-0000-7000-8000-0000000000b1";
const TURN_ID = "00000000-0000-7000-8000-0000000000b2";
const FIRST_ID = "00000000-0000-7000-8000-0000000000c1";
const FIRST_ANSWER_ID = "00000000-0000-7000-8000-0000000000c2";
const REFUSED_ID = "00000000-0000-7000-8000-0000000000c3";
const ANSWER_ID = "00000000-0000-7000-8000-0000000000c4";
const REFUSED_TEXT = "Which leases end this year?";
const ANSWER = "Two of them.";

type StoredMessage = {
  createdAt: string;
  edited: boolean;
  id: string;
  metadata: Record<string, unknown>;
  parts: { type: "text"; content: string }[];
  revision: number;
  role: "user" | "assistant";
};

const stored = (
  id: string,
  role: StoredMessage["role"],
  content: string,
): StoredMessage => ({
  createdAt: "2026-01-01T00:00:10.000Z",
  edited: false,
  id,
  metadata: role === "assistant" ? { turnOutcome: { type: "completed" } } : {},
  parts: [{ type: "text", content }],
  revision: 0,
  role,
});

/**
 * The API as a chat on the member's computer meets it. While the
 * organization does not allow the chosen permissions (`allowed` is false) a
 * send is refused before anything of it is stored, though the request has
 * touched the thread's row by then (the first send of an empty thread titles
 * it), so the next read carries a new revision. A regeneration is taken only
 * for a message the thread stores.
 */
type Server = {
  allowed: boolean;
  stored: StoredMessage[];
  revision: number;
  posted: Record<string, unknown>[];
  queued: ChatQueueItem[];
  unexpected: string[];
};

const serve = (history: StoredMessage[]) => {
  const state: Server = {
    allowed: false,
    stored: history,
    revision: history.length === 0 ? 0 : 1,
    posted: [],
    queued: [],
    unexpected: [],
  };
  routeRequest = async (input, init) => {
    await Promise.resolve();
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== API_ORIGIN) {
      state.unexpected.push(`${request.method} ${url.href}`);
      return Response.json({}, { status: 404 });
    }
    if (
      request.method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/messages`
    ) {
      return Response.json({
        activeSkill: null,
        activeTurnId: null,
        attachedFiles: { fileCount: 0, files: [] },
        context: null,
        contextMatterIds: [],
        forkProvenance: { type: "none" },
        lastActivityAt: state.stored.at(-1)?.createdAt ?? null,
        messages: state.stored,
        model: null,
        olderCursor: null,
        reasoningEffort: null,
        access: { type: "owner", sharing: "private" },
        threadExists: state.revision > 0,
        threadRevision:
          state.revision === 0 ? null : `revision-${String(state.revision)}`,
        usedAnonymization: false,
        webSearchAvailable: false,
        webSearchEnabled: false,
      });
    }
    // Nothing is queued in the chat unless the test queues it; a thread the
    // server does not store has no queue either.
    if (
      request.method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/queue`
    ) {
      return Response.json({ hold: null, items: state.queued });
    }
    if (
      request.method === "POST" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/queue`
    ) {
      const item = {
        attachmentCount: 0,
        createdAt: "2026-01-01T00:00:20.000Z",
        id: toSafeId<"chatMessage">(REFUSED_ID),
        position: 1,
        preview: REFUSED_TEXT,
        revision: 0,
        runTarget: null,
        senderUserId: "00000000-0000-7000-8000-0000000000d1",
        sendMode: CHAT_SEND_MODE.rawOverride,
      } satisfies ChatQueueItem;
      state.queued = [item];
      return Response.json({ item });
    }
    if (request.method === "POST" && url.pathname === "/v1/chat") {
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return panic("The page posted a chat request without a JSON body");
      }
      const posted = Object.fromEntries(Object.entries(body));
      state.posted.push(posted);
      state.revision += 1;
      if (!state.allowed) {
        return Response.json(
          {
            code: CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
            message: "The organization does not allow these permissions.",
          },
          { status: 403 },
        );
      }
      const holdsMessage = state.stored.some(({ id }) => id === REFUSED_ID);
      if (intentOf(posted) === CHAT_TURN_INTENT.regenerate && !holdsMessage) {
        return Response.json(
          { message: "Truncation target was not found in the chat thread" },
          { status: 400 },
        );
      }
      state.stored = [
        ...state.stored,
        ...(holdsMessage ? [] : [stored(REFUSED_ID, "user", REFUSED_TEXT)]),
        stored(ANSWER_ID, "assistant", ANSWER),
      ];
      const runId = posted["runId"];
      const events = [
        { type: "RUN_STARTED", runId, threadId: THREAD_ID, timestamp: 1 },
        {
          type: "TEXT_MESSAGE_START",
          messageId: ANSWER_ID,
          role: "assistant",
          timestamp: 2,
        },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: ANSWER_ID,
          delta: ANSWER,
          timestamp: 3,
        },
        { type: "TEXT_MESSAGE_END", messageId: ANSWER_ID, timestamp: 4 },
        {
          type: "RUN_FINISHED",
          runId,
          threadId: THREAD_ID,
          finishReason: "stop",
          timestamp: 5,
        },
      ];
      return new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        {
          headers: {
            "content-type": "text/event-stream",
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
          },
        },
      );
    }
    state.unexpected.push(`${request.method} ${url.pathname}`);
    return Response.json({ message: "Not served" }, { status: 404 });
  };
  return state;
};

const forwardedPropsOf = (posted: Record<string, unknown> | undefined) => {
  const props = posted?.["forwardedProps"];
  return typeof props === "object" && props !== null
    ? Object.fromEntries<unknown>(Object.entries(props))
    : {};
};
const intentOf = (posted: Record<string, unknown> | undefined): unknown =>
  forwardedPropsOf(posted)["turnIntent"];
const messageIdOf = (posted: Record<string, unknown> | undefined): unknown => {
  const message = forwardedPropsOf(posted)["message"];
  return typeof message === "object" && message !== null && "id" in message
    ? message.id
    : undefined;
};

/** The chat's main composer, as the thread page mounts it. */
const Composer = ({
  onController,
}: {
  onController: (controller: ChatEditorController) => void;
}) => {
  const controller = useChatEditor({
    threadRef: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
  });
  useExternalSyncEffect(() => {
    onController(controller);
  }, [controller, onController]);
  return <EditorContent editor={controller.editor} />;
};

test("the first message of a new chat, refused before it is stored, goes back into the chat's composer, and is answered when sent again", async () => {
  const server = serve([]);
  let composer: ChatEditorController | undefined;
  const page = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => (
      <Composer
        onController={(controller) => {
          composer = controller;
        }}
      />
    ),
    threadId: THREAD_ID,
    routeHandoff: {
      content: REFUSED_TEXT,
      id: toSafeId<"chatMessage">(REFUSED_ID),
    },
  });
  const composerText = () => composer?.editor?.getText() ?? "";

  // Sent from the landing page before this page existed, refused before
  // anything of it was stored: the composer holds it, the transcript does
  // not.
  await waitFor(() => {
    if (composerText() !== REFUSED_TEXT) {
      panic("The refused message is not back in the composer yet");
    }
  });
  const { container } = page.view;
  const shownIds = () => page.session().messages.map(({ id }) => id);
  await waitFor(() => {
    if (shownIds().includes(REFUSED_ID)) {
      panic("The refused message still shows in the transcript");
    }
  });
  expect(server.stored).toEqual([]);
  expect(server.posted.map(messageIdOf)).toEqual([REFUSED_ID]);

  server.allowed = true;
  let outcome: unknown;
  await act(async () => {
    outcome = await page.session().sendMessage(
      {
        content: REFUSED_TEXT,
        id: toSafeId<"chatMessage">(REFUSED_ID),
      },
      page.session().sendDestinationOf("send"),
    );
  });
  expect(outcome).toEqual(CHAT_SEND_SENT);
  await waitFor(() => {
    if (within(container).queryByText(ANSWER) === null) {
      panic("The message sent again is not answered yet");
    }
  });
  expect(server.posted.map(intentOf)).toEqual([undefined, undefined]);
  expect(shownIds()).toEqual([REFUSED_ID, ANSWER_ID]);
  expect(server.unexpected).toEqual([]);
});

test("a send refused before it is stored leaves the page for the composer, and is answered when sent again", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  const send = async () => {
    let outcome: unknown;
    await act(async () => {
      outcome = await live.session().sendMessage(
        {
          content: REFUSED_TEXT,
          id: toSafeId<"chatMessage">(REFUSED_ID),
        },
        live.session().sendDestinationOf("send"),
      );
    });
    return outcome;
  };

  // Refused before anything of it was stored: the composer keeps the draft
  // (the send answers kept), and the page shows the thread as stored.
  expect(await send()).toEqual(CHAT_SEND_KEPT);
  const { container } = live.view;
  expect(server.stored.some(({ id }) => id === REFUSED_ID)).toBe(false);
  await waitFor(() => {
    if (within(container).queryByText(REFUSED_TEXT) !== null) {
      panic("The refused message still shows in the transcript");
    }
  });

  server.allowed = true;
  expect(await send()).toEqual(CHAT_SEND_SENT);
  await waitFor(() => {
    if (within(container).queryByText(ANSWER) === null) {
      panic("The message sent again is not answered yet");
    }
  });
  // The same message, sent as the new message it still is.
  expect(server.posted.map(messageIdOf)).toEqual([REFUSED_ID, REFUSED_ID]);
  expect(server.posted.map(intentOf)).toEqual([undefined, undefined]);
  const page = within(container);
  expect(page.getAllByText(REFUSED_TEXT)).toHaveLength(1);
  expect(page.getByText("First answer.")).toBeDefined();
  expect(server.unexpected).toEqual([]);
});

const OPEN: ChatSendPlace = { type: "open", runTarget: CHAT_CLOUD_RUN_TARGET };

test("a turn the session starts from what the thread holds waits for the send gate", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  let place: ChatSendPlace = { type: "held", reason: "ai-unavailable" };
  const awaitPlace = mock(async () => await Promise.resolve(place));
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    sendGate: { ...OPEN_CHAT_SEND_GATE, awaitPlace },
    threadId: THREAD_ID,
  });
  const starts = [
    async () => await live.session().resendLatestMessage(),
    async () => await live.session().continuePausedTurn(),
    async () => {
      expect(
        await live
          .session()
          .handleAskUserEditAndRerun("call-1", { answers: [] }),
      ).toBe("not_sent");
    },
    async () => {
      expect(
        await live
          .session()
          .editUserMessage(FIRST_ID, { attachments: [], html: "Edited" }),
      ).toEqual({ type: "ai-unavailable" });
    },
  ];
  for (const [index, start] of starts.entries()) {
    await act(start);
    expect(awaitPlace).toHaveBeenCalledTimes(index + 1);
  }
  // An edit held for the chat's own choice says nothing of AI models.
  place = { type: "held", reason: "choice-unsettled" };
  await act(async () => {
    expect(
      await live
        .session()
        .editUserMessage(FIRST_ID, { attachments: [], html: "Edited" }),
    ).toEqual({ type: "request-failed", kind: "not_started" });
  });
  expect(server.posted).toEqual([]);
  expect(live.session().messages.map(({ id }) => id)).toEqual([
    FIRST_ID,
    FIRST_ANSWER_ID,
  ]);

  place = OPEN;
  await act(async () => await live.session().resendLatestMessage());
  await waitFor(() =>
    expect(server.posted.map(intentOf)).toEqual([CHAT_TURN_INTENT.regenerate]),
  );
});

const STARTED_BY_SESSION: {
  start: (
    session: ReturnType<
      Awaited<ReturnType<typeof openChatThreadDomPage>>["session"]
    >,
  ) => Promise<unknown>;
  turn: string;
}[] = [
  {
    start: async (session) => await session.resendLatestMessage(),
    turn: "an answer again",
  },
  {
    start: async (session) => await session.continuePausedTurn(),
    turn: "a paused turn's next step",
  },
  {
    start: async (session) =>
      await session.editUserMessage(FIRST_ID, {
        attachments: [],
        html: "Edited",
      }),
    turn: "an edited message",
  },
];
test.each(STARTED_BY_SESSION)(
  "$turn runs where the send gate waited for",
  async ({ start }) => {
    const server = serve([
      stored(FIRST_ID, "user", "First question"),
      stored(FIRST_ANSWER_ID, "assistant", "First answer."),
    ]);
    const runTarget: ChatRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      sendGate: {
        ...OPEN_CHAT_SEND_GATE,
        awaitPlace: async () =>
          await Promise.resolve({ type: "open", runTarget }),
      },
      threadId: THREAD_ID,
    });
    await act(async () => {
      await start(live.session());
    });
    await waitFor(() => expect(server.posted).toHaveLength(1));
    expect(forwardedPropsOf(server.posted.at(0))).toMatchObject({ runTarget });
  },
);

type Session = Pick<
  ReturnType<Awaited<ReturnType<typeof openChatThreadDomPage>>["session"]>,
  "continuePausedTurn" | "resendLatestMessage"
>;

/** The turns that go on from the thread's end. The ones that rewind it have
 *  their cases in "user-message-edit-session.dom.test.tsx". */
const TURNS_FROM_THE_END = [
  {
    start: async (session: Session) => await session.resendLatestMessage(),
    turn: "an answer again",
  },
  {
    start: async (session: Session) => await session.continuePausedTurn(),
    turn: "a paused turn's next step",
  },
];
/** What another tab, person or computer adds to the thread meanwhile. */
const MEANWHILE: {
  came: string;
  shown: string[];
  withIt: (messages: PersistedChatMessage[]) => PersistedChatMessage[];
}[] = [
  {
    came: "a message",
    shown: [FIRST_ID, FIRST_ANSWER_ID, REFUSED_ID],
    withIt: (messages) => [
      ...messages,
      {
        id: REFUSED_ID,
        parts: [{ content: REFUSED_TEXT, type: "text" }],
        role: "user",
      },
    ],
  },
  {
    came: "an accepted edit of the last answer",
    shown: [FIRST_ID, FIRST_ANSWER_ID],
    withIt: (messages) =>
      messages.map((message) =>
        message.id === FIRST_ANSWER_ID
          ? { ...message, edited: true, revision: 1 }
          : message,
      ),
  },
  {
    came: "more of the last answer",
    shown: [FIRST_ID, FIRST_ANSWER_ID],
    withIt: (messages) =>
      messages.map((message) =>
        message.id === FIRST_ANSWER_ID
          ? {
              ...message,
              parts: [
                ...message.parts,
                {
                  arguments: "",
                  id: "call-2",
                  name: "mcp__salvia__search_decisions",
                  state: "input-streaming",
                  type: "tool-call",
                },
              ],
            }
          : message,
      ),
  },
];

const openBehindGate = async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const gate = Promise.withResolvers<ChatSendPlace>();
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    sendGate: {
      ...OPEN_CHAT_SEND_GATE,
      awaitPlace: async () => await gate.promise,
    },
    threadId: THREAD_ID,
  });
  return { gate, live, server };
};

test.each(
  TURNS_FROM_THE_END.flatMap((turn) =>
    MEANWHILE.map((meanwhile) => ({ ...turn, ...meanwhile })),
  ),
)(
  "$turn does not start over $came that came while the send gate was asked",
  async ({ shown, start, withIt }) => {
    const { gate, live, server } = await openBehindGate();
    await act(async () => {
      const started = start(live.session());
      const chat = currentChatRuntime(live.session().activitySession);
      showReadChatMessages(
        chat,
        withIt(chat.getSnapshot().messages),
        nextChatThreadTick(),
      );
      gate.resolve(OPEN);
      await started;
    });

    expect(server.posted).toEqual([]);
    expect(live.session().messages.map(({ id }) => id)).toEqual(shown);
  },
);

test.each(TURNS_FROM_THE_END)(
  "$turn starts once however often it is asked for while the gate is",
  async ({ start }) => {
    const { gate, live, server } = await openBehindGate();
    await act(async () => {
      const clicks = [start(live.session()), start(live.session())];
      gate.resolve(OPEN);
      await Promise.all(clicks);
    });
    expect(server.posted).toHaveLength(1);
    expect(server.queued).toEqual([]);
  },
);

test("a send gate that failed is asked again by the next retry", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const awaitPlace = mock(OPEN_CHAT_SEND_GATE.awaitPlace);
  awaitPlace.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    sendGate: { ...OPEN_CHAT_SEND_GATE, awaitPlace },
    threadId: THREAD_ID,
  });
  const retry = async () => await live.session().resendLatestMessage();
  await act(async () => {
    expect(await Promise.allSettled([retry()])).toMatchObject([
      { status: "rejected" },
    ]);
  });
  expect(server.posted).toEqual([]);

  await act(retry);
  expect(server.posted.map(intentOf)).toEqual([CHAT_TURN_INTENT.regenerate]);
});

test("a send the page's client was still too busy to start is queued, not failed", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  // The client drops a send without an error while it still finishes another
  // request, which can outlast what the page shows of it.
  const dropped = spyOn(
    ChatClient.prototype,
    "sendMessage",
  ).mockImplementationOnce(async () => await Promise.resolve());
  let outcome: unknown;
  await act(async () => {
    outcome = await live.session().sendMessage(
      {
        content: REFUSED_TEXT,
        id: toSafeId<"chatMessage">(REFUSED_ID),
      },
      live.session().sendDestinationOf("send"),
    );
  });
  expect(dropped).toHaveBeenCalledTimes(1);

  expect(outcome).toMatchObject(CHAT_SEND_SENT);
  expect(server.queued.map(({ id }) => id)).toEqual([
    toSafeId<"chatMessage">(REFUSED_ID),
  ]);
  expect(server.posted).toEqual([]);
  expect(live.session().error).toBeUndefined();
  expect(server.unexpected).toEqual([]);
});
