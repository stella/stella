import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatThreads, chatWaitingCallInputs } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/** What a call to a service will send once its member allows it. */
export type WaitingCallInput = {
  input: unknown;
  /** The service as it was when the call was shown (`ConnectorAccount`). */
  sourceKey: string;
  toolCallId: string;
};

/** The calls of one turn that wait for their member's answer. */
export type WaitingCallInputs = {
  /** Keeps `waiting` as all of the turn's waiting calls. */
  replace: (
    waiting: readonly WaitingCallInput[],
  ) => Promise<Result<void, ChatToolError | SafeDbError>>;
  /** Gives an answered call what it was shown to send, once. None when nothing
   *  was shown, or for another service or account. */
  take: (
    call: Omit<WaitingCallInput, "input">,
  ) => Promise<Result<{ input: unknown } | null, SafeDbError>>;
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
    const input: unknown = JSON.parse(row.inputJson);
    return { input };
  });
};

export const createWaitingCallInputs = ({
  safeDb,
  threadId,
  turnId,
}: {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
}): WaitingCallInputs => ({
  replace: async (waiting) => {
    const rows = waiting.map(({ input, sourceKey, toolCallId }) => ({
      inputJson: JSON.stringify(input),
      sourceKey,
      threadId,
      toolCallId,
      turnId,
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
      // audit: skip — internal turn coordination; the call's execution is audited when it runs
      await tx
        .delete(chatWaitingCallInputs)
        .where(eq(chatWaitingCallInputs.turnId, turnId));
      if (rows.length > 0) {
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        await tx.insert(chatWaitingCallInputs).values(rows);
      }
    });
  },
  take: async ({ sourceKey, toolCallId }) => {
    const taken = await safeDb(
      async (tx) =>
        // audit: skip — internal turn coordination; the call's execution is audited when it runs
        await tx
          .delete(chatWaitingCallInputs)
          .where(
            and(
              eq(chatWaitingCallInputs.turnId, turnId),
              eq(chatWaitingCallInputs.toolCallId, toolCallId),
            ),
          )
          .returning({
            inputJson: chatWaitingCallInputs.inputJson,
            sourceKey: chatWaitingCallInputs.sourceKey,
          }),
    );
    return taken.map(([row]) => {
      if (row?.sourceKey !== sourceKey) {
        return null;
      }
      const input: unknown = JSON.parse(row.inputJson);
      return { input };
    });
  },
});
