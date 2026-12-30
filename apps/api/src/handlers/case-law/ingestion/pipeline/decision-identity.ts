import { panic, Result } from "better-result";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import { isPrintedCourtJurisdiction } from "@stll/api-contract/court-identity";
import {
  STATED_ECLI_IDENTITY,
  type StatedEcliIdentity,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { decisionFieldUpdate } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { pushEach } from "@stll/collections";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisionFallbackIdentities,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { normalizeDecisionIdentifier } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  attachmentBindingTx,
  checkRulingWriteTx,
  type PublisherHostCheck,
  replacedDecisionState,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-snapshot";
import {
  applySourceDatePolicy,
  type SourceDatePolicy,
} from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import {
  DECISION_DATE_OUT_OF_BOUNDS,
  DECISION_DOCKET_NOT_CANONICAL,
  DECISION_ECLI_IDENTITY_AMBIGUOUS,
  DECISION_REKEYED_BY_ECLI,
  ECLI_IDENTITY_ADOPTABLE_ROWS,
  FOREIGN_OWNER,
  MAX_LEGACY_DOCKET_CANDIDATES,
  MAX_LOGGED_DECISION_DATE_LENGTH,
  MAX_LOGGED_DOCKET_LENGTH,
  MAX_SOURCE_IDENTITY_CANDIDATES,
  withdrawalEndFor,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type {
  DecisionInputProvenance,
  ForeignOwnedDecision,
  OwnWithdrawalEnd,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import { planSupplementComposition } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import {
  type DecisionCourtIdentityError,
  DecisionCourtUnrecognizedError,
  resolveDecisionCourt,
} from "@/api/lib/case-law/decision-court-identity";
import {
  decisionContentEvidenceCompatible,
  decisionPublicationCompatible,
  decisionStorageEnrichmentMatch,
  decisionStorageIdentity,
  decisionStorageIdentityMatch,
  decisionStoredDocumentMatches,
  fallbackDecisionCourtMatch,
  fallbackEcliComparisonKey,
  parseFallbackDecisionIdentityKey,
} from "@/api/lib/case-law/fallback-decision-identity";
import type { DecisionStorageIdentity } from "@/api/lib/case-law/fallback-decision-identity";
import type { PlainTextError } from "@/api/lib/case-law/plain-text";
import { toPlainText } from "@/api/lib/case-law/plain-text";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import {
  lockCaseLawDecisionRows,
  lockCaseLawKeys,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import { DANGEROUS_CHARS } from "@/api/lib/legal-search/corpus-sanitize";
import { observedDocketOf } from "@/api/lib/legal-search/decision-storage-fields";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { logger } from "@/api/lib/observability/logger";

/** An ECLI's lookup spelling, or undefined when nothing searchable remains. */
const ecliComparisonKey = (ecli: string): string | undefined =>
  normalizeDecisionIdentifier({
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: ecli,
  }) || undefined;

/** The adapter's observation, sanitized, and the publisher identities it names. */
export type ObservedDecision = {
  observed: IngestionResult;
  printedCaseNumber: string;
  /**
   * The decision date the row is written with: the observed date, null when
   * a stated date was unusable, undefined when none was stated.
   */
  persistedDecisionDate: string | null | undefined;
  storageIdentity: DecisionStorageIdentity;
  exactSourceIdentityCandidates: string[];
  repairSourceIdentityCandidates: string[];
  sourceIdentityCandidates: string[];
  /**
   * The dockets a legacy null-id row of this document may be stored under:
   * the observed docket, the publisher's spelling where ingestion cut a tail
   * from it, since an older release stored that spelling as it came, and the
   * docket an older adapter version derived (`legacyCaseNumber`).
   */
  legacyCaseNumbers: string[];
  /** What the record states after its docket, a sheet or part, cut or kept. */
  statedOrder: string | undefined;
};

type ObserveDecisionOptions = {
  metadataUrlSchema?: unknown;
  input: IngestionResult;
  sourceId: SafeId<"caseLawSource">;
  heldDecisionAttachment?: HeldDecisionAttachment<string> | null;
};

type ObserveDecisionError =
  | StoredCorpusValidationError
  | DecisionCourtIdentityError
  | DecisionCourtUnrecognizedError
  | PlainTextError;

/**
 * Sanitize the adapter's observation and name the publisher identities that
 * may already own it. Logs a docket it could not keep as stated and a stated
 * date the row cannot carry.
 */
export const observeDecision = ({
  sourceId,
  ...options
}: ObserveDecisionOptions): Result<ObservedDecision, ObserveDecisionError> =>
  readObservedDecision({
    ...options,
    // Logged as soon as the observation is read, so a decision whose
    // identity then fails still says what it was given.
    report: (observed) =>
      reportObservation({ input: options.input, observed, sourceId }),
  });

/** The docket and date an observation could not keep as stated. */
const reportObservation = ({
  input,
  observed,
  sourceId,
}: {
  input: IngestionResult;
  observed: IngestionResult;
  sourceId: SafeId<"caseLawSource">;
}) => {
  const docket = observedDocketOf(input);
  if (docket.type !== "kept") {
    // The row is written either way; the event is the flag an operator
    // counts and samples by source.
    logger.warn(DECISION_DOCKET_NOT_CANONICAL, {
      sourceId,
      country: input.country,
      outcome: docket.type,
      caseNumber: input.caseNumber.slice(0, MAX_LOGGED_DOCKET_LENGTH),
      ...(docket.type === "unparsed"
        ? {}
        : { canonical: docket.caseNumber.slice(0, MAX_LOGGED_DOCKET_LENGTH) }),
    });
  }
  const rejectedDecisionDate =
    observed.decisionDate === undefined ? input.decisionDate : undefined;
  if (rejectedDecisionDate !== undefined) {
    logger.warn(DECISION_DATE_OUT_OF_BOUNDS, {
      sourceId,
      caseNumber: observed.caseNumber,
      decisionDate: rejectedDecisionDate.slice(
        0,
        MAX_LOGGED_DECISION_DATE_LENGTH,
      ),
    });
  }
};

/**
 * The observation exactly as {@link observeDecision} makes it; logged only
 * through `report`: a dry run reads it quietly to say what the write would
 * store.
 */
export const readObservedDecision = ({
  metadataUrlSchema,
  input,
  heldDecisionAttachment,
  report,
}: Omit<ObserveDecisionOptions, "sourceId"> & {
  /** Told the observation as soon as it is read, before its identity is. */
  report?: (observed: IngestionResult) => void;
}): Result<ObservedDecision, ObserveDecisionError> => {
  const sanitized = sanitizeResult(input, metadataUrlSchema);
  if (sanitized.isErr()) {
    return sanitized;
  }
  if (sanitized.value.plainTextOutcome.type === "item_build_failed") {
    return Result.err(sanitized.value.plainTextOutcome.error);
  }
  // A directory jurisdiction's adapter maps its source's court id and rejects
  // what the directory does not admit before a result gets here; one that
  // reaches the write path unresolved is an adapter defect, and writing it
  // would store a court the index cannot partition, so the run stops on it.
  // A printed-name jurisdiction's court is read onto its directory court
  // here, for every adapter at once; a name the directory cannot place is
  // this decision's rejection, recorded with the batch's other failures, and
  // never a new court.
  const court = resolveDecisionCourt(sanitized.value);
  if (Result.isError(court)) {
    if (
      heldDecisionAttachment !== undefined &&
      heldDecisionAttachment !== null
    ) {
      return Result.err(
        new DecisionCourtUnrecognizedError({
          message: `Attaching record's court is not recognized (${court.error.reason})`,
          cause: court.error,
        }),
      );
    }
    return isPrintedCourtJurisdiction(sanitized.value.country)
      ? court
      : panic(court.error.message, court.error);
  }
  // The name the adapter stated stays beside the one the row is stored
  // under: in the metadata's `court`, where an adapter that prints a court
  // keeps it, and where this puts it for one that does not.
  const printed = sanitized.value.court;
  const keepsPrinted =
    court.value.court === printed ||
    typeof sanitized.value.metadata["court"] === "string";
  const official = toPlainText(court.value.court);
  const officialCourt = Result.isError(official)
    ? panic(`A directory court name is not plain text: ${court.value.court}`)
    : official.value;
  const observed: IngestionResult = {
    ...sanitized.value,
    court: officialCourt,
    ...(court.value.courtId === null ? {} : { courtId: court.value.courtId }),
    ...(keepsPrinted
      ? {}
      : { metadata: { ...sanitized.value.metadata, court: printed } }),
  };
  report?.(observed);
  const docket = observedDocketOf(input);
  const printedCaseNumber = input.caseNumber.replace(DANGEROUS_CHARS, "");
  const legacyCaseNumbers = [
    ...new Set([
      observed.caseNumber,
      ...(docket.type === "trimmed" ? [printedCaseNumber] : []),
      ...(input.legacyCaseNumber === undefined
        ? []
        : [input.legacyCaseNumber.replace(DANGEROUS_CHARS, "")]),
    ]),
  ];
  const rejectedDecisionDate =
    observed.decisionDate === undefined ? input.decisionDate : undefined;
  // The column needs all three states an observation can carry, and an
  // update omits an undefined field: a usable date is written, a stated but
  // unusable one clears the column rather than leaving in place the value it
  // was meant to replace, and an unstated one leaves the row as it is.
  const persistedDecisionDate =
    rejectedDecisionDate === undefined
      ? decisionFieldUpdate(observed, "decisionDate")
      : null;
  const exactSourceIdentityCandidates = (() => {
    if (!observed.sourceDocumentId) {
      return [];
    }
    const identities = [observed.sourceDocumentId];
    if (observed.sourceDocumentIdAliases !== undefined) {
      pushEach(identities, observed.sourceDocumentIdAliases);
    }
    return [...new Set(identities)].toSorted();
  })();
  const repairSourceIdentityCandidates =
    observed.sourceDocumentId &&
    observed.sourceDocumentIdRepairAliases !== undefined
      ? [
          ...new Set(
            observed.sourceDocumentIdRepairAliases.filter(
              (identity) => !exactSourceIdentityCandidates.includes(identity),
            ),
          ),
        ].toSorted()
      : [];
  const sourceIdentityCandidates = [
    ...exactSourceIdentityCandidates,
    ...repairSourceIdentityCandidates,
  ].toSorted();
  if (sourceIdentityCandidates.length > MAX_SOURCE_IDENTITY_CANDIDATES) {
    panic("Too many publisher identities for one decision");
  }
  const storageIdentity = decisionStorageIdentity({
    ...observed,
    decisionDate: persistedDecisionDate ?? undefined,
  });
  if (storageIdentity.isErr()) {
    return storageIdentity;
  }
  return Result.ok({
    observed,
    printedCaseNumber,
    storageIdentity: storageIdentity.value,
    persistedDecisionDate,
    exactSourceIdentityCandidates,
    repairSourceIdentityCandidates,
    sourceIdentityCandidates,
    legacyCaseNumbers,
    statedOrder:
      observed.sheetNumber ??
      (docket.type === "trimmed" && /[\p{L}\p{N}]/u.test(docket.removed)
        ? docket.removed
        : undefined),
  });
};

const IDENTITY_COLUMNS = {
  id: true,
  // A publisher identity can resolve, through an alias, to a decision another
  // source owns; its owner decides whether this observation may write it.
  sourceId: true,
  // The primary reference is derived from the payload, not the payload
  // itself: an unchanged source hash cannot say the reference or its kind
  // did not change.
  caseNumber: true,
  caseNumberType: true,
  // The three fields the candidate join filters on, read so a refresh can
  // tell whether it changes which citations may honestly point here.
  citationKey: true,
  country: true,
  decisionDate: true,
  decisionType: true,
  sourceDocumentId: true,
  ecli: true,
  sheetNumber: true,
  metadata: true,
  sourceHash: true,
  sourceHashVersion: true,
  sourceObservedAt: true,
  sourceObservationHash: true,
  redactedAt: true,
  corpusMirrorStatus: true,
  fulltext: true,
  sections: true,
  documentAst: true,
  // The write the row records for its canonical payload, so the corpus
  // upload can refuse re-PUTting objects a settled row already proved.
  contentHash: true,
  fallbackContentHash: true,
  fallbackIdentityKey: true,
  fallbackCohortKey: true,
  fallbackPublicationHash: true,
  fallbackDocumentHash: true,
  textS3Key: true,
  normalizedS3Key: true,
  astS3Key: true,
  sourceRawS3Key: true,
  sourceRawContentType: true,
  sourceUrl: true,
  documentUrl: true,
  // The versions of the citations and reviews the row holds, so a write
  // that derives neither can say they are behind.
  citationExtractionVersion: true,
  reviewExtractionVersion: true,
} as const;

const IDENTITY_EXTRAS = {
  hasStoredDocument: rowHoldsDocumentFor,
  // The withdrawal the row is under, exactly, so an erasure's rebuild can
  // tell its own from any other (`OwnWithdrawalEnd`).
  textWithdrawnToken: (table: typeof caseLawDecisions) =>
    timestampCasToken(table.textWithdrawnAt),
};

/**
 * The row identity resolution matched was removed, or its identity changed,
 * between the read that matched it and a later one.
 */
export const EXISTING_ROW_CHANGED = "existing-row-changed";

const sameStoredValue = (left: unknown, right: unknown): boolean =>
  left instanceof Date && right instanceof Date
    ? left.getTime() === right.getTime()
    : left === right;

/** Every field of `values` holds the same value in `row`. */
const holdsStoredValues = (row: object, values: object): boolean =>
  Object.entries(values).every(([key, value]) => {
    const held: unknown = Reflect.get(row, key);
    return sameStoredValue(held, value);
  });

/** The fields a match reads to prove a row is the observation's. */
const MATCHED_ROW_COLUMNS = {
  id: caseLawDecisions.id,
  sourceDocumentId: caseLawDecisions.sourceDocumentId,
  ecli: caseLawDecisions.ecli,
  sourceUrl: caseLawDecisions.sourceUrl,
} as const;

type MatchedRowRead = Awaited<ReturnType<typeof legacyDocketRowsQuery>>[number];

/** How the row was picked, which is what the full read still has to prove. */
type IdentityRowCandidate =
  /** The id is the whole match: a registry or the caller names the row. */
  | { matchedBy: "id"; id: SafeId<"caseLawDecision"> }
  /** An earlier read matched these fields; another writer may have moved them. */
  | { matchedBy: "fields"; read: MatchedRowRead };

/**
 * What the source's stated ECLI said about an observation no publisher id
 * resolved. `adopted` names the id the matched row was stored under.
 */
type EcliIdentityMatch =
  | { type: "not-applicable" }
  | { type: "unmatched" }
  | {
      type: "adopted";
      sourceDocumentId: string;
      previousSourceDocumentId: string;
    }
  | { type: "ambiguous"; sourceDocumentId: string };

type EcliIdentityCandidates =
  | { type: "none" }
  | { type: "one"; read: MatchedRowRead }
  | { type: "several" };

type FindEcliIdentityCandidatesOptions = Pick<
  ObservedDecision,
  "exactSourceIdentityCandidates" | "observed"
> & { sourceId: SafeId<"caseLawSource"> };

/**
 * The keyed row of this source that states the observation's ECLI, docket,
 * date and language under another publisher id, locked, so a concurrent
 * re-key of the same row waits and reads it again. A second such row is read
 * only to tell that the ECLI does not settle the observation.
 *
 * The ECLI is compared as stored: the row's value and the observation's both
 * come out of the same sanitization, so one decision spells it alike, and the
 * equality reads `case_law_decisions_ecli_idx`.
 */
const findEcliIdentityCandidatesTx = async (
  tx: Transaction,
  {
    exactSourceIdentityCandidates,
    observed: { caseNumber, decisionDate, ecli, language },
    sourceId,
  }: FindEcliIdentityCandidatesOptions,
): Promise<EcliIdentityCandidates> => {
  if (ecli === undefined || decisionDate === undefined) {
    return { type: "none" };
  }
  // One row past the adoptable ones is locked too: a re-key that holds it may
  // leave a single match.
  const matching = async () =>
    await readBounded(
      tx
        .select(MATCHED_ROW_COLUMNS)
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.ecli, ecli),
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.caseNumber, caseNumber),
            eq(caseLawDecisions.decisionDate, decisionDate),
            eq(caseLawDecisions.language, language),
            isNotNull(caseLawDecisions.sourceDocumentId),
            notInArray(
              caseLawDecisions.sourceDocumentId,
              exactSourceIdentityCandidates,
            ),
          ),
        )
        .orderBy(caseLawDecisions.id),
      ECLI_IDENTITY_ADOPTABLE_ROWS + 1,
    );
  const before = await matching();
  if (before.type === "overflow") {
    return { type: "several" };
  }
  const found = before.rows.map(({ id }) => id);
  if (found.length === 0) {
    return { type: "none" };
  }
  await lockCaseLawDecisionRows({ tx, decisionIds: found });
  // A re-key that held one of them has committed: match again as they are now.
  // A row only this reading finds is not locked, so it is not adopted either.
  const now = await matching();
  if (now.type === "overflow") {
    return { type: "several" };
  }
  const { rows } = now;
  if (
    rows.length > ECLI_IDENTITY_ADOPTABLE_ROWS ||
    rows.some(({ id }) => !found.includes(id))
  ) {
    return { type: "several" };
  }
  const row = rows.at(0);
  return row === undefined ? { type: "none" } : { type: "one", read: row };
};

