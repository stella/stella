import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cz/statutes" });

// The build turns a `?worker&url` import into the emitted worker's URL; the
// chat overlay's chunk only holds on to it.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const originalFetch = globalThis.fetch;
const ORGANIZATION_ID = "org-1";
const LOCAL_TARGET = {
  kind: "local",
  harness: "codex",
  model: "gpt-6.3-astra",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatLocalRunTarget;
const CODEX_READY = {
  status: "enabled",
  maxApprovals: "ask",
  runners: [
    {
      desktopId: "desktop-1",
      appVersion: "0.9.123",
      connected: true,
      lastSeenAt: "2026-12-15T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: "0.50.0",
          capabilities: ["approvals"],
          approvalModes: ["ask"],
          models: [
            {
              id: LOCAL_TARGET.model,
              label: "GPT-6.3 Astra",
              reasoningEfforts: [],
            },
          ],
        },
      ],
    },
  ],
} as const satisfies ChatLocalRunReadiness;
let availabilityReads = 0;
let isAvailabilityReadable = true;
/** Where the server starts a chat that stores no place. */
let newChatStart: ChatRunTarget = CHAT_CLOUD_RUN_TARGET;
let startGate: Promise<void> | undefined;
const submittedTurns: unknown[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/auth/")) {
      return Response.json(null);
    }
    if (url.pathname.endsWith("/organization-settings/ai-availability")) {
      availabilityReads += 1;
      return isAvailabilityReadable
        ? Response.json(aiAvailableResponse())
        : Response.json({ message: "Not served" }, { status: 503 });
    }
    if (url.pathname.endsWith("/chat/local-runners")) {
      return Response.json(CODEX_READY);
    }
    if (url.pathname.endsWith("/chat") && request.method === "POST") {
      submittedTurns.push(await request.json());
      return Response.json(
        { message: "Turn stopped at the test boundary" },
        { status: 400 },
      );
    }
    // A reader opening its chat for the first time has no thread yet.
    if (/\/chat\/threads\/[^/]+\/messages$/u.test(url.pathname)) {
      await startGate;
      return Response.json({
        access: { type: "owner", sharing: "private" },
        authorship: { type: "owner" },
        activeSkill: null,
        activeTurnId: null,
        activeTurnSteering: "not_steerable",
        activeTurnApprovals: null,
        attachedFiles: { fileCount: 0, files: [] },
        context: EMPTY_CHAT_CONTEXT,
        contextMatterIds: [],
        forkProvenance: { type: "none" },
        lastActivityAt: null,
        messages: [],
        model: null,
        olderCursor: null,
        reasoningEffort: null,
        runTarget: newChatStart,
        runTargetSource: "available",
        lastRunOn: null,
        threadExists: false,
        threadRevision: null,
        usedAnonymization: false,
        webSearchAvailable: false,
        webSearchEnabled: false,
      });
    }
    if (/\/chat\/threads\/[^/]+\/queue$/u.test(url.pathname)) {
      return Response.json({ hold: null, items: [] });
    }
    // The composer's matter picker: a member with no matters yet.
    if (url.pathname.endsWith("/workspaces/navigation")) {
      return Response.json({
        items: [],
        nextCursor: null,
        workspaces: [],
        features: { timeBilling: false },
      });
    }
    // What the reader loads beside the chat is not what this suite is about.
    return Response.json({ message: "Not served" }, { status: 503 });
  },
  { preconnect: originalFetch.preconnect },
);

const { Editor } = await import("@tiptap/core");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ensureLegalDocumentChatThread, useLegalDocumentChatThreads } =
  await import("@/features/chat/legal-document-chat-threads");
const { queueChatSend, queuedChatSendStatus } =
  await import("@/features/chat/queued-chat-sends");
const { activeLegalDocumentRef, activeLegalFromReaderTarget } =
  await import("@/components/ai-suggestions/active-legal-document");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { LegalReaderAIChat } = await import("./legal-reader-ai-chat");
await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
const { localAgentsSettings } =
  await import("@/__fixtures__/local-agents-settings");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { askAboutDecisionPassage, useReaderPassageChat } =
  await import("./annotations/reader-annotation-target");
const { hasTypedChatDraft, useChatDraftStore } =
  await import("@/lib/chat-draft-store");
const { chatDraftDocPlainText } =
  await import("@/components/chat/chat-draft-text");
