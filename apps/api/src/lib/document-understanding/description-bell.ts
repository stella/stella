/**
 * Rung with a description run's id once the run settles, so a request
 * waiting for that description reads the record again at once instead of at
 * the end of its bounded wait.
 */
import { valkeyChannel } from "@stll/redis-config/channels";

import { keyedBell } from "@/api/lib/queue/keyed-bell";

const DESCRIPTION_RUN_CHANNEL = valkeyChannel("document-description-runs");

export const descriptionRunBell = () => keyedBell(DESCRIPTION_RUN_CHANNEL);
