import { useState } from "react";

import { createUnsentWords } from "@stll/api-contract/chat-unsent-words";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

type UseKeepUnsentWordsOptions = {
  /** Whether the card takes words, or an answer carrying them is on its way. */
  open: boolean;
  /** The member's own words in the card, as they are to be kept. */
  words: string;
  onKeep: (words: string) => void;
};

/**
 * Hands the words typed into a card to `onKeep` when it closes without
 * sending them, or when an answer sent before it closed is not taken.
 * `createUnsentWords` owns the rule.
 */
export const useKeepUnsentWords = ({
  open,
  words,
  onKeep,
}: UseKeepUnsentWordsOptions) => {
  const keep = useLatestCallback(onKeep);
  const [unsent] = useState(() => createUnsentWords(keep));
  // Runs before the closing render's callback takes over, so it still reads
  // the words the open card held.
  const close = useLatestCallback(() => {
    unsent.closed(words);
  });
  useExternalSyncEffect(() => {
    if (!open) {
      return undefined;
    }
    unsent.opened();
    return close;
  }, [close, open, unsent]);
  return {
    /** Call as an answer goes out; call the result if it was not taken. */
    markSent: () => unsent.sent(words),
    /** The card takes words again after an answer it sent. */
    reopen: unsent.opened,
    discard: unsent.discarded,
  };
};
