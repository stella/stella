import { matterDeadlines } from "@/api/db/schema";
import { defineTransitions } from "@/api/lib/db/transitions";

/** A proposal is decided once: a member confirms it or dismisses it. */
export const MATTER_DEADLINE_TRANSITIONS = defineTransitions(
  matterDeadlines,
  {
    proposed: ["confirmed", "dismissed"],
    confirmed: [],
    dismissed: [],
  },
  { terminal: ["confirmed", "dismissed"] },
);