const { getChatThreadKey } = await import("@/lib/chat-thread-ref");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { DECISION_IDENTIFIER_TYPES } =
  await import("@stll/legal-ast/decision-identifier");

const READER_CONTENT = "Reader content";
const MEMBER_ID = "user-1";

afterEach(() => {
  cleanup();
  submittedTurns.length = 0;
  isAvailabilityReadable = true;
  newChatStart = CHAT_CLOUD_RUN_TARGET;
  useLegalDocumentChatThreads.setState({ threadIdByDocumentKey: {} });
  useChatDraftStore.setState(useChatDraftStore.getInitialState(), true);
});

afterAll(async () => {
  // Let React finish the work the readers scheduled before the DOM goes.
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type ActiveLegal = Parameters<typeof LegalReaderAIChat>[0]["activeLegal"];

/**
 * The law route as the app mounts a member's reader: neither the AI key gate
 * nor a chat editor above it.
 */
const mountReader = async (
  activeLegal: ActiveLegal,
  /** Two where a provision is open beside its own act. */
  readers: readonly string[] = ["text"],
  /** What the reader shows beside its text, outside the composer. */
  actions: ReactNode = null,
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(
    organizationSettingsOptions({
      organizationId: ORGANIZATION_ID,
      userId: MEMBER_ID,
    }).queryKey,
    localAgentsSettings("enabled"),
  );
  const router = createRouter({
    routeTree: createRootRoute({
      component: () =>
        readers.map((reader) => (
          <LegalReaderAIChat
            activeLegal={activeLegal}
            aiMode="enabled"
            key={reader}
          >
            <p>{READER_CONTENT}</p>
            {actions}
          </LegalReaderAIChat>
        )),
    }),
    history: createMemoryHistory({ initialEntries: ["/law/cz/statutes"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: ORGANIZATION_ID,
          email: "member@example.test",
          id: MEMBER_ID,
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <RouterProvider router={router} />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return queryClient;
};

// The statute and decision readers, in the main view and in their inspector
// views, all reach the chat through this component. No route may be trusted
// to put the AI key gate or a chat editor above it (a provider added above a
// mounted reader would replace the reader), so the overlay must bring its own
// rather than panic in a signed-in reader's face.
test.each([
  {
    type: "statute",
    documentId: "statute-89-2012",
    title: "Civil Code",
  } as const,
  {
    type: "decision",
    decisionId: "decision-1",
    caseNumber: "7 Azs 172/2025",
  } as const,
])(
  "a signed-in $type reader renders its chat without route-level chat providers",
  async (activeLegal) => {
    availabilityReads = 0;
    const queryClient = await mountReader(activeLegal);
    // On the first visit the dock reserves its space immediately, even
    // while the conversation is being registered and its code is loading.
    const dock =
      '[data-slot="docked-chat-composer"] [data-slot="composer-frame"]';
    expect(document.querySelector(dock)).not.toBeNull();
    // Nothing above the reader provides the gate or the editor, so the only
    // availability read is the one the overlay host makes for itself, and the
    // composer below registers with the host's own editor. Without either the
    // overlay panics and its boundary shows the error fallback instead.
    await waitFor(() => {
      expect(availabilityReads).toBeGreaterThan(0);
    });
    expect(screen.getByText(READER_CONTENT)).toBeDefined();
    expect(screen.queryByText(messages.common.somethingWentWrong)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const composer = await screen.findByRole("textbox");
    expect(composer.closest(dock)).not.toBeNull();
    if (!("editor" in composer) || !(composer.editor instanceof Editor)) {
      panic("Expected the reader overlay's mounted TipTap composer");
    }
    const editor = composer.editor;
    expect(editor.isEditable).toBe(true);
    const originalText = editor.getText();
    await act(async () => {
      editor.commands.insertContentAt(
        editor.state.doc.content.size - 1,
        "www.stll.app",
      );
    });
    expect(
      composer
        .querySelector("a[data-chat-composer-link]")
        ?.getAttribute("href"),
    ).toBe("https://www.stll.app/");
    expect(
      composer.querySelector("a[data-chat-composer-link]")?.textContent,
    ).toBe("www.stll.app");
    expect(editor.getText()).toBe(`${originalText}www.stll.app`);
    expect(editor.getHTML()).not.toContain("data-chat-composer-link");
    expect(editor.getHTML()).toContain("www.stll.app");
    queryClient.clear();
  },
);

test.each([
  {
    activeLegal: {
      type: "decision",
      decisionId: "decision-1",
      caseNumber: "7 Azs 172/2025",
    },
    prompt: "Explain the operative part.",
    context: { activeDecision: { decisionId: "decision-1" } },
  },
  {
    activeLegal: {
      type: "statute",
      documentId: "statute-89-2012",
      title: "Civil Code",
    },
    prompt: "/new Explain the remedies.",
    context: { activeStatute: { documentId: "statute-89-2012" } },
  },
] as const)(
  "a $activeLegal.type reader posts its first turn to the ready computer with the open legal text",
  async ({ activeLegal, prompt, context }) => {
    newChatStart = LOCAL_TARGET;
    const readiness = Promise.withResolvers<undefined>();
    startGate = readiness.promise;
    const queryClient = await mountReader(activeLegal);
    try {
      // No box to write in before the chat's place is read.
      expect(screen.queryByRole("textbox")).toBeNull();
      readiness.resolve(undefined);
      const composer = await screen.findByRole("textbox");
      if (!("editor" in composer) || !(composer.editor instanceof Editor)) {
        panic("Expected the reader overlay's mounted TipTap composer");
      }
      const editor = composer.editor;
      await act(async () => {
        editor.commands.insertContent(prompt);
      });
      expect(
        await screen.findByRole("button", {
          name: "Runs on: Your computer, Codex",
        }),
      ).toBeTruthy();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: messages.chat.sendPrompt }),
        );
      });
      await waitFor(() => expect(submittedTurns).toHaveLength(1));
      expect(submittedTurns.at(0)).toMatchObject({
        forwardedProps: { ...context, runTarget: LOCAL_TARGET },
      });
    } finally {
      startGate = undefined;
      readiness.resolve(undefined);
      queryClient.clear();
    }
  },
);

const CIVIL_CODE = {
  type: "statute",
  documentId: "statute-89-2012",
  title: "Civil Code",
} as const;

/** Ask about the open statute as its passage actions do. */
const askInItsChat = async (question: string) => {
  const statuteThread = {
    scope: "global",
    threadId: ensureLegalDocumentChatThread({
      documentKey: activeLegalDocumentRef(CIVIL_CODE).key,
    }),
  } as const;
  await act(async () => {
    queueChatSend(statuteThread, `<p>${question}</p>`);
  });
  return { status: () => queuedChatSendStatus(statuteThread) };
};
const FIRST_QUESTION = "Explain section 2235.";
const NEXT_QUESTION = "Explain section 2236.";

test("a question asked before the chat's place is known goes there once", async () => {
  newChatStart = LOCAL_TARGET;
  const readiness = Promise.withResolvers<undefined>();
  startGate = readiness.promise;
  const queryClient = await mountReader(CIVIL_CODE);
  try {
    const asked = await askInItsChat(FIRST_QUESTION);
    expect(asked.status()).toBe("queued");
    expect(submittedTurns).toEqual([]);

    readiness.resolve(undefined);
    await waitFor(() => expect(submittedTurns).toHaveLength(1));
    expect(submittedTurns.at(0)).toMatchObject({
      forwardedProps: {
        activeStatute: { documentId: CIVIL_CODE.documentId },
        runTarget: LOCAL_TARGET,
      },
    });

    // The next turn is the next question: the first one went once.
    await waitFor(() => expect(asked.status()).toBe("refused"));
    await askInItsChat(NEXT_QUESTION);
    await waitFor(() => expect(submittedTurns).toHaveLength(2));
    expect(JSON.stringify(submittedTurns.at(1))).toContain(NEXT_QUESTION);
  } finally {
    startGate = undefined;
    readiness.resolve(undefined);
    queryClient.clear();
  }
});

test("a question the failed AI check held back goes after a retry, and again only when asked again", async () => {
  isAvailabilityReadable = false;
  const queryClient = await mountReader(CIVIL_CODE);
  const retryCheck = async () => {
    const retry = await screen.findByRole("button", {
      name: messages.common.retry,
    });
    isAvailabilityReadable = true;
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: messages.common.retry }) === null,
      ).toBe(true),
    );
  };
  await screen.findByRole("textbox");
  const asked = await askInItsChat(FIRST_QUESTION);
  expect(asked.status()).toBe("queued");
  expect(submittedTurns).toEqual([]);

  await retryCheck();
  await waitFor(() => expect(submittedTurns).toHaveLength(1));
  await waitFor(() => expect(asked.status()).toBe("refused"));

  // The server refused that turn. The check failing and opening again is no
  // reason to send it once more; asking again is.
  isAvailabilityReadable = false;
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: aiAvailabilityOptions({
        organizationId: ORGANIZATION_ID,
        userId: "user-1",
      }).queryKey,
    });
  });
  await retryCheck();
  expect(asked.status()).toBe("refused");
  await askInItsChat(NEXT_QUESTION);
  await waitFor(() => expect(submittedTurns).toHaveLength(2));
  expect(JSON.stringify(submittedTurns.at(1))).toContain(NEXT_QUESTION);
  queryClient.clear();
});

