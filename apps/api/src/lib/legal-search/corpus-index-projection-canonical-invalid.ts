/**
 * Canonical rows that cannot become projection input, and the record a
 * quarantined projection state keeps of why. Every path that derives
 * projection input from a canonical row (the material read, the desired-state
 * writers) judges a row by these rules, so a row one path quarantines is one
 * the others refuse too.
 */
import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  type DecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";

import { logger } from "@/api/lib/observability/logger";

/**
 * Why a canonical row cannot become projection input: more identifiers than
 * a decision may store, or a derivation that panicked on the row. Each is a
 * fact about one row, so it holds back that row alone.
 */
const CORPUS_PROJECTION_CANONICAL_INVALID_REASONS = [
  "identifier_count_exceeded",
  "derivation_panic",
] as const;
export type CorpusProjectionCanonicalInvalidReason =
  (typeof CORPUS_PROJECTION_CANONICAL_INVALID_REASONS)[number];

export type CorpusProjectionCanonicalInvalid = {
  code: CorpusProjectionCanonicalInvalidReason;
  reason: string;
};

/**
 * The revision of the code that derives projection input from a canonical
 * row. A quarantined state records the revision that refused it, and a state
 * recorded under another one is queued again. Bump it when a fix could
 * change a quarantined row's outcome.
 */
export const CORPUS_PROJECTION_DERIVATION_REVISION = 1;

/**
 * One identifier past the stored cap per decision: enough to tell a decision
 * over the cap from one at it, without reading the rest of its identifiers.
 */
export const CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION =
  DECISION_IDENTIFIER_STORED_MAX_COUNT + 1;

/**
 * Each decision's identifiers, and the decisions over the stored cap, whose
 * identifiers cannot be projection input: that anomaly is its decision's
 * alone. An identifier naming a decision outside the batch is no row's fact
 * but a read that answered another question, so it fails the read.
 */
export const groupCaseLawIdentifiersByDecision = (
  decisionIds: readonly string[],
  identifiers: readonly (DecisionIdentifier & { decisionId: string })[],
): {
  identifiersByDecision: Map<string, DecisionIdentifier[]>;
  invalid: Map<string, CorpusProjectionCanonicalInvalid>;
} => {
  const identifiersByDecision = new Map<string, DecisionIdentifier[]>(
    decisionIds.map((decisionId) => [decisionId, []]),
  );
  const invalid = new Map<string, CorpusProjectionCanonicalInvalid>();
  for (const identifier of identifiers) {
    const values =
      identifiersByDecision.get(identifier.decisionId) ??
      panic(
        `Corpus projection material read an identifier for decision ${identifier.decisionId}, outside its batch`,
      );
    if (values.length >= DECISION_IDENTIFIER_STORED_MAX_COUNT) {
      invalid.set(identifier.decisionId, {
        code: "identifier_count_exceeded",
        reason: `decision ${identifier.decisionId} has more than ${DECISION_IDENTIFIER_STORED_MAX_COUNT} identifiers`,
      });
    } else {
      values.push({ type: identifier.type, value: identifier.value });
    }
  }
  return { identifiersByDecision, invalid };
};

/**
 * What a quarantined state was judged under: the derivation revision and the
 * identifier cap of the code that refused it. The cap is recorded beside the
 * revision because it comes from the decision-identifier contract, not from
 * this code: a release that moves it changes which rows are over it without
 * touching the revision.
 */
export type CorpusProjectionDerivation = {
  derivationRevision: number;
  identifierCap: number;
};

/** The derivation this code runs. */
export const CURRENT_CORPUS_PROJECTION_DERIVATION: CorpusProjectionDerivation =
  {
    derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION,
    identifierCap: DECISION_IDENTIFIER_STORED_MAX_COUNT,
  };

