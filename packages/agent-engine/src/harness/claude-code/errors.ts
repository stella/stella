import { Result } from "better-result";

import { Temporal } from "@stll/time";

import type { HarnessFailure, HarnessNotice } from "../events";
import type {
  ClaudeRateLimitInfo,
  ClaudeResultMessage,
  ClaudeStartupResult,
  ClaudeUsageWindows,
} from "./protocol";

/**
 * Typed failure states for a failed Claude Code turn, and the time a usage
 * limit resets. Only the plan's main windows (five hours, seven days) block
 * the harness; a model-specific window limits that model alone. A
 * continuation can run only once every exhausted window has reset, so the
 * latest reset time wins. Window reading adapted from t3code (MIT,
 * `claudeUsageLimits.ts`).
 */

const EXHAUSTED_PERCENT = 100;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

/** Rate-limit windows that block every model. */
const MAIN_WINDOWS: ReadonlySet<string> = new Set(["five_hour", "seven_day"]);

/** Assistant-message error codes that mean the sign-in no longer works. */
const AUTH_ERRORS: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
]);
const RATE_LIMIT_ERROR = "rate_limit";
/**
 * The result's `api_error` when the member's plan runs the model only on
 * extra usage credits. The CLI reports it as a rate limit too, but no reset
 * lifts it: another model does.
 */
const MODEL_REQUIRES_CREDITS = "model_requires_usage_credits";

/**
 * The CLI words a missing or expired sign-in several ways ("Not logged in ·
 * Please run /login", "Login expired · Run /login to sign in again"), all as
 * the text of a `success` result marked as an error: the instruction to run
 * `/login` is what they share.
 */
const LOGIN_REQUIRED_TEXT = /\brun \/login\b/iu;

const isLoginRequired = (result: ClaudeResultMessage): boolean =>
  result.subtype === "success" &&
  result.is_error &&
  LOGIN_REQUIRED_TEXT.test(result.result ?? "");

/**
 * How a CLI before 2.1.337, which does not mark the calls in
 * `permission_denials`, says auto mode refused calls it could not check.
 */
const ACTIONS_UNCHECKED_TEXT = /\bauto mode could not check some actions\b/iu;

/**
 * The calls auto mode refused unchecked, by tool name, or `null` when the
 * result does not say auto mode stopped the turn. The typed mark on
 * `permission_denials` names them; the wording is read only when no call
 * carries the mark, as from an older CLI, and names none.
 */
const uncheckedActions = (
  result: ClaudeResultMessage,
  message: string,
): readonly string[] | null => {
  const tools = new Set(
    (result.permission_denials ?? []).flatMap((denial) =>
      denial.auto_mode_unchecked === undefined ? [] : [denial.tool_name],
    ),
  );
  if (tools.size > 0) {
    return [...tools];
  }
  return ACTIONS_UNCHECKED_TEXT.test(message) ? [] : null;
};

const uncheckedMessage = (tools: readonly string[]): string =>
  `Auto could not check ${
    tools.length === 0 ? "some actions" : `these actions (${tools.join(", ")})`
  }, so they did not run. To run them, switch the chat's permission level to Ask and send your message again.`;

const latest = (instants: readonly Temporal.Instant[]): string | null => {
  let max: Temporal.Instant | null = null;
  for (const instant of instants) {
    if (max === null || Temporal.Instant.compare(instant, max) > 0) {
      max = instant;
    }
  }
  return max?.toString() ?? null;
};

/**
 * A rejection the CLI streamed for one window, as the instant it resets.
 * Kept only when it blocks every model; the reset is in Unix seconds.
 */
export const blockingReset = (
  info: ClaudeRateLimitInfo,
): Temporal.Instant | null => {
  if (
    info.status !== "rejected" ||
    info.resetsAt === undefined ||
    !Number.isFinite(info.resetsAt) ||
    info.resetsAt <= 0
  ) {
    return null;
  }
  if (
    info.rateLimitType !== undefined &&
    !MAIN_WINDOWS.has(info.rateLimitType)
  ) {
    return null;
  }
  return Temporal.Instant.fromEpochMilliseconds(
    Math.round(info.resetsAt * 1000),
  );
};

/**
 * When the plan's exhausted windows reset, from `get_usage`. `null` when no
 * main window is exhausted, or one is and its reset is unknown. A window
 * whose reset is not after `now` has already reset, whatever its utilization
 * snapshot says, so it limits nothing.
 */
export const usageLimitResetsAt = (
  windows: ClaudeUsageWindows | null,
  now: Temporal.Instant,
): string | null => {
  const resets: Temporal.Instant[] = [];
  for (const window of [windows?.five_hour, windows?.seven_day]) {
    if (
      window === undefined ||
      window === null ||
      window.utilization === null ||
      window.utilization < EXHAUSTED_PERCENT
    ) {
      continue;
    }
    const resetsAt = window.resets_at;
    const instant =
      resetsAt === null
        ? null
        : Result.try(() => Temporal.Instant.from(resetsAt));
    if (instant === null || Result.isError(instant)) {
      // One exhausted window without a readable reset: the reset is unknown.
      return null;
    }
    if (Temporal.Instant.compare(instant.value, now) > 0) {
      resets.push(instant.value);
    }
  }
  return latest(resets);
};

