import { afterAll, afterEach, expect, test } from "bun:test";

import type { ChatLocalRunApprovalAsk } from "@stll/api-contract/chat-local-run-request";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { SessionProvider } = await import("@/connection/session-provider");
const { LocalRunRequestCard } =
  await import("@/components/local-run-request-card");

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

const LABELS = {
  once: messages.chat.approvalAllowOnce,
  conversation: messages.chat.approvalAllowInConversation,
  always: messages.chat.approvalAlwaysAllow,
};
const SERVICE_TOOL = "mcp__registry__send";

/** The card of a step the run asks about, and what it offers. */
const showCard = async (
  toolName: string,
  answer: Promise<Response> | Response,
  decisions: ChatLocalRunApprovalAsk["decisions"] = [
    "approve",
    "approve_for_session",
    "deny",
  ],
) => {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (request: RequestInfo | URL) => {
      const { pathname, search } = new URL(new Request(request).url);
      asked.push(`${pathname}${search}`);
      return (await answer).clone();
    },
    { preconnect: () => undefined },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <LocalRunRequestCard
            onAnswer={async () => ({ type: "answered" })}
            requests={[
              {
                requestId: "00000000-0000-4000-8000-0000000000b1",
                toolCallId: "call-1",
                status: "pending",
                ask: {
                  kind: "approval",
                  toolName,
                  toolNamedBy: "harness",
                  message: "Send",
                  input: {},
                  reason: null,
                  scope: { type: "unknown" },
                  approvalKind: "tool",
                  decisions,
                },
              },
            ]}
            source={testSource()}
            threadId="00000000-0000-7000-8000-0000000000a1"
          />
        </IntlProvider>
      </SessionProvider>,
    );
  });
  const offers = () => {
    const shown = new Set(
      [...container.querySelectorAll("button")].map(
        ({ textContent }) => textContent,
      ),
    );
    return {
      once: shown.has(LABELS.once),
      conversation: shown.has(LABELS.conversation),
      always: shown.has(LABELS.always),
    };
  };
  return { asked, offers };
};

const covers = (
  grantCovers: ChatWaitingCallInput["grantCovers"],
): ChatWaitingCallInput => ({
  type: "none",
  ...(grantCovers === undefined ? {} : { grantCovers }),
});

test("a service's step offers a standing answer only once the server says it would store one", async () => {
  const { promise, resolve } = Promise.withResolvers<Response>();
  const { asked, offers } = await showCard(SERVICE_TOOL, promise);
  expect(offers()).toEqual({ once: true, conversation: false, always: false });
  await act(async () => {
    resolve(Response.json(covers("reading")));
    await promise;
  });
  expect(offers()).toEqual({ once: true, conversation: true, always: true });
  expect(asked).toHaveLength(1);
  expect(asked.at(0)).toEndWith(`/input?toolName=${SERVICE_TOOL}`);
});

test.each([
  ["cannot be read", Response.json({}, { status: 500 })],
  ["does not say", Response.json(covers(undefined))],
])(
  "a service's step offers no standing answer while the server's answer %s",
  async (_name, answer) => {
    const { offers } = await showCard(SERVICE_TOOL, answer);
    expect(offers()).toEqual({
      once: true,
      conversation: false,
      always: false,
    });
  },
);

test("a service's step the server would not store keeps only the run's own answers", async () => {
  const answer = Response.json(covers("nothing"));
  const withSession = await showCard(SERVICE_TOOL, answer);
  expect(withSession.offers()).toEqual({
    once: true,
    conversation: true,
    always: false,
  });
  await unmount();
  const onceOnly = await showCard(SERVICE_TOOL, answer, ["approve", "deny"]);
  expect(onceOnly.offers()).toEqual({
    once: true,
    conversation: false,
    always: false,
  });
});

test("a step of stella's own offers its standing answers and asks nothing", async () => {
  const { asked, offers } = await showCard("fetch_url", Response.json({}));
  expect(offers()).toEqual({ once: true, conversation: true, always: true });
  expect(asked).toEqual([]);
});
