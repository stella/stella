import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import {
  DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
  SERVICE_BUSY_CODE,
} from "@stll/api-contract/error";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import {
  refuseSend,
  type SendFailure,
  sendFailures,
} from "@/__fixtures__/chat-send-refusal";
import { findPageNotice } from "@/__fixtures__/page-notice";
import type {
  ChatEditorController,
  ChatSend,
} from "@/components/chat-editor-provider";
import type { ChatMentionOption } from "@/components/chat-mention-extension";
import type { ChatSendPlace } from "@/components/chat/chat-send-gate";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatQueueItem } from "@/features/chat/chat-queue";
import englishMessages from "@/i18n/langs/en.json" with { type: "json" };
import { testPageHost } from "@/lib/account/page-document.test-fixtures";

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

const { onlineManager } = await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { PageNoticeSlot } = await import("@/features/session/page-notice-slot");
const { claimPage, readSessionForPage, setPageHost } =
  await import("@/lib/account/page-document");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { installPageHeldNotice } =
  await import("@/lib/errors/page-held-install");
const { organizationListOptions } =
  await import("@/lib/organization/list-options");
const { ChatClient } = await import("@tanstack/ai-client");
const { findDraftSendFailure } =
  await import("@/features/chat/chat-request-error");
const { default: en } = await import("@/i18n/langs/en.json");
const { act } = await import("react");
const { cleanup, fireEvent, waitFor, within } =
  await import("@testing-library/react");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const {
  __resetChatRequestStateForTests,
  currentChatRuntime,
  showReadChatMessages,
} = await import("@/features/chat/chat-runtime-registry");
const { hasChatErrorCode } = await import("@/features/chat/chat-runtime");
const { nextChatThreadTick } = await import("@/features/chat/queries");
const { CHAT_SEND_KEPT, CHAT_SEND_SENT, useChatEditor, useChatComposerWiring } =
  await import("@/components/chat-editor-provider");
const { getLiveEditor } = await import("@/components/live-editor");
const { toSafeId } = await import("@/lib/safe-id");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { appendMentionToDraftDoc, useChatDraftStore } =
  await import("@/lib/chat-draft-store");
const { buildChatRequestMessage } =
  await import("@/features/chat/lib/build-chat-request-message");
const { createChatComposerSchemaExtensions } =
  await import("@/components/chat-composer-schema");
