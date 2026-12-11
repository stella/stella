/**
 * Writes facts only the server holds into an answer's passage citations
 * before the turn is stored or shown, so the stored text, the live stream and
 * every reload carry the same links.
 *
 * `prepare` loads, in one batch, whatever the citations in a text need that
 * the turn has not loaded yet; `stamp` then rewrites the text from what is
 * loaded, synchronously, and gives the same text for the same input.
 */
export type ChatPassageStamper = {
  prepare: (text: string) => Promise<void>;
  stamp: (text: string) => string;
};

/**
 * One stamper for a turn whose answer cites several kinds of passage. Each
 * rewrites only its own link shape, so their order does not matter.
 */
export const combinePassageStampers = (
  stampers: readonly ChatPassageStamper[],
): ChatPassageStamper => ({
  prepare: async (text) => {
    await Promise.all(stampers.map(async ({ prepare }) => await prepare(text)));
  },
  stamp: (text) => {
    let stamped = text;
    for (const { stamp } of stampers) {
      stamped = stamp(stamped);
    }
    return stamped;
  },
});
