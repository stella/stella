import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient } from "@tanstack/react-query";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// The query client runs no refetch timer without a window.
GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { QueryClient: Client, QueryObserver } =
  await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { caseLawQueryExpansionOptions } =
  await import("@/features/case-law/queries/decisions");
const { chatThreadRecapOptions, chatThreadSuggestedPromptsOptions } =
  await import("@/features/chat/queries");
const { askAgainOnce, refusedReadData } =
  await import("@/lib/ai-execution/background-read");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { api } = await import("@/lib/api");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { toAPIError } = await import("@/lib/errors/api");
const { answerMarksOptions } =
  await import("@/lib/workspaces/queries/answer-marks");

const BUSY = {
  code: "action_concurrency_busy",
  message: "Too many actions are running.",
  hint: "Wait for an action to finish.",
  retryable: true,
  retryAfterMs: 1,
} as const;

const WORKSPACE_ID = "ws_background";
const generated = {
  activeOrganizationId: "org_background",
  enabled: true,
  lastMessageId: "message-1",
  threadRef: {
    scope: "global",
    threadId: toChatThreadId("thread-background"),
  },
} as const;

const recap = chatThreadRecapOptions(generated);
const prompts = chatThreadSuggestedPromptsOptions(generated);
const marks = answerMarksOptions(WORKSPACE_ID, "justification-1");
const expansion = caseLawQueryExpansionOptions({
  activeOrganizationId: "org_background",
  country: "CZE",
  onFailure: () => undefined,
  query: "vrácení kauce",
});

/** Answers the requests in turn, the last answer again for any further one. */
const answerInTurn = (...answers: (() => Response)[]) => {
  const requested: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        const answer = answers.at(requested.length) ?? answers.at(-1);
        requested.push(new URL(url).pathname);
        return await Promise.resolve(answer?.() ?? Response.error());
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return requested;
};
const busy = () => Response.json(BUSY, { status: 429 });

const noticesShown = () => spyOn(stellaToast, "add").mockReturnValue("notice");

beforeEach(() => {
  spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
});

afterEach(() => {
  mock.restore();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("a busy answer to a read nobody asked for", () => {
  for (const { name, path, read } of [
    {
      name: "recap",
      path: "/v1/chat/threads/thread-background/recap",
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(recap),
    },
    {
      name: "suggested prompts",
      path: "/v1/chat/threads/thread-background/suggested-prompts",
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(prompts),
    },
    {
      name: "answer marks",
      path: `/v1/workspaces/${WORKSPACE_ID}/bounding-boxes`,
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(marks),
    },
    {
      name: "search expansion",
      path: "/v1/case/decisions/search/expand",
      read: async (client: QueryClient): Promise<unknown> =>
        await client.query(expansion),
    },
  ]) {
    test(`shows no notice for the ${name}`, async () => {
      const notices = noticesShown();
      const requested = answerInTurn(busy);
      await read(new Client());
      expect(requested).toEqual([path]);
      expect(notices).not.toHaveBeenCalled();
    });
  }

  test("is still announced for an action the person started", async () => {
    const notices = noticesShown();
    answerInTurn(busy);
    await api.chat["improve-prompt"].post({
      prompt: "Shorten this",
      strategy: "structure",
      sendMode: CHAT_SEND_MODE.anonymized,
    });
    expect(notices).toHaveBeenCalledTimes(1);
  });
});

describe("a background read that came too early", () => {
  for (const { name, reply, answer, observe } of [
    {
      name: "recap",
      reply: { recap: "Where we left off" },
      answer: { recap: "Where we left off" },
      observe: (client: QueryClient, seen: (data: unknown) => void) =>
        new QueryObserver(client, recap).subscribe(({ data }) => seen(data)),
    },
    {
      name: "suggested prompts",
      reply: { prompts: ["Summarise the changes"] },
      answer: { prompts: ["Summarise the changes"] },
      observe: (client: QueryClient, seen: (data: unknown) => void) =>
        new QueryObserver(client, prompts).subscribe(({ data }) => seen(data)),
    },
    {
      name: "answer marks",
      reply: { boxes: [] },
      answer: { type: "none" },
      observe: (client: QueryClient, seen: (data: unknown) => void) =>
        new QueryObserver(client, marks).subscribe(({ data }) => seen(data)),
    },
  ]) {
    test(`asks for the ${name} once more while it is on screen`, async () => {
      const notices = noticesShown();
      const requested = answerInTurn(busy, () => Response.json(reply));
      const answered = Promise.withResolvers<undefined>();
      const leave = observe(new Client(), (data) => {
        if (Bun.deepEquals(data, answer)) {
          answered.resolve(undefined);
        }
      });
      await answered.promise;
      leave();
      expect(requested).toHaveLength(2);
      expect(notices).not.toHaveBeenCalled();
    });
  }

  test("stays silent after a second refusal, and never shows as loading again", async () => {
    const notices = noticesShown();
    const requested = answerInTurn(busy);
    const refusedTwice = Promise.withResolvers<undefined>();
    const loadingAfterAnswer: boolean[] = [];
    const observer = new QueryObserver(new Client(), recap);
    const leave = observer.subscribe(({ data, isLoading }) => {
      if (data !== undefined) {
        loadingAfterAnswer.push(isLoading);
      }
      if (observer.getCurrentQuery().state.dataUpdateCount === 2) {
        refusedTwice.resolve(undefined);
      }
    });
    await refusedTwice.promise;
    expect(askAgainOnce(observer.getCurrentQuery())).toBe(false);
    leave();
    expect(requested).toHaveLength(2);
    expect(loadingAfterAnswer).not.toContain(true);
    expect(notices).not.toHaveBeenCalled();
  });

  const refusal = (status: number, value: Record<string, unknown>) =>
    refusedReadData(toAPIError({ status, value }));

  test("waits as long as the server said, and only once", () => {
    const data = refusal(429, { ...BUSY, retryAfterMs: 90_000 });
    expect(askAgainOnce({ state: { data, dataUpdateCount: 1 } })).toBe(90_000);
    expect(askAgainOnce({ state: { data, dataUpdateCount: 2 } })).toBe(false);
  });

  test("is not sent again when a later one could not be let in", () => {
    for (const { status, value } of [
      {
        status: 403,
        value: { code: "action_not_enabled", message: "Not enabled" },
      },
      { status: 502, value: { message: "Unavailable" } },
    ]) {
      const data = refusal(status, { ...value, retryAfterMs: 90_000 });
      expect(data).toEqual({});
      expect(askAgainOnce({ state: { data, dataUpdateCount: 1 } })).toBe(false);
    }
  });
});
