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

/**
 * Where an AI action that asks the model several times ran: one place when
 * every call ran there, otherwise `mixed`, naming each place in the order it
 * first answered and how many calls each kind of place took. Only actions
 * that make several calls answer with this; a single call answers `AIRanOn`.
 */
export const aiRanOnAcrossCallsSchema = v.variant("target", [
  ...aiRanOnSchema.options,
  v.object({
    target: v.literal("mixed"),
    places: v.array(aiRanOnSchema),
    calls: v.object({
      desktop: v.pipe(v.number(), v.integer(), v.minValue(0)),
      cloud: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  }),
]);
export type AIRanOnAcrossCalls = v.InferOutput<typeof aiRanOnAcrossCallsSchema>;

/** The type a several-call owned action's handler answers with. */
export type OwnedCallsResult<TFields extends object> = TFields & {
  ranOn: AIRanOnAcrossCalls;
};

/** Product names of the harnesses, shown as they are in every locale. */
export const AGENT_HARNESS_NAMES = {
  codex: "Codex",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
} as const satisfies Record<AgentHarness, string>;

/** Whose subscription a harness answers with, in the order they are offered.
 *  OpenCode has none of its own. */
export const AGENT_HARNESS_SUBSCRIPTIONS = {
  "claude-code": "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: null,
} as const satisfies Record<AgentHarness, string | null>;
