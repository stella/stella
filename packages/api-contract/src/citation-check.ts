/**
 * How a decision stands to the sentence that cites it.
 *
 * In the contract because both runtimes are total over it: the API builds one
 * criterion per relation for the model that judges, and the app renders one
 * tone and one label per relation for the lawyer who reads the answer. Two
 * hand-kept lists would agree until a relation was added to one of them.
 */

import type { ActionAdmissionCode } from "./action-admission";
import type { AI_FAILURE_CODES } from "./ai-errors";
import type { DecisionTypeKind } from "./case-law-decision-types";
import type {
  API_VALIDATION_ERROR_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "./error";
import type { HandlerErrorCode } from "./handler-refusal";

/** The findings a judgment can return. `uncertain` is not one of them: it is
 *  what the endpoint answers when the reading did not clear its floor. */
export const CITATION_RELATIONS = [
  "supports",
  "contradicts",
  "does_not_address",
] as const;
export type CitationRelation = (typeof CITATION_RELATIONS)[number];

export const CITATION_RELATION_UNCERTAIN = "uncertain";

/** What the response reports: a judged relation, or the floor not being met. */
export type CitationRelationReading =
  CitationRelation | typeof CITATION_RELATION_UNCERTAIN;

export const CITATION_RELATION_READINGS = [
  ...CITATION_RELATIONS,
  CITATION_RELATION_UNCERTAIN,
] as const satisfies readonly CitationRelationReading[];

/**
 * How a sentence names the decision it cites: a reference as prose writes it,
 * which the corpus has to resolve, or a link to one decision.
 */
export const CITED_AS = {
  REFERENCE: "reference",
  LINK: "link",
} as const;

/** Refuses a check of an answer from a chat that ever used anonymized mode. */
export const CITATION_CHECK_CHAT_ANONYMIZED_CODE =
  "citation_check_chat_anonymized";

/**
 * Every code a check ends with instead of an answer: its own refusals, and
 * those of the usage, access and admission checks it runs behind. A client
 * decides for each one whether asking again can help.
 */
export type CitationCheckRefusalCode =
  | ActionAdmissionCode
  | (typeof AI_FAILURE_CODES)["own_key_required" | "role_not_configured"]
  | typeof API_VALIDATION_ERROR_CODE
  | typeof CHAT_THREAD_NOT_FOUND_ERROR_CODE
  | typeof CITATION_CHECK_CHAT_ANONYMIZED_CODE
  | Extract<
      HandlerErrorCode,
      | "PUBLIC_READ_TIMEOUT"
      | "access_denied"
      | "account_access_unavailable"
      | "ai_config_stored_unreadable"
      | "ai_member_assignment_required"
      | "forbidden"
      | "internal_error"
      | "internal_server_error"
      | "permission_denied"
      | "upstream_unavailable"
      | "usage_limit_exceeded"
    >;

/** The longest sentence a check judges. */
export const CITATION_CHECK_CLAIM_MAX_CHARS = 2000;

/**
 * Whose voice a cited text speaks in: what the model is asked to judge, and
 * what a finding calls the text it read.
 */
export type CheckedDocument = "decision" | "opinion" | "document";

const CHECKED_DOCUMENT_OF_KIND = {
  judgment: "decision",
  order: "decision",
  finding: "decision",
  resolution: "decision",
  opinion: "opinion",
  decision: "decision",
  administrative_decision: "decision",
  ministry_of_justice_decision: "decision",
  penal_order: "decision",
  payment_order: "decision",
  uniformity_decision: "decision",
  principle_decision: "decision",
  merits_decision: "decision",
  leave_refused: "decision",
  court_direction: "document",
  statement_of_reasons: "document",
  minutes_extract: "document",
  signalling_decision: "decision",
  individual_tax_ruling: "document",
  general_tax_ruling: "document",
  tax_explanations: "document",
  binding_rate_information: "document",
  binding_excise_information: "document",
  protective_opinion: "opinion",
  top_up_tax_opinion: "opinion",
  other: "document",
} as const satisfies Record<DecisionTypeKind, CheckedDocument>;

/**
 * An Advocate General's opinion is not the court speaking, and a kind nobody
 * mapped is only a document.
 */
export const checkedDocumentOf = (
  kind: DecisionTypeKind | null,
): CheckedDocument =>
  kind === null ? "document" : CHECKED_DOCUMENT_OF_KIND[kind];
