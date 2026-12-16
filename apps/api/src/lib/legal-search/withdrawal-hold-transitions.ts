import { caseLawWithdrawalHolds } from "@/api/db/schema";
import { defineLifecycle } from "@/api/lib/db/transitions";

/**
 * A withdrawal hold's work (`withdrawal-hold-state.ts`): it starts pending and
 * settles once, as an absorption that completed, as one that was refused, or
 * as a judgment that cannot be rebuilt from what is stored. A hold the owner
 * records at a later instant, or over a refused one, is a new hold: the store
 * replaces the earlier row rather than moving it.
 */
export const WITHDRAWAL_HOLD_TRANSITIONS = defineLifecycle({
  table: caseLawWithdrawalHolds,
  key: "id",
  graphs: {
    state: {
      edges: {
        pending: ["absorbed", "cannot-rebuild", "refused"],
        absorbed: [],
        "cannot-rebuild": [],
        refused: [],
      },
      terminal: ["absorbed", "cannot-rebuild", "refused"],
    },
  },
});
