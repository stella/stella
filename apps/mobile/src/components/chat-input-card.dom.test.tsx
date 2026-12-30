import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { ANNOUNCED_REQUEST_FIELDS } from "@stll/api-contract/announced-request-fields";
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { isDisabledControl } from "@stll/ui/disabled-control";

import { createServerRequestFields } from "@/connection/server-request-fields";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import "@/test-support/device-modules";
import { press } from "@/test-support/press";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { SessionProvider } = await import("@/connection/session-provider");
const { openCardDrafts } = await import("@/test-support/card-drafts");
const { StepsCard } = await import("@/components/chat-input-card");

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";
const TYPED = "Tomáš Vrbický";

const session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  revocationEndpoint: "https://stella.example.test/oauth2/revoke",
  resource: "https://stella.example.test/v1",
  clientId: "client-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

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

const previousFetch = globalThis.fetch;
let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A server without the route answers it with 404, and says in its public
 *  capabilities what it takes. */
type AnswersNoRoute = { capabilities: Response };

/** The card of a call to `toolName`; the server answers what it keeps, or
 *  fails while it answers `null`. */
const showCard = async (
  toolName: string,
  kept: () =>
    | AnswersNoRoute
    | ChatWaitingCallInput
    | null
    | Promise<ChatWaitingCallInput | null>,
  {
    query = TYPED,
    source = testSource(),
  }: {
    /** `null` for a call that came without arguments. */
    query?: string | null;
    source?: ReturnType<typeof testSource>;
  } = {},
) => {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (request: RequestInfo | URL) => {
      asked.push(new URL(new Request(request).url).pathname);
      const answer = await kept();
      if (answer !== null && "capabilities" in answer) {
        return asked.at(-1) === "/v1/auth/capabilities"
          ? answer.capabilities.clone()
          : new Response("NOT_FOUND", { status: 404 });
      }
      return answer === null
        ? Response.json({}, { status: 500 })
        : Response.json(answer);
    },
    { preconnect: () => undefined },
  );
  const decided: boolean[] = [];
  let shown: readonly string[] = [];
  const input = query === null ? undefined : { query };
  const { CardDrafts, close } = await openCardDrafts({
    fresh: false,
    matterId: undefined,
    session,
    threadId: THREAD_ID,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    close();
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <CardDrafts>
            <StepsCard
              busy={false}
              onAnswer={(answer) => {
                if (answer.type === "steps") {
                  decided.push(answer.allowed["interrupt-1"] === true);
                  shown = answer.shown;
                }
              }}
              pending={{
                type: "steps",
                ...PAUSE,
                approvals: [
                  {
                    call: {
                      type: "tool-call",
                      id: "call-1",
                      name: toolName,
                      arguments:
                        input === undefined ? "" : JSON.stringify(input),
                      ...(input === undefined ? {} : { input }),
                      state: "approval-requested" as const,
                    },
                    input,
                    interruptId: "interrupt-1",
                    toolName,
                  },
                ],
              }}
              source={source}
              threadId={THREAD_ID}
            />
          </CardDrafts>
        </IntlProvider>
      </SessionProvider>,
    );
  });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    ) ?? panic(`No button says ${label}`);
  const pressButton = async (label: string) => {
    expect(isDisabledControl(button(label))).toBe(false);
    await act(async () => {
      press(button(label));
    });
  };
  return {
    asked,
    button,
    container,
    decided,
    pressButton,
    says: (label: string) =>
      [...container.querySelectorAll("button")].some(
        ({ textContent }) => textContent === label,
      ),
    /** The calls whose kept input the last answer says was on screen. */
    shown: () => shown,
  };
};

const PAUSE = {
  messageId: "message-1",
  parentRunId: null,
  runTarget: CHAT_CLOUD_RUN_TARGET,
  asks: [],
  documents: [],
  nestedInterrupts: new Set<string>(),
};

const CONNECTOR_TOOL = "mcp__registry__search";

test("a connected service's call shows what it sends, not what the conversation shows", async () => {
  const { asked, container, decided, pressButton, shown } = await showCard(
    CONNECTOR_TOOL,
    () => ({
      type: "kept",
      input: { query: "[PERSON_2]" },
      placeholders: "some",
    }),
  );
  expect(asked).toEqual([
    `/v1/chat/threads/${THREAD_ID}/waiting-calls/call-1/input`,
  ]);
  expect(container.textContent).toContain("[PERSON_2]");
  expect(container.textContent).toContain(
    messages.chat.approvalPlaceholders.replace("{placeholder}", "[PERSON_1]"),
  );
  expect(container.textContent).not.toContain(TYPED);
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([true]);
  expect(shown()).toEqual(["interrupt-1"]);
});

