import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import type { LocalRunStepOutputView } from "@stll/api-contract/chat-local-run-step-content-view";
import fixtures from "@stll/api-contract/chat-local-run-steps.fixtures";
import { CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY } from "@stll/api-contract/chat-local-run-tool";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type {
  ChatUIMessage,
  PersistedChatMessage,
} from "@/components/chat/chat-ui-tools";
import { takeChatMessageRow } from "@/features/chat/chat-message-row-keys";
import { toChatThreadId } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  {
    preconnect: originalFetch.preconnect,
  },
);

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
// Load the real lazy renderer before assertions use its parsed Markdown.
await import("@/components/ai-elements/message-response");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { mcpConnectorsOptions } = await import("@/lib/knowledge/queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { chatKeys } = await import("@/features/chat/chat-query-contract");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");
const { isCanonicalChatUIMessage } =
  await import("@/components/chat/chat-ui-tools");

afterEach(async () => {
  await act(async () => cleanup());
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/**
 * A message as the API returns one. Its type names stella's own tools; a
 * coding agent's steps reach the chat as JSON and pass the same check.
 */
const storedMessageSchema = v.custom<PersistedChatMessage>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "parts" in value &&
    Array.isArray(value.parts),
);

/** A stored turn of a local run, checked as the chat checks one it loads. */
const turnOf = (parts: readonly object[], id: string): ChatUIMessage => {
  const message = v.parse(storedMessageSchema, {
    id,
    parts,
    role: "assistant",
  });
  return isCanonicalChatUIMessage(message)
    ? message
    : panic("the fixture is not a turn the chat shows");
};

const SUBAGENT = "run_call-agent";

/** Where a stored call names the subagent step that made it. */
const callMetadata = (parentCallId: string | null) =>
  parentCallId === null
    ? {}
    : { metadata: { [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: parentCallId } };

type StepOptions = {
  id: string;
  name: "harness_native_tool" | "command_execution" | "mcp__docs__search";
  input: Record<string, unknown>;
  /** The subagent step that made the call; `null` on the main thread. */
  parentCallId: string | null;
  rest: { state: "complete" | "error" | "input-complete"; output?: unknown };
};

const step = ({ id, name, input, parentCallId, rest }: StepOptions) => ({
  type: "tool-call",
  id,
  name,
  arguments: JSON.stringify(input),
  input,
  ...callMetadata(parentCallId),
  ...rest,
});

const subagent = (rest: StepOptions["rest"]) =>
  step({
    id: SUBAGENT,
    name: "harness_native_tool",
    input: {
      tool: "Agent",
      detail: {
        kind: "subagent",
        description: "Check the lease",
        agentType: "Explore",
      },
    },
    parentCallId: null,
    rest,
  });

const done = { state: "complete", output: { status: "completed" } } as const;

const read = step({
  id: "run_call-read",
  name: "harness_native_tool",
  input: { tool: "Read", detail: { kind: "read", path: "drafts/lease.md" } },
  parentCallId: SUBAGENT,
  rest: done,
});

const image = step({
  id: "run_call-image",
  name: "harness_native_tool",
  input: { tool: "Read", detail: { kind: "image", path: "scans/page-1.png" } },
  parentCallId: SUBAGENT,
  rest: done,
});

/** A connected server's tool the subagent called; its input is its own. */
const connectorCall = step({
  id: "run_call-docs",
  name: "mcp__docs__search",
  input: { query: "arrears cap" },
  parentCallId: SUBAGENT,
  rest: done,
});

const removal = { command: "rm draft.md" };

/** The thread the turn is in: a step's content is read by it. */
const THREAD_ID = "thread-fixture";

const newActivitySession = () => ({
  reportedUnknownActivityTypes: new Set<string>(),
});

const turnTree = (
  queryClient: InstanceType<typeof QueryClient>,
  parts: readonly object[],
  isGenerating: boolean,
  showToolCalls = true,
  id = "message-1",
  activitySession = newActivitySession(),
  waitingForComputer = false,
) => (
  <ChatThreadTestRouter>
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatMattersContext
            value={{ createDocumentMattersView: { type: "empty" } }}
          >
            <AuthenticatedUserProvider user={MEMBER}>
              <ChatApprovalContext value={testChatApprovalContextValue}>
                <ChatEditorProvider>
                  <ChatThreadMessages
                    threadAnonymization={{ status: "unknown" }}
                    activitySession={activitySession}
                    computerWait={
                      waitingForComputer ? { status: "waiting" } : null
                    }
                    isGenerating={isGenerating}
                    messages={[turnOf(parts, id)]}
                    onAskUserEditAndRerun={() => undefined}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    showToolCalls={showToolCalls}
                    streamdownComponents={{
                      a: ({ children, ...props }) => (
                        <a {...props}>{children}</a>
                      ),
                    }}
                    threadRef={{
                      scope: "global",
                      threadId: toChatThreadId(THREAD_ID),
                    }}
                  />
                </ChatEditorProvider>
              </ChatApprovalContext>
            </AuthenticatedUserProvider>
          </ChatMattersContext>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  </ChatThreadTestRouter>
);

/** The member whose computer ran the turn. */
const MEMBER = {
  activeOrganizationId: testChatApprovalContextValue.activeOrganizationId,
  id: "user-fixture",
  email: "member@example.test",
  image: null,
  name: "Fixture member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const keptKey = (callId: string) => ({
  activeOrganizationId: MEMBER.activeOrganizationId,
  userId: MEMBER.id,
  threadId: THREAD_ID,
  callId,
});

const NOT_STORED: LocalRunStepOutputView = {
  status: "answered",
  content: { state: "not_stored" },
};

type RenderOptions = {
  showToolCalls?: boolean;
  /**
   * What stella answers for the subagent's conversation, as a read of it
   * left the cache; nothing stored unless a test says otherwise. A settled
   * read holds, so no test reaches for the API.
   */
  conversation?: LocalRunStepOutputView;
  /** What stella answers for the viewed image. */
  image?: LocalRunStepOutputView;
  /** Whether the page still follows the turn. */
  isGenerating?: boolean;
};

const renderTurn = (
  parts: readonly object[],
  {
    showToolCalls = true,
    conversation = NOT_STORED,
    image: viewed = NOT_STORED,
    isGenerating = false,
  }: RenderOptions = {},
) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    chatKeys.localRunStepOutput(keptKey(SUBAGENT)),
    conversation,
  );
  queryClient.setQueryData(
    chatKeys.localRunStepOutput(keptKey("run_call-image")),
    viewed,
  );
  // A connected server's tool decorates its row from the connector list.
  queryClient.setQueryData(
    mcpConnectorsOptions(testChatApprovalContextValue.activeOrganizationId)
      .queryKey,
    { canManageCustomConnectors: false, connectors: [], nativeTools: [] },
  );
  const view = render(
    turnTree(queryClient, parts, isGenerating, showToolCalls),
  );
  return {
    view,
    queryClient,
    /** The same turn, as it stands after more of it arrived. */
    show: (next: readonly object[]) => {
      view.rerender(turnTree(queryClient, next, isGenerating, showToolCalls));
    },
  };
};

