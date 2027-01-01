import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";

import type { ChatPart } from "@/api/handlers/chat/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type SavedReadingOptions = {
  id: string;
  /** The document text the tool answered with. */
  text: string;
  /** Any stored name: retired tools too, which no current part names. */
  toolName?: string;
};

/** A finished tool call and its result, as a chat keeps them. */
export const savedReading = ({
  id,
  text,
  toolName = "execute_typescript",
}: SavedReadingOptions): ChatPart[] => {
  const output = { success: true, result: { documents: [{ text }] } };
  return asTestRaw<ChatPart[]>([
    {
      type: "tool-call",
      id,
      name: toolName,
      arguments: "{}",
      input: {},
      metadata: {
        [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.server,
      },
      output,
      state: "complete",
    },
    {
      type: "tool-result",
      toolCallId: id,
      content: JSON.stringify(output),
      state: "complete",
    },
  ]);
};
