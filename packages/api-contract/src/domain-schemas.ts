import * as v from "valibot";

import { apiDateSchema } from "./api-date";
import {
  BILLING_CODE_MAX_LENGTH,
  TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "./billing";
import { ENTITY_NAME_MAX_LENGTH } from "./entity-options";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "./limits";

/**
 * Shared Valibot domain schemas for bounded string, numeric, date, and array
 * inputs across API and MCP surfaces.
 *
 * Each primitive encodes exact wire bounds once in `@stll/api-contract` so
 * callers do not repeat raw `v.minLength` / `v.maxLength` / `v.minValue` /
 * `v.maxValue` literals.
 */

/** A decimal destination port. Zero is reserved for dynamic binding. */
export const destinationPortSchema = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.integer(),
  v.minValue(1),
  v.maxValue(65_535),
);

export const CONFIRMATION_OTP_LENGTH = 6;
export const confirmationOtpSchema = v.pipe(
  v.string(),
  v.length(CONFIRMATION_OTP_LENGTH),
);

/** Calendar date (`YYYY-MM-DD`) with explicit 10-character wire cap. */
export const boundedApiDateSchema = v.pipe(apiDateSchema, v.maxLength(10));

/** Required non-empty string without an upper length bound. */
export const nonEmptyStringSchema = v.pipe(v.string(), v.minLength(1));

/** Whole integer `>= 1`, optionally capped at `max` (e.g. a page-size limit). */
export const positiveIntegerSchema = (max?: number) =>
  max === undefined
    ? v.pipe(v.number(), v.integer(), v.minValue(1))
    : v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max));

/** Array requiring at least one item. */
export const nonEmptyArraySchema = <TItem extends v.GenericSchema>(
  item: TItem,
) => v.pipe(v.array(item), v.minLength(1));

// --- Matter, contact, counterparty & task domains --------------------------

/** Matter reference / file number (1..64 chars). */
export const matterReferenceInputSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);

/** Optional matter billing reference (up to 128 chars). */
export const matterBillingReferenceSchema = v.pipe(
  v.string(),
  v.maxLength(128),
);

/** Contact display-name search query (up to 512 chars). */
export const contactSearchQuerySchema = v.pipe(v.string(), v.maxLength(512));

export const BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH = 512;

export const businessRegistryCredentialSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH),
);

/** Business registry lookup identifier or company name (1..256 chars). */
export const businessRegistryQuerySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DEFAULT_VARCHAR_MAX_LENGTH),
);

/** Counterparty registration or tax identifier (1..32 chars). */
export const counterpartyIdentifierSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(32),
);

/** Person first or last name for counterparty screening (2..100 chars). */
export const personNamePartSchema = v.pipe(
  v.string(),
  v.minLength(2),
  v.maxLength(100),
);

/** Registered organization name for sanctions screening (1..512 chars). */
export const organizationRegisteredNameSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
);

/** Task status filter token (1..32 chars). */
export const taskStatusFilterSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(32),
);

/** Task name, with an empty string representing an unnamed task. */
export const taskNameSchema = v.pipe(
  v.string(),
  v.maxLength(ENTITY_NAME_MAX_LENGTH),
);

export const WORKFLOW_REASON_MAX_LENGTH = 1000;

/** HTTP validates the submitted text before the handler normalizes it. */
export const workflowReasonInputSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(WORKFLOW_REASON_MAX_LENGTH),
);

/** Tool callers normalize surrounding whitespace before validation. */
export const workflowReasonSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(WORKFLOW_REASON_MAX_LENGTH),
);

// --- Billing & time-entry domains ------------------------------------------

/** IANA time zone identifier (1..64 chars, e.g. `Europe/Prague`). */
export const ianaTimeZoneIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);

/** Time-entry work narrative (0..10_000 chars). */
export const timeEntryNarrativeInputSchema = v.pipe(
  v.string(),
  v.minLength(0),
  v.maxLength(TIME_ENTRY_NARRATIVE_MAX_LENGTH),
);

/** Client-facing invoice narrative (up to 10_000 chars). */
export const timeEntryInvoiceNarrativeSchema = v.pipe(
  v.string(),
  v.maxLength(10_000),
);

/** BCP-47 narrative language tag (2..64 chars). */
export const narrativeLanguageTagSchema = v.pipe(
  v.string(),
  v.minLength(2),
  v.maxLength(64),
  v.regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u),
);

/** UTBMS/LEDES task or activity billing code (up to `BILLING_CODE_MAX_LENGTH`). */
export const billingCodeInputSchema = v.pipe(
  v.string(),
  v.maxLength(BILLING_CODE_MAX_LENGTH),
);

// --- Knowledge (clauses & playbooks) domains -------------------------------

/** The kinds of item an organization's Intelligence library groups by, in
 *  the order the library shows them; a library tab names one. */
export const KNOWLEDGE_LIBRARY_KINDS = [
  "skills",
  "templates",
  "styles",
  "clauses",
  "playbooks",
] as const;

/** How the Intelligence library orders a group: by uses over the last 90
 *  days, by last change or by name. */
export const KNOWLEDGE_LIBRARY_SORT_KEYS = ["used", "updated", "name"] as const;

/** A link that opens one clause or playbook by id, or starts a new one. */
export const knowledgeItemLinkSchema = v.union([
  v.literal("new"),
  v.pipe(v.string(), v.uuid()),
]);

/** Clause title (1..256 chars). */
export const clauseTitleSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DEFAULT_VARCHAR_MAX_LENGTH),
);

/** Short BCP-47 language tag for clauses (1..10 chars). */
export const clauseLanguageTagSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(10),
);

/** Clause/playbook description or usage notes (up to 2000 chars). */
export const knowledgeLongTextSchema = v.pipe(v.string(), v.maxLength(2000));

/** Document type key for playbook scope (1..128 chars). */
export const documentTypeKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
);

// --- Legislation search filter domains -------------------------------------

/** Legislation document-type filter (1..128 chars). */
export const legislationDocumentTypeSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
);

/** Legislation publication-status filter (1..32 chars). */
export const legislationStatusFilterSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(32),
);

/** Legislation language-code filter (1..8 chars). */
export const legislationLanguageCodeSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(8),
);
