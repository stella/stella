import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SUGGESTION_KIND } from "@stll/api-contract/signals";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox" });
const originalFetch = globalThis.fetch;
const { createElement } = await import("react");
const { cleanup, renderHook } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useIdempotentSignalActions } = await import("./signal-actions");

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});
afterAll(async () => unregisterDomEnvironment());

const SIGNAL = "00000000-0000-4000-8000-000000000401";
const COLLEAGUE = "00000000-0000-4000-8000-000000000404";
const OTHER_COLLEAGUE = "00000000-0000-4000-8000-000000000405";
const DECISION_KEY = ["inbox", "decideSignal", SIGNAL];

const STEP = { assign: "assignments", accept: "acceptances" } as const;
type Step = (typeof STEP)[keyof typeof STEP];
type Fault = { step: Step; answer: () => Response };

const lostReply = () => {
  throw new TypeError("The reply was lost");
};
const refused = () =>
  Response.json({ message: "Not a member" }, { status: 400 });

/** Answers every request, the first one of the faulty step with its fault. */
const serve = (fault: Fault) => {
  const sent: { step: string | undefined; key: string | null }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const step = new URL(request.url).pathname.split("/").at(-1);
      const first = !sent.some((earlier) => earlier.step === step);
      sent.push({ step, key: request.headers.get("Idempotency-Key") });
      return await Promise.resolve(
        first && step === fault.step ? fault.answer() : Response.json({}),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  return sent;
};

/** One tab: its cards come and go, its query client stays. */
const openTab = () => {
  const client = new QueryClient();
  return {
    mountCard: () => {
      const { result, unmount } = renderHook(
        () => useIdempotentSignalActions(DECISION_KEY),
        {
          wrapper: ({ children }) =>
            createElement(QueryClientProvider, { client }, children),
        },
      );
      return {
        accept: async (dueDate: string) =>
          await result.current.acceptSignal({
            signalId: SIGNAL,
            suggestionKind: SUGGESTION_KIND.CREATE_TASK,
            dueDate,
          }),
        undo: async () =>
          await result.current.reopenSignal({ signalId: SIGNAL }),
        assign: async (assigneeUserId = COLLEAGUE) => {
          const assigned = await result.current.assignAndAcceptSignal({
            signalId: SIGNAL,
            assigneeUserId,
          });
          return assigned.isErr() ? "failed" : "stored";
        },
        unmount,
      };
    },
  };
};

test("assigning again after its second reply was lost repeats both requests", async () => {
  const sent = serve({ step: STEP.accept, answer: lostReply });
  const card = openTab().mountCard();

  expect(await card.assign()).toBe("failed");
  expect(await card.assign()).toBe("stored");

  const [assigned, accepted, ...repeated] = sent;
  expect([assigned?.step, accepted?.step]).toEqual([STEP.assign, STEP.accept]);
  expect(assigned?.key).toBeTruthy();
  expect(assigned?.key).not.toBe(accepted?.key ?? null);
  expect(repeated).toEqual(sent.slice(0, 2));
});

test("a card mounted again repeats the same requests", async () => {
  const sent = serve({ step: STEP.accept, answer: lostReply });
  const tab = openTab();
  const first = tab.mountCard();
  expect(await first.assign()).toBe("failed");
  first.unmount();

  expect(await tab.mountCard().assign()).toBe("stored");
  expect(sent).toHaveLength(4);
  expect(sent.slice(2)).toEqual(sent.slice(0, 2));
});

test("a refused assignment accepts nothing", async () => {
  const sent = serve({ step: STEP.assign, answer: refused });
  const card = openTab().mountCard();
  expect(await card.assign()).toBe("failed");
  expect(sent.map(({ step }) => step)).toEqual([STEP.assign]);
});

test("another choice after a failed one is another request", async () => {
  const sent = serve({ step: STEP.accept, answer: lostReply });
  const card = openTab().mountCard();
  expect(await card.assign()).toBe("failed");
  expect(await card.assign(OTHER_COLLEAGUE)).toBe("stored");
  expect(sent).toHaveLength(4);
  expect(new Set(sent.map(({ key }) => key)).size).toBe(4);
});

test("accept sends the chosen calendar date and Undo replays its own receipt after a lost reply", async () => {
  const writes: { path: string; body: string; key: string | null }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      writes.push({
        path: new URL(request.url).pathname,
        body: await request.text(),
        key: request.headers.get("Idempotency-Key"),
      });
      return writes.length === 2 ? lostReply() : Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
  const tab = openTab();
  const card = tab.mountCard();
  expect((await card.accept("2027-01-08")).isOk()).toBe(true);
  expect((await card.undo()).isErr()).toBe(true);
  card.unmount();
  expect((await tab.mountCard().undo()).isOk()).toBe(true);
  const [accepted, undo, retry] = writes;
  expect(accepted?.path).toBe(`/v1/signals/${SIGNAL}/acceptances`);
  expect(JSON.parse(accepted?.body ?? "null")).toEqual({
    suggestionKind: "create-task",
    dueDate: "2027-01-08",
  });
  expect(undo?.path).toBe(`/v1/signals/${SIGNAL}/reopenings`);
  expect(undo?.key).toBeTruthy();
  expect(undo?.key).not.toBe(accepted?.key ?? null);
  expect(retry).toEqual(undo);
});
