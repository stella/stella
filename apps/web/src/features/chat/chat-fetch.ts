import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_COMMAND_CONFIRMATION_MS,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
  chatCommandOutcomeOf,
} from "@stll/api-contract/chat-command";
import type { ChatCommandReceiptState } from "@stll/api-contract/chat-command";
import {
  CHAT_RESPONSE_HEADER,
  INTERRUPTS_COMMITTED_EVENT,
  parseCommittedInterruptsHeader,
} from "@stll/api-contract/chat-response-headers";
import { mayHaveReachedServer } from "@stll/api-contract/request-delivery";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { hedgedAttempts } from "@stll/concurrency/hedged-attempts";
import { fetchWithTimeout } from "@stll/fetch";
import {
  iterateBodyWithIdleDeadline,
  readBodyJsonWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { ChatRequestError } from "@/features/chat/chat-request-error";
import { detached } from "@/lib/detached";
import { APIError, toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createRandomUuid } from "@/lib/uuid";

// How long the server may take to answer a chat request with its headers.
// Only the headers have a deadline. The stream that follows is bounded by its
// liveness (`SSE_SILENCE_BOUND_MS`), never by how long it has run: how long a
// turn may take is the server's to enforce, and a turn on the member's
// computer runs for as long as that computer answers.
const CHAT_HEADERS_TIMEOUT_MS = 600_000;

// How long a refusal's body may stall between chunks. Its status is already
// known, so a body that never completes costs the envelope, not the refusal.
const CHAT_REFUSAL_BODY_IDLE_MS = 10_000;

/**
 * The typed error for a chat response the API refused.
 *
 * The connection adapter answers every non-2xx with the same
 * `HTTP error! status: <n>` string and discards the body, so each of the
 * dozens of checks that can reject a chat request arrives at the toast and at
 * `$exception` indistinguishable from the rest. Reading the body here, while
 * the response is still whole, keeps the API's status and error code on an
 * `APIError` that `captureError` already lifts onto the reported event.
 *
 * Only a refused response is read; a 2xx stream is handed on untouched.
 * The rejoin probe reads its refusals the same way, so a session that ended
 * mid-answer still reaches the page as the server's 401.
 */
export const chatResponseError = async (
  response: Response,
): Promise<APIError> => {
  const body = await Result.tryPromise(
    async () =>
      await readBodyJsonWithIdleDeadline(response, {
        idleMs: CHAT_REFUSAL_BODY_IDLE_MS,
      }),
  );
  return toAPIError({
    status: response.status,
    // A refusal from a proxy ahead of the API carries no JSON envelope, and
    // one whose body stalls is read as far as its status.
    value: Result.isOk(body) ? body.value : response.statusText,
  });
};

type StreamOfChunksOptions = {
  /** The transport body `chunks` reads. */
  body: ReadableStream<Uint8Array>;
  /** Aborted when the stream is cancelled; it ends a read in flight. */
  cancelled: AbortController;
  chunks: AsyncGenerator<Uint8Array, void, void>;
};

/** A byte stream over `chunks` that releases the transport when cancelled. */
const streamOfChunks = ({ body, cancelled, chunks }: StreamOfChunksOptions) =>
  new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done === true) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason: unknown) {
      // A read in flight holds the iterator, so `return()` alone would wait
      // for the next chunk: the abort ends that read, and the iterator then
      // releases the transport on its way out.
      cancelled.abort(reason);
      await chunks.return();
      if (!body.locked) {
        // The iterator never started, so nothing else holds the transport.
        await body.cancel(reason);
      }
    },
  });

/** The signal that ends a chat request: `init`'s, else the Request's own. */
const requestSignalOf = (input: RequestInfo | URL, init?: RequestInit) =>
  init?.signal ?? (input instanceof Request ? input.signal : undefined);

/**
 * A chat request's response as it arrived, a refusal included. Rejects with
 * a `ChatRequestError` when none arrived (the connection failed, or the
 * headers did not come in time), or with the caller's abort reason.
 */
const fetchChatResponse = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const { signal, ...requestInit } = init ?? {};
  const effectiveSignal = requestSignalOf(input, init);
  const received = await Result.tryPromise({
    try: async () =>
      // The timeout helper combines Request and init signals. Normalize an
      // overriding signal first to preserve fetch's replacement semantics.
      await fetchWithTimeout(
        input instanceof Request && signal !== undefined && signal !== null
          ? new Request(input, { signal })
          : input,
        {
          ...requestInit,
          ...(signal === null ? {} : { signal }),
          timeout: { type: "headers", ms: CHAT_HEADERS_TIMEOUT_MS },
        },
      ),
    catch: (cause) => {
      if (effectiveSignal?.aborted) {
        return cause;
      }
      const timedOut =
        cause instanceof DOMException && cause.name === "TimeoutError";
      return new ChatRequestError({
        kind: timedOut ? "timed_out" : "connection_failed",
        message: timedOut ? "Chat request timed out" : "Chat connection failed",
        cause,
      });
    },
  });
  if (received.isErr()) {
    throw received.error;
  }
  return received.value;
};