const { generateHTML } = await import("@tiptap/core");
const { EditorContent } = await import("@tiptap/react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { createRecordedState } = await import("@/testing/recorded-state");

afterEach(async () => {
  mock.restore();
  setPageHost(null);
  await act(async () => cleanup());
  routeRequest = undefined;
  __resetChatRequestStateForTests();
  useChatDraftStore.setState({
    draftMattersByThreadKey: {},
    draftsByThreadKey: {},
    noticesByThreadKey: {},
  });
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
const EDITED = "Which leases end next year?";
const ANSWER = "Two of them.";
const questionSchema = v.object({
  parts: v.tuple([v.object({ type: v.literal("text"), content: v.string() })]),
});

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
  receipts?: Set<string>;
  delayBody?: Promise<undefined>;
  /** Settles before a read of the thread is answered. */
  delayRead?: Promise<undefined>;
  refusal?: (header: string) => Response;
  sendResponse?: () => Response;
  refuseNextSend?: boolean;
  /** Settles before a send is answered. */
  answers: Promise<undefined>;
  stored: StoredMessage[];
  revision: number;
  posted: Record<string, unknown>[];
  queued: ChatQueueItem[];
  unexpected: string[];
};

const pageRefusal = (header: string) =>
  Response.json(
    {
      code: PAGE_MEMBER_CHANGED_CODE,
      message: "Another organization is open.",
    },
    { status: 412, headers: { [SESSION_REFUSED_HEADER]: header } },
  );

const serve = (history: StoredMessage[], refusal?: SendFailure) => {
  const state: Server = {
    allowed: false,
    answers: Promise.resolve(undefined),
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
      // The follow-up read may itself be unavailable, as it is when the
      // browser has moved to another organization or gone offline.
      if (refusal !== undefined && !state.allowed && state.posted.length > 0) {
        return await refuseSend(refusal);
      }
      if (state.refusal) {
        return state.refusal(SESSION_REFUSED_FOR_PAGE_READ);
      }
      await state.delayRead;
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
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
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
        refusalCode: null,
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
      if (state.refusal) {
        // Refused before the route touches the thread, even its revision.
        return state.refusal(SESSION_REFUSED_FOR_PAGE);
      }
      // The tab loaded successfully before another tab switched firms.
      if (state.refuseNextSend) {
        delete state.refuseNextSend;
        return pageRefusal(SESSION_REFUSED_FOR_PAGE);
      }
      state.revision += 1;
      await state.answers;
      if (state.receipts) {
        const command =
          request.headers.get(CHAT_COMMAND_ID_HEADER) ??
          panic("Missing command");
        if (state.receipts.has(command)) {
          if (!state.allowed) {
            return await refuseSend("offline");
          }
          return Response.json(
            {
              code: CHAT_COMMAND_ERROR_CODE.replayed,
              message: "Join the earlier turn",
            },
            {
              status: 409,
              headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID },
            },
          );
        }
        state.receipts.add(command);
        const id = messageIdOf(posted);
        if (typeof id !== "string") {
          return panic("Missing question id");
        }
        const {
          parts: [{ content: question }],
        } = v.parse(questionSchema, forwardedPropsOf(posted)["message"]);
        state.stored.push(stored(id, "user", question));
        if (!state.allowed) {
          state.stored.push(
            stored(FIRST_ANSWER_ID, "assistant", "First answer."),
          );
          return await refuseSend("offline");
        }
      }
      if (state.sendResponse !== undefined) {
        return state.sendResponse();
      }
      if (!state.allowed) {
        return await refuseSend(refusal ?? "computer");
      }
      const holdsMessage = state.stored.some(({ id }) => id === REFUSED_ID);
      if (intentOf(posted) === CHAT_TURN_INTENT.regenerate && !holdsMessage) {
        return Response.json(
          { message: "Truncation target was not found in the chat thread" },
          { status: 400 },
        );
      }
      if (intentOf(posted) === CHAT_TURN_INTENT.regenerate && holdsMessage) {
        state.stored = state.stored.slice(
          0,
          state.stored.findIndex(({ id }) => id === REFUSED_ID) + 1,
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
      const responseBody = events
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      const { delayBody } = state;
      return new Response(
        delayBody
          ? new ReadableStream<Uint8Array>({
              async start(controller) {
                await delayBody;
                controller.enqueue(new TextEncoder().encode(responseBody));
                controller.close();
              },
            })
          : responseBody,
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
  const composer = createRecordedState<ChatEditorController>("The composer");
  const page = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => <Composer onController={composer.record} />,
    threadId: THREAD_ID,
    routeHandoff: {
      content: REFUSED_TEXT,
      id: toSafeId<"chatMessage">(REFUSED_ID),
    },
  });

  // Sent from the landing page before this page existed, refused before
  // anything of it was stored: the composer holds it, the transcript does
  // not.
  await composer.read(({ editor }) => {
    expect(editor?.getText()).toBe(REFUSED_TEXT);
    return true;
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

const FILE_BYTES = new Uint8Array([0, 37, 80, 68, 70, 200, 255]);
const PASTED = "The tenant pays the deposit within ten days.";
const TYPED_MEANWHILE = "And the deposits?";
const MATTER_MENTION = {
  category: "workspace",
  color: null,
  kind: "workspace",
  label: "Harbour lease",
  mimeType: null,
  resource: {
    type: "workspace",
    id: toSafeId<"workspace">("00000000-0000-7000-8000-0000000000e1"),
  },
} as const satisfies ChatMentionOption;

/** A draft with words, a reference, a pasted text and a file, as sent. */
const messageWithEverything = async () => {
  const doc = appendMentionToDraftDoc(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: `${REFUSED_TEXT} ` }],
        },
      ],
    },
    MATTER_MENTION,
  );
  const message = await buildChatRequestMessage({
    html: generateHTML(
      doc,
      createChatComposerSchemaExtensions({
        onChip: () => undefined,
        onCredential: () => undefined,
      }),
    ),
    files: [
      { type: "pasted_text", id: "pasted-1", text: PASTED },
      {
        type: "file",
        file: new File([FILE_BYTES], "lease.pdf", { type: "application/pdf" }),
        filename: "lease.pdf",
        id: "file-1",
        mimeType: "application/pdf",
      },
    ],
  });
  return message.unwrap("The draft makes a message");
};

/** What the person finds in the composer, file contents included. */
const heldBy = async (controller: ChatEditorController) => {
  const { attachments } = controller;
  const editor =
    getLiveEditor(controller.editor) ?? panic("The composer is not live");
  const files = attachments.filter((item) => item.type === "file");
  return {
    files: await Promise.all(
      files.map(async ({ file, filename, mimeType }) => ({
        bytes: new Uint8Array(await file.arrayBuffer()),
        filename,
        mimeType,
      })),
    ),
    mentions: JSON.stringify(editor.getJSON()).includes(MATTER_MENTION.label),
    pasted: attachments.flatMap((item) =>
      item.type === "pasted_text" ? [item.text] : [],
    ),
    text: editor.getText(),
  };
};

const EVERYTHING = {
  files: [
    { bytes: FILE_BYTES, filename: "lease.pdf", mimeType: "application/pdf" },
  ],
  mentions: true,
  pasted: [PASTED],
};

test("a refused first message comes back whole, ahead of what was typed meanwhile", async () => {
  const server = serve([]);
  const answer = Promise.withResolvers<undefined>();
  server.answers = answer.promise;
  const composer = createRecordedState<ChatEditorController>("The composer");
  await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => <Composer onController={composer.record} />,
    threadId: THREAD_ID,
    routeHandoff: await messageWithEverything(),
  });
  const typing = await composer.read(({ editor }) => getLiveEditor(editor));
  act(() => {
    typing.commands.setContent(`<p>${TYPED_MEANWHILE}</p>`);
  });

  const controller = await composer.after(
    async () => await act(async () => answer.resolve(undefined)),
    (current) =>
      current.editor?.getText().includes(REFUSED_TEXT) === true
        ? current
        : undefined,
  );
  const held = await heldBy(controller);
  expect(held).toMatchObject(EVERYTHING);
  expect(held.text.indexOf(REFUSED_TEXT)).toBeLessThan(
    held.text.indexOf(TYPED_MEANWHILE),
  );
  expect(server.stored).toEqual([]);
  expect(server.unexpected).toEqual([]);
});

