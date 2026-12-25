import { useState } from "react";

import { AppState } from "react-native";

import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import type { ChatPlace, ReadChatPlace } from "@/state/chat-place";

/** Where a thread's next message runs, as the thread shows it. */
export const useChatPlace = ({
  first,
  readStart,
}: {
  /** As the thread's first page says. */
  first: ChatPlace;
  /** Where the server would start the thread now; null: not read. */
  readStart: () => Promise<ReadChatPlace | null>;
}) => {
  const [place, setPlace] = useState(first);
  /** A message waits for the read shown here, so it runs where that says. */
  const readAnew = () => {
    setPlace({ type: "reading", start: readStart() });
  };
  return {
    place,
    readAnew,
    /** Reads it once more, when it was not read. */
    readAgain: () => {
      if (place.type !== "read") {
        readAnew();
      }
    },
    setPlace,
  };
};

/**
 * Calls `onReturn`, when there is one, each time the app is back from the
 * background: the computer a new chat starts on may have gone, or come back.
 */
export const useAppReturn = (onReturn: (() => void) | null) => {
  const returned = useLatestCallback(() => {
    onReturn?.();
  });
  useMountEffect(() => {
    let away = AppState.currentState === "background";
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        away = true;
      } else if (state === "active" && away) {
        away = false;
        returned();
      }
    });
    return () => {
      subscription.remove();
    };
  });
};
