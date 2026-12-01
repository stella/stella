type RateCard = { name: string; isDefault: boolean };

/**
 * The cards that price a matter without a default table of its own, in the
 * order the server tries them: its client's default card, then the team's.
 */
export type MatterRateFallback =
  | { type: "client-and-team"; clientCard: string; teamCard: string }
  | { type: "client"; clientCard: string }
  | { type: "team"; teamCard: string }
  | { type: "none" };

type MatterRateFallbackOptions = {
  /** The matter client's cards; null when the matter has no client. */
  clientCards: readonly RateCard[] | null;
  teamCards: readonly RateCard[];
};

export const matterRateFallback = ({
  clientCards,
  teamCards,
}: MatterRateFallbackOptions): MatterRateFallback => {
  const clientCard = clientCards?.find((card) => card.isDefault)?.name;
  const teamCard = teamCards.find((card) => card.isDefault)?.name;
  if (clientCard !== undefined && teamCard !== undefined) {
    return { type: "client-and-team", clientCard, teamCard };
  }
  if (clientCard !== undefined) {
    return { type: "client", clientCard };
  }
  if (teamCard !== undefined) {
    return { type: "team", teamCard };
  }
  return { type: "none" };
};
