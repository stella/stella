import { Result } from "better-result";
import * as v from "valibot";

import {
  type ChatLocalRunRequestAnswerOutcome,
  chatLocalRunRequestAnswerRequestSchema,
} from "@stll/api-contract/chat-local-run-request";
import { uuidSchema } from "@stll/api-contract/uuid";

import {
  readChatTurnView,
  stopChatTurnOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import { stopLocalChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { answerRunRequest } from "@/api/lib/desktop-runner/request-answers";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Answer what a turn of one of your chat threads, running on your " +
    "computer, asked you: an approval of one step or a blocking question. " +
    "The turn keeps running while it waits; the answer goes to the run " +
    "beside it. An answer is keyed by its request: the first one reaches " +
    "the run and the same answer again replays its receipt. `answered`: on " +
    "its way, and the turn's stream says once the run took it. " +
    "`already_resolved`: another answer to it is on its way or was taken, " +
    "and this one was not sent. `expired` with an `expiry` " +
    "(`run_finished`, `run_failed`, `withdrawn`, `run_lost`): the run no " +
    "longer waits for it. `cancelled`: the turn was stopped first. " +
    "`refused` with a `reason` (`invalid_answer`, `partial_answer_not_taken`, `run_full`). A request " +
    "outside the turn, or one you cannot see, is a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "realtime_stream" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    turnId: resourceIdSchema("chatTurn"),
    // In lower case, as its run asked it (`spellsRequestsPlainly`).
    requestId: uuidSchema,
  }),
  body: chatLocalRunRequestAnswerRequestSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Queues one answer to the caller's own run in the desktop runner store, which takes the caller's runner capacity lock inside its own transaction, as the runner's other writes do; a dismissal stops the turn through the turn stop, which locks the thread itself.",
  },
} satisfies HandlerConfig;

/** One answer type for every branch, so the route infers the whole union. */
const answered = (outcome: ChatLocalRunRequestAnswerOutcome) =>
  Result.ok({ outcome });

const notFound = (message: string) =>
  Result.err(new HandlerError({ status: 404, code: "not_found", message }));

/**
 * Answer a request of a local turn's run. The turn's own run is the only
 * one this reaches: the run is looked up by this member, thread, turn and
 * request, never named by the caller.
 */
const answerChatTurnRequest = createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, user }) {
    const { threadId, turnId, requestId } = params;
    const turn = yield* Result.await(
      readChatTurnView({ safeDb, threadId, turnId, userId: user.id }),
    );
    if (turn === null) {
      return notFound("Chat turn not found");
    }
    // An accepted turn has no run yet, which asked nothing. Any other
    // turn's request is read from its run: a run that ended says how.
    if (turn.status === "accepted") {
      return notFound("Chat turn request not found");
    }
    // The member's stop, as the turn's Stop records it: the turn's owner
    // settles it stopped, and the cut stops the run on the computer.
    const stopTurn = async () => {
      const stop = await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await stopChatTurnOnTx({ pings, threadId, tx, turnId }),
          ),
      );
      // The intent is committed, so an owner elsewhere settles on it too;
      // this only spares a run this process produces the poll's delay.
      if (stop.isOk() && stop.value.type === "requested") {
        const { executionId } = stop.value;
        // loss-ok: the stop is stored on the turn, and its run reads it with
        // the next heartbeat
        detached(async () => {
          await stopLocalChatTurnRun(executionId);
        }, "answer-request.stop");
      }
      return stop;
    };
    const outcome = yield* Result.await(
      answerRunRequest(
        { ...getDesktopRunnerControl().control, stopTurn },
        {
          owner: {
            userId: user.id,
            organizationId: session.activeOrganizationId,
          },
          chat: { threadId, turnId },
          requestId,
          answer: body.answer,
        },
      ),
    );
    return outcome === null
      ? notFound("Chat turn request not found")
      : answered(outcome);
  },
);

export default answerChatTurnRequest;
