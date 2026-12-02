import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  readChatTurnView,
  stopChatTurnOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import { stopLocalChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * How long a stop waits for a run this process produces to store its outcome,
 * before answering that the stop is recorded but not yet settled.
 */
const LOCAL_STOP_SETTLE_WAIT_MS = 10_000;

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Stop a turn of a chat thread you own or work in, whoever sent it. " +
    "Idempotent: the answer is the " +
    "turn as it now stands. 200 when the turn is settled, by this request or " +
    "before it (a turn that completed first stays completed); 202 when the " +
    "turn still runs and its owner will settle it as stopped. A turn outside " +
    "the thread, or one you cannot see, is a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "realtime_stream" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    turnId: resourceIdSchema("chatTurn"),
  }),
} satisfies HandlerConfig;

const settledWithin = async (
  settled: Promise<unknown>,
  timeoutMs: number,
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const turnNotFound = () =>
  new HandlerError({ status: 404, message: "Chat turn not found" });

/** The turn still runs: the stop is recorded and its owner settles it. */
const STOP_ACCEPTED_STATUS = 202;

const cancelChatTurn = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId, turnId },
    recordAuditEvent,
    safeDb,
    set,
    user,
  }) {
    // Whoever may write the thread may stop its turn, its owner or any
    // co-worker, whoever's message started it; the stop is recorded with
    // who asked for it when it ends someone else's turn.
    const stop = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            const stopped = await stopChatTurnOnTx({
              pings,
              threadId,
              tx,
              turnId,
            });
            if (
              stopped.type !== "not-found" &&
              stopped.senderUserId !== user.id
            ) {
              await recordAuditEvent(tx, {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
                resourceId: threadId,
                workspaceId: stopped.workspaceId,
                metadata: {
                  turnStop: { turnId, senderUserId: stopped.senderUserId },
                },
              });
            }
            return stopped;
          }),
      ),
    );
    switch (stop.type) {
      case "not-found":
        return Result.err(turnNotFound());
      case "settled":
        return Result.ok({ turn: stop.turn });
      case "requested": {
        // The intent is committed, so an owner elsewhere settles on it too;
        // this only spares a run this process produces the poll's delay.
        const localRun = stopLocalChatTurnRun(stop.executionId);
        if (localRun !== null) {
          await settledWithin(localRun, LOCAL_STOP_SETTLE_WAIT_MS);
        }
        const turn =
          localRun === null
            ? stop.turn
            : yield* Result.await(
                readChatTurnView({
                  safeDb,
                  threadId,
                  turnId,
                  userId: stop.senderUserId,
                }),
              );
        if (turn === null) {
          return Result.err(turnNotFound());
        }
        if (turn.status === "running") {
          set.status = STOP_ACCEPTED_STATUS;
        }
        return Result.ok({ turn });
      }
      default:
        stop satisfies never;
        return panic(`Unhandled stop: ${String(stop)}`);
    }
  },
);

export default cancelChatTurn;