test("two composers on one conversation send a question the server refuses once", async () => {
  // Visit a different statute first so the two readers mount with the chat
  // code already present, even when this test runs alone.
  const previous = await mountReader({
    ...CIVIL_CODE,
    documentId: "other-act",
  });
  await screen.findByRole("textbox");
  cleanup();
  previous.clear();
  const queryClient = await mountReader(CIVIL_CODE, ["act", "provision"]);
  await waitFor(() => expect(screen.queryAllByRole("textbox").length).toBe(2));
  const asked = await askInItsChat(FIRST_QUESTION);
  await waitFor(() => expect(asked.status()).toBe("refused"));

  // The next turn is the next question: neither took the refusal for an ask.
  await askInItsChat(NEXT_QUESTION);
  await waitFor(() =>
    expect(JSON.stringify(submittedTurns.at(-1))).toContain(NEXT_QUESTION),
  );
  await waitFor(() => expect(asked.status()).toBe("refused"));
  expect(submittedTurns).toHaveLength(2);
  queryClient.clear();
});

// The reader's AI action sends a passage to the decision's one conversation
// and opens it in the docked chat. That tab is then the conversation's only
// composer: the reader floats none over the text rather than showing the same
// draft a second time, and its own returns, draft included, once the tab
// leaves the screen.
test("asking about a passage leaves the docked chat as the only composer", async () => {
  const inspector = useInspectorTabsStore.getState();
  const decisionId = "decision-1";
  const caseNumber = "7 Azs 172/2025";
  const queryClient = await mountReader({
    type: "decision",
    decisionId,
    caseNumber,
  });
  await screen.findByRole("textbox", undefined);
  try {
    await act(async () => {
      askAboutDecisionPassage({
        quote: "Reader passage",
        target: {
          type: "decision",
          caseNumber,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "CZE",
          court: "Nejvyšší správní soud",
          decisionDate: null,
          decisionType: null,
          ecli: null,
          id: decisionId,
          name: null,
          paragraphNumberByAnchorId: new Map(),
        },
      });
    });
    await waitFor(() => {
      expect(screen.queryAllByRole("textbox").length).toBe(0);
    });
    expect(screen.getByText(READER_CONTENT)).toBeDefined();
    // Closing the docked chat hands the conversation back to the reader.
    await act(async () => {
      useInspectorTabsStore.setState({ minimized: true });
    });
    const composer = await screen.findByRole("textbox");
    if (!("editor" in composer) || !(composer.editor instanceof Editor)) {
      panic("Expected the reader overlay's mounted TipTap composer");
    }
    const editor = composer.editor;
    await waitFor(() => {
      expect(JSON.stringify(editor.getJSON())).toContain("Reader passage");
    });
  } finally {
    useInspectorTabsStore.setState(inspector, true);
    queryClient.clear();
  }
});

