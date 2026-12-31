import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  CHAT_ANSWER_AGAIN_ERROR_CODE,
  CHAT_MESSAGE_EDIT_ERROR_CODE,
} from "@stll/api-contract";
import type { ChatLocalFilesUndoRead } from "@stll/api-contract/chat-local-files-undo";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
  chatCloudRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import type {
  ChatThreadAccess,
  ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { ChatEditorController } from "@/components/chat-editor-provider";
import { PASTED_TEXT_CHIP_MAX_LINES } from "@/components/chat-pasted-text";
import type { ChatSendPlace } from "@/components/chat/chat-send-gate";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { OWN_THREAD_ACCESS } from "@/features/chat/chat-query-contract";
import translations from "@/i18n/langs/en.json";

// Editing a sent message, or the answers of a question's card, on the thread
// page, through the page's own wiring:
// the session hook, the runtime registry, the chat runtime and the edit form,
// over a fake server where the network is. Each refusal the server can send,
// and a lost connection, must leave the form open on the user's draft over
// the thread as the server stores it; an open form holds queued prompts.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const originalFetch = globalThis.fetch;
let routeRequest:
  | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
  | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    if (routeRequest === undefined) {
      return Response.json({ message: "No server" }, { status: 503 });
    }
    return await routeRequest(input, init);
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { onlineManager } = await import("@tanstack/react-query");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const {
  __resetChatRequestStateForTests,
  currentChatRuntime,
  showReadChatMessages,
} = await import("@/features/chat/chat-runtime-registry");
const { toSafeId } = await import("@/lib/safe-id");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { chatDraftDocPlainText } =
  await import("@/components/chat/chat-draft-text");
const { watchChatThreadRead } =
  await import("@/features/chat/chat-thread-presence");
const { invalidateChatThread, nextChatThreadTick } =
  await import("@/features/chat/queries");
const { chatThreadSharesOptions } =
  await import("@/features/chat/thread-shares/thread-shares-options");
const { CHAT_SEND_KEPT, CHAT_SEND_SENT, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { composerText } = await import("@/components/chat-editor-source");
const { EditorContent } = await import("@tiptap/react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { stellaToast } = await import("@stll/ui/toast");
const { createRecordedState } = await import("@/testing/recorded-state");
const { PASTED_TEXT_ATTACHMENTS_ATTR, readPastedTextAttachments } =
  await import("@/components/chat-pasted-text-extension");

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(() => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

afterEach(() => {
  mock.restore();
  testing.cleanup();
  // The composer's draft outlives the page, and a page that closes with an
  // open edit adds to it; each test starts from none.
  useChatDraftStore
    .getState()
    .clearDraft(getChatThreadKey(COMPOSER_THREAD_REF));
  routeRequest = undefined;
  __resetChatRequestStateForTests();
});

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
const API_ORIGIN = "http://localhost:3001";
const THREAD_ID = "00000000-0000-7000-8000-00000000c0de";
const TURN_ID = "00000000-0000-7000-8000-0000000000b1";
const FIRST = "00000000-0000-7000-8000-0000000000a1";
const SECOND = "00000000-0000-7000-8000-0000000000a2";
const THIRD = "00000000-0000-7000-8000-0000000000a3";
const QUEUED = "00000000-0000-7000-8000-0000000000a9";

/** A file a stored message carries, as the server stores it. */
type StoredFile = {
  filename: string;
  id: string;
  kind: "document" | "image";
  mimeType: string;
};

type StoredMessage = {
  /** The stored answer to the question the message asks. */
  answered?: string | undefined;
  files?: readonly StoredFile[] | undefined;
  id: string;
  role: "assistant" | "user";
  text: string;
};

const turnOf = (id: string, question: string): StoredMessage[] => [
  { id, role: "user", text: question },
  {
    id: `${id.slice(0, -2)}f${id.slice(-1)}`,
    role: "assistant",
    text: "Answer",
  },
];

/** Two answered questions, as the server stores the thread. */
const STORED: readonly StoredMessage[] = [
  ...turnOf(FIRST, "First question"),
  ...turnOf(SECOND, "Second question"),
];

/** The parts of a question's card the member answered with `answer`. */
const answeredCard = (answer: string) => {
  const question = "Which side?";
  const input = {
    questions: [{ question, reason: "It decides the draft." }],
  };
  const output = { answers: [{ answer, question }] };
  const id = "call-side";
  return [
    {
      arguments: JSON.stringify(input),
      id,
      input,
      name: "ask-user",
      output,
      state: "complete",
      type: "tool-call",
    },
    {
      content: JSON.stringify(output),
      state: "complete",
      toolCallId: id,
      type: "tool-result",
    },
  ];
};

const serialize = (messages: readonly StoredMessage[]) =>
  messages.map(({ answered, files = [], id, role, text }, index) => ({
    createdAt: new Date(Date.UTC(2026, 9, 1, 12, 0, index)).toISOString(),
    id,
    parts: [
      ...(answered === undefined ? [] : answeredCard(answered)),
      { content: text, type: "text" },
      ...files.map((file) => ({
        metadata: { filename: file.filename },
        source: {
          mimeType: file.mimeType,
          type: "url",
          value: `/v1/user-files/${file.id}`,
        },
        type: file.kind,
      })),
    ],
    role,
  }));

/** The thread once the server ran the edit of the second question. */
const STORED_AFTER_EDIT: readonly StoredMessage[] = [
  ...turnOf(FIRST, "First question"),
  { id: SECOND, role: "user", text: "Second question again" },
  { id: "reply", role: "assistant", text: "Edited answer" },
];

/** What the server answers a send: a refusal, a lost connection, or a
 *  short accepted turn, which it then stores as `STORED_AFTER_EDIT`. */
type SendAnswer =
  | { type: "accepted" }
  | { type: "refused"; code: string; status: number }
  | { type: "connection-lost" };

const acceptedTurn = (runId: string): Response => {
  const events = [
    { runId, threadId: THREAD_ID, type: "RUN_STARTED" },
    { messageId: "reply", role: "assistant", type: "TEXT_MESSAGE_START" },
    {
      delta: "Edited answer",
      messageId: "reply",
      type: "TEXT_MESSAGE_CONTENT",
    },
    { messageId: "reply", type: "TEXT_MESSAGE_END" },
    { finishReason: "stop", runId, threadId: THREAD_ID, type: "RUN_FINISHED" },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: {
        [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
        "Content-Type": "text/event-stream",
      },
    },
  );
};

/**
 * The thread's server. `stored` is the thread as the server holds it; a
 * refusal may change it first (`storedAfterRefusal`), as another turn would.
 * With `answerAfter`, a send is answered only once it settles.
 */
const createServer = ({
  access = OWN_THREAD_ACCESS,
  answer,
  answerAfter,
  initial = STORED,
  storedAfterRefusal,
}: {
  access?: ChatThreadAccess | undefined;
  answer: SendAnswer;
  answerAfter?: Promise<unknown> | undefined;
  initial?: readonly StoredMessage[] | undefined;
  storedAfterRefusal?: readonly StoredMessage[] | undefined;
}) => {
  let stored = initial;
  const posted: Record<string, unknown>[] = [];
  const unexpected: string[] = [];
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    await Promise.resolve();
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (url.origin === API_ORIGIN && url.pathname === "/v1/chat") {
      const body: unknown = JSON.parse(
        typeof init?.body === "string" ? init.body : "null",
      );
      if (typeof body !== "object" || body === null) {
        return panic("Expected a JSON chat request");
      }
      posted.push(Object.fromEntries(Object.entries(body)));
      await answerAfter;
      switch (answer.type) {
        case "accepted": {
          stored = STORED_AFTER_EDIT;
          const runId: unknown = Reflect.get(body, "runId");
          return acceptedTurn(typeof runId === "string" ? runId : "run-edit");
        }
        case "refused":
          stored = storedAfterRefusal ?? stored;
          return Response.json(
            { code: answer.code, message: "Refused" },
            { status: answer.status },
          );
        case "connection-lost":
          throw new TypeError("Failed to fetch");
      }
    }
    if (
      url.origin === API_ORIGIN &&
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/messages`
    ) {
      return Response.json({
        activeSkill: null,
        activeTurnId: null,
        attachedFiles: { fileCount: 0, files: [] },
        context: null,
        contextMatterIds: [],
        forkProvenance: { type: "none" },
        lastActivityAt: null,
        messages: serialize(stored),
        model: null,
        olderCursor: null,
        reasoningEffort: null,
        access,
        authorship: { type: "owner" as const },
        threadExists: true,
        threadRevision: `revision-${String(stored.length)}`,
        usedAnonymization: false,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
        webSearchAvailable: false,
        webSearchEnabled: false,
      });
    }
    // Nothing is queued in the chat.
    if (
      url.origin === API_ORIGIN &&
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/queue`
    ) {
      return Response.json({ hold: null, items: [] });
    }
    // The edit form reads what an edit does on the member's computer: these
    // turns ran in the cloud and touched no folder.
    if (
      url.origin === API_ORIGIN &&
      method === "GET" &&
      /^\/v1\/chat\/threads\/[^/]+\/messages\/[^/]+\/local-files\/undo$/u.test(
        url.pathname,
      )
    ) {
      return Response.json({
        files: { type: "none" },
        conversation: { type: "continues" },
        undo: null,
      } satisfies ChatLocalFilesUndoRead);
    }
    unexpected.push(`${method} ${url.pathname}`);
    return Response.json({ message: "Not served" }, { status: 404 });
  };
  return {
    fetch,
    posted,
    /** Another tab or device changed the thread: the server now stores
     *  `messages`. */
    replaceStored: (messages: readonly StoredMessage[]) => {
      stored = messages;
    },
    unexpected,
  };
};

type Page = Awaited<ReturnType<typeof openChatThreadDomPage>>;

const COMPOSER_THREAD_REF = {
  scope: "global",
  threadId: toChatThreadId(THREAD_ID),
} as const;

/** The thread's main composer, as the page mounts it; `onController` hears
 *  its controller each time it changes. */
const Composer = ({
  onController,
}: {
  onController: (controller: ChatEditorController) => void;
}) => {
  const controller = useChatEditor({ threadRef: COMPOSER_THREAD_REF });
  useExternalSyncEffect(() => {
    onController(controller);
  }, [controller, onController]);
  return (
    <div data-test-composer>
      <EditorContent editor={controller.editor} />
    </div>
  );
};

const openPage = async (
  server: ReturnType<typeof createServer>,
  onComposer?: (controller: ChatEditorController) => void,
) => {
  routeRequest = server.fetch;
  return await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer:
      onComposer === undefined
        ? undefined
        : () => <Composer onController={onComposer} />,
    threadId: THREAD_ID,
  });
};

/** The page's messages as id, role and text, in order. */
const shownMessages = (page: Page): StoredMessage[] =>
  page.session().messages.map(({ id, parts, role }) => ({
    id,
    role: role === "user" ? "user" : "assistant",
    text: parts
      .flatMap((part) => (part.type === "text" ? [part.content] : []))
      .join(""),
  }));

/** The open edit form's field. Read by selector, not by role: a role query
 *  walks the whole transcript, and polling it starves the page it waits on. */
const editField = (page: Page) =>
  page.view.container.querySelector<HTMLElement>(
    `[data-chat-message-edit] [role=textbox][aria-label="${translations.chat.editMessageInput}"]`,
  );

/** Opens the edit form of the second question and adds to its text. */
const editSecondQuestion = async (page: Page) => {
  const pencils = await testing
    .within(page.view.container)
    .findAllByRole("button", { name: translations.chat.editMessage });
  const pencil = pencils.at(1) ?? panic("The second question's edit action");
  testing.fireEvent.click(pencil);
  const field = editField(page) ?? panic("The edit form");
  testing.fireEvent.paste(field, {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? " again" : ""),
      items: [],
      types: ["text/plain"],
    },
  });
  expect(field.textContent).toBe("Second question again");
};

