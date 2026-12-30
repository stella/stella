import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_COMMAND_CONFIRMATION_MS,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
  chatRequestEndOf,
  chatRequestOutcomeOf,
} from "@stll/api-contract/chat-command";
import type {
  ChatRequestEnd,
  ChatRequestOutcome,
  ChatUndelivered,
} from "@stll/api-contract/chat-command";
import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { INTERRUPTS_COMMITTED_EVENT } from "@stll/api-contract/chat-response-headers";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { hedgedAttempts } from "@stll/concurrency/hedged-attempts";
import {
  iterateBodyWithIdleDeadline,
  readBodyJsonWithIdleDeadline,
} from "@stll/fetch/body-reader";
import { sha256Hex } from "@stll/sha256/browser";

import { ChatRequestError } from "@/features/chat/chat-request-error";
import { chatCommandFetch, sessionFetch } from "@/lib/account/session-fetch";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import type { APIError } from "@/lib/errors/api";
import { toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createRandomUuid } from "@/lib/uuid";

// How long the server may take to answer a chat request with its headers.
// Only the headers have a deadline. The stream that follows is bounded by its
// liveness (`SSE_SILENCE_BOUND_MS`), never by how long it has run: how long a
// turn may take is the server's to enforce, and a turn on the member's
// computer runs for as long as that computer answers.
const CHAT_HEADERS_TIMEOUT_MS = 600_000;

export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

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
  const { status, statusText } = response;
  // A refusal from a proxy ahead of the API carries no JSON envelope, and one
  // whose body stalls is read as far as its status.
  const refusal = Result.try({
    try: () =>
      toAPIError({
        status,
        value: Result.isOk(body) ? body.value : statusText,
      }),
    catch: toError,
  });
  if (Result.isOk(refusal)) {
    return refusal.value;
  }
  // So is one whose body is not what the API declares: whoever waits for the
  // answer is told that the request was refused.
  getAnalytics().captureError(refusal.error, {
    fingerprintKey: "chatResponseError:unreadable-refusal",
    scope: { type: "handler", handlerId: "chat-fetch.read-refusal" },
  });
  return toAPIError({ status, value: statusText });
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
  const send = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  ).has(CHAT_COMMAND_ID_HEADER)
    ? chatCommandFetch
    : sessionFetch;
  const received = await Result.tryPromise({
    try: async () =>
      // The timeout helper combines Request and init signals. Normalize an
      // overriding signal first to preserve fetch's replacement semantics.
      await send(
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

/** What a response that arrived says of the request it answers. */
type ChatAnswer = {
  /** The refusal, or null for a stream. */
  error: APIError | null;
  outcome: ChatRequestOutcome;
};

type ReadChatAnswerOptions = {
  /** The id the request went out under; null for one that is no command. */
  commandId: string | null;
  init: RequestInit | undefined;
};

/** Reads `response`, the answer to the request `init`, a command or not. */
const readChatAnswer = async (
  response: Response,
  { commandId, init }: ReadChatAnswerOptions,
): Promise<ChatAnswer> => {
  const { headers, ok, status } = response;
  const error = ok ? null : await chatResponseError(response);
  return {
    error,
    outcome: chatRequestOutcomeOf({
      code: error?.code,
      commandId,
      headers,
      resumed: resumedInterruptIdsOf(init),
      status,
    }),
  };
};

type FailedTurn = {
  error: APIError;
  /** The answers the request gave that the server keeps. */
  interruptIds: readonly string[];
};

/**
 * The stream of a turn that failed before the server opened one: it names the
 * answers the server keeps (`INTERRUPTS_COMMITTED_EVENT`), if any, and fails
 * with the refusal, as a turn that fails once its stream is open does. The
 * SDK then keeps what the request added, as a reload shows it, where a plain
 * rejection would put it back.
 */
const failedTurnStream = (
  { headers: refusalHeaders }: Response,
  { error, interruptIds }: FailedTurn,
): Response => {
  const kept =
    interruptIds.length === 0
      ? undefined
      : new TextEncoder().encode(
          `data: ${JSON.stringify({
            type: "CUSTOM",
            name: INTERRUPTS_COMMITTED_EVENT,
            value: { interruptIds },
          })}\n\n`,
        );
  let isOpened = false;
  const headers = new Headers(refusalHeaders);
  headers.set("Content-Type", "text/event-stream");
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (isOpened || kept === undefined) {
          controller.error(error);
          return;
        }
        isOpened = true;
        controller.enqueue(kept);
      },
    }),
    { headers },
  );
};

/** What became of a chat request the page posted. */
export type ChatPostAnswer =
  /**
   * The server took the request, and `response` streams its turn. A turn that
   * failed before the server opened its stream is one whose stream fails.
   */
  | { type: "answered"; response: Response }
  /**
   * A command the server accepted on an earlier attempt, whose response was
   * lost: not a refusal. The page joins `turnId`, the turn it started or
   * continued, as its own.
   */
  | { type: "replayed"; turnId: SafeId<"chatTurn"> }
  | { type: "failed"; delivery: ChatUndelivered; error: Error };

type ChatPostAnswerOfOptions = {
  answer: ChatAnswer;
  /** What the request came to by that answer. */
  end: ChatRequestEnd;
  response: Response;
  signal: AbortSignal | null | undefined;
};

