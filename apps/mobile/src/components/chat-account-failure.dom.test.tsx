import type { ReactElement, ReactNode } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as v from "valibot";

import { aiRunFailure } from "@stll/api-contract/ai-errors";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";
const TURN_ID = "00000000-0000-7000-8000-0000000000b1";
const session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  clientId: "client-1",
  resource: "https://stella.example.test/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
device.session = session;

/** What the server answers, by the path asked; a test sets it. */
let answer: (pathname: string) => Response = () =>
  new Response(null, { status: 503 });
// Before the app's modules: the restored sign-in keeps the fetch it finds.
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const { pathname } = new URL(new Request(input).url);
    return await Promise.resolve(
      pathname === "/oauth2/token"
        ? Response.json({
            access_token: "access-1",
            expires_in: 3600,
            token_type: "Bearer",
          })
        : answer(pathname),
    );
  },
  { preconnect: () => undefined },
);

type RowsProps = {
  data?: readonly unknown[];
  ListHeaderComponent?: ReactNode;
  renderItem: (row: { index: number; item: unknown }) => ReactElement;
};
// The thread's rows and its end, and the reading direction a step's icon
// follows, which the device's stub leaves out.
const native = await import("react-native");
void mock.module("react-native", () => ({
  ...native,
  I18nManager: { isRTL: false },
  FlatList: ({ data = [], ListHeaderComponent, renderItem }: RowsProps) => (
    <div>
      {ListHeaderComponent}
      {data.map((item, index) => renderItem({ index, item }))}
    </div>
  ),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider } = await import("@/components/changes");
const { RoleProvider } = await import("@/components/role");
const { ChatThreadView } = await import("@/components/chat-thread-view");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

const testSource = () => {
  const store = createSessionStore({
    read: async () => session,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => new Response(null, { status: 500 }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session,
    store,
    generation: store.generation(),
  });
};

const { accountFailure, failure } = messages.chat;
const FAILURES = [
  {
    kind: "provider_billing",
    named: accountFailure.billing.replace("{provider}", "OpenAI"),
    general: failure.sendErrorProviderBilling,
  },
  {
    kind: "provider_credentials_rejected",
    named: accountFailure.key.replace("{provider}", "OpenAI"),
    general: failure.sendErrorProviderCredentialsRejected,
  },
] as const;

type Kind = (typeof FAILURES)[number]["kind"];
const PROVIDER_WORDS = "The provider's own words";
const diagnostic = (provider: string) => ({
  provider,
  code: null,
  message: PROVIDER_WORDS,
});

const page = (messageList: readonly unknown[], activeTurnId: string | null) =>
  Response.json({
    messages: messageList,
    olderCursor: null,
    activeTurnId,
    usedAnonymization: false,
    access: { type: "owner", sharing: "private" },
    authorship: { type: "owner" },
    runTarget: { kind: "cloud", approvals: "ask" },
    runTargetSource: "last_choice",
  });
const ASKED = {
  id: "u1",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  parts: [{ type: "text", content: "Sum it up" }],
};

type RefusedChat = { kind: Kind; provider: string };

/** A chat whose stored answer the provider refused. */
const stored = ({ kind, provider }: RefusedChat) =>
  page(
    [
      ASKED,
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:01.000Z",
        parts: [],
        metadata: {
          turnOutcome: {
            type: "failed",
            error: kind,
            providerDiagnostic: diagnostic(provider),
          },
        },
      },
    ],
    null,
  );

/**
 * A chat whose answer is still arriving, and then refused; the thread cannot
 * be read again, so the refusal stands as it arrived.
 */
const streamed = ({ kind, provider }: RefusedChat) => {
  device.openEventStream = async () =>
    await Promise.resolve(
      new Response(
        `id: 1\ndata: ${JSON.stringify({
          type: "RUN_ERROR",
          ...aiRunFailure(kind),
          metadata: { providerDiagnostic: diagnostic(provider) },
        })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
  return page([ASKED], TURN_ID);
};

/** Presses the innermost element that reads `label`. */
const press = (container: Element, label: string) => {
  const pressable = v.object({ onPress: v.function() });
  const handler = [...container.querySelectorAll("*")]
    .filter(({ textContent }) => textContent === label)
    .flatMap((element) => Object.entries(element))
    .flatMap(([key, props]) => {
      const parsed = v.safeParse(pressable, props);
      return key.startsWith("__reactProps$") && parsed.success
        ? [parsed.output.onPress]
        : [];
    })
    .at(-1);
  (handler ?? panic(`Nothing to press reads ${label}`))();
};

const show = async (chat: Response, role: string) => {
  const reads = [chat];
  answer = (pathname) => {
    if (pathname === "/v1/me/role") {
      return Response.json({ role });
    }
    if (pathname.endsWith(`/turns/${TURN_ID}/resume`)) {
      return Response.json({ type: "running" });
    }
    const read = pathname.endsWith(`/threads/${THREAD_ID}/messages`)
      ? reads.shift()
      : undefined;
    return read ?? new Response(null, { status: 503 });
  };
  const source = testSource();
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <SessionProvider>
          <ChangesProvider>
            <RoleProvider>
              <ChatThreadView
                dictated={undefined}
                fresh={false}
                matterId={undefined}
                shareId={undefined}
                source={source}
                threadId={THREAD_ID}
              />
            </RoleProvider>
          </ChangesProvider>
        </SessionProvider>
      </IntlProvider>,
    );
  });
  return container;
};

for (const [arrival, chat] of [
  ["stored", stored],
  ["streamed", streamed],
] as const) {
  for (const { general, kind, named } of FAILURES) {
    test.each([
      { role: "owner", provider: "openai", says: named },
      { role: "member", provider: "openai", says: general },
      { role: "owner", provider: "some-new-provider", says: general },
    ])(
      `a ${arrival} ${kind} names the provider only to whom may act on it ($role, $provider)`,
      async ({ provider, role, says }) => {
        const container = await show(chat({ kind, provider }), role);
        const text = container.textContent;
        expect({
          named: text.includes(named),
          general: text.includes(general),
        }).toEqual({ named: says === named, general: says === general });
        expect(text).not.toContain(PROVIDER_WORDS);
        // Only what is replaced in the AI settings says where they are.
        expect(text.includes(accountFailure.whereToChange)).toBe(
          says === named && kind === "provider_credentials_rejected",
        );
      },
    );
  }
}

const DELETE_CALL = {
  type: "tool-call",
  id: "call-delete",
  name: "mcp__external__delete_file",
};
const SEARCH_CALL = {
  type: "tool-call",
  id: "call-search",
  name: "web_search",
};
const READ_CALL = {
  type: "tool-call",
  id: "call-read",
  name: "list_templates",
  state: "complete",
  output: {},
};
const { emptyReply, tool } = messages.chat;
const DELETE = "Delete file (External)";

test.each([
  {
    says: emptyReply.done.replace("{done}", () => DELETE),
    parts: [READ_CALL, { ...DELETE_CALL, state: "complete", output: {} }],
  },
  {
    says: emptyReply.unknown.replace("{unknown}", () => tool.web_search),
    parts: [{ ...SEARCH_CALL, state: "error", output: { error: "No answer" } }],
  },
  {
    says: emptyReply.done.replace(
      "{done}",
      () => `${DELETE}, ${tool.web_search}`,
    ),
    parts: [DELETE_CALL, SEARCH_CALL].map((call) => ({
      ...call,
      state: "complete",
      output: {},
    })),
  },
  { says: failure.sendErrorEmptyCompletion, parts: [READ_CALL] },
])("a stored empty answer says beside its retry: $says", async (turn) => {
  const container = await show(
    page(
      [
        ASKED,
        {
          id: "a1",
          role: "assistant",
          createdAt: "2026-01-01T00:00:01.000Z",
          parts: turn.parts,
          metadata: {
            turnOutcome: { type: "failed", error: "empty_completion" },
          },
        },
      ],
      null,
    ),
    "member",
  );
  expect(container.textContent).toContain(turn.says);
  expect(container.textContent).toContain(messages.chat.resend);
});

test("an empty answer that has just arrived says what its turn did", async () => {
  const events = [
    {
      type: "TOOL_CALL_START",
      toolCallId: DELETE_CALL.id,
      toolCallName: DELETE_CALL.name,
    },
    { type: "TOOL_CALL_END", toolCallId: DELETE_CALL.id },
    { type: "TOOL_CALL_RESULT", toolCallId: DELETE_CALL.id, content: "{}" },
    { type: "RUN_ERROR", ...aiRunFailure("empty_completion") },
  ];
  device.openEventStream = async () =>
    await Promise.resolve(
      new Response(
        events
          .map(
            (event, index) =>
              `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
  const container = await show(page([ASKED], TURN_ID), "member");
  expect(container.textContent).toContain(
    emptyReply.done.replace("{done}", () => DELETE),
  );
});

test("an answer that continues an allowed call names it, and what ran before", async () => {
  const stepOf = (id: string) => ({
    stellaStepId: id,
    stellaToolExecutor: "server",
  });
  const paused = {
    id: "00000000-0000-7000-8000-0000000000c1",
    role: "assistant",
    createdAt: "2026-01-01T00:00:01.000Z",
    parts: [
      {
        ...SEARCH_CALL,
        arguments: "{}",
        input: {},
        state: "complete",
        output: {},
        metadata: stepOf("step-1"),
      },
      {
        ...DELETE_CALL,
        arguments: "{}",
        input: {},
        state: "approval-requested",
        approval: { id: engineApprovalId(DELETE_CALL.id), needsApproval: true },
        metadata: stepOf("step-2"),
      },
    ],
    metadata: {
      turnOutcome: {
        type: "awaiting-user",
        interaction: { type: "tool-approval", toolCallId: DELETE_CALL.id },
      },
      resumeSnapshot: {
        resumeState: { threadId: THREAD_ID, runId: "run-1" },
        pendingInterrupts: [
          {
            id: engineApprovalId(DELETE_CALL.id),
            reason: "tool_call",
            toolCallId: DELETE_CALL.id,
            metadata: { kind: "approval" },
          },
        ],
      },
    },
  };
  // The thread cannot be read again, so the notice stands as it arrived.
  device.openEventStream = async () =>
    await Promise.resolve(
      new Response(
        [
          {
            type: "TOOL_CALL_RESULT",
            toolCallId: DELETE_CALL.id,
            content: "{}",
          },
          { type: "RUN_ERROR", ...aiRunFailure("empty_completion") },
        ]
          .map(
            (event, index) =>
              `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
        {
          headers: {
            "Content-Type": "text/event-stream",
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
          },
        },
      ),
    );
  const container = await show(page([ASKED, paused], null), "member");
  expect(container.textContent).toContain(DELETE);
  expect(container.textContent).not.toContain("Mcp external");
  await act(async () => {
    press(container, messages.chat.approvalAllowOnce);
  });
  expect(container.textContent).toContain(
    emptyReply.done.replace("{done}", () => `${tool.web_search}, ${DELETE}`),
  );
});
