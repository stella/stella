import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_COMMAND_CONFIRMATION_MS,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
  chatRequestOutcomeOf,
} from "@stll/api-contract/chat-command";
import type { ChatCommandReceiptState } from "@stll/api-contract/chat-command";
import {
  CHAT_RESPONSE_HEADER,
  INTERRUPTS_COMMITTED_EVENT,
  parseCommittedInterruptsHeader,
} from "@stll/api-contract/chat-response-headers";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { hedgedAttempts } from "@stll/concurrency/hedged-attempts";
import { fetchWithTimeout } from "@stll/fetch";
import {
  iterateBodyWithIdleDeadline,
  readBodyJsonWithIdleDeadline,
} from "@stll/fetch/body-reader";

import { ChatRequestError } from "@/features/chat/chat-request-error";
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

/** What a response that arrived says of the request it answers. */
type ChatAnswer =
  | { type: "accepted" }
  /**
   * The server stored the request in a turn that failed before its stream
   * opened, and keeps the answers `interruptIds` names.
   */
  | { type: "taken"; error: APIError; interruptIds: readonly string[] }
  /**
   * The same of a continuation whose turn waits for its member again: the
   * server keeps none of the answers the request gave.
   */
  | { type: "given_back"; error: APIError }
  | { type: "replayed"; turnId: string }
  | { type: "refused"; error: APIError; receipt: ChatCommandReceiptState };

type ReadChatAnswerOptions = {
  /** The id the request went out under; null for one that is no command. */
  commandId: string | null;
  init: RequestInit | undefined;
};

/**
 * Reads `response`, the answer to the request `init`: the one place the page
 * tells a request the server took from one it refused, for commands and every
 * other chat request alike. Only answers the request gave count as kept: a
 * header naming any other is not believed.
 */