/** The turn's one subagent group. */
const groupOf = (container: HTMLElement): HTMLElement => {
  const groups = [
    ...container.querySelectorAll<HTMLElement>(
      '[data-slot="local-run-subagent"]',
    ),
  ];
  expect(groups).toHaveLength(1);
  const group = groups.at(0);
  if (group === undefined) {
    throw new Error("the turn drew no subagent group");
  }
  return group;
};

test("a subagent's steps show inside its group, and one waiting on the member shows without opening it", async () => {
  const { view, queryClient } = renderTurn([
    subagent({ state: "input-complete" }),
    read,
    {
      type: "tool-call",
      id: "run_call-rm",
      name: "command_execution",
      arguments: JSON.stringify(removal),
      input: removal,
      ...callMetadata(SUBAGENT),
      state: "approval-requested",
      approval: { id: engineApprovalId("run_call-rm"), needsApproval: true },
    },
    image,
    connectorCall,
  ]);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  expect(inGroup.getByText(messages.chat.toolCall.subagent)).toBeDefined();
  expect(
    inGroup.getByText(messages.chat.toolCall.subagentExplore),
  ).toBeDefined();
  // The pending question is a separate card outside these three rows.
  expect(inGroup.getByText("3 steps")).toBeDefined();
  // The connected server's tool is a row inside, never loose on the turn.
  expect(inGroup.getByText("arrears cap")).toBeDefined();
  expect(view.getAllByText("arrears cap")).toHaveLength(1);
  expect(
    inGroup.getByText(messages.chat.turnStatus.waitingForApproval),
  ).toBeDefined();
  // Open while it works: the steps it took are rows inside, the image among
  // them although an approval card sits between it and the rest.
  expect(inGroup.getByText("drafts/lease.md")).toBeDefined();
  expect(inGroup.getByText(messages.chat.toolCall.viewImage)).toBeDefined();
  expect(inGroup.getByText("scans/page-1.png")).toBeDefined();
  // The step that needs the member is on the turn, outside the group, and
  // no step is drawn twice or left in an empty run of its own.
  expect(inGroup.queryByText("rm draft.md")).toBeNull();
  expect(view.getAllByText("rm draft.md").length).toBeGreaterThan(0);
  expect(view.getAllByText("scans/page-1.png")).toHaveLength(1);
  expect(view.getAllByText("drafts/lease.md")).toHaveLength(1);
  expect(
    view.container.querySelectorAll('[data-slot="chat-step-list"]'),
  ).toHaveLength(1);
  queryClient.clear();
});

