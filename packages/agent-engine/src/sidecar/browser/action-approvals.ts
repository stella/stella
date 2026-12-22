import { panic, Result } from "better-result";

import {
  CHAT_LOCAL_RUN_TOOL_LIMITS,
  chatLocalRunShownText,
  chatLocalRunToolResultContent,
  type ChatLocalRunToolStatus,
} from "@stll/api-contract/chat-local-run-tool";
import type { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "@stll/api-contract/desktop-runner";

import { createEventQueue } from "../../harness/event-queue";
import type { HarnessApprovalOption, HarnessEvent } from "../../harness/events";
import { HARNESS_TOOL_NAMES, nativeToolCall } from "../../harness/tool-parts";
import {
  APPROVAL_DECISION,
  type ApprovalTicket,
  type ApproveAction,
  type BrowserApprovalRequest,
} from "./tools";

type ApprovalDecision = (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number];

/**
 * The runner's answer that approves for the rest of the run. For a browser
 * step it always allows the step's website: chat stores the member's
 * approval for it, and the run's later steps there follow it at once.
 */
const SESSION_APPROVAL = "approve_for_session" satisfies ApprovalDecision;

const APPROVE_OPTION = {
  id: APPROVAL_DECISION.approve,
  decision: APPROVAL_DECISION.approve,
} as const;
const DENY_OPTION = {
  id: APPROVAL_DECISION.deny,
  decision: APPROVAL_DECISION.deny,
} as const;
const ONCE_OPTIONS: readonly HarnessApprovalOption[] = [
  APPROVE_OPTION,
  DENY_OPTION,
];
const SITE_OPTIONS: readonly HarnessApprovalOption[] = [
  APPROVE_OPTION,
  { id: APPROVAL_DECISION.approveSite, decision: SESSION_APPROVAL },
  DENY_OPTION,
];

/**
 * What the member is asked, in the harness's words: the kind of step, the
 * key or option, the element's role and accessible name, and the page's
 * address; for opening a page, its address. Never text read from the page
 * beyond the element's name. Chat shows the question in the member's
 * language from the call's `asked`, or the address `open` keeps.
 */
const approvalReason = (asked: BrowserApprovalRequest): string => {
  const reason = (() => {
    if (asked.action === "open") {
      return `Open ${asked.url}`;
    }
    const element = `the ${asked.role} "${asked.name}" on ${asked.url}`;
    switch (asked.action) {
      case "click":
        return `Click ${element}`;
      case "type":
        return `Type into ${element}`;
      case "press_key":
        return `Press ${asked.key} in ${element}`;
      case "select":
        return `Choose "${asked.option}" in ${element}`;
      default:
        asked satisfies never;
        return panic("Unhandled browser approval");
    }
  })();
  return chatLocalRunShownText(reason, CHAT_LOCAL_RUN_TOOL_LIMITS.approval);
};

/**
 * The approval's call, as chat keeps it: the step, what it is about, and
 * why the member is asked.
 */
const approvalCall = (asked: BrowserApprovalRequest) => {
  const { reason: why } = asked;
  if (asked.action === "open") {
    return { action: asked.action, url: asked.url, why };
  }
  const about = { name: asked.name, role: asked.role, url: asked.url };
  switch (asked.action) {
    case "click":
    case "type":
      return { action: asked.action, asked: about, why };
    case "press_key":
      return {
        action: asked.action,
        asked: { ...about, key: asked.key },
        why,
      };
    case "select":
      return {
        action: asked.action,
        asked: { ...about, option: asked.option },
        why,
      };
    default:
      asked satisfies never;
      return panic("Unhandled browser approval");
  }
};

/**
 * A run's approvals for browser steps. The browser tools ask while the
 * agent's call waits; each question reaches chat as the harness's own
 * approvals do (an approval on a `local_browser` step, the desktop's
 * `run.approval_request`), and the member's answer comes back through
 * `run.approval`. The step's outcome is reported once the action ran, so
 * chat never shows a step done that did not happen. The events go into the
 * run's stream beside the harness's, through `withEvents`.
 */
/** What the id of every question these approvals ask starts with. */
const BROWSER_STEP_REQUEST = "browser-step-";

/** A question still waiting, with what settles it and the step it asks about. */
type PendingQuestion = {
  readonly asked: BrowserApprovalRequest;
  readonly settle: (decision: ApprovalDecision) => void;
};

export const createActionApprovals = () => {
  const side = createEventQueue<HarnessEvent>();
  const pending = new Map<string, PendingQuestion>();

  const request: ApproveAction = async (asked) => {
    const requestId = `${BROWSER_STEP_REQUEST}${crypto.randomUUID()}`;
    const toolCall = nativeToolCall(requestId, {
      name: HARNESS_TOOL_NAMES.browser,
      input: approvalCall(asked),
    });
    const complete = (status: ChatLocalRunToolStatus) => {
      side.push({
        type: "tool.completed",
        toolCall,
        result: {
          content: chatLocalRunToolResultContent({
            name: HARNESS_TOOL_NAMES.browser,
            result: { status },
          }),
          status: status === "completed" ? "succeeded" : "failed",
        },
      });
    };
    const { promise, resolve } = Promise.withResolvers<ApprovalDecision>();
    // The question's end goes into the stream as it is settled, not when
    // this call resumes: a stream that is ending still carries it.
    const settle = (decision: ApprovalDecision) => {
      asked.signal.removeEventListener("abort", withdraw);
      side.push({ type: "interaction.resolved", requestId });
      if (decision === APPROVAL_DECISION.deny) {
        complete(asked.signal.aborted ? "interrupted" : "declined");
      }
      resolve(decision);
    };
    // The agent's call ended (a harness timeout, a stop): the question is
    // withdrawn, never answered later for an action that cannot run.
    const withdraw = () => {
      if (pending.delete(requestId)) {
        settle(APPROVAL_DECISION.deny);
      }
    };
    pending.set(requestId, { asked, settle });
    side.push({
      type: "approval.requested",
      request: {
        requestId,
        kind: "tool",
        toolCall,
        toolNamedBy: "harness",
        paths: [],
        fields: [],
        grants: [],
        lasting: null,
        reason: approvalReason(asked),
        // Approving for the session always allows the step's website,
        // which only a page that can hold an approval offers.
        options: asked.site === null ? ONCE_OPTIONS : SITE_OPTIONS,
      },
    });
    if (asked.signal.aborted) {
      withdraw();
    } else {
      asked.signal.addEventListener("abort", withdraw, { once: true });
    }
    const answered = await promise;
    if (answered === APPROVAL_DECISION.deny) {
      return { decision: APPROVAL_DECISION.deny, finish: () => undefined };
    }
    let finished = false;
    return {
      decision:
        answered === SESSION_APPROVAL && asked.site !== null
          ? APPROVAL_DECISION.approveSite
          : APPROVAL_DECISION.approve,
      finish: (status) => {
        if (!finished) {
          finished = true;
          complete(status);
        }
      },
    } satisfies ApprovalTicket;
  };

  /** Settles every open question as declined: the run is ending. */
  const declineAll = () => {
    for (const [requestId, { settle }] of pending) {
      pending.delete(requestId);
      settle(APPROVAL_DECISION.deny);
    }
  };

  /**
   * Settles as approved every open question whose step the run's gate now
   * runs without asking, as it stands: after the member always allowed a
   * website, here or in chat, the other steps waiting on that website go
   * on. A question the gate still asks, for another website or for a reason
   * no website approval answers (a sign-in, a field that may hold a secret,
   * a level that asks about every such step), keeps waiting. `taken` runs
   * for each before its end is reported, with the id it was asked under.
   */
  const settleAllowed = (taken: (requestId: string) => void) => {
    for (const [requestId, { asked, settle }] of pending) {
      if (asked.allowedNow()) {
        pending.delete(requestId);
        taken(requestId);
        settle(APPROVAL_DECISION.approve);
      }
    }
  };

  return {
    request,
    /**
     * Whether `requestId` is one of these questions, open or closed: a late
     * answer to one withdrawn never reaches the harness, which never asked.
     */
    asked: (requestId: string): boolean =>
      requestId.startsWith(BROWSER_STEP_REQUEST),
    /**
     * Answers the question `requestId` (the id it was asked under); false
     * when it is not one of these, so the harness's own approvals go on.
     * An answer that always allows the step's website adds it to the run's
     * approvals before the step goes on; `settleAllowed` then lets the
     * other questions it answers go on too.
     */
    answer: (
      requestId: string,
      decision: ApprovalDecision,
      /** Runs before the question's end is reported: the answer reached it. */
      taken: () => void = () => undefined,
    ): boolean => {
      const question = pending.get(requestId);
      if (question === undefined) {
        return false;
      }
      pending.delete(requestId);
      if (decision === SESSION_APPROVAL) {
        question.asked.allowSite?.();
      }
      taken();
      question.settle(decision);
      return true;
    },
    settleAllowed,
    declineAll,
    /**
     * The harness's events with these questions' events beside them, in
     * the order they happen; ends with the harness's, after whatever is
     * still open was declined and reported. The harness's events are moved
     * into the questions' queue, so a turn of any length holds one reader.
     */
    async *withEvents(
      harness: AsyncIterable<HarnessEvent>,
    ): AsyncGenerator<HarnessEvent> {
      const moved = (async () => {
        for await (const event of harness) {
          side.push(event);
        }
      })();
      const ended = async () => {
        // Observed here so a failure is never unhandled while the queue
        // drains.
        const outcome = await Result.tryPromise({
          try: async () => {
            await moved;
          },
          catch: (cause) => ({ cause }),
        });
        declineAll();
        side.close();
        return outcome;
      };
      const closed = ended();
      try {
        yield* side.items;
        const harnessEnd = await closed;
        if (Result.isError(harnessEnd)) {
          // Awaiting the rejected promise ends the stream with its failure.
          await moved;
        }
      } finally {
        declineAll();
        side.close();
      }
    },
  };
};

export type ActionApprovals = ReturnType<typeof createActionApprovals>;