const PASSAGE = "The tenant pays the rent by the fifth day.";
const PASSAGE_PROMPT = `About this passage of section 2235:\n\n“${PASSAGE}”\n\n`;
const EXPLAIN_PROMPT = `Explain this passage of section 2235:\n\n“${PASSAGE}”`;
const TYPED_WORDS = "My own question";

const PASSAGE_TARGETS = {
  statute: {
    type: "statute",
    country: "CZE",
    documentType: null,
    eli: "/eli/cz/sb/2012/89",
    id: CIVIL_CODE.documentId,
    officialTitle: CIVIL_CODE.title,
    provisionByAnchorId: new Map(),
    title: CIVIL_CODE.title,
    versionValidFrom: null,
  },
  decision: {
    type: "decision",
    caseNumber: "7 Azs 172/2025",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "CZE",
    court: "Nejvyšší správní soud",
    decisionDate: null,
    decisionType: null,
    ecli: null,
    id: "decision-1",
    name: null,
    paragraphNumberByAnchorId: new Map(),
  },
} as const satisfies Record<
  ReaderAnnotationTarget["type"],
  ReaderAnnotationTarget
>;

const ASK_LABEL = messages.common.askInChat;
const EXPLAIN_LABEL = messages.readerAnswers.explain;

/** The selection bar's two chat buttons, where the reader mounts that bar:
 *  over its text, outside the composer. */
