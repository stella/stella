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
const DECISION_KEY = ["inbox", "decideSignal", SIGNAL];

const lostReply = () => {
  throw new TypeError("The reply was lost");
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
        unmount,
      };
    },
  };
};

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
