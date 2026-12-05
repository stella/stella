/**
 * Rung with a description run's id once the run settles, so a request
 * waiting for that description reads the record again at once instead of at
 * the end of its bounded wait.
 */
import { keyedBell } from "@/api/lib/queue/keyed-bell";

const DESCRIPTION_RUN_CHANNEL = "document-description-runs";

export const descriptionRunBell = () => keyedBell(DESCRIPTION_RUN_CHANNEL);
