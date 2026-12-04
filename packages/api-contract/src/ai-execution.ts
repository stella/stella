import * as v from "valibot";

import { AGENT_HARNESSES, type AgentHarness } from "./agent-harness";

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

/**
 * An owned AI action's response: what the action answers, and where it ran.
 * Every owned action builds its response schema with this, so none can leave
 * `ranOn` out.
 */
export const ownedResult = <TEntries extends v.ObjectEntries>(
  entries: TEntries,
) => v.object({ ...entries, ranOn: aiRanOnSchema });

/** The type an owned AI action's handler answers with. */
export type OwnedResult<TFields extends object> = TFields & { ranOn: AIRanOn };

/** Product names of the harnesses, shown as they are in every locale. */
export const AGENT_HARNESS_NAMES = {
  codex: "Codex",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
} as const satisfies Record<AgentHarness, string>;
