import { EventType } from "@tanstack/ai";
import type { ModelMessage, StreamChunk } from "@tanstack/ai";
import { panic } from "better-result";

import { ownEntry } from "@stll/api-contract/own-key";

import { arrayOrEmpty } from "@/api/lib/array";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";

// A thread holds each tool call id once. Some providers number calls per
// response (`call_0`, `call_1`, ...), so a later response, or a later call in
// the same response, can reuse an id the thread already holds. The engine,
// persistence, approvals and the page all find a call by its id, so a reused
// one would attach the new call to the earlier one. Every adapter's stream
// passes through here (`withProviderStreamContract`), which gives a reused id
// a fresh one before anything else reads it. The provider reads the fresh id
// back in later history, which is sound: an id is opaque as long as a call
// and its result carry the same one. An id over `chatToolCallIdBytesMax`, which
// no request path could carry, gets a fresh one the same way.
//
// The history a request carries is only a window of the thread: the send
// window and compaction leave older turns out, and compaction inside a run
// can drop the run's own earlier calls. So the ids a call must not reuse come
// from a `ToolCallIdLedger` the caller seeds with every id the thread holds
// and binds to the run's adapter (`withRunToolCallIds`); a request through an
// adapter without one falls back to the ids its own history carries. The
// ledger never rides in the request, so no adapter can send it to a provider.

/**
 * Where each chunk type carries a tool call id: the call a chunk starts, the
 * call it names, a `toolCallId` inside a custom event's value, ids inside a
 * list only the engine writes (a snapshot, an interrupted run's outcome), or
 * none.
 */
type CallIdCarrier = "engine" | "names" | "none" | "starts" | "value";

export const CALL_ID_CARRIER = {
  ACTIVITY_DELTA: "none",
  ACTIVITY_SNAPSHOT: "none",
  CUSTOM: "value",
  MESSAGES_SNAPSHOT: "engine",
  RAW: "none",
  REASONING_ENCRYPTED_VALUE: "none",
  REASONING_END: "none",
  REASONING_MESSAGE_CHUNK: "none",
  REASONING_MESSAGE_CONTENT: "none",
  REASONING_MESSAGE_END: "none",
  REASONING_MESSAGE_START: "none",
  REASONING_START: "none",
  RUN_ERROR: "none",
  RUN_FINISHED: "engine",
  RUN_STARTED: "none",
  STATE_DELTA: "none",
  STATE_SNAPSHOT: "none",
  STEP_FINISHED: "none",
  STEP_STARTED: "none",
  SUBAGENT_ERROR: "engine",
  SUBAGENT_FINISHED: "engine",
  SUBAGENT_STARTED: "engine",
  TEXT_MESSAGE_CHUNK: "none",
  TEXT_MESSAGE_CONTENT: "none",
  TEXT_MESSAGE_END: "none",
  TEXT_MESSAGE_START: "none",
  TOOL_CALL_ARGS: "names",
  // TanStack's stream processor does not read the AG-UI chunk shorthand, so
  // a call named only here never enters the thread.
  TOOL_CALL_CHUNK: "none",
  TOOL_CALL_END: "names",
  TOOL_CALL_RESULT: "names",
  TOOL_CALL_START: "starts",
} as const satisfies Record<StreamChunk["type"], CallIdCarrier>;

const callIdCarrier = (type: string): CallIdCarrier =>
  ownEntry(CALL_ID_CARRIER, type) ?? "none";

/** The call ids `messages` already hold. */
const callIdsOf = (messages: readonly ModelMessage[]): string[] =>
  messages.flatMap((message) => [
    ...arrayOrEmpty(message.toolCalls).map(({ id }) => id),
    ...(message.toolCallId === undefined ? [] : [message.toolCallId]),
  ]);

/** What a fresh id starts with where the provider's own leaves no room. */
const FRESH_ID_BASE = "call";
/** Bytes a fresh id keeps for its suffix. */
const FRESH_ID_SUFFIX_BYTES = 24;

const idFits = (id: string, room = 0): boolean =>
  Buffer.byteLength(id) + room <= LIMITS.chatToolCallIdBytesMax;

/**
 * Every tool call id one thread holds, the ones its current run starts
 * included. One ledger serves every request of one run (fallback attempts
 * too), so a call started early in the run stays taken after compaction drops
 * it from a later request's history.
 */
