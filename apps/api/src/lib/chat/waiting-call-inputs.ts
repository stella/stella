import { panic, Result } from "better-result";
import { and, eq, ne, notInArray } from "drizzle-orm";

import type { EndedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatThreads, chatWaitingCallInputs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockRunningChatTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  chatThreadHeld,
  lockChatThreadForHistoryRewrite,
} from "@/api/lib/workspaces/legal-holds/holds";

/** What a call to a service will send once its member allows it. */
export type WaitingCallInput = {
  input: unknown;
  /** The service as it was when the call was shown (`ConnectorAccount`). */
  sourceKey: string;
  toolCallId: string;
};

/** A call the turn asks about: with what it will send, or as it stood. */
type AskedCall = WaitingCallInput | Pick<WaitingCallInput, "toolCallId">;

/** What was kept for an answered call. */
type TakenCallInput =
  | { type: "kept"; input: unknown }
  /** Nothing yet: the call was asked with what the conversation shows. */
  | { type: "none" }
  /** The call was answered before, and may have been sent then. */
  | { type: "given-before" }
  /** What was kept is not for this call to send: it belongs to another service
   *  or account, or the turn has ended; or the member was shown kept arguments
   *  and there are none. */
  | { type: "refused" };

/** The one execution that may keep and take what the calls of a turn send. */
type TurnExecution = { executionId: string; id: SafeId<"chatTurn"> };

/** The calls of one turn that wait for their member's answer. */
export type WaitingCallInputs = {
  /** Keeps `asked` as all of the turn's waiting calls, without those taken
   *  before; nothing once the turn has ended. A call without an input stays
   *  as it is kept. */
  replace: (
    asked: readonly AskedCall[],
  ) => Promise<Result<"ended" | "kept", ChatToolError | SafeDbError>>;
  /** Gives an answered call what it was shown to send, once. */
  take: (
    call: Omit<WaitingCallInput, "input">,
  ) => Promise<Result<TakenCallInput, SafeDbError>>;
  /** How the allowed calls stand that this run did not make, by their id. */
  endings: Map<string, EndedApprovedCallOutput>;
};

/** What a waiting call will send, for the owner of its thread; none for
 *  anybody else and once the call no longer waits. */
export const readWaitingCallInput = async (
  safeDb: SafeDb,
  {
    organizationId,
    threadId,
    toolCallId,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    threadId: SafeId<"chatThread">;
    toolCallId: string;
    userId: SafeId<"user">;
  },
): Promise<Result<{ input: unknown } | null, SafeDbError>> => {
  const read = await safeDb(
    async (tx) =>
      await tx
        .select({ inputJson: chatWaitingCallInputs.inputJson })
        .from(chatWaitingCallInputs)
        .innerJoin(
          chatThreads,
          eq(chatThreads.id, chatWaitingCallInputs.threadId),
        )
        .where(
          and(
            eq(chatWaitingCallInputs.threadId, threadId),
            eq(chatWaitingCallInputs.toolCallId, toolCallId),
            eq(chatWaitingCallInputs.state, "waiting"),
            eq(chatThreads.organizationId, organizationId),
            eq(chatThreads.userId, userId),
          ),
        )
        .limit(1),
  );
  return read.map(([row]) => {
    if (row === undefined) {
      return null;
    }
    const { inputJson } = row;
    if (inputJson === null) {
      return null;
    }
    const input: unknown = JSON.parse(inputJson);
    return { input };
  });
};

