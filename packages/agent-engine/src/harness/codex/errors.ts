import { Result } from "better-result";
import * as v from "valibot";

import { maxOf } from "@stll/collections";
import type { Temporal } from "@stll/time";

import type { HarnessFailure, HarnessSessionLoss } from "../events";
import { INVALID_HISTORY_CODE } from "../session-recovery";
import type { CodexRateLimits, CodexTurnError } from "./protocol";

/**
 * Typed failure states for a failed Codex turn. Reset-time derivation adapted
 * from t3code (MIT, `codexUsageLimits.ts`): a continuation can run only once
 * every exhausted window has reset, so the latest reset time wins.
 */

const EXHAUSTED_PERCENT = 100;
const HTTP_UNAUTHORIZED = 401;
/** Codex's error code for a model at capacity. */
const SERVER_OVERLOADED = "serverOverloaded";
const USAGE_LIMIT_EXCEEDED = "usageLimitExceeded";
const GATEWAY_SPEND_LIMIT_EXCEEDED = "gatewaySpendLimitExceeded";

/** Rate-limit updates are partial; omitted windows keep earlier values. */
export const mergeRateLimits = (
  previous: CodexRateLimits | null,
  update: CodexRateLimits,
): CodexRateLimits | null => {
  // Model-specific limits must not overwrite the main allowance.
  if (
    update.limitId !== undefined &&
    update.limitId !== null &&
    update.limitId !== "codex"
  ) {
    return previous;
  }
  if (previous === null) {
    return update;
  }
  return {
    limitId: update.limitId ?? previous.limitId,
    primary: update.primary === undefined ? previous.primary : update.primary,
    secondary:
      update.secondary === undefined ? previous.secondary : update.secondary,
    credits: update.credits === undefined ? previous.credits : update.credits,
  };
};

/**
 * When the plan's exhausted windows reset. `null` when none is exhausted, or
 * one is and its reset is unknown. A window whose reset is not after `now`
 * has already reset, whatever its percentage says, so it limits nothing.
 */
export const usageLimitResetsAt = (
  limits: CodexRateLimits | null,
  now: Temporal.Instant,
): string | null => {
  const resets: number[] = [];
  for (const window of [limits?.primary, limits?.secondary]) {
    if (
      window === undefined ||
      window === null ||
      window.usedPercent < EXHAUSTED_PERCENT
    ) {
      continue;
    }
    if (typeof window.resetsAt !== "number" || window.resetsAt <= 0) {
      // One exhausted window without a reset time: the reset is unknown.
      return null;
    }
    if (window.resetsAt * 1000 > now.epochMilliseconds) {
      resets.push(window.resetsAt);
    }
  }
  if (resets.length === 0) {
    return null;
  }
  const resetsAt = new Date(maxOf(resets) * 1000);
  // A reset time past the representable range is as good as unknown.
  return Number.isNaN(resetsAt.getTime()) ? null : resetsAt.toISOString();
};

/** The upstream error code: a string variant, or the key of an object one. */
const errorCode = (info: CodexTurnError["codexErrorInfo"]): string => {
  if (info === null) {
    return "unknown";
  }
  if (typeof info === "string") {
    return info;
  }
  return Object.keys(info).at(0) ?? "unknown";
};

const httpStatus = (info: CodexTurnError["codexErrorInfo"]): number | null => {
  if (info === null || typeof info === "string") {
    return null;
  }
  for (const detail of Object.values(info)) {
    if (
      typeof detail === "object" &&
      detail !== null &&
      "httpStatusCode" in detail &&
      typeof detail.httpStatusCode === "number"
    ) {
      return detail.httpStatusCode;
    }
  }
  return null;
};

/**
 * The selected model was at capacity (`serverOverloaded`), a transient state
 * of the provider; the member's own allowance is `usageLimitExceeded`. Codex
 * itself retries transient errors inside a turn; this one ends the turn, and
 * a continuation on the same thread is how it resumes (approach from t3code,
 * MIT, `CodexAdapterV2.ts`).
 */
export const isCapacityFailure = (error: CodexTurnError | null): boolean =>
  errorCode(error?.codexErrorInfo ?? null) === SERVER_OVERLOADED;

