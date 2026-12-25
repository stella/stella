import { bilingualTranslationRuns } from "@/api/db/schema";
import { defineTransitions } from "@/api/lib/db/transitions";

/** A run is claimed once; it ends translated, failed or cancelled. */
export const BILINGUAL_RUN_TRANSITIONS = defineTransitions(
  bilingualTranslationRuns,
  {
    queued: ["running", "failed", "cancelled"],
    running: ["completed", "failed", "cancelled"],
    completed: [],
    failed: [],
    cancelled: [],
  },
  { terminal: ["completed", "failed", "cancelled"] },
);