/**
 * The stream of an accepted chat request as the SDK reads it. A stream that
 * stays silent past the bound fails its read, which the transport rejoins
 * exactly as it does a dropped connection. The body is rebuilt because the
 * parser that reads it is the SDK's: only a read made here can be held to the
 * bound.
 */
const boundedChatStream = (
  response: Response,
  effectiveSignal: AbortSignal | null | undefined,
): Response => {
  if (response.body === null) {
    return response;
  }
  const cancelled = new AbortController();
  return new Response(
    streamOfChunks({
      body: response.body,
      cancelled,
      chunks: iterateBodyWithIdleDeadline(response, {
        idleMs: SSE_SILENCE_BOUND_MS,
        signal:
          effectiveSignal === undefined || effectiveSignal === null
            ? cancelled.signal
            : AbortSignal.any([effectiveSignal, cancelled.signal]),
      }),
    }),
    {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    },
  );
};

const resumingRequestBodySchema = v.object({
  resume: v.array(v.object({ interruptId: v.string() })),
});

/** The interrupts a chat request answers: none for a body that resumes
 *  nothing, or one this page cannot read. */
const resumedInterruptIdsOf = (
  init: RequestInit | undefined,
): ReadonlySet<string> => {
  const body = init?.body;
  if (typeof body !== "string") {
    return new Set();
  }
  const json = Result.try((): unknown => JSON.parse(body));
  if (Result.isError(json)) {
    return new Set();
  }
  const parsed = v.safeParse(resumingRequestBodySchema, json.value);
  return parsed.success
    ? new Set(parsed.output.resume.map(({ interruptId }) => interruptId))
    : new Set();
};

/**
 * What the page reads from a refused chat request. A refused continuation
 * whose answers the server kept (`CHAT_RESPONSE_HEADER.interruptsCommitted`: it
 * failed after accepting them) answers as a stream that says so
 * (`INTERRUPTS_COMMITTED_EVENT`) and then fails with `refusal`, as a
 * continuation that fails once its stream is open does. The SDK then keeps
 * those answers, as a reload shows them, where a plain rejection would put
 * them back. Only answers `init`, the request, gave count: a header naming
 * any other is not believed. Null for every other refusal.
 */
const committedAnswersResponse = (
  response: Response,
  refusal: APIError,
  init: RequestInit | undefined,
): Response | null => {
  const interruptIds = parseCommittedInterruptsHeader(
    response.headers.get(CHAT_RESPONSE_HEADER.interruptsCommitted),
    resumedInterruptIdsOf(init),
  );
  if (interruptIds.length === 0) {
    return null;
  }
  const committed = new TextEncoder().encode(
    `data: ${JSON.stringify({
      type: "CUSTOM",
      name: INTERRUPTS_COMMITTED_EVENT,
      value: { interruptIds },
    })}\n\n`,
  );
  let delivered = false;
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "text/event-stream");
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (delivered) {
          controller.error(refusal);
          return;
        }
        delivered = true;
        controller.enqueue(committed);
      },
    }),
    { headers },
  );
};

export const chatFetchClient = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetchChatResponse(input, init);
    if (!response.ok) {
      const refusal = await chatResponseError(response);
      const committed = committedAnswersResponse(response, refusal, init);
      if (committed === null) {
        throw refusal;
      }
      return committed;
    }
    return boundedChatStream(response, requestSignalOf(input, init));
  },
  // Bun augments the global fetch type with this optional optimization.
  // TanStack accepts `typeof globalThis.fetch`; the browser transport does
  // not need preconnection, so expose a typed no-op instead of casting.
  { preconnect: () => undefined },
) satisfies typeof globalThis.fetch;

/**
 * Whether the server may have what a request that failed carried: `not_sent`
 * once it is known not to, `unknown` for everything else.
 */
export type ChatUndelivered = "not_sent" | "unknown";

/** What became of a chat request the page posted. */
export type ChatPostAnswer =
  | { type: "answered"; response: Response }
  /**
   * A command the server accepted on an earlier attempt, whose response was
   * lost: not a refusal. The page joins `turnId`, the turn it started or
   * continued, as its own.
   */
  | { type: "replayed"; turnId: SafeId<"chatTurn"> }
  | { type: "failed"; delivery: ChatUndelivered; error: Error };

export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/**
 * Posts a chat request that is no command (an edit, a regeneration, a
 * rejoin). It is sent once and never again, so a refusal speaks for all that
 * was sent of it.
 */
export const postChatRequest = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<ChatPostAnswer> => {
  const received = await Result.tryPromise({
    try: async () => await chatFetchClient(input, init),
    catch: toError,
  });
  if (Result.isOk(received)) {
    return { type: "answered", response: received.value };
  }
  const { error } = received;
  return {
    type: "failed",
    delivery:
      APIError.is(error) && !mayHaveReachedServer(error.status)
        ? "not_sent"
        : "unknown",
    error,
  };
};

