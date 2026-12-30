import { panic } from "better-result";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import {
  CITATION_SCOPE_METADATA_KEY,
  preserveCitationScopeEnvelope,
} from "@stll/case-law-parsers/citation-scopes";
import {
  CitationDocument,
  isDocumentAstInAnyBlockOrder,
} from "@stll/legal-ast/document-ast";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { citationExtractionVersionOf } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { writeDecisionCitations } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import {
  payloadChangedSql,
  storedRowDiffers,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { publisherDetailsMatch } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { DecisionWritePlan } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import { sweepLostRawWriteTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-raw";
import { writeDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import {
  reconcileStableProjection,
  recordParsedGenerationTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import { sourceDatePolicyNeedsWrite } from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import {
  observationStillOwns,
  storedObservationPrecedes,
} from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { keptCorpusCopyRefusedTx } from "@/api/handlers/case-law/ingestion/pipeline/stored-corpus-copy";
import {
  DECISION_ROW_WRITE_STATUS,
  withdrawalEndFor,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type {
  DecisionInputProvenance,
  DecisionRowWriteStatus,
  WithdrawalEnd,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import { shouldSkipRefresh } from "@/api/handlers/case-law/ingestion/refresh-policy";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { writeDecisionAnchorRedirectsTx } from "@/api/lib/case-law/decision-anchor-redirects";
import {
  DECISION_IDENTIFIER_CLAIM,
  type DecisionIdentifierClaim,
} from "@/api/lib/case-law/decision-identifier-claims";
import type { CountedInputsWrite } from "@/api/lib/case-law/decision-resolution-write";
import { preserveStoredTextAfterParseFailure } from "@/api/lib/case-law/decision-text";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { decisionFallbackState } from "@/api/lib/case-law/fallback-decision-identity";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { keepsRulingIdentity } from "@/api/lib/case-law/ruling-identity-match";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import {
  lockCaseLawDecisionRowsForRemoval,
  lockCaseLawDecisionSnapshot,
} from "@/api/lib/db/aggregate-lock";
import { timestampMatchesCasToken } from "@/api/lib/db/timestamp-cas";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  metadataMarkedListingOnly,
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
  storedObservationIsListingOnly,
} from "@/api/lib/legal-search/partial-observation-sql";
import { withdrawalHeldBySql } from "@/api/lib/legal-search/withdrawal-hold-store";
import { sortDeep } from "@/api/lib/sort-deep";

type IdentifierType = DecisionWritePlan["identifierRows"][number]["type"];

/** Decision state locked immediately before this transaction overwrites it. */
const replacedDecisionState = async (
  tx: CitationGraphTransaction<Transaction>,
  id: SafeId<"caseLawDecision">,
): Promise<{
  citationKey: string | null;
  country: string;
  court: string;
  courtId: string | null;
  caseNumber: string;
  docketFamilyKey: string | null;
  language: string;
  decisionDate: string | null;
  holdsDocument: boolean;
  metadata: Record<string, unknown> | null;
  textWithdrawnAt: Date | null;
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  identifiers: {
    type: IdentifierType;
    normalizedValue: string;
    value: string;
    declaredAt: Date | null;
    independentClaims: DecisionIdentifierClaim[];
  }[];
} | null> => {
  const rows = await lockCaseLawDecisionSnapshot({
    tx,
    decisions: caseLawDecisions,
    decisionId: id,
    holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
  });
  const row = rows.at(0);
  if (!row) {
    return null;
  }
  const identifiers = await tx
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      value: caseLawDecisionIdentifiers.value,
      declaredAt: caseLawDecisionIdentifiers.declaredAt,
      independentClaims: caseLawDecisionIdentifiers.independentClaims,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, id));
  return { ...row, identifiers };
};

/** Called with the graph and the replaced decision locked. Aliases are one hop. */
export const conflictsWithAttachmentTx = async (
  tx: Transaction,
  { result, persistedDecisionDate }: DecisionRowWrite,
  {
    replacedState,
    where,
  }: Pick<
    Awaited<ReturnType<typeof describeRowUpdateTx>>,
    "replacedState" | "where"
  >,
) => {
  if (
    replacedState === null ||
    keepsRulingIdentity({
      stored: replacedState,
      incoming: result,
      decisionDate: persistedDecisionDate,
    })
  ) {
    return false;
  }
  const d = caseLawDecisions;
  const a = caseLawHeldDecisionAttachments;
  const aliases = caseLawDecisionAliases;
  const [binding] = await tx
    .select({
      bound: sql<boolean>`EXISTS (
        SELECT 1 FROM ${a} WHERE ${a.hostDecisionId} = ${d.id}
        UNION ALL
        SELECT 1 FROM ${aliases}
          JOIN ${a} ON ${a.hostDecisionId} = ${aliases.retiredDecisionId}
          WHERE ${aliases.canonicalDecisionId} = ${d.id}
        UNION ALL
        SELECT 1 FROM ${a}
          WHERE ${a.sourceId} = ${d.sourceId}
            AND ${a.sourceDocumentId} = ${d.sourceDocumentId}
            AND ${a.hostDecisionId} IS NOT NULL
      )`,
    })
    .from(d)
    .where(where);
  // A stale write still belongs to lostRowWriteStatus.
  return binding?.bound === true;
};

/**
 * Lock the row with its neighbours before a refresh that may change what the
 * citation statistics count it by, and answer which refresh it is, as the
 * resolution write takes it. Every writer of these columns holds the
 * citation graph, so a plain read of them stands until the refresh writes.
 * It may lock for a refresh that changes none of them, never the reverse:
 * whether a row without the listing-only marker is given it is settled in the
 * update itself, so such a write counts as changing.
 */
export const lockRefreshedStatisticsTx = async (
  tx: CitationGraphTransaction<Transaction>,
  {
    persistedDecisionDate,
    result,
    shape: { preservesExistingDetail, storesUnpublishedWithoutDocument },
    plan: { preparedMetadata },
  }: DecisionRowWrite,
  id: SafeId<"caseLawDecision">,
): Promise<CountedInputsWrite> => {
  const stored = (
    await tx
      .select({
        country: caseLawDecisions.country,
        decisionDate: caseLawDecisions.decisionDate,
        isListingOnly: sql<boolean>`${storedObservationIsListingOnly(caseLawDecisions.metadata)} IS TRUE`,
        writesListingOnly: sql<boolean>`jsonb_extract_path_text(${JSON.stringify(preparedMetadata)}::text::jsonb, ${PARTIAL_OBSERVATION_KEY}::text, ${PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY}::text) IS NOT DISTINCT FROM 'true'`,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
      .limit(1)
  ).at(0);
  if (
    stored !== undefined &&
    ((storesUnpublishedWithoutDocument && !stored.isListingOnly) ||
      (!preservesExistingDetail &&
        (stored.writesListingOnly !== stored.isListingOnly ||
          stored.country !== result.country ||
          stored.decisionDate !== (persistedDecisionDate ?? null))))
  ) {
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [id] });
    return "may-change";
  }
  return "kept";
};

const datePolicyBasisMoved = (
  basis: DecisionRowWrite["datePolicyBasis"],
  state: Awaited<ReturnType<typeof replacedDecisionState>>,
) =>
  basis !== undefined &&
  (state === null || state.decisionDate !== basis.storedDate);

/**
 * The stored identifier rows an observation answers for: the observed ones,
 * and a declared alias only where this observation derives it too. A declared
 * alias it does not derive is kept by the write and is no change of it.
 */
export const observedIdentifiers = <
  T extends {
    type: string;
    normalizedValue: string;
    declaredAt: Date | null;
    independentClaims: DecisionIdentifierClaim[];
  },
>(
  stored: readonly T[],
  incoming: DecisionWritePlan["identifierRows"],
): T[] => {
  const derived = new Set(
    incoming.map(
      (identifier) => `${identifier.type}\u0000${identifier.normalizedValue}`,
    ),
  );
  return stored.filter(
    (identifier) =>
      identifier.independentClaims.includes(DECISION_IDENTIFIER_CLAIM.HOST) ||
      (identifier.declaredAt === null &&
        identifier.independentClaims.includes(
          DECISION_IDENTIFIER_CLAIM.UNVERIFIED,
        )) ||
      derived.has(`${identifier.type}\u0000${identifier.normalizedValue}`),
  );
};

type ReplacedDecisionState = NonNullable<
  Awaited<ReturnType<typeof replacedDecisionState>>
>;

/**
 * The stored copies this write has to give up (`giveUpWithdrawnCorpusCopyTx`):
 * those of a withdrawn row whose pointers it moves. Only the row says what a
 * withdrawal that has not emptied it yet still has to remove. An owner's end
 * that stores the same text again may put it at the same standalone
 * addresses: the cleanup leaves what the row or an upload names by then.
 */
const withdrawnCopyGivenUp = (
  replaced: ReplacedDecisionState | null,
  writtenPayload: Partial<DecisionWritePlan["payloadColumns"]>,
): (string | null)[] => {
  if (replaced === null || !("textS3Key" in writtenPayload)) {
    return [];
  }
  return replaced.textWithdrawnAt === null
    ? []
    : [replaced.textS3Key, replaced.normalizedS3Key, replaced.astS3Key];
};

type LockedCitationScopeStateOptions = {
  incomingCarriesDocument: boolean;
  pendingMirrorPayload: DecisionWritePlan["pendingMirrorPayload"];
  preparedMetadata: DecisionWritePlan["preparedMetadata"];
  replacedState: Pick<
    ReplacedDecisionState,
    "holdsDocument" | "metadata"
  > | null;
  reusedCitationScopeEnvelope: DecisionWritePlan["reusedCitationScopeEnvelope"];
};

const lockedCitationScopeState = ({
  incomingCarriesDocument,
  pendingMirrorPayload,
  preparedMetadata,
  replacedState,
  reusedCitationScopeEnvelope,
}: LockedCitationScopeStateOptions) => {
  const preservesDocument =
    !incomingCarriesDocument && replacedState?.holdsDocument === true;
  return {
    stale:
      preservesDocument &&
      JSON.stringify(
        sortDeep(replacedState.metadata?.[CITATION_SCOPE_METADATA_KEY] ?? null),
      ) !== JSON.stringify(sortDeep(reusedCitationScopeEnvelope ?? null)),
    metadata:
      preservesDocument && pendingMirrorPayload?.astStatus !== "text-only"
        ? preserveCitationScopeEnvelope(
            preparedMetadata,
            replacedState.metadata,
          )
        : preparedMetadata,
  };
};

/**
 * Whether the identifier rows this write replaces differ from the ones it
 * writes, stated values included: the search document is built from them.
 */
export const identifiersRewritten = (
  { identifierRows }: Pick<DecisionWritePlan, "identifierRows">,
  previous: {
    identifiers: {
      type: string;
      normalizedValue: string;
      value: string;
      declaredAt: Date | null;
      independentClaims: DecisionIdentifierClaim[];
    }[];
  } | null,
): boolean => {
  if (previous === null) {
    return false;
  }
  const stored = observedIdentifiers(previous.identifiers, identifierRows);
  const key = (identifier: {
    type: string;
    normalizedValue: string;
    value: string;
  }) =>
    `${identifier.type}\u0000${identifier.normalizedValue}\u0000${identifier.value}`;
  const incoming = new Set(identifierRows.map(key));
  return (
    stored.length !== incoming.size ||
    stored.some((identifier) => !incoming.has(key(identifier)))
  );
};

type WinnerPublisherInput = Parameters<
  typeof publisherDetailsMatch
>[0]["existing"] &
  Pick<
    ExistingDecision,
    | "metadata"
    | "sourceHash"
    | "sourceHashVersion"
    | "sourceRawContentType"
    | "sourceRawS3Key"
  >;

const publisherInputChanged = (
  {
    result,
    rawArtifact,
    sourceFingerprintVersion,
    datePolicyBasis,
  }: DecisionRowWrite,
  winner: WinnerPublisherInput,
): boolean => {
  const shape = classifyObservation({ result, existing: winner });
  return (
    !publisherDetailsMatch({ existing: winner, result, shape }) ||
    sourceDatePolicyNeedsWrite({
      metadataKeys: datePolicyBasis?.metadataKeys,
      incomingMetadata: result.metadata,
      storedMetadata: winner.metadata,
    }) ||
    (rawArtifact.sourceRawS3Key !== null &&
      rawArtifact.sourceRawS3Key !== winner.sourceRawS3Key) ||
    !shouldSkipRefresh({
      existingMetadata: winner.metadata,
      existingSourceRawContentType: winner.sourceRawContentType,
      existingSourceHash:
        winner.sourceHashVersion === sourceFingerprintVersion
          ? winner.sourceHash
          : null,
      incomingMetadata: result.metadata,
      incomingRawHash: result.rawHash,
      incomingSourceRawContentType: result.sourceRawContentType ?? "text/plain",
      incomingUsesSourceRawBytes: result.sourceRawBytes !== undefined,
    })
  );
};

/**
 * The parser a write records may not be older than the one that read the
 * row; a row no parser version was recorded for takes any. The SQL fence and
 * the status that explains a turned-away write read the same rule.
 */
const parserVersionFence = (incoming: number): SQL =>
  or(
    isNull(caseLawDecisions.parserVersion),
    lte(caseLawDecisions.parserVersion, incoming),
  ) ?? panic("A two-branch disjunction is never empty");

/**
 * The parser version a write is fenced on, or null when it is not fenced: a
 * stored replay re-reads the row's own raw and is always fenced; a live
 * write is fenced when it records which parser read it. A partial
 * observation records none, and a result that states no version keeps the
 * row's, so neither can lower it.
 */
const fencedParserVersion = ({
  shape: { preservesExistingDetail },
  inputProvenance,
  result: { parserVersion },
}: DecisionRowWrite): number | null => {
  if (inputProvenance.type === "stored") {
    return parserVersion ?? 0;
  }
  return preservesExistingDetail || parserVersion === undefined
    ? null
    : parserVersion;
};

// The status of a write that another writer's row state turned away. The
// payload fence is this observation's only when it still owns the row.
export const lostRowWriteStatus = async (
  tx: CitationGraphTransaction<Transaction>,
  write: DecisionRowWrite,
  id: SafeId<"caseLawDecision">,
  { payloadFenced }: { payloadFenced: boolean },
): Promise<DecisionRowWriteStatus> => {
  const { inputProvenance, observationOrder, rawWrites, sourceId } = write;
  const winner = await tx.query.caseLawDecisions.findFirst({
    where: { id: { eq: id } },
    columns: {
      caseNumber: true,
      caseNumberType: true,
      contentHash: true,
      corpusMirrorStatus: true,
      ecli: true,
      metadata: true,
      sheetNumber: true,
      redactedAt: true,
      sourceId: true,
      sourceHash: true,
      sourceHashVersion: true,
      sourceObservationOrder: true,
      sourceRawContentType: true,
      sourceRawS3Key: true,
      sharedTextRuleEpoch: true,
      parserVersion: true,
    },
    extras: {
      hasStoredDocument: rowHoldsDocumentFor,
      loadable: loadableDecisionSql,
    },
  });
  if (winner !== undefined && winner.sourceId !== sourceId) {
    // The update's source predicate turned it away: neither this
    // observation's order nor the row's state says anything about a
    // decision another source owns.
    return DECISION_ROW_WRITE_STATUS.FOREIGN_OWNER;
  }
  if (winner?.redactedAt) {
    await sweepLostRawWriteTx(tx, { rawWrites, id, sourceId });
    return DECISION_ROW_WRITE_STATUS.WINNER_REDACTED;
  }
  if (winner?.loadable === false && inputProvenance.type === "observation") {
    // As for an absorbed identity, only the canonical document's own
    // listing can refresh it. The retired mirror has no work to resume.
    await sweepLostRawWriteTx(tx, { rawWrites, id, sourceId });
    return DECISION_ROW_WRITE_STATUS.WINNER_SETTLED;
  }
  const publisherRefresh =
    inputProvenance.type === "observation" ||
    (inputProvenance.type === "recovery" &&
      inputProvenance.fence.scope === "formex");
  const winnerEpoch =
    winner?.sharedTextRuleEpoch ?? SHARED_TEXT_RULE_BASELINE_EPOCH;
  if (winner !== undefined && observationStillOwns(winner, observationOrder)) {
    if (
      winnerEpoch > SHARED_TEXT_RULE_CURRENT_EPOCH &&
      publisherRefresh &&
      publisherInputChanged(write, winner)
    ) {
      return DECISION_ROW_WRITE_STATUS.NEWER_RULE_EPOCH;
    }
    // The same for the source's parser: an observation the pipeline would
    // write (changed bytes, or the same bytes carrying detail the row lacks)
    // and a row whose mirror is pending wait for a worker whose parser is at
    // least the one that read the row; an unchanged one leaves the row as
    // that parser stored it. A stored replay keeps its own answer: the row
    // moved, so it is selected again.
    const fenced = fencedParserVersion(write);
    const observedByOlderParser =
      inputProvenance.type !== "stored" &&
      fenced !== null &&
      winner.parserVersion !== null &&
      winner.parserVersion > fenced;
    if (
      observedByOlderParser &&
      publisherRefresh &&
      (publisherInputChanged(write, winner) ||
        winner.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING)
    ) {
      return DECISION_ROW_WRITE_STATUS.NEWER_PARSER_VERSION;
    }
    if (
      payloadFenced &&
      !observedByOlderParser &&
      winnerEpoch <= SHARED_TEXT_RULE_CURRENT_EPOCH
    ) {
      return DECISION_ROW_WRITE_STATUS.STALE_PAYLOAD;
    }
  }
  return winner?.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
    ? DECISION_ROW_WRITE_STATUS.WINNER_PENDING
    : DECISION_ROW_WRITE_STATUS.WINNER_SETTLED;
};

/**
 * The refresh's update of the row: its description, metadata, raw pointer
 * and (unless guarded) payload, fenced on this observation still owning the
 * row. Reads the state it replaces, under a row lock; the caller runs it.
 */
type PlannedPayloadFenceOptions = {
  existing: ExistingDecision;
  replacesDocumentWithRedirects: boolean;
  storedPayloadUnchanged: boolean;
  withdrawalEnd: WithdrawalEnd;
};

/**
 * The payload this write planned against must still be the row's. A write
 * that keeps the stored payload, or ends a withdrawal after asking what is
 * left of it, compares its pointers; one that records
 * anchor redirects compares the document they were planned from, so a write
 * that replaced it in between makes this one plan again rather than leave
 * that document's anchors unrecorded.
 */
const plannedPayloadFence = ({
  existing,
  replacesDocumentWithRedirects,
  storedPayloadUnchanged,
  withdrawalEnd,
}: PlannedPayloadFenceOptions): SQL | undefined => {
  if (storedPayloadUnchanged || withdrawalEnd.type === "own-mark") {
    return and(
      sql`${caseLawDecisions.contentHash} IS NOT DISTINCT FROM ${existing.contentHash}`,
      sql`${caseLawDecisions.textS3Key} IS NOT DISTINCT FROM ${existing.textS3Key}`,
      sql`${caseLawDecisions.normalizedS3Key} IS NOT DISTINCT FROM ${existing.normalizedS3Key}`,
      sql`${caseLawDecisions.astS3Key} IS NOT DISTINCT FROM ${existing.astS3Key}`,
    );
  }
  return replacesDocumentWithRedirects
    ? sql`${caseLawDecisions.contentHash} IS NOT DISTINCT FROM ${existing.contentHash}`
    : undefined;
};

/**
 * The row write's part in a withdrawal (`withdraw-document.ts`): the rows
 * this attempt may write. An attempt carrying its owner's end
 * (`OwnWithdrawalEnd`) writes one under no withdrawal or under exactly the
 * one that owner holds, its hold at that instant read in the same statement
 * (`withdrawalHeldBySql`). Otherwise a document read from the publisher writes
 * any row and a write built from stored bytes only one under no withdrawal,
 * including when the withdrawal came after the attempt read the row.
 */
const withdrawalGuard = (
  provenance: DecisionInputProvenance,
  end: WithdrawalEnd,
) => {
  switch (end.type) {
    case "own-mark":
      return or(
        isNull(caseLawDecisions.textWithdrawnAt),
        and(
          timestampMatchesCasToken(caseLawDecisions.textWithdrawnAt, end.since),
          withdrawalHeldBySql(caseLawDecisions, end.owner),
        ),
      );
    case "none":
      return provenance.type === "observation"
        ? undefined
        : isNull(caseLawDecisions.textWithdrawnAt);
    default:
      end satisfies never;
      return panic("Unhandled withdrawal end");
  }
};

/**
 * Only its owner's end, on a document the attempt writes, ends a withdrawal:
 * any other write onto a withdrawn row leaves it withdrawn.
 */
const withdrawalClear = (
  end: WithdrawalEnd,
  incomingCarriesDocument: boolean,
) =>
  incomingCarriesDocument && end.type === "own-mark"
    ? { textWithdrawnAt: null }
    : {};

/** What {@link describeDecisionRow} reads of a planned write. */
type DescribedDecisionWrite = Pick<
  DecisionRowWrite,
  | "persistedDecisionDate"
  | "persistedSourceDocumentId"
  | "result"
  | "storageIdentity"
> & {
  shape: Pick<
    DecisionRowWrite["shape"],
    | "incomingCarriesDocument"
    | "preservesExistingDetail"
    | "storesUnpublishedWithoutDocument"
  >;
  plan: Pick<
    DecisionWritePlan,
    | "docketColumns"
    | "languageGroupKey"
    | "pendingMirrorPayload"
    | "preparedMetadata"
    | "reusedCitationScopeEnvelope"
  >;
};

/**
 * The row a write describes: the columns it states and the metadata it
 * stores, compared against the stored row to decide whether the decision
 * changed, and the provenance it stamps beside them. The one owner of this projection: the write stores it, and replay
 * compares it with the stored row to say whether a write would change it.
 */
export const describeDecisionRow = ({
  write: {
    result,
    persistedSourceDocumentId,
    persistedDecisionDate,
    storageIdentity,
    shape: {
      incomingCarriesDocument,
      preservesExistingDetail,
      storesUnpublishedWithoutDocument,
    },
    plan: {
      docketColumns,
      languageGroupKey,
      pendingMirrorPayload,
      preparedMetadata,
      reusedCitationScopeEnvelope,
    },
  },
  existing,
  replacedState,
}: {
  write: DescribedDecisionWrite;
  existing: ExistingDecision;
  /** The row as it stands, or null when the write leaves its detail. */
  replacedState: Pick<
    ReplacedDecisionState,
    "holdsDocument" | "metadata"
  > | null;
}) => {
  const scopeState = lockedCitationScopeState({
    incomingCarriesDocument,
    pendingMirrorPayload,
    preparedMetadata,
    replacedState,
    reusedCitationScopeEnvelope,
  });

  // The row's stated identity and description, as this observation
  // reads them. Compared against the stored row, with the parser stamp, so
  // that `updated_at` moves only when one of them, the parser stamp or the
  // payload does.
  // The file key is derived, never stated: filling it on a row keyed before
  // it existed is not a change to what the decision says.
  const { docketFamilyKey, ...statedDocketColumns } = docketColumns;
  const columns = preservesExistingDetail
    ? {}
    : {
        ...statedDocketColumns,
        sourceDocumentId: persistedSourceDocumentId,
        ...decisionFallbackState({
          storage: storageIdentity,
          previous: existing,
          persistedSourceDocumentId,
        }).columns,
        ecli: result.ecli,
        court: result.court,
        courtId: result.courtId ?? null,
        country: result.country,
        language: result.language,
        sheetNumber: result.sheetNumber,
        languageGroupKey,
        decisionDate: persistedDecisionDate,
        decisionType: result.decisionType,
        sourceUrl: result.sourceUrl,
        documentUrl: result.documentUrl,
      };
  // Which parser read the observation: provenance, not what the decision
  // says. Replay's input proof, not its comparison, answers for it. A
  // result that states no version leaves the row's in place.
  // A write that rewrites the row's citation graph from its document
  // (`finishRefreshedRowTx`) also records which derivation did; one that
  // leaves the graph leaves its version.
  const citationExtractionVersion = citationExtractionVersionOf({
    country: result.country,
    incomingCarriesDocument,
  });
  const provenance = {
    ...(preservesExistingDetail || result.parserVersion === undefined
      ? {}
      : { parserVersion: result.parserVersion }),
    ...(citationExtractionVersion === null
      ? {}
      : { citationExtractionVersion }),
  };
  const metadata = preservesExistingDetail
    ? undefined
    : preserveStoredTextAfterParseFailure({
        incomingMetadata: scopeState.metadata,
        storedMetadata: replacedState?.metadata ?? null,
        textFields: result.textFields,
      });
  const metadataSql: SQL =
    metadata === undefined
      ? sql`${caseLawDecisions.metadata}`
      : sql`${JSON.stringify(metadata)}::text::jsonb`;
  // An inline observation with no document marks a row that holds none
  // as listing-only. Decided in the statement, against the row's own
  // payload, which this statement leaves as it is whenever the marker
  // can apply: the document-less payload goes through its own guarded
  // statement.
  const markedMetadata: SQL | undefined =
    storesUnpublishedWithoutDocument && pendingMirrorPayload === null
      ? sql`CASE WHEN ${rowHoldsDocumentFor(caseLawDecisions)} THEN ${metadataSql} ELSE ${metadataMarkedListingOnly(metadataSql)} END`
      : undefined;
  return {
    columns,
    provenance,
    docketFamilyKey,
    metadata,
    /** The metadata the stored row is compared with, as SQL over that row. */
    comparedMetadata: markedMetadata ?? metadataSql,
    scopeState,
    writtenMetadata: markedMetadata ?? metadata,
  };
};

const retainsGraph = ({ inputProvenance }: DecisionRowWrite) =>
  inputProvenance.type === "stored" && !!inputProvenance.replacement;

/** A checked reread owns neither graph keys nor publisher locations. */
const rereadColumns = ({
  sourceUrl: _sourceUrl,
  documentUrl: _documentUrl,
  citationKey: _citationKey,
  languageGroupKey: _languageGroupKey,
  ...columns
}: PgUpdateSetSource<typeof caseLawDecisions>) => columns;

const pendingMirrorFence = (
  pendingMirrorPayload: DecisionWritePlan["pendingMirrorPayload"],
) =>
  pendingMirrorPayload === null
    ? undefined
    : and(
        eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
        ),
        sql`${caseLawDecisions.sourceObservationOrder} IS NOT DISTINCT FROM ${pendingMirrorPayload.sourceObservationOrder}`,
        sql`${caseLawDecisions.sourceObservationHash} IS NOT DISTINCT FROM ${pendingMirrorPayload.sourceObservationHash}`,
      );

export const describeRowUpdateTx = async (
  tx: CitationGraphTransaction<Transaction>,
  write: DecisionRowWrite,
  existing: ExistingDecision,
) => {
  const {
    result,
    observedAt,
    observationOrder,
    shape: { incomingCarriesDocument, preservesExistingDetail },
    plan: {
      corpusPlan,
      payloadColumns,
      pendingMirrorPayload,
      replacedBlockAnchors,
      storedPayloadUnchanged,
    },
    rawArtifact: {
      s3UploadFailed,
      sourceRawS3Key,
      sourceRawContentType,
      partPresence,
    },
  } = write;
  // A refresh with no document of its own may not overwrite one.
  // Ordinary empty refreshes therefore guard a separate payload
  // statement, while a pending-mirror repair claims its exact owner
  // token in the metadata-and-payload update. Both conditions are
  // evaluated with the write, where a concurrent materializer cannot
  // slip between the check and mutation.
  const payloadNeedsGuard =
    !incomingCarriesDocument &&
    pendingMirrorPayload === null &&
    Object.keys(payloadColumns).length > 0;

  // Read inside this transaction, before the write: the identity this
  // update replaces is what decides whether the citation graph moved,
  // and the snapshot taken in an earlier transaction can no longer say.
  const replacedState = preservesExistingDetail
    ? null
    : await replacedDecisionState(tx, existing.id);
  const {
    columns: statedColumns,
    provenance,
    docketFamilyKey,
    comparedMetadata,
    scopeState,
    writtenMetadata: metadataWrite,
  } = describeDecisionRow({ write, existing, replacedState });
  const { citationExtractionVersion: _version, ...parser } = provenance;
  const reread = retainsGraph(write);
  const describedColumns = {
    ...statedColumns,
    ...(reread ? parser : provenance),
  };
  const writtenPayload = payloadNeedsGuard ? {} : payloadColumns;
  const contentChanged = sql`(
    ${identifiersRewritten(write.plan, replacedState)}::boolean
    OR ${payloadChangedSql(corpusPlan, writtenPayload)}
    OR ${storedRowDiffers(describedColumns)}
    OR ${caseLawDecisions.metadata} IS DISTINCT FROM ${comparedMetadata}
  )`;

  const withdrawalEnd = withdrawalEndFor(write.endsWithdrawal, existing.id);
  // A write that leaves the row's detail has not locked the row yet; one that
  // keeps or moves the payload pointers needs it locked.
  const lockedRow =
    replacedState === null &&
    (storedPayloadUnchanged || "textS3Key" in writtenPayload)
      ? await replacedDecisionState(tx, existing.id)
      : replacedState;
  const keptCopyRefused =
    storedPayloadUnchanged &&
    lockedRow !== null &&
    (await keptCorpusCopyRefusedTx(tx, {
      existing,
      withdrawn: lockedRow.textWithdrawnAt !== null,
      withdrawalEnd,
    }));
  const withdrawalCleared = withdrawalClear(
    withdrawalEnd,
    incomingCarriesDocument,
  );
  const retainedInputChanged = sql`(
    ${caseLawDecisions.sourceRawS3Key} IS DISTINCT FROM ${sourceRawS3Key}
    OR ${caseLawDecisions.sourceHash} IS DISTINCT FROM ${result.rawHash}
    OR ${caseLawDecisions.sourceHashVersion} IS DISTINCT FROM ${write.sourceFingerprintVersion}
  )`;
  const set = {
    ...(reread
      ? rereadColumns(describedColumns)
      : {
          ...describedColumns,
          ...(preservesExistingDetail ? {} : { docketFamilyKey }),
        }),
    ...(metadataWrite === undefined ? {} : { metadata: metadataWrite }),
    ...(preservesExistingDetail
      ? {}
      : {
          sourceRaw: null,
          // A failed upload writes no pointer at all: the one this
          // attempt read may since have been moved, and writing it
          // back would point the row at an object nothing else
          // accounts for any more.
          ...(s3UploadFailed
            ? {}
            : {
                sourceRawS3Key,
                sourceRawContentType,
                sourceRawPartPresence: partPresence,
                // The parsed-generation CAS restores proof only after this input settles.
                sharedTextRuleEpoch: sql`CASE WHEN ${retainedInputChanged} THEN NULL ELSE ${caseLawDecisions.sharedTextRuleEpoch} END`,
                sharedTextRuleVersions: sql`CASE WHEN ${retainedInputChanged} THEN NULL ELSE ${caseLawDecisions.sharedTextRuleVersions} END`,
                sharedTextRuleEvidence: sql`CASE WHEN ${retainedInputChanged} THEN NULL ELSE ${caseLawDecisions.sharedTextRuleEvidence} END`,
              }),
        }),
    ...writtenPayload,
    ...withdrawalCleared,
    // Partial observations preserve the authoritative detail hash.
    // When S3 upload failed, keeping the old hash also makes the next
    // cycle retry instead of permanently accepting a stale raw source.
    sourceHash:
      preservesExistingDetail || s3UploadFailed
        ? existing.sourceHash
        : result.rawHash,
    sourceHashVersion:
      preservesExistingDetail || s3UploadFailed
        ? existing.sourceHashVersion
        : write.sourceFingerprintVersion,
    ...(reread
      ? {}
      : {
          sourceObservedAt: observedAt,
          sourceObservationHash: result.rawHash,
        }),
    sourceObservationOrder: observationOrder,
    // A new observation of the same decision is not a modification:
    // the row moves in the recent-activity reads and the search
    // refresh only when what it says changed.
    updatedAt: sql`CASE WHEN ${contentChanged} THEN now() ELSE ${caseLawDecisions.updatedAt} END`,
  };
  const parserFence = fencedParserVersion(write);
  const where = and(
    eq(caseLawDecisions.id, existing.id),
    // Observation orders are per source: only the owner's own order can
    // fence its row.
    eq(caseLawDecisions.sourceId, write.sourceId),
    // A previous deployment cannot replace content proved by a newer rule.
    lte(
      storedDecisionSharedTextRuleEpoch(caseLawDecisions.sharedTextRuleEpoch),
      SHARED_TEXT_RULE_CURRENT_EPOCH,
    ),
    // An older parser cannot replace what a newer parser of this source
    // read, whichever path the input came by (see fencedParserVersion).
    parserFence === null ? undefined : parserVersionFence(parserFence),
    write.inputProvenance.type === "stored"
      ? eq(
          caseLawDecisions.sourceRawS3Key,
          write.inputProvenance.sourceRawS3Key,
        )
      : undefined,
    write.inputProvenance.type === "recovery"
      ? and(
          eq(caseLawDecisions.id, write.inputProvenance.fence.decisionId),
          write.inputProvenance.fence.scope !== "formex" &&
            write.inputProvenance.fence.quarantineCaseNumber === undefined
            ? publishedCaseLawDecisionFor(caseLawDecisions)
            : undefined,
          write.inputProvenance.fence.quarantineCaseNumber === undefined
            ? undefined
            : and(
                eq(
                  caseLawDecisions.caseNumber,
                  write.inputProvenance.fence.quarantineCaseNumber,
                ),
                storedObservationIsListingOnly(caseLawDecisions.metadata),
              ),
          eq(
            caseLawDecisions.sourceDocumentId,
            write.inputProvenance.fence.sourceDocumentId,
          ),
          sql`${caseLawDecisions.sourceObservationOrder} IS NOT DISTINCT FROM ${write.inputProvenance.fence.sourceObservationOrder}`,
          eq(
            caseLawDecisions.sourceHashVersion,
            write.inputProvenance.fence.sourceHashVersion,
          ),
          sql`${decisionRecoveryRowFingerprint()} = ${write.inputProvenance.fence.rowFingerprint}`,
          sql`${caseLawDecisions.sourceHash} IS NOT DISTINCT FROM ${write.inputProvenance.fence.sourceHash}`,
          sql`${caseLawDecisions.sourceRawS3Key} IS NOT DISTINCT FROM ${write.inputProvenance.fence.sourceRawS3Key}`,
        )
      : undefined,
    storedObservationPrecedes({ order: observationOrder }),
    isNull(caseLawDecisions.redactedAt),
    loadableDecisionSql(),
    withdrawalGuard(write.inputProvenance, withdrawalEnd),
    corpusPlan.type === "preserve-stored"
      ? eq(
          caseLawDecisions.corpusMirrorStatus,
          CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
        )
      : undefined,
    plannedPayloadFence({
      existing,
      replacesDocumentWithRedirects: replacedBlockAnchors !== null,
      storedPayloadUnchanged,
      withdrawalEnd,
    }),
    pendingMirrorFence(pendingMirrorPayload),
  );

  return {
    replacedState,
    withdrawnCopy: withdrawnCopyGivenUp(lockedRow, writtenPayload),
    /** Readers came to refuse the copy this write planned to keep. */
    keptCopyRefused,
    payloadNeedsGuard,
    set,
    staleDatePolicyBasis: datePolicyBasisMoved(
      write.datePolicyBasis,
      replacedState,
    ),
    staleCitationScopePayload: scopeState.stale,
    where,
    /**
     * The withdrawal this write ends when it lands, whose holds go with it
     * (`releaseWithdrawalHoldsAtTx`); null when it ends none.
     */
    endsWithdrawalAt:
      withdrawalEnd.type === "own-mark" && incomingCarriesDocument
        ? withdrawalEnd.since
        : null,
  };
};

/**
 * Whether the row holds a document, and whether this document-less payload
 * differs from what it holds, read under the lock the row update took.
 * Undefined when the row is gone or erased.
 */
export const readDocumentlessPayloadStateTx = async (
  tx: CitationGraphTransaction<Transaction>,
  { plan: { payloadColumns } }: DecisionRowWrite,
  existing: ExistingDecision,
) =>
  (
    await tx
      .select({
        holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
        differs: sql<boolean>`${storedRowDiffers(payloadColumns)}`,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, existing.id),
          isNull(caseLawDecisions.redactedAt),
        ),
      )
      .limit(1)
  ).at(0);

/**
 * Rewrite a stored row's citations from its document's plan: its graph rows
 * where its country keeps them there, nothing where the document's own
 * annotations hold them. The one owner of that rewrite: a refresh that
 * replaces the document and a stored re-derivation both write through it.
 */
export const rewriteStoredDecisionCitationsTx = async (
  tx: CitationGraphTransaction<Transaction>,
  {
    decisionId,
    citations,
    observedAt,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    citations: DecisionWritePlan["citations"];
    observedAt: Date;
  },
): Promise<void> => {
  switch (citations.disposition) {
    case "annotation-only":
      return;
    case "legacy-graph":
      // The row writer owns the graph before any decision or citation rows.
      await writeDecisionCitations(tx, {
        decisionId,
        citations,
        observedAt,
        stored: true,
      });
      return;
    default:
      citations satisfies never;
      panic("Unhandled citation disposition");
  }
};

type FinishRefreshedRowOptions = {
  tx: CitationGraphTransaction<Transaction>;
  write: DecisionRowWrite;
  existing: ExistingDecision;
  replacedState: ReplacedDecisionState | null;
  projectionLock: ActiveCorpusProjectionSourceLock | null;
};

/**
 * Finish a refreshed row in the row write's transaction, after its columns
 * and identifiers are written and the resolution write has reopened what
 * they changed: rewrite its citations under the citation-graph lock.
 */
export const finishRefreshedRowTx = async ({
  tx,
  write,
  existing,
  replacedState,
  projectionLock,
}: FinishRefreshedRowOptions): Promise<DecisionRowWriteStatus> => {
  const {
    observedAt,
    shape: { incomingCarriesDocument },
    plan: { citations },
  } = write;
  if (!retainsGraph(write)) {
    await writeDecisionReviews(tx, {
      decisionId: existing.id,
      country: write.result.country,
      previousIdentity: replacedState,
      reviews: write.plan.reviews,
    });
  }

  // Citations are read out of the document, so a refresh that
  // carries no document has nothing to say about them either.
  if (!incomingCarriesDocument) {
    await runDecisionWriteExtension(tx, existing.id, {
      ...(write.signal === undefined ? {} : { signal: write.signal }),
    });
    await reconcileStableProjection(tx, write, existing.id, projectionLock);
    await recordParsedGenerationTx(tx, { write, phase: "row" });
    return DECISION_ROW_WRITE_STATUS.APPLIED;
  }

  // The document was replaced: record where the anchors it dropped went, so a
  // link into the old document lands on the same text or reports it gone.
  const { replacedBlockAnchors, corpusPayload } = write.plan;
  // Late head matter is stored, so the replacement is read in any block
  // order, as the replaced document was.
  if (
    replacedBlockAnchors !== null &&
    isDocumentAstInAnyBlockOrder(corpusPayload.ast)
  ) {
    await writeDecisionAnchorRedirectsTx(tx, {
      decisionId: existing.id,
      replaced: replacedBlockAnchors,
      current: new CitationDocument(corpusPayload.ast),
    });
  }

  // A checked re-read retains the reviewed graph attached to the same decision.
  if (!retainsGraph(write)) {
    await rewriteStoredDecisionCitationsTx(tx, {
      decisionId: existing.id,
      citations,
      observedAt,
    });
  }
  await runDecisionWriteExtension(tx, existing.id, {
    payload: {
      ...write.plan.corpusPayload,
      contentHash: corpusContentHash(write.plan.corpusPayload),
    },
    ...(write.signal === undefined ? {} : { signal: write.signal }),
  });
  await reconcileStableProjection(tx, write, existing.id, projectionLock);
  await recordParsedGenerationTx(tx, { write, phase: "row" });
  return DECISION_ROW_WRITE_STATUS.APPLIED;
};