test("a finished subagent folds its steps behind its row, and opens on a click", async () => {
  const { view, queryClient } = renderTurn([subagent(done), read, image]);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  expect(inGroup.getByText("2 steps")).toBeDefined();
  expect(
    inGroup.queryByText(messages.chat.turnStatus.waitingForApproval),
  ).toBeNull();
  const toggle = inGroup.getByRole("button", { expanded: false });
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(inGroup.getByRole("button", { expanded: true })).toBe(toggle);
  expect(inGroup.getByText("drafts/lease.md")).toBeDefined();
  queryClient.clear();
});

const agentSearch = (
  id: string,
  outcome: "allowed" | "automatic" | "denied" | "failed",
) => {
  const input = { query: id };
  return {
    type: "tool-call",
    name: "harness_web_search",
    id,
    input,
    arguments: JSON.stringify(input),
    approval: {
      id: engineApprovalId(id),
      needsApproval: outcome !== "automatic",
      approved: outcome !== "denied",
    },
    ...(outcome === "allowed" || outcome === "automatic"
      ? ({ state: "complete", output: { status: "completed" } } as const)
      : ({
          state: "error",
          output:
            outcome === "denied"
              ? "User declined tool execution"
              : "unavailable",
        } as const)),
  };
};

test("answered agent permissions share one count with the steps around them", async () => {
  const { view, queryClient } = renderTurn(
    [
      { ...read, metadata: undefined },
      agentSearch("housing", "allowed"),
      agentSearch("tenant", "automatic"),
      agentSearch("leases", "denied"),
      agentSearch("rent", "failed"),
      { ...image, metadata: undefined },
      { type: "text", content: "Done." },
    ],
    { showToolCalls: false },
  );
  expect(
    view.container.querySelectorAll('[data-slot="chat-step-list"]'),
  ).toHaveLength(1);
  const trigger =
    view.container.querySelector<HTMLButtonElement>(
      '[data-slot="chat-step-list"] button',
    ) ?? panic("missing steps");
  expect(trigger.textContent).toBe("6 steps");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(await view.findByText("housing")).toBeDefined();
  expect(
    view.getByRole("button", {
      name: "Searching the web housing Done Allowed",
    }),
  ).toBeDefined();
  expect(
    view.getByRole("button", { name: "Searching the web tenant Done" }),
  ).toBeDefined();
  expect(view.getAllByText(messages.chat.approval.allowed)).toHaveLength(1);
  expect(view.getByText("leases")).toBeDefined();
  expect(view.getByText("rent")).toBeDefined();
  expect(view.getByText(messages.chat.approval.denied)).toBeDefined();
  expect(view.getByText(messages.common.failed)).toBeDefined();
  queryClient.clear();
});

test("stored decisions without a reason keep the decision on the step", async () => {
  const denied = agentSearch("leases", "denied");
  const failed = agentSearch("rent", "failed");
  const { view, queryClient } = renderTurn(
    [
      { ...denied, state: "approval-responded", output: undefined },
      { ...failed, state: "error", output: { status: "failed" } },
      { type: "text", content: "Done." },
    ],
    { showToolCalls: false },
  );
  fireEvent.click(
    view.container.querySelector<HTMLButtonElement>(
      '[data-slot="chat-step-list"] button',
    ) ?? panic("missing steps"),
  );
  expect(
    await view.findByRole("button", {
      name: /^Searching the web leases Denied$/u,
    }),
  ).toBeDefined();
  expect(view.getByRole("button", { name: /rent Failed$/u })).toBeDefined();
  queryClient.clear();
});