const readChatAnswer = async (
  response: Response,
  { commandId, init }: ReadChatAnswerOptions,
): Promise<ChatAnswer> => {
  if (response.ok) {
    return { type: "accepted" };
  }
  const { headers, status } = response;
  const error = await chatResponseError(response);
  const outcome = chatRequestOutcomeOf({
    code: error.code,
    commandId,
    notAccepted: headers.get(CHAT_RESPONSE_HEADER.commandNotAccepted),
    status,
    turnId: headers.get(CHAT_RESPONSE_HEADER.turnId),
  });
  switch (outcome.type) {
    case "accepted":
      return panic("A refused chat request reads as accepted");
    case "replayed":
      return outcome;
    case "taken": {
      const given = resumedInterruptIdsOf(init);
      const interruptIds = parseCommittedInterruptsHeader(
        headers.get(CHAT_RESPONSE_HEADER.interruptsCommitted),
        given,
      );
      return given.size > 0 && interruptIds.length === 0
        ? { type: "given_back", error }
        : { type: "taken", error, interruptIds };
    }
    case "refused":
      return { type: "refused", error, receipt: outcome.receipt };
    default:
      outcome satisfies never;
      return panic("Unhandled chat request outcome");
  }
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
  { error, interruptIds }: Extract<ChatAnswer, { type: "taken" }>,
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

/**
 * Whether the server may have what a request that failed carried: `not_sent`
 * once it is known not to, `unknown` for everything else.
 */
export type ChatUndelivered = "not_sent" | "unknown";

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

export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

type ChatPostAnswerOfOptions = {
  answer: ChatAnswer;
  /** Whether the answer, if a refusal, speaks for all that was sent of it. */
  isEveryAttemptRefused: boolean;
  response: Response;
  signal: AbortSignal | null | undefined;
};

/** What `answer`, read from `response`, makes of the request for the page. */
const chatPostAnswerOf = ({
  answer,
  isEveryAttemptRefused,
  response,
  signal,
}: ChatPostAnswerOfOptions): ChatPostAnswer => {
  switch (answer.type) {
    case "accepted":
      return {
        type: "answered",
        response: boundedChatStream(response, signal),
      };
    case "taken":
      return { type: "answered", response: failedTurnStream(response, answer) };
    case "replayed":
      return {
        type: "replayed",
        turnId: toSafeId<"chatTurn">(answer.turnId),
      };
    case "given_back":
      return { type: "failed", delivery: "not_sent", error: answer.error };
    case "refused":
      return {
        type: "failed",
        delivery:
          answer.receipt === "none" && isEveryAttemptRefused
            ? "not_sent"
            : "unknown",
        error: answer.error,
      };
    default:
      answer satisfies never;
      return panic("Unhandled chat answer");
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
  return chatPostAnswerOf({
    answer: await readChatAnswer(response, { commandId: null, init }),
    isEveryAttemptRefused: true,
    response,
    signal: requestSignalOf(input, init),
  });
};

/** A member's command (a send, an answer) as the page posts it. */
export type ChatCommand = {
  /** What it says. The same again, while nothing says what became of it, is
   *  another try of the same command. */
  content: string;
  /** The message it adds to the thread; null for one that adds none. */
  newMessageId: SafeId<"chatMessage"> | null;
};

/** An attempt of a command the server may have: it is on its way, its
 *  connection was lost, or its answer said that the server took it. */
type ChatCommandAttempt = { status: "open" | "lost" | "taken" };

/** A command over all the member's tries of it. */
type SentChatCommand = {
  readonly id: string;
  /** The messages its tries add to the thread, which stores one of them. */
  readonly newMessageIds: Set<string>;
  /**
   * The attempts the server may have, whichever try made them. One leaves
   * when it is refused, or once lost, when the server holds no receipt of the
   * command for an attempt that started after the loss.
   */
  readonly attempts: Set<ChatCommandAttempt>;
};

/** An attempt that was answered. */
type AnsweredChatCommandAttempt = {
  attempt: ChatCommandAttempt;
  /** The attempts lost before it started, which its answer speaks for too. */
  lostBefore: readonly ChatCommandAttempt[];
  response: Response;
};

type ChatCommandClientOptions = {
  /** Resolves after `ms`, or once `signal` is aborted. */
  wait?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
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
 * holds no receipt of it, and said so of every attempt, from this try of the
 * member's or an earlier one: none is still on its way, and none was lost
 * after the server was asked. A refusal that does not say so (a
 * sign-in or a rate limit refuses before anything looks) says nothing about
 * the attempts before it, so the command is `unknown` and keeps its id: the
 * member's next try of the same goes out under it, and is a replay if an
 * earlier one was accepted after all. It keeps the id for as long as one of
 * its attempts is on its way, whatever else the server takes meanwhile.
 */
export const createChatCommandClient = ({
  wait,
}: ChatCommandClientOptions = {}) => {
  /** The commands nothing said the outcome of, by what they say. */
  const unconfirmed = new Map<string, SentChatCommand>();

  /** The server took a command, so what the thread holds of the others is
   *  known again, but for those with an attempt on its way. */
  const forgetAnswered = (): void => {
    for (const [content, { attempts }] of unconfirmed) {
      if (![...attempts].some(({ status }) => status === "open")) {
        unconfirmed.delete(content);
      }
    }
  };

  const post = async (
    command: ChatCommand,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<ChatPostAnswer> => {
    const sent: SentChatCommand = unconfirmed.get(command.content) ?? {
      id: createRandomUuid(),
      newMessageIds: new Set(),
      attempts: new Set(),
    };
    if (command.newMessageId !== null) {
      sent.newMessageIds.add(command.newMessageId);
    }
    const headers = new Headers(init?.headers);
    headers.set(CHAT_COMMAND_ID_HEADER, sent.id);
    const commandInit = { ...init, headers };
    /** Reads what an attempt's answer says of the command's attempts. */
    const read = async ({
      attempt,
      lostBefore,
      response,
    }: AnsweredChatCommandAttempt): Promise<ChatAnswer> => {
      const answer = await readChatAnswer(response, {
        commandId: sent.id,
        init: commandInit,
      });
      if (answer.type !== "refused") {
        attempt.status = "taken";
        return answer;
      }
      sent.attempts.delete(attempt);
      if (answer.receipt === "none") {
        for (const lost of lostBefore) {
          sent.attempts.delete(lost);
        }
      }
      return answer;
    };
    const answered = await hedgedAttempts({
      attempt: async (): Promise<AnsweredChatCommandAttempt> => {
        const attempt: ChatCommandAttempt = { status: "open" };
        const lostBefore = [...sent.attempts].filter(
          ({ status }) => status === "lost",
        );
        sent.attempts.add(attempt);
        const received = await Result.tryPromise({
          try: async () => await fetchChatResponse(input, commandInit),
          catch: (cause) => cause,
        });
        if (Result.isError(received)) {
          attempt.status = "lost";
          throw received.error;
        }
        return { attempt, lostBefore, response: received.value };
      },
      hedgeAfterMs: CHAT_COMMAND_CONFIRMATION_MS,
      isLost: (error) => ChatRequestError.is(error),
      maxRetries: CHAT_COMMAND_MAX_RETRIES,
      onLateAnswer: (late) => {
        detached(
          (async () => {
            const { type } = await read(late);
            // A refusal is read to its end; a stream nobody follows is not.
            if (type === "accepted") {
              await late.response.body?.cancel();
            }
          })(),
          "chat-fetch.release-late-command-answer",
        );
      },
      wait,
    });
    if (Result.isError(answered)) {
      unconfirmed.set(command.content, sent);
      return {
        type: "failed",
        delivery: "unknown",
        error: toError(answered.error.error),
      };
    }
    const { response } = answered.value;
    const answer = await read(answered.value);
    const isEveryAttemptRefused = sent.attempts.size === 0;
    switch (answer.type) {
      case "accepted":
      case "taken":
      case "replayed":
        unconfirmed.delete(command.content);
        forgetAnswered();
        break;
      case "given_back":
        // The turn took this id, and the next answer needs another.
        unconfirmed.delete(command.content);
        break;
      case "refused":
        if (
          answer.receipt === "used" ||
          (answer.receipt === "none" && isEveryAttemptRefused)
        ) {
          unconfirmed.delete(command.content);
        } else {
          unconfirmed.set(command.content, sent);
        }
        break;
      default:
        answer satisfies never;
        return panic("Unhandled chat answer");
    }
    return chatPostAnswerOf({
      answer,
      isEveryAttemptRefused,
      response,
      signal: requestSignalOf(input, init),
    });
  };

  /**
   * Tells the client that the server stores the thread's messages
   * `messageIds`: the commands that added them were accepted, and the same
   * words from now on are a message of their own.
   */
  const stored = (messageIds: ReadonlySet<string>): void => {
    for (const [content, { newMessageIds }] of unconfirmed) {
      if ([...newMessageIds].some((id) => messageIds.has(id))) {
        unconfirmed.delete(content);
      }
    }
  };

  return { post, stored };
};
