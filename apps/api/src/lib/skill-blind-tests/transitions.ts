import { skillBlindTests } from "@/api/db/schema";
import { defineTransitions } from "@/api/lib/db/transitions";

/** A test waits for its author once, between the points and the answers. */
export const SKILL_BLIND_TEST_TRANSITIONS = defineTransitions(
  skillBlindTests,
  {
    queued: ["running", "failed", "stopped"],
    running: ["awaiting_points", "completed", "failed", "stopped"],
    awaiting_points: ["queued"],
    failed: ["queued"],
    stopped: ["queued"],
    completed: [],
  },
  { terminal: ["completed"] },
);
