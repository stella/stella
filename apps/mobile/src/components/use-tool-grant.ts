import { useState } from "react";

import { Result } from "better-result";

import type { ChatToolGrantScope } from "@stll/api-contract/chat-tool-grants";

import { writeFailure } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { storeToolGrant } from "@/state/chat-tool-grants";

type UseToolGrantOptions = {
  /** Runs once the server holds the approval. */
  onGranted: () => void;
  source: AccessTokenSource;
  threadId: string;
};

/**
 * Stores a standing approval of a tool from the card that asks about it. The
 * card's call is allowed only once the server has the approval; a failure is
 * the card's to show.
 */
export const useToolGrant = ({
  onGranted,
  source,
  threadId,
}: UseToolGrantOptions) => {
  const { end } = useSession();
  const [granting, setGranting] = useState<ChatToolGrantScope>();
  const [failure, setFailure] = useState<WriteFailure | null>(null);

  const grant = async (toolName: string, scope: ChatToolGrantScope) => {
    setGranting(scope);
    setFailure(null);
    const stored = await storeToolGrant({
      fetch,
      scope,
      source,
      threadId,
      toolName,
    });
    setGranting(undefined);
    if (Result.isOk(stored)) {
      onGranted();
      return;
    }
    if (stored.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    setFailure(writeFailure(stored.error));
  };

  return { failure, grant, granting };
};
