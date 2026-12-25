import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";

import { createChatCommands } from "@/state/chat-commands";

let commands: ReturnType<typeof createChatCommands> | undefined;
export const getChatCommands = () =>
  (commands ??= createChatCommands(
    async (content) =>
      await digestStringAsync(CryptoDigestAlgorithm.SHA256, content),
  ));