test("a connected service's call is allowed only once what it sends is read, and denied before", async () => {
  let kept: ChatWaitingCallInput | null = null;
  const { button, container, decided, pressButton, says, shown } =
    await showCard(CONNECTOR_TOOL, () => kept);
  expect(container.textContent).not.toContain(TYPED);
  expect(isDisabledControl(button(messages.chat.approvalAllowOnce))).toBe(true);
  expect(says(messages.chat.approvalAlwaysAllow)).toBe(false);
  await pressButton(messages.chat.approvalDeny);
  expect(decided).toEqual([false]);

  kept = { type: "none" };
  await pressButton(messages.chat.retry);
  expect(container.textContent).toContain(TYPED);
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([false, true]);
  expect(shown()).toEqual([]);
});

const announcing = () => ({
  ...testSource(),
  requestFields: createServerRequestFields({
    fetch: async (url, init) => await globalThis.fetch(url, init),
    serverUrl: "https://stella.example.com",
  }),
});

test.each([
  ["names no fields", {}],
  ["names other fields", { requestFields: ["chat.expectedThread"] }],
])(
  "a connected service's call on a server that has nothing to read and %s is allowed as the conversation shows it",
  async (_name, capabilities) => {
    const { container, decided, pressButton, shown } = await showCard(
      CONNECTOR_TOOL,
      () => ({ capabilities: Response.json(capabilities) }),
      { source: announcing() },
    );
    expect(container.textContent).toContain(TYPED);
    await pressButton(messages.chat.approvalAllowOnce);
    expect(decided).toEqual([true]);
    expect(shown()).toEqual([]);
  },
);

test.each([
  [
    "answers what it keeps",
    () => Response.json({ requestFields: [...ANNOUNCED_REQUEST_FIELDS] }),
  ],
  ["cannot be asked", () => Response.json({}, { status: 503 })],
])(
  "a connected service's call that is not found on a server that %s stays unread",
  async (_name, capabilities) => {
    const { button, container } = await showCard(
      CONNECTOR_TOOL,
      () => ({ capabilities: capabilities() }),
      { source: announcing() },
    );
    expect(container.textContent).not.toContain(TYPED);
    expect(isDisabledControl(button(messages.chat.approvalAllowOnce))).toBe(
      true,
    );
  },
);

test("a connected service's call names itself and offers no button until the server answers", async () => {
  const kept = Promise.withResolvers<ChatWaitingCallInput>();
  const { container, decided, pressButton } = await showCard(
    CONNECTOR_TOOL,
    async () => await kept.promise,
  );
  expect(container.textContent).toContain(messages.chat.approvalTitle);
  expect(container.textContent.toLowerCase()).toContain("search");
  expect(container.textContent).not.toContain(TYPED);
  expect(container.querySelectorAll("button")).toHaveLength(0);

  await act(async () => {
    kept.resolve({ type: "none" });
    await kept.promise;
  });
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([true]);
});

test("a connected service's call without arguments shows what is kept for it, or offers to read it again", async () => {
  let fails = true;
  const { button, container, pressButton, shown } = await showCard(
    CONNECTOR_TOOL,
    () =>
      fails
        ? null
        : {
            type: "kept",
            input: { query: "Harbourline" },
            placeholders: "none",
          },
    { query: null },
  );
  expect(isDisabledControl(button(messages.chat.approvalAllowOnce))).toBe(true);
  fails = false;
  await pressButton(messages.chat.retry);
  expect(container.textContent).toContain("Harbourline");
  expect(isDisabledControl(button(messages.chat.approvalAllowOnce))).toBe(
    false,
  );
  await pressButton(messages.chat.approvalAllowOnce);
  expect(shown()).toEqual(["interrupt-1"]);
});

test("a connected service's call with nothing kept shows an argument of any length whole", async () => {
  const query = `${"x".repeat(299)}y`;
  const { container } = await showCard(
    CONNECTOR_TOOL,
    () => ({ type: "none" }),
    { query },
  );
  expect(container.textContent).toContain(query);
});

const STANDING_ANSWERS = [
  messages.chat.approvalAllowInConversation,
  messages.chat.approvalAlwaysAllow,
];

test.each(["reading", "everything"] as const)(
  "a connected service's call offers standing answers where one covers %s",
  async (grantCovers) => {
    const { says } = await showCard(CONNECTOR_TOOL, () => ({
      type: "none",
      grantCovers,
    }));
    expect(STANDING_ANSWERS.map(says)).toEqual([true, true]);
  },
);

test.each([
  ["the server says it covers nothing", { grantCovers: "nothing" }],
  ["the server does not say", {}],
] as const)(
  "a connected service's call offers no standing answer where %s",
  async (_name, covered) => {
    const { decided, pressButton, says } = await showCard(
      CONNECTOR_TOOL,
      () => ({
        type: "none",
        ...covered,
      }),
    );
    expect(STANDING_ANSWERS.map(says)).toEqual([false, false]);
    await pressButton(messages.chat.approvalAllowOnce);
    expect(decided).toEqual([true]);
  },
);

test("a call of stella's own shows the conversation's arguments and reads nothing", async () => {
  const { asked, container, shown } = await showCard("web_search", () => null);
  expect(asked).toEqual([]);
  expect(shown()).toEqual([]);
  expect(container.textContent).toContain(TYPED);
});
