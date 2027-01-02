import { createContext, use, useState } from "react";

/**
 * Whether the thread's generated views may get shorter. They keep their height
 * while a turn runs or the chat waits for an answer, so nothing under a view
 * moves up in that time.
 */
export type ChatViewHeight = "follows" | "kept";

export const ChatViewHeightContext = createContext<ChatViewHeight>("follows");

/** The height a view's frame has, and how the view asks for another one. */
export const useChatViewHeight = (startHeight: number) => {
  const [asked, setAsked] = useState(startHeight);
  const [shown, setShown] = useState(asked);
  const height =
    use(ChatViewHeightContext) === "kept" ? Math.max(shown, asked) : asked;
  // Adjusted during render, so a smaller height and the state that keeps the
  // larger one can arrive together.
  if (height !== shown) {
    setShown(height);
  }
  return [height, setAsked] as const;
};
