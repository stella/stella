/**
 * Whether the words typed into one question card still have to be kept, on
 * the web and the phone alike. They are kept once, when the card closes
 * without an answer on its way (the turn stopped, ended or was answered
 * elsewhere), or when an answer sent from a card that has closed since was
 * not taken. While the card is open it holds the words itself.
 */
export const createUnsentWords = (keep: (words: string) => void) => {
  let open = false;
  /** The answer that carries the words, while none was refused. */
  let carrier: symbol | null = null;
  const keepTyped = (words: string) => {
    if (words !== "") {
      keep(words);
    }
  };
  return {
    /** The card takes words: ones typed from now on are unsent. */
    opened: () => {
      open = true;
      carrier = null;
    },
    closed: (words: string) => {
      open = false;
      if (carrier === null) {
        keepTyped(words);
      }
    },
    /** The person gave the words up themselves. */
    discarded: () => {
      carrier = Symbol("discarded");
    },
    /** An answer carries `words`; call the result if it was not taken. */
    sent: (words: string) => {
      const answer = Symbol("answer");
      carrier = answer;
      return () => {
        // A later answer, or a card opened again, owns the words by now.
        if (carrier !== answer) {
          return;
        }
        carrier = null;
        if (!open) {
          keepTyped(words);
        }
      };
    },
  };
};
