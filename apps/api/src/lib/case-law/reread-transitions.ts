import { caseLawRereadItems } from "@/api/db/schema";
import { defineScopedTransitions } from "@/api/lib/db/transitions";

/**
 * A listed re-read item settles once from `pending` to its terminal outcome
 * within its sealed run.
 */
export const CASE_LAW_REREAD_ITEM_TRANSITIONS = defineScopedTransitions({
  table: caseLawRereadItems,
  key: "seq",
  scope: ["runId"],
  stateColumn: "state",
  edges: {
    pending: ["done", "unchanged", "refused", "moved"],
    done: [],
    unchanged: [],
    refused: [],
    moved: [],
  },
  initial: ["pending"],
});