test("a first message refused after the person left the chat waits in its composer", async () => {
  const server = serve([]);
  const answer = Promise.withResolvers<undefined>();
  server.answers = answer.promise;
  const left = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => <Composer onController={() => undefined} />,
    threadId: THREAD_ID,
    routeHandoff: await messageWithEverything(),
  });
  act(() => left.view.unmount());
  await act(async () => answer.resolve(undefined));
  const threadKey = getChatThreadKey({
    scope: "global",
    threadId: toChatThreadId(THREAD_ID),
  });
  await waitFor(() => {
    if (useChatDraftStore.getState().getDraft(threadKey) === null) {
      panic("The refused message is not kept as the chat's draft");
    }
  });

  const composer = createRecordedState<ChatEditorController>("The composer");
  await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => <Composer onController={composer.record} />,
    threadId: THREAD_ID,
  });
  const controller = await composer.read((current) =>
    current.editor?.getText().includes(REFUSED_TEXT) === true
      ? current
      : undefined,
  );
  expect(await heldBy(controller)).toMatchObject(EVERYTHING);
  expect(server.unexpected).toEqual([]);
});

const SendingComposer = ({ send }: { send: ChatSend }) => {
  const controller = useChatEditor({
    threadRef: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
  });
  useChatComposerWiring({
    controller,
    inputDisabled: false,
    submitDisabled: false,
    onSubmit: send,
  });
  return <EditorContent editor={controller.editor} />;
};

