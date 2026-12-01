import * as v from "valibot";

import { AGENT_HARNESSES } from "./agent-harness";

/**
 * Where an AI action's answer came from, as a result shows it: the member's
 * own computer through the named coding-agent harness, or stella's cloud.
 */
export const aiRanOnSchema = v.variant("target", [
  v.object({
    target: v.literal("desktop"),
    harness: v.picklist(AGENT_HARNESSES),
  }),
  v.object({ target: v.literal("cloud") }),
]);
export type AIRanOn = v.InferOutput<typeof aiRanOnSchema>;