const PassageActions = ({ target }: { target: ReaderAnnotationTarget }) => {
  const passageChat = useReaderPassageChat();
  return (
    <>
      <button
        onClick={() =>
          passageChat.ask({
            locator: "Section 2235",
            prompt: PASSAGE_PROMPT,
            quote: PASSAGE,
            target,
          })
        }
        type="button"
      >
        {ASK_LABEL}
      </button>
      <button
        onClick={() => passageChat.explain({ prompt: EXPLAIN_PROMPT, target })}
        type="button"
      >
        {EXPLAIN_LABEL}
      </button>
    </>
  );
};

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

const shownComposer = async () => {
  const composer = await screen.findByRole("textbox");
  if (!("editor" in composer) || !(composer.editor instanceof Editor)) {
    panic("Expected the reader overlay's mounted TipTap composer");
  }
  return composer.editor;
};

const attachLease = async () => {
  fireEvent.click(
    screen.getByRole("button", { name: messages.chat.composerMenu.open }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.chat.attachFile }),
  );
  const picker =
    document.querySelector('body > input[type="file"][multiple]') ??
    panic("File picker missing");
  fireEvent.change(picker, {
    target: { files: [new File(["one"], "lease.txt", { type: "text/plain" })] },
  });
  await screen.findAllByText("lease.txt");
};

const setViewportWidth = async (width: number) => {
  await act(async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: width,
    });
    window.dispatchEvent(new Event("resize"));
  });
};

const occurrences = (text: string, part: string) => text.split(part).length - 1;

const PASSAGE_CASES = Object.values(PASSAGE_TARGETS).flatMap((target) =>
  [
    { holds: "words", hasWords: true, hasFile: false },
    { holds: "file", hasWords: false, hasFile: true },
    { holds: "words and file", hasWords: true, hasFile: true },
  ].flatMap((held) =>
    [1, 2].flatMap((presses) =>
      [
        { box: "floating", isPhone: false, isClosed: false },
        { box: "floating on a phone", isPhone: true, isClosed: false },
        { box: "closed", isPhone: false, isClosed: true },
      ].map((shown) => ({
        ...held,
        ...shown,
        presses,
        target,
        type: target.type,
      })),
    ),
  ),
);

test.each(PASSAGE_CASES)(
  "asking about a $type passage adds to the $holds in the box (pressed: $presses, box: $box)",
  async ({ hasFile, hasWords, isClosed, isPhone, presses, target, type }) => {
    const inspector = useInspectorTabsStore.getState();
    const width = window.innerWidth;
    const activeLegal = activeLegalFromReaderTarget(target);
    const actions = <PassageActions target={target} />;
    if (isPhone) {
      await setViewportWidth(390);
    }
    let queryClient = await mountReader(activeLegal, ["text"], actions);
    try {
      const editor = await shownComposer();
      if (hasFile) {
        await attachLease();
      }
      if (hasWords) {
        // The passage is asked about before the box has handed its latest
        // keystrokes to the stored draft.
        await act(async () => {
          editor.commands.insertContent(TYPED_WORDS);
        });
      }
      const threadKey = getChatThreadKey({
        scope: "global",
        threadId: ensureLegalDocumentChatThread({
          documentKey: activeLegalDocumentRef(activeLegal).key,
        }),
      });
      if (isClosed) {
        cleanup();
        queryClient.clear();
        const closed = render(<PassageActions target={target} />);
        for (let count = 0; count < presses; count += 1) {
          await press(ASK_LABEL);
        }
        closed.unmount();
      } else {
        for (let count = 0; count < presses; count += 1) {
          await press(ASK_LABEL);
        }
      }

      const draft =
        useChatDraftStore.getState().getDraft(threadKey) ??
        panic("The draft is gone");
      expect(draft.attachments.map((attachment) => attachment.type)).toEqual(
        hasFile ? ["file"] : [],
      );
      const words = chatDraftDocPlainText(draft.doc);
      expect(occurrences(words, PASSAGE)).toBe(presses);
      expect(words.startsWith(hasWords ? TYPED_WORDS : "")).toBe(true);
      expect(occurrences(words, TYPED_WORDS)).toBe(hasWords ? 1 : 0);
      if (type === "statute" && hasWords) {
        // The question is a paragraph of its own, so taking it out again
        // leaves the person's words as they were.
        expect(draft.doc.content?.at(0)).toEqual({
          type: "paragraph",
          content: [{ type: "text", text: TYPED_WORDS }],
        });
        expect(draft.doc.content).toHaveLength(1 + presses);
      }

      // The box the person sees next holds the same.
      if (isClosed) {
        queryClient = await mountReader(activeLegal, ["text"], actions);
      }
      await act(async () => {
        useInspectorTabsStore.setState({ minimized: true });
      });
      const shown = await shownComposer();
      await waitFor(() =>
        expect(chatDraftDocPlainText(shown.getJSON())).toBe(words),
      );
      expect(screen.queryAllByText("lease.txt").length > 0).toBe(hasFile);
    } finally {
      useInspectorTabsStore.setState(inspector, true);
      await setViewportWidth(width);
      queryClient.clear();
    }
  },
);

