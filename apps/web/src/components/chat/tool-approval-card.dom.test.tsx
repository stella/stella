import {
  type ComponentProps,
  type ReactNode,
  useSyncExternalStore,
} from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { BROWSER_CONTROL_TOOL_NAME } from "@stll/api-contract/browser-control";
import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import type { ChatLocalRunApprovalAnswer } from "@stll/api-contract/chat-local-run-approval-answers";
import type { ChatLocalRunApprovalScope } from "@stll/api-contract/chat-local-run-approval-paths";
import type {
  ChatLocalRunRequest,
  ChatLocalRunToolNamedBy,
} from "@stll/api-contract/chat-local-run-request";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import { createShownQuestionAnswers } from "@/components/chat/chat-question-answers.test-fixtures";
import type { ToolApprovalGrant } from "@/components/chat/chat-ui-tools-types";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";

import type { ProposedDocxInput } from "./tool-approval-card.logic";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { default: czech } = await import("@/i18n/langs/cs.json");
const { installReadyTranslators } = await import("@/testing/i18n-catalog");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { ToolApprovalCard } = await import("./tool-approval-card");
const { shownCallInputsOf } = await import("@/features/chat/shown-call-inputs");
const { mcpConnectionsOptions } = await import("@/lib/knowledge/queries");
const { SIGNED_OUT_QUERY_OWNER } =
  await import("@/lib/account/auth-query-owner");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { askedLocalRunCall, awaitedLocalRunApproval } =
  await import("./local-run-request.logic");

/** What a card that waits is named by, where that is not on the page or says
 *  nothing: in every state these tests draw. */
const unnamed = new Set<string>();
const noteUnnamed = () => {
  for (const card of document.querySelectorAll("[data-awaits-reader]")) {
    const ids = card.getAttribute("aria-labelledby")?.split(" ") ?? [""];
    for (const id of ids) {
      const words = document.querySelector(`[id="${id}"]`);
      if (!(words?.textContent || words?.getAttribute("aria-label"))) {
        unnamed.add(`${id || "no name"}: ${card.textContent}`);
      }
    }
  }
};
const drawn = new MutationObserver(noteUnnamed);
drawn.observe(document.body, {
  attributes: true,
  childList: true,
  subtree: true,
});

afterEach(() => {
  noteUnnamed();
  const found = [...unnamed];
  unnamed.clear();
  cleanup();
  expect(found).toEqual([]);
  mock.restore();
});
afterAll(async () => {
  drawn.disconnect();
  await unregisterDomEnvironment();
});

const pendingWebSearch = {
  approval: { id: engineApprovalId("pending-tool-call"), needsApproval: true },
  arguments: JSON.stringify({ query: "court fees" }),
  id: "pending-tool-call",
  input: { query: "court fees" },
  name: "web_search",
  state: "approval-requested",
  type: "tool-call",
} as const;

const DELIVERED = async (): Promise<ChatAnswerDelivery> =>
  await Promise.resolve("sent");

type ChatApproval = ComponentProps<typeof ChatApprovalContext>["value"];

/**
 * The card's context over the page's answers: each answer the card gives is
 * `take`n, and is on its way until its server says what became of it.
 */
const AnsweringChat = ({
  answers,
  children,
  deliver = DELIVERED,
  take,
  value,
}: {
  answers: ReturnType<typeof createShownQuestionAnswers>;
  children: ReactNode;
  deliver?: () => Promise<ChatAnswerDelivery>;
  take: (how: string, id: string) => void;
  value?: Partial<ChatApproval>;
}) => {
  const answer = (how: string) => async (id: string) => {
    take(how, id);
    await answers.send({
      attempt: "first",
      content: how,
      deliver,
      questionId: id,
      given: { type: "approval" },
    });
  };
  return (
    <ChatApprovalContext
      value={{
        ...testChatApprovalContextValue,
        questionAnswers: useSyncExternalStore(answers.subscribe, answers.read),
        handleAllowInConversation: answer("conversation"),
        handleAlwaysAllow: answer("always"),
        handleApprove: answer("once"),
        handleApproveForRun: answer("run"),
        handleDeny: answer("deny"),
        ...value,
      }}
    >
      {children}
    </ChatApprovalContext>
  );
};

const renderPendingCard = (
  confirmStoredApprovalGrant: () => Promise<boolean>,
  {
    approvalIdsAwaitedAtOpen = new Set<string>(),
    blockedApprovalTools,
    deliver,
  }: {
    approvalIdsAwaitedAtOpen?: ReadonlySet<string>;
    blockedApprovalTools?: ReadonlySet<"web_search">;
    deliver?: () => Promise<ChatAnswerDelivery>;
  } = {},
) => {
  const approved: string[] = [];
  const denied: string[] = [];
  const answers = createShownQuestionAnswers();
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnsweringChat
          answers={answers}
          take={(how, id) => {
            (how === "deny" ? denied : approved).push(id);
          }}
          value={{
            approvalIdsAwaitedAtOpen,
            conversationApprovedTools: new Set(["web_search"]),
            confirmStoredApprovalGrant,
            blockedApprovalTools,
          }}
          {...(deliver === undefined ? {} : { deliver })}
        >
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive={false}
            part={pendingWebSearch}
            asked={null}
          />
        </AnsweringChat>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { approved, denied, queryClient, view };
};

test("a cached grant the API no longer holds does not answer a new card", async () => {
  const { approved, queryClient } = renderPendingCard(
    async () => await Promise.resolve(false),
  );

  // Let the confirmation settle; the card must still be asking.
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  });
  expect(approved).toEqual([]);
  queryClient.clear();
});