/** A member's command (a send, an answer) as the page posts it. */
export type ChatCommand = {
  /** What it says. The same again, while nothing says what became of it, is
   *  another try of the same command. */
  content: string;
  /** The message it adds to the thread; null for one that adds none. */
  newMessageId: SafeId<"chatMessage"> | null;
};

/**
 * The client a thread's page posts its member's commands with, and the one
 * place that decides whether the server may have one that failed.
 *
 * Each command goes out under an id of its own and is sent again under it
 * when its response is lost: at once after a connection error, or after
 * `CHAT_COMMAND_CONFIRMATION_MS` without an answer, leaving that attempt
 * running, since abandoning a request the server is still preparing would
 * stop the turn it accepted. The first response that arrives is the
 * command's; the server's receipt makes every other attempt a replay of it.
 *
 * A command that failed was `not_sent` only when the server said that it
 * holds no receipt of it and no other attempt is still on its way. A refusal
 * that does not say so (a sign-in or a rate limit refuses before anything
 * looks) says nothing about the attempts before it, so the command is
 * `unknown` and keeps its id: the member's next try of the same goes out
 * under it, and is a replay if an earlier one was accepted after all.
 */
export const createChatCommandClient = () => {
  /** The commands nothing said the outcome of, by what they say. */
  const unconfirmed = new Map<
    string,
    { commandId: string; newMessageId: ChatCommand["newMessageId"] }
  >();

  const post = async (
    command: ChatCommand,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<ChatPostAnswer> => {
    const commandId =
      unconfirmed.get(command.content)?.commandId ?? createRandomUuid();
    const headers = new Headers(init?.headers);
    headers.set(CHAT_COMMAND_ID_HEADER, commandId);
    const commandInit = { ...init, headers };
    /** Attempts that may still be answered, or were. */
    let open = 0;
    const answered = await hedgedAttempts({
      attempt: async () => {
        open += 1;
        const received = await Result.tryPromise({
          try: async () => await fetchChatResponse(input, commandInit),
          catch: (cause) => cause,
        });
        if (Result.isError(received)) {
          open -= 1;
          throw received.error;
        }
        return received.value;
      },
      hedgeAfterMs: CHAT_COMMAND_CONFIRMATION_MS,
      isLost: (error) => ChatRequestError.is(error),
      maxRetries: CHAT_COMMAND_MAX_RETRIES,
      onLateAnswer: (late) => {
        detached(
          (async () => {
            await late.body?.cancel();
          })(),
          "chat-fetch.release-late-command-answer",
        );
      },
    });
    /** The server has the command: what the thread holds is known again. */
    const taken = (answer: ChatPostAnswer): ChatPostAnswer => {
      unconfirmed.clear();
      return answer;
    };
    const failed = (
      error: Error,
      receipt: ChatCommandReceiptState,
    ): ChatPostAnswer => {
      // The one attempt whose answer this is, and no other.
      const isNotSent = receipt === "none" && open === 1;
      if (isNotSent || receipt === "used") {
        unconfirmed.delete(command.content);
      } else {
        unconfirmed.set(command.content, {
          commandId,
          newMessageId: command.newMessageId,
        });
      }
      return {
        type: "failed",
        delivery: isNotSent ? "not_sent" : "unknown",
        error,
      };
    };
    if (Result.isError(answered)) {
      return failed(toError(answered.error.error), "unknown");
    }
    const response = answered.value;
    if (response.ok) {
      return taken({
        type: "answered",
        response: boundedChatStream(response, requestSignalOf(input, init)),
      });
    }
    const refusal = await chatResponseError(response);
    const outcome = chatCommandOutcomeOf({
      code: refusal.code,
      commandId,
      notAccepted: response.headers.get(
        CHAT_RESPONSE_HEADER.commandNotAccepted,
      ),
      status: response.status,
      turnId: response.headers.get(CHAT_RESPONSE_HEADER.turnId),
    });
    switch (outcome.type) {
      case "accepted":
        return panic("A refused chat command reads as accepted");
      case "replayed":
        return taken({
          type: "replayed",
          turnId: toSafeId<"chatTurn">(outcome.turnId),
        });
      case "refused": {
        const committed = committedAnswersResponse(
          response,
          refusal,
          commandInit,
        );
        return committed === null
          ? failed(refusal, outcome.receipt)
          : taken({ type: "answered", response: committed });
      }
      default:
        outcome satisfies never;
        return panic("Unhandled chat command outcome");
    }
  };

  /**
   * Tells the client that the server stores the thread's messages
   * `messageIds`: the commands that added them were accepted, and the same
   * words from now on are a message of their own.
   */
  const stored = (messageIds: ReadonlySet<string>): void => {
    for (const [content, { newMessageId }] of unconfirmed) {
      if (newMessageId !== null && messageIds.has(newMessageId)) {
        unconfirmed.delete(content);
      }
    }
  };

  return { post, stored };
};
