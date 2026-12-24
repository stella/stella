import { panic, Result } from "better-result";
import { afterEach, describe, expect, jest, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import {
  CHAT_COMMAND_CONFIRMATION_MS,
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { APIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

import { createChatCommandClient, postChatRequest } from "./chat-fetch";
import type { ChatCommand, ChatPostAnswer } from "./chat-fetch";
import { findChatRequestError } from "./chat-request-error";
import { commandRefusal, UNREADABLE_REFUSALS } from "./chat-test-fixtures";

const originalFetch = globalThis.fetch;

/** The stream of a posted chat request; throws why there is none. */
const openChatStream = async (
  ...request: Parameters<typeof postChatRequest>
): Promise<Response> => {
  const outcome = await postChatRequest(...request);
  switch (outcome.type) {
    case "answered":
      return outcome.response;
    case "failed":
      throw outcome.error;
    case "replayed":
      return panic("A request that is no command was replayed");
    default:
      outcome satisfies never;
      return panic("Unhandled chat post answer");
  }
};

/** How the stream of a request the server took failed. */
const streamFailureOf = async (outcome: ChatPostAnswer): Promise<unknown> => {
  if (outcome.type !== "answered") {
    return panic(`The request was not taken: ${outcome.type}`);
  }
  const read = await Result.tryPromise({
    try: async () => await outcome.response.text(),
    catch: (error) => error,
  });
  return Result.isError(read) ? read.error : panic("The stream did not fail");
};

describe("chat transport failures", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test.each([
    { cause: new TypeError("Failed to fetch"), kind: "connection_failed" },
    { cause: new DOMException("Timeout", "TimeoutError"), kind: "timed_out" },
  ] as const)(
    "classifies $kind when init overrides an aborted Request signal",
    async ({ cause, kind }) => {
      const requestController = new AbortController();
      requestController.abort();
      const overridingController = new AbortController();
      let effectiveSignalAborted: boolean | undefined;
      globalThis.fetch = Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          effectiveSignalAborted = init?.signal?.aborted;
          throw cause;
        },
        { preconnect: originalFetch.preconnect },
      );
      const request = new Request("https://example.test/v1/chat/", {
        signal: requestController.signal,
      });
      const outcome = await Result.tryPromise({
        try: async () =>
          await openChatStream(request, {
            signal: overridingController.signal,
          }),
        catch: (error) => error,
      });
      expect(outcome.isErr()).toBe(true);
      if (outcome.isErr()) {
        expect(findChatRequestError(outcome.error)?.kind).toBe(kind);
        expect(findChatRequestError(outcome.error)?.cause).toBe(cause);
      }
      expect(effectiveSignalAborted).toBe(false);
    },
  );

  test.each([
    { cause: new TypeError("Failed to fetch"), kind: "connection_failed" },
    { cause: new DOMException("Timeout", "TimeoutError"), kind: "timed_out" },
  ] as const)(
    "classifies $kind without losing its cause",
    async ({ cause, kind }) => {
      let requests = 0;
      globalThis.fetch = Object.assign(
        async () => {
          requests += 1;
          throw cause;
        },
        { preconnect: originalFetch.preconnect },
      );
      const outcome = await Result.tryPromise({
        try: async () => await openChatStream("https://example.test/v1/chat/"),
        catch: (error) => error,
      });
      expect(outcome.isErr()).toBe(true);
      if (outcome.isErr()) {
        expect(findChatRequestError(outcome.error)?.kind).toBe(kind);
        expect(findChatRequestError(outcome.error)?.cause).toBe(cause);
      }
      expect(requests).toBe(1);
    },
  );

  test.each([{ source: "init" }, { source: "request" }] as const)(
    "keeps a caller abort from $source distinct from service failure",
    async ({ source }) => {
      const cause = new DOMException("Stopped by caller", "AbortError");
      const controller = new AbortController();
      controller.abort(cause);
      globalThis.fetch = Object.assign(
        async () => {
          throw cause;
        },
        {
          preconnect: originalFetch.preconnect,
        },
      );
      const url = "https://example.test/v1/chat/";
      const outcome = await Result.tryPromise({
        try: async () =>
          await (source === "init"
            ? openChatStream(url, { signal: controller.signal })
            : openChatStream(new Request(url, { signal: controller.signal }))),
        catch: (error) => error,
      });
      expect(outcome.isErr()).toBe(true);
      if (outcome.isErr()) {
        expect(outcome.error).toBe(cause);
        expect(findChatRequestError(outcome.error)).toBeUndefined();
      }
    },
  );
});

