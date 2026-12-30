import { afterAll, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { Timer } from "@/connection/deadline";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import "@/test-support/device-modules";
import { manualTimer } from "@/test-support/manual-timer";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { SessionProvider } = await import("@/connection/session-provider");
const { openCardDrafts } = await import("@/test-support/card-drafts");
const { StepsCard } = await import("@/components/chat-input-card");
const { LocalRunRequestCard } =
  await import("@/components/local-run-request-card");
const { WAITING_CALL_READ_LIMIT_MS } =
  await import("@/components/use-waiting-call-read");

const previousFetch = globalThis.fetch;
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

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

const TOOL = "mcp__registry__search";
const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";
const REQUEST_ID = "00000000-0000-4000-8000-0000000000b1";
const LIMIT = WAITING_CALL_READ_LIMIT_MS;

const ANSWERS = {
  reading: () => Response.json({ type: "none", grantCovers: "reading" }),
  everything: () =>
    Response.json({
      type: "kept",
      input: { query: "Harbourline" },
      placeholders: "none",
      grantCovers: "everything",
    }),
  nothing: () => Response.json({ type: "none", grantCovers: "nothing" }),
  "an older server that does not say": () => Response.json({ type: "none" }),
  "a failed read": () => Response.json({}, { status: 500 }),
};

type Arrival = {
  answer: keyof typeof ANSWERS;
  at: number;
  /** Which comes first when the answer arrives exactly at the limit. */
  beforeLimit: boolean;
};

const arrivalArb: fc.Arbitrary<Arrival> = fc.record({
  answer: fc.constantFrom(
    "reading",
    "everything",
    "nothing",
    "an older server that does not say",
    "a failed read",
  ),
  at: fc.oneof(
    fc.integer({ min: 0, max: 2 * LIMIT }),
    fc.constantFrom(LIMIT - 1, LIMIT, LIMIT + 1),
  ),
  beforeLimit: fc.boolean(),
});

const CARDS = {
  chat: (calls: number, timer: Timer) => (
    <StepsCard
      busy={false}
      onAnswer={() => undefined}
      pending={{
        type: "steps",
        messageId: "message-1",
        parentRunId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        nestedInterrupts: new Set(),
        approvals: Array.from({ length: calls }, (_, index) => ({
          call: {
            type: "tool-call" as const,
            id: `call-${String(index)}`,
            name: TOOL,
            arguments: "{}",
            input: {},
            state: "approval-requested" as const,
          },
          input: {},
          interruptId: `interrupt-${String(index)}`,
          toolName: TOOL,
        })),
        asks: [],
        documents: [],
      }}
      source={testSource()}
      threadId={THREAD_ID}
      timer={timer}
    />
  ),
  // The run on the person's computer asks about one step at a time.
  run: (_calls: number, timer: Timer) => (
    <LocalRunRequestCard
      onAnswer={async () => ({ type: "answered" })}
      requests={[
        {
          requestId: REQUEST_ID,
          toolCallId: "call-0",
          status: "pending",
          ask: {
            kind: "approval",
            toolName: TOOL,
            toolNamedBy: "harness",
            message: "Search",
            input: {},
            reason: null,
            scope: { type: "unknown" },
            approvalKind: "tool",
            decisions: ["approve", "approve_for_session", "deny"],
          },
        },
      ]}
      source={testSource()}
      threadId={THREAD_ID}
      timer={timer}
    />
  ),
};

/** The buttons after each moment, in order; no layout, so no positions. */
const buttonsOverTime = async (
  card: keyof typeof CARDS,
  arrivals: readonly Arrival[],
) => {
  const clock = manualTimer();
  const answers = arrivals.map(() => Promise.withResolvers<Response>());
  globalThis.fetch = Object.assign(
    async (request: RequestInfo | URL) => {
      const { pathname } = new URL(new Request(request).url);
      const index = Number(/call-(?<index>\d+)/u.exec(pathname)?.[1] ?? "0");
      return (await answers.at(index)?.promise) ?? Response.error();
    },
    { preconnect: () => undefined },
  );
  const { CardDrafts, close } = await openCardDrafts({
    fresh: false,
    matterId: undefined,
    session,
    threadId: THREAD_ID,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const seen: { at: number; buttons: string[]; loaders: number }[] = [];
  const look = (at: number) => {
    seen.push({
      at,
      buttons: [...container.querySelectorAll("button")].map(
        (button) =>
          `${button.textContent}${button.getAttribute("aria-disabled") === "true" || button.disabled ? " (off)" : ""}`,
      ),
      loaders: container.querySelectorAll('[data-slot="loader"]').length,
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <CardDrafts>{CARDS[card](arrivals.length, clock.timer)}</CardDrafts>
        </IntlProvider>
      </SessionProvider>,
    );
  });
  look(-1);
  const moments = [
    ...arrivals.map(({ answer, at, beforeLimit }, index) => ({
      at,
      order: beforeLimit ? 0 : 2,
      happens: () => {
        answers.at(index)?.resolve(ANSWERS[answer]());
      },
    })),
    { at: LIMIT, order: 1, happens: () => undefined },
  ].toSorted((a, b) => a.at - b.at || a.order - b.order);
  for (const { at, order, happens } of moments) {
    await act(async () => {
      // An answer that comes just before the limit is not held by the clock.
      if (at > LIMIT || (at === LIMIT && order > 0)) {
        clock.advance(at);
      }
      happens();
      // The answer is read through several promises.
      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }
    });
    look(at);
  }
  await act(async () => {
    root.unmount();
  });
  close();
  return seen;
};

for (const card of ["chat", "run"] as const) {
  const name = `${card}: a service's buttons come together by the limit and then stay`;
  test(name, async () => {
    await assertProperty(
      name,
      fc.property(
        fc.array(arrivalArb, {
          minLength: 1,
          maxLength: card === "chat" ? 3 : 1,
        }),
        async (arrivals) => {
          const seen = await buttonsOverTime(card, arrivals);
          const first = seen.findIndex(({ buttons }) => buttons.length > 0);
          expect(first).toBeGreaterThan(0);
          for (const { buttons, loaders } of seen.slice(0, first)) {
            expect(buttons).toEqual([]);
            expect(loaders).toBe(1);
          }
          for (const later of seen.slice(first)) {
            expect(later.buttons).toEqual(seen.at(first)?.buttons ?? []);
          }
          const lastAnswer = Math.max(...arrivals.map(({ at }) => at));
          expect(seen.at(first)?.at).toBe(Math.min(lastAnswer, LIMIT));
        },
      ),
    );
  });
}
