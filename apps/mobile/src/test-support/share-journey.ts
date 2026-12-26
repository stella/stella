import { fetchWithTimeout } from "@/connection/http";
import { getChatDrafts } from "@/native/chat-drafts";

import { origin } from "./env";
import { sendToFixture } from "./share-transport";

export {
  answerChatTurnRequest,
  applyChatEvent,
  cancelChatTurn,
  continueChatTurn,
  continuedAnswer,
  editChatTurn,
  EMPTY_ANSWER,
  regenerateChatTurn,
  steerChatTurn,
} from "@/state/chat-stream";
export const sendChatMessage = sendToFixture(
  origin,
  async () => await getChatDrafts().settled(),
);

// Sign-in can precede the fixture. The runner cold-launches the client
// and requires this handshake before it can press Send.
void fetchWithTimeout(fetch, `${origin}/ready`, { method: "POST" }, 5000).catch(
  () => undefined,
);