describe("chat stream deadlines", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** A request the server never answers; it fails when its signal aborts. */
  const neverAnswered = () => {
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        const signal = init?.signal;
        const fail = () => {
          reject(signal?.reason);
        };
        if (signal?.aborted === true) {
          fail();
        }
        signal?.addEventListener("abort", fail);
        return await promise;
      },
      { preconnect: originalFetch.preconnect },
    );
  };

  /** A stream the server opened and then says nothing on. */
  const silentStream = () => {
    const released: unknown[] = [];
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel(reason: unknown) {
              released.push(reason);
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: originalFetch.preconnect },
    );
    return released;
  };

  test("headers that never arrive time the request out", async () => {
    jest.useFakeTimers();
    neverAnswered();
    const outcome = Result.tryPromise({
      try: async () => await openChatStream("https://example.test/v1/chat/"),
      catch: (error) => error,
    });
    // Far past any wait for headers: the request has no stream to be alive.
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    const failed = await outcome;
    expect(failed.isErr()).toBe(true);
    if (failed.isErr()) {
      expect(findChatRequestError(failed.error)?.kind).toBe("timed_out");
    }
  });

  test("a refusal whose body stalls still reaches the page as its status", async () => {
    jest.useFakeTimers();
    const released: unknown[] = [];
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel(reason: unknown) {
              released.push(reason);
            },
          }),
          { status: 503, statusText: "Service Unavailable" },
        ),
      { preconnect: originalFetch.preconnect },
    );
    const outcome = Result.tryPromise({
      try: async () => await openChatStream("https://example.test/v1/chat/"),
      catch: (error) => error,
    });
    // The refusal is read once the fetch has answered.
    for (let turn = 0; turn < 16; turn += 1) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(60 * 60 * 1000);
    const refused = await outcome;
    expect(refused.isErr() ? refused.error : undefined).toMatchObject({
      status: 503,
    });
    expect(released).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a stop ends a stream at once, however recently it spoke", async () => {
    jest.useFakeTimers();
    const released = silentStream();
    const stop = new AbortController();
    const response = await openChatStream("https://example.test/v1/chat/", {
      signal: stop.signal,
    });
    const reader = response.body?.getReader();
    const read = Result.tryPromise({
      try: async () => await reader?.read(),
      catch: (error) => error,
    });
    const reason = new DOMException("Stopped by the member", "AbortError");
    stop.abort(reason);
    const ended = await read;
    expect(ended.isErr() ? ended.error : undefined).toBe(reason);
    expect(released).toEqual([reason]);
    // Nothing is left counting down on a stream the member closed.
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a stream silent past the bound fails as timed out and is released", async () => {
    jest.useFakeTimers();
    const released = silentStream();
    const response = await openChatStream("https://example.test/v1/chat/");
    const reader = response.body?.getReader();
    const read = Result.tryPromise({
      try: async () => await reader?.read(),
      catch: (error) => error,
    });
    jest.advanceTimersByTime(SSE_SILENCE_BOUND_MS);
    const ended = await read;
    expect(ended.isErr() ? ended.error : undefined).toMatchObject({
      name: "TimeoutError",
    });
    expect(released).toHaveLength(1);
  });
});