test("a refusal about permissions still appears in the thread", async () => {
  serve(
    [
      stored(FIRST_ID, "user", "First question"),
      stored(FIRST_ANSWER_ID, "assistant", "First answer."),
    ],
    "computer",
  );
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  await act(async () => {
    await live
      .session()
      .sendMessage(
        { content: REFUSED_TEXT, id: toSafeId<"chatMessage">(REFUSED_ID) },
        live.session().sendDestinationOf("send"),
      );
  });
  await within(live.view.container).findByText(
    en.chat.localRun.refusalPermissionAboveLimit,
  );
});

test("a switch back leaves the refused draft ready for one Enter without a second organization notice", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
    renderComposer: (session) => (
      <SendingComposer
        send={async (draft) => {
          const message = (await buildChatRequestMessage(draft)).unwrap();
          return await session.sendMessage(
            { ...message, id: toSafeId<"chatMessage">(REFUSED_ID) },
            session.sendDestinationOf("send"),
          );
        }}
      />
    ),
  });
  const page = within(live.view.container);
  const editor = await page.findByRole("textbox");
  const enter = () =>
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter", keyCode: 13 });
  editor.textContent = REFUSED_TEXT;
  fireEvent.input(editor);
  server.refusal = pageRefusal;
  enter();
  await waitFor(() => {
    if (!hasChatErrorCode(live.session().error, PAGE_MEMBER_CHANGED_CODE)) {
      panic("Page refusal not received yet");
    }
  });
  await waitFor(() => {
    if (editor.textContent !== REFUSED_TEXT) {
      panic("The draft has not returned yet");
    }
  });
  const notice = en.session.otherOrganization.title;
  expect(page.queryByText(notice)).toBeNull();
  delete server.refusal;
  server.allowed = true;
  await act(
    async () =>
      await live.queryClient.refetchQueries({
        type: "active",
        predicate: (query) =>
          hasChatErrorCode(query.state.error, PAGE_MEMBER_CHANGED_CODE),
      }),
  );
  expect(page.queryByText(notice)).toBeNull();
  expect(editor.textContent).toBe(REFUSED_TEXT);
  expect(server.posted).toHaveLength(1);
  enter();
  await page.findByText(ANSWER);
  expect(server.posted.map(intentOf)).toEqual([undefined, undefined]);
  expect(page.getAllByText(REFUSED_TEXT)).toHaveLength(1);
  expect(page.getByText("First answer.")).toBeDefined();
  expect(editor.textContent).toBe("");
  expect(server.unexpected).toEqual([]);
});

test("a typed message stays while no organization is open and is answered once its own is open again", async () => {
  const server = serve([
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ]);
  const userId = "author";
  // Only a page with typed text stays without an organization.
  setPageHost(testPageHost({ isTypedTextHeld }));
  claimPage({ userId, organizationId: ORGANIZATION_ID });
  let stop: (() => void) | undefined;
  try {
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
      seedQueries: (client) => {
        stop = installPageHeldNotice(client);
      },
      renderComposer: (session) => (
        <>
          <PageNoticeSlot />
          <SendingComposer
            send={async (draft) => {
              const message = (await buildChatRequestMessage(draft)).unwrap();
              return await session.sendMessage(
                { ...message, id: toSafeId<"chatMessage">(REFUSED_ID) },
                session.sendDestinationOf("send"),
              );
            }}
          />
        </>
      ),
    });
    const page = within(live.view.container);
    const editor = await page.findByRole("textbox");
    const readSession = async (activeOrganizationId: string | null) => {
      const session = {
        user: { id: userId },
        session: { activeOrganizationId },
      };
      await act(
        async () =>
          await readSessionForPage({
            read: async () => await Promise.resolve(session),
            shown: () => session,
          }),
      );
    };
    editor.textContent = REFUSED_TEXT;
    fireEvent.input(editor);
    await waitFor(() => expect(isTypedTextHeld()).toBe(true));

    await readSession(null);
    const { title, description } = en.session.noOrganization;
    await findPageNotice(page, title);
    expect(page.getByText(description)).toBeDefined();
    expect(editor.textContent).toBe(REFUSED_TEXT);

    await readSession(ORGANIZATION_ID);
    await waitFor(() => expect(page.queryByText(title) === null).toBe(true));
    expect(editor.textContent).toBe(REFUSED_TEXT);
    expect(server.posted).toEqual([]);
    server.allowed = true;
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter", keyCode: 13 });
    await page.findByText(ANSWER);
    expect(server.posted).toHaveLength(1);
    expect(page.getAllByText(REFUSED_TEXT)).toHaveLength(1);
    expect(editor.textContent).toBe("");
  } finally {
    stop?.();
  }
});