/** What `answer`, read from `response`, makes of the request for the page. */
const chatPostAnswerOf = ({
  answer: { error },
  end,
  response,
  signal,
}: ChatPostAnswerOfOptions): ChatPostAnswer => {
  if (error === null) {
    return { type: "answered", response: boundedChatStream(response, signal) };
  }
  switch (end.type) {
    case "accepted":
      return panic("A refused chat request reads as accepted");
    case "taken":
      return {
        type: "answered",
        response: failedTurnStream(response, {
          error,
          interruptIds: end.interruptIds,
        }),
      };
    case "replayed":
      return { type: "replayed", turnId: toSafeId<"chatTurn">(end.turnId) };
    case "failed":
      return { type: "failed", delivery: end.delivery, error };
    default:
      end satisfies never;
      return panic("Unhandled chat request end");
  }
};

/**
 * Posts a chat request that is no command (an edit, a regeneration, an answer
 * given again, a rejoin). It is sent once and never again, so its answer
 * speaks for all that was sent of it.
 */
export const postChatRequest = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<ChatPostAnswer> => {
  const received = await Result.tryPromise({
    try: async () => await fetchChatResponse(input, init),
    catch: toError,
  });
  if (Result.isError(received)) {
    return { type: "failed", delivery: "unknown", error: received.error };
  }
  const response = received.value;
  const answer = await readChatAnswer(response, { commandId: null, init });
  return chatPostAnswerOf({
    answer,
    end: chatRequestEndOf(answer.outcome),
    response,
    signal: requestSignalOf(input, init),
  });
};

/** A member's command (a send, an answer) as the page posts it. */
export type ChatCommand = {
  /** What it says (`chat-command-content.ts`). */
  content: string;
  /** What the thread shows once the server has it (`ChatCommandTry`). */
  showsAs: readonly string[];
};

type ChatCommandClientOptions = {
  digest?: ((content: string) => Promise<string>) | undefined;
  /** Resolves after `ms`, or once `signal` is aborted. */
  wait?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
};

/**
 * The client a page posts its member's commands with.
 *
 * Each command goes out under an id of its own and is sent again under it
 * when its response is lost: at once after a connection error, or after
 * `CHAT_COMMAND_CONFIRMATION_MS` without an answer, leaving that attempt
 * running, since abandoning a request the server is still preparing would
 * stop the turn it accepted. The first response that arrives is the
 * command's; the server's receipt makes every other attempt a replay of it.
 * Whether the server may have one that failed, and what the member's next try
 * of it goes out under, is the ledger's to say
 * (`@stll/api-contract/chat-command-ledger`).
 */
export const createChatCommandClient = ({
  digest = sha256Hex,
  wait,
}: ChatCommandClientOptions = {}) => {
  const ledger = createChatCommandLedger({ digest });

  const post = async (
    { content, showsAs }: ChatCommand,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<ChatPostAnswer> => {
    const signal = requestSignalOf(input, init);
    const saying = await Result.tryPromise({
      try: async () => await ledger.say({ content, newId: createRandomUuid() }),
      catch: toError,
    });
    if (Result.isError(saying)) {
      return { type: "failed", delivery: "not_sent", error: saying.error };
    }
    const said = saying.value;
    said.showsAs(showsAs);
    const headers = new Headers(init?.headers);
    headers.set(CHAT_COMMAND_ID_HEADER, said.id);
    const commandInit = { ...init, headers };
    const read = async (response: Response) =>
      await readChatAnswer(response, { commandId: said.id, init: commandInit });
    const answered = await hedgedAttempts({
      attempt: async () => {
        signal?.throwIfAborted();
        said.attempted();
        return await fetchChatResponse(input, commandInit);
      },
      hedgeAfterMs: CHAT_COMMAND_CONFIRMATION_MS,
      isLost: (error) => ChatRequestError.is(error),
      maxRetries: CHAT_COMMAND_MAX_RETRIES,
      onLateAnswer: (late) => {
        detached(
          (async () => {
            const { error, outcome } = await read(late);
            said.alsoAnswered(outcome);
            // A refusal is read to its end; a stream nobody follows is not.
            if (error === null) {
              await late.body?.cancel();
            }
          })(),
          "chat-fetch.release-late-command-answer",
        );
      },
      wait,
    });
    if (Result.isError(answered)) {
      return {
        type: "failed",
        delivery: said.unanswered(),
        error: toError(answered.error.error),
      };
    }
    const response = answered.value;
    const answer = await read(response);
    return chatPostAnswerOf({
      answer,
      end: said.conclude(answer.outcome),
      response,
      signal,
    });
  };

  return { post, stored: ledger.stored };
};

export type ChatCommandClient = ReturnType<typeof createChatCommandClient>;

let commandClient: ChatCommandClient | undefined;

/**
 * The page's one client, over all of its threads: a thread's runtime is built
 * anew whenever the page reads something newer, and what the member said
 * before is to stay known.
 */
export const getChatCommandClient = () =>
  (commandClient ??= createChatCommandClient());

/** Forgets what was said. A test drives a page step by step, so its commands
 *  are known by what they say, without a digest computed off its thread. */
export const resetChatCommandsForTests = (): void => {
  commandClient = createChatCommandClient({
    digest: async (content) => await Promise.resolve(content),
  });
};
