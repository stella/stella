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
const {
  chatThreadRecapOptions,
  chatThreadSuggestedPromptsOptions,
  invalidateChatThread,
} = await import("@/features/chat/queries");
const { askAgainOnce, keepAnswerOnRefusal } =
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

  test("stops after a second refusal until the chat is refreshed again", async () => {
    const notices = noticesShown();
    const answer = { recap: "Where we left off" };
    const requested = answerInTurn(() => Response.json(answer), busy);
    const client = new Client();
    const observer = new QueryObserver(client, recap);
    let settled = Promise.withResolvers<undefined>();
    let settlesAt = 1;
    const leave = observer.subscribe(() => {
      const { dataUpdateCount, fetchStatus } = observer.getCurrentQuery().state;
      if (dataUpdateCount === settlesAt && fetchStatus === "idle") {
        settled.resolve(undefined);
      }
    });
    await settled.promise;
    // Every refresh is refused, asked again once and refused again.
    for (const requestsByThen of [3, 5]) {
      settled = Promise.withResolvers<undefined>();
      settlesAt = requestsByThen;
      await invalidateChatThread({
        queryClient: client,
        threadRef: generated.threadRef,
      });
      await settled.promise;
      expect(askAgainOnce(observer.getCurrentQuery())).toBe(false);
      expect(requested).toHaveLength(requestsByThen);
      expect(observer.getCurrentResult().data).toEqual(answer);
    }
    leave();
    expect(notices).not.toHaveBeenCalled();
  });

  test("gives a refresh refused during the wait an ask of its own", async () => {
    const answer = { recap: "Where we left off" };
    const requested = answerInTurn(
      () => Response.json({ ...BUSY, retryAfterMs: 90_000 }, { status: 429 }),
      busy,
      () => Response.json(answer),
    );
    const client = new Client();
    const observer = new QueryObserver(client, recap);
    const refused = Promise.withResolvers<undefined>();
    const answered = Promise.withResolvers<undefined>();
    const leave = observer.subscribe(({ data }) => {
      if (data?.askAgainInMs === 90_000) {
        refused.resolve(undefined);
      }
      if (data?.recap === answer.recap) {
        answered.resolve(undefined);
      }
    });
    await refused.promise;
    await invalidateChatThread({
      queryClient: client,
      threadRef: generated.threadRef,
    });
    await answered.promise;
    leave();
    expect(requested).toHaveLength(3);
  });

  for (const { name, first, next, show } of [
    {
      name: "recap",
      first: { recap: "Where we left off" },
      next: { recap: "Where we are now" },
      show: (client: QueryClient) =>
        new QueryObserver(client, recap).subscribe(() => undefined),
    },
    {
      name: "suggested prompts",
      first: { prompts: ["Summarise the changes"] },
      next: { prompts: ["List the open points"] },
      show: (client: QueryClient) =>
        new QueryObserver(client, prompts).subscribe(() => undefined),
    },
  ]) {
    test(`keeps the ${name} when a refresh of the chat is refused, and asks once more`, async () => {
      const requested = answerInTurn(
        () => Response.json(first),
        busy,
        () => Response.json(next),
      );
      const client = new Client();
      const seen: unknown[] = [];
      const answered = Promise.withResolvers<undefined>();
      const refreshed = Promise.withResolvers<undefined>();
      const leave = client.getQueryCache().subscribe(({ query }) => {
        const { data } = query.state;
        if (data === undefined || Bun.deepEquals(seen.at(-1), data)) {
          return;
        }
        seen.push(data);
        answered.resolve(undefined);
        if (Bun.deepEquals(data, next)) {
          refreshed.resolve(undefined);
        }
      });
      const close = show(client);
      await answered.promise;
      await invalidateChatThread({
        queryClient: client,
        threadRef: generated.threadRef,
      });
      await refreshed.promise;
      close();
      leave();
      expect(seen).toEqual([first, { ...first, askAgainInMs: 1 }, next]);
      expect(requested).toHaveLength(3);
    });
  }

  test("is not sent a third time when the second lost its connection", async () => {
    const requested = answerInTurn(busy, () => {
      throw new TypeError("Failed to fetch");
    });
    const observer = new QueryObserver(new Client(), recap);
    const settled = Promise.withResolvers<undefined>();
    const leave = observer.subscribe(({ isFetching }) => {
      if (requested.length === 2 && !isFetching) {
        settled.resolve(undefined);
      }
    });
    await settled.promise;
    expect(askAgainOnce(observer.getCurrentQuery())).toBe(false);
    leave();
    expect(requested).toHaveLength(2);
  });

  const refusal = (status: number, value: Record<string, unknown>) =>
    keepAnswerOnRefusal({
      error: toAPIError({ status, value }),
      held: undefined,
      empty: {},
    });

  test("waits as long as the server said", () => {
    const data = refusal(429, { ...BUSY, retryAfterMs: 90_000 });
    expect(askAgainOnce({ state: { data } })).toBe(90_000);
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
      expect(askAgainOnce({ state: { data } })).toBe(false);
    }
  });
});
