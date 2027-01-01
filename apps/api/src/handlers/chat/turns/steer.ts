import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_STEER_SOURCE,
  type ChatLocalRunSteerOutcome,
  chatLocalRunSteerRequestSchema,
  type ChatLocalRunSteerSource,
} from "@stll/api-contract/chat-run-target";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { readChatTurnView } from "@/api/handlers/chat/chat-turn-persistence";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { lockQueueThreadOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import {
  clearSteeredQueuedMessageOnTx,
  markSteeredQueuedMessageOnTx,
  steeredMessageIdOf,
} from "@/api/handlers/chat/queue/steered-message";
import { steerTextOf } from "@/api/handlers/chat/turns/steer-text";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { usableWorkspaceIds } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Hand a message to a turn of one of your chat threads while it runs on " +
    "your computer, so the turn goes on with it instead of stopping. " +
    "Idempotent on `inputId`. `text` is read the way a sent message's " +
    "text is, and the turn is handed what it reads as; text that reads " +
    "as nothing is a 422. `queued`: the computer was handed the " +
    "message, and the turn's stream says whether its harness took it. " +
    "`source`: `composer` for a message just written, or `queued` with " +
    "the `revision` read for the queued message `inputId`, which leaves " +
    "the queue once the turn took it. `refused` with a `reason`: " +
    "`turn_not_running`, `no_run` (no run on a computer yet, or it ended), " +
    "`harness_cannot_steer`, `run_full`, or `queued_message_changed` (the " +
    "queued message was edited, sent or removed since, is queued to be " +
    "sent anonymized, which a turn on a computer never is, or carries " +
    "files, which a steer does not hand over); queue the message as the " +
    "next one. A turn outside the thread, or one you cannot see, is " +
    "a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "realtime_stream" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    turnId: resourceIdSchema("chatTurn"),
  }),
  body: chatLocalRunSteerRequestSchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

/** One answer type for every branch, so the route infers the whole union. */
const answer = (steer: ChatLocalRunSteerOutcome) => Result.ok({ steer });

type QueuedSteerMark = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  source: ChatLocalRunSteerSource;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  id: SafeId<"chatMessage">;
};

/**
 * Mark a queued message as handed to the turn at the revision the member
 * read, before the computer is handed it: the run's report on the steer then
 * finds the mark (`createSteeredQueue`). A message just written has no mark.
 * Taking the message back between the mark and the dispatch does not stop the
 * steer: the member handed it over first, as when they take it back after.
 */
const markQueuedSteer = async ({
  id,
  organizationId,
  safeDb,
  source,
  threadId,
  userId,
}: QueuedSteerMark): Promise<
  Result<
    "marked" | "changed" | "not-raw" | "has-files" | "unqueued",
    SafeDbError
  >
> => {
  switch (source.type) {
    case CHAT_LOCAL_RUN_STEER_SOURCE.composer:
      return Result.ok("unqueued");
    case CHAT_LOCAL_RUN_STEER_SOURCE.queued:
      return await safeDb(async (tx) =>
        (await lockQueueThreadOnTx({
          organizationId,
          threadId,
          tx,
          userId,
        })) === undefined
          ? "changed"
          : await markSteeredQueuedMessageOnTx({
              id,
              revision: source.revision,
              threadId,
              tx,
            }),
      );
    default:
      source satisfies never;
      return panic("Unhandled steer source");
  }
};

/**
 * Steer a running local turn with a queued message. The turn's own run is
 * the only one this reaches: the run is looked up by this member, thread and
 * turn, never named by the request.
 */
const steerChatTurn = createSafeRootHandler(
  config,
  async function* ({
    body,
    getAccessibleWorkspaces,
    params,
    safeDb,
    session,
    user,
  }) {
    const { threadId, turnId } = params;
    const turn = yield* Result.await(
      readChatTurnView({ safeDb, threadId, turnId, userId: user.id }),
    );
    if (turn === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Chat turn not found",
        }),
      );
    }
    if (turn.status !== "running") {
      return answer({ type: "refused", reason: "turn_not_running" });
    }
    // Read before anything is marked, so words the turn cannot be handed
    // leave the queued message as it was.
    const text = yield* steerTextOf(
      body.text,
      usableWorkspaceIds(
        yield* Result.await(
          Result.tryPromise(async () => await getAccessibleWorkspaces()),
        ),
      ),
    );
    const organizationId = session.activeOrganizationId;
    const id = steeredMessageIdOf(body.inputId);
    const marked = yield* Result.await(
      markQueuedSteer({
        id,
        organizationId,
        safeDb,
        source: body.source,
        threadId,
        userId: user.id,
      }),
    );
    switch (marked) {
      case "marked":
      case "unqueued":
        break;
      // A message queued anonymized, or one with files, is refused like one
      // changed since: the turn is never handed its text raw, nor its text
      // without its files; the member's client sends it next instead.
      case "changed":
      case "not-raw":
      case "has-files":
        return answer({ type: "refused", reason: "queued_message_changed" });
      default:
        marked satisfies never;
        return panic("Unhandled queued steer mark");
    }
    const steered = await getDesktopRunnerControl().control.steerChatTurn({
      owner: { userId: user.id, organizationId },
      chat: { threadId, turnId },
      inputId: body.inputId,
      text,
    });
    // A refused steer reached no computer, so no report settles its mark. A
    // store failure may still have queued the command; its report does.
    if (
      steered.isOk() &&
      steered.value.type === "refused" &&
      marked === "marked"
    ) {
      yield* Result.await(
        safeDb(async (tx) => {
          if (
            (await lockQueueThreadOnTx({
              organizationId,
              threadId,
              tx,
              userId: user.id,
            })) !== undefined
          ) {
            await clearSteeredQueuedMessageOnTx({ id, threadId, tx });
          }
        }),
      );
    }
    if (steered.isErr()) {
      // The request's bounds are the command's, so only the store can fail.
      return steered.error._tag === "DatabaseError"
        ? Result.err(steered.error)
        : panic("A steer the request schema admits broke the command contract");
    }
    return answer(steered.value);
  },
);

// A queued message's steer mark is written under the member's thread lock,
// the row its turns and queue changes lock; the runner command is serialized
// by the runner store, and the turn itself is not written.

export default steerChatTurn;
