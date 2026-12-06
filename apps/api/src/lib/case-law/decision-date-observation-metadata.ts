export const DECISION_DATE_OBSERVATION_METADATA_KEY =
  "_stellaDecisionDateObservation";

/** The date-policy receipt is internal; publisher metadata otherwise passes unchanged. */
export const publicDateObservationMetadata = (
  metadata: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => key !== DECISION_DATE_OBSERVATION_METADATA_KEY,
    ),
  );
