import { panic } from "better-result";

import {
  AI_FAILURE_CODES,
  type AIErrorKind,
} from "@stll/api-contract/ai-errors";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { SWITCHED_OFF_ON_COMPUTER } from "@stll/api-contract/report-export-error";
import { classifyFailure } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { ComputerGap } from "@/api/lib/ai-execution/action-place";
import { PROVIDER_CALL_FAILURE_REASON } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  HandlerErrorCode,
  HandlerErrorProps,
} from "@/api/lib/errors/tagged-errors";

/** Why nothing runs an action: the computer's gap, or a member barred from AI. */
type ActionUnavailableReason = ComputerGap | { type: "barred" };

/**
 * Nothing can run an AI action for this member now. It carries its own answer
 * for the member (code, status, text), so no caller's fallback replaces it.
 */
export class ActionUnavailableError extends HandlerError {
  declare code: HandlerErrorCode;
  readonly reason: ActionUnavailableReason;

  constructor(
    reason: ActionUnavailableReason,
    answer: HandlerErrorProps & { code: HandlerErrorCode },
  ) {
    super(answer);
    this.name = "ActionUnavailableError";
    this.reason = reason;
  }
}

/**
 * The gaps that say nothing about the member's computer: the action needs a
 * cloud model, so the answer is the cloud's own refusal.
 */
type CloudOnlyGap = "no_desktop_path" | "no_acting_member" | "not_text";

type ComputerAnswer = {
  kind: AIErrorKind;
  /**
   * 409: the member's own computer has to change first. A client sends a 429
   * or a 5xx again by itself, which would only start the run there again.
   */
  status: 409 | 413 | 503;
  message: string;
};

const COULD_NOT_CHECK = {
  kind: "local_runner_unavailable",
  status: 503,
  message:
    "stella could not check your computers right now. Try again in a moment.",
} as const satisfies ComputerAnswer;

const COMPUTER_ANSWERS = {
  policy_unreadable: COULD_NOT_CHECK,
  computers_unreadable: COULD_NOT_CHECK,
  not_connected: {
    kind: "local_runner_no_computer",
    status: 409,
    message:
      "None of your computers is connected. Open stella desktop on your " +
      "computer, check that AI on your computer is on in Settings, then " +
      "try again.",
  },
  needs_login: {
    kind: "local_runner_needs_login",
    status: 409,
    message:
      "AI on your computer needs you to sign in again. Sign in " +
      "through stella desktop, then try again.",
  },
  limited: {
    kind: "local_runner_limit_reached",
    status: 409,
    message:
      "AI on your computer reached its usage limit. Try again " +
      "once the limit resets.",
  },
  harness_unavailable: {
    kind: "local_runner_harness_unavailable",
    status: 409,
    message:
      "AI on your computer cannot take this request right now. " +
      "Check it in stella desktop.",
  },
  went_away: {
    kind: "local_runner_not_reached",
    status: 409,
    message:
      "Your computer disconnected before it could start. Open stella desktop " +
      "there, then try again.",
  },
  not_reached: {
    kind: "local_runner_not_reached",
    status: 409,
    message:
      "Your computer did not respond. Make sure it is awake and stella " +
      "desktop is open there, then try again.",
  },
  lost: {
    kind: "local_runner_lost",
    status: 409,
    message:
      "Your computer started this and then stopped answering. Make sure it " +
      "is awake and stella desktop is open there, then try again.",
  },
  stopped_by_member: {
    kind: "local_runner_turned_off",
    status: 409,
    message: SWITCHED_OFF_ON_COMPUTER[AI_FAILURE_CODES.local_runner_turned_off],
  },
  failed: {
    kind: "local_runner_failed",
    status: 409,
    message: "AI on your computer stopped without an answer. Try again.",
  },
  too_large: {
    kind: "local_runner_turn_too_large",
    status: 413,
    message:
      "This is too long to hand to your computer. Shorten it, then try again.",
  },
  disk_full: {
    kind: "local_runner_disk_full",
    status: 409,
    message:
      "Your computer is almost out of disk space, so this could not start. " +
      "Free up some space on it, then try again.",
  },
  timed_out: {
    kind: "deadline_exceeded",
    status: 409,
    message:
      "AI on your computer did not finish in time. Try again in a moment.",
  },
  invalid_answer: {
    kind: "output_invalid",
    status: 409,
    message:
      "The answer from your computer had an unexpected format. Try again.",
  },
} as const satisfies Record<
  Exclude<
    ComputerGap["type"],
    CloudOnlyGap | "organization_off" | "feature_off" | "busy"
  >,
  ComputerAnswer