test.each([
  { turn: "first", first: true },
  { turn: "later", first: false },
])(
  "a $turn send after another tab switches organizations keeps the message for the composer",
  async ({ first }) => {
    const server = serve(
      first
        ? []
        : [
            stored(FIRST_ID, "user", "First question"),
            stored(FIRST_ANSWER_ID, "assistant", "First answer."),
          ],
    );
    server.refuseNextSend = true;
    const composer = createRecordedState<ChatEditorController>("The composer");
    const toast = spyOn(stellaToast, "add");
    const userId = "author";
    setPageHost(testPageHost());
    claimPage({ userId, organizationId: ORGANIZATION_ID });
    let stop: (() => void) | undefined;
    try {
      const page = await openChatThreadDomPage({
        organizationId: ORGANIZATION_ID,
        threadId: THREAD_ID,
        seedQueries: (client) => {
          client.setQueryData(organizationListOptions(userId).queryKey, [
            {
              id: ORGANIZATION_ID,
              name: "Second",
              slug: "second",
              createdAt: new Date("2026-01-01T00:00:00Z"),
            },
          ]);
          stop = installPageHeldNotice(client);
        },
        renderComposer: () => (
          <>
            <PageNoticeSlot />
            <Composer onController={composer.record} />
          </>
        ),
        routeHandoff: first
          ? {
              content: REFUSED_TEXT,
              id: toSafeId<"chatMessage">(REFUSED_ID),
            }
          : undefined,
      });
      if (!first) {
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
        expect(outcome).toEqual(CHAT_SEND_KEPT);
      } else {
        await composer.read(({ editor }) => {
          expect(editor?.getText()).toBe(REFUSED_TEXT);
          return true;
        });
      }
      await findPageNotice(
        within(page.view.container),
        englishMessages.session.otherOrganization.notSent,
      );
      expect(page.session().messages.map(({ id }) => id)).not.toContain(
        REFUSED_ID,
      );
      expect(server.posted.map(messageIdOf)).toEqual([REFUSED_ID]);
      expect(toast).not.toHaveBeenCalled();
      expect(server.queued).toEqual([]);
      expect(server.stored.map(({ id }) => id)).toEqual(
        first ? [] : [FIRST_ID, FIRST_ANSWER_ID],
      );
    } finally {
      stop?.();
    }
  },
);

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
  expect(live.session().error).toBeUndefined();
  expect(
    within(container).queryByRole("button", { name: "Resend" }),
  ).toBeNull();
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

