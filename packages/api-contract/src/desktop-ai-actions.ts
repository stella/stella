/**
 * Whether an organization's AI actions run on its members' own computers.
 *
 * - `preferred`: an action runs on the acting member's connected computer,
 *   through the coding-agent subscription signed in there, whenever that
 *   computer can take it, and in the cloud otherwise. Every organization
 *   starts here, including one with its own model key.
 * - `off`: an administrator keeps every AI action in the cloud.
 */
export const DESKTOP_AI_ACTION_POLICIES = ["preferred", "off"] as const;
export type DesktopAIActionPolicy = (typeof DESKTOP_AI_ACTION_POLICIES)[number];

export const DEFAULT_DESKTOP_AI_ACTION_POLICY =
  "preferred" satisfies DesktopAIActionPolicy;