/**
 * The full row of a decision already picked. Each statement has a snapshot of
 * its own, so a row picked by its fields must still hold them here: the row
 * lock is later compared with this read, and would not see that they moved
 * before it.
 */
export const findIdentityRowTx = async (
  tx: Transaction,
  candidate: IdentityRowCandidate,
) => {
  const id = candidate.matchedBy === "id" ? candidate.id : candidate.read.id;
  const row = await tx.query.caseLawDecisions.findFirst({
    where: { id: { eq: id } },
    columns: IDENTITY_COLUMNS,
    extras: IDENTITY_EXTRAS,
  });
  if (
    row === undefined ||
    (candidate.matchedBy === "fields" &&
      !holdsStoredValues(row, candidate.read))
  ) {
    return { type: EXISTING_ROW_CHANGED } as const;
  }
  return { type: "found", row } as const;
};

export type IdentityRow = Extract<
  Awaited<ReturnType<typeof findIdentityRowTx>>,
  { type: "found" }
>["row"];

/** What closes a stored row to an input. */
type RowClosure = Pick<IdentityRow, "id" | "redactedAt" | "textWithdrawnToken">;

/**
 * A row this attempt writes nothing to, before any raw or payload write: a
 * redacted one, or a withdrawn one when the input was rebuilt from stored
 * bytes and carries no end its owner built for that withdrawal. A document
 * read from the publisher may still be written onto a withdrawn row, which
 * stays withdrawn (`OwnWithdrawalEnd`).
 */
export const rowClosedToInput = (
  existing: RowClosure | undefined,
  input: DecisionInputProvenance,
  endsWithdrawal: OwnWithdrawalEnd | undefined,
): boolean => {
  if (existing === undefined) {
    return false;
  }
  if (existing.redactedAt !== null) {
    return true;
  }
  const withdrawn = existing.textWithdrawnToken;
  if (withdrawn === null) {
    return false;
  }
  const end = withdrawalEndFor(endsWithdrawal, existing.id);
  switch (end.type) {
    case "own-mark":
      // Tokens read in the same database: equal text is the same instant, and
      // any mismatch only closes the row, which the row write's guard repeats.
      return withdrawn !== end.since;
    case "none":
      return input.type !== "observation";
    default:
      end satisfies never;
      return panic("Unhandled withdrawal end");
  }
};

