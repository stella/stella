import { CORRIGENDUM_STATES } from "@stll/api-contract/legislation-corrections";

import { legislationCorrigenda } from "@/api/db/schema";
import { defineScopedTransitions } from "@/api/lib/db/transitions";

/**
 * What is known of a corrigendum: once read, it may be read again with another
 * result, and is never unread. A list of the publisher's can name one that was
 * read before it was listed, so any state may be a row's first.
 */
export const CORRIGENDUM_TRANSITIONS = defineScopedTransitions({
  table: legislationCorrigenda,
  key: "corrigendum",
  scope: ["sourceId", "eli", "language"],
  stateColumn: "state",
  edges: {
    "not-read": [
      "read-in-part",
      "no-amount-or-date",
      "amount-or-date-unplaced",
      "amount-or-date-placed",
    ],
    "read-in-part": [
      "no-amount-or-date",
      "amount-or-date-unplaced",
      "amount-or-date-placed",
    ],
    "no-amount-or-date": [
      "read-in-part",
      "amount-or-date-unplaced",
      "amount-or-date-placed",
    ],
    "amount-or-date-unplaced": [
      "read-in-part",
      "no-amount-or-date",
      "amount-or-date-placed",
    ],
    "amount-or-date-placed": [
      "read-in-part",
      "no-amount-or-date",
      "amount-or-date-unplaced",
    ],
  },
  initial: CORRIGENDUM_STATES,
  sameStateUpsert: "update",
  options: { stateIndependentColumns: ["publishedOn"] },
});
