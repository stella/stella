/**
 * The instance a decision was given at, as its publisher states it: the
 * first decision on a matter, or the decision on a remedy against it.
 * Language-blind, so any authority's own code list maps onto it.
 */
export const DECISION_INSTANCE = {
  FIRST: "first",
  SECOND: "second",
} as const;

export type DecisionInstance =
  (typeof DECISION_INSTANCE)[keyof typeof DECISION_INSTANCE];

/** Pipeline-owned metadata projection of the typed decision instance. */
export const DECISION_INSTANCE_METADATA_KEY = "decisionInstance";

const DECISION_INSTANCES: ReadonlySet<unknown> = new Set(
  Object.values(DECISION_INSTANCE),
);

export const isDecisionInstance = (value: unknown): value is DecisionInstance =>
  DECISION_INSTANCES.has(value);

/**
 * The instance a stored row's metadata projects, or null when it states
 * none. Anything but a known instance reads as none, as the SQL twin
 * (`metadata->>'decisionInstance' = '<instance>'`) reads it.
 */
export const storedDecisionInstanceOf = (
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): DecisionInstance | null => {
  const value = metadata?.[DECISION_INSTANCE_METADATA_KEY];
  return isDecisionInstance(value) ? value : null;
};