/** What closes a decision the caller has locked. */
export const readLockedRowClosureTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<RowClosure | undefined> =>
  await tx.query.caseLawDecisions.findFirst({
    where: { id: { eq: decisionId } },
    columns: { id: true, redactedAt: true },
    extras: { textWithdrawnToken: IDENTITY_EXTRAS.textWithdrawnToken },
  });

type SettledRowMatch = { type: "none" } | { type: "found"; row: IdentityRow };

type IdentityRowMatch = SettledRowMatch | { type: typeof EXISTING_ROW_CHANGED };

const matchedRow = (match: SettledRowMatch): IdentityRow | undefined =>
  match.type === "found" ? match.row : undefined;

type SettleEcliIdentityOptions = FindEcliIdentityCandidatesOptions & {
  /** The row a publisher id resolved, if any. */
  resolved: IdentityRow | undefined;
  claimedDecisionId: SafeId<"caseLawDecision"> | undefined;
  statedEcliIdentity: StatedEcliIdentity;
};

/**
 * The stored decision an observation no publisher id resolved still is, by
 * the ECLI its source states.
 *
 * A publisher can reissue a decision under a new document id and withdraw
 * the old one. Where the source's ECLI names one decision, the row stored
 * under the old id is that decision: one candidate is adopted, two are a
 * conflict this observation cannot settle, so neither is touched.
 */
const settleEcliIdentityTx = async (
  tx: Transaction,
  {
    resolved,
    claimedDecisionId,
    statedEcliIdentity,
    ...candidateOptions
  }: SettleEcliIdentityOptions,
) => {
  const { sourceDocumentId } = candidateOptions.observed;
  if (
    resolved !== undefined ||
    claimedDecisionId !== undefined ||
    !sourceDocumentId ||
    statedEcliIdentity !== STATED_ECLI_IDENTITY.DECISION
  ) {
    return {
      type: "settled" as const,
      existing: resolved,
      ecliIdentity: { type: "not-applicable" } satisfies EcliIdentityMatch,
    };
  }
  const candidates = await findEcliIdentityCandidatesTx(tx, candidateOptions);
  switch (candidates.type) {
    case "none":
      return {
        type: "settled" as const,
        existing: undefined,
        ecliIdentity: { type: "unmatched" } satisfies EcliIdentityMatch,
      };
    case "several":
      return {
        type: "settled" as const,
        existing: undefined,
        ecliIdentity: {
          type: "ambiguous",
          sourceDocumentId,
        } satisfies EcliIdentityMatch,
      };
    case "one":
      break;
    default:
      candidates satisfies never;
      return panic(`Unhandled ECLI candidates: ${String(candidates)}`);
  }
  const adopted = await findIdentityRowTx(tx, {
    matchedBy: "fields",
    read: candidates.read,
  });
  if (adopted.type === EXISTING_ROW_CHANGED) {
    return adopted;
  }
  const previousSourceDocumentId = adopted.row.sourceDocumentId;
  if (previousSourceDocumentId === null) {
    // The match selects keyed rows only, and the row still holds its fields.
    return panic("ECLI identity candidate has no publisher id");
  }
  return {
    type: "settled" as const,
    existing: adopted.row,
    ecliIdentity: {
      type: "adopted",
      sourceDocumentId,
      previousSourceDocumentId,
    } satisfies EcliIdentityMatch,
  };
};

type FindExistingDecisionOptions = Pick<
  ObservedDecision,
  | "exactSourceIdentityCandidates"
  | "legacyCaseNumbers"
  | "observed"
  | "repairSourceIdentityCandidates"
  | "storageIdentity"
> & {
  sourceId: SafeId<"caseLawSource">;
  statedEcliIdentity: StatedEcliIdentity;
  /** The decision the exact publisher identities are reserved for, if any. */
  exactClaimedDecisionId: SafeId<"caseLawDecision"> | undefined;
  /** The one decision the repair-only identities are reserved for, if any. */
  repairClaimedDecisionId: SafeId<"caseLawDecision"> | undefined;
  /** The stored decision a re-parse writes; its row is the decision. */
  storedDecisionId: SafeId<"caseLawDecision"> | undefined;
};

type StrongFallbackOptions = {
  sourceId: SafeId<"caseLawSource">;
  storageIdentity: Extract<DecisionStorageIdentity, { type: "strong" }>;
};

const findStrongFallbackDecisionTx = async (
  tx: Transaction,
  { sourceId, storageIdentity }: StrongFallbackOptions,
): Promise<IdentityRowMatch> => {
  const keys = storageIdentity.aliases.map(({ key }) => key);
  const aliases = await tx
    .select({
      id: canonicalDecisionIdSql(caseLawDecisionFallbackIdentities.decisionId),
    })
    .from(caseLawDecisionFallbackIdentities)
    .where(
      and(
        eq(caseLawDecisionFallbackIdentities.sourceId, sourceId),
        inArray(caseLawDecisionFallbackIdentities.identityKey, keys),
      ),
    )
    .limit(keys.length);
  const keyed = await tx.query.caseLawDecisions.findMany({
    where: {
      sourceId: { eq: sourceId },
      ...decisionStorageIdentityMatch(storageIdentity),
    },
    columns: IDENTITY_COLUMNS,
    extras: IDENTITY_EXTRAS,
    limit: keys.length + 1,
  });
  const legacy =
    storageIdentity.identity.evidence.type !== "ecli"
      ? []
      : await tx.query.caseLawDecisions.findMany({
          where: {
            sourceId: { eq: sourceId },
            sourceDocumentId: { isNull: true },
            fallbackIdentityKey: { isNull: true },
            fallbackCohortKey: { isNull: true },
            caseNumber: storageIdentity.identity.caseNumber,
            language: storageIdentity.identity.language,
            ...fallbackDecisionCourtMatch(storageIdentity.identity),
            ecli: { isNotNull: true },
          },
          columns: IDENTITY_COLUMNS,
          extras: IDENTITY_EXTRAS,
          limit: MAX_LEGACY_DOCKET_CANDIDATES + 1,
        });
  if (legacy.length > MAX_LEGACY_DOCKET_CANDIDATES) {
    return panic(
      "Legacy fallback ECLI candidates exceed the bounded identity scan",
    );
  }
  const ecliKey =
    storageIdentity.identity.evidence.type === "ecli"
      ? storageIdentity.identity.evidence.value
      : null;
  const normalized = legacy.filter(
    ({ ecli }) => ecli !== null && fallbackEcliComparisonKey(ecli) === ecliKey,
  );
  const ids = [
    ...new Set([...aliases, ...keyed, ...normalized].map(({ id }) => id)),
  ];
  if (ids.length > 1) {
    return panic("Exact fallback identities have conflicting decision owners");
  }
  const row = keyed.at(0) ?? normalized.at(0);
  if (row !== undefined) {
    return { type: "found", row };
  }
  const id = ids.at(0);
  return id === undefined
    ? { type: "none" }
    : await findIdentityRowTx(tx, { matchedBy: "id", id });
};

type FindFallbackDecisionOptions = Pick<
  FindExistingDecisionOptions,
  "sourceId" | "storageIdentity"
>;

export const findFallbackDecisionTx = async (
  tx: Transaction,
  { sourceId, storageIdentity }: FindFallbackDecisionOptions,
): Promise<IdentityRowMatch> => {
  let exact: IdentityRow | undefined;
  switch (storageIdentity.type) {
    case "strong": {
      const strong = await findStrongFallbackDecisionTx(tx, {
        sourceId,
        storageIdentity,
      });
      if (strong.type !== "none") {
        return strong;
      }
      break;
    }
    case "content": {
      const rows = await tx.query.caseLawDecisions.findMany({
        where: {
          sourceId: { eq: sourceId },
          ...decisionStorageIdentityMatch(storageIdentity),
        },
        columns: IDENTITY_COLUMNS,
        extras: IDENTITY_EXTRAS,
        limit: MAX_LEGACY_DOCKET_CANDIDATES + 1,
      });
      const compatible = rows.filter((row) =>
        decisionContentEvidenceCompatible(storageIdentity, row),
      );
      exact =
        rows.length <= MAX_LEGACY_DOCKET_CANDIDATES && compatible.length === 1
          ? compatible.at(0)
          : undefined;
      break;
    }
    case "document":
      exact = await tx.query.caseLawDecisions.findFirst({
        where: {
          sourceId: { eq: sourceId },
          ...decisionStorageIdentityMatch(storageIdentity),
        },
        columns: IDENTITY_COLUMNS,
        extras: IDENTITY_EXTRAS,
      });
      break;
    case "unkeyable":
      return panic("An unkeyable fallback cannot select a decision");
    default:
      storageIdentity satisfies never;
      return panic("Unhandled exact fallback identity");
  }
  if (exact !== undefined) {
    return { type: "found", row: exact };
  }
  const enrichmentMatch = decisionStorageEnrichmentMatch(storageIdentity);
  if (enrichmentMatch === null) {
    return { type: "none" };
  }
  const metadataOnly =
    storageIdentity.type === "content" &&
    storageIdentity.documentState === "metadata-only";
  const publications = await tx.query.caseLawDecisions.findMany({
    where: { sourceId: { eq: sourceId }, ...enrichmentMatch },
    orderBy: metadataOnly ? { redactedAt: "asc" } : {},
    // The whole identity row: the one that matches is returned as read, so
    // the row lock is compared with what the match was decided on.
    columns: IDENTITY_COLUMNS,
    extras: {
      ...IDENTITY_EXTRAS,
      judges: (table) =>
        sql<
          unknown[]
        >`(SELECT coalesce(jsonb_agg(jsonb_build_object('nameAsPrinted', ${caseLawDecisionJudges.nameAsPrinted}, 'role', ${caseLawDecisionJudges.role}) ORDER BY ${caseLawDecisionJudges.position}), '[]'::jsonb) FROM ${caseLawDecisionJudges} WHERE ${caseLawDecisionJudges.decisionId} = ${table.id})`,
    },
    limit: MAX_LEGACY_DOCKET_CANDIDATES + 1,
  });
  if (metadataOnly) {
    // Multiple indistinguishable removals still settle the observation.
    // The chosen row cannot be updated.
    const removed = publications.find((row) => {
      if (row.redactedAt === null) {
        return false;
      }
      const cohort =
        row.fallbackCohortKey === null
          ? null
          : parseFallbackDecisionIdentityKey(row.fallbackCohortKey);
      return decisionPublicationCompatible(storageIdentity, {
        ecli: row.ecli,
        sheetNumber: row.sheetNumber,
        decisionDate: row.decisionDate,
        decisionType:
          cohort?.type === "multiple-decisions"
            ? cohort.evidence.decisionType
            : null,
      });
    });
    if (removed) {
      return { type: "found", row: removed };
    }
  }
  // Overflow and multiple compatible publications cannot establish a unique owner.
  if (publications.length > MAX_LEGACY_DOCKET_CANDIDATES) {
    return { type: "none" };
  }
  const compatible = publications
    .filter((row) => !metadataOnly || row.redactedAt === null)
    .filter((row) =>
      (storageIdentity.type === "strong" ||
        (storageIdentity.type === "content" &&
          storageIdentity.documentState === "document")) &&
      row.hasStoredDocument
        ? decisionStoredDocumentMatches(storageIdentity, row) &&
          decisionContentEvidenceCompatible(storageIdentity, row)
        : decisionPublicationCompatible(storageIdentity, row),
    );
  const candidate = compatible.length === 1 ? compatible.at(0) : undefined;
  return candidate === undefined
    ? { type: "none" }
    : { type: "found", row: candidate };
};