test("an empty box takes the passage as before: a law's question as prose, a decision as its chips", async () => {
  const inspector = useInspectorTabsStore.getState();
  try {
    for (const target of Object.values(PASSAGE_TARGETS)) {
      const queryClient = await mountReader(
        activeLegalFromReaderTarget(target),
        ["text"],
        <PassageActions target={target} />,
      );
      await shownComposer();
      await press(ASK_LABEL);
      const threadKey = getChatThreadKey({
        scope: "global",
        threadId: ensureLegalDocumentChatThread({
          documentKey: activeLegalDocumentRef(
            activeLegalFromReaderTarget(target),
          ).key,
        }),
      });
      const content = useChatDraftStore.getState().getDraft(threadKey)
        ?.doc.content;
      expect(content).toHaveLength(1);
      expect(content?.at(0)?.content?.map((node) => node.type)).toEqual(
        target.type === "statute"
          ? ["text", "hardBreak", "hardBreak", "text", "hardBreak", "hardBreak"]
          : ["pastedText", "text", "mention", "text"],
      );
      // A passage alone is nothing the person would lose.
      expect(hasTypedChatDraft()).toBe(false);
      cleanup();
      queryClient.clear();
    }
  } finally {
    useInspectorTabsStore.setState(inspector, true);
  }
});

test.each([
  { box: "on a phone", width: 390 },
  { box: "beside the docked chat", width: 1280 },
])(
  "Explain sends beside the words and the file in the box ($box)",
  async ({ width }) => {
    const inspector = useInspectorTabsStore.getState();
    const originalWidth = window.innerWidth;
    await setViewportWidth(width);
    const target = PASSAGE_TARGETS.statute;
    const queryClient = await mountReader(
      CIVIL_CODE,
      ["text"],
      <PassageActions target={target} />,
    );
    try {
      const editor = await shownComposer();
      await attachLease();
      await act(async () => {
        editor.commands.insertContent(TYPED_WORDS);
      });
      await press(EXPLAIN_LABEL);
      // The docked chat is not mounted here; the floating box sends once it
      // is the conversation's only one again.
      await act(async () => {
        useInspectorTabsStore.setState({ minimized: true });
      });
      await waitFor(() => expect(submittedTurns).toHaveLength(1));
      const sent = JSON.stringify(submittedTurns.at(0));
      expect(sent).toContain(PASSAGE);
      expect(sent).not.toContain(TYPED_WORDS);
      expect(sent).not.toContain("lease.txt");

      // The server refuses every turn here: the box still holds its own.
      await waitFor(() =>
        expect(
          queuedChatSendStatus({
            scope: "global",
            threadId: ensureLegalDocumentChatThread({
              documentKey: activeLegalDocumentRef(CIVIL_CODE).key,
            }),
          }),
        ).toBe("refused"),
      );
      await waitFor(async () =>
        expect((await shownComposer()).getText()).toBe(TYPED_WORDS),
      );
      expect(screen.queryAllByText("lease.txt").length > 0).toBe(true);
    } finally {
      useInspectorTabsStore.setState(inspector, true);
      await setViewportWidth(originalWidth);
      queryClient.clear();
    }
  },
);
