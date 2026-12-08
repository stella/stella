import { CHAT_TEXT_ATTACHMENT_TYPE, type ChatPastedTextPart } from "./chat";

export const createChatPastedTextPart = (
  content: string,
): ChatPastedTextPart => ({
  type: "text",
  content,
  metadata: { type: CHAT_TEXT_ATTACHMENT_TYPE.pastedText },
});