test.each(sendFailures(en))(
  "a draft kept after $refusal leaves the earlier answer intact",
  async ({ refusal: kind, text }) => {
    const earlier = [
      stored(FIRST_ID, "user", "First question"),
      stored(FIRST_ANSWER_ID, "assistant", "First answer."),
    ];
    const server = serve(earlier, kind);
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    const send = async () =>
      await live
        .session()
        .sendMessage(
          { content: REFUSED_TEXT, id: toSafeId<"chatMessage">(REFUSED_ID) },
          live.session().sendDestinationOf("send"),
        );
    await act(async () => {
      expect(await send()).toEqual(CHAT_SEND_KEPT);
    });
    const page = within(live.view.container);
    expect(page.getByText("First answer.")).toBeDefined();
    if (kind === "computer") {
      expect(page.getByText(text)).toBeDefined();
    } else {
      expect(page.queryByText(text)).toBeNull();
    }
    if (kind === "usage limit" || kind === "plan limit") {
      expect(live.session().draftNotice?.key).toBe("sendDraftLimit");
    }
    if (kind === "changed chat") {
      expect(live.session().draftNotice?.key).toBe("sendDraftRefused");
    }
    expect(server.stored).toEqual(earlier);
    const attempts = server.posted.length;
    const uncertain = kind === "offline" || kind === "server";
    expect(findDraftSendFailure(live.session().error)?.delivery).toBe(
      uncertain ? "unknown" : "not_sent",
    );
    expect(
      page.queryAllByText(en.chat.replyKept.messageUnconfirmed),
    ).toHaveLength(0);
    if (uncertain) {
      expect(live.session().draftNotice?.key).toBe("sendDraftUnknown");
    }
    expect(attempts).toBeGreaterThan(0);
    expect(new Set(server.posted.map(messageIdOf))).toEqual(
      new Set([REFUSED_ID]),
    );
    server.allowed = true;
    expect(page.queryByRole("button", { name: "Resend" })).toBeNull();
    await act(async () => {
      expect(await send()).toEqual(CHAT_SEND_SENT);
    });
    const recovered = server.posted.slice(attempts);
    expect(recovered.map(intentOf)).toEqual([undefined]);
    expect(recovered.map(messageIdOf)).toEqual([REFUSED_ID]);
    await waitFor(() => expect(page.getByText(ANSWER)).toBeDefined());
    expect(page.getByText("First answer.")).toBeDefined();
    expect(live.session().error).toBeUndefined();
    expect(live.session().draftNotice).toBeUndefined();
    expect(server.stored.slice(0, 2)).toEqual(earlier);
    expect(server.stored.map(({ id }) => id)).toEqual([
      FIRST_ID,
      FIRST_ANSWER_ID,
      REFUSED_ID,
      ANSWER_ID,
    ]);
    expect(server.unexpected).toEqual([]);
  },
);

test("a send without a connection hands the draft back at once, over the messages shown", async () => {
  const earlier = [
    stored(FIRST_ID, "user", "First question"),
    stored(FIRST_ANSWER_ID, "assistant", "First answer."),
  ];
  const server = serve(earlier, "offline");
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  const page = within(live.view.container);
  onlineManager.setOnline(false);
  try {
    await act(async () => {
      expect(
        await live
          .session()
          .sendMessage(
            { content: REFUSED_TEXT, id: toSafeId<"chatMessage">(REFUSED_ID) },
            live.session().sendDestinationOf("send"),
          ),
      ).toEqual(CHAT_SEND_KEPT);
    });
    expect(onlineManager.isOnline()).toBe(false);
    expect(live.session().draftNotice?.key).toBe("sendDraftUnknown");
    expect(page.getByText("First answer.")).toBeDefined();
    expect(page.queryAllByText(REFUSED_TEXT)).toHaveLength(0);
  } finally {
    onlineManager.setOnline(true);
  }
  expect(server.stored).toEqual(earlier);
  expect(server.unexpected).toEqual([]);
});

test("a new chat's first message comes back at once when the connection goes", async () => {
  const server = serve([], "offline");
  const answer = Promise.withResolvers<undefined>();
  server.answers = answer.promise;
  const composer = createRecordedState<ChatEditorController>("The composer");
  await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    renderComposer: () => <Composer onController={composer.record} />,
    threadId: THREAD_ID,
    routeHandoff: await messageWithEverything(),
  });
  onlineManager.setOnline(false);
  try {
    const held = await composer.after(
      async () => await act(async () => answer.resolve(undefined)),
      (current) =>
        current.editor?.getText().includes(REFUSED_TEXT) === true
          ? current
          : undefined,
    );
    expect(await heldBy(held)).toMatchObject(EVERYTHING);
    expect(onlineManager.isOnline()).toBe(false);
  } finally {
    onlineManager.setOnline(true);
  }
});

