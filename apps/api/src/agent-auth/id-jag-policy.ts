// Assertion validation and persisted identifier retention use the same clock interval.
export const AGENT_AUTH_ID_JAG_CLOCK_SKEW_SECONDS = 60;

/**
 * Why an identity assertion was refused, precisely. Only the server logs it;
 * a caller sees a coarse error that does not tell a bad signature from a bad
 * claim.
 */
export const ID_JAG_REFUSAL_REASONS = [
  "issuer_untrusted",
  "issuer_discovery_failed",
  "keys_unavailable",
  "key_unknown",
  "signature_invalid",
  "algorithm_refused",
  "type_mismatch",
  "audience_mismatch",
  "issuer_mismatch",
  "expired",
  "lifetime_exceeded",
  "not_yet_valid",
  "issued_in_future",
  "claim_missing",
  "claim_invalid",
  "malformed",
  "subject_missing",
  "jti_missing",
  "email_invalid",
  "email_unverified",
  "client_id_mismatch",
  "tenant_mismatch",
  "auth_time_missing",
  "auth_time_stale",
  "attestation_unmet",
  "replayed",
  "replay_store_unavailable",
] as const;
export type IdJagRefusalReason = (typeof ID_JAG_REFUSAL_REASONS)[number];
