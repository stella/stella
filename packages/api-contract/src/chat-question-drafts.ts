/**
 * What the member has entered into each open question card, by the id of the
 * wait it answers, so a message that answers the question from the composer
 * takes the options picked on the card with it. A card shares its entries
 * while it is on screen; one that is not has none.
 */
export const createQuestionDrafts = <TDrafts>() => {
  const shared = new Map<string, { drafts: TDrafts }>();
  return {
    /** Returns what to call once the card closes or its entries change. */
    share: (id: string, drafts: TDrafts) => {
      const entry = { drafts };
      shared.set(id, entry);
      return () => {
        // Another card of the same wait may have shared its own since.
        if (shared.get(id) === entry) {
          shared.delete(id);
        }
      };
    },
    read: (id: string): TDrafts | undefined => shared.get(id)?.drafts,
  };
};
