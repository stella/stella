import * as v from "valibot";

export const SECURITY_EMAIL_KINDS = [
  "new_device_sign_in",
  "two_factor_enabled",
  "two_factor_disabled",
  "two_factor_backup_codes_regenerated",
  "sign_in_method_unlinked",
  "organization_role_elevated",
] as const;

export type SecurityEmailKind = (typeof SECURITY_EMAIL_KINDS)[number];

/**
 * Truthful dispatch status of a security email as observed by Stella:
 * - `accepted`: provider accepted the message and returned a message id
 * - `accepted_untracked`: relay accepted the message without a tracking id
 * - `skipped`: suppressed before send (e.g. recipient previously bounced)
 * - `failed`: transport call failed
 */
export const SECURITY_EMAIL_OUTCOMES = [
  "accepted",
  "accepted_untracked",
  "skipped",
  "failed",
] as const;

export type SecurityEmailOutcome = (typeof SECURITY_EMAIL_OUTCOMES)[number];

export const SECURITY_EMAIL_LOG_RETENTION_DAYS = 90;
export const SECURITY_EMAIL_LOG_MAX_ITEMS = 25;

export const securityEmailLogItemSchema = v.object({
  id: v.string(),
  kind: v.picklist(SECURITY_EMAIL_KINDS),
  outcome: v.picklist(SECURITY_EMAIL_OUTCOMES),
  createdAt: v.string(),
});

export type SecurityEmailLogItem = v.InferOutput<
  typeof securityEmailLogItemSchema
>;

export const securityEmailLogResponseSchema = v.object({
  items: v.array(securityEmailLogItemSchema),
  retentionDays: v.number(),
});

export type SecurityEmailLogResponse = v.InferOutput<
  typeof securityEmailLogResponseSchema
>;