/** The member's plan allowance ran out, which its rate limits time. */
export const isPlanUsageLimit = (error: CodexTurnError | null): boolean =>
  errorCode(error?.codexErrorInfo ?? null) === USAGE_LIMIT_EXCEEDED;

type ClassifyTurnFailureOptions = {
  error: CodexTurnError | null;
  rateLimits: CodexRateLimits | null;
  now: Temporal.Instant;
};

/**
 * Codex reports an exhausted ChatGPT Subscription Sharing allowance as a stream
 * disconnect that only its text tells apart (approach from t3code, MIT,
 * pingdotgg/t3code#25341).
 */
const SHARING_LIMIT_TEXT = "has reached their Subscription Sharing usage limit";
/** Codex rejects a thread whose encrypted history cannot be verified (t3code, MIT, pingdotgg/t3code#36643). */
const INVALID_ENCRYPTED_CONTENT = "invalid_encrypted_content";
/** The code of a provider's JSON error, whatever else the JSON holds. */
const ProviderErrorCodeSchema = v.object({
  error: v.object({ code: v.string() }),
});

const parsedJson = (text: string): unknown => {
  const parsed = Result.try((): unknown => JSON.parse(text));
  return Result.isOk(parsed) ? parsed.value : undefined;
};

/** The first word of `text`, where Codex puts a code it passes on as text. */
const LEADING_CODE = /^\w+/u;

/**
 * Read only where the provider names its own code: an error that quotes this
 * one, as a tool's or a page's text may, says nothing about the thread.
 */
const isEncryptedHistoryRejection = (error: CodexTurnError | null): boolean => {
  if (error === null) {
    return false;
  }
  const message = error.message.trim();
  const provider = v.safeParse(ProviderErrorCodeSchema, parsedJson(message));
  return [
    errorCode(error.codexErrorInfo),
    LEADING_CODE.exec(message)?.at(0),
    provider.success ? provider.output.error.code : undefined,
  ].includes(INVALID_ENCRYPTED_CONTENT);
};

/**
 * The failures that leave a thread no later turn can continue: its next
 * resume would be refused the same way. Closed on purpose: any other failure,
 * known or not, keeps the thread.
 */
const SPOILED_THREAD_CODES: ReadonlySet<string> = new Set([
  INVALID_ENCRYPTED_CONTENT,
]);

/** Why the thread cannot be resumed after `failure`; `null` when it can. */
export const sessionLossOf = (
  failure: HarnessFailure,
): HarnessSessionLoss | null =>
  failure.type === "provider_error" && SPOILED_THREAD_CODES.has(failure.code)
    ? "session_not_saved"
    : null;

/**
 * Codex's wording of a credential the service refused: expired, revoked or
 * missing. Codex sends some of these as errors it will retry, which only
 * replays its reconnect schedule before it fails the same way.
 */
const AUTH_TEXT: readonly RegExp[] = [
  /\b401\s+(?:unauthorized|invalid authentication)\b/iu,
  /\baccess token (?:expired|could not be refreshed)\b/iu,
  /\b(?:invalid|missing) (?:api key|authentication|authorization)\b/iu,
  /\bmissing bearer\b/iu,
  /\bauthentication credentials\b/iu,
  /\bexpired credential\b/iu,
  /\brefresh token (?:has been |is |was )?revoked\b/iu,
  /\brequires openai auth\b/iu,
];

/** Signing in again is what the error needs: by its code, status or text. */
export const isAuthFailure = (error: CodexTurnError | null): boolean => {
  const info = error?.codexErrorInfo ?? null;
  if (
    errorCode(info) === "unauthorized" ||
    httpStatus(info) === HTTP_UNAUTHORIZED
  ) {
    return true;
  }
  const message = error?.message ?? "";
  return AUTH_TEXT.some((pattern) => pattern.test(message));
};

/**
 * Codex reads its project configuration from its own working directory, the
 * run's folder, so a folder deleted or replaced while it runs fails every
 * configuration load with a bare "No such file or directory".
 */
const CONFIG_LOAD_FAILURE =
  /^(?:failed to load configuration|failed to resolve feature override precedence): .*No such file or directory/su;