/** What an observation can be matched by: an ECLI, an address, or both. */
type LegacyDocketComparison =
  /** The observation states an ECLI, so any row stating one may be its row. */
  | { comparesEcli: true; legacySourceUrls: readonly string[] | undefined }
  | {
      comparesEcli: false;
      legacySourceUrls: readonly [string, ...string[]];
    };

type LegacyDocketRowsOptions = Pick<ObservedDecision, "legacyCaseNumbers"> &
  LegacyDocketComparison & {
    sourceId: SafeId<"caseLawSource">;
    language: string;
  };

/** Null when the observation states nothing a stored row can be proved by. */
const legacyDocketComparison = (
  incomingEcliKeys: readonly string[],
  legacySourceUrls: readonly string[] | undefined,
): LegacyDocketComparison | null => {
  if (incomingEcliKeys.length > 0) {
    return { comparesEcli: true, legacySourceUrls };
  }
  if (legacySourceUrls === undefined) {
    return null;
  }
  const [first, ...rest] = legacySourceUrls;
  return first === undefined
    ? null
    : { comparesEcli: false, legacySourceUrls: [first, ...rest] };
};

/**
 * The rows of a docket stored without a publisher id that could be proved to
 * hold one observation, in id order. All of them: a match left out would be
 * stored as a second decision. ECLIs are compared by a key only the code can
 * derive, so the rows bring nothing but what the proof reads.
 */
export const legacyDocketRowsQuery = (
  tx: Transaction,
  {
    comparesEcli,
    language,
    legacyCaseNumbers,
    legacySourceUrls,
    sourceId,
  }: LegacyDocketRowsOptions,
) =>
  tx
    .select(MATCHED_ROW_COLUMNS)
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        eq(caseLawDecisions.language, language),
        inArray(caseLawDecisions.caseNumber, legacyCaseNumbers),
        isNull(caseLawDecisions.sourceDocumentId),
        or(
          comparesEcli ? isNotNull(caseLawDecisions.ecli) : undefined,
          legacySourceUrls === undefined || legacySourceUrls.length === 0
            ? undefined
            : inArray(caseLawDecisions.sourceUrl, [...legacySourceUrls]),
        ),
      ),
    )
    // SAFETY: the rows of one docket that an older release stored without a
    // publisher id, four short columns each; a limit could leave out the
    // match, which would then be stored as a second decision.
    // oxlint-disable-next-line require-query-limit/require-query-limit -- bounded by one docket, and every row is compared; see SAFETY above
    .orderBy(caseLawDecisions.id);

type FindLegacyDecisionOptions = Pick<
  ObservedDecision,
  "legacyCaseNumbers" | "observed"
> & {
  sourceDocumentId: string;
  sourceId: SafeId<"caseLawSource">;
};

/**
 * Adapters that learned the publisher's document id after their first release
 * may adopt a legacy null-id row, but only after proving which publisher
 * document produced it. A docket can publish siblings, so encounter order is
 * not identity.
 */
const findLegacyDecisionTx = async (
  tx: Transaction,
  {
    legacyCaseNumbers,
    observed,
    sourceDocumentId,
    sourceId,
  }: FindLegacyDecisionOptions,
): Promise<IdentityRowMatch> => {
  // ECLIs compare as identifiers do, case and separators aside. Each legacy
  // candidate is proved alone: siblings share the docket that found them, and
  // only a URL holding the document id overrides a contradicting ECLI.
  const incomingEcliKeys = [observed.ecli, observed.legacyEcli].flatMap(
    (ecli) => {
      const key = ecli === undefined ? undefined : ecliComparisonKey(ecli);
      return key === undefined ? [] : [key];
    },
  );
  const { legacySourceUrls } = observed;
  const comparison = legacyDocketComparison(incomingEcliKeys, legacySourceUrls);
  if (comparison === null) {
    return { type: "none" };
  }
  const rows = await legacyDocketRowsQuery(tx, {
    ...comparison,
    language: observed.language,
    legacyCaseNumbers,
    sourceId,
  });
  const match = rows.find(({ ecli, sourceUrl }) => {
    const legacyEcliKey = ecli === null ? undefined : ecliComparisonKey(ecli);
    const ecliMatches =
      legacyEcliKey !== undefined && incomingEcliKeys.includes(legacyEcliKey);
    const ecliContradicts =
      legacyEcliKey !== undefined &&
      incomingEcliKeys.length > 0 &&
      !ecliMatches;
    const sourceUrlMatches =
      sourceUrl !== null &&
      legacySourceUrls?.includes(sourceUrl) === true &&
      (!ecliContradicts || sourceUrl.includes(sourceDocumentId));
    return ecliMatches || sourceUrlMatches;
  });
  return match === undefined
    ? { type: "none" }
    : await findIdentityRowTx(tx, { matchedBy: "fields", read: match });
};

type FindClaimedOrFallbackDecisionOptions = FindFallbackDecisionOptions & {
  claimedDecisionId: SafeId<"caseLawDecision"> | undefined;
};

/** The claimed row, or without a claim the one the stored content matches. */
const findClaimedOrFallbackDecisionTx = async (
  tx: Transaction,
  {
    claimedDecisionId,
    sourceId,
    storageIdentity,
  }: FindClaimedOrFallbackDecisionOptions,
): Promise<IdentityRowMatch> => {
  if (claimedDecisionId === undefined) {
    return await findFallbackDecisionTx(tx, { sourceId, storageIdentity });
  }
  const claimed = await findIdentityRowTx(tx, {
    matchedBy: "id",
    id: claimedDecisionId,
  });
  // A reservation can precede its row, so an absent row is no change.
  return claimed.type === "found" ? claimed : { type: "none" };
};

/**
 * Older rows predate identity reservations. A repair digest may adopt only
 * one row still stored under that digest, never a retained audit mapping.
 */
const findRepairDecisionTx = async (
  tx: Transaction,
  {
    repairSourceIdentityCandidates,
    sourceId,
  }: Pick<
    FindExistingDecisionOptions,
    "repairSourceIdentityCandidates" | "sourceId"
  >,
): Promise<IdentityRow | undefined> => {
  if (repairSourceIdentityCandidates.length === 0) {
    return undefined;
  }
  const candidates = await tx.query.caseLawDecisions.findMany({
    where: {
      sourceId: { eq: sourceId },
      sourceDocumentId: { in: repairSourceIdentityCandidates },
    },
    columns: IDENTITY_COLUMNS,
    extras: IDENTITY_EXTRAS,
    limit: MAX_SOURCE_IDENTITY_CANDIDATES,
  });
  return candidates.length === 1 ? candidates.at(0) : undefined;
};

/**
 * The stored decision this observation is, and the decision its reserved
 * identities claim. Runs under the identity locks the caller took.
 */