const uncertainWrite = (parentCallId: string | null, running = false) => ({
  ...step({
    id: parentCallId ? "run_call-child-write" : "run_call-write",
    name: "command_execution",
    parentCallId,
    input: { command: parentCallId ? "cp a b" : "cp c d" },
    rest: running
      ? { state: "input-complete" }
      : { state: "error", output: endedApprovedCallOutput("may-have-started") },
  }),
  approval: {
    id: engineApprovalId(
      parentCallId ? "run_call-child-write" : "run_call-write",
    ),
    approved: true,
    needsApproval: true,
  },
});

test("stored uncertain writes open both levels and count only direct steps", async () => {
  const { view, queryClient } = renderTurn(
    [uncertainWrite(null), subagent(done), uncertainWrite(SUBAGENT)],
    { showToolCalls: false },
  );
  await view.findByText("Check the lease");
  expect(
    view.getByRole("button", { name: "2 steps", expanded: true }),
  ).toBeDefined();
  const group = within(groupOf(view.container));
  expect(group.getByText("1 step")).toBeDefined();
  expect(
    group.getByRole("button", { name: /Check the lease/u, expanded: true }),
  ).toBeDefined();
  expect(view.getAllByText(messages.chat.toolCall.mayHaveStarted)).toHaveLength(
    2,
  );
  queryClient.clear();
});

test("a subagent that may have started shows its own warning above its rows", async () => {
  const { view, queryClient } = renderTurn(
    [
      subagent({
        state: "error",
        output: endedApprovedCallOutput("may-have-started"),
      }),
      read,
    ],
    { showToolCalls: false },
  );
  await view.findByText("Check the lease");
  const group = within(groupOf(view.container));
  expect(group.getByText(messages.chat.toolCall.mayHaveStarted)).toBeDefined();
  expect(group.getByText("1 step")).toBeDefined();
  queryClient.clear();
});

const splitRun = () => {
  const earlier = step({
    id: "run_call-check",
    name: "command_execution",
    input: { command: "ls" },
    parentCallId: null,
    rest: done,
  });
  const pending = {
    ...earlier,
    id: "run_call-rm",
    state: "approval-requested",
    arguments: JSON.stringify(removal),
    input: removal,
    approval: { id: engineApprovalId("run_call-rm"), needsApproval: true },
  };
  const failed = uncertainWrite(null);
  const answered = {
    ...pending,
    ...done,
    approval: { ...pending.approval, approved: true },
  };
  return { earlier, pending, failed, answered };
};

const opening = { type: "text", content: "I will check the lease." };

const openingCases = () => {
  const { earlier, pending } = splitRun();
  const parts = [opening, earlier];
  const nested = {
    type: "subagent",
    subagent: {
      id: "lease-review",
      name: "browse_web",
      status: "running",
      messages: [{ id: "lease-answer", role: "assistant", parts }],
    },
  };
  return [
    { phase: "running", turn: parts },
    { phase: "approval", turn: [...parts, pending] },
    { phase: "subagent", turn: [nested] },
    { phase: "computer", turn: parts },
  ];
};

for (const open of [false, true]) {
  for (const { phase, turn } of openingCases()) {
    test(`opening stays visible once during ${phase} (steps open: ${open})`, async () => {
      const client = new QueryClient();
      const view = render(
        turnTree(
          client,
          turn,
          true,
          open,
          "lease",
          newActivitySession(),
          phase === "computer",
        ),
      );
      try {
        const run =
          view.container.querySelector('[data-slot="chat-step-list"]') ??
          panic("missing steps");
        const trigger = run.querySelector("button");
        expect(trigger?.getAttribute("aria-expanded")).toBe(String(open));
        if (phase === "approval") {
          await view.findByRole("button", {
            name: messages.chat.approval.deny,
          });
        }
        if (phase === "computer") {
          expect(
            view.getByText(messages.chat.localRun.waitingForComputer),
          ).toBeDefined();
        }
        if (phase === "subagent") {
          expect(run.closest('[data-slot="chat-subagent-run"]')).not.toBeNull();
        }
        expect(view.container.textContent.split(opening.content)).toHaveLength(
          2,
        );
        if (phase === "running") {
          expect(trigger?.textContent).toBe(opening.content);
        } else {
          expect(
            view
              .getByText(opening.content)
              .closest('[hidden], [data-slot="chat-step-list"]'),
          ).toBeNull();
        }
      } finally {
        client.clear();
      }
    });
  }
}