const sendButton = (page: Page) =>
  testing
    .within(page.view.container)
    .getByRole("button", { name: translations.chat.sendPrompt });

const sendEdit = (page: Page) => {
  testing.fireEvent.click(sendButton(page));
};

const editNotice = async (page: Page) =>
  await testing.waitFor(
    () =>
      page.view.container.querySelector("[data-chat-message-edit] [role=alert]")
        ?.textContent ?? panic("No edit notice yet"),
  );

describe("an edit the server does not accept", () => {
  const REFUSALS = [
    {
      code: CHAT_MESSAGE_EDIT_ERROR_CODE.turnRunning,
      notice: translations.chat.editMessageRefused,
      status: 409,
    },
    {
      code: CHAT_MESSAGE_EDIT_ERROR_CODE.historyChanged,
      notice: translations.chat.editMessageRefusedHistoryChanged,
      status: 409,
    },
    {
      code: CHAT_MESSAGE_EDIT_ERROR_CODE.targetMissing,
      notice: translations.chat.editMessageRefusedTargetMissing,
      status: 404,
    },
    {
      code: CHAT_MESSAGE_EDIT_ERROR_CODE.targetNotUserMessage,
      notice: translations.chat.editMessageRefusedTargetMissing,
      status: 409,
    },
    {
      code: "unauthorized",
      notice: translations.errors.api.unauthorized,
      status: 401,
    },
    {
      code: "validation_failed",
      notice: translations.errors.api.validation,
      status: 422,
    },
  ] as const;

  for (const { code, notice, status } of REFUSALS) {
    test(`refused as ${code}: the form keeps the draft over the stored thread`, async () => {
      // A changed history (another turn landed) or an unchanged one: either
      // way the page shows what the server stores, not its truncated view.
      const storedAfterRefusal =
        code === CHAT_MESSAGE_EDIT_ERROR_CODE.historyChanged
          ? [...STORED, ...turnOf(THIRD, "Third")]
          : STORED;
      const server = createServer({
        answer: { type: "refused", code, status },
        storedAfterRefusal,
      });
      const page = await openPage(server);
      await editSecondQuestion(page);

      sendEdit(page);

      expect(await editNotice(page)).toBe(notice);
      await testing.waitFor(() => {
        expect(shownMessages(page)).toEqual([...storedAfterRefusal]);
      });
      expect(editField(page)?.textContent).toBe("Second question again");
      expect(page.session().error).toBeUndefined();
      expect(server.posted).toHaveLength(1);
      expect(server.posted.at(0)?.["forwardedProps"]).toMatchObject({
        truncateAfterMessageId: SECOND,
        turnIntent: CHAT_TURN_INTENT.edit,
      });
      expect(server.unexpected).toEqual([]);
    });
  }

  test("a lost connection keeps the draft over the stored thread", async () => {
    const server = createServer({ answer: { type: "connection-lost" } });
    const page = await openPage(server);
    await editSecondQuestion(page);

    sendEdit(page);

    expect(await editNotice(page)).toBe(
      translations.chat.sendErrorConnectionFailed,
    );
    await testing.waitFor(() => {
      expect(shownMessages(page)).toEqual([...STORED]);
    });
    expect(editField(page)?.textContent).toBe("Second question again");
    expect(server.unexpected).toEqual([]);
  });

  test("without a connection says so at once, over the messages shown", async () => {
    const server = createServer({ answer: { type: "connection-lost" } });
    const page = await openPage(server);
    await editSecondQuestion(page);
    onlineManager.setOnline(false);
    try {
      sendEdit(page);

      expect(await editNotice(page)).toBe(
        translations.chat.sendErrorConnectionFailed,
      );
      expect(onlineManager.isOnline()).toBe(false);
      expect(shownMessages(page)).toEqual([...STORED]);
      expect(editField(page)?.textContent).toBe("Second question again");
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

describe("an edit the send gate holds", () => {
  test("for the chat's own choice keeps the draft and adds no notice to the one shown", async () => {
    const server = createServer({ answer: { type: "connection-lost" } });
    routeRequest = server.fetch;
    const awaitPlace = mock(
      async (): Promise<ChatSendPlace> =>
        await Promise.resolve({ type: "held", reason: "choice-unsettled" }),
    );
    const page = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      sendGate: { ...OPEN_CHAT_SEND_GATE, awaitPlace },
      threadId: THREAD_ID,
    });
    await editSecondQuestion(page);

    sendEdit(page);

    await testing.waitFor(() => {
      expect(awaitPlace).toHaveBeenCalledTimes(1);
      expect(isDisabledControl(sendButton(page))).toBe(false);
    });
    expect(editField(page)?.textContent).toBe("Second question again");
    expect(
      page.view.container.querySelector(
        "[data-chat-message-edit] [role=alert]",
      ) === null,
    ).toBe(true);
    expect(server.posted).toEqual([]);
    expect(shownMessages(page)).toEqual([...STORED]);
  });
});

describe("a new answer to a question that is not sent", () => {
  const ASKED = {
    answered: "Buyer",
    id: SECOND,
    role: "assistant",
    text: "Here is the draft.",
  } as const satisfies StoredMessage;
  const STORED_QUESTION: readonly StoredMessage[] = [
    { id: FIRST, role: "user", text: "Draft the NDA" },
    ASKED,
  ];
  const UNSENT = [
    {
      answer: { type: "accepted" },
      ended: "as the chat moved on before its turn came",
      movesOn: "before-the-send",
      notice: translations.chat.askUser.rerunRefusedHistoryChanged,
    },
    {
      answer: {
        code: CHAT_ANSWER_AGAIN_ERROR_CODE.historyChanged,
        status: 409,
        type: "refused",
      },
      ended: "refused, as the chat changed",
      movesOn: "never",
      notice: translations.chat.askUser.rerunRefusedHistoryChanged,
    },
    {
      answer: { code: "validation_failed", status: 422, type: "refused" },
      ended: "refused, as the request was",
      movesOn: "never",
      notice: translations.errors.api.validation,
    },
    {
      answer: { type: "connection-lost" },
      ended: "as the connection was lost",
      movesOn: "never",
      notice: translations.chat.sendErrorConnectionFailed,
    },
  ] as const satisfies readonly {
    answer: SendAnswer;
    ended: string;
    movesOn: "before-the-send" | "never";
    notice: string;
  }[];

  test.each(UNSENT)(
    "$ended: says so, keeps the new words, and the stored answer stands",
    async ({ answer, movesOn, notice }) => {
      const told = spyOn(stellaToast, "add").mockReturnValue("notice");
      const server = createServer({ answer, initial: STORED_QUESTION });
      const page = await openPage(server);
      const card = testing.within(page.view.container);
      const copy = translations.chat.askUser;
      const field = () => card.getByPlaceholderText(copy.placeholder);
      testing.fireEvent.click(
        await card.findByRole("button", { name: copy.edit }),
      );
      testing.fireEvent.change(field(), { target: { value: "Seller" } });
      testing.fireEvent.click(card.getByRole("button", { name: copy.rerun }));
      if (movesOn === "before-the-send") {
        const chat = currentChatRuntime(page.session().activitySession);
        showReadChatMessages(
          chat,
          [
            ...chat.getSnapshot().messages,
            {
              id: THIRD,
              parts: [{ content: "Draft the lease", type: "text" }],
              role: "user",
            },
          ],
          nextChatThreadTick(),
        );
      }

      await testing.waitFor(() => {
        expect(told).toHaveBeenCalledWith(
          expect.objectContaining({ title: notice }),
        );
      });
      expect(told).toHaveBeenCalledTimes(1);
      // The refusal is told before the card opens again.
      await testing.waitFor(() => {
        expect(field()).toHaveProperty("value", "Seller");
      });
      expect(server.posted.length > 0).toBe(movesOn === "never");

      testing.fireEvent.click(
        card.getByRole("button", { name: translations.common.cancel }),
      );
      await testing.waitFor(() => {
        expect(card.getByText(ASKED.answered)).toBeDefined();
      });
      expect(
        page.view.container.querySelectorAll(".text-success"),
      ).toHaveLength(1);
      expect(card.getByRole("button", { name: copy.edit })).toBeDefined();
      expect(server.unexpected).toEqual([]);
    },
  );
});

describe("a new answer to a question, in the place the composer shows", () => {
  const COMPUTER = {
    kind: "local",
    harness: "codex",
    model: "gpt-5-codex",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatRunTarget;
  /** `runTarget` is the place the send waited for; another is shown since. */
  const answerSellerOn = async (
    runTarget: ChatRunTarget,
    {
      access,
      matterRole,
    }: {
      access?: ChatThreadAccess;
      /** The role the owner's page read for the share with the matter. */
      matterRole?: ChatThreadParticipantRole;
    } = {},
  ) => {
    const told = spyOn(stellaToast, "add").mockReturnValue("notice");
    const server = createServer({
      access,
      answer: { type: "accepted" },
      initial: [
        { id: FIRST, role: "user", text: "Draft the NDA" },
        {
          answered: "Buyer",
          id: SECOND,
          role: "assistant",
          text: "Here is the draft.",
        },
      ],
    });
    routeRequest = server.fetch;
    const page = await openChatThreadDomPage({
      getRunTarget: () => chatCloudRunTarget("ask"),
      organizationId: ORGANIZATION_ID,
      sendGate: {
        ...OPEN_CHAT_SEND_GATE,
        awaitPlace: async () =>
          await Promise.resolve({ type: "open", runTarget }),
      },
      seedQueries: (queryClient) => {
        if (matterRole === undefined) {
          return;
        }
        queryClient.setQueryData(
          chatThreadSharesOptions({
            activeOrganizationId: ORGANIZATION_ID,
            threadRef: {
              scope: "global",
              threadId: toChatThreadId(THREAD_ID),
            },
          }).queryKey,
          {
            participants: [],
            requiredMatters: {
              visible: [
                {
                  id: toSafeId<"workspace">("matter"),
                  name: "Matter",
                  color: null,
                },
              ],
              unavailableCount: 0,
            },
            matterShare: {
              workspaceId: toSafeId<"workspace">("matter"),
              role: matterRole,
              invitedByUserId: "owner",
              createdAt: "2026-07-08T10:00:00.000Z",
            },
          },
        );
      },
      threadId: THREAD_ID,
    });
    const card = testing.within(page.view.container);
    const copy = translations.chat.askUser;
    testing.fireEvent.click(
      await card.findByRole("button", { name: copy.edit }),
    );
    const field = () => card.getByPlaceholderText(copy.placeholder);
    testing.fireEvent.change(field(), { target: { value: "Seller" } });
    testing.fireEvent.click(card.getByRole("button", { name: copy.rerun }));
    return { card, field, page, server, told };
  };

  test.each([
    {
      chat: {},
      reader: "the member",
      title: translations.chat.localRun.refusalHarnessUnavailable,
    },
    {
      chat: {
        access: { type: "owner", sharing: "shared" },
        matterRole: "view",
      },
      reader: "the owner of a chat shared to view",
      title: translations.chat.localRun.refusalHarnessUnavailable,
    },
    {
      chat: {
        access: { type: "owner", sharing: "shared" },
        matterRole: "cowork",
      },
      reader: "the owner of a co-worked chat",
      title:
        translations.errors.apiCodes.chatShareLocalRunUnavailableWhileCoworking,
    },
    {
      chat: {
        access: {
          type: "participant",
          role: "cowork",
          owner: { type: "member", id: "owner", name: "Alex Doe", image: null },
          via: "member",
        },
      },
      reader: "a co-worker",
      title:
        translations.errors.apiCodes.chatShareLocalRunUnavailableWhileCoworking,
    },
  ] as const satisfies readonly {
    chat: Parameters<typeof answerSellerOn>[1];
    reader: string;
    title: string;
  }[])(
    "a computer takes no turn that starts from an answer: nothing is posted and the words stay, for $reader",
    async ({ chat, title }) => {
      const { card, field, page, server, told } = await answerSellerOn(
        COMPUTER,
        chat,
      );
      await testing.waitFor(() => {
        expect(told).toHaveBeenCalledWith(expect.objectContaining({ title }));
      });
      expect(told).toHaveBeenCalledTimes(1);
      expect(server.posted).toEqual([]);
      expect(field()).toHaveProperty("value", "Seller");
      expect(shownMessages(page).map(({ id }) => id)).toEqual([FIRST, SECOND]);
      testing.fireEvent.click(
        card.getByRole("button", { name: translations.common.cancel }),
      );
      await testing.waitFor(() => {
        expect(card.getByText("Buyer")).toBeDefined();
      });
    },
  );

  test("stella runs it, at no higher level than the turn that asked", async () => {
    const { server } = await answerSellerOn(chatCloudRunTarget("auto"));
    await testing.waitFor(() => {
      expect(server.posted).toHaveLength(1);
    });
    expect(server.posted[0]).toMatchObject({
      forwardedProps: { runTarget: chatCloudRunTarget("ask") },
    });
  });
});

describe("a chat that moves on while the send gate is asked", () => {
  type Shown = PersistedChatMessage[];
  const CAME: { came: string; withIt: (messages: Shown) => Shown }[] = [
    {
      came: "another message",
      withIt: (messages) => [
        ...messages,
        {
          id: THIRD,
          parts: [{ content: "Draft the lease", type: "text" }],
          role: "user",
        },
      ],
    },
    {
      came: "an accepted edit of the last answer",
      withIt: (messages) =>
        messages.map((message, index) =>
          index === messages.length - 1
            ? { ...message, edited: true, revision: 1 }
            : message,
        ),
    },
    {
      came: "a turn that goes on in the last answer",
      withIt: (messages) =>
        messages.map((message, index) =>
          index === messages.length - 1
            ? {
                ...message,
                parts: [
                  ...message.parts,
                  {
                    arguments: "",
                    id: "call-search",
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
  /** Shown right after the click: the gate has not answered yet. */
  const moveOn = (page: Page, withIt: (messages: Shown) => Shown) => {
    const chat = currentChatRuntime(page.session().activitySession);
    const movedOn = withIt(chat.getSnapshot().messages);
    showReadChatMessages(chat, movedOn, nextChatThreadTick());
    return movedOn.map(({ id }) => id);
  };
  const shownIds = (page: Page) => shownMessages(page).map(({ id }) => id);

  test.each(CAME)(
    "$came keeps an edit from being sent, and its form keeps the draft",
    async ({ withIt }) => {
      const server = createServer({ answer: { type: "accepted" } });
      const page = await openPage(server);
      await editSecondQuestion(page);

      sendEdit(page);
      const movedOn = moveOn(page, withIt);

      expect(await editNotice(page)).toBe(
        translations.chat.editMessageRefusedHistoryChanged,
      );
      expect(server.posted).toEqual([]);
      expect(shownIds(page)).toEqual(movedOn);
      expect(editField(page)?.textContent).toBe("Second question again");
    },
  );

  test.each(CAME)(
    "$came keeps a changed answer from being sent, and its card keeps the words",
    async ({ withIt }) => {
      const told = spyOn(stellaToast, "add").mockReturnValue("notice");
      const server = createServer({
        answer: { type: "accepted" },
        initial: [
          { id: FIRST, role: "user", text: "Draft the NDA" },
          { answered: "Buyer", id: SECOND, role: "assistant", text: "Done." },
        ],
      });
      const page = await openPage(server);
      const card = testing.within(page.view.container);
      const copy = translations.chat.askUser;
      const field = () => card.getByPlaceholderText(copy.placeholder);
      testing.fireEvent.click(
        await card.findByRole("button", { name: copy.edit }),
      );
      testing.fireEvent.change(field(), { target: { value: "Seller" } });

      testing.fireEvent.click(card.getByRole("button", { name: copy.rerun }));
      const movedOn = moveOn(page, withIt);

      await testing.waitFor(() => {
        expect(told).toHaveBeenCalledWith(
          expect.objectContaining({ title: copy.rerunRefusedHistoryChanged }),
        );
      });
      expect(server.posted).toEqual([]);
      expect(shownIds(page)).toEqual(movedOn);
      // The refusal is told before the card opens again.
      await testing.waitFor(() => {
        expect(field()).toHaveProperty("value", "Seller");
      });
      // Words left in an open card go into the composer with the page.
      testing.fireEvent.click(
        card.getByRole("button", { name: translations.common.cancel }),
      );
    },
  );
});

describe("an edit whose message the server no longer holds", () => {
  // Another edit dropped the second turn: the stored thread ends after the
  // first, and the refused edit's form goes with its message.
  const STORED_WITHOUT_SECOND = turnOf(FIRST, "First question");
  const LONG_PASTE = Array.from(
    { length: PASTED_TEXT_CHIP_MAX_LINES + 1 },
    (_, line) => `Clause ${String(line + 1)}`,
  ).join("\n");

  const recordComposer = () =>
    createRecordedState<ChatEditorController>("The thread's composer");
  let composer = recordComposer();
  /** The composer once its editor is mounted. */
  const mountedComposer = async () =>
    await composer.read((controller) =>
      controller.editor === null ? null : controller,
    );
  type HandedOver = {
    paragraphs: readonly string[];
    pastedTexts: readonly string[];
  };
  /** Runs `action`, and waits until the composer holds what it handed over. */
  const expectHandedOver = async (
    action: () => Promise<void>,
    { paragraphs, pastedTexts }: HandedOver,
  ) => {
    await composer.after(action, ({ editor }) => {
      const doc = editor?.state.doc;
      expect(doc?.content.content.map((node) => node.textContent)).toEqual([
        ...paragraphs,
      ]);
      expect(
        readPastedTextAttachments(doc?.attrs[PASTED_TEXT_ATTACHMENTS_ATTR]).map(
          ({ text }) => text,
        ),
      ).toEqual([...pastedTexts]);
      return true;
    });
  };

  /** Opens the second question's edit, adds a word and a long paste that
   *  becomes a pasted-text chip, and sends it into a target_missing
   *  refusal; `prepareComposer` runs on the mounted composer first. Ends
   *  once the composer holds `paragraphs` and the paste. */
  const sendOrphanedEdit = async ({
    prepareComposer = () => undefined,
    initial = STORED,
    paragraphs,
  }: {
    prepareComposer?: (controller: ChatEditorController) => void;
    initial?: readonly StoredMessage[];
    paragraphs: readonly string[];
  }): Promise<unknown> => {
    const warning = spyOn(stellaToast, "warning").mockReturnValue("notice");
    const server = createServer({
      answer: {
        type: "refused",
        code: CHAT_MESSAGE_EDIT_ERROR_CODE.targetMissing,
        status: 404,
      },
      initial,
      storedAfterRefusal: STORED_WITHOUT_SECOND,
    });
    const page = await openPage(server, composer.record);
    prepareComposer(await mountedComposer());
    await expectHandedOver(
      async () => {
        await editSecondQuestion(page);
        const field = editField(page) ?? panic("The edit form");
        testing.fireEvent.paste(field, {
          clipboardData: {
            getData: (type: string) =>
              type === "text/plain" ? LONG_PASTE : "",
            items: [],
            types: ["text/plain"],
          },
        });
        sendEdit(page);
        await testing.waitFor(() => {
          expect(shownMessages(page)).toEqual([...STORED_WITHOUT_SECOND]);
        });
        await testing.waitFor(() => {
          expect(warning).toHaveBeenCalledTimes(1);
        });
      },
      { paragraphs, pastedTexts: [LONG_PASTE] },
    );
    expect(editField(page) === null).toBe(true);
    const [notice] = warning.mock.calls[0] ?? panic("No notice");
    return notice;
  };

  afterEach(() => {
    composer = recordComposer();
    mock.restore();
  });

  test("goes into the empty composer with its text and chips, and says why", async () => {
    const notice = await sendOrphanedEdit({
      paragraphs: ["Second question again"],
    });

    expect(notice).toBe(translations.chat.editMessageRefusedTargetMissing);
  });

  test("names every kept document and image it could not bring back", async () => {
    // The second question carried a stored document and image, and the
    // edit kept both. The composer holds only files picked on this device,
    // so neither can follow the text: the notice names each by file name.
    const files: readonly StoredFile[] = [
      {
        filename: "nda.pdf",
        id: "00000000-0000-7000-8000-0000000000d1",
        kind: "document",
        mimeType: "application/pdf",
      },
      {
        filename: "scan.png",
        id: "00000000-0000-7000-8000-0000000000d2",
        kind: "image",
        mimeType: "image/png",
      },
    ];
    const notice = await sendOrphanedEdit({
      initial: STORED.map((message) =>
        message.id === SECOND ? { ...message, files } : message,
      ),
      paragraphs: ["Second question again"],
    });

    const [before, after] =
      translations.chat.editMessageRefusedTargetMissingFiles.split("{files}");
    expect(typeof notice).toBe("string");
    const text = typeof notice === "string" ? notice : "";
    expect(text.startsWith(before ?? panic("Notice text"))).toBe(true);
    expect(text.endsWith(after ?? panic("Notice text"))).toBe(true);
    expect(text).toContain("nda.pdf");
    expect(text).toContain("scan.png");
  });

  test("goes ahead of what the composer already holds, a paragraph between", async () => {
    const notice = await sendOrphanedEdit({
      prepareComposer: (controller) => {
        controller.setContent(composerText("Draft already here"));
      },
      paragraphs: ["Second question again", "", "Draft already here"],
    });

    expect(notice).toBe(translations.chat.editMessageRefusedTargetMissing);
  });

  describe("a late answer to a cancelled edit", () => {
    /** Sends an edit the server answers only on `answered`, cancels it while
     *  the answer is out, and opens the same message again with a new
     *  draft. */
    const cancelAndReopen = async (
      page: Page,
      server: ReturnType<typeof createServer>,
    ) => {
      await editSecondQuestion(page);
      sendEdit(page);
      // The edit is out: the server holds its answer.
      await testing.waitFor(() => {
        expect(server.posted).toHaveLength(1);
      });
      testing.fireEvent.click(
        testing
          .within(page.view.container)
          .getByRole("button", { name: translations.common.cancel }),
      );
      await testing.waitFor(() => {
        expect(editField(page) === null).toBe(true);
      });
      const pencils = await testing
        .within(page.view.container)
        .findAllByRole("button", { name: translations.chat.editMessage });
      testing.fireEvent.click(
        pencils.at(1) ?? panic("The second question's edit action"),
      );
      const field = editField(page) ?? panic("The reopened edit form");
      testing.fireEvent.paste(field, {
        clipboardData: {
          getData: (type: string) => (type === "text/plain" ? " later" : ""),
          items: [],
          types: ["text/plain"],
        },
      });
      expect(field.textContent).toBe("Second question again later");
    };

    test("an accepted answer leaves the newer edit open on its draft", async () => {
      const answered = Promise.withResolvers<undefined>();
      const server = createServer({
        answer: { type: "accepted" },
        answerAfter: answered.promise,
      });
      const page = await openPage(server);
      await cancelAndReopen(page, server);
      expect(server.posted).toHaveLength(1);

      answered.resolve(undefined);

      await testing.waitFor(() => {
        expect(
          shownMessages(page).some(({ id }) => id === "reply") &&
            !page.session().isGenerating,
        ).toBe(true);
      });
      expect(editField(page)?.textContent).toBe("Second question again later");
    });

    test("a target-missing answer hands over the newer draft once, not the cancelled one", async () => {
      const warning = spyOn(stellaToast, "warning").mockReturnValue("notice");
      const answered = Promise.withResolvers<undefined>();
      const server = createServer({
        answer: {
          type: "refused",
          code: CHAT_MESSAGE_EDIT_ERROR_CODE.targetMissing,
          status: 404,
        },
        answerAfter: answered.promise,
        storedAfterRefusal: STORED_WITHOUT_SECOND,
      });
      const page = await openPage(server, composer.record);
      await cancelAndReopen(page, server);

      // The thread is reloaded from the server, without the message: the
      // open, newer edit goes into the composer. The cancelled one, whose
      // answer this is, hands nothing over.
      await expectHandedOver(
        async () => {
          answered.resolve(undefined);
          await testing.waitFor(() => {
            expect(shownMessages(page)).toEqual([...STORED_WITHOUT_SECOND]);
          });
        },
        { paragraphs: ["Second question again later"], pastedTexts: [] },
      );
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(
        translations.chat.editMessageRefusedTargetMissing,
      );
    });
  });

  test("an open edit whose message a live reload removes goes into the composer", async () => {
    const warning = spyOn(stellaToast, "warning").mockReturnValue("notice");
    const server = createServer({ answer: { type: "accepted" } });
    const page = await openPage(server, composer.record);
    await mountedComposer();
    // An unsent draft is open on the second question.
    await editSecondQuestion(page);

    // Another tab's edit of the first question dropped the second turn.
    await expectHandedOver(
      async () => {
        server.replaceStored(STORED_WITHOUT_SECOND);
        await invalidateChatThread({
          queryClient: page.queryClient,
          threadRef: COMPOSER_THREAD_REF,
        });
        await testing.waitFor(() => {
          expect(shownMessages(page)).toEqual([...STORED_WITHOUT_SECOND]);
        });
      },
      { paragraphs: ["Second question again"], pastedTexts: [] },
    );
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      translations.chat.editMessageRefusedTargetMissing,
    );
    expect(server.posted).toEqual([]);
  });
});

describe("an accepted edit", () => {
  test("replaces the message and every later turn, and closes the form", async () => {
    const server = createServer({ answer: { type: "accepted" } });
    const page = await openPage(server);
    await editSecondQuestion(page);

    sendEdit(page);

    // Checked as a boolean: a failed matcher on a node formats the whole
    // document on every poll.
    await testing.waitFor(() => {
      expect(editField(page) === null).toBe(true);
    });
    // The edited message under its own id, then the edit's answer, in place
    // of every later turn; the server stores the same.
    await testing.waitFor(() => {
      expect(shownMessages(page).map(({ id, role }) => ({ id, role }))).toEqual(
        STORED_AFTER_EDIT.map(({ id, role }) => ({ id, role })),
      );
    });
    expect(shownMessages(page).find(({ id }) => id === SECOND)?.text).toContain(
      "Second question again",
    );
    expect(server.posted.at(0)?.["forwardedProps"]).toMatchObject({
      message: { id: SECOND, role: "user" },
      truncateAfterMessageId: SECOND,
      turnIntent: CHAT_TURN_INTENT.edit,
    });
    expect(server.unexpected).toEqual([]);
  });
});

describe("a new message while an edit is open", () => {
  const sendNewMessage = async (page: Page) =>
    await page.session().sendMessage(
      {
        content: "A new question",
        id: toSafeId<"chatMessage">(QUEUED),
      },
      page.session().sendDestinationOf("send"),
    );

  test("stays with the member until the edit is sent or cancelled", async () => {
    const server = createServer({ answer: { type: "accepted" } });
    const page = await openPage(server);
    await editSecondQuestion(page);

    // The edit drops every later turn: a message sent now would be lost to
    // it, so the composer keeps it.
    expect(await sendNewMessage(page)).toEqual(CHAT_SEND_KEPT);
    // real-time: give a send that should not happen the time to start.
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
    expect(server.posted).toEqual([]);

    testing.fireEvent.click(
      testing
        .within(page.view.container)
        .getByRole("button", { name: translations.common.cancel }),
    );
    await testing.waitFor(() => {
      expect(editField(page) === null).toBe(true);
    });

    expect(await sendNewMessage(page)).toEqual(CHAT_SEND_SENT);
    expect(server.posted.at(0)?.["forwardedProps"]).toMatchObject({
      message: { id: QUEUED },
    });
    expect(server.unexpected).toEqual([]);
  });
});

describe("an open edit in a chat that can no longer be opened", () => {
  test.each([
    { name: "not sent", sent: false },
    { name: "sent, with no answer yet", sent: true },
  ])("$name, waits in the chat's draft", async ({ sent }) => {
    const unanswered = Promise.withResolvers<null>();
    const server = createServer({
      answer: {
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        status: 404,
        type: "refused",
      },
      answerAfter: unanswered.promise,
    });
    const page = await openPage(server);
    await editSecondQuestion(page);
    if (sent) {
      sendEdit(page);
      await testing.waitFor(() => expect(server.posted).toHaveLength(1));
    }

    // The surface puts the notice in the page's place.
    watchChatThreadRead(COMPOSER_THREAD_REF.threadId)({
      messages: [],
      threadExists: false,
    });
    testing.cleanup();

    const draft = useChatDraftStore
      .getState()
      .getDraft(getChatThreadKey(COMPOSER_THREAD_REF));
    expect(draft === null ? null : chatDraftDocPlainText(draft.doc)).toBe(
      "Second question again",
    );
    unanswered.resolve(null);
  });
});
