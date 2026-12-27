import { modelMessagesToUIMessages } from "@tanstack/ai";
import { panic } from "better-result";

/**
 * The approval id TanStack's engine gives the call `callId`, read off a call
 * its own converter rebuilds from an approved answer. Fixtures name an
 * approval with it (`scripts/chat-fixture-guard.ts`), never by a copy of the
 * engine's spelling.
 */
export const engineApprovalId = (callId: string): string => {
  const parts = modelMessagesToUIMessages([
    {
      content: null,
      role: "assistant",
      toolCalls: [
        {
          function: { arguments: "{}", name: "approved_tool" },
          id: callId,
          type: "function",
        },
      ],
    },
    {
      content: JSON.stringify({ approved: true, pendingExecution: true }),
      role: "tool",
      toolCallId: callId,
    },
  ]).flatMap((message) => message.parts);
  for (const part of parts) {
    if (part.type === "tool-call" && part.approval !== undefined) {
      return part.approval.id;
    }
  }
  return panic("The engine gave an approved call no approval");
};