test("a grant the API confirms answers the card", async () => {
  const { approved, queryClient } = renderPendingCard(
    async () => await Promise.resolve(true),
  );

  await act(async () => {
    await waitFor(() => {
      expect(approved).toEqual(["approval_pending-tool-call"]);
    });
  });
  queryClient.clear();
});

test("a card already waiting when the thread opened waits for the user, whatever grant covers it", async () => {
  const confirmations: string[] = [];
  const { approved, queryClient, view } = renderPendingCard(
    async () => {
      confirmations.push("asked");
      return await Promise.resolve(true);
    },
    { approvalIdsAwaitedAtOpen: new Set(["approval_pending-tool-call"]) },
  );

  // An automatic answer starts with the grant confirmation, which the card
  // asks for as soon as it renders; the reopened card must not even ask, so
  // no tool runs without the user.
  await act(async () => {
    await Promise.resolve();
  });
  expect(confirmations).toEqual([]);
  expect(approved).toEqual([]);

  // The user's own click still answers it.
  act(() => {
    view
      .getByRole("button", { name: messages.chat.approval.allowOnce })
      .click();
  });
  await waitFor(() => {
    expect(approved).toEqual(["approval_pending-tool-call"]);
  });
  queryClient.clear();
});

test("a browser card that asked before the ceiling was read answers itself once it is", async () => {
  const approved: string[] = [];
  const answers = createShownQuestionAnswers();
  const queryClient = new QueryClient();
  const listeners = new Set<() => void>();
  let level: DesktopRunnerApprovalMode = "ask";
  const input = { action: "open", url: "https://example.com/" } as const;
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnsweringChat
          answers={answers}
          take={(_how, id) => {
            approved.push(id);
          }}
          value={{
            browserGate: {
              threadId: "thread-ceiling",
              levelFor: () => level,
              subscribe: (onChange) => {
                listeners.add(onChange);
                return () => {
                  listeners.delete(onChange);
                };
              },
            },
          }}
        >
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive={false}
            part={{
              approval: {
                id: engineApprovalId("browser-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "browser-call",
              input,
              name: BROWSER_CONTROL_TOOL_NAME,
              state: "approval-requested",
              type: "tool-call",
            }}
            asked={null}
          />
        </AnsweringChat>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(approved).toEqual([]);

  await act(async () => {
    level = "full_auto";
    for (const onChange of listeners) {
      onChange();
    }
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(approved).toEqual(["approval_browser-call"]);
  });
  queryClient.clear();
});

/** The card the chat keeps in view for a reader who follows. */
const waitingCard = (view: ReturnType<typeof render>) =>
  view.container.querySelector<HTMLElement>("[data-awaits-reader]");

test("a card that waits on the member is marked as what the chat shows", async () => {
  const { queryClient, view } = renderPendingCard(
    async () => await Promise.resolve(true),
    {
      approvalIdsAwaitedAtOpen: new Set(["approval_pending-tool-call"]),
    },
  );
  await act(async () => {
    await Promise.resolve();
  });

  const allow = view.getByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  const card = waitingCard(view);
  expect(card?.contains(allow)).toBe(true);
  expect(card?.dataset["awaitsReader"]).toBe("approval_pending-tool-call");
  queryClient.clear();
});

test("a card answered on its own is never what the chat shows", async () => {
  const { approved, queryClient, view } = renderPendingCard(
    async () => await Promise.resolve(true),
  );
  expect(waitingCard(view)).toBeNull();

  await act(async () => {
    await waitFor(() => {
      expect(approved).toEqual(["approval_pending-tool-call"]);
    });
  });
  expect(waitingCard(view)).toBeNull();
  queryClient.clear();
});

test("a blocked card waiting when the thread opened is still denied, so it never strands its batch", async () => {
  const { approved, denied, queryClient } = renderPendingCard(
    async () => await Promise.resolve(true),
    {
      approvalIdsAwaitedAtOpen: new Set(["approval_pending-tool-call"]),
      blockedApprovalTools: new Set(["web_search"]),
    },
  );

  await waitFor(() => {
    expect(denied).toEqual(["approval_pending-tool-call"]);
  });
  expect(approved).toEqual([]);
  queryClient.clear();
});

test("a coding agent's web search asks with its query on the card", () => {
  const queryClient = new QueryClient();
  const input = { query: "notice period for residential leases" };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive
            asked={null}
            part={{
              approval: { id: "harness-search-approval", needsApproval: true },
              arguments: JSON.stringify(input),
              id: "harness-search-call",
              input,
              name: "harness_web_search",
              state: "approval-requested",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(view.getByText("notice period for residential leases")).toBeDefined();
  queryClient.clear();
});

test("a denied approval restored as an SDK error shows only its denial status", () => {
  const queryClient = new QueryClient();
  const input = { name: "Mutual NDA", positions: [] };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser={false}
            isTurnActive={false}
            asked={null}
            part={{
              approval: {
                approved: false,
                id: engineApprovalId("denied-tool-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "denied-tool-call",
              input,
              name: "save_playbook",
              output: { error: "Tool execution denied by user" },
              state: "error",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(
    view.getByRole("img", { name: messages.chat.approval.denied }),
  ).toBeDefined();
  expect(
    view.container.querySelectorAll("svg.lucide-x"),
    JSON.stringify({ oracle: "chat.render.cards-match-stored" }),
  ).toHaveLength(1);
  expect(view.queryByText(messages.chat.toolCall.failed)).toBeNull();
  expect(view.queryByText("Tool execution denied by user")).toBeNull();
  queryClient.clear();
});

test("an approved call its turn ended before it started shows as stopped, as its step card does", () => {
  const queryClient = new QueryClient();
  const input = { query: "court fees" };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser={false}
            isTurnActive={false}
            asked={null}
            part={{
              approval: {
                approved: true,
                id: engineApprovalId("unstarted-tool-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "unstarted-tool-call",
              input,
              name: "web_search",
              output: endedApprovedCallOutput("not-started"),
              state: "error",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(
    view.getByRole("img", { name: messages.chat.toolCall.notStarted }),
  ).toBeDefined();
  expect(view.container.querySelectorAll("svg.lucide-x")).toHaveLength(0);
  queryClient.clear();
});

const renderDocxEditApproval = (
  locale: "en" | "cs",
  input: ProposedDocxInput,
) => {
  const catalog = locale === "cs" ? czech : messages;
  installReadyTranslators(locale, catalog);
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale={locale} messages={catalog} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive={false}
            asked={null}
            part={{
              approval: {
                id: engineApprovalId("pending-docx-edit-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "pending-docx-edit-call",
              input,
              name: "suggest_changes",
              state: "approval-requested",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { queryClient, view };
};

test("a Word suggestion asks for the same author name as Profile", async () => {
  const queryClient = new QueryClient();
  const input: ProposedDocxInput = {
    documentVersion: "v1",
    operations: [
      { type: "replaceBlock", blockId: "707C9911", text: "Updated text." },
    ],
  };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser={false}
            isTurnActive={false}
            asked={null}
            part={{
              arguments: JSON.stringify(input),
              approval: {
                approved: true,
                id: engineApprovalId("word-author"),
                needsApproval: true,
              },
              id: "word-author",
              input,
              name: "suggest_changes",
              state: "complete",
              type: "tool-call",
              output: {
                success: false,
                code: "author_name_required",
                message: "Author required",
                retryable: true,
              },
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(view.getByText(messages.chat.enterAuthorName)).toBeDefined();
  await act(async () =>
    view
      .getByRole("button", {
        name: messages.chat.tool.suggestChangesSetNameAction,
      })
      .click(),
  );
  const field = await view.findByRole("textbox", {
    name: messages.settings.account.nameInWord,
  });
  expect(field.getAttribute("maxlength")).toBe("120");
  expect(
    view.getByText(messages.settings.account.preferredNameDescription),
  ).toBeDefined();
  queryClient.clear();
});

test("a document edit approval is worded in the reader's language", () => {
  const { queryClient, view } = renderDocxEditApproval("cs", {
    documentVersion: "v1",
    operations: [
      { type: "replaceBlock", blockId: "707C9911", text: "Nové znění." },
      { type: "deleteBlock", blockId: "707C9911" },
    ],
  });

  const text = view.container.textContent;
  expect(text).toContain("Přeformulovat odstavec");
  expect(text).toContain("Smazat odstavec");
  expect(text).toContain("Nové znění.");
  expect(text).not.toContain("Rewrite");
  queryClient.clear();
  installReadyTranslators("en", messages);
});

test("a document edit approval says what changes, never a block id", () => {
  const blockId = "707C9911";
  const input = {
    documentVersion: "v1",
    operations: [
      {
        type: "replaceBlock",
        blockId,
        text: "Either party may terminate on 60 days' notice.",
      },
      {
        type: "replaceRange",
        range: {
          type: "textRange",
          story: "main",
          blockId,
          startOffset: 31,
          endOffset: 40,
          selectedTextHash: "h2ny5yc",
        },
        replace: "60 days'",
      },
    ],
  };
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive={false}
            asked={null}
            part={{
              approval: {
                id: engineApprovalId("pending-docx-edit-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "pending-docx-edit-call",
              input,
              name: "suggest_changes",
              state: "approval-requested",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );

  const text = view.container.textContent;
  expect(text).toContain("Rewrite a paragraph");
  expect(text).toContain("Either party may terminate on 60 days' notice.");
  expect(text).toContain("Replace the selected text with “60 days'”");
  expect(text).not.toContain(blockId);
  queryClient.clear();
});

test("a coding agent's step names what it acts on before it is allowed", () => {
  const queryClient = new QueryClient();
  const input = {
    tool: "Read",
    detail: { kind: "read", path: "../shared/client-notes.md" },
  };
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive
            asked={null}
            part={{
              approval: { id: "native-approval", needsApproval: true },
              arguments: JSON.stringify(input),
              id: "native-tool-call",
              input,
              name: "harness_native_tool",
              state: "approval-requested",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(view.getByText("../shared/client-notes.md")).toBeDefined();
  queryClient.clear();
});

test("every kind of tool's card lists all the files its action touches, the first of them at once", async () => {
  const long = `/elsewhere/${"deep/".repeat(60)}a.md`;
  const paths = [
    long,
    "docs/a.md",
    "archive/a.md",
    ...Array.from({ length: 57 }, (_, index) => `files/${String(index)}.md`),
  ];
  const scope = {
    type: "known" as const,
    paths,
    command: null,
    fields: [],
    grants: [],
    lasting: null,
  };
  for (const { input, name } of [
    { name: "harness_native_tool", input: {} },
    {
      name: "file_change",
      input: { changes: [{ path: "docs/a.md", kind: "update" }] },
    },
    { name: "mcp__files__change", input: { paths: ["docs/a.md"] } },
    { name: "web_search", input: { query: "court fees" } },
    { name: "request_permissions", input: { network: { enabled: true } } },
  ] as const) {
    const step = {
      ...pendingWebSearch,
      approval: undefined,
      id: "paths-call",
    };
    const request: ChatLocalRunRequest = {
      requestId: "00000000-0000-7000-8000-0000000000a1",
      toolCallId: "paths-call",
      status: "pending",
      ask: {
        kind: "approval",
        message: "Changes files",
        reason: null,
        toolName: name,
        toolNamedBy: "harness",
        input,
        scope,
        approvalKind: null,
        decisions: ["approve", "deny"],
      },
    };
    const part = awaitedLocalRunApproval(step, request, true);
    if (part === null) {
      throw new Error(`${name} asks nothing`);
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { enabled: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ChatApprovalContext value={testChatApprovalContextValue}>
            <ToolApprovalCard
              isAwaitingUser
              isTurnActive
              asked={askedLocalRunCall(step, request).asked}
              part={part}
            />
          </ChatApprovalContext>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const listed = () =>
      view
        .getByRole("list", { name: "Files and folders" })
        .textContent.split(".md")
        .slice(0, -1)
        .map((path) => `${path}.md`);
    expect(listed()).toEqual(paths.slice(0, 10));
    await act(async () => {
      view.getByRole("button", { name: "and 50 more files" }).click();
      await Promise.resolve();
    });
    expect(listed()).toEqual(paths);
    cleanup();
    queryClient.clear();
  }
});

type RunAsk = {
  requestId?: string;
  scope?: ChatLocalRunApprovalScope;
  command?: string;
  tool?: { name: string; input: unknown };
  decisions?: ChatLocalRunApprovalAnswer[];
  toolNamedBy?: ChatLocalRunToolNamedBy;
  /** The tools the member always allows. */
  allowed?: ToolApprovalGrant[];
  /** The harness's own reason. */
  reason?: string;
  deliver?: () => Promise<ChatAnswerDelivery>;
  /** The matter the chat is in, and its name if the member's list has it. */
  matter?: { id: string; name: string | null };
};

/** The card of a step a run asks about, its next request, and its answers. */
const renderRunAsk = (first: RunAsk) => {
  const answered: string[] = [];
  const answers = createShownQuestionAnswers();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  const { threadRef } = testChatApprovalContextValue;
  const { matter } = first;
  if (matter !== undefined && matter.name !== null) {
    queryClient.setQueryData(
      [
        ...workspacesNavigationOptions({
          organizationId: testChatApprovalContextValue.activeOrganizationId,
          userId: SIGNED_OUT_QUERY_OWNER,
        }).queryKey,
      ],
      { workspaces: [{ color: null, id: matter.id, name: matter.name }] },
    );
  }
  const card = ({
    requestId = "00000000-0000-7000-8000-0000000000a2",
    scope = {
      type: "known",
      paths: [],
      command: null,
      fields: [],
      grants: [],
      lasting: null,
    },
    command = "ls",
    tool = { name: "command_execution", input: { command } },
    decisions = ["approve", "approve_for_session", "deny"],
    toolNamedBy = "harness",
    allowed = [],
    reason = null,
  }: Omit<RunAsk, "reason"> & { reason?: string | null }) => {
    const step = {
      ...pendingWebSearch,
      approval: undefined,
      id: "scope-call",
    };
    const request: ChatLocalRunRequest = {
      requestId,
      toolCallId: "scope-call",
      status: "pending",
      ask: {
        kind: "approval",
        message: command,
        reason,
        toolName: tool.name,
        toolNamedBy,
        input: tool.input,
        scope,
        approvalKind: "command",
        decisions,
      },
    };
    const part = awaitedLocalRunApproval(step, request, true);
    if (part === null) {
      throw new Error("The run asks nothing");
    }
    return (
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AnsweringChat
            answers={answers}
            take={(how, id) => {
              answered.push(`${how} ${id}`);
            }}
            value={{
              ...(matter === undefined
                ? {}
                : {
                    threadRef: {
                      scope: "workspace",
                      threadId: threadRef.threadId,
                      workspaceId: matter.id,
                    },
                  }),
              alwaysApprovedTools: new Set(allowed),
              confirmStoredApprovalGrant: async () =>
                await Promise.resolve(true),
            }}
            {...(first.deliver === undefined ? {} : { deliver: first.deliver })}
          >
            <ToolApprovalCard
              asked={askedLocalRunCall(step, request).asked}
              isAwaitingUser
              isTurnActive
              part={part}
            />
          </AnsweringChat>
        </IntlProvider>
      </QueryClientProvider>
    );
  };
  const view = render(card(first));
  return {
    answered,
    askAgain: (next: RunAsk) => {
      view.rerender(card(next));
    },
    view,
  };
};
const renderScope = (
  scope: ChatLocalRunApprovalScope,
  command: string,
  tool?: RunAsk["tool"],
) =>
  renderRunAsk({ scope, command, ...(tool === undefined ? {} : { tool }) })
    .view;

const ANSWER_NAMES = {
  approve: messages.chat.approval.allowOnce,
  approve_for_session: messages.chat.approval.allowInConversation,
  deny: messages.chat.approval.deny,
} as const satisfies Record<ChatLocalRunApprovalAnswer, string>;

test("a run's card offers the answers the run takes, and always a denial", async () => {
  const command = { name: "command_execution", input: { command: "ls" } };
  const once = { name: "suggest_changes", input: {} };
  for (const { tool, decisions, offered } of [
    {
      tool: command,
      decisions: ["approve", "approve_for_session", "deny"],
      offered: ["approve", "approve_for_session", "deny"],
    },
    {
      tool: command,
      decisions: ["approve_for_session"],
      offered: ["approve_for_session", "deny"],
    },
    { tool: command, decisions: [], offered: ["deny"] },
    {
      tool: once,
      decisions: ["approve", "approve_for_session"],
      offered: ["approve", "deny"],
    },
  ] as const) {
    const { answered, view } = renderRunAsk({
      tool,
      decisions: [...decisions],
    });
    expect(
      view
        .getAllByRole("button")
        .map(({ textContent }) => textContent)
        .filter((name) => Object.values(ANSWER_NAMES).includes(name)),
    ).toEqual(
      // The denial stands first and the main answer last, as in every bar.
      offered.toReversed().map((answer) => ANSWER_NAMES[answer]),
    );
    await act(async () => {
      view.getByRole("button", { name: ANSWER_NAMES[offered[0]] }).click();
      await Promise.resolve();
    });
    const sent = { approve: "once", approve_for_session: "run", deny: "deny" };
    expect(answered).toEqual([
      `${sent[offered[0]]} 00000000-0000-7000-8000-0000000000a2`,
    ]);
    cleanup();
  }
});

test("a run's card stores an approval of a tool its harness names", async () => {
  const tool = { name: "web_search", input: { query: "court fees" } };
  const { answered, view } = renderRunAsk({ requestId: "first", tool });
  await act(async () => {
    view
      .getByRole("button", { name: messages.chat.approval.alwaysAllow })
      .click();
    await Promise.resolve();
  });
  expect(answered).toEqual(["always first"]);
});

test("a tool only the agent names is neither stored nor answered by what is", async () => {
  const tool = { name: "web_search", input: { query: "court fees" } };
  for (const { toolNamedBy, answers } of [
    { toolNamedBy: "harness", answers: ["once first"] },
    { toolNamedBy: "agent", answers: [] },
  ] as const) {
    const { answered, view } = renderRunAsk({
      requestId: "first",
      tool,
      toolNamedBy,
      allowed: ["web_search"],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(answered).toEqual([...answers]);
    if (toolNamedBy === "agent") {
      expect(
        view.queryByRole("button", {
          name: messages.chat.approval.alwaysAllow,
        }),
      ).toBeNull();
      expect(
        view.getByRole("button", { name: ANSWER_NAMES.approve }),
      ).toBeTruthy();
    }
    cleanup();
  }
});

test("says that the agent decides what it remembers, under its own name for it", () => {
  const scope = {
    type: "known" as const,
    paths: [],
    command: "ls",
    fields: [],
    grants: [],
    lasting: { option: "Always, in every folder" },
  };
  const { approvalAgentRemembers } = messages.chat.localRun;
  const lasting = renderRunAsk({ scope }).view;
  expect(lasting.getByText(approvalAgentRemembers)).toBeTruthy();
  expect(lasting.getByText("Always, in every folder")).toBeTruthy();
  cleanup();
  const once = renderRunAsk({ scope, decisions: ["approve"] }).view;
  expect(once.queryByText(approvalAgentRemembers)).toBeNull();
});

test("a memory's card names its text, kind, place and what it replaces", () => {
  const content = "Prefers short memos.\nWith a conclusion first.";
  const replaces = "00000000-0000-4000-8000-0000000000b1";
  const { kinds } = messages.memory;
  const { noMatter, onlyYou } = messages.chat.approval.memory;
  const own = renderRunAsk({
    tool: { name: "remember", input: { content } },
  }).view;
  expect(own.container.textContent).toContain(content);
  expect(own.getByText(kinds.preference)).toBeTruthy();
  expect(own.getByText(onlyYou)).toBeTruthy();
  expect(own.queryByText(messages.chat.approval.memory.replaces)).toBeNull();
  cleanup();
  const tool = {
    name: "remember",
    input: { content, kind: "decision", scope: "matter", replaces },
  };
  const id = "00000000-0000-4000-8000-0000000000a1";
  const matters = renderRunAsk({
    matter: { id, name: "Lease review" },
    tool,
  }).view;
  expect(matters.getByText(kinds.decision)).toBeTruthy();
  expect(matters.getByText("Lease review")).toBeTruthy();
  expect(matters.queryByText(messages.common.matter)).toBeNull();
  expect(
    matters.getByText(messages.chat.approval.memory.replaces),
  ).toBeTruthy();
  expect(matters.getByText(replaces)).toBeTruthy();
  cleanup();
  const unread = renderRunAsk({ matter: { id, name: null }, tool }).view;
  expect(unread.getByText(messages.common.matter)).toBeTruthy();
  cleanup();
  const matterless = renderRunAsk({ tool }).view;
  expect(matterless.getByText(noMatter)).toBeTruthy();
  expect(matterless.queryByText(messages.common.matter)).toBeNull();
});

test("a memory's card offers no answer that outlasts the one call", () => {
  const { view } = renderRunAsk({
    tool: { name: "remember", input: { content: "Prefers short memos." } },
  });
  const offered = view
    .getAllByRole("button")
    .map((button) => button.textContent);
  expect(offered).toContain(messages.chat.approval.allowOnce);
  expect(offered).not.toContain(messages.chat.approval.alwaysAllow);
  expect(offered).not.toContain(messages.chat.approval.allowInConversation);
});

test("a memory's card shows arguments it does not know as they came", () => {
  const { view } = renderRunAsk({
    tool: {
      name: "remember",
      input: { content: "Prefers short memos.", audience: "everyone" },
    },
  });
  expect(view.getByText("everyone")).toBeTruthy();
  expect(view.getByText("Prefers short memos.")).toBeTruthy();
});

test("an answer that did not go out leaves the card asking", async () => {
  const deliveries: ChatAnswerDelivery[] = ["not_sent", "sent"];
  const { answered, view } = renderRunAsk({
    requestId: "first",
    deliver: async () => await Promise.resolve(deliveries.shift() ?? "sent"),
  });
  const allow = async () => {
    await act(async () => {
      view.getByRole("button", { name: ANSWER_NAMES.approve }).click();
      await Promise.resolve();
    });
  };
  await allow();
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: ANSWER_NAMES.approve }),
    ).toBeDefined();
  });
  await allow();
  expect(answered).toEqual(["once first", "once first"]);
  expect(view.queryByRole("button", { name: ANSWER_NAMES.approve })).toBeNull();
});

test("a card whose own answer did not go out asks, and answers itself no more", async () => {
  const { approved, queryClient, view } = renderPendingCard(
    async () => await Promise.resolve(true),
    { deliver: async () => await Promise.resolve("not_sent") },
  );
  await waitFor(() => {
    expect(approved).toEqual(["approval_pending-tool-call"]);
    expect(
      view.getByRole("button", { name: ANSWER_NAMES.approve }),
    ).toBeDefined();
  });
  expect(approved).toEqual(["approval_pending-tool-call"]);
  queryClient.clear();
});

test("a blocked card whose denial did not go out offers a denial only", async () => {
  const { denied, queryClient, view } = renderPendingCard(
    async () => await Promise.resolve(true),
    {
      blockedApprovalTools: new Set(["web_search"]),
      deliver: async () => await Promise.resolve("not_sent"),
    },
  );
  await waitFor(() => {
    expect(view.getByRole("button", { name: ANSWER_NAMES.deny })).toBeDefined();
  });
  expect(view.queryByRole("button", { name: ANSWER_NAMES.approve })).toBeNull();
  expect(denied).toEqual(["approval_pending-tool-call"]);
  queryClient.clear();
});

test("the question of a connected tool names the tool and its connector", () => {
  const { view } = renderRunAsk({
    tool: { name: "mcp__files__delete_file", input: { path: "a.md" } },
  });
  expect(
    view.getByText(
      messages.chat.approval.externalMcpToolQuestion
        .replace("{tool}", "delete_file")
        .replace("{provider}", "Files"),
    ),
  ).toBeDefined();
});

test("a run's card says why its harness asks", () => {
  const { view } = renderRunAsk({ reason: "It writes outside the folder" });
  expect(view.getByText("It writes outside the folder")).toBeDefined();
});

test("a call that asks again can be answered again", async () => {
  const { answered, askAgain, view } = renderRunAsk({ requestId: "first" });
  const allow = async () => {
    await act(async () => {
      view.getByRole("button", { name: ANSWER_NAMES.approve }).click();
      await Promise.resolve();
    });
  };
  await allow();
  expect(view.queryByRole("button", { name: ANSWER_NAMES.approve })).toBeNull();
  askAgain({ requestId: "second" });
  await allow();
  expect(answered).toEqual(["once first", "once second"]);
});

test("a shortened command says so and opens whole", async () => {
  const command = "cat > a.md <<'EOF'\nfirst  line\nEOF\nrm b.md";
  const view = renderScope(
    {
      type: "known",
      paths: [],
      command,
      fields: [],
      grants: [],
      lasting: null,
    },
    command,
  );
  expect(
    view.getByText("Only the start of the command is shown."),
  ).toBeDefined();
  expect(view.queryByLabelText("Full command")).toBeNull();
  await act(async () => {
    view.getByRole("button", { name: "Show full command" }).click();
    await Promise.resolve();
  });
  expect(view.getByLabelText("Full command").textContent).toBe(command);
});

test("a short command keeps its spaces, its hidden characters spelled out", () => {
  const command = "rm  'a  b\\u{a0}.md'";
  const view = renderScope(
    {
      type: "known",
      paths: [],
      command,
      fields: [],
      grants: [],
      lasting: null,
    },
    "rm  'a  b\u00A0.md'",
  );
  const line = view.getByText(
    (_, element) => element?.textContent === command,
    {
      selector: "p",
    },
  );
  expect(line.className).toContain("whitespace-pre-wrap");
});

test("a change says what it does to each file and opens its contents", async () => {
  const view = renderScope(
    {
      type: "known",
      paths: ["old.md", "long.md"],
      command: null,
      fields: [
        {
          type: "change",
          kind: "delete",
          path: "old.md",
          movedTo: null,
          content: "",
          hiddenLines: 0,
        },
        {
          type: "change",
          kind: "add",
          path: "long.md",
          movedTo: null,
          content: "+first line",
          hiddenLines: 12,
        },
      ],
      grants: [],
      lasting: null,
    },
    "ls",
    { name: "file_change", input: { changes: [] } },
  );
  expect(view.getAllByText("old.md")).toHaveLength(1);
  expect(view.getByText(messages.common.deleteFile)).toBeTruthy();
  expect(view.getByText(messages.chat.localRun.approvalChangeAdd)).toBeTruthy();
  expect(view.getByText("12 lines are not shown.")).toBeTruthy();
  expect(view.queryByText("+first line")).toBeNull();
  await act(async () => {
    view
      .getByRole("button", { name: messages.chat.localRun.approvalContentShow })
      .click();
    await Promise.resolve();
  });
  expect(view.getByText("+first line")).toBeTruthy();
});

test("a tool with no display of its own shows what it was given", () => {
  const view = renderScope(
    {
      type: "known",
      paths: [],
      command: null,
      fields: [
        {
          type: "value",
          name: "host",
          value: "files.example.com",
          hiddenLines: 0,
        },
      ],
      grants: [],
      lasting: null,
    },
    "",
    { name: "harness_native_tool", input: { tool: "SandboxNetworkAccess" } },
  );
  expect(view.getByText("Host")).toBeDefined();
  expect(view.getByText("files.example.com")).toBeDefined();
});

test("a stella tool a run asks about shows every argument whole", () => {
  const text = `${"long ".repeat(80)}end`;
  const view = renderScope(
    {
      type: "known",
      paths: [],
      command: null,
      fields: [],
      grants: [],
      lasting: null,
    },
    "",
    { name: "add_comment", input: { text } },
  );
  expect(
    view.getByText((_, element) => element?.textContent === text, {
      selector: "span",
    }),
  ).toBeDefined();
});

test("a run's call shows its arguments whatever their shape", () => {
  const view = renderRunAsk({
    tool: { name: "suggest_changes", input: { operations: "all of them" } },
  }).view;
  expect(view.getByText("all of them")).toBeDefined();
});

test("a command shown whole offers nothing more", () => {
  const view = renderScope(
    {
      type: "known",
      paths: [],
      command: "ls",
      fields: [],
      grants: [],
      lasting: null,
    },
    "ls",
  );
  expect(view.queryByRole("button", { name: "Show full command" })).toBeNull();
});

test("what an answer allows beyond the action is listed under that answer", () => {
  const view = renderScope(
    {
      type: "known",
      paths: ["a  b.md"],
      command: "ls",
      fields: [],
      grants: [
        { type: "folder", by: "approve", name: "/elsewhere" },
        { type: "rule", by: "approve_for_session", name: "Bash(git push:*)" },
        { type: "tool", by: "approve_for_session", name: "WebSearch" },
      ],
      lasting: null,
    },
    "ls",
  );
  expect(
    view.getByRole("list", { name: "Allowing this also allows:" }).textContent,
  ).toBe("Everything in the folder/elsewhere");
  expect(
    view.getByRole("list", {
      name: "Allowing this in the chat also allows, without asking again:",
    }).textContent,
  ).toBe(
    "Every action matching the ruleBash(git push:*)Every use of the toolWebSearch",
  );
  const [path] = view
    .getByRole("list", { name: "Files and folders" })
    .querySelectorAll("li");
  expect(path?.textContent).toBe("a  b.md");
  expect(path?.className).toContain("whitespace-pre-wrap");
});

test("an approval that does not say what it touches states that", () => {
  const view = renderScope({ type: "unknown" }, "ls");
  expect(
    view.getByText(
      "It is not known which files this touches or what else it allows.",
    ),
  ).toBeDefined();
});

const MEMBER = {
  activeOrganizationId: testChatApprovalContextValue.activeOrganizationId,
  email: "clerk@harbourline.example",
  id: "member",
  image: null,
  name: undefined,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** A connected service's card whose arguments the conversation shows as the
 *  model wrote them. */
const renderServiceCard = (
  toolCallId: string,
  /** `null` for a call that came without arguments. */
  query: string | null = "Tomáš Vrbický",
  /** What the member's connection allows, once they always allowed the tool. */
  alwaysAllowed?: "allow_writes" | "ask_before_writing",
) => {
  const approved: string[] = [];
  let confirmations = 0;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const read = Promise.withResolvers<unknown>();
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (request: Parameters<typeof fetch>[0]) => {
        const url = request instanceof Request ? request.url : String(request);
        if (alwaysAllowed !== undefined && url.endsWith("/mcp/connections")) {
          return Response.json({
            connections: [
              {
                connectorSlug: "registry",
                enabled: true,
                readOnlyExposedToolNames: [],
                writePolicy: alwaysAllowed,
              },
            ],
          });
        }
        // Nothing else the card reads is answered.
        return url.includes("/waiting-calls/")
          ? Response.json(await read.promise)
          : await Promise.withResolvers<never>().promise;
      },
      { preconnect: () => undefined },
    ),
  );
  const written =
    query === null
      ? { arguments: "" }
      : { arguments: JSON.stringify({ query }), input: { query } };
  const view = render(
    <AuthenticatedUserProvider user={MEMBER}>
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AnsweringChat
            answers={createShownQuestionAnswers()}
            take={(how) => {
              approved.push(how);
            }}
            value={
              alwaysAllowed === undefined
                ? {}
                : {
                    alwaysApprovedTools: new Set(["mcp__registry__search"]),
                    confirmStoredApprovalGrant: async () => {
                      confirmations += 1;
                      return await Promise.resolve(true);
                    },
                  }
            }
          >
            <ToolApprovalCard
              isAwaitingUser
              isTurnActive={false}
              part={{
                approval: {
                  id: engineApprovalId(toolCallId),
                  needsApproval: true,
                },
                ...written,
                id: toolCallId,
                name: "mcp__registry__search",
                state: "approval-requested",
                type: "tool-call",
              }}
              asked={null}
            />
          </AnsweringChat>
        </IntlProvider>
      </QueryClientProvider>
    </AuthenticatedUserProvider>,
  );
  const allow = () =>
    view.getByRole("button", { name: messages.chat.approval.allowOnce });
  const openDetails = () => {
    act(() => {
      view.getByRole("button", { name: messages.common.showDetails }).click();
    });
  };
  /** The calls an answer that allows or denies this one names as shown. */
  const namedAsShown = (allowed: boolean) =>
    shownCallInputsOf(testChatApprovalContextValue.threadRef.threadId, {
      parts: [
        {
          approval: {
            approved: allowed,
            id: engineApprovalId(toolCallId),
            needsApproval: true,
          },
          arguments: written.arguments,
          id: toolCallId,
          name: "mcp__registry__search",
          state: "approval-responded",
          type: "tool-call",
        },
      ],
    });
  return {
    allow,
    approved,
    confirmations: () => confirmations,
    namedAsShown,
    openDetails,
    queryClient,
    read,
    view,
  };
};

test("a connected service's call can be allowed once the card shows what it sends", async () => {
  const {
    allow,
    approved,
    namedAsShown,
    openDetails,
    queryClient,
    read,
    view,
  } = renderServiceCard("call-kept");
  expect(isDisabledControl(allow())).toBe(true);
  expect(namedAsShown(true)).toEqual([]);
  expect(view.queryByText("Tomáš Vrbický")).toBeNull();

  read.resolve({
    type: "kept",
    input: { query: "[PERSON_1]" },
    placeholders: "some",
  });
  await waitFor(() => {
    expect(isDisabledControl(allow())).toBe(false);
  });
  expect(
    view.getByText(
      messages.chat.approval.externalMcpPlaceholders.replace(
        "{placeholder}",
        "[PERSON_1]",
      ),
    ),
  ).toBeDefined();
  openDetails();
  expect(view.getByText("[PERSON_1]")).toBeDefined();
  expect(view.queryByText("Tomáš Vrbický")).toBeNull();
  act(() => {
    allow().click();
  });
  expect(approved).toEqual(["once"]);
  expect(namedAsShown(true)).toEqual(["call-kept"]);
  expect(namedAsShown(false)).toEqual([]);
  queryClient.clear();
});

test("a connected service's call is denied where what it sends cannot be read", async () => {
  const { allow, approved, queryClient, read, view } =
    renderServiceCard("call-unreadable");
  read.reject(new TypeError("Failed to fetch"));
  await waitFor(() => {
    expect(view.queryAllByRole("alert").length).toBe(1);
  });
  expect(isDisabledControl(allow())).toBe(true);
  act(() => {
    view.getByRole("button", { name: messages.chat.approval.deny }).click();
  });
  expect(approved).toEqual(["deny"]);
  queryClient.clear();
});

test("a connected service's call with nothing kept shows its arguments as before", async () => {
  const { allow, namedAsShown, openDetails, queryClient, read, view } =
    renderServiceCard("call-without-kept");
  read.resolve({ type: "none" });
  await waitFor(() => {
    expect(isDisabledControl(allow())).toBe(false);
  });
  expect(
    view.getByText(messages.chat.approval.externalMcpDescription),
  ).toBeDefined();
  openDetails();
  expect(view.getByText("Tomáš Vrbický")).toBeDefined();
  expect(namedAsShown(true)).toEqual([]);
  queryClient.clear();
});

test("a connected service's call without arguments shows what is kept for it", async () => {
  const { allow, namedAsShown, openDetails, queryClient, read, view } =
    renderServiceCard("call-kept-alone", null);
  read.resolve({
    type: "kept",
    input: { query: "Harbourline" },
    placeholders: "none",
  });
  await waitFor(() => {
    expect(isDisabledControl(allow())).toBe(false);
  });
  openDetails();
  expect(view.getByText("Harbourline")).toBeDefined();
  expect(namedAsShown(true)).toEqual(["call-kept-alone"]);
  queryClient.clear();
});

test("a connected service's call without arguments offers to read again what could not be read", async () => {
  const { allow, queryClient, read, view } = renderServiceCard(
    "call-unread-alone",
    null,
  );
  read.reject(new TypeError("offline"));
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: messages.common.retry }),
    ).toBeDefined();
  });
  expect(isDisabledControl(allow())).toBe(true);
  queryClient.clear();
});

test("a connected service's call with nothing kept shows an argument of any length whole", async () => {
  const query = `${"x".repeat(299)}y`;
  const { allow, openDetails, queryClient, read, view } = renderServiceCard(
    "call-long",
    query,
  );
  read.resolve({ type: "none" });
  await waitFor(() => {
    expect(isDisabledControl(allow())).toBe(false);
  });
  openDetails();
  expect(view.getByText(query)).toBeDefined();
  queryClient.clear();
});

test("a connected service's call cannot be allowed while its arguments cannot be read", async () => {
  const { allow, namedAsShown, queryClient, read, view } =
    renderServiceCard("call-unread");
  read.reject(new TypeError("offline"));
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: messages.common.retry }),
    ).toBeDefined();
  });
  expect(isDisabledControl(allow())).toBe(true);
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.chat.approval.deny }),
    ),
  ).toBe(false);
  expect(namedAsShown(true)).toEqual([]);
  queryClient.clear();
});

const alwaysAllow = (view: ReturnType<typeof renderServiceCard>["view"]) =>
  view.queryByRole("button", { name: messages.chat.approval.alwaysAllow });

test("an always allowed call to a connected service is answered once the card shows what it sends", async () => {
  const { approved, confirmations, namedAsShown, queryClient, read, view } =
    renderServiceCard("call-always", undefined, "allow_writes");
  await waitFor(() => {
    expect(alwaysAllow(view)).not.toBeNull();
  });
  expect(confirmations()).toBe(0);
  expect(approved).toEqual([]);

  read.resolve({
    type: "kept",
    input: { query: "[PERSON_1]" },
    placeholders: "some",
  });
  await waitFor(() => {
    expect(approved).toEqual(["once"]);
  });
  expect(namedAsShown(true)).toEqual(["call-always"]);
  queryClient.clear();
});

test("an always allowed call to a connected service asks where what it sends cannot be read", async () => {
  const { allow, approved, confirmations, queryClient, read, view } =
    renderServiceCard("call-always-unread", undefined, "allow_writes");
  read.reject(new TypeError("offline"));
  await waitFor(() => {
    expect(alwaysAllow(view)).not.toBeNull();
    expect(view.queryAllByRole("alert").length).toBe(1);
  });
  expect(isDisabledControl(allow())).toBe(true);
  expect(confirmations()).toBe(0);
  expect(approved).toEqual([]);
  queryClient.clear();
});

test("a stored answer covers no write of a connection that asks before writing", async () => {
  const { allow, approved, confirmations, queryClient, read, view } =
    renderServiceCard("call-asks", undefined, "ask_before_writing");
  await waitFor(() => {
    expect(
      queryClient.getQueryData(
        mcpConnectionsOptions(MEMBER.activeOrganizationId, MEMBER.id).queryKey,
      )?.connections,
    ).toMatchObject([{ writePolicy: "ask_before_writing" }]);
  });
  // Read after the connections, so a card that shows it has drawn them too.
  read.resolve({
    type: "kept",
    input: { query: "Harbourline" },
    placeholders: "none",
  });
  await waitFor(() => {
    expect(isDisabledControl(allow())).toBe(false);
  });
  expect(alwaysAllow(view)).toBeNull();
  expect(confirmations()).toBe(0);
  expect(approved).toEqual([]);
  queryClient.clear();
});
