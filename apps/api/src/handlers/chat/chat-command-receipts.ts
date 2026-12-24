import { Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
  type ChatCommandType,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";

import {
  abortTransaction,
  type SafeDb,
  type SafeDbError,
} from "@/api/db/safe-db";
import { chatCommandReceipts } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ResponseHeaders } from "@/api/http/context";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/**
 * A member's command (a send, an answer) under the id their client chose
 * (`@stll/api-contract/chat-command`).
 */
export type ChatCommand = {
  commandId: string;
  type: ChatCommandType;
};

/**
 * The command a request carries: its id from `CHAT_COMMAND_ID_HEADER`, typed
 * by what the request does. A request without one carries none; a malformed
 * id is refused, since a retry could not be matched to it.
 */
export const chatCommandOf = (
  headers: Readonly<Record<string, string>>,
  type: ChatCommandType,
): Result<ChatCommand | undefined, HandlerError<400>> => {
  const header = headers[CHAT_COMMAND_ID_HEADER];
  if (header === undefined) {
    return Result.ok(undefined);
  }
  return v.is(v.pipe(v.string(), v.uuid()), header)
    ? Result.ok({ commandId: header.toLowerCase(), type })
    : Result.err(
        new HandlerError({
          status: 400,
          code: CHAT_COMMAND_ERROR_CODE.invalidId,
          message: `${CHAT_COMMAND_ID_HEADER} must be a UUID`,
        }),
      );
};

/** The command was accepted earlier: the request is not run again. */
export class ChatCommandReplayedError extends TaggedError(
  "ChatCommandReplayedError",
)<{
  message: string;
  /**
   * The turn the first attempt started or continued, or null once that turn
   * left the thread (an edit from an earlier message removed it): the
   * command was still taken, and is not run again.
   */
  turnId: SafeId<"chatTurn"> | null;
}> {}

const commandConflict = () =>
  new HandlerError({
    status: 409,
    code: CHAT_COMMAND_ERROR_CODE.conflict,
    message:
      "The command id was already used for another chat thread or command",
  });

type ChatCommandScope = {
  command: ChatCommand;
  threadId: SafeId<"chatThread">;
};

/**
 * What a stored receipt of the command says about this request: replay the
 * accepted outcome, refuse an id used elsewhere, or nothing when the command
 * has no receipt. Row-level security shows only the member's own receipts.
 */
export const chatCommandReceiptOutcomeOnTx = async ({
  command,
  threadId,
  tx,
}: ChatCommandScope & { tx: Transaction }): Promise<
  ChatCommandReplayedError | HandlerError<409> | undefined
> => {
  const receipt = (
    await tx
      .select({
        commandType: chatCommandReceipts.commandType,
        threadId: chatCommandReceipts.threadId,
        turnId: chatCommandReceipts.turnId,
      })
      .from(chatCommandReceipts)
      .where(eq(chatCommandReceipts.commandId, command.commandId))
      .limit(1)
  ).at(0);
  if (receipt === undefined) {
    return undefined;
  }
  return receipt.threadId === threadId && receipt.commandType === command.type
    ? new ChatCommandReplayedError({
        message: "The command was accepted earlier",
        turnId: receipt.turnId,
      })
    : commandConflict();
};

/** The receipt check of a request before it plans any work. */
export const readChatCommandReceiptOutcome = async ({
  safeDb,
  ...scope
}: ChatCommandScope & { safeDb: SafeDb }): Promise<
  Result<ChatCommandReplayedError | HandlerError<409> | undefined, SafeDbError>
> =>
  await safeDb(
    async (tx) => await chatCommandReceiptOutcomeOnTx({ ...scope, tx }),
  );

/**
 * Record that the command was accepted, in the transaction that accepted it.
 * An id another receipt already holds (another thread's, or a receipt this
 * member cannot see) aborts the transaction, so nothing the command did is
 * kept.
 */
export const insertChatCommandReceiptOnTx = async ({
  command,
  organizationId,
  threadId,
  turnId,
  tx,
  userId,
}: ChatCommandScope & {
  organizationId: SafeId<"organization">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<void> => {
  // audit: skip — a retry key of a command whose own writes are audited in this transaction
  const inserted = await tx
    .insert(chatCommandReceipts)
    .values({
      commandId: command.commandId,
      commandType: command.type,
      organizationId,
      threadId,
      turnId,
      userId,
    })
    .onConflictDoNothing()
    .returning({ commandId: chatCommandReceipts.commandId });
  if (inserted.length === 0) {
    abortTransaction(commandConflict());
  }
};

/**
 * The answer to a replayed command: a 409 a client reads as success (see
 * `chatCommandOutcomeOf`), naming the turn the first attempt started or
 * continued in the turn header, so the client joins that turn. A receipt
 * whose turn has since left the thread names none: the client reads that as
 * a refusal and keeps the member's text, and nothing runs twice.
 */
export const chatCommandReplayResponse = (
  replayed: ChatCommandReplayedError,
  headers: ResponseHeaders,
): HandlerError<409> => {
  if (replayed.turnId !== null) {
    headers[CHAT_RESPONSE_HEADER.turnId] = replayed.turnId;
  }
  return new HandlerError({
    status: 409,
    code: CHAT_COMMAND_ERROR_CODE.replayed,
    message: "The command was accepted earlier; join its turn",
  });
};

const REFUSED_COMMAND_LOOKUP_FAILURE = failureSink({
  event: "chat.refused_command_lookup",
  expected: [],
});

/**
 * What the refusal of a command's request says of the command, whatever
 * refused it: a command an earlier attempt had accepted is answered as its
 * replay; one without a receipt of its own is named in
 * `CHAT_RESPONSE_HEADER.commandNotAccepted`. Nothing is said when the receipt
 * cannot be read, or when this attempt was accepted before it failed, which
 * the turn header already says.
 */
export const answerRefusedChatCommand = async ({
  command,
  headers,
  safeDb,
  threadId,
}: ChatCommandScope & {
  headers: ResponseHeaders;
  safeDb: SafeDb;
}): Promise<HandlerError<409> | undefined> => {
  if (headers[CHAT_RESPONSE_HEADER.turnId] !== undefined) {
    return undefined;
  }
  const receipted = await readChatCommandReceiptOutcome({
    command,
    safeDb,
    threadId,
  });
  if (Result.isOk(receipted) && ChatCommandReplayedError.is(receipted.value)) {
    return chatCommandReplayResponse(receipted.value, headers);
  }
  if (Result.isOk(receipted)) {
    headers[CHAT_RESPONSE_HEADER.commandNotAccepted] = command.commandId;
  } else {
    observeFailure(receipted.error, { sink: REFUSED_COMMAND_LOOKUP_FAILURE });
  }
  return undefined;
};