export const createWaitingCallInputs = ({
  execution,
  organizationId,
  safeDb,
  shown,
  threadId,
}: {
  execution: TurnExecution;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  /** The calls allowed in a window that showed what was kept for them
   *  (`shownCallInputs`), by their id. */
  shown: ReadonlySet<string>;
  threadId: SafeId<"chatThread">;
}): WaitingCallInputs => {
  const ofTurn = and(
    eq(chatWaitingCallInputs.threadId, threadId),
    eq(chatWaitingCallInputs.turnId, execution.id),
  );
  /** Holds the turn as it runs, after the hold fence and the thread, as every
   *  writer of a turn does; `retained` says what a call settles stays. */
  const holdTurnOnTx = async (
    tx: Transaction,
  ): Promise<{ type: "ended" } | { type: "running"; retained: boolean }> => {
    await lockChatThreadForHistoryRewrite({ tx, organizationId, threadId });
    const running = await lockRunningChatTurnOnTx({
      executionId: execution.executionId,
      turnId: execution.id,
      tx,
    });
    if (!running) {
      return { type: "ended" };
    }
    const [thread] = await tx
      .select({ retained: chatThreadHeld })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1);
    return thread === undefined
      ? panic("A running turn has no thread")
      : { type: "running", retained: thread.retained };
  };

  return {
    replace: async (asked) => {
      const rows = asked.flatMap((call) =>
        "input" in call
          ? [
              {
                id: createSafeId<"chatWaitingCallInput">(),
                inputJson: JSON.stringify(call.input),
                sourceKey: call.sourceKey,
                state: "waiting" as const,
                threadId,
                toolCallId: call.toolCallId,
                turnId: execution.id,
              },
            ]
          : [],
      );
      const asBefore = new Set(
        asked.flatMap((call) => ("input" in call ? [] : [call.toolCallId])),
      );
      if (
        rows.some(
          ({ inputJson }) =>
            Buffer.byteLength(inputJson) > LIMITS.chatWaitingCallInputBytesMax,
        )
      ) {
        return Result.err(
          new ChatToolError({
            kind: "limit",
            message:
              "The arguments of this call are too large to show for approval.",
          }),
        );
      }
      return await safeDb(async (tx) => {
        if (rows.length === 0) {
          // Only this execution keeps calls of its turn, so what is not there
          // needs no lock.
          const [left] = await tx
            .select({ id: chatWaitingCallInputs.id })
            .from(chatWaitingCallInputs)
            .where(
              and(
                ofTurn,
                eq(chatWaitingCallInputs.state, "waiting"),
                notInArray(chatWaitingCallInputs.toolCallId, [...asBefore]),
              ),
            )
            .limit(1);
          if (left === undefined) {
            return "kept" as const;
          }
        }
        const turn = await holdTurnOnTx(tx);
        if (turn.type === "ended") {
          return "ended" as const;
        }
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        const former = await tx
          .delete(chatWaitingCallInputs)
          .where(ofTurn)
          .returning();
        const taken = former.filter(({ state }) => state === "taken");
        const waiting = former.filter(
          ({ state, toolCallId }) =>
            state === "waiting" && asBefore.has(toolCallId),
        );
        const withdrawn = turn.retained
          ? former
              .filter((row) => row.state !== "taken" && !waiting.includes(row))
              .map((row) => ({ ...row, state: "withdrawn" as const }))
          : [];
        const takenIds = new Set(taken.map(({ toolCallId }) => toolCallId));
        const next = [
          ...taken,
          ...waiting,
          ...withdrawn,
          ...rows.filter(({ toolCallId }) => !takenIds.has(toolCallId)),
        ];
        if (next.length > 0) {
          // audit: skip — internal turn coordination; the call's execution is audited when it runs
          await tx.insert(chatWaitingCallInputs).values(next);
        }
        return "kept" as const;
      });
    },
    take: async ({ sourceKey, toolCallId }) =>
      await safeDb(async (tx): Promise<TakenCallInput> => {
        const turn = await holdTurnOnTx(tx);
        if (turn.type === "ended") {
          return { type: "refused" };
        }
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        const [row] = await tx
          .delete(chatWaitingCallInputs)
          .where(
            and(
              ofTurn,
              eq(chatWaitingCallInputs.toolCallId, toolCallId),
              // Kept by a hold alone, which changes no answer.
              ne(chatWaitingCallInputs.state, "withdrawn"),
            ),
          )
          .returning();
        if (row === undefined) {
          // Marks the call as taken, so that a repeated one is refused.
          // audit: skip — internal turn coordination; the call's execution is audited when it runs
          await tx.insert(chatWaitingCallInputs).values({
            id: createSafeId<"chatWaitingCallInput">(),
            sourceKey,
            state: "taken",
            threadId,
            toolCallId,
            turnId: execution.id,
          });
          return { type: shown.has(toolCallId) ? "refused" : "none" };
        }
        const waits = row.state === "waiting";
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        await tx.insert(chatWaitingCallInputs).values({
          ...row,
          inputJson: turn.retained || !waits ? row.inputJson : null,
          state: "taken",
        });
        if (!waits) {
          return { type: "given-before" };
        }
        const { inputJson } = row;
        if (inputJson === null || row.sourceKey !== sourceKey) {
          return { type: "refused" };
        }
        const input: unknown = JSON.parse(inputJson);
        return { type: "kept", input };
      }),
    endings: new Map(),
  };
};