for (const dismiss of [true, false]) {
  test(`joining two groups keeps the warning group ${dismiss ? "closed" : "open"}`, async () => {
    const { earlier, pending, failed, answered } = splitRun();
    const { view, show, queryClient } = renderTurn([earlier, pending, failed], {
      showToolCalls: !dismiss,
    });
    await view.findByText(messages.chat.toolCall.mayHaveStarted);
    const triggers = () =>
      [
        ...view.container.querySelectorAll<HTMLButtonElement>(
          '[data-slot="chat-step-list"] button',
        ),
      ].filter(
        (el) =>
          el
            .closest('[data-slot="chat-step-list"]')
            ?.querySelector("button") === el,
      );
    const [first, second] = triggers();
    if (!first || !second) {
      throw new Error("expected two runs");
    }
    await act(async () => {
      fireEvent.click(first);
    });
    if (dismiss) {
      await act(async () => {
        fireEvent.click(second);
      });
    }
    await act(async () => show([earlier, answered, failed]));
    expect(triggers()).toHaveLength(1);
    expect(triggers()[0]?.getAttribute("aria-expanded")).toBe(String(!dismiss));
    queryClient.clear();
  });
}

test("resolving an earlier question keeps a dismissed warning closed", async () => {
  const { earlier, pending, failed, answered } = splitRun();
  const { view, show, queryClient } = renderTurn([earlier, pending, failed], {
    isGenerating: true,
  });
  await view.findByText(messages.chat.toolCall.mayHaveStarted);
  const buttons = view.getAllByRole("button", {
    name: messages.chat.toolCall.toggleDetails,
  });
  await act(async () => {
    fireEvent.click(buttons.at(-1) ?? panic("missing toggle"));
  });
  expect(view.queryByText(messages.chat.toolCall.mayHaveStarted)).toBeNull();
  await act(async () => show([earlier, answered, failed]));
  expect(view.queryByText(messages.chat.toolCall.mayHaveStarted)).toBeNull();
  expect(
    view.container.querySelectorAll('[data-slot="chat-step-list"]'),
  ).toHaveLength(1);
  expect(
    view.getAllByRole("button", {
      name: messages.chat.toolCall.toggleDetails,
      expanded: false,
    }),
  ).toHaveLength(3);
  queryClient.clear();
});

test("joining warning groups keeps only the dismissed warning folded", async () => {
  const { pending, answered, failed } = splitRun();
  const first = {
    ...failed,
    id: "run_call-first",
    approval: { ...failed.approval, id: engineApprovalId("run_call-first") },
  };
  const { view, show, queryClient } = renderTurn([first, pending, failed], {
    showToolCalls: false,
  });
  const warning = messages.chat.toolCall.mayHaveStarted;
  expect(await view.findAllByText(warning)).toHaveLength(2);
  const trigger =
    view.container.querySelector<HTMLButtonElement>(
      '[data-slot="chat-step-list"] button',
    ) ?? panic("missing steps");
  await act(async () => {
    fireEvent.click(trigger);
  });
  await act(async () => show([first, answered, failed]));
  expect(
    view.container.querySelectorAll('[data-slot="chat-step-list"]'),
  ).toHaveLength(1);
  expect(view.getAllByText(warning)).toHaveLength(1);
  queryClient.clear();
});

test("a live write opens its warning once and respects each disclosure choice", async () => {
  const { view, queryClient, show } = renderTurn(
    [subagent(done), uncertainWrite(SUBAGENT, true)],
    { showToolCalls: false, isGenerating: true },
  );
  await view.findByText("Check the lease");
  const outer = () =>
    view.container.querySelector<HTMLButtonElement>(
      '[data-slot="chat-step-list"] button',
    ) ?? panic("missing steps");
  expect(outer().getAttribute("aria-expanded")).toBe("false");
  const failed = [subagent(done), uncertainWrite(SUBAGENT)];
  await act(async () => show(failed));
  expect(outer().getAttribute("aria-expanded")).toBe("true");
  const group = within(groupOf(view.container));
  const child = () => group.getByRole("button", { name: /Check the lease/u });
  expect(child().getAttribute("aria-expanded")).toBe("true");
  expect(group.getByText(messages.chat.toolCall.mayHaveStarted)).toBeDefined();
  await act(async () => {
    fireEvent.click(
      group.getByRole("button", { name: messages.chat.toolCall.toggleDetails }),
    );
  });
  await act(async () => {
    fireEvent.click(child());
  });
  await act(async () => {
    fireEvent.click(outer());
  });
  await act(async () => show([...failed, read]));
  expect(outer().getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fireEvent.click(outer());
  });
  expect(child().getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fireEvent.click(child());
  });
  expect(group.queryByText(messages.chat.toolCall.mayHaveStarted)).toBeNull();
  queryClient.clear();
});

