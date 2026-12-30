import { useState, useTransition } from "react";

import { Result } from "better-result";

import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";

import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { readWaitingCallInput } from "@/state/chat-waiting-call-input";

type WaitingCall = {
  source: AccessTokenSource;
  threadId: string;
  toolCallId: string;
  toolName: string;
};

/** What the server says of a waiting call to a connected service; `null`
 *  where it could not be read. */
export const useWaitingCallRead = ({
  source,
  threadId,
  toolCallId,
  toolName,
}: WaitingCall) => {
  const { end } = useSession();
  const read = async (): Promise<ChatWaitingCallInput | null> => {
    const sent = await readWaitingCallInput({
      fetch,
      source,
      threadId,
      toolCallId,
      toolName,
    });
    if (Result.isError(sent) && sent.error._tag === "SignedOutError") {
      end(source);
    }
    return sent.unwrapOr(null);
  };
  const [load, setLoad] = useState(read);
  const [reading, startReading] = useTransition();
  const readAgain = () => {
    startReading(() => {
      setLoad(read());
    });
  };
  return { load, readAgain, reading };
};