describe("a member's command sent through the chat transport", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const TURN_ID = toSafeId<"chatTurn">("0198c0de-0000-7000-8000-000000000001");

  const COMMAND: ChatCommand = {
    content: "Summarise the lease",
    showsAs: ["0198c0de-0000-7000-8000-0000000000a1"],
  };

  /** What answers an attempt; a throw is a lost response. */
  type Attempt = (
    init: RequestInit | undefined,
  ) => Response | Promise<Response>;

  /** The server: answers each request in turn, recording its command id. */
  const serve = (answers: readonly Attempt[]) => {
    const commandIds: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        commandIds.push(new Headers(init?.headers).get(CHAT_COMMAND_ID_HEADER));
        const answer = answers[commandIds.length - 1];
        if (answer === undefined) {
          throw new TypeError("Failed to fetch");
        }
        return await answer(init);
      },
      { preconnect: originalFetch.preconnect },
    );
    return commandIds;
  };

  /** Resolves once the page's next request is on its way. */
  const nextPost = async () => {
    const server = globalThis.fetch;
    const { promise, resolve } = Promise.withResolvers<undefined>();
    globalThis.fetch = Object.assign(
      async (...request: Parameters<typeof fetch>) => {
        globalThis.fetch = server;
        resolve(undefined);
        return await server(...request);
      },
      { preconnect: server.preconnect },
    );
    await promise;
  };

  const openClient = (body = "{}") => {
    const client = createChatCommandClient();
    const send = async (command = COMMAND) =>
      await client.post(command, "https://example.test/v1/chat/", {
        body,
        method: "POST",
      });
    return { send };
  };
  const send = async () => await openClient().send();

  const lost: Attempt = () => {
    throw new TypeError("Failed to fetch");
  };
  const refusedEarly: Attempt = () =>
    Response.json({ message: "Too many requests" }, { status: 429 });
  const refusedWithoutReceipt: Attempt = (init) =>
    commandRefusal(init, { code: "forbidden", message: "Not allowed" }, 403);
  const failedWithoutReceipt: Attempt = (init) =>
    commandRefusal(init, { code: "internal", message: "Failed" }, 500);
  const gatewayTimeout: Attempt = () =>
    new Response("Gateway timeout", { status: 504 });
  const refusedInTurn =
    (status: number): Attempt =>
    () =>
      Response.json(
        { message: "Refused" },
        { headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID }, status },
      );
  const replayed: Attempt = () =>
    Response.json(
      {
        code: CHAT_COMMAND_ERROR_CODE.replayed,
        message: "The command was accepted earlier; join its turn",
      },
      { headers: { [CHAT_RESPONSE_HEADER.turnId]: TURN_ID }, status: 409 },
    );

  test("is sent again under the same id after a lost response", async () => {
    const commandIds = serve([
      lost,
      () => new Response("data: {}\n\n", { status: 200 }),
    ]);
    const outcome = await send();
    expect(outcome.type === "answered" && outcome.response.status).toBe(200);
    expect(commandIds).toHaveLength(2);
    expect(commandIds[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(commandIds[1]).toBe(commandIds[0] ?? "");
  });

  test("goes out from a page without WebCrypto, one try of it after another", async () => {
    const { subtle } = crypto;
    Object.defineProperty(crypto, "subtle", {
      configurable: true,
      value: undefined,
    });
    try {
      const accepted: Attempt = () => new Response("data: {}\n\n");
      const commandIds = serve([gatewayTimeout, accepted, accepted]);
      const client = openClient();
      expect(await client.send()).toMatchObject({ delivery: "unknown" });
      expect(await client.send()).toMatchObject({ type: "answered" });
      // Taken, so the same words are a command of their own.
      expect(await client.send()).toMatchObject({ type: "answered" });
      const [first, second, third] = commandIds;
      expect(first).toMatch(/^[0-9a-f-]{36}$/u);
      expect(second).toBe(first ?? "");
      expect(third).not.toBe(first ?? "");
    } finally {
      Object.defineProperty(crypto, "subtle", {
        configurable: true,
        value: subtle,
      });
    }
  });

  test(`is sent at most ${String(CHAT_COMMAND_MAX_RETRIES + 1)} times`, async () => {
    const commandIds = serve([]);
    const outcome = await send();
    expect(outcome).toMatchObject({ type: "failed", delivery: "unknown" });
    if (outcome.type === "failed") {
      expect(findChatRequestError(outcome.error)?.kind).toBe(
        "connection_failed",
      );
    }
    expect(commandIds).toHaveLength(CHAT_COMMAND_MAX_RETRIES + 1);
    expect(new Set(commandIds).size).toBe(1);
  });

  test("a replay of an earlier attempt names its turn and is no refusal", async () => {
    serve([lost, replayed]);
    expect(await send()).toEqual({ type: "replayed", turnId: TURN_ID });
  });

  test("a refusal is the server's, and not sent again", async () => {
    const commandIds = serve([refusedWithoutReceipt]);
    const outcome = await send();
    expect(outcome).toMatchObject({ type: "failed", delivery: "not_sent" });
    if (outcome.type === "failed") {
      expect(APIError.is(outcome.error) && outcome.error.status).toBe(403);
    }
    expect(commandIds).toHaveLength(1);
  });

  test.each([
    {
      name: "refused by a server that holds no receipt",
      attempts: [refusedWithoutReceipt],
      delivery: "not_sent",
      next: "another",
    },
    {
      name: "refused before anything looked",
      attempts: [refusedEarly],
      delivery: "not_sent",
      next: "another",
    },
    {
      name: "answered by a gateway that gave up on the server",
      attempts: [gatewayTimeout],
      delivery: "unknown",
      next: "the same",
    },
    {
      name: "refused with a server error by a server that holds no receipt",
      attempts: [failedWithoutReceipt],
      delivery: "not_sent",
      next: "another",
    },
    {
      name: "lost, then refused by a server that holds no receipt yet",
      attempts: [lost, refusedWithoutReceipt],
      delivery: "unknown",
      next: "the same",
    },
    {
      name: "lost, then refused before anything looked",
      attempts: [lost, refusedEarly],
      delivery: "unknown",
      next: "the same",
    },
    {
      name: "never answered",
      attempts: [lost, lost, lost],
      delivery: "unknown",
      next: "the same",
    },
    {
      name: "accepted earlier in a turn the thread no longer holds",
      attempts: [
        lost,
        () =>
          Response.json(
            { code: CHAT_COMMAND_ERROR_CODE.replayed, message: "Accepted" },
            { status: 409 },
          ),
      ],
      delivery: "unknown",
      next: "another",
    },
  ] as const)(
    "$name is $delivery, and the next try of it goes out under $next id",
    async ({ attempts, delivery, next }) => {
      const commandIds = serve([...attempts, replayed]);
      const { send: sendAgain } = openClient();
      expect(await sendAgain()).toMatchObject({ type: "failed", delivery });
      expect(await sendAgain()).toMatchObject({ type: "replayed" });
      expect(new Set(commandIds.slice(0, attempts.length)).size).toBe(1);
      expect(commandIds.at(-1) === commandIds[0]).toBe(next === "the same");
    },
  );

  test.each(UNREADABLE_REFUSALS)(
    "refused for $name it cannot read, was refused all the same",
    async ({ body }) => {
      serve([() => Response.json(body, { status: 422 })]);
      const outcome = await send();
      expect(outcome).toMatchObject({ type: "failed", delivery: "not_sent" });
      const error = outcome.type === "failed" ? outcome.error : null;
      expect(APIError.is(error) && error.status).toBe(422);
    },
  );

  test("was taken when its refusal names the turn, and the same words are then a new message", async () => {
    const commandIds = serve([refusedInTurn(429), replayed]);
    const { send: sendAgain } = openClient();
    expect(await streamFailureOf(await sendAgain())).toMatchObject({
      status: 429,
    });
    expect(await sendAgain()).toMatchObject({ type: "replayed" });
    expect(new Set(commandIds).size).toBe(2);
  });

  test("is an answer the turn gave back when its refusal keeps none of those it gave", async () => {
    const answer = {
      body: JSON.stringify({ resume: [{ interruptId: "approval_save" }] }),
      command: { content: "Approve", showsAs: ["call-1"] },
    };
    const kept: Attempt = () =>
      Response.json(
        { message: "Too many requests" },
        {
          headers: {
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
            [CHAT_RESPONSE_HEADER.interruptsCommitted]: "approval_save",
          },
          status: 429,
        },
      );
    const commandIds = serve([refusedInTurn(429), kept]);
    const { send: sendAgain } = openClient(answer.body);
    expect(await sendAgain(answer.command)).toMatchObject({
      type: "failed",
      delivery: "not_sent",
    });
    expect(
      await streamFailureOf(await sendAgain(answer.command)),
    ).toMatchObject({ status: 429 });
    // The turn took the first id, so the answer given again needs its own.
    expect(new Set(commandIds).size).toBe(2);
  });

  test("may have arrived while an attempt of an earlier try is still on its way", async () => {
    jest.useFakeTimers();
    try {
      const preparing = Promise.withResolvers<Response>();
      const commandIds = serve([
        async () => await preparing.promise,
        refusedWithoutReceipt,
        refusedWithoutReceipt,
        () => new Response("data: {}\n\n", { status: 200 }),
        replayed,
      ]);
      const { send: sendAgain } = openClient();
      const posted = nextPost();
      const first = sendAgain();
      await posted;
      jest.advanceTimersByTime(CHAT_COMMAND_CONFIRMATION_MS);
      expect(await first).toMatchObject({ delivery: "unknown" });
      expect(await sendAgain()).toMatchObject({ delivery: "unknown" });
      // Nor does another command the server takes say what became of it.
      expect(
        await sendAgain({ ...COMMAND, content: "And the annexes" }),
      ).toMatchObject({ type: "answered" });
      preparing.resolve(new Response("data: {}\n\n", { status: 200 }));
      expect(await sendAgain()).toMatchObject({ type: "replayed" });
      const otherId = commandIds.splice(3, 1);
      expect(new Set(commandIds).size).toBe(1);
      expect(commandIds).toHaveLength(4);
      expect(commandIds).not.toContain(otherId.at(0));
    } finally {
      restoreRealTimers();
    }
  });

  test("was not sent once every attempt on its way is refused", async () => {
    jest.useFakeTimers();
    try {
      const preparing = Promise.withResolvers<undefined>();
      const commandIds = serve([
        async (init) => {
          await preparing.promise;
          return await refusedWithoutReceipt(init);
        },
        refusedWithoutReceipt,
        refusedWithoutReceipt,
        replayed,
      ]);
      const { send: sendAgain } = openClient();
      const posted = nextPost();
      const first = sendAgain();
      await posted;
      jest.advanceTimersByTime(CHAT_COMMAND_CONFIRMATION_MS);
      expect(await first).toMatchObject({ delivery: "unknown" });
      // The first attempt's own deadline is still to come.
      restoreRealTimers({ advanceMs: 0 });
      preparing.resolve(undefined);
      // The page reads the refusal before the member tries again.
      for (let turn = 0; turn < 16; turn += 1) {
        await setImmediate();
      }
      expect(await sendAgain()).toMatchObject({ delivery: "not_sent" });
      expect(await sendAgain()).toMatchObject({ type: "replayed" });
      expect(new Set(commandIds.slice(0, 3)).size).toBe(1);
      expect(commandIds.at(-1)).not.toBe(commandIds[0]);
    } finally {
      restoreRealTimers();
    }
  });

  test("may have arrived when an attempt was lost after the server was asked", async () => {
    jest.useFakeTimers();
    try {
      const asked = Promise.withResolvers<Response>();
      let refuse = (): void => panic("The server was not asked");
      const commandIds = serve([
        async (init) => {
          refuse = () => {
            asked.resolve(refusedWithoutReceipt(init));
          };
          return await asked.promise;
        },
        lost,
        async () => {
          // Lost only now, so the refusal is the answer still to come.
          refuse();
          return await lost(undefined);
        },
        replayed,
      ]);
      const { send: sendAgain } = openClient();
      const posted = nextPost();
      const first = sendAgain();
      await posted;
      jest.advanceTimersByTime(CHAT_COMMAND_CONFIRMATION_MS);
      expect(await first).toMatchObject({
        type: "failed",
        delivery: "unknown",
      });
      expect(await sendAgain()).toMatchObject({ type: "replayed" });
      expect(new Set(commandIds).size).toBe(1);
    } finally {
      restoreRealTimers();
    }
  });

  test("may have arrived while an earlier attempt is still on its way", async () => {
    jest.useFakeTimers();
    try {
      const preparing = Promise.withResolvers<Response>();
      const commandIds = serve([
        async () => await preparing.promise,
        refusedWithoutReceipt,
        replayed,
      ]);
      const { send: sendAgain } = openClient();
      const posted = nextPost();
      const outcome = sendAgain();
      await posted;
      jest.advanceTimersByTime(CHAT_COMMAND_CONFIRMATION_MS);
      expect(await outcome).toMatchObject({
        type: "failed",
        delivery: "unknown",
      });
      preparing.resolve(new Response("data: {}\n\n", { status: 200 }));
      expect(await sendAgain()).toMatchObject({ type: "replayed" });
      expect(commandIds).toHaveLength(3);
      expect(new Set(commandIds).size).toBe(1);
    } finally {
      restoreRealTimers();
    }
  });
});