test("a failed child names its outcome inside the subagent", async () => {
  const { view, queryClient } = renderTurn([
    subagent(done),
    { ...read, state: "error", output: { status: "failed" } },
  ]);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  const toggle = inGroup.getByRole("button", { expanded: false });
  await act(async () => {
    fireEvent.click(toggle);
  });
  const row = inGroup.getByRole("button", {
    name: /drafts\/lease\.md Failed$/u,
  });
  expect(row.querySelector('[data-slot="status-mark"]')).toBeNull();
  queryClient.clear();
});

test("a group opens while a step of it is under way, folds when it settles, and then stays as the member left it", async () => {
  const lookup = (state: "complete" | "input-complete") =>
    step({
      id: "run_call-lookup",
      name: "command_execution",
      input: { command: "ls notes" },
      parentCallId: SUBAGENT,
      rest: state === "complete" ? done : { state },
    });
  // The call that started the subagent has ended; a step of it has not
  // arrived yet.
  const { view, queryClient, show } = renderTurn([subagent(done), read]);
  await view.findByText("Check the lease");
  // The group's own control comes before the controls of the rows inside.
  const toggle = () =>
    within(groupOf(view.container)).getAllByRole("button").at(0) ??
    panic("the group has no control to open it");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    show([subagent(done), read, lookup("input-complete")]);
  });
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await act(async () => {
    show([subagent(done), read, lookup("complete")]);
  });
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fireEvent.click(toggle());
  });
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await act(async () => {
    show([subagent(done), read, lookup("complete"), image]);
  });
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  queryClient.clear();
});

test("a subagent at work turns while the page follows its turn, and stands still once the page gave up", async () => {
  for (const isGenerating of [true, false]) {
    const { view, queryClient } = renderTurn(
      [subagent({ state: "input-complete" })],
      {
        isGenerating,
      },
    );
    await view.findByText("Check the lease");
    const group = groupOf(view.container);
    expect(
      within(group).queryAllByLabelText(
        messages.tasks.statusValues.in_progress,
      ),
    ).toHaveLength(isGenerating ? 1 : 0);
    expect(
      group.querySelectorAll(
        '[data-slot="status-mark"][data-status="pending"]',
      ),
    ).toHaveLength(isGenerating ? 0 : 1);
    queryClient.clear();
    view.unmount();
  }
});

test("a subagent its turn cut off reads as stopped, and a step without its subagent stays on the turn", async () => {
  const { view, queryClient } = renderTurn([
    // As a turn that ended first leaves a call: an error, said interrupted.
    subagent({ state: "error", output: { status: "interrupted" } }),
    step({
      id: "run_call-orphan",
      name: "command_execution",
      input: { command: "ls notes" },
      parentCallId: "run_call-missing",
      rest: done,
    }),
  ]);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  expect(inGroup.getByText(messages.chat.stopped)).toBeDefined();
  expect(inGroup.queryByText("ls notes")).toBeNull();
  expect(view.getByText("ls notes")).toBeDefined();
  queryClient.clear();
});

const conversationOf = (...entries: (readonly [string, string])[]) => {
  const text = entries
    .map(([role, said]) => `${JSON.stringify({ role, text: said })}\n`)
    .join("");
  const bytes = new TextEncoder().encode(text).length;
  return {
    status: "text",
    kind: "conversation",
    text,
    readBytes: bytes,
    storedBytes: bytes,
    totalBytes: bytes,
  } as const;
};