test.each(sendFailures(en))(
  "a new chat keeps its first draft and files after $refusal",
  async ({ refusal: kind }) => {
    const server = serve([], kind);
    const answer = Promise.withResolvers<undefined>();
    server.answers = answer.promise;
    const composer = createRecordedState<ChatEditorController>("The composer");
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      renderComposer: () => <Composer onController={composer.record} />,
      threadId: THREAD_ID,
      routeHandoff: await messageWithEverything(),
    });
    const held = await composer.after(
      async () => await act(async () => answer.resolve(undefined)),
      (current) =>
        current.editor?.getText().includes(REFUSED_TEXT) === true
          ? current
          : undefined,
    );
    expect(await heldBy(held)).toMatchObject(EVERYTHING);
    expect(server.stored).toEqual([]);
    expect(
      within(live.view.container).queryByRole("button", { name: "Resend" }),
    ).toBeNull();
  },
);

test.each([REFUSED_TEXT, EDITED])(
  "after the reply is lost the stored chat reflects the next send of %s",
  async (next) => {
    const server = serve([], "offline");
    const receipts = new Set<string>();
    server.receipts = receipts;
    const gate = Promise.withResolvers<undefined>();
    // Only the edited question starts a new stream. Reopen after acceptance
    // but before its answer arrives, while the tab still owns the live turn.
    server.delayBody = gate.promise;
    const open = async (queryClient?: QueryClient) =>
      await openChatThreadDomPage({
        queryClient,
        organizationId: ORGANIZATION_ID,
        threadId: THREAD_ID,
      });
    const live = await open();
    const send = async (message: { content: string; id: string }) =>
      await live
        .session()
        .sendMessage(
          { content: message.content, id: toSafeId<"chatMessage">(message.id) },
          live.session().sendDestinationOf("send"),
        );
    await act(async () => {
      expect(await send({ content: REFUSED_TEXT, id: FIRST_ID })).toEqual(
        CHAT_SEND_KEPT,
      );
    });
    expect(receipts.size).toBe(1);
    expect(server.stored.map(({ id }) => id)).toEqual([
      FIRST_ID,
      FIRST_ANSWER_ID,
    ]);
    server.allowed = true;
    await act(async () => {
      expect(await send({ content: next, id: REFUSED_ID })).toEqual(
        CHAT_SEND_SENT,
      );
    });
    const edited = next === EDITED;
    expect(receipts.size).toBe(edited ? 2 : 1);
    expect(server.posted.every((post) => intentOf(post) === undefined)).toBe(
      true,
    );
    act(() => live.view.unmount());
    const reopened = await open(live.queryClient);
    const isLoading = () =>
      currentChatRuntime(reopened.session().activitySession).getSnapshot()
        .isLoading;
    expect(isLoading()).toBe(edited);
    // The answer's stream closes before the thread read it starts is answered.
    const read = Promise.withResolvers<undefined>();
    server.delayRead = read.promise;
    await act(async () => gate.resolve(undefined));
    await waitFor(() => expect(isLoading()).toBe(false));
    await act(async () => read.resolve(undefined));
    const expected = [
      FIRST_ID,
      FIRST_ANSWER_ID,
      ...(edited ? [REFUSED_ID, ANSWER_ID] : []),
    ];
    await waitFor(() =>
      expect(reopened.session().messages.map(({ id }) => id)).toEqual(expected),
    );
    const page = within(reopened.view.container);
    expect(page.getAllByText(REFUSED_TEXT)).toHaveLength(1);
    expect(page.getByText("First answer.")).toBeDefined();
    expect(page.queryAllByText(EDITED)).toHaveLength(edited ? 1 : 0);
    expect(server.unexpected).toEqual([]);
  },
);

