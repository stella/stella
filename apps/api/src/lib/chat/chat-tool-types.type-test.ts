import type { ProviderTool } from "@tanstack/ai";
import { expectTypeOf } from "bun:test";

import type { ChatTool } from "@/api/lib/chat/chat-tool-types";

type ProviderRunMark = Pick<
  ProviderTool<string, string>,
  "~provider" | "~toolKind"
>;
type UnmarkedChatTool = Omit<ChatTool, keyof ProviderRunMark>;

// A chat registers only tools stella runs, on the server or on the page. One
// the provider runs would answer inside its own call.
expectTypeOf<ProviderTool<string, string>>().not.toExtend<ChatTool>();
// Its mark alone keeps it out, whatever else it shares with a chat's tools.
expectTypeOf<UnmarkedChatTool & ProviderRunMark>().not.toExtend<ChatTool>();
expectTypeOf<UnmarkedChatTool>().toExtend<ChatTool>();