test("opening a finished subagent shows what it was told, wrote and reported, as stella stored it", async () => {
  const { view, queryClient } = renderTurn([subagent(done), read], {
    conversation: conversationOf(
      ["prompt", "List every clause on arrears."],
      // Kept ahead of what it wrote, shown after it.
      ["report", "Clause 4 caps arrears."],
      [
        "message",
        "**Reading** the lease.\n\n![chart](https://tracker.example/pixel.png)\n\n<script>window.stolen = 1</script>",
      ],
    ),
  });
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  // Folded, the group has read nothing.
  expect(inGroup.queryByText("List every clause on arrears.")).toBeNull();
  await act(async () => {
    fireEvent.click(inGroup.getByRole("button", { expanded: false }));
  });
  const region = inGroup.getByRole("region", {
    name: messages.chat.toolCall.localOutput.conversation,
  });
  // Formatted as the answer is: the emphasis is drawn, not its markers.
  const emphasis = await waitFor(() => {
    const strong = region.querySelector('[data-streamdown="strong"]');
    if (strong === null) {
      throw new Error("The conversation is not formatted yet");
    }
    return strong;
  });
  expect(emphasis.textContent).toBe("Reading");
  // The entries themselves, not the lists a formatted entry may hold.
  const [prompt, message, report] = [
    ...(region.querySelector("ol")?.children ?? []),
  ].map((item) => item.textContent);
  expect(prompt).toBe(
    `${messages.chat.toolCall.localOutput.conversationPrompt}List every clause on arrears.`,
  );
  expect(message).toContain("Reading the lease.");
  expect(message).not.toContain("**");
  expect(report).toBe(
    `${messages.chat.toolCall.localOutput.conversationReport}Clause 4 caps arrears.`,
  );
  // A model wrote it: opening it requests nothing it names and runs nothing.
  expect(region.querySelector("img")).toBeNull();
  expect(region.querySelector("script")).toBeNull();
  expect(message).toContain("chart");
  // The steps it took still show beside its conversation.
  expect(inGroup.getByText("drafts/lease.md")).toBeDefined();
  queryClient.clear();
});

test("a subagent with nothing stored says so, and one that took no steps still opens", async () => {
  const { view, queryClient } = renderTurn([subagent(done)]);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  await act(async () => {
    fireEvent.click(inGroup.getByRole("button", { expanded: false }));
  });
  expect(
    inGroup.getByText(messages.chat.toolCall.localOutput.notStored),
  ).toBeDefined();
  queryClient.clear();
});

test("a subagent still at work has no conversation to open yet", async () => {
  const { view, queryClient } = renderTurn([
    subagent({ state: "input-complete" }),
  ]);
  await view.findByText("Check the lease");
  // No steps and no settled call: the row is only its header.
  expect(within(groupOf(view.container)).queryAllByRole("button")).toEqual([]);
  queryClient.clear();
});

const IMAGE_URL = "stella://file::file-page-1";

const openImageRow = async (view: ReturnType<typeof render>) => {
  const row =
    view.getByText("scans/page-1.png").closest("button") ??
    panic("the image step has no row to open");
  await act(async () => {
    fireEvent.click(row);
  });
};

test("opening an image step shows the image stella stored, named by its file", async () => {
  // The API is on another origin than the page (the test setup's default),
  // so the image loads from the storage link the API answers.
  const storageUrl =
    "https://documents.example.test/page-1.png?X-Amz-Expires=900";
  const linkRequests: Request[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.includes("/user-files/file-page-1/content")) {
        return await previous(input, init);
      }
      linkRequests.push(request);
      return Response.json({
        url: storageUrl,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    const { view, queryClient } = renderTurn([image], {
      image: {
        status: "answered",
        content: {
          state: "stored",
          kind: "image",
          totalBytes: 8,
          file: {
            url: IMAGE_URL,
            filename: "page-1.png",
            mimeType: "image/png",
          },
        },
      },
    });
    await view.findByText("scans/page-1.png");
    expect(view.queryByRole("img", { name: "scans/page-1.png" })).toBeNull();
    await openImageRow(view);
    const shown = await view.findByRole("img", { name: "scans/page-1.png" });
    expect(shown.getAttribute("src")).toBe(storageUrl);
    expect(linkRequests.map(({ url }) => new URL(url).search)).toEqual([
      "?delivery=link",
    ]);
    queryClient.clear();
  } finally {
    globalThis.fetch = previous;
  }
});

test("an image too large to store says why instead of showing one", async () => {
  const { view, queryClient } = renderTurn([image], {
    image: {
      status: "answered",
      content: {
        state: "too_large",
        kind: "image",
        totalBytes: 12 * 1024 * 1024,
      },
    },
  });
  await view.findByText("scans/page-1.png");
  await openImageRow(view);
  expect(view.queryByRole("img", { name: "scans/page-1.png" })).toBeNull();
  // Both sizes are named: the image's, and the most a step stores.
  expect(
    view.getByText(
      /^This image is \S+ MB\. Images over \S+ MB are not stored/u,
    ),
  ).toBeDefined();
  queryClient.clear();
});

/**
 * A step that may still change is read again as its row opens: the API
 * answers `content` for it until the test ends.
 */
const answeringStep = (content: object) => {
  const previous = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () => await Promise.resolve(Response.json(content)),
    {
      preconnect: originalFetch.preconnect,
    },
  );
  return () => {
    globalThis.fetch = previous;
  };
};