>;

type RetryAdvice = Pick<HandlerErrorProps, "hint"> &
  ({ retryable: true; retryAfterMs: number } | { retryable?: undefined });

/** When a reached limit resets, for the clients that can wait for it. */
const retryAdvice = (gap: ComputerGap, now: Temporal.Instant): RetryAdvice =>
  gap.type === "limited" && gap.resetsAt !== null
    ? {
        hint: `The limit resets at ${gap.resetsAt}.`,
        retryable: true,
        retryAfterMs: Math.max(
          0,
          Temporal.Instant.from(gap.resetsAt).epochMilliseconds -
            now.epochMilliseconds,
        ),
      }
    : {};

/** The cloud's own refusal, marked as the answer the member gets. */
export const refusedByCloud = (
  reason: ActionUnavailableReason,
  refusal: HandlerError,
): ActionUnavailableError =>
  new ActionUnavailableError(reason, {
    code: refusal.code ?? AI_FAILURE_CODES.role_not_configured,
    status: refusal.status,
    message: refusal.message,
    hint: refusal.hint,
    cause: refusal,
  });

/** What the member reads when their computer gives no answer and no cloud model can. */
export const refusedByComputer = (
  gap: ComputerGap,
  cloudRefusal: HandlerError,
  now: Temporal.Instant = Temporal.Now.instant(),
): ActionUnavailableError => {
  switch (gap.type) {
    case "no_desktop_path":
    case "no_acting_member":
    case "not_text":
      return refusedByCloud(gap, cloudRefusal);
    case "organization_off":
      return classifyFailure(
        new ActionUnavailableError(gap, {
          code: CHAT_LOCAL_RUN_REFUSAL.organizationOff,
          status: 403,
          message:
            "Your organization keeps AI off members' computers and has no " +
            "cloud AI model set up. Ask an organization admin to allow AI on " +
            "computers or to add an AI key.",
          cause: cloudRefusal,
        }),
        "access_denied",
      );
    case "feature_off":
      return classifyFailure(
        new ActionUnavailableError(gap, {
          // Nothing ran, so nothing was stopped: there is no AI to ask.
          code: AI_FAILURE_CODES.role_not_configured,
          status: 403,
          message:
            "AI on your computer is off, and your organization has no " +
            "cloud AI model set up. Turn it on in Settings, or ask an " +
            "organization admin to add an AI key.",
          cause: cloudRefusal,
        }),
        "access_denied",
      );
    case "busy":
      return classifyFailure(
        new ActionUnavailableError(gap, {
          code: CHAT_LOCAL_RUN_REFUSAL.computerBusy,
          status: 409,
          message:
            "Your computer is busy with other AI work. Try again when it " +
            "finishes.",
        }),
        "provider_unavailable",
      );
    case "policy_unreadable":
    case "computers_unreadable":
    case "not_connected":
    case "needs_login":
    case "limited":
    case "harness_unavailable":
    case "went_away":
    case "not_reached":
    case "lost":
    case "stopped_by_member":
    case "failed":
    case "too_large":
    case "disk_full":
    case "timed_out":
    case "invalid_answer": {
      const { kind, message, status } = COMPUTER_ANSWERS[gap.type];
      return classifyFailure(
        new ActionUnavailableError(gap, {
          code: AI_FAILURE_CODES[kind],
          status,
          message,
          ...retryAdvice(gap, now),
        }),
        PROVIDER_CALL_FAILURE_REASON[kind],
      );
    }
    default:
      gap satisfies never;
      return panic("Unknown gap of a member's computer");
  }
};
