import type { ReactNode } from "react";

import { afterAll, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { AnswerPendingInput } from "@/components/chat-input-card";
import type { Timer } from "@/connection/deadline";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import "@/test-support/device-modules";
import { manualTimer } from "@/test-support/manual-timer";
import { press, typeInto } from "@/test-support/press";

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
const { WAITING_CALL_READ_LIMIT_MS, WAITING_CALL_RETRY_LIMIT_MS } =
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

const answerArb = fc.constantFrom<keyof typeof ANSWERS>(
  "reading",
  "everything",
  "nothing",
  "an older server that does not say",
  "a failed read",
);

const arrivalArb: fc.Arbitrary<Arrival> = fc.record({
  answer: answerArb,
  at: fc.oneof(
    fc.integer({ min: 0, max: 2 * LIMIT }),
    fc.constantFrom(LIMIT - 1, LIMIT, LIMIT + 1),
  ),
  beforeLimit: fc.boolean(),
});

const pendingSteps = (calls: number) => ({
  type: "steps" as const,
  messageId: "message-1",
  parentRunId: null,
  runTarget: CHAT_CLOUD_RUN_TARGET,
  nestedInterrupts: new Set<string>(),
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
});

const CARDS = {
  chat: (calls: number, timer: Timer) => (
    <StepsCard
      busy={false}
      onAnswer={() => undefined}
      pending={pendingSteps(calls)}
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

type Look = { buttons: string[]; loaders: number };

/** What is read through several promises has arrived once this ends. */
const settle = async (happens: () => void) => {
  await act(async () => {
    happens();
    for (let turn = 0; turn < 20; turn += 1) {
      await Promise.resolve();
    }
  });
};

/** A card on screen whose server answers with `serve`. */
const openCard = async (
  card: (timer: Timer) => ReactNode,
  serve: (step: number) => Promise<Response>,
) => {
  const clock = manualTimer();
  globalThis.fetch = Object.assign(
    async (request: RequestInfo | URL) => {
      const { pathname } = new URL(new Request(request).url);
      return await serve(
        Number(/call-(?<index>\d+)/u.exec(pathname)?.[1] ?? "0"),
      );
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
  await settle(() => {
    root.render(
      <SessionProvider>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <CardDrafts>{card(clock.timer)}</CardDrafts>
        </IntlProvider>
      </SessionProvider>,
    );
  });
  return {
    advance: clock.advance,
    buttonsSaying: (label: string) =>
      [...container.querySelectorAll("button")].filter(
        ({ textContent }) => textContent === label,
      ),
    close: async () => {
      await act(async () => {
        root.unmount();
      });
      close();
    },
    container,
    /** The buttons in order; there is no layout here, so no positions. */
    look: (): Look => ({
      buttons: [...container.querySelectorAll("button")].map(
        (button) =>
          `${button.textContent}${button.getAttribute("aria-disabled") === "true" || button.disabled ? " (off)" : ""}`,
      ),
      loaders: container.querySelectorAll('[data-slot="loader"]').length,
    }),
  };
};

/** The buttons after each moment. */
const buttonsOverTime = async (
  card: keyof typeof CARDS,
  arrivals: readonly Arrival[],
) => {
  const answers = arrivals.map(() => Promise.withResolvers<Response>());
  const open = await openCard(
    (timer) => CARDS[card](arrivals.length, timer),
    async (step) => (await answers.at(step)?.promise) ?? Response.error(),
  );
  const seen: (Look & { at: number })[] = [];
  const look = (at: number) => {
    seen.push({ at, ...open.look() });
  };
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
    await settle(() => {
      // An answer that comes just before the limit is not held by the clock.
      if (at > LIMIT || (at === LIMIT && order > 0)) {
        open.advance(at);
      }
      happens();
    });
    look(at);
  }
  await open.close();
  return seen;
};

const arrivalsProperty = (card: keyof typeof CARDS, maxLength: number) =>
  fc.property(
    fc.array(arrivalArb, { minLength: 1, maxLength }),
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
  );

test("chat: a service's buttons come together by the limit and then stay", async () => {
  await assertProperty(
    "chat: a service's buttons come together by the limit and then stay",
    arrivalsProperty("chat", 3),
  );
});

test("run: a service's buttons come together by the limit and then stay", async () => {
  await assertProperty(
    "run: a service's buttons come together by the limit and then stay",
    arrivalsProperty("run", 1),
  );
});

const eventArb = fc.oneof(
  fc.record({ type: fc.constant("retry" as const), nth: fc.nat(2) }),
  // Any request may be answered, also one the card no longer waits for.
  fc.record({
    type: fc.constant("answer" as const),
    nth: fc.nat(8),
    answer: answerArb,
  }),
  fc.record({
    type: fc.constant("time" as const),
    ms: fc.oneof(
      fc.integer({ min: 1, max: 2 * WAITING_CALL_RETRY_LIMIT_MS }),
      fc.constantFrom(
        LIMIT,
        WAITING_CALL_RETRY_LIMIT_MS - 1,
        WAITING_CALL_RETRY_LIMIT_MS,
      ),
    ),
  }),
);

const AFTER_RETRY =
  "chat: buttons on screen never change, whenever a step is read again and answered";
test(AFTER_RETRY, async () => {
  await assertProperty(
    AFTER_RETRY,
    fc.property(
      fc.integer({ min: 1, max: 3 }),
      fc.array(eventArb, { minLength: 1, maxLength: 12 }),
      async (steps, events) => {
        const requests: PromiseWithResolvers<Response>[] = [];
        const open = await openCard(
          (timer) => CARDS.chat(steps, timer),
          async () => {
            const request = Promise.withResolvers<Response>();
            requests.push(request);
            return await request.promise;
          },
        );
        let now = 0;
        // Nothing is answered in time, so every step can be read again.
        const played = [
          { type: "time" as const, ms: LIMIT },
          { type: "retry" as const, nth: 0 },
          ...events,
        ];
        let before = open.look();
        for (const event of played) {
          now += event.type === "time" ? event.ms : 0;
          const time = now;
          await settle(() => {
            if (event.type === "time") {
              open.advance(time);
              return;
            }
            if (event.type === "answer") {
              requests.at(event.nth)?.resolve(ANSWERS[event.answer]());
              return;
            }
            const retry = open.buttonsSaying(messages.chat.retry).at(event.nth);
            if (retry) {
              press(retry);
            }
          });
          const after = open.look();
          if (before.buttons.length > 0 && after.buttons.length > 0) {
            expect(after.buttons).toEqual(before.buttons);
          }
          if (after.buttons.length === 0) {
            expect(after.loaders).toBe(1);
          }
          before = after;
        }
        // No wait outlasts its limit.
        await settle(() => {
          open.advance(now + WAITING_CALL_RETRY_LIMIT_MS);
        });
        expect(open.look().buttons.length).toBeGreaterThan(0);
        await open.close();
      },
    ),
  );
});

test("a step read again keeps what was answered and typed, and a retry that fails changes nothing", async () => {
  const sent: Parameters<AnswerPendingInput>[0][] = [];
  const requests: PromiseWithResolvers<Response>[] = [];
  const open = await openCard(
    (timer) => (
      <StepsCard
        busy={false}
        onAnswer={(answer) => {
          sent.push(answer);
        }}
        pending={{
          ...pendingSteps(2),
          asks: [
            {
              call: {
                type: "tool-call",
                id: "ask-1",
                name: "ask-user",
                arguments: "{}",
                state: "input-complete",
              },
              interruptId: "ask-1",
              questions: [{ question: "Which court?", reason: "" }],
            },
          ],
        }}
        source={testSource()}
        threadId={THREAD_ID}
        timer={timer}
      />
    ),
    async () => {
      const request = Promise.withResolvers<Response>();
      requests.push(request);
      return await request.promise;
    },
  );
  const { chat } = messages;
  const tap = async (label: string, nth: number) => {
    await settle(() => {
      press(open.buttonsSaying(label).at(nth));
    });
  };
  const field = () => open.container.querySelector("input, textarea");
  await settle(() => {
    requests.at(0)?.resolve(ANSWERS.reading());
  });
  await settle(() => {
    open.advance(LIMIT);
  });
  await tap(chat.approvalDeny, 0);
  await settle(() => {
    typeInto(field() ?? undefined, "The regional one");
  });
  const drawn = () => ({
    ...open.look(),
    // A chosen answer shows in its button's look.
    looks: [...open.container.querySelectorAll("button")].map(
      ({ className }) => className,
    ),
    text: open.container.textContent,
    typed: [
      ...open.container.querySelectorAll<HTMLInputElement>("input, textarea"),
    ].map(({ value }) => value),
  });
  const before = drawn();
  expect(before.typed).toEqual(["The regional one"]);
  expect(open.buttonsSaying(chat.retry)).toHaveLength(1);

  // One retry fails, the next is not answered in time.
  await tap(chat.retry, 0);
  expect(open.look()).toEqual({ buttons: [], loaders: 1 });
  expect(field()).toBeNull();
  await settle(() => {
    requests.at(2)?.resolve(ANSWERS["a failed read"]());
  });
  expect(drawn()).toEqual(before);
  await tap(chat.retry, 0);
  await settle(() => {
    open.advance(LIMIT + WAITING_CALL_RETRY_LIMIT_MS - 1);
  });
  expect(open.look()).toEqual({ buttons: [], loaders: 1 });
  await settle(() => {
    open.advance(LIMIT + WAITING_CALL_RETRY_LIMIT_MS);
  });
  expect(drawn()).toEqual(before);
  await settle(() => {
    requests.at(3)?.resolve(ANSWERS.everything());
  });
  expect(drawn()).toEqual(before);

  await tap(chat.retry, 0);
  await settle(() => {
    requests.at(4)?.resolve(ANSWERS.everything());
  });
  expect(open.buttonsSaying(chat.approvalAlwaysAllow)).toHaveLength(2);
  await tap(chat.approvalAllowOnce, 1);
  await tap(chat.submitAnswers, 0);
  expect(sent).toMatchObject([
    {
      type: "steps",
      allowed: { "interrupt-0": false, "interrupt-1": true },
      shown: ["interrupt-1"],
      asked: { "ask-1": { answers: [{ answer: "The regional one" }] } },
    },
  ]);
  await open.close();
});