test("Resend on a stored failed turn retries its own question", async () => {
  const server = serve([
    stored(REFUSED_ID, "user", REFUSED_TEXT),
    {
      ...stored(FIRST_ANSWER_ID, "assistant", ""),
      metadata: {
        turnOutcome: { type: "failed", error: "provider_unavailable" },
      },
      parts: [],
    },
  ]);
  server.allowed = true;
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  const page = within(live.view.container);
  const resend = await page.findByRole("button", { name: "Resend" });
  await act(async () => {
    fireEvent.click(resend);
  });
  await waitFor(() => expect(page.getByText(ANSWER)).toBeDefined());
  expect(server.posted.map(intentOf)).toEqual([CHAT_TURN_INTENT.regenerate]);
  expect(server.posted.map(messageIdOf)).toEqual([REFUSED_ID]);
  expect(server.stored.map(({ id }) => id)).toEqual([REFUSED_ID, ANSWER_ID]);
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
  // An edit held for the chat's own choice names that, not a failed request.
  place = { type: "held", reason: "choice-unsettled" };
  await act(async () => {
    expect(
      await live
        .session()
        .editUserMessage(FIRST_ID, { attachments: [], html: "Edited" }),
    ).toEqual({ type: "choice-unsettled" });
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

test.each([
  {
    name: "503 service_busy",
    status: 503,
    code: SERVICE_BUSY_CODE,
    serverMessage: en.errors.apiCodes.serviceBusy,
    expectedText: en.errors.apiCodes.serviceBusy,
  },
  {
    name: "422 document_processing_limit_exceeded",
    status: 422,
    code: DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
    serverMessage: en.errors.apiCodes.documentProcessingLimitExceeded,
    expectedText: en.errors.apiCodes.documentProcessingLimitExceeded,
  },
])(
  "a send with a Word attachment refused with $name keeps text and file in the composer and shows the localized sentence",
  async ({ status, code, serverMessage, expectedText }) => {
    const server = serve([
      stored(FIRST_ID, "user", "First question"),
      stored(FIRST_ANSWER_ID, "assistant", "First answer."),
    ]);
    server.sendResponse = () =>
      Response.json({ code, message: serverMessage }, { status });
    const toast = spyOn(stellaToast, "add");
    const composer = createRecordedState<ChatEditorController>("The composer");
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      renderComposer: () => <Composer onController={composer.record} />,
      threadId: THREAD_ID,
    });

    const docxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const docxFile = new File([docxBytes], "contract.docx", {
      type: DOCX_MIME_TYPE,
    });
    const controller = await composer.read((value) =>
      getLiveEditor(value.editor) !== null ? value : undefined,
    );
    await act(async () => {
      controller.editor?.commands.setContent(`<p>${REFUSED_TEXT}</p>`);
      const clipboardData = new DataTransfer();
      clipboardData.items.add(docxFile);
      controller.handlePaste({
        clipboardData,
        preventDefault: () => undefined,
      });
    });

    let sendOutcome: unknown;
    const restored = await composer.after(
      async () => {
        await act(async () => {
          await controller.submit(async (draft) => {
            const message = (await buildChatRequestMessage(draft)).unwrap();
            sendOutcome = await live
              .session()
              .sendMessage(
                { ...message, id: toSafeId<"chatMessage">(REFUSED_ID) },
                live.session().sendDestinationOf("send"),
              );
            return sendOutcome === CHAT_SEND_SENT
              ? CHAT_SEND_SENT
              : CHAT_SEND_KEPT;
          });
        });
      },
      (current) =>
        current.attachments.length === 1 &&
        getLiveEditor(current.editor)?.getText() === REFUSED_TEXT
          ? current
          : undefined,
    );

    expect(server.posted).toHaveLength(1);
    expect(sendOutcome).toEqual(CHAT_SEND_KEPT);
    const held = await heldBy(restored);
    expect(held.text).toBe(REFUSED_TEXT);
    expect(held.files).toEqual([
      {
        bytes: docxBytes,
        filename: "contract.docx",
        mimeType: DOCX_MIME_TYPE,
      },
    ]);
    expect(toast).toHaveBeenCalled();
    const toastCalls = JSON.stringify(toast.mock.calls);
    expect(toastCalls).toContain(expectedText);
    expect(server.unexpected).toEqual([]);
  },
);
