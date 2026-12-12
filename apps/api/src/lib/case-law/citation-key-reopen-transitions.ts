import { caseLawCitationKeyReopens } from "@/api/db/schema";
import { defineScopedTransitions } from "@/api/lib/db/transitions";

// A queued key contests the edges of each holder in turn, then revives the
// key's unanswered citations. A step keeps the phase while work remains in it;
// a key with no holder to contest starts at revive. Finishing deletes the row.
export const CASE_LAW_CITATION_KEY_REOPEN_TRANSITIONS = defineScopedTransitions(
  {
    table: caseLawCitationKeyReopens,
    key: "id",
    scope: [],
    stateColumn: "phase",
    edges: {
      queued: ["contest", "revive"],
      contest: ["contest", "revive"],
      revive: ["revive"],
    },
    initial: ["queued"],
  },
);
