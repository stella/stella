import * as v from "valibot";

import type { HarnessFailure } from "./events";

// Match the provider's field path, never a tool's validation of its own input.
const EMPTY_MESSAGE =
  /^messages(?:\.\d+|\[\d+\])(?:\.content:?[ ]+(?:must not be empty|cannot be empty|must be non-empty)|: (?:all messages must have non-empty content|content must not be empty))\b/iu;
const INVALID_HISTORY = /^invalid conversation history(?:[.:]|$)/iu;
export const INVALID_HISTORY_CODE = "invalid_conversation_history";
// A credential rejection needs a new sign-in. Only the method lookup itself
// can be stale, so do not accept arbitrary causes appended to this message.
const METHOD_LOOKUP =
  /^(?:(?:failed|unable) to|could not) resolve (?:the )?(?:cached )?auth(?:entication)? method\.?$/iu;

const HTTP_BAD_REQUEST = 400;
const ProviderErrorSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    error: v.object({
      code: v.nullish(v.string()),
      message: v.optional(v.string()),
      type: v.optional(v.string()),
    }),
    status: v.optional(v.literal(HTTP_BAD_REQUEST)),
  }),
);

const rejectsHistory = (message: string) =>
  EMPTY_MESSAGE.test(message) || INVALID_HISTORY.test(message);

/** Only terminal provider errors from a session carrying native history. */
export const rejectsSession = (failure: HarnessFailure): boolean => {
  if (failure.type !== "provider_error") {
    return false;
  }
  const message = failure.message
    .trim()
    .replace(/^API Error: 400\s+-?\s*/u, "");
  if (message.startsWith("{")) {
    const parsed = v.safeParse(ProviderErrorSchema, message);
    if (!parsed.success) {
      return false;
    }
    const { error } = parsed.output;
    return (
      (error.type === undefined || error.type === "invalid_request_error") &&
      (error.code === INVALID_HISTORY_CODE ||
        rejectsHistory(error.message ?? ""))
    );
  }
  return (
    failure.code === INVALID_HISTORY_CODE ||
    message === INVALID_HISTORY_CODE ||
    message.startsWith(`${INVALID_HISTORY_CODE}:`) ||
    rejectsHistory(message) ||
    METHOD_LOOKUP.test(message)
  );
};

// A notice must be the entire answer. Do not scan prose, tool results or
// individual deltas for phrases that a real answer might quote.
const ITERATION_LIMIT =
  /^(?:(?:maximum |internal )?iteration limit reached|(?:reached |hit )(?:the )?(?:maximum |internal )?iteration limit|(?:maximum|max) (?:number of )?iterations reached)\.?$/iu;
const CONTEXT_FULL =
  /^(?:the )?context window (?:is )?full(?:\. Please start a new (?:chat|conversation))?\.?$/iu;
const MAX_NOTICE_LENGTH = 100;

export const isFallbackNotice = (text: string) =>
  text.length <= MAX_NOTICE_LENGTH &&
  (ITERATION_LIMIT.test(text.trim()) || CONTEXT_FULL.test(text.trim()));

export const FALLBACK_FAILURE = {
  type: "provider_error",
  code: "session_limit_reached",
  message:
    "The agent reached a session limit without answering. Send another message to continue in a fresh session.",
} as const satisfies HarnessFailure;