/**
 * A quarantined projection state: blocked as `canonical_invalid`, its failure
 * message naming the derivation that refused the row. The message carries it
 * rather than a column of its own, since every writer that resets a state's
 * failure already clears the message with it.
 */
const QUARANTINE_MESSAGE =
  /^derivation_revision=(?<revision>0|[1-9]\d{0,8}) identifier_cap=(?<cap>0|[1-9]\d{0,8}) (?<reason>[a-z_]+): (?<detail>.*)$/su;

const requireCount = (name: string, value: number): number =>
  Number.isSafeInteger(value) && value >= 0
    ? value
    : panic(
        `Corpus projection ${name} must be a non-negative integer: ${String(value)}`,
      );

/**
 * The start every message recorded under `derivation` shares, and no message
 * recorded under another one has: a requeue takes the states without it.
 */
export const corpusProjectionQuarantinePrefix = ({
  derivationRevision,
  identifierCap,
}: CorpusProjectionDerivation): string =>
  `derivation_revision=${String(requireCount("derivation revision", derivationRevision))} identifier_cap=${String(requireCount("identifier cap", identifierCap))} `;

/**
 * The starts of every record `derivation` writes, one per reason: a message
 * starts with one of them exactly when it reads back
 * (`parseCorpusProjectionQuarantineMessage`) as a record of `derivation`. A
 * requeue takes every quarantined state whose message starts with none, so
 * a record of another derivation and one that does not read back both go.
 */
export const corpusProjectionCurrentQuarantineStarts = (
  derivation: CorpusProjectionDerivation,
): string[] =>
  CORPUS_PROJECTION_CANONICAL_INVALID_REASONS.map(
    (reason) => `${corpusProjectionQuarantinePrefix(derivation)}${reason}: `,
  );

/** The failure message a quarantined state records. */
export const corpusProjectionQuarantineMessage = ({
  reason,
  detail,
  derivation = CURRENT_CORPUS_PROJECTION_DERIVATION,
}: {
  reason: CorpusProjectionCanonicalInvalidReason;
  detail: string;
  derivation?: CorpusProjectionDerivation;
}): string =>
  `${corpusProjectionQuarantinePrefix(derivation)}${reason}: ${detail}`;

/** The event every quarantined state logs, whichever path quarantined it. */
export const logCorpusProjectionQuarantined = ({
  generation,
  indexId,
  entityId,
  reason,
}: {
  generation: string;
  indexId: string | null;
  entityId: string;
  reason: CorpusProjectionCanonicalInvalidReason;
}): void => {
  logger.warn("corpus_projection.quarantined", {
    generation,
    indexId,
    entityId,
    reason,
    ...CURRENT_CORPUS_PROJECTION_DERIVATION,
  });
};

export type CorpusProjectionQuarantine = CorpusProjectionDerivation & {
  reason: CorpusProjectionCanonicalInvalidReason;
  detail: string;
};

const isCanonicalInvalidReason = (
  value: string,
): value is CorpusProjectionCanonicalInvalidReason =>
  CORPUS_PROJECTION_CANONICAL_INVALID_REASONS.some(
    (reason) => reason === value,
  );

/** A quarantine message read back, or null for one in another form. */
export const parseCorpusProjectionQuarantineMessage = (
  message: string,
): CorpusProjectionQuarantine | null => {
  const groups = QUARANTINE_MESSAGE.exec(message)?.groups;
  const derivationRevision = parseIntegerToken(groups?.["revision"], {
    sign: "unsigned",
  }).unwrapOr(null);
  const identifierCap = parseIntegerToken(groups?.["cap"], {
    sign: "unsigned",
  }).unwrapOr(null);
  const reason = groups?.["reason"];
  const detail = groups?.["detail"];
  if (
    derivationRevision === null ||
    identifierCap === null ||
    reason === undefined ||
    detail === undefined ||
    !isCanonicalInvalidReason(reason)
  ) {
    return null;
  }
  return { derivationRevision, identifierCap, reason, detail };
};