const findExistingDecisionTx = async (
  tx: Transaction,
  {
    exactSourceIdentityCandidates,
    legacyCaseNumbers,
    observed,
    storageIdentity,
    repairSourceIdentityCandidates,
    sourceId,
    statedEcliIdentity,
    exactClaimedDecisionId: reservedExactClaimedDecisionId,
    repairClaimedDecisionId,
    storedDecisionId,
  }: FindExistingDecisionOptions,
) => {
  let exactClaimedDecisionId = reservedExactClaimedDecisionId;
  // A re-parse names its row: a document it restructures cannot move it.
  let provisionalClaimedDecisionId =
    exactClaimedDecisionId ?? repairClaimedDecisionId ?? storedDecisionId;
  const provisional = await findClaimedOrFallbackDecisionTx(tx, {
    claimedDecisionId: provisionalClaimedDecisionId,
    sourceId,
    storageIdentity,
  });
  if (provisional.type === EXISTING_ROW_CHANGED) {
    return provisional;
  }
  let provisionalIdentified = matchedRow(provisional);
  if (
    exactClaimedDecisionId !== undefined &&
    provisionalIdentified === undefined
  ) {
    // A task from the previous rollout can insert the decision after a new
    // task reserved its identities but before that reservation produced a
    // row. Reconcile the durable reservation to the decision-table winner;
    // otherwise every replay targets the abandoned UUID and loses the same
    // publisher-identity uniqueness race forever.
    const rolloutWinners = await tx.query.caseLawDecisions.findMany({
      where: {
        sourceId: { eq: sourceId },
        sourceDocumentId: { in: exactSourceIdentityCandidates },
      },
      columns: IDENTITY_COLUMNS,
      extras: IDENTITY_EXTRAS,
      limit: MAX_SOURCE_IDENTITY_CANDIDATES,
    });
    const rolloutWinnerIds = [...new Set(rolloutWinners.map(({ id }) => id))];
    if (rolloutWinnerIds.length > 1) {
      panic("Publisher identities have conflicting decision rows");
    }
    const winnerRead = rolloutWinners.at(0);
    // Lock the winner and read it again before repointing reservations at
    // it: a removal or re-key may have changed it since the unlocked read.
    if (winnerRead !== undefined) {
      await lockCaseLawDecisionRows({ tx, decisionIds: [winnerRead.id] });
    }
    const rolloutWinner =
      winnerRead === undefined
        ? undefined
        : await tx.query.caseLawDecisions.findFirst({
            where: {
              id: { eq: winnerRead.id },
              sourceId: { eq: sourceId },
              sourceDocumentId: { in: exactSourceIdentityCandidates },
            },
            columns: IDENTITY_COLUMNS,
            extras: IDENTITY_EXTRAS,
          });
    if (rolloutWinner !== undefined) {
      const abandonedDecisionId = exactClaimedDecisionId;
      // audit: skip — rolling-deployment identity convergence; public data
      await tx
        .update(caseLawDecisionSourceIdentities)
        .set({ decisionId: rolloutWinner.id })
        .where(
          and(
            eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
            eq(caseLawDecisionSourceIdentities.decisionId, abandonedDecisionId),
            inArray(
              caseLawDecisionSourceIdentities.sourceDocumentId,
              exactSourceIdentityCandidates,
            ),
          ),
        );
      exactClaimedDecisionId = rolloutWinner.id;
      provisionalClaimedDecisionId = rolloutWinner.id;
      provisionalIdentified = rolloutWinner;
    }
  }
  // A repair-only claim is consumable only while the decision is still
  // stored under that degraded identity. Once upgraded, the retained audit
  // mapping must not let an unrelated row reuse the heuristic fingerprint.
  const repairClaimIsCurrent =
    exactClaimedDecisionId !== undefined ||
    repairClaimedDecisionId === undefined ||
    (typeof provisionalIdentified?.sourceDocumentId === "string" &&
      repairSourceIdentityCandidates.includes(
        provisionalIdentified.sourceDocumentId,
      ));
  const claimedDecisionId = repairClaimIsCurrent
    ? provisionalClaimedDecisionId
    : undefined;
  let exactIdentified = provisionalIdentified;
  if (claimedDecisionId !== provisionalClaimedDecisionId) {
    const fallback = await findFallbackDecisionTx(tx, {
      sourceId,
      storageIdentity,
    });
    if (fallback.type === EXISTING_ROW_CHANGED) {
      return fallback;
    }
    exactIdentified = matchedRow(fallback);
  }
  const identified =
    exactIdentified ??
    (claimedDecisionId === undefined && exactSourceIdentityCandidates.length > 1
      ? await tx.query.caseLawDecisions.findFirst({
          where: {
            sourceId: { eq: sourceId },
            sourceDocumentId: {
              in: exactSourceIdentityCandidates.filter(
                (identity) => identity !== observed.sourceDocumentId,
              ),
            },
          },
          columns: IDENTITY_COLUMNS,
          extras: IDENTITY_EXTRAS,
        })
      : undefined);

  const repairIdentified =
    identified || claimedDecisionId !== undefined
      ? undefined
      : await findRepairDecisionTx(tx, {
          repairSourceIdentityCandidates,
          sourceId,
        });

  const legacy: IdentityRowMatch =
    identified ||
    repairIdentified ||
    !observed.sourceDocumentId ||
    claimedDecisionId !== undefined
      ? { type: "none" }
      : await findLegacyDecisionTx(tx, {
          legacyCaseNumbers,
          observed,
          sourceDocumentId: observed.sourceDocumentId,
          sourceId,
        });
  if (legacy.type === EXISTING_ROW_CHANGED) {
    return legacy;
  }
  const settled = await settleEcliIdentityTx(tx, {
    resolved: identified ?? repairIdentified ?? matchedRow(legacy),
    claimedDecisionId,
    exactSourceIdentityCandidates,
    observed,
    sourceId,
    statedEcliIdentity,
  });
  return settled.type === EXISTING_ROW_CHANGED
    ? settled
    : { ...settled, claimedDecisionId };
};

/**
 * Take the transaction-scoped locks on a record's publisher identities: every
 * writer that decides what those identities name (a decision of their own,
 * or a held decision they enrich) holds them while it decides.
 *
 * The two-integer addresses are still taken first, one per statement in the
 * callers' sorted order, until no running release locks only those.
 */