export class ToolCallIdLedger {
  readonly #taken: Set<string>;
  readonly #nextSuffix = new Map<string, number>();

  constructor(threadCallIds: Iterable<string>) {
    this.#taken = new Set(threadCallIds);
  }

  has(id: string): boolean {
    return this.#taken.has(id);
  }

  take(id: string): void {
    this.#taken.add(id);
  }

  /** Allocate and take `id`, or a short base where it leaves no room, with the
   *  first numeric suffix not yet in this ledger. */
  takeFresh(id: string): string {
    const base = idFits(id, FRESH_ID_SUFFIX_BYTES) ? id : FRESH_ID_BASE;
    for (let suffix = this.#nextSuffix.get(base) ?? 2; ; suffix += 1) {
      const candidate = `${base}_${String(suffix)}`;
      if (!this.#taken.has(candidate)) {
        this.#taken.add(candidate);
        this.#nextSuffix.set(base, suffix + 1);
        return candidate;
      }
    }
  }
}

type ToolCallIdRequest = {
  /** The run's ledger; absent when the caller keeps none. */
  ledger: ToolCallIdLedger | undefined;
  messages: readonly ModelMessage[];
};

/** The run's ledger with `request`'s history taken, or one for the request
 *  alone when the caller keeps none. */
const ledgerFor = ({ ledger, messages }: ToolCallIdRequest) => {
  const taken = ledger ?? new ToolCallIdLedger([]);
  for (const id of callIdsOf(messages)) {
    taken.take(id);
  }
  return taken;
};

export const withUniqueToolCallIds = async function* (
  chunks: AsyncIterable<StreamChunk>,
  request: ToolCallIdRequest,
): AsyncIterable<StreamChunk> {
  const taken = ledgerFor(request);
  const renamed = new Map<string, string>();
  for await (const chunk of chunks) {
    // A type the installed SDK does not name carries no call id it knows.
    const carrier = callIdCarrier(chunk.type);
    switch (carrier) {
      case "starts": {
        if (chunk.type !== EventType.TOOL_CALL_START) {
          panic(`${chunk.type} does not start a tool call`);
        }
        if (!taken.has(chunk.toolCallId) && idFits(chunk.toolCallId)) {
          taken.take(chunk.toolCallId);
          yield chunk;
          break;
        }
        const fresh = taken.takeFresh(chunk.toolCallId);
        renamed.set(chunk.toolCallId, fresh);
        yield { ...chunk, toolCallId: fresh };
        break;
      }
      case "names": {
        if (
          chunk.type !== EventType.TOOL_CALL_ARGS &&
          chunk.type !== EventType.TOOL_CALL_END &&
          chunk.type !== EventType.TOOL_CALL_RESULT
        ) {
          panic(`${chunk.type} does not name a tool call`);
        }
        const replacement = renamed.get(chunk.toolCallId);
        yield replacement === undefined
          ? chunk
          : { ...chunk, toolCallId: replacement };
        break;
      }
      case "value": {
        if (chunk.type !== EventType.CUSTOM) {
          panic(`${chunk.type} carries no value`);
        }
        const value: unknown = chunk.value;
        const toolCallId: unknown = isRecord(value)
          ? value["toolCallId"]
          : undefined;
        const replacement =
          typeof toolCallId === "string" ? renamed.get(toolCallId) : undefined;
        yield replacement !== undefined && isRecord(value)
          ? { ...chunk, value: { ...value, toolCallId: replacement } }
          : chunk;
        break;
      }
      case "engine": {
        // Only the engine writes calls into these, from what it read: an
        // adapter's own copy would name a call by an id it no longer has.
        const namesCalls =
          chunk.type === EventType.MESSAGES_SNAPSHOT ||
          (chunk.type === EventType.RUN_FINISHED &&
            chunk.outcome?.type === "interrupt");
        if (namesCalls && renamed.size > 0) {
          panic(`An adapter sent ${chunk.type} after a call was renamed`);
        }
        yield chunk;
        break;
      }
      case "none": {
        yield chunk;
        break;
      }
      default: {
        carrier satisfies never;
        panic(`Unhandled call id carrier: ${String(carrier)}`);
      }
    }
  }
};