test("a step still arriving says so and can be read again", async () => {
  const content = { state: "arriving" } as const;
  const restore = answeringStep(content);
  const { view, queryClient } = renderTurn([image], {
    image: { status: "answered", content },
  });
  await view.findByText("scans/page-1.png");
  await openImageRow(view);
  expect(
    await view.findByText(messages.chat.toolCall.localOutput.arriving),
  ).toBeDefined();
  restore();
  expect(
    view.getByRole("button", { name: messages.common.tryAgain }),
  ).toBeDefined();
  queryClient.clear();
});

test("a step a fork has yet to copy says so", async () => {
  const content = { state: "not_copied" } as const;
  const restore = answeringStep(content);
  const { view, queryClient } = renderTurn([image], {
    image: { status: "answered", content },
  });
  await view.findByText("scans/page-1.png");
  await openImageRow(view);
  expect(
    await view.findByText(messages.chat.toolCall.localOutput.notCopied),
  ).toBeDefined();
  restore();
  queryClient.clear();
});

test("a stored turn groups by the link in each call's metadata, as the phone groups it, and never by a step's input", async () => {
  // The fixture the contract's and the phone's tests read too.
  const { view, queryClient } = renderTurn(fixtures.parts);
  await view.findByText("Check the lease");
  const inGroup = within(groupOf(view.container));
  expect(
    inGroup.getByText(`${String(fixtures.stepsOfSubagent.length)} steps`),
  ).toBeDefined();
  await act(async () => {
    fireEvent.click(inGroup.getByRole("button", { expanded: false }));
  });
  expect(inGroup.getByText("rg arrears")).toBeDefined();
  expect(inGroup.getByText("arrears cap")).toBeDefined();
  // A link only in a step's input names nothing: the step is on the turn.
  expect(inGroup.queryByText("ls drafts")).toBeNull();
  expect(view.getByText("ls drafts")).toBeDefined();
  queryClient.clear();
});

test("an open group, its step and a half-typed answer survive both message ids", async () => {
  const input = {
    analysis: "The draft depends on the side.",
    questions: [{ question: "Which side?", reason: "It decides the draft." }],
  };
  const parts = [
    subagent(done),
    read,
    {
      type: "tool-call",
      name: "ask-user",
      state: "complete",
      id: "call-ask",
      arguments: JSON.stringify(input),
      input,
      output: { answers: [{ answer: "Buyer", question: "Which side?" }] },
    },
  ];
  const activitySession = newActivitySession();
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    chatKeys.localRunStepOutput(keptKey(SUBAGENT)),
    NOT_STORED,
  );
  const transcript = (id: string) =>
    turnTree(queryClient, parts, false, false, id, activitySession);
  const stored = "check-stored";
  const again = "check-again";
  const view = render(transcript(stored));
  const toggle = (slot: string) =>
    view.container.querySelector<HTMLButtonElement>(
      `[data-slot="${slot}"] button[aria-expanded]`,
    ) ?? panic("missing disclosure");
  const group = toggle("chat-step-list");
  await act(async () => {
    fireEvent.click(group);
  });
  const nested = toggle("local-run-subagent");
  await act(async () => {
    fireEvent.click(nested);
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Edit answers" }));
  });
  const field = view.getByPlaceholderText("Your answer");
  fireEvent.change(field, { target: { value: "Sell" } });
  takeChatMessageRow({
    messageId: again,
    replacedId: stored,
    session: activitySession,
  });
  for (const message of [again, stored]) {
    view.rerender(transcript(message));
    expect(toggle("chat-step-list")).toBe(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(toggle("local-run-subagent")).toBe(nested);
    expect(nested.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByPlaceholderText("Your answer")).toHaveProperty(
      "value",
      "Sell",
    );
  }
  // Identical call ids in an unrelated answer must not inherit these choices.
  view.rerender(transcript("another-answer"));
  expect(toggle("chat-step-list").getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByPlaceholderText("Your answer")).toBeNull();
  fireEvent.click(toggle("chat-step-list"));
  expect(toggle("local-run-subagent").getAttribute("aria-expanded")).toBe(
    "false",
  );
  queryClient.clear();
});
