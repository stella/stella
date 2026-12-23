// Dependency-free so browser specs can name the mode without importing the
// workspace's component graph.
/**
 * How a decision reader stands to AI. The reader's root carries it as
 * `data-ai-mode`.
 *
 * - `enabled`: a member, whose AI gate has arrived.
 * - `gated`: a visitor, who is offered an account.
 * - `pending`: a member whose session or AI gate is still loading. Nothing is
 *   offered: they already have the account.
 */
export const DECISION_AI_MODE = {
  enabled: "enabled",
  gated: "gated",
  pending: "pending",
} as const;
