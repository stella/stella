import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatThreads, chatWaitingCallInputs } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { lockRunningChatTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/** What a call to a service will send once its member allows it. */
export type WaitingCallInput = {
  input: unknown;
  /** The service as it was when the call was shown (`ConnectorAccount`). */
  sourceKey: string;
  toolCallId: string;
};

/** What was kept for an answered call. */
type TakenCallInput =
  | { type: "kept"; input: unknown }
  /** Nothing: the call was asked with what the conversation shows. */
  | { type: "none" }
  /** What was kept is not for this call to send: it was given out before, or
   *  belongs to another service or account, or the turn has ended. */
  | { type: "refused" };

/** The one execution that may keep and take what the calls of a turn send. */
type TurnExecution = { executionId: string; id: SafeId<"chatTurn"> };

/** The calls of one turn that wait for their member's answer. */
export type WaitingCallInputs = {
  /** Keeps `waiting` as all of the turn's waiting calls; nothing once the
   *  turn has ended. */
  replace: (
    waiting: readonly WaitingCallInput[],
  ) => Promise<Result<"ended" | "kept", ChatToolError | SafeDbError>>;
  /** Gives an answered call what it was shown to send, once. */
  take: (
    call: Omit<WaitingCallInput, "input">,
  ) => Promise<Result<TakenCallInput, SafeDbError>>;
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
  safeDb,
  threadId,
}: {
  execution: TurnExecution;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}): WaitingCallInputs => {
  const turn = { executionId: execution.executionId, turnId: execution.id };
  return {
    replace: async (waiting) => {
      const rows = waiting.map(({ input, sourceKey, toolCallId }) => ({
        inputJson: JSON.stringify(input),
        sourceKey,
        threadId,
        toolCallId,
        turnId: execution.id,
      }));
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
        // The end of a turn deletes what its calls would send.
        if (!(await lockRunningChatTurnOnTx({ ...turn, tx }))) {
          return "ended" as const;
        }
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        await tx
          .delete(chatWaitingCallInputs)
          .where(eq(chatWaitingCallInputs.turnId, execution.id));
        if (rows.length > 0) {
          // audit: skip — internal turn coordination; the call's execution is audited when it runs
          await tx.insert(chatWaitingCallInputs).values(rows);
        }
        return "kept" as const;
      });
    },
    take: async ({ sourceKey, toolCallId }) =>
      await safeDb(async (tx): Promise<TakenCallInput> => {
        if (!(await lockRunningChatTurnOnTx({ ...turn, tx }))) {
          return { type: "refused" };
        }
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        const [row] = await tx
          .delete(chatWaitingCallInputs)
          .where(
            and(
              eq(chatWaitingCallInputs.turnId, execution.id),
              eq(chatWaitingCallInputs.toolCallId, toolCallId),
            ),
          )
          .returning({
            inputJson: chatWaitingCallInputs.inputJson,
            sourceKey: chatWaitingCallInputs.sourceKey,
          });
        if (row === undefined) {
          return { type: "none" };
        }
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        await tx.insert(chatWaitingCallInputs).values({
          inputJson: null,
          sourceKey: row.sourceKey,
          threadId,
          toolCallId,
          turnId: execution.id,
        });
        if (row.inputJson === null || row.sourceKey !== sourceKey) {
          return { type: "refused" };
        }
        const input: unknown = JSON.parse(row.inputJson);
        return { type: "kept", input };
      }),
  };
};
