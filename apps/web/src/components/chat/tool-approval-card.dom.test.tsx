import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";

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
const { awaitedLocalRunApproval } = await import("./local-run-request.logic");

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const pendingWebSearch = {
  approval: { id: "pending-approval", needsApproval: true },
  arguments: JSON.stringify({ query: "court fees" }),
  id: "pending-tool-call",
  input: { query: "court fees" },
  name: "web_search",
  state: "approval-requested",
  type: "tool-call",
} as const;

const renderPendingCard = (
  confirmStoredApprovalGrant: () => Promise<boolean>,
  {
    approvalIdsAwaitedAtOpen = new Set<string>(),
    blockedApprovalTools,
  }: {
    approvalIdsAwaitedAtOpen?: ReadonlySet<string>;
    blockedApprovalTools?: ReadonlySet<"web_search">;
  } = {},
) => {
  const approved: string[] = [];
  const denied: string[] = [];
  const queryClient = new QueryClient();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatApprovalContext
          value={{
            ...testChatApprovalContextValue,
            approvalIdsAwaitedAtOpen,
            conversationApprovedTools: new Set(["web_search"]),
            confirmStoredApprovalGrant,
            handleApprove: (id: string) => {
              approved.push(id);
            },
            handleDeny: (id: string) => {
              denied.push(id);
            },
            blockedApprovalTools,
          }}
        >
          <ToolApprovalCard
            isAwaitingUser
            isTurnActive={false}
            part={pendingWebSearch}
            paths={[]}
          />
        </ChatApprovalContext>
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
      expect(approved).toEqual(["pending-approval"]);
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
    { approvalIdsAwaitedAtOpen: new Set(["pending-approval"]) },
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
    expect(approved).toEqual(["pending-approval"]);
  });
  queryClient.clear();
});

const spyOnReveals = () => {
  const revealed: { element: Element; options: unknown }[] = [];
  spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
    this: Element,
    options?: boolean | ScrollIntoViewOptions,
  ) {
    revealed.push({ element: this, options });
  });
  return revealed;
};

test("a card that waits on the member comes fully into view above the composer", async () => {
  const revealed = spyOnReveals();
  const { queryClient, view } = renderPendingCard(
    async () => await Promise.resolve(true),
    { approvalIdsAwaitedAtOpen: new Set(["pending-approval"]) },
  );
  await act(async () => {
    await Promise.resolve();
  });

  const allow = view.getByRole("button", {
    name: messages.chat.approval.allowOnce,
  });
  expect(revealed).toHaveLength(1);
  const [reveal] = revealed;
  expect(reveal?.element.contains(allow)).toBe(true);
  expect(reveal?.options).toEqual({ behavior: "smooth", block: "nearest" });
  // The reveal stops short of the floating composer's measured height.
  expect(reveal?.element.className).toContain(
    "scroll-mb-[calc(var(--composer-block-h,0px)+1.5rem)]",
  );
  queryClient.clear();
});

test("a card answered on its own never pulls the view to it", async () => {
  const revealed = spyOnReveals();
  const { approved, queryClient } = renderPendingCard(
    async () => await Promise.resolve(true),
  );

  await act(async () => {
    await waitFor(() => {
      expect(approved).toEqual(["pending-approval"]);
    });
  });
  expect(revealed).toEqual([]);
  queryClient.clear();
});

test("a blocked card waiting when the thread opened is still denied, so it never strands its batch", async () => {
  const { approved, denied, queryClient } = renderPendingCard(
    async () => await Promise.resolve(true),
    {
      approvalIdsAwaitedAtOpen: new Set(["pending-approval"]),
      blockedApprovalTools: new Set(["web_search"]),
    },
  );

  await waitFor(() => {
    expect(denied).toEqual(["pending-approval"]);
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
            paths={[]}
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
            paths={[]}
            part={{
              approval: {
                approved: false,
                id: "denied-approval",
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
            paths={[]}
            part={{
              approval: {
                approved: true,
                id: "unstarted-approval",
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
            paths={[]}
            part={{
              approval: { id: "pending-docx-edit", needsApproval: true },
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
            paths={[]}
            part={{
              approval: { id: "pending-docx-edit", needsApproval: true },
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
            paths={[]}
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
    const asked = awaitedLocalRunApproval(
      { ...pendingWebSearch, id: "paths-call" },
      {
        requestId: "00000000-0000-7000-8000-0000000000a1",
        toolCallId: "paths-call",
        status: "pending",
        ask: {
          kind: "approval",
          message: "Changes files",
          reason: null,
          toolName: name,
          input,
          paths,
          approvalKind: null,
          decisions: ["approve", "deny"],
        },
      },
      true,
    );
    if (asked === null) {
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
              part={asked}
              paths={paths}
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