/**
 * How long before the date a sign-in ends the CLI starts to warn about it,
 * and how much sooner than that date it can end: the CLI reports the end of
 * the stored login's refresh chain, and the server may end it up to three
 * days earlier.
 */
const SIGN_IN_WARNING_HOURS = 240;
const SIGN_IN_EARLY_END_HOURS = 72;

/**
 * The notice a result's `credential_expires_at` calls for: the sign-in ends
 * within the CLI's own warning window, from its earliest possible end (not
 * before `now`) to the date reported. `null` for a date that is unreadable,
 * further off, or already past: a sign-in that did end fails the next turn,
 * which then asks the member to sign in again.
 */
export const signInEndingNotice = (
  credentialExpiresAt: string,
  now: Temporal.Instant,
): HarnessNotice | null => {
  const parsed = Result.try(() => Temporal.Instant.from(credentialExpiresAt));
  if (Result.isError(parsed)) {
    return null;
  }
  const until = parsed.value;
  if (
    Temporal.Instant.compare(until, now) <= 0 ||
    Temporal.Instant.compare(until, now.add({ hours: SIGN_IN_WARNING_HOURS })) >
      0
  ) {
    return null;
  }
  const earliest = until.subtract({ hours: SIGN_IN_EARLY_END_HOURS });
  const from = Temporal.Instant.compare(earliest, now) > 0 ? earliest : now;
  return {
    kind: "sign_in_ending",
    from: from.toString(),
    until: until.toString(),
  };
};

type ClassifyResultFailureOptions = {
  result: ClaudeResultMessage;
  /** The `error` code of the turn's last synthetic assistant message. */
  assistantError: string | null;
  /** Resets of rejected main windows the CLI streamed during the turn. */
  rejectedResets: readonly Temporal.Instant[];
};

export const classifyResultFailure = ({
  result,
  assistantError,
  rejectedResets,
}: ClassifyResultFailureOptions): HarnessFailure => {
  const message =
    (result.errors ?? []).join("\n").trim() ||
    result.result?.trim() ||
    "The harness turn failed.";
  if (
    result.api_error_status !== HTTP_FORBIDDEN &&
    (result.api_error_status === HTTP_UNAUTHORIZED ||
      (assistantError !== null && AUTH_ERRORS.has(assistantError)) ||
      isLoginRequired(result))
  ) {
    return { type: "auth_required", message };
  }
  if (result.api_error === MODEL_REQUIRES_CREDITS) {
    return { type: "model_unavailable", message };
  }
  if (assistantError === RATE_LIMIT_ERROR) {
    return { type: "usage_limit", message, resetsAt: latest(rejectedResets) };
  }
  const unchecked = uncheckedActions(result, message);
  if (unchecked !== null) {
    return { type: "actions_unchecked", message: uncheckedMessage(unchecked) };
  }
  return {
    type: "provider_error",
    message,
    code: assistantError ?? result.subtype,
  };
};

/**
 * Why the CLI refused to start. `session_not_found`: the session to resume,
 * or the entry a fork keeps through, is not there, so the turn starts fresh
 * from the portable transcript and says why; `sandbox_unavailable`: the
 * sandbox it was told to require cannot run; `start_rejected`: any other
 * refusal.
 */
export type ClaudeStartupRefusal = {
  reason: "session_not_found" | "sandbox_unavailable" | "start_rejected";
  message: string;
};

/** The typed startup reasons stella acts on; any other is a refusal. */
const STARTUP_FAILURE_REASONS: ReadonlyMap<
  string,
  ClaudeStartupRefusal["reason"]
> = new Map<string, ClaudeStartupRefusal["reason"]>([
  ["resume_target_not_found", "session_not_found"],
  ["sandbox_required_unavailable", "sandbox_unavailable"],
]);

/** A CLI before typed startup reasons, in its own wording. */
const SANDBOX_REFUSAL = "Sandbox required but unavailable";
const SESSION_MISSING =
  /no conversation found|no message found with message\.uuid/iu;

/**
 * Classify a startup refusal. A typed `startup_failure_reason` decides
 * whenever the CLI writes one; the wording is read only from a CLI that
 * writes none.
 */
export const classifyStartupRefusal = ({
  errors,
  startup_failure_reason: typed,
}: ClaudeStartupResult): ClaudeStartupRefusal => {
  const message =
    errors.join("\n").trim() || "The harness could not start the session.";
  if (typed !== undefined) {
    return {
      reason: STARTUP_FAILURE_REASONS.get(typed) ?? "start_rejected",
      message,
    };
  }
  if (message.startsWith(SANDBOX_REFUSAL)) {
    return { reason: "sandbox_unavailable", message };
  }
  if (SESSION_MISSING.test(message)) {
    return { reason: "session_not_found", message };
  }
  return { reason: "start_rejected", message };
};
