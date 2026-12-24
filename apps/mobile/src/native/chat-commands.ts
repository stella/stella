import { randomUUID } from "expo-crypto";

import { createChatCommands } from "@/state/chat-commands";

let commands: ReturnType<typeof createChatCommands> | undefined;
export const getChatCommands = () =>
  (commands ??= createChatCommands(randomUUID));
