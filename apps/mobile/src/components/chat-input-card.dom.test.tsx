import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { isDisabledControl } from "@stll/ui/disabled-control";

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
const { ApprovalRow } = await import("@/components/chat-input-card");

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

/** The card of a call to `toolName`; the server answers what it keeps, or
 *  fails while it answers `null`. */
const showCard = async (
  toolName: string,
  kept: () =>
    ChatWaitingCallInput | null | Promise<ChatWaitingCallInput | null>,
) => {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (request: RequestInfo | URL) => {
      asked.push(new URL(new Request(request).url).pathname);
      const answer = await kept();
      return answer === null
        ? Response.json({}, { status: 500 })
        : Response.json(answer);
    },
    { preconnect: () => undefined },
  );
  const decided: boolean[] = [];
  let shownCount = 0;
  const input = { query: TYPED };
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
          <ApprovalRow
            approval={{
              call: {
                type: "tool-call",
                id: "call-1",
                name: toolName,
                arguments: JSON.stringify(input),
                input,
                state: "approval-requested",
              },
              input,
              interruptId: "interrupt-1",
              toolName,
            }}
            busy={false}
            decision={undefined}
            onDecide={(approved) => {
              decided.push(approved);
            }}
            onGranted={() => undefined}
            onShown={() => {
              shownCount += 1;
            }}
            source={testSource()}
            threadId={THREAD_ID}
          />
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
    timesShown: () => shownCount,
  };
};

const CONNECTOR_TOOL = "mcp__registry__search";

test("a connected service's call shows what it sends, not what the conversation shows", async () => {
  const { asked, container, decided, pressButton, timesShown } = await showCard(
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
  expect(timesShown()).toBe(1);
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([true]);
  expect(timesShown()).toBe(1);
});

test("a connected service's call is allowed only once what it sends is read, and denied before", async () => {
  let kept: ChatWaitingCallInput | null = null;
  const { button, container, decided, pressButton, timesShown } =
    await showCard(CONNECTOR_TOOL, () => kept);
  expect(container.textContent).not.toContain(TYPED);
  for (const allow of [
    messages.chat.approvalAllowOnce,
    messages.chat.approvalAllowInConversation,
    messages.chat.approvalAlwaysAllow,
  ]) {
    expect(isDisabledControl(button(allow))).toBe(true);
  }
  await pressButton(messages.chat.approvalDeny);
  expect(decided).toEqual([false]);

  kept = { type: "none" };
  await pressButton(messages.chat.retry);
  expect(container.textContent).toContain(TYPED);
  expect(timesShown()).toBe(0);
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([false, true]);
});

test("a connected service's call names itself and can be denied while what it sends loads", async () => {
  const kept = Promise.withResolvers<ChatWaitingCallInput>();
  const { button, container, decided, pressButton } = await showCard(
    CONNECTOR_TOOL,
    async () => await kept.promise,
  );
  expect(container.textContent).toContain(messages.chat.approvalTitle);
  expect(container.textContent.toLowerCase()).toContain("search");
  expect(container.textContent).not.toContain(TYPED);
  expect(isDisabledControl(button(messages.chat.approvalAllowOnce))).toBe(true);
  await pressButton(messages.chat.approvalDeny);
  expect(decided).toEqual([false]);

  await act(async () => {
    kept.resolve({ type: "none" });
    await kept.promise;
  });
  await pressButton(messages.chat.approvalAllowOnce);
  expect(decided).toEqual([false, true]);
});

test("a call of stella's own shows the conversation's arguments and reads nothing", async () => {
  const { asked, container, timesShown } = await showCard(
    "web_search",
    () => null,
  );
  expect(asked).toEqual([]);
  expect(timesShown()).toBe(0);
  expect(container.textContent).toContain(TYPED);
});
