import { FOLIO_COLLAB_SEED_CLAIM_STALE_MS } from "@stll/api-contract/folio-collab";

/** Leaves the rest of the window to download the seed and to report it. */
const REUSE_MS = FOLIO_COLLAB_SEED_CLAIM_STALE_MS / 2;

/**
 * The join that asked this editor to seed the room, while no other editor can
 * have been asked since. The server tells everyone else that the room is being
 * prepared, and this editor too when it joins again, without saying by whom.
 */
export const createSeedClaim = <Join extends { shouldSeed: boolean }>({
  now,
}: {
  now: () => number;
}) => {
  let claim: { askedAt: number; join: Join } | null = null;

  return {
    /** Every join goes through here: its answer replaces what was held. */
    track: async (join: () => Promise<Join>): Promise<Join> => {
      // Taken before the request, so it is never later than the server's.
      const askedAt = now();
      const answer = await join();
      claim = answer.shouldSeed ? { askedAt, join: answer } : null;
      return answer;
    },
    held: (): Join | null => {
      if (claim === null) {
        return null;
      }
      const elapsedMs = now() - claim.askedAt;
      // A clock set back says nothing about how old the claim is.
      if (elapsedMs < 0 || elapsedMs >= REUSE_MS) {
        claim = null;
        return null;
      }
      return claim.join;
    },
  };
};