export const lockSourceIdentitiesTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  sortedIdentities: readonly string[],
): Promise<void> => {
  for (const identity of sortedIdentities) {
    // SAFETY: candidates are hard-capped by `observeDecision`; sorted
    // sequential acquisition prevents deadlocks between overlapping sets.
    // db-await-in-loop: bounded identity lock set must be sequential
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('case_law_source_identity'), hashtext(${`${sourceId}:${identity}`}))`,
    );
  }
  await lockCaseLawKeys({
    tx,
    namespace: "sourceIdentity",
    keys: sortedIdentities.map((identity) => `${sourceId}:${identity}`),
  });
};

/**
 * The decision identity resolution reached, when another source owns it, and
 * whether that decision was erased.
 */
const foreignOwnedDecision = (
  existing: Pick<IdentityRow, "id" | "sourceId" | "redactedAt"> | undefined,
  sourceId: SafeId<"caseLawSource">,
): (ForeignOwnedDecision & { redactedAt: Date | null }) | null =>
  existing === undefined || existing.sourceId === sourceId
    ? null
    : {
        decisionId: existing.id,
        ownerSourceId: existing.sourceId,
        redactedAt: existing.redactedAt,
      };

export const DECISION_IDENTITY_OUTCOME = {
  /** The observation writes its own source's decision or a new one. */
  RESOLVED: "resolved",
  HELD_CONFLICT: "held-conflict",
  /** The observation's identity names a decision another source owns. */
  FOREIGN_OWNER,
  /**
   * The observed document is a twin retired into another document of its own
   * source: the decision that answers for both holds that document's text, so
   * this one writes nothing.
   */
  ABSORBED: "absorbed",
  /**
   * A stored row with no publisher id cannot adopt an id already held or
   * claimed by another decision of its source.
   */
  IDENTITY_CONFLICT: "identity-conflict",
} as const;

export type StoredInputFence = Omit<
  Extract<DecisionInputProvenance, { type: "stored" }>,
  "type"
>;

/**
 * One owner of the stored-input fence comparison: used inside identity
 * resolution under the row lock before any binding or reservation, and by
 * `rowRefusesInput` afterwards.
 */
export const storedInputMatchesRow = (
  fence: Pick<StoredInputFence, "decisionId" | "sourceRawS3Key">,
  row:
    | { id: SafeId<"caseLawDecision">; sourceRawS3Key: string | null }
    | undefined,
): boolean =>
  row !== undefined &&
  row.id === fence.decisionId &&
  row.sourceRawS3Key === fence.sourceRawS3Key;

export type StoredIdentityConflict =
  | { type: "retired"; decisionId: SafeId<"caseLawDecision"> }
  | { type: "held"; ownerDecisionId: SafeId<"caseLawDecision"> };

const sortedUniqueStrings = (values: readonly string[]): string[] =>
  [...new Set(values)].toSorted((left, right) => {
    if (left < right) {
      return -1;
    }
    return left > right ? 1 : 0;
  });

type ConflictingOwnerQueryParams = {
  sourceId: SafeId<"caseLawSource">;
  candidates: readonly string[];
  decisionId: SafeId<"caseLawDecision">;
};

/**
 * Query builder for another active decision of `sourceId` holding any of
 * `candidates` on `case_law_decisions` (resolving retired twins through
 * aliases so a twin retired into `decisionId` is recognized as itself).
 * Exported so index-plan tests explain the exact production query.
 */
export const conflictingDecisionRowOwnerQuery = (
  tx: Transaction,
  { sourceId, candidates, decisionId }: ConflictingOwnerQueryParams,
) =>
  tx
    .select({ id: canonicalDecisionIdSql(caseLawDecisions.id) })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        isNotNull(caseLawDecisions.sourceDocumentId),
        inArray(caseLawDecisions.sourceDocumentId, candidates),
        ne(canonicalDecisionIdSql(caseLawDecisions.id), decisionId),
      ),
    )
    .limit(1);

/**
 * Query builder for another active decision of `sourceId` claiming any of
 * `candidates` in `case_law_decision_source_identities` (resolved through
 * aliases to its canonical owner). Exported so index-plan tests explain the
 * exact production query.
 */
export const conflictingSourceIdentityClaimOwnerQuery = (
  tx: Transaction,
  { sourceId, candidates, decisionId }: ConflictingOwnerQueryParams,
) =>
  tx
    .select({
      decisionId: canonicalDecisionIdSql(
        caseLawDecisionSourceIdentities.decisionId,
      ),
    })
    .from(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
        inArray(caseLawDecisionSourceIdentities.sourceDocumentId, candidates),
        ne(
          canonicalDecisionIdSql(caseLawDecisionSourceIdentities.decisionId),
          decisionId,
        ),
        exists(
          tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              eq(
                caseLawDecisions.id,
                canonicalDecisionIdSql(
                  caseLawDecisionSourceIdentities.decisionId,
                ),
              ),
            ),
        ),
      ),
    )
    .limit(1);

/**
 * Whether another decision of `sourceId` already holds or claims any of
 * `sourceDocumentIds`, either on `case_law_decisions` or via a
 * `case_law_decision_source_identities` reservation (both resolved through
 * aliases to their canonical owner). Uses `IN (...)` so the unique and primary
 * key indexes are used.
 */
const findConflictingSourceDocumentOwnerTx = async (
  tx: Transaction,
  {
    sourceId,
    sourceDocumentIds,
    decisionId,
  }: {
    sourceId: SafeId<"caseLawSource">;
    sourceDocumentIds: readonly string[];
    decisionId: SafeId<"caseLawDecision">;
  },
): Promise<SafeId<"caseLawDecision"> | null> => {
  const candidates = sortedUniqueStrings(sourceDocumentIds);
  if (candidates.length === 0) {
    return null;
  }
  const heldByRow = await conflictingDecisionRowOwnerQuery(tx, {
    sourceId,
    candidates,
    decisionId,
  });
  const rowOwner = heldByRow.at(0)?.id;
  if (rowOwner !== undefined) {
    return rowOwner;
  }
  const heldByClaim = await conflictingSourceIdentityClaimOwnerQuery(tx, {
    sourceId,
    candidates,
    decisionId,
  });
  return heldByClaim.at(0)?.decisionId ?? null;
};

/**
 * Read-only check shared by stored identity resolution (under the row lock)
 * and dry-run preview: verifies the stored row is not retired into an alias
 * and that no other active decision holds or claims any of its exact
 * `sourceDocumentIds` (for both null-id adoption and populated rows).
 */
export const checkStoredIdentityConflictTx = async (
  tx: Transaction,
  {
    sourceId,
    decisionId,
    sourceDocumentIds,
  }: {
    sourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    sourceDocumentIds: readonly string[];
  },
): Promise<StoredIdentityConflict | null> => {
  const retired = await tx
    .select({ id: caseLawDecisionAliases.retiredDecisionId })
    .from(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, decisionId))
    .limit(1);
  if (retired.length > 0) {
    return { type: "retired", decisionId };
  }
  if (sourceDocumentIds.length === 0) {
    return null;
  }
  const ownerDecisionId = await findConflictingSourceDocumentOwnerTx(tx, {
    sourceId,
    sourceDocumentIds,
    decisionId,
  });
  return ownerDecisionId === null ? null : { type: "held", ownerDecisionId };
};

type ObservedDocument = {
  sourceId: SafeId<"caseLawSource">;
  /** Every exact publisher id the observation states. */
  sourceDocumentIds: readonly string[];
  /** The decision the observed document's identity resolved to. */
  holder: {
    id: SafeId<"caseLawDecision">;
    sourceDocumentId: string | null;
  };
};

/**
 * Whether the observed document is a twin retired into another document of
 * its source: one of its exact ids (its own, or an earlier one the publisher
 * still lists beside a new one) is the retired row's own document, or an
 * identity the twin held when it was linked, which the link moved to the
 * decision that now holds it.
 */
const isRetiredTwinTx = async (
  tx: Transaction,
  { sourceId, sourceDocumentIds: stated, holder }: ObservedDocument,
): Promise<boolean> => {
  // The holder's own document is never its retired twin's.
  const sourceDocumentIds = stated.filter(
    (identity) => identity !== holder.sourceDocumentId,
  );
  if (sourceDocumentIds.length === 0) {
    return false;
  }
  const moved = await tx
    .select({ id: caseLawDecisionAliasMovedIdentities.retiredDecisionId })
    .from(caseLawDecisionAliasMovedIdentities)
    .innerJoin(
      caseLawDecisionAliases,
      eq(
        caseLawDecisionAliases.retiredDecisionId,
        caseLawDecisionAliasMovedIdentities.retiredDecisionId,
      ),
    )
    .where(
      and(
        eq(caseLawDecisionAliases.canonicalDecisionId, holder.id),
        eq(
          caseLawDecisionAliases.pairKind,
          CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
        ),
        eq(caseLawDecisionAliasMovedIdentities.sourceId, sourceId),
        inArray(
          caseLawDecisionAliasMovedIdentities.sourceDocumentId,
          sourceDocumentIds,
        ),
      ),
    )
    .limit(1);
  if (moved.length > 0) {
    return true;
  }
  const retired = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .innerJoin(
      caseLawDecisionAliases,
      eq(caseLawDecisionAliases.retiredDecisionId, caseLawDecisions.id),
    )
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        inArray(caseLawDecisions.sourceDocumentId, sourceDocumentIds),
        eq(
          caseLawDecisionAliases.pairKind,
          CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
        ),
      ),
    )
    .limit(1);
  return retired.length > 0;
};

type ResolveDecisionIdentityOptions = ObservedDecision & {
  hostCheck?: PublisherHostCheck | undefined;
  dateContext?: {
    policy: SourceDatePolicy | undefined;
    provenance: DecisionInputProvenance;
  };
  sourceId: SafeId<"caseLawSource">;
  statedEcliIdentity: StatedEcliIdentity;
  /** The id a decision nothing stored yet is inserted under. */
  proposedDecisionId: SafeId<"caseLawDecision">;
  /** The stored decision a re-parse writes, when the input is one. */
  storedDecisionId?: SafeId<"caseLawDecision"> | undefined;
  /** Set only by a withdrawal's own owner (`OwnWithdrawalEnd`). */
  endsWithdrawal?: OwnWithdrawalEnd | undefined;
  /** Stored-raw replay fence: only set for input provenance `"stored"`. */
  storedFence?: StoredInputFence | undefined;
};

/**
 * The fields of a matched row that decide what an observation binds and
 * reserves, or whether its row is closed to it, re-read under the row lock.
 */
const LOCKED_IDENTITY_COLUMNS = {
  sourceId: true,
  sourceDocumentId: true,
  ecli: true,
  sourceUrl: true,
  caseNumber: true,
  decisionDate: true,
  redactedAt: true,
  // A stored input names the raw payload its row held when it was queued.
  sourceRawS3Key: true,
  contentHash: true,
  fallbackContentHash: true,
  fallbackIdentityKey: true,
  fallbackCohortKey: true,
  fallbackPublicationHash: true,
  fallbackDocumentHash: true,
} as const;

/**
 * Every field the locked re-read returned holds what the first read saw. The
 * `Pick` keeps the re-read inside what the first read selects.
 */
const lockedRowMatchesRead = (
  locked: Pick<
    IdentityRow,
    keyof typeof LOCKED_IDENTITY_COLUMNS | "textWithdrawnToken"
  >,
  read: IdentityRow,
): boolean => holdsStoredValues(read, locked);

type SourceIdentityClaim = {
  decisionId: SafeId<"caseLawDecision">;
  sourceDocumentId: string;
};

/** The decisions `identities` are reserved for, each once. */
const claimedDecisionIdsOf = (
  claims: readonly SourceIdentityClaim[],
  identities: readonly string[],
) => [
  ...new Set(
    claims
      .filter(({ sourceDocumentId }) => identities.includes(sourceDocumentId))
      .map(({ decisionId }) => decisionId),
  ),
];

const verifyLockedStoredRowTx = async (
  tx: Transaction,
  {
    storedFence,
    sourceId,
    existing,
    observed,
    exactSourceIdentityCandidates,
  }: {
    storedFence: StoredInputFence;
    sourceId: SafeId<"caseLawSource">;
    existing: IdentityRow | undefined;
    observed: ObservedDecision["observed"];
    exactSourceIdentityCandidates: readonly string[];
  },
) => {
  if (
    existing === undefined ||
    !storedInputMatchesRow(storedFence, existing) ||
    existing.redactedAt !== null
  ) {
    return { type: "fence-refused" } as const;
  }
  const conflict = await checkStoredIdentityConflictTx(tx, {
    sourceId,
    decisionId: existing.id,
    sourceDocumentIds: exactSourceIdentityCandidates,
  });
  return conflict === null
    ? ({ type: "ok" } as const)
    : ({
        type: DECISION_IDENTITY_OUTCOME.IDENTITY_CONFLICT,
        conflict,
        sourceDocumentId: observed.sourceDocumentId ?? "",
      } as const);
};

const findRowForIdentityPassTx = async (
  tx: Transaction,
  options: ResolveDecisionIdentityOptions,
) => {
  if (options.storedFence !== undefined) {
    // A stored replay never resolves to another row than its own.
    const storedRow = await findIdentityRowTx(tx, {
      matchedBy: "id",
      id: options.storedFence.decisionId,
    });
    return {
      type: "found" as const,
      claimedDecisionId: options.storedFence.decisionId,
      existing: storedRow.type === "found" ? storedRow.row : undefined,
      ecliIdentity: { type: "not-applicable" as const },
    };
  }
  const claimsRead =
    options.sourceIdentityCandidates.length === 0
      ? { type: "complete" as const, rows: [] }
      : await readBounded(
          tx
            .select({
              decisionId: canonicalDecisionIdSql(
                caseLawDecisionSourceIdentities.decisionId,
              ),
              sourceDocumentId:
                caseLawDecisionSourceIdentities.sourceDocumentId,
            })
            .from(caseLawDecisionSourceIdentities)
            .where(
              and(
                eq(caseLawDecisionSourceIdentities.sourceId, options.sourceId),
                inArray(
                  caseLawDecisionSourceIdentities.sourceDocumentId,
                  options.sourceIdentityCandidates,
                ),
              ),
            ),
          MAX_SOURCE_IDENTITY_CANDIDATES,
        );
  if (claimsRead.type === "overflow") {
    return panic("Publisher identity claims exceed their candidate cap");
  }
  const claims = claimsRead.rows;
  const exactClaimedDecisionIds = claimedDecisionIdsOf(
    claims,
    options.exactSourceIdentityCandidates,
  );
  if (exactClaimedDecisionIds.length > 1) {
    panic("Publisher identities have conflicting decision owners");
  }
  const exactClaimedDecisionId = exactClaimedDecisionIds.at(0);
  const repairClaimedDecisionIds = claimedDecisionIdsOf(
    claims,
    options.repairSourceIdentityCandidates,
  );
  const repairClaimedDecisionId =
    repairClaimedDecisionIds.length === 1
      ? repairClaimedDecisionIds.at(0)
      : undefined;
  const found = await findExistingDecisionTx(tx, {
    exactSourceIdentityCandidates: options.exactSourceIdentityCandidates,
    legacyCaseNumbers: options.legacyCaseNumbers,
    observed: options.observed,
    storageIdentity: options.storageIdentity,
    repairSourceIdentityCandidates: options.repairSourceIdentityCandidates,
    sourceId: options.sourceId,
    statedEcliIdentity: options.statedEcliIdentity,
    exactClaimedDecisionId,
    repairClaimedDecisionId,
    storedDecisionId: options.storedDecisionId,
  });
  return found.type === EXISTING_ROW_CHANGED
    ? found
    : { ...found, type: "found" as const };
};

/**
 * Build the source-identity reservation insert. Normal crawls use
 * `ON CONFLICT DO NOTHING` so existing reservations are never locked or
 * dirtied; stored replays with `abandonedTakeoverCandidates` use a guarded
 * `ON CONFLICT DO UPDATE` that only takes over reservations whose canonical
 * decision no longer exists.
 */
export const sourceIdentityReservationQuery = (
  tx: Transaction,
  {
    sourceId,
    decisionId,
    identities,
    abandonedTakeoverCandidates,
  }: {
    sourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    identities: readonly string[];
    abandonedTakeoverCandidates?: readonly string[] | undefined;
  },
) => {
  const uniqueIdentities = [...new Set(identities)];
  // audit: skip — background publisher-identity ownership; public data
  const baseInsert = tx.insert(caseLawDecisionSourceIdentities).values(
    uniqueIdentities.map((sourceDocumentId) => ({
      sourceId,
      sourceDocumentId,
      decisionId,
    })),
  );
  if (
    abandonedTakeoverCandidates !== undefined &&
    abandonedTakeoverCandidates.length > 0
  ) {
    const takeover = replayWrite(caseLawDecisionSourceIdentities, {
      decisionId,
    });
    return baseInsert.onConflictDoUpdate({
      target: [
        caseLawDecisionSourceIdentities.sourceId,
        caseLawDecisionSourceIdentities.sourceDocumentId,
      ],
      set: takeover.set,
      setWhere:
        and(
          takeover.setWhere,
          inArray(
            caseLawDecisionSourceIdentities.sourceDocumentId,
            abandonedTakeoverCandidates,
          ),
          not(
            exists(
              tx
                .select({ id: caseLawDecisions.id })
                .from(caseLawDecisions)
                .where(
                  eq(
                    caseLawDecisions.id,
                    canonicalDecisionIdSql(
                      caseLawDecisionSourceIdentities.decisionId,
                    ),
                  ),
                ),
            ),
          ),
        ) ?? panic("Abandoned reservation predicate must be non-empty"),
    });
  }
  return baseInsert.onConflictDoNothing();
};

const reserveResolvedSourceIdentitiesTx = async (
  tx: Transaction,
  {
    sourceId,
    decisionId,
    existing,
    storedDecisionId,
    incomingSupersedesExisting,
    exactSourceIdentityCandidates,
    repairSourceIdentityCandidates,
    ecliIdentity,
  }: {
    sourceId: SafeId<"caseLawSource">;
    decisionId: SafeId<"caseLawDecision">;
    existing: IdentityRow | undefined;
    storedDecisionId: SafeId<"caseLawDecision"> | undefined;
    incomingSupersedesExisting: boolean;
    exactSourceIdentityCandidates: readonly string[];
    repairSourceIdentityCandidates: readonly string[];
    ecliIdentity: EcliIdentityMatch;
  },
) => {
  const existingIdentity = existing?.sourceDocumentId ?? undefined;
  const identitiesToReserve = [...exactSourceIdentityCandidates];
  if (
    existingIdentity !== undefined &&
    incomingSupersedesExisting &&
    repairSourceIdentityCandidates.includes(existingIdentity)
  ) {
    // Adoption proves this digest's owner; retain it for inverse fallback replay.
    identitiesToReserve.push(existingIdentity);
  }
  switch (ecliIdentity.type) {
    case "adopted":
      identitiesToReserve.push(ecliIdentity.previousSourceDocumentId);
      logger.info(DECISION_REKEYED_BY_ECLI, {
        sourceId,
        decisionId,
        previousSourceDocumentId: ecliIdentity.previousSourceDocumentId,
        sourceDocumentId: ecliIdentity.sourceDocumentId,
      });
      break;
    case "ambiguous":
      logger.warn(DECISION_ECLI_IDENTITY_AMBIGUOUS, {
        sourceId,
        sourceDocumentId: ecliIdentity.sourceDocumentId,
      });
      break;
    case "not-applicable":
    case "unmatched":
      break;
    default:
      ecliIdentity satisfies never;
      panic(`Unhandled ECLI identity match: ${String(ecliIdentity)}`);
  }
  const storedRowGone =
    storedDecisionId !== undefined && existing === undefined;
  if (identitiesToReserve.length > 0 && !storedRowGone) {
    await sourceIdentityReservationQuery(tx, {
      sourceId,
      decisionId,
      identities: identitiesToReserve,
      ...(storedDecisionId === undefined
        ? {}
        : { abandonedTakeoverCandidates: exactSourceIdentityCandidates }),
    });
  }
};

const bindCanonicalSourceDocumentIdTx = async (
  tx: Transaction,
  {
    sourceId,
    existing,
    persistedSourceDocumentId,
  }: {
    sourceId: SafeId<"caseLawSource">;
    existing: IdentityRow;
    persistedSourceDocumentId: string | undefined;
  },
) => {
  const binding = replayWrite(caseLawDecisions, {
    sourceDocumentId: persistedSourceDocumentId,
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  // audit: skip — background identity repair for public case-law data
  await tx
    .update(caseLawDecisions)
    .set(binding.set)
    .where(
      and(
        binding.setWhere,
        eq(caseLawDecisions.id, existing.id),
        eq(caseLawDecisions.sourceId, sourceId),
      ),
    );
};

// A publisher binding commits before payload preparation. Check the locked
// host here as well as at refresh, before reserving even an alias.
const checkAttachedRulingTx = async (
  tx: Transaction,
  existing: RowClosure,
  options: ResolveDecisionIdentityOptions,
) => {
  const { id } = existing;
  const {
    exactSourceIdentityCandidates,
    printedCaseNumber,
    storedFence,
    sourceId,
    dateContext,
    endsWithdrawal,
  } = options;
  // A row closed to this input has no write to protect it from: what closed
  // it settles the input, which must not be kept as a conflict.
  if (
    exactSourceIdentityCandidates.length === 0 ||
    rowClosedToInput(
      existing,
      dateContext?.provenance ?? { type: "observation" },
      endsWithdrawal,
    )
  ) {
    return "ordinary" as const;
  }
  const binding = await attachmentBindingTx(
    tx,
    eq(caseLawDecisions.id, id),
    options.observed.sourceDocumentId,
  );
  if (!binding) {
    return "ordinary" as const;
  }
  const stored = await replacedDecisionState(tx, id);
  if (!stored) {
    return panic("Locked decision disappeared during identity resolution");
  }
  const observation = dateContext
    ? applySourceDatePolicy({
        ...dateContext,
        storedDate: stored.decisionDate,
        observation: options,
      })
    : options;
  return await checkRulingWriteTx(tx, {
    id,
    binding,
    stored,
    incoming: observation.observed,
    check: options.hostCheck && { ...options.hostCheck, observation },
    sourceId,
    printedCaseNumber,
    decisionDate: observation.persistedDecisionDate,
    replayCaseNumber: storedFence?.replayCaseNumber,
  });
};

/**
 * Decide which decision this observation writes, and reserve its publisher
 * identities for it, in one transaction.
 *
 * Lock exact and repair-only identities before slow raw/corpus work. Exact
 * publisher aliases are reserved below. A heuristic repair alias may adopt
 * an existing owner, but is never claimed when absent: otherwise two normal
 * identified rows with the same degraded fingerprint could collapse.
 *
 * A decision another source owns is answered as `FOREIGN_OWNER` before
 * anything is bound or reserved: an observation never writes it.
 *
 * A row removed or changed after the read that matched it is answered as
 * `EXISTING_ROW_CHANGED`; `resolveDecisionIdentityTx` then resolves again.
 */
const resolveDecisionIdentityOnceTx = async (
  tx: Transaction,
  options: ResolveDecisionIdentityOptions,
) => {
  const {
    observed,
    exactSourceIdentityCandidates,
    repairSourceIdentityCandidates,
    sourceIdentityCandidates,
    sourceId,
    proposedDecisionId,
    storedDecisionId,
    storedFence,
  } = options;
  await lockSourceIdentitiesTx(tx, sourceId, sourceIdentityCandidates);

  const found = await findRowForIdentityPassTx(tx, options);
  if (found.type === EXISTING_ROW_CHANGED) {
    return found;
  }
  const { claimedDecisionId, existing, ecliIdentity } = found;
  const foreignOwned = foreignOwnedDecision(existing, sourceId);
  if (foreignOwned !== null) {
    // A republication link can point this source's publisher identity at a
    // decision another source owns. Nothing is bound or reserved for it
    // here: the identity stays as the link left it.
    return { type: DECISION_IDENTITY_OUTCOME.FOREIGN_OWNER, ...foreignOwned };
  }
  // Only an observation that reached a row stored under another document can
  // be a retired twin's, so the usual replay asks nothing more.
  if (
    storedFence === undefined &&
    existing !== undefined &&
    observed.sourceDocumentId !== undefined &&
    existing.sourceDocumentId !== observed.sourceDocumentId &&
    (await isRetiredTwinTx(tx, {
      sourceId,
      sourceDocumentIds: exactSourceIdentityCandidates,
      holder: existing,
    }))
  ) {
    return {
      type: DECISION_IDENTITY_OUTCOME.ABSORBED,
      decisionId: existing.id,
    };
  }
  // The row was read without a lock. Lock it, and resolve again if a removal
  // deleted it or another writer re-keyed, redacted or withdrew it since the
  // read: what is bound and reserved below is decided from the row as locked.
  if (existing !== undefined) {
    await lockCaseLawDecisionRows({ tx, decisionIds: [existing.id] });
    const locked = await tx.query.caseLawDecisions.findFirst({
      where: { id: { eq: existing.id } },
      columns: LOCKED_IDENTITY_COLUMNS,
      extras: { textWithdrawnToken: IDENTITY_EXTRAS.textWithdrawnToken },
    });
    if (locked === undefined || !lockedRowMatchesRead(locked, existing)) {
      return { type: EXISTING_ROW_CHANGED } as const;
    }
  }
  if (storedFence !== undefined) {
    const verified = await verifyLockedStoredRowTx(tx, {
      storedFence,
      sourceId,
      existing,
      observed,
      exactSourceIdentityCandidates,
    });
    if (verified.type === "fence-refused") {
      // Nothing bound and no claim written; `rowRefusesInput` settles it.
      return {
        type: DECISION_IDENTITY_OUTCOME.RESOLVED,
        existing,
        decisionId: existing?.id ?? storedFence.decisionId,
        persistedSourceDocumentId: existing?.sourceDocumentId ?? undefined,
        composition: null,
        ruling: "ordinary" as const,
        ecliIdentity: { type: "not-applicable" as const },
      };
    }
    if (verified.type === DECISION_IDENTITY_OUTCOME.IDENTITY_CONFLICT) {
      return verified;
    }
  }
  const decisionId = claimedDecisionId ?? existing?.id ?? proposedDecisionId;
  const { incomingSupersedesExisting, persistedSourceDocumentId } =
    persistedSourceDocumentIdOf({
      observed,
      existing,
      adoptedByEcli: ecliIdentity.type === "adopted",
    });

  // A protected re-read owns no publisher identities. Even a failed attempt
  // must leave the canonical id and its reservations untouched.
  const protectedReplacement = storedFence?.replacement;
  const ruling =
    existing && protectedReplacement === undefined
      ? await checkAttachedRulingTx(tx, existing, options)
      : "ordinary";
  if (ruling === "conflict") {
    return {
      type: DECISION_IDENTITY_OUTCOME.HELD_CONFLICT,
      decisionId,
    } as const;
  }
  if (protectedReplacement === undefined) {
    if (
      existing &&
      incomingSupersedesExisting &&
      existing.sourceDocumentId !== persistedSourceDocumentId
    ) {
      // Bind a newly learned canonical identity before any partial or
      // tombstone fast return. An inverse fallback observation never replaces
      // a previously bound canonical ID; the registry resolves it instead.
      await bindCanonicalSourceDocumentIdTx(tx, {
        sourceId,
        existing,
        persistedSourceDocumentId,
      });
    }

    await reserveResolvedSourceIdentitiesTx(tx, {
      sourceId,
      decisionId,
      existing,
      storedDecisionId,
      incomingSupersedesExisting,
      exactSourceIdentityCandidates,
      repairSourceIdentityCandidates,
      ecliIdentity,
    });
  }

  // The supplements this judgment's document takes in: none for nearly
  // every decision, which the docket index answers without a row. Read in
  // this transaction rather than a later one of its own; the row write
  // checks it again under the docket lock.
  const composition = await planSupplementComposition(tx, {
    sourceId,
    decisionId,
    observation: observed,
  });

  return {
    type: DECISION_IDENTITY_OUTCOME.RESOLVED,
    existing,
    decisionId,
    persistedSourceDocumentId,
    composition,
    ruling,
    ecliIdentity,
  };
};

/** What identity resolution decided for a stored-raw replay. */
export type StoredDecisionIdentityResolution = Exclude<
  Awaited<ReturnType<typeof resolveDecisionIdentityOnceTx>>,
  { type: typeof EXISTING_ROW_CHANGED }
>;

/** What identity resolution decided for a non-stored observation or recovery. */
type DecisionIdentityResolution = Exclude<
  StoredDecisionIdentityResolution,
  { type: typeof DECISION_IDENTITY_OUTCOME.IDENTITY_CONFLICT }
>;

const MAX_RESOLUTION_PASSES = 8;

const resolveDecisionIdentityFromPassTx = async (
  tx: Transaction,
  options: ResolveDecisionIdentityOptions,
  pass: number,
): Promise<StoredDecisionIdentityResolution> => {
  const resolution = await resolveDecisionIdentityOnceTx(tx, options);
  if (resolution.type !== EXISTING_ROW_CHANGED) {
    return resolution;
  }
  if (pass >= MAX_RESOLUTION_PASSES) {
    return panic("Decision rows kept changing while identity resolved them");
  }
  return await resolveDecisionIdentityFromPassTx(tx, options, pass + 1);
};

/**
 * Decide which decision this observation writes and reserve its publisher
 * identities for it (see `resolveDecisionIdentityOnceTx`). A row removed or
 * changed after it was read is resolved again, as an observation that arrived
 * after that write. The pass that locked a row reads it under its own lock,
 * so each further pass needs another write in between; past
 * `MAX_RESOLUTION_PASSES` the attempt fails and is retried as a whole.
 */
export const resolveDecisionIdentityTx = async (
  tx: Transaction,
  options: Omit<ResolveDecisionIdentityOptions, "storedFence">,
): Promise<DecisionIdentityResolution> => {
  const resolved = await resolveDecisionIdentityFromPassTx(tx, options, 1);
  if (resolved.type === DECISION_IDENTITY_OUTCOME.IDENTITY_CONFLICT) {
    return panic(
      "Stored identity conflict is impossible without a stored input fence",
    );
  }
  return resolved;
};

type ResolveStoredDecisionIdentityOptions = Omit<
  ResolveDecisionIdentityOptions,
  "storedDecisionId" | "storedFence"
> & {
  storedFence: StoredInputFence;
};

/**
 * Resolve identity for a stored-raw replay inside the same retry loop and
 * row lock as `resolveDecisionIdentityOnceTx`, without a second lock call or
 * pre-pass unlocked read.
 */
export const resolveStoredDecisionIdentityTx = async (
  tx: Transaction,
  options: ResolveStoredDecisionIdentityOptions,
): Promise<StoredDecisionIdentityResolution> =>
  await resolveDecisionIdentityFromPassTx(
    tx,
    { ...options, storedDecisionId: options.storedFence.decisionId },
    1,
  );

/**
 * The publisher document id a write stores for a decision: the observed one
 * when it supersedes the row's own, otherwise the row's own.
 */
export const persistedSourceDocumentIdOf = ({
  observed,
  existing,
  adoptedByEcli,
}: {
  observed: Pick<
    IngestionResult,
    | "sourceDocumentId"
    | "sourceDocumentIdAliases"
    | "sourceDocumentIdRepairAliases"
  >;
  existing: { sourceDocumentId: string | null } | undefined;
  adoptedByEcli: boolean;
}) => {
  const existingIdentity = existing?.sourceDocumentId ?? undefined;
  const incomingSupersedesExisting =
    observed.sourceDocumentId !== undefined &&
    (adoptedByEcli ||
      existing?.sourceDocumentId === null ||
      existing?.sourceDocumentId === observed.sourceDocumentId ||
      (existingIdentity !== undefined &&
        (observed.sourceDocumentIdAliases?.includes(existingIdentity) ===
          true ||
          observed.sourceDocumentIdRepairAliases?.includes(existingIdentity) ===
            true)));
  return {
    incomingSupersedesExisting,
    persistedSourceDocumentId: incomingSupersedesExisting
      ? observed.sourceDocumentId
      : (existingIdentity ?? observed.sourceDocumentId),
  };
};

/** Which decision an observation writes, as identity resolution decided. */
export type DecisionIdentity = Extract<
  DecisionIdentityResolution,
  { type: typeof DECISION_IDENTITY_OUTCOME.RESOLVED }
>;

/** The stored row identity resolution matched, as it read it. */
export type ExistingDecision = NonNullable<DecisionIdentity["existing"]>;

/** Release only provisional claims with no physical or approved canonical owner. */
export const clearUnbackedSourceIdentitiesTx = async (
  tx: Transaction,
  {
    sourceId,
    sourceDocumentIds,
  }: {
    sourceId: SafeId<"caseLawSource">;
    sourceDocumentIds: readonly string[];
  },
): Promise<void> => {
  if (sourceDocumentIds.length === 0) {
    return;
  }
  // audit: skip — provisional publisher-identity reconciliation; public data
  await tx.delete(caseLawDecisionSourceIdentities).where(
    and(
      eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
      inArray(caseLawDecisionSourceIdentities.sourceDocumentId, [
        ...sourceDocumentIds,
      ]),
      sql`NOT EXISTS (SELECT 1 FROM ${caseLawDecisions}
      WHERE ${caseLawDecisions.id} = ${canonicalDecisionIdSql(caseLawDecisionSourceIdentities.decisionId)}
        OR ${caseLawDecisions.id} = ${caseLawDecisionSourceIdentities.decisionId}
        OR (${caseLawDecisions.sourceId} = ${caseLawDecisionSourceIdentities.sourceId}
          AND ${caseLawDecisions.sourceDocumentId} = ${caseLawDecisionSourceIdentities.sourceDocumentId}))`,
      sql`NOT EXISTS (SELECT 1 FROM ${caseLawDecisionAliases}
        WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${caseLawDecisionSourceIdentities.decisionId})`,
    ),
  );
};
