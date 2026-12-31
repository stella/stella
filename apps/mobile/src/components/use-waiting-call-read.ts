import { Result } from "better-result";

import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";

import { type Timer, withDeadline } from "@/connection/deadline";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { readWaitingCallInput } from "@/state/chat-waiting-call-input";

/** How long a card waits for the server before it draws its buttons. */
export const WAITING_CALL_READ_LIMIT_MS = 3000;

/** How long it waits again once the person asks to have a call read again. */
export const WAITING_CALL_RETRY_LIMIT_MS = 10_000;

type WaitingCall = { toolCallId: string; toolName: string };

/** What the server says of a waiting call to a connected service; `null`
 *  where it could not be read. */
export type WaitingCallRead = ChatWaitingCallInput | null;

/**
 * Reads waiting calls to connected services. A card draws its buttons from
 * what is read in time: a read settles once and drops a later answer.
 */
export const useWaitingCallRead = ({
  source,
  threadId,
}: {
  source: AccessTokenSource;
  threadId: string;
}) => {
  const { end } = useSession();
  const read = async (call: WaitingCall): Promise<WaitingCallRead> => {
    const sent = await readWaitingCallInput({
      fetch,
      source,
      threadId,
      ...call,
    });
    if (Result.isError(sent) && sent.error._tag === "SignedOutError") {
      end(source);
    }
    return sent.unwrapOr(null);
  };
  const readInTime = async (
    call: WaitingCall,
    timer: Timer,
    timeoutMs: number = WAITING_CALL_READ_LIMIT_MS,
  ): Promise<WaitingCallRead> =>
    (
      await withDeadline({
        timeoutMs,
        timer,
        work: async () => await read(call),
      })
    ).unwrapOr(null);
  return { readInTime };
};