describe("a chat request that is no command", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const post = async (answer: () => Response) => {
    const commandIds: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        commandIds.push(new Headers(init?.headers).get(CHAT_COMMAND_ID_HEADER));
        return await Promise.resolve(answer());
      },
      { preconnect: originalFetch.preconnect },
    );
    const outcome = await postChatRequest("https://example.test/v1/chat/", {
      body: "{}",
      method: "POST",
    });
    return { commandIds, outcome };
  };

  test("carries no command id", async () => {
    const { commandIds, outcome } = await post(
      () => new Response("data: {}\n\n", { status: 200 }),
    );
    expect(outcome.type).toBe("answered");
    expect(commandIds).toEqual([null]);
  });

  test.each([
    { status: 409, delivery: "not_sent" },
    { status: 429, delivery: "not_sent" },
    { status: 408, delivery: "unknown" },
    { status: 503, delivery: "unknown" },
  ] as const)(
    "is sent once, so a $status speaks for all of it",
    async ({ delivery, status }) => {
      const { commandIds, outcome } = await post(() =>
        Response.json({ message: "Refused" }, { status }),
      );
      expect(outcome).toMatchObject({ type: "failed", delivery });
      expect(commandIds).toHaveLength(1);
    },
  );

  test.each([400, 409, 429, 500, 503])(
    "was taken when its %d names the turn it was stored in",
    async (status) => {
      const { commandIds, outcome } = await post(() =>
        Response.json(
          { message: "Refused" },
          { headers: { [CHAT_RESPONSE_HEADER.turnId]: "turn" }, status },
        ),
      );
      const failure = await streamFailureOf(outcome);
      expect(APIError.is(failure) && failure.status).toBe(status);
      expect(commandIds).toHaveLength(1);
    },
  );

  test.each(UNREADABLE_REFUSALS)(
    "refused for $name it cannot read, was refused all the same",
    async ({ body }) => {
      const { outcome } = await post(() =>
        Response.json(body, { status: 422 }),
      );
      expect(outcome).toMatchObject({ type: "failed", delivery: "not_sent" });
    },
  );

  test("may have arrived when its response is lost", async () => {
    const { commandIds, outcome } = await post(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(outcome).toMatchObject({ type: "failed", delivery: "unknown" });
    expect(commandIds).toHaveLength(1);
  });
});