/** The ChatGPT workspace lookup Codex makes before each model request got no answer. */
const WORKSPACE_ROUTING_UNAVAILABLE: ReadonlySet<string> = new Set([
  "workspace routing discovery failed",
  "workspace routing discovery timed out",
]);
const SERVICE_ERROR_TYPES = [
  "invalid_request_error",
  "server_error",
  "rate_limit_error",
  "insufficient_quota",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "conflict_error",
  "overloaded_error",
] as const;
const HTTP_ERROR_MIN = 400;
const HTTP_ERROR_MAX = 599;

/** The provider's JSON error, which Codex passes on as its whole text. */
const ServiceErrorEnvelopeSchema = v.strictObject({
  type: v.literal("error"),
  status: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(HTTP_ERROR_MIN),
    v.maxValue(HTTP_ERROR_MAX),
  ),
  error: v.strictObject({
    type: v.picklist(SERVICE_ERROR_TYPES),
    message: v.pipe(v.string(), v.trim(), v.nonEmpty()),
    code: v.optional(v.nullable(v.string())),
    param: v.optional(v.nullable(v.string())),
  }),
});

/**
 * Codex's error text in words a member can act on: a deleted run folder, an
 * unreachable ChatGPT workspace lookup, or the original text.
 */
const plainCodexMessage = (message: string): string => {
  if (CONFIG_LOAD_FAILURE.test(message)) {
    return "Codex cannot read its configuration because the run's folder was deleted or replaced after Codex started. Check that the folder exists, then send the message again.";
  }
  const trimmed = message.trim();
  if (WORKSPACE_ROUTING_UNAVAILABLE.has(trimmed)) {
    return `Codex cannot reach chatgpt.com to look up your ChatGPT workspace. Check your network connection and any proxy, VPN or firewall that blocks chatgpt.com, then try again. (${trimmed})`;
  }
  return message;
};

const serviceError = (text: string) => {
  const envelope = v.safeParse(ServiceErrorEnvelopeSchema, parsedJson(text));
  return envelope.success ? envelope.output : null;
};

export const readableCodexMessage = (message: string): string =>
  serviceError(message)?.error.message ?? plainCodexMessage(message);

export const classifyTurnFailure = ({
  error,
  rateLimits,
  now,
}: ClassifyTurnFailureOptions): HarnessFailure => {
  const raw = error?.message ?? "The harness turn failed.";
  const service = serviceError(raw);
  const message = service?.error.message ?? plainCodexMessage(raw);
  const info = error?.codexErrorInfo ?? null;
  const code = errorCode(info);
  if (
    isAuthFailure(error) ||
    service?.status === HTTP_UNAUTHORIZED ||
    service?.error.type === "authentication_error"
  ) {
    return { type: "auth_required", message };
  }
  if (code === USAGE_LIMIT_EXCEEDED) {
    return {
      type: "usage_limit",
      message,
      resetsAt: usageLimitResetsAt(rateLimits, now),
    };
  }
  if (code === GATEWAY_SPEND_LIMIT_EXCEEDED) {
    // A gateway spend limit is independent of the plan's rate-limit windows.
    return { type: "usage_limit", message, resetsAt: null };
  }
  // Reached once the continuations are spent, or when no turn may continue.
  if (code === SERVER_OVERLOADED) {
    return { type: "model_at_capacity", message };
  }
  if (error?.message.includes(SHARING_LIMIT_TEXT) === true) {
    // This allowance has its own reset, which the plan's rate limits do not say.
    return { type: "usage_limit", message, resetsAt: null };
  }
  if (isEncryptedHistoryRejection(error)) {
    return {
      type: "provider_error",
      message:
        "Codex could not verify this session's encrypted conversation history. Send another message to continue in a fresh session with the visible conversation history.",
      code: INVALID_ENCRYPTED_CONTENT,
    };
  }
  if (
    service?.error.code === INVALID_HISTORY_CODE &&
    service.error.type === "invalid_request_error"
  ) {
    return { type: "provider_error", message, code: INVALID_HISTORY_CODE };
  }
  return { type: "provider_error", message, code };
};
