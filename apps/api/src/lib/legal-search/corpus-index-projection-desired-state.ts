import { panic, Result, TaggedError } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  sql,
  type SQLWrapper,
  TransactionRollbackError,
} from "drizzle-orm";

import { openClaimCutoff } from "@stll/api-contract/legislation-expression";
import { isLegislationWindowStatus } from "@stll/api-contract/legislation-status";
import { canonicalizePublicCountry } from "@stll/api-contract/public-country-capability";
import { pushEach } from "@stll/collections";
import {
  compareDecisionIdentifierKeys,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  type DecisionIdentifier,
  type DecisionPrimaryReferenceType,
  isCitableDecisionIdentifier,
  shownDecisionIdentifiers,
} from "@stll/legal-ast/decision-identifier";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawProjectionRepairIdentifiers,
  lockCaseLawProjectionRepairRows,
  lockCaseLawProjectionRepairSources,
  lockCaseLawProjectionSubjectSource,
  lockCaseLawSourceRows,
  lockLegislationProjectionRepairRows,
  lockLegislationProjectionRepairSources,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import {
  corpusProjectionQueryOnlyReplacementClaimQuery,
  corpusProjectionQueryOnlyReplacementIndexIdsQuery,
  corpusProjectionStateNamesStalledCopy,
  lockCorpusProjectionRepairStates,
  lockCorpusProjectionRevisionsAfterStates,
  lockCorpusProjectionStatesNamingStalledCopies,
  lockCorpusProjectionSubjectStates,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { transitionBatch } from "@/api/lib/db/transitions";
import type { CaseLawRankingSignals } from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  CORPUS_FAMILIES,
  CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
} from "@/api/lib/legal-search/corpus-generation-contract";
import { requireRegisteredCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-generation-store";
import { readCaseLawJurisdictionVacatedTx } from "@/api/lib/legal-search/corpus-index-jurisdiction-serving-store";
import {
  type CorpusIndexManifest,
  corpusIndexRevisionRetrieval,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusIndexGenerationAccepts,
  corpusIndexGenerationCoversJurisdiction,
  corpusIndexGenerationTakesContent,
  type ProjectedCorpusIndexGeneration,
  readProjectedCorpusIndexGenerationsTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import {
  type CorpusProjectionCanonicalInvalid,
  groupCaseLawIdentifiersByDecision,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL } from "@/api/lib/legal-search/corpus-index-projection-contract";
import { readCaseLawCourtSentences } from "@/api/lib/legal-search/corpus-index-projection-court-sentences";
import type {
  CaseLawProjectionInput,
  CorpusIndexProjectionDescriptor,
  CorpusIndexProjectionInput,
  LegislationV2ProjectionInput,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { corpusProjectionErasureIsRecorded } from "@/api/lib/legal-search/corpus-index-projection-erasure-evidence";
import { CORPUS_INDEX_PROJECTION_INTENT_LIFECYCLE } from "@/api/lib/legal-search/corpus-index-projection-intent-transition-spec";
import { readCaseLawProvisionKeys } from "@/api/lib/legal-search/corpus-index-projection-provision-keys";
import {
  corpusProjectionAcceptedAppendCleanupFence,
  corpusProjectionReplacedCopyCleanupNotBefore,
  corpusProjectionRetiredRevisionRunnableAt,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  logCorpusProjectionQuarantineHeld,
  logCorpusProjectionStalledCleanupHeld,
  logCorpusProjectionStalledCopyErased,
} from "@/api/lib/legal-search/corpus-index-projection-quarantine-log";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import { lockCorpusIndexProjectionWriterTx } from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  corpusProjectionQuarantineSeed,
  type CorpusProjectionRow,
  corpusProjectionRow,
  corpusProjectionRowIndexId,
  deriveCorpusProjectionRow,
} from "@/api/lib/legal-search/corpus-index-projection-row";
import { restoreQueuedNamedCopiesTx } from "@/api/lib/legal-search/corpus-index-projection-served-copy-restore";
import {
  corpusIndexProjectionIsBlocked,
  corpusIndexProjectionNamedCopyTrailsTwoChanges,
  corpusIndexProjectionRevisionCopyIsIntact,
  corpusIndexProjectionRevisionIsRestorable,
} from "@/api/lib/legal-search/corpus-index-projection-sql";
import { quarantineCanonicalInvalidCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-state-work";
import {
  type CorpusIndexHeldContentSkip,
  logCorpusIndexStaleHeldCopies,
  staleHeldSkips,
} from "@/api/lib/legal-search/corpus-index-stale-held-log";
import { isRedistributable } from "@/api/lib/legal-search/corpus-source";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import type { LegislationExpressionClassification } from "@/api/lib/legal-search/legislation-expression-classification";
import { OBSERVATION_DETAIL } from "@/api/lib/legal-search/partial-observation-sql";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { isRecord } from "@/api/lib/type-guards";

export type CorpusIndexProjectionSubject =
  | {
      family: "case_law";
      entityId: SafeId<"caseLawDecision">;
    }
  | {
      family: "legislation";
      entityId: SafeId<"legislationDocument">;
    };

export type CorpusIndexProjectionSource =
  | { family: "case_law"; sourceId: SafeId<"caseLawSource"> }
  | { family: "legislation"; sourceId: SafeId<"legislationSource"> };

const ACTIVE_CORPUS_PROJECTION_SOURCE_LOCK = Symbol(
  "active-corpus-projection-source-lock",
);

/** Opaque proof that the active-generation check and source lock both passed. */
export type ActiveCorpusProjectionSourceLock = {
  readonly [ACTIVE_CORPUS_PROJECTION_SOURCE_LOCK]: true;
  readonly family: CorpusIndexProjectionSubject["family"];
};

const activeCorpusProjectionSourceLock = (
  family: CorpusIndexProjectionSubject["family"],
): ActiveCorpusProjectionSourceLock => ({
  [ACTIVE_CORPUS_PROJECTION_SOURCE_LOCK]: true,
  family,
});

export class CorpusIndexProjectionSubjectMissingError extends TaggedError(
  "CorpusIndexProjectionSubjectMissingError",
)<{ message: string; subject: CorpusIndexProjectionSubject }> {}

/**
 * The subject's canonical row cannot become projection input
 * (`CorpusProjectionCanonicalInvalid`): no desired state can be derived from
 * it until the row, or the code that derives it, changes.
 */
export class CorpusIndexProjectionSubjectInvalidError extends TaggedError(
  "CorpusIndexProjectionSubjectInvalidError",
)<{
  message: string;
  subject: CorpusIndexProjectionSubject;
  invalid: CorpusProjectionCanonicalInvalid;
}> {}

type LockedProjectionInput = {
  epoch: bigint;
  row: CorpusProjectionRow<CorpusIndexProjectionInput>;
};

/**
 * The seeding of one generation owes `subject` an upsert its canonical row
 * cannot become: refuse it. The erasure is decided first, so a row owed one
 * is never refused, and no other generation's work rides on this one.
 */
const refuseInvalidSubject = (
  subject: CorpusIndexProjectionSubject,
  invalid: CorpusProjectionCanonicalInvalid,
): never =>
  abortTransaction(
    new CorpusIndexProjectionSubjectInvalidError({
      message: `Corpus projection subject cannot become projection input: ${invalid.reason}`,
      subject,
      invalid,
    }),
  );

type LockedCaseLawProjectionSource = {
  sourceId: SafeId<"caseLawSource">;
  sourceDescriptor: Parameters<typeof isRedistributable>[0];
};

type LockedLegislationProjectionSource = {
  sourceId: SafeId<"legislationSource">;
  sourceDescriptor: Parameters<typeof isRedistributable>[0];
};

export type CaseLawProjectionCanonicalInput = {
  documentId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  jurisdiction: string;
  language: string;
  documentType: string | null;
  contentHash: string | null;
  redactedAt: Date | null;
  /** Set by the decision alias triggers only; see `retired` on the input. */
  retiredAt: Date | null;
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  /** Every identifier the decision stores, in any order. */
  identifiers: readonly DecisionIdentifier[];
  court: string;
  courtId: string | null;
  decisionDate: string | null;
  ecli: string | null;
  metadata: Record<string, unknown> | null;
  courtSentences: readonly string[];
  provisionKeys: readonly string[];
  rankingSignals: CaseLawRankingSignals;
  vacatedFrom: string | null;
  sourceDescriptor: Parameters<typeof isRedistributable>[0];
};

const caseLawProjectionIdentifiers = ({
  jurisdiction,
  caseNumber,
  caseNumberType,
  identifiers,
}: Pick<
  CaseLawProjectionCanonicalInput,
  "jurisdiction" | "caseNumber" | "caseNumberType" | "identifiers"
>): Pick<
  CaseLawProjectionInput,
  "identifiers" | "identifiersOmitted" | "identifiersOmittedByType"
> => {
  // Preserve the material fingerprint for every already-projected non-US
  // decision, and for US titles that already start with the primary.
  if (identifiers.length <= DECISION_IDENTIFIER_SHOWN_MAX_COUNT) {
    const storedOrder = identifiers.toSorted(compareDecisionIdentifierKeys);
    const first = storedOrder.at(0);
    if (
      first === undefined ||
      canonicalizePublicCountry(jurisdiction) !== "USA" ||
      (first.type === caseNumberType && first.value === caseNumber)
    ) {
      return { identifiers: storedOrder, identifiersOmitted: 0 };
    }
  }
  return shownDecisionIdentifiers(identifiers, { caseNumber, caseNumberType });
};

export const caseLawProjectionInputFromCanonical = ({
  documentId,
  sourceId,
  jurisdiction,
  language,
  documentType,
  contentHash,
  redactedAt,
  retiredAt,
  caseNumber,
  caseNumberType,
  identifiers,
  court,
  courtId,
  decisionDate,
  ecli,
  metadata,
  courtSentences,
  provisionKeys,
  rankingSignals,
  vacatedFrom,
  sourceDescriptor,
}: CaseLawProjectionCanonicalInput): CaseLawProjectionInput => ({
  ...caseLawProjectionErasureGate({
    contentHash,
    redactedAt,
    retiredAt,
    metadata,
    vacatedFrom,
    sourceDescriptor,
  }),
  documentId,
  sourceId,
  jurisdiction,
  language,
  documentType,
  caseNumber: isCitableDecisionIdentifier(caseNumberType) ? caseNumber : null,
  ...caseLawProjectionIdentifiers({
    jurisdiction,
    caseNumber,
    caseNumberType,
    identifiers,
  }),
  court,
  courtId,
  decisionDate,
  ecli,
  metadata,
  courtSentences,
  provisionKeys,
  rankingSignals,
});

/**
 * A case-law row's erasure fields (`CorpusIndexProjectionErasureGate`), read
 * from the columns alone: the input builder spreads them, and a row whose
 * input cannot be derived is still judged by them.
 */
const caseLawProjectionErasureGate = ({
  contentHash,
  redactedAt,
  retiredAt,
  metadata,
  vacatedFrom,
  sourceDescriptor,
}: Pick<
  CaseLawProjectionCanonicalInput,
  | "contentHash"
  | "redactedAt"
  | "retiredAt"
  | "metadata"
  | "vacatedFrom"
  | "sourceDescriptor"
>) =>
  ({
    family: "case_law",
    contentHash,
    redistributionEligible: isRedistributable(sourceDescriptor),
    redacted: redactedAt !== null,
    listingOnly:
      partialObservationFromMetadata(metadata).detail ===
      OBSERVATION_DETAIL.LISTING_ONLY,
    retired: retiredAt !== null,
    vacatedFrom,
  }) as const;

/**
 * A case-law canonical row as every derivation path judges it
 * (`deriveCorpusProjectionRow`), with the anomaly its batch read found.
 */
export const caseLawProjectionRow = (
  canonical: CaseLawProjectionCanonicalInput,
  anomaly?: CorpusProjectionCanonicalInvalid,
) =>
  corpusProjectionRow<CaseLawProjectionInput>({
    family: "case_law",
    jurisdiction: canonical.jurisdiction,
    anomaly,
    gate: () => caseLawProjectionErasureGate(canonical),
    input: () => caseLawProjectionInputFromCanonical(canonical),
  });

/**
 * The canonical columns a legislation projection is derived from. Every read
 * that derives one (the subject lock, the executor's materials, the bootstrap
 * seed) selects these, so no path can derive a descriptor from fewer.
 */
export const LEGISLATION_PROJECTION_CANONICAL_COLUMNS = {
  documentId: legislationDocuments.id,
  sourceId: legislationDocuments.sourceId,
  jurisdiction: legislationDocuments.country,
  language: legislationDocuments.language,
  documentType: legislationDocuments.documentType,
  contentHash: legislationDocuments.contentHash,
  title: legislationDocuments.title,
  status: legislationDocuments.status,
  claimCutoff: legislationDocuments.claimCutoff,
  effectiveDate: legislationDocuments.effectiveDate,
  versionValidFrom: legislationDocuments.versionValidFrom,
  versionValidTo: legislationDocuments.versionValidTo,
  eli: legislationDocuments.eli,
  expressionKind: legislationDocuments.expressionKind,
  windowDisposition: legislationDocuments.windowDisposition,
  windowDispositionBasis: legislationDocuments.windowDispositionBasis,
};

export type LegislationProjectionCanonicalInput = {
  documentId: SafeId<"legislationDocument">;
  sourceId: SafeId<"legislationSource">;
  jurisdiction: string;
  language: string;
  documentType: string | null;
  contentHash: string | null;
  title: string;
  status: string;
  effectiveDate: string | null;
  versionValidFrom: string | null;
  versionValidTo: string | null;
  eli: string;
  sourceDescriptor: Parameters<typeof isRedistributable>[0];
} & LegislationExpressionClassification;

export const legislationProjectionInputFromCanonical = ({
  documentId,
  sourceId,
  jurisdiction,
  language,
  documentType,
  contentHash,
  title,
  status,
  effectiveDate,
  versionValidFrom,
  versionValidTo,
  eli,
  expressionKind,
  windowDisposition,
  windowDispositionBasis,
  sourceDescriptor,
}: LegislationProjectionCanonicalInput): LegislationV2ProjectionInput => ({
  ...legislationProjectionErasureGate({
    contentHash,
    windowDisposition,
    sourceDescriptor,
  }),
  documentId,
  sourceId,
  jurisdiction,
  language,
  documentType,
  title,
  status,
  effectiveDate,
  versionValidFrom,
  versionValidTo,
  eli,
  expressionKind,
  windowDispositionBasis,
});

/** The legislation half of `caseLawProjectionErasureGate`. */
const legislationProjectionErasureGate = ({
  contentHash,
  windowDisposition,
  sourceDescriptor,
}: Pick<
  LegislationProjectionCanonicalInput,
  "contentHash" | "windowDisposition" | "sourceDescriptor"
>) =>
  ({
    family: "legislation",
    contentHash,
    redistributionEligible: isRedistributable(sourceDescriptor),
    windowDisposition,
  }) as const;

/** The legislation half of `caseLawProjectionRow`. */
export const legislationProjectionRow = (
  canonical: LegislationProjectionCanonicalInput & {
    claimCutoff: string | null;
  },
) =>
  corpusProjectionRow<LegislationV2ProjectionInput>({
    family: "legislation",
    jurisdiction: canonical.jurisdiction,
    gate: () => legislationProjectionErasureGate(canonical),
    input: () =>
      legislationProjectionInputFromCanonical({
        ...canonical,
        // A window status can become unknown without a new index write.
        status:
          openClaimCutoff(canonical) !== null &&
          isLegislationWindowStatus(canonical.status)
            ? "unknown"
            : canonical.status,
      }),
  });

const lockCaseLawProjectionSource = async (
  tx: Transaction,
  subject: Extract<CorpusIndexProjectionSubject, { family: "case_law" }>,
): Promise<LockedCaseLawProjectionSource> => {
  const source = await lockCaseLawProjectionSubjectSource(tx, {
    decisions: caseLawDecisions,
    decisionId: subject.entityId,
  });
  if (source === undefined) {
    throw new CorpusIndexProjectionSubjectMissingError({
      message: `Case-law projection subject does not exist: ${subject.entityId}`,
      subject,
    });
  }
  return source;
};

const lockLegislationProjectionSource = async (
  tx: Transaction,
  subject: Extract<CorpusIndexProjectionSubject, { family: "legislation" }>,
): Promise<LockedLegislationProjectionSource> => {
  const rows = await tx
    .select({
      sourceId: legislationSources.id,
      sourceDescriptor: legislationSources.descriptor,
    })
    .from(legislationSources)
    .innerJoin(
      legislationDocuments,
      eq(legislationDocuments.sourceId, legislationSources.id),
    )
    .where(eq(legislationDocuments.id, subject.entityId))
    .limit(1)
    .for("share", { of: legislationSources });
  const source = rows.at(0);
  if (source === undefined) {
    throw new CorpusIndexProjectionSubjectMissingError({
      message: `Legislation projection subject does not exist: ${subject.entityId}`,
      subject,
    });
  }
  return source;
};

/** Take the source-policy half of the canonical projection lock order. */
const lockCorpusProjectionSourceTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<void> => {
  switch (subject.family) {
    case "case_law":
      await lockCaseLawProjectionSource(tx, subject);
      return;
    case "legislation":
      await lockLegislationProjectionSource(tx, subject);
      return;
    default:
      subject satisfies never;
      return panic(`Unhandled subject: ${String(subject)}`);
  }
};

/** Lock source policy before inserting a canonical subject that has no row yet. */
const lockCorpusProjectionSourceByIdTx = async (
  tx: Transaction,
  source: CorpusIndexProjectionSource,
): Promise<void> => {
  switch (source.family) {
    case "case_law": {
      const locked = await lockCaseLawSourceRows({
        tx,
        sourceIds: [source.sourceId],
        strength: "share",
      });
      if (locked.length === 0) {
        return panic(
          `Case-law projection source does not exist: ${source.sourceId}`,
        );
      }
      return;
    }
    case "legislation": {
      const row = (
        await tx
          .select({ id: legislationSources.id })
          .from(legislationSources)
          .where(eq(legislationSources.id, source.sourceId))
          .for("share")
          .limit(1)
      ).at(0);
      if (row === undefined) {
        return panic(
          `Legislation projection source does not exist: ${source.sourceId}`,
        );
      }
      return;
    }
    default:
      source satisfies never;
      return panic(`Unhandled source: ${String(source)}`);
  }
};

/**
 * Whether the family has a generation that takes content (an active one,
 * whatever its route modes). Read through the projected-generation owner, so
 * a process that does not know one of the registry's generations is refused
 * here, before its caller writes the canonical row, rather than told there is
 * nothing to project.
 */
const hasActiveCorpusProjectionTx = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
): Promise<boolean> =>
  (await readProjectedCorpusIndexGenerationsTx(tx, family)).some(
    corpusIndexGenerationTakesContent,
  );

/**
 * Share-lock source policy before checking activation. Registration takes a
 * conflicting source-table fence before publishing a building generation, so
 * a null result remains authoritative until this transaction commits.
 */
export const lockActiveCorpusProjectionSourceTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<ActiveCorpusProjectionSourceLock | null> => {
  await lockCorpusProjectionSourceTx(tx, subject);
  if (!(await hasActiveCorpusProjectionTx(tx, subject.family))) {
    return null;
  }
  return activeCorpusProjectionSourceLock(subject.family);
};

/** Source-id variant for inserts whose canonical subject row does not exist yet. */
export const lockActiveCorpusProjectionSourceByIdTx = async (
  tx: Transaction,
  source: CorpusIndexProjectionSource,
): Promise<ActiveCorpusProjectionSourceLock | null> => {
  await lockCorpusProjectionSourceByIdTx(tx, source);
  if (!(await hasActiveCorpusProjectionTx(tx, source.family))) {
    return null;
  }
  return activeCorpusProjectionSourceLock(source.family);
};

const lockCaseLawProjectionInput = async (
  tx: Transaction,
  subject: Extract<CorpusIndexProjectionSubject, { family: "case_law" }>,
): Promise<LockedProjectionInput> => {
  // Source-policy writers own the source row before walking its documents.
  // Take the compatible source lock first so per-document projection never
  // inverts that order or exclusively serializes every decision in a source.
  const source = await lockCaseLawProjectionSource(tx, subject);
  const rows = await lockCaseLawProjectionRepairRows(tx, {
    decisions: caseLawDecisions,
    sourceIds: [source.sourceId],
    decisionIds: [subject.entityId],
  });
  const row = rows.at(0);
  if (row === undefined) {
    throw new CorpusIndexProjectionSubjectMissingError({
      message: `Case-law projection subject does not exist: ${subject.entityId}`,
      subject,
    });
  }
  const { identifiersByDecision, invalid } = groupCaseLawIdentifiersByDecision(
    [subject.entityId],
    await lockCaseLawProjectionRepairIdentifiers(tx, [subject.entityId]),
  );
  const identifiers =
    identifiersByDecision.get(subject.entityId) ??
    panic(`Identifiers were not loaded for ${subject.entityId}`);
  const provisionKeys = (
    await readCaseLawProvisionKeys(tx, [
      { id: row.documentId, jurisdiction: row.jurisdiction },
    ])
  ).get(String(row.documentId));
  const courtSentences = (
    await readCaseLawCourtSentences(tx, [
      { id: row.documentId, jurisdiction: row.jurisdiction },
    ])
  ).get(String(row.documentId));
  const vacatedFrom =
    (await readCaseLawJurisdictionVacatedTx(tx, [row.jurisdiction])).get(
      row.jurisdiction,
    ) ?? null;
  const rankingSignals = (
    await readCaseLawRankingSignals(tx, [row.documentId])
  ).get(String(row.documentId));
  return {
    epoch: row.projectionEpoch,
    row: caseLawProjectionRow(
      {
        ...row,
        identifiers,
        courtSentences:
          courtSentences ??
          panic(`Court sentences were not loaded for ${row.documentId}`),
        provisionKeys:
          provisionKeys ??
          panic(`Provision keys were not loaded for ${row.documentId}`),
        // The row is locked, so it cannot have disappeared since.
        rankingSignals:
          rankingSignals ??
          panic(`Ranking signals were not loaded for ${row.documentId}`),
        vacatedFrom,
        sourceDescriptor: source.sourceDescriptor,
      },
      invalid.get(subject.entityId),
    ),
  };
};

const lockLegislationProjectionInput = async (
  tx: Transaction,
  subject: Extract<CorpusIndexProjectionSubject, { family: "legislation" }>,
): Promise<LockedProjectionInput> => {
  const source = await lockLegislationProjectionSource(tx, subject);
  const rows = await tx
    .select({
      ...LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
      projectionEpoch: legislationDocuments.projectionEpoch,
    })
    .from(legislationDocuments)
    .where(
      and(
        eq(legislationDocuments.id, subject.entityId),
        eq(legislationDocuments.sourceId, source.sourceId),
      ),
    )
    .limit(1)
    .for("update", { of: legislationDocuments });
  const row = rows.at(0);
  if (row === undefined) {
    throw new CorpusIndexProjectionSubjectMissingError({
      message: `Legislation projection subject does not exist: ${subject.entityId}`,
      subject,
    });
  }
  return {
    epoch: row.projectionEpoch,
    row: legislationProjectionRow({
      ...row,
      sourceDescriptor: source.sourceDescriptor,
    }),
  };
};

const lockProjectionInput = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<LockedProjectionInput> => {
  switch (subject.family) {
    case "case_law":
      return await lockCaseLawProjectionInput(tx, subject);
    case "legislation":
      return await lockLegislationProjectionInput(tx, subject);
    default:
      subject satisfies never;
      return panic(`Unhandled subject: ${String(subject)}`);
  }
};

export type CanonicalProjectionEpochUpdate =
  | {
      family: "case_law";
      epochs: readonly { id: SafeId<"caseLawDecision">; epoch: bigint }[];
    }
  | {
      family: "legislation";
      epochs: readonly { id: SafeId<"legislationDocument">; epoch: bigint }[];
    };

const projectionEpochUpdate = (
  subject: CorpusIndexProjectionSubject,
  epoch: bigint,
): CanonicalProjectionEpochUpdate => {
  switch (subject.family) {
    case "case_law":
      return { family: "case_law", epochs: [{ id: subject.entityId, epoch }] };
    case "legislation":
      return {
        family: "legislation",
        epochs: [{ id: subject.entityId, epoch }],
      };
    default:
      subject satisfies never;
      return panic("Unhandled projection subject");
  }
};

/**
 * The projection epoch is search-projection bookkeeping: no reader of the
 * decision or document sees it. Every write of it keeps `updated_at`, the
 * public freshness that sitemaps, change cursors and compare-and-set tokens
 * read, as the other bookkeeping writers of these rows do.
 */
export const CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS = {
  case_law: sql<Date>`${caseLawDecisions.updatedAt}`,
  legislation: sql<Date>`${legislationDocuments.updatedAt}`,
} as const satisfies Record<CorpusIndexProjectionSubject["family"], unknown>;

const setCanonicalProjectionEpoch = async (
  tx: Transaction,
  update: CanonicalProjectionEpochUpdate,
): Promise<void> => {
  switch (update.family) {
    case "case_law": {
      if (update.epochs.length === 0) {
        return;
      }
      const write = replayWrite(caseLawDecisions, {
        projectionEpoch: sqlCaseFragment({
          branches: update.epochs.map(
            ({ id, epoch }) =>
              sql`WHEN ${caseLawDecisions.id} = ${id} THEN ${epoch.toString()}::bigint`,
          ),
          fallback: sql`${caseLawDecisions.projectionEpoch}`,
        }),
        updatedAt: CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS.case_law,
      });
      await tx
        .update(caseLawDecisions)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            inArray(
              caseLawDecisions.id,
              update.epochs.map(({ id }) => id),
            ),
          ),
        );
      return;
    }
    case "legislation": {
      if (update.epochs.length === 0) {
        return;
      }
      const write = replayWrite(legislationDocuments, {
        projectionEpoch: sqlCaseFragment({
          branches: update.epochs.map(
            ({ id, epoch }) =>
              sql`WHEN ${legislationDocuments.id} = ${id} THEN ${epoch.toString()}::bigint`,
          ),
          fallback: sql`${legislationDocuments.projectionEpoch}`,
        }),
        updatedAt: CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS.legislation,
      });
      await tx
        .update(legislationDocuments)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            inArray(
              legislationDocuments.id,
              update.epochs.map(({ id }) => id),
            ),
          ),
        );
      return;
    }
    default:
      update satisfies never;
      return panic(`Unhandled projection epoch update: ${String(update)}`);
  }
};

/**
 * Every generation a canonical mutation has to reach, with what it may be told.
 *
 * A building or serving generation takes the whole descriptor, except on a
 * jurisdiction its route mode makes erase-only. A retiring one is past taking
 * new content, but its index still holds whatever it was given until that
 * index is deleted, so an erasure has to reach it as well; sending it an
 * upsert instead would re-add the text this mutation is removing. An
 * erase-only route is told the same, for the same reason. The
 * set comes from the registry, and a generation this process has no manifest
 * for refuses the mutation (`CorpusIndexGenerationUnknownError`) instead of
 * being left out of it.
 */
const projectionManifests = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
): Promise<ProjectedCorpusIndexGeneration[]> => {
  await lockCorpusIndexProjectionWriterTx(tx);
  return await readProjectedCorpusIndexGenerationsTx(tx, family);
};

type GenerationProjection = {
  generation: string;
  descriptor: CorpusIndexProjectionDescriptor;
};

/**
 * The descriptor each generation is owed for one canonical input. A retiring
 * generation appears only where that descriptor is an erasure.
 *
 * A partial generation is owed nothing for a jurisdiction it does not hold:
 * no state, so it never carries a row per decision of the corpus. But a
 * generation whose scope no longer covers the decision owes an erasure when it
 * holds a projection of it, so a decision corrected out of a jurisdiction
 * (or a jurisdiction dropped from a scope) does not leave a copy behind that
 * nothing would ever delete. The existing projections are read in one probe by
 * the state primary key. The same probe reads the copy each erase-only route
 * of an active generation holds of the row, with its desired epoch and index:
 * a copy under another route's index (the row moved jurisdiction) is erased,
 * and a content change the route does not take is counted
 * (`logCorpusIndexStaleHeldCopies`). A row whose jurisdiction has no
 * erase-only route probes nothing more.
 */
const projectionsFor = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
  manifests: readonly ProjectedCorpusIndexGeneration[],
  row: CorpusProjectionRow<CorpusIndexProjectionInput>,
): Promise<RowProjections> => {
  const probed = manifests
    .filter(
      (generation) =>
        !corpusIndexGenerationCoversJurisdiction(
          generation,
          row.jurisdiction,
        ) || corpusIndexGenerationHoldsContent(generation, row.jurisdiction),
    )
    .map(({ generation }) => generation);
  const held: HeldUpserts =
    probed.length === 0
      ? new Map()
      : new Map(
          (
            await tx
              .select({
                generation: corpusIndexProjectionStates.generation,
                desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
                desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
              })
              .from(corpusIndexProjectionStates)
              .where(
                and(
                  eq(corpusIndexProjectionStates.family, subject.family),
                  eq(corpusIndexProjectionStates.entityId, subject.entityId),
                  inArray(corpusIndexProjectionStates.generation, probed),
                  lifecycleIs(
                    corpusIndexProjectionStates.desiredAction,
                    "upsert",
                  ),
                ),
              )
              .limit(probed.length)
          ).map(({ generation, desiredEpoch, desiredIndexId }) => [
            generation,
            { epoch: desiredEpoch, indexId: desiredIndexId },
          ]),
        );
  return projectionsFromSnapshot(manifests, row, held);
};

/**
 * The upsert copies a row's states hold, by generation, with each one's
 * desired epoch and index. A path that probes only some generations
 * (`projectionsFor`) holds those alone.
 */
type HeldUpserts = ReadonlyMap<
  string,
  { epoch: bigint; indexId: string | null }
>;

/** The upsert copies among a row's locked states (`HeldUpserts`). */
const heldUpsertsOf = (
  states: readonly Pick<
    DesiredStateSnapshot,
    "generation" | "desiredAction" | "desiredEpoch" | "desiredIndexId"
  >[],
): HeldUpserts =>
  new Map(
    states.flatMap(
      ({ generation, desiredAction, desiredEpoch, desiredIndexId }) =>
        desiredAction === "upsert"
          ? [
              [
                generation,
                { epoch: desiredEpoch, indexId: desiredIndexId },
              ] as const,
            ]
          : [],
    ),
  );

/**
 * An active generation that takes no content for the jurisdiction from its
 * erase-only route, though it covers it: the copies it holds stay as they
 * are. A retiring generation takes no content for any jurisdiction, and is
 * not this case.
 */
const corpusIndexGenerationHoldsContent = (
  generation: ProjectedCorpusIndexGeneration,
  jurisdiction: string,
): boolean =>
  corpusIndexGenerationTakesContent(generation) &&
  corpusIndexGenerationCoversJurisdiction(generation, jurisdiction) &&
  corpusIndexGenerationAccepts(generation, jurisdiction) === "erase-only";

/**
 * Every generation's descriptor for one locked subject, for a writer of that
 * subject alone. A generation owed an upsert the row cannot become is named in
 * `invalid` and never holds back what the row owes the others: each erasure
 * is in `projections` whatever the row's shape. `generations` are every
 * generation the subject is projected to, for its state locks.
 */
const subjectProjectionsTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
  locked: LockedProjectionInput,
): Promise<RowProjections & { generations: string[] }> => {
  const manifests = await projectionManifests(tx, subject.family);
  return {
    ...(await projectionsFor(tx, subject, manifests, locked.row)),
    generations: manifests.map(({ generation }) => generation),
  };
};

/**
 * A generation owed an upsert its row cannot become: why, and the seed a
 * canonical writer records for it (`corpusProjectionQuarantineSeed`).
 */
type GenerationRefusal = {
  generation: string;
  invalid: CorpusProjectionCanonicalInvalid;
  seed: Extract<CorpusIndexProjectionDescriptor, { action: "upsert" }>;
};

/** Each generation that refused the row, with its own refusal. */
const refusalsByGeneration = (
  refusals: readonly GenerationRefusal[],
): ReadonlyMap<string, CorpusProjectionCanonicalInvalid> =>
  new Map(refusals.map(({ generation, invalid }) => [generation, invalid]));

/**
 * What a row owes each generation: the descriptors it can write, and why it
 * cannot write the rest. A generation owed an upsert the row cannot become is
 * left out of `projections` and named in `invalid`; every erasure the row
 * owes is in `projections` whatever its shape (`deriveCorpusProjectionRow`).
 */
type RowProjections = {
  projections: GenerationProjection[];
  invalid: GenerationRefusal[];
  /**
   * Each content change an erase-only route did not take, on a copy its
   * generation holds; the writer counts those its write leaves stale
   * (`staleHeldSkips`).
   */
  heldSkips: CorpusIndexHeldContentSkip[];
};

/**
 * The state already records this refusal: quarantined on the seed. Its
 * record stays as it is, as a quarantine keeps one it finds.
 */
const quarantineSeedHolds = (
  state: DesiredStateSnapshot | undefined,
  { seed }: GenerationRefusal,
): boolean =>
  state !== undefined &&
  isQuarantinedCanonicalInvalid(state) &&
  state.desiredAction === "upsert" &&
  state.desiredFingerprint === seed.fingerprint &&
  state.desiredIndexId === seed.indexId;

/**
 * A quarantine seed's desired state, written as any desired state is: a
 * changed desired state resets its work, as the database guard requires, and
 * `quarantineRefusedGenerationsTx` blocks it after the write.
 */
const quarantineSeedValues = ({
  subject,
  epoch,
  refusal,
}: {
  subject: CorpusIndexProjectionSubject;
  epoch: bigint;
  refusal: GenerationRefusal;
}) =>
  buildCorpusIndexProjectionDesiredStateValues({
    subject,
    generation: refusal.generation,
    epoch,
    descriptor: refusal.seed,
  });

type QuarantineSeedCandidate = {
  subject: CorpusIndexProjectionSubject;
  refusal: GenerationRefusal;
  state: DesiredStateSnapshot | undefined;
};

/**
 * The quarantine seeds a canonical writer owes: one for each generation owed
 * an upsert its row cannot become, whatever that generation's state holds.
 * A missing state is seeded, so the refusal is recorded and a later
 * derivation finds it; an erasure the row no longer owes is replaced, the
 * desired writer retiring any copy it hid (`readUndoneErasuresTx`); and an
 * upsert derived from an earlier row is replaced, its named copy served until
 * a derived descriptor replaces it, so the requeue that ends the quarantine
 * always leaves work that derives the row again. Passed by:
 * - a state that already holds the seed under quarantine, whose record stays;
 * - a state that names a copy whose cleanup stalled. The database guard
 *   refuses its every write (`corpusProjectionStateNamesStalledCopy`), so it
 *   is logged and left, and the writer's other rows commit; the next writer
 *   of the row seeds it once an operator requeues the cleanup.
 * The caller holds the canonical rows and the states.
 */
const owedQuarantineSeedsTx = async (
  tx: Transaction,
  candidates: readonly QuarantineSeedCandidate[],
): Promise<QuarantineSeedCandidate[]> => {
  const owed = candidates.filter(
    ({ refusal, state }) => !quarantineSeedHolds(state, refusal),
  );
  const named = desiredStateKeys(
    owed.flatMap(({ subject, refusal, state }) =>
      state === undefined
        ? []
        : [
            {
              family: subject.family,
              generation: refusal.generation,
              entityId: subject.entityId,
            },
          ],
    ),
  );
  const stalled =
    named === undefined
      ? new Set<string>()
      : new Set(
          (
            await tx
              .select({
                generation: corpusIndexProjectionStates.generation,
                entityId: corpusIndexProjectionStates.entityId,
              })
              .from(corpusIndexProjectionStates)
              .where(and(named, corpusProjectionStateNamesStalledCopy))
              .limit(owed.length)
          ).map(servedCopyKey),
        );
  return owed.filter(({ subject, refusal }) => {
    if (
      !stalled.has(
        servedCopyKey({
          generation: refusal.generation,
          entityId: subject.entityId,
        }),
      )
    ) {
      return true;
    }
    logCorpusProjectionQuarantineHeld({
      generation: refusal.generation,
      entityId: subject.entityId,
      reason: refusal.invalid.code,
    });
    return false;
  });
};

/**
 * Quarantine each seeded generation once its seed is written, through the one
 * quarantine (`quarantineCanonicalInvalidCorpusProjectionStatesTx`), which
 * blocks that generation's state alone and leaves its desired state as
 * written. Every subject is of `family`, the writer's own. Returns the
 * entities it quarantined a state of.
 */
const quarantineRefusedGenerationsTx = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  seeded: readonly Pick<QuarantineSeedCandidate, "subject" | "refusal">[],
): Promise<ReadonlySet<string>> => {
  if (seeded.some(({ subject }) => subject.family !== family)) {
    return panic(`Corpus projection quarantine left its family: ${family}`);
  }
  const moved = await quarantineCanonicalInvalidCorpusProjectionStatesTx(tx, {
    family,
    refusals: seeded.map(({ subject, refusal }) => ({
      generation: refusal.generation,
      entityId: subject.entityId,
      invalid: refusal.invalid,
    })),
  });
  return new Set(moved.map(({ entityId }) => entityId));
};

/**
 * The quarantine seeds one subject's canonical writer owes
 * (`owedQuarantineSeedsTx`), its states locked by generation as the drain
 * takes them. Nothing is locked when the row derives for every generation.
 */
const subjectQuarantineSeedsTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
  {
    invalid,
    generations,
  }: Pick<
    Awaited<ReturnType<typeof subjectProjectionsTx>>,
    "invalid" | "generations"
  >,
  existing?: readonly DesiredStateSnapshot[],
): Promise<GenerationRefusal[]> => {
  if (invalid.length === 0) {
    return [];
  }
  const states =
    existing ??
    (await lockCorpusProjectionSubjectStates(tx, { ...subject, generations }));
  return (
    await owedQuarantineSeedsTx(
      tx,
      invalid.map((refusal) => ({
        subject,
        refusal,
        state: states.find(
          ({ generation }) => generation === refusal.generation,
        ),
      })),
    )
  ).map(({ refusal }) => refusal);
};

/**
 * What one row owes each generation, from the upsert copies its states hold
 * (`HeldUpserts`): a generation that no longer covers the row owes an erasure
 * only where it holds a copy. An erase-only route of an active generation
 * owes an erasure of a copy held under another route's index (the row moved
 * into the route's jurisdiction, and nothing else would delete the copy in
 * the route it left); a copy in its own index stays, and the content change
 * it does not take is named in `heldSkips` with the copy's desired epoch.
 */
const projectionsFromSnapshot = (
  manifests: readonly ProjectedCorpusIndexGeneration[],
  row: CorpusProjectionRow<CorpusIndexProjectionInput>,
  held: HeldUpserts,
): RowProjections => {
  const erase = { action: "erase" } as const;
  const heldSkips: CorpusIndexHeldContentSkip[] = [];
  const owed = manifests.flatMap(
    (
      projectedGeneration,
    ): (GenerationProjection | RowProjections["invalid"][number])[] => {
      const { generation, manifest } = projectedGeneration;
      if (
        !corpusIndexGenerationCoversJurisdiction(
          projectedGeneration,
          row.jurisdiction,
        )
      ) {
        return held.has(generation) ? [{ generation, descriptor: erase }] : [];
      }
      const outcome = deriveCorpusProjectionRow(manifest, row);
      // A retiring generation, or an erase-only route of an active one,
      // takes erasures only: it owes this row nothing else, so nothing else
      // about the row is its concern. A copy it already holds stays as it is
      // until an erasure removes it. The route is the row's own jurisdiction.
      if (
        corpusIndexGenerationAccepts(projectedGeneration, row.jurisdiction) ===
          "erase-only" &&
        outcome.type !== "erase"
      ) {
        const copy = held.get(generation);
        if (
          copy === undefined ||
          !corpusIndexGenerationHoldsContent(
            projectedGeneration,
            row.jurisdiction,
          )
        ) {
          return [];
        }
        if (
          copy.indexId !==
          corpusProjectionRowIndexId(manifest, row.jurisdiction)
        ) {
          return [{ generation, descriptor: erase }];
        }
        if (outcome.type === "upsert") {
          heldSkips.push({
            generation,
            jurisdiction: row.jurisdiction,
            heldEpoch: copy.epoch,
          });
        }
        return [];
      }
      switch (outcome.type) {
        case "erase":
          return [{ generation, descriptor: erase }];
        case "upsert":
          return [{ generation, descriptor: outcome.descriptor }];
        case "invalid":
          return [
            {
              generation,
              invalid: outcome.invalid,
              seed: corpusProjectionQuarantineSeed(manifest, row.jurisdiction),
            },
          ];
        default:
          outcome satisfies never;
          return panic(`Unhandled row outcome: ${String(outcome)}`);
      }
    },
  );
  return {
    projections: owed.flatMap((entry) =>
      "descriptor" in entry ? [entry] : [],
    ),
    invalid: owed.flatMap((entry) => ("invalid" in entry ? [entry] : [])),
    heldSkips,
  };
};

export const readActiveCorpusProjectionManifest = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  generation: string,
): Promise<CorpusIndexManifest> => {
  const query = tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        eq(corpusIndexGenerations.generation, generation),
        inArray(
          corpusIndexGenerations.status,
          CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
        ),
      ),
    )
    .limit(1);
  const rows = await query;
  const row = rows.at(0);
  if (row === undefined) {
    return panic(
      `Active corpus generation is not registered: ${family}/${generation}`,
    );
  }
  return requireRegisteredCorpusIndexManifest(row);
};

/**
 * Validate an active manifest while joining the transaction-scoped mutation
 * fence. The database triggers enforce the same fence at the write boundary.
 */
export const lockActiveCorpusProjectionManifestForMutation = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  generation: string,
): Promise<CorpusIndexManifest> => {
  await lockCorpusIndexProjectionWriterTx(tx);
  const rows = await tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        eq(corpusIndexGenerations.generation, generation),
        inArray(
          corpusIndexGenerations.status,
          CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
        ),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return panic(
      `Active corpus generation is not registered: ${family}/${generation}`,
    );
  }
  return requireRegisteredCorpusIndexManifest(row);
};

/**
 * Cleanup outlives serving eligibility. Retiring generations can still carry
 * unknown append outcomes, so cleanup verifies their immutable registered
 * manifest without requiring an active lifecycle status.
 */
export const readRegisteredCorpusProjectionManifestForCleanup = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  generation: string,
): Promise<CorpusIndexManifest> => {
  const rows = await tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        eq(corpusIndexGenerations.generation, generation),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return panic(
      `Corpus generation is not registered for cleanup: ${family}/${generation}`,
    );
  }
  return requireRegisteredCorpusIndexManifest(row);
};

/** Validate a registered generation while joining the mutation fence. */
export const lockRegisteredCorpusProjectionManifestForMutation = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  generation: string,
): Promise<CorpusIndexManifest> => {
  await lockCorpusIndexProjectionWriterTx(tx);
  const rows = await tx
    .select()
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, family),
        eq(corpusIndexGenerations.generation, generation),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return panic(
      `Corpus generation is not registered for mutation: ${family}/${generation}`,
    );
  }
  return requireRegisteredCorpusIndexManifest(row);
};

export const buildCorpusIndexProjectionDesiredStateValues = ({
  subject,
  generation,
  epoch,
  descriptor,
}: {
  subject: CorpusIndexProjectionSubject;
  generation: string;
  epoch: bigint;
  descriptor: CorpusIndexProjectionDescriptor;
}): typeof corpusIndexProjectionStates.$inferInsert => ({
  family: subject.family,
  generation,
  entityId: subject.entityId,
  desiredAction: descriptor.action,
  desiredEpoch: epoch,
  desiredFingerprint:
    descriptor.action === "upsert" ? descriptor.fingerprint : null,
  desiredIndexId: descriptor.action === "upsert" ? descriptor.indexId : null,
});

export type DesiredStateKey = Pick<
  typeof corpusIndexProjectionStates.$inferSelect,
  "family" | "generation" | "entityId"
>;

const desiredStateKeys = (keys: readonly DesiredStateKey[]) =>
  anyOf(
    keys.map(({ family, generation, entityId }) =>
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId),
      ),
    ),
  );

/**
 * States this write takes from a desired erasure back to an upsert while they
 * still name a copy. Read before the write, since the write replaces the
 * erasure it is undoing; every desired writer holds the canonical row first,
 * so no other desired write can move these states in between.
 */
const readUndoneErasuresTx = async (
  tx: Transaction,
  values: readonly (typeof corpusIndexProjectionStates.$inferInsert)[],
): Promise<DesiredStateKey[]> => {
  const keys = desiredStateKeys(
    values.filter(({ desiredAction }) => desiredAction === "upsert"),
  );
  if (keys === undefined) {
    return [];
  }
  return await tx
    .select({
      family: corpusIndexProjectionStates.family,
      generation: corpusIndexProjectionStates.generation,
      entityId: corpusIndexProjectionStates.entityId,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        keys,
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "erase"),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
      ),
    );
};

const SERVED_COPY_RETIREMENT_REASONS = {
  undoneErasure: "projection revision retired by an undone erasure",
  legacyUnproven: "projection revision retired as not provably current",
  queryOnlyReplacement:
    "projection revision retired so its replacement can be appended",
} as const;

/**
 * Retire the copy these states name and stop naming it, so the entity is
 * appended anew and never served the retired copy again. The copy is queued
 * for cleanup if it is still `applied`. The caller holds these state rows;
 * the revisions are locked after them, in the projection lock order. Each
 * state is then queued for the append walk: at once where hits carry their
 * revision, otherwise at the instant its retired copy can have settled
 * (`corpusProjectionRetiredRevisionRunnableAt`).
 *
 * Private to this module on purpose: a copy leaves readers only through a
 * canonical change written here (an undone erasure), through the one-off
 * legacy pass (`retireLegacyErasedServedCopiesTx`), or, where hits do not
 * carry their revision, once a canonical change moved the desired upsert to
 * a newer epoch than the copy (`retireReplacedQueryOnlyCopiesTx`). Repairs
 * never reach it.
 */
const retireServedCopiesTx = async (
  tx: Transaction,
  retired: readonly DesiredStateKey[],
  {
    reason,
    readGrace = false,
    testNow,
  }: {
    reason: (typeof SERVED_COPY_RETIREMENT_REASONS)[keyof typeof SERVED_COPY_RETIREMENT_REASONS];
    /**
     * Hold the delete for a replaced copy's read grace too
     * (`corpusProjectionReplacedCopyCleanupNotBefore`): for a copy a reader
     * may still have resolved by name when the retirement commits.
     */
    readGrace?: boolean;
    /** The transition instant; the database clock by default. */
    testNow?: Date | undefined;
  },
): Promise<void> => {
  const keys = desiredStateKeys(retired);
  if (keys === undefined) {
    return;
  }
  const named = await tx
    .select({
      family: corpusIndexProjectionStates.family,
      generation: corpusIndexProjectionStates.generation,
      entityId: corpusIndexProjectionStates.entityId,
      revision: corpusIndexProjectionStates.appliedRevision,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        keys,
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
      ),
    );
  const revisions = named.flatMap(({ revision, ...key }) =>
    revision === null ? [] : [{ ...key, revision }],
  );
  if (revisions.length === 0) {
    return;
  }
  await lockCorpusProjectionRevisionsAfterStates(
    tx,
    revisions.map(({ revision }) => revision),
  );
  const transitionAt = testNow ?? sql<Date>`clock_timestamp()`;
  const generations = Map.groupBy(
    revisions,
    ({ family, generation }) => `${family}/${generation}`,
  );
  for (const group of generations.values()) {
    const first = group.at(0) ?? panic("Empty retired copy group");
    const manifest = requireCorpusIndexManifest(first.family, first.generation);
    const fence = corpusProjectionAcceptedAppendCleanupFence(
      manifest,
      transitionAt,
    );
    // db-await-in-loop: one statement per generation, each with that generation's publish fence
    await transitionBatch({
      tx,
      spec: CORPUS_INDEX_PROJECTION_INTENT_LIFECYCLE,
      ids: group.map(({ revision }) => revision),
      options: {
        to: "cleanup_pending",
        from: ["applied"],
        set: {
          leaseToken: null,
          leaseExpiresAt: null,
          appendPublishBarrierAt: fence.appendPublishBarrierAt,
          cleanupNotBefore: readGrace
            ? corpusProjectionReplacedCopyCleanupNotBefore(
                fence.cleanupNotBefore,
                transitionAt,
              )
            : fence.cleanupNotBefore,
          lastError: reason,
          updatedAt: transitionAt,
        },
      },
      // Bookkeeping on the derived public corpus projection: no tenant data
      // and no actor; the canonical write that changed the desired state is
      // audited.
      recordTransitionAuditEvent: () => undefined,
    });
    const unname = replayWrite(
      corpusIndexProjectionStates,
      {
        appliedAction: null,
        appliedEpoch: null,
        appliedRevision: null,
        appliedFingerprint: null,
        appliedIndexId: null,
        appliedAt: null,
      },
      {
        modifiedAt: {
          column: corpusIndexProjectionStates.updatedAt,
          value: corpusProjectionRetiredRevisionRunnableAt(
            manifest,
            corpusIndexProjectionStates.appliedRevision,
            transitionAt,
          ),
        },
      },
    );
    // audit: skip - applied-state bookkeeping on the derived public corpus projection
    // db-await-in-loop: one statement per generation, each with that generation's settlement bound
    await tx
      .update(corpusIndexProjectionStates)
      .set(unname.set)
      .where(
        and(
          desiredStateKeys(group),
          lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
          lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
          unname.setWhere,
        ),
      );
  }
};

/**
 * The one-off pass over copies an earlier release left served through a
 * recorded erasure and its undo (`retireLegacyUnprovenServedCopiesTx`). It is
 * the only caller outside this module that may retire a named copy, and the
 * ownership registry confines this import to it.
 */
export const retireLegacyErasedServedCopiesTx = async (
  tx: Transaction,
  retired: readonly DesiredStateKey[],
): Promise<void> => {
  await retireServedCopiesTx(tx, retired, {
    reason: SERVED_COPY_RETIREMENT_REASONS.legacyUnproven,
  });
};

type RetireReplacedQueryOnlyCopiesOptions = {
  manifest: CorpusIndexManifest;
  limit: number;
  scopedEntityIds: readonly string[] | null;
  /** The erasure turn's transition instant; the database clock by default. */
  testNow?: Date;
};

/**
 * Erase, then append, where hits do not carry their revision. Readers of such
 * a generation cannot tell two copies of an entity apart, so a replacement is
 * never appended beside the copy a state names (`CORPUS_INDEX_INTENT_APPEND_GATE`),
 * and a copy left named holds its replacement for good. Once the desired
 * upsert has moved to a newer epoch than the named `applied` copy, this
 * retires that copy through the one retirement: it goes to cleanup behind
 * its accepted-append fence and the read grace of a replaced copy, the state
 * stops naming it, and the state is queued for the instant the copy can have
 * settled. The settlement wakes it as soon as the delete lands, and the
 * replacement is appended then. The entity is found by no reader in
 * between, for at most `corpusProjectionReplacementGapBoundMs`. Until the
 * retirement a search still serves the named copy while the newer upsert
 * waits (`corpusCopyStateAnswers`). The read grace keeps the delete from
 * landing under a request that resolved the copy just before it was retired.
 *
 * A blocked state keeps its copy, a quarantined one among them: nothing would
 * deliver its replacement until it is unparked. A generation whose hits carry
 * their revision appends the replacement beside the named copy, so this
 * retires nothing there. At most `limit` states per call, under the grant of
 * the erasure turn that runs it (`advanceCorpusProjectionErasuresTx`): the
 * desired indexes of the backlog split it exactly, the remainder going to
 * those whose oldest state waited longest, each walking its own queue oldest
 * first. A turn costs its share per index and never the whole backlog, and
 * no index waits behind another's.
 */
export const retireReplacedQueryOnlyCopiesTx = async (
  tx: Transaction,
  {
    manifest,
    limit,
    scopedEntityIds,
    testNow,
  }: RetireReplacedQueryOnlyCopiesOptions,
): Promise<string[]> => {
  const retrieval = corpusIndexRevisionRetrieval(manifest);
  switch (retrieval.type) {
    case "stored":
      return [];
    case "query_only":
      break;
    default:
      retrieval satisfies never;
      return panic(`Unhandled revision retrieval: ${String(retrieval)}`);
  }
  if (limit <= 0) {
    return [];
  }
  const desiredIndexIds = await readQueryOnlyReplacementIndexIdsTx(
    tx,
    manifest,
  );
  if (desiredIndexIds.length === 0) {
    return [];
  }
  const result: unknown = await tx.execute(
    corpusProjectionQueryOnlyReplacementClaimQuery(tx, {
      family: manifest.family,
      generation: manifest.generation,
      desiredIndexIds,
      limit,
      scopedEntityIds,
    }),
  );
  const claimed = executedRows(result).map((row): DesiredStateKey =>
    isRecord(row) &&
    row["family"] === manifest.family &&
    row["generation"] === manifest.generation &&
    typeof row["entityId"] === "string"
      ? {
          family: manifest.family,
          generation: manifest.generation,
          entityId: row["entityId"],
        }
      : panic("Replacement claim returned a malformed row"),
  );
  await retireServedCopiesTx(tx, claimed, {
    reason: SERVED_COPY_RETIREMENT_REASONS.queryOnlyReplacement,
    readGrace: true,
    testNow,
  });
  return claimed.map(({ entityId }) => entityId);
};

const readQueryOnlyReplacementIndexIdsTx = async (
  tx: Transaction,
  manifest: CorpusIndexManifest,
): Promise<string[]> => {
  const result: unknown = await tx.execute(
    corpusProjectionQueryOnlyReplacementIndexIdsQuery({
      family: manifest.family,
      generation: manifest.generation,
    }),
  );
  return executedRows(result).map((row) =>
    isRecord(row) && typeof row["index_id"] === "string"
      ? row["index_id"]
      : panic("Replacement backlog index probe returned a malformed row"),
  );
};

/**
 * Why a write of desired state is a canonical change or a repair.
 *
 * - `canonical`: the caller changed the canonical row in this transaction (or
 *   moved its serving generation), so the desired state must follow at once.
 *   An erasure it undoes retires the copy the erasure hid, so the entity is
 *   appended anew and never served the pre-erasure copy again.
 * - `repair`: no canonical change stands behind the write; it only brings
 *   desired state back in line with the canonical rows. A repair never takes
 *   a copy away from readers: the owner holds it first
 *   (`readNamedCopiesTx`), so it never reaches the retirement.
 */
type DesiredStateWriteCause = "canonical" | "repair";

const stateKeyOf = ({ family, generation, entityId }: DesiredStateKey) =>
  JSON.stringify([family, generation, entityId]);

/**
 * The canonical upserts whose states name a copy whose cleanup stalled, each
 * locked: the database guard refuses every write of such a state that keeps
 * naming the copy, so writing one would abort the whole statement and with
 * it the writer's other rows and its canonical change. They are held, logged
 * and left out of the write; the operator requeue of the stall re-derives
 * them (`requeueStalledCorpusProjectionCleanups`). Every state is written
 * whole or not at all, so a held state keeps the desired tuple it had, and
 * its copy stays served until the requeue replaces it.
 *
 * An erasure is never held. Its write stops naming the copy in the same row
 * write (`writeDesiredStates`), which the guard admits because the copy has
 * left `applied`: the state then desires an erasure and names no copy, so no
 * reader accepts the stalled copy from that commit on, and the erasure
 * applies once the requeued cleanup settles. A stall that lands between this
 * read and the write still aborts that one transaction; its retry finds the
 * stall here.
 */
const holdStalledCleanupStatesTx = async (
  tx: Transaction,
  values: readonly (typeof corpusIndexProjectionStates.$inferInsert)[],
): Promise<{
  write: (typeof corpusIndexProjectionStates.$inferInsert)[];
  held: number;
}> => {
  const stalled = await lockCorpusProjectionStatesNamingStalledCopies(
    tx,
    values,
  );
  if (stalled.length === 0) {
    return { write: [...values], held: 0 };
  }
  const erasing = new Set(
    values
      .filter(({ desiredAction }) => desiredAction === "erase")
      .map(stateKeyOf),
  );
  const held = new Set<string>();
  for (const state of stalled) {
    if (erasing.has(stateKeyOf(state))) {
      logCorpusProjectionStalledCopyErased(state);
    } else {
      logCorpusProjectionStalledCleanupHeld(state);
      held.add(stateKeyOf(state));
    }
  }
  return {
    write: values.filter((value) => !held.has(stateKeyOf(value))),
    held: held.size,
  };
};

/**
 * Write desired states. A canonical upsert passes by a state that names a
 * copy whose cleanup stalled (`holdStalledCleanupStatesTx`) and the write
 * returns how many it held; a canonical erasure of such a state is written
 * and stops naming the copy. A repair holds those states before it gets here
 * (`readNamedCopiesTx`).
 */
const writeDesiredStates = async (
  tx: Transaction,
  proposed: readonly (typeof corpusIndexProjectionStates.$inferInsert)[],
  cause: DesiredStateWriteCause,
): Promise<{ held: number }> => {
  if (proposed.length === 0) {
    return { held: 0 };
  }
  const { write: values, held } =
    cause === "canonical"
      ? await holdStalledCleanupStatesTx(tx, proposed)
      : { write: [...proposed], held: 0 };
  if (values.length === 0) {
    return { held };
  }
  const undone = await readUndoneErasuresTx(tx, values);
  if (cause === "repair" && undone.length > 0) {
    return panic(
      "A held repair reached the desired writer with an undone erasure",
    );
  }
  const states = corpusIndexProjectionStates;
  // Judged on the row before this write: once its named copy trails by two
  // changes with other content, an upsert write keeps `desired_at` at the
  // instant that happened, so the legacy pass can tell a copy that fell that
  // far behind before its cutover from one that fell behind after it (see the
  // predicate). A write that turns the state into an erasure stamps its own
  // instant, so the erasure's pending time is its own; the undo that follows
  // it retires the copy here (`readUndoneErasuresTx`).
  const namedCopyTrailsTwoChanges =
    corpusIndexProjectionNamedCopyTrailsTwoChanges({
      desiredAction: states.desiredAction,
      appliedAction: states.appliedAction,
      appliedRevision: states.appliedRevision,
      appliedEpoch: states.appliedEpoch,
      desiredEpoch: states.desiredEpoch,
      appliedFingerprint: states.appliedFingerprint,
      desiredFingerprint: states.desiredFingerprint,
      appliedIndexId: states.appliedIndexId,
      desiredIndexId: states.desiredIndexId,
    });
  const desiredStateUnchanged = sql`(
    ${corpusIndexProjectionStates.desiredAction},
    ${corpusIndexProjectionStates.desiredEpoch},
    ${corpusIndexProjectionStates.desiredFingerprint},
    ${corpusIndexProjectionStates.desiredIndexId}
  ) IS NOT DISTINCT FROM (
    excluded.desired_action,
    excluded.desired_epoch,
    excluded.desired_fingerprint,
    excluded.desired_index_id
  )`;
  // A writer passes a value only for a row it derived, or a quarantine seed
  // that it quarantines after this write (`quarantineRefusedGenerationsTx`),
  // so a state quarantined because its row could not be derived is no longer
  // refused, whether or not the descriptor moved: its work restarts with this
  // write. A changed desired state always resets its work, as the database
  // guard requires.
  const workUnchanged = sql`(${desiredStateUnchanged} AND NOT (${corpusIndexProjectionIsBlocked(corpusIndexProjectionStates.workStatus)} AND ${corpusIndexProjectionStates.lastFailureKind} IS NOT DISTINCT FROM 'canonical_invalid'))`;
  // An erasure over a copy whose cleanup stalled stops naming it in the same
  // row write (`holdStalledCleanupStatesTx`): the guard refuses any write that
  // keeps naming it, and admits un-naming a copy that has left `applied`.
  // Every other write leaves the applied columns as they are.
  const unnamesStalledCopy = sql`(excluded.desired_action = 'erase' AND ${corpusProjectionStateNamesStalledCopy})`;
  const appliedUnlessUnnamed = (column: SQLWrapper) =>
    sql`CASE WHEN ${unnamesStalledCopy} THEN NULL ELSE ${column} END`;
  await tx
    .insert(corpusIndexProjectionStates)
    .values([...values])
    .onConflictDoUpdate({
      target: [
        corpusIndexProjectionStates.family,
        corpusIndexProjectionStates.generation,
        corpusIndexProjectionStates.entityId,
      ],
      ...replayWrite(
        corpusIndexProjectionStates,
        {
          desiredAction: sql`excluded.desired_action`,
          desiredEpoch: sql`excluded.desired_epoch`,
          desiredAt: sql<Date>`CASE WHEN ${desiredStateUnchanged} OR (excluded.desired_action = 'upsert' AND ${namedCopyTrailsTwoChanges}) THEN ${corpusIndexProjectionStates.desiredAt} ELSE statement_timestamp() END`,
          desiredFingerprint: sql`excluded.desired_fingerprint`,
          desiredIndexId: sql`excluded.desired_index_id`,
          workStatus: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.workStatus} ELSE 'eligible' END`,
          retryNotBefore: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.retryNotBefore} ELSE NULL END`,
          failureAttempts: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.failureAttempts} ELSE 0 END`,
          noProgressAttempts: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.noProgressAttempts} ELSE 0 END`,
          appendMode: sql<
            "batchable" | "single"
          >`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.appendMode} ELSE 'batchable' END`,
          appendRequestCap: sql<number>`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.appendRequestCap} ELSE ${CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL}::integer END`,
          lastFailureKind: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.lastFailureKind} ELSE NULL END`,
          lastFailureMessage: sql`CASE WHEN ${workUnchanged} THEN ${corpusIndexProjectionStates.lastFailureMessage} ELSE NULL END`,
          appliedAction: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedAction,
          ),
          appliedEpoch: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedEpoch,
          ),
          appliedRevision: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedRevision,
          ),
          appliedFingerprint: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedFingerprint,
          ),
          appliedIndexId: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedIndexId,
          ),
          appliedAt: appliedUnlessUnnamed(
            corpusIndexProjectionStates.appliedAt,
          ),
        },
        {
          modifiedAt: {
            column: corpusIndexProjectionStates.updatedAt,
            value: sql`statement_timestamp()`,
          },
        },
      ),
    });
  await retireServedCopiesTx(tx, undone, {
    reason: SERVED_COPY_RETIREMENT_REASONS.undoneErasure,
  });
  return { held };
};

/** How a repair would take a named copy away from readers. */
const CORPUS_PROJECTION_SERVED_COPY_RISKS = [
  /** The desired action flips while the state names an upsert copy. */
  "desired_action_change",
  /**
   * A copy queued for cleanup that the projection rows alone still prove
   * restorable would lose that proof, and the cleanup claim would decide it by
   * the erasure records instead.
   */
  "restorable_cleanup",
  /**
   * The named copy's cleanup stalled. The database guard refuses every write
   * of a state that names a stalled revision, so the repair could only abort.
   * No worker transition leaves a stall: an operator's `cleanup_pending` ends
   * this hold.
   *
   * No other cleanup status is a risk of its own. A copy a delete may have
   * reached, or one queued with a recorded reason, is never restored, whatever
   * the desired epoch is; what its cleanup does next does not read the epoch;
   * and readers follow the pointer, which an upsert over an upsert leaves as
   * it is. So moving past such a copy takes nothing from readers, and holding
   * the repair would only keep the entity's other generations behind until
   * cleanup acts.
   */
  "stalled_cleanup",
  /**
   * A copy two changes behind that the legacy pass keeps only because its
   * work is blocked would lose that protection.
   * The pass retires a copy only on a recorded erasure, so a copy with none
   * recorded since its reservation has nothing to lose
   * (`corpusProjectionErasureIsRecorded`, the pass's own rule without its
   * upper bound, so nothing the pass could act on escapes the hold). No
   * erasure can be recorded between this read and the write: a withdrawal
   * takes the canonical row's lock before it writes its record, and the caller
   * holds that lock. One that waited for it records after the write and owes
   * the state an erasure of its own, which the pass never retires through.
   */
  "legacy_retirement",
] as const;
export type CorpusProjectionServedCopyRisk =
  (typeof CORPUS_PROJECTION_SERVED_COPY_RISKS)[number];

const MAX_HELD_COPIES = 16;

/**
 * What a repair did with each named copy of the states it writes. Exhaustive,
 * so a caller can count every kind:
 *
 * - `restored`: a queued copy still provably the one readers are served went
 *   back to `applied` before the repair moved any epoch.
 * - `already_current`: the write costs the copy nothing, so nothing was
 *   needed (a copy a cleanup claim restored first is one). A copy a delete may
 *   have reached is not reported: there is none left to keep.
 * - `held`: the repair was held for it, and nothing was written.
 */
const CORPUS_PROJECTION_SERVED_COPY_OUTCOMES = [
  "restored",
  "already_current",
  "held",
] as const;
export type CorpusProjectionServedCopyOutcome =
  (typeof CORPUS_PROJECTION_SERVED_COPY_OUTCOMES)[number];

type ServedCopyKey = { generation: string; entityId: string };

export type CorpusProjectionServedCopyReport =
  | (ServedCopyKey & { outcome: "restored" })
  | (ServedCopyKey & { outcome: "already_current" })
  | (ServedCopyKey & {
      outcome: "held";
      risk: CorpusProjectionServedCopyRisk;
    });

type CorpusProjectionHeldServedCopy = Extract<
  CorpusProjectionServedCopyReport,
  { outcome: "held" }
>;

/** The named copies a written repair kept for readers, none of them held. */
type CorpusProjectionWrittenServedCopy = Exclude<
  CorpusProjectionServedCopyReport,
  { outcome: "held" }
>;

/** How many named copies ended each way. */
export const countCorpusProjectionServedCopies = (
  reports: readonly CorpusProjectionServedCopyReport[],
): Record<CorpusProjectionServedCopyOutcome, number> => {
  const count = (outcome: CorpusProjectionServedCopyOutcome) =>
    reports.filter((report) => report.outcome === outcome).length;
  return {
    restored: count("restored"),
    already_current: count("already_current"),
    held: count("held"),
  };
};

/**
 * A repair was held before it wrote anything: no desired state, no canonical
 * epoch and no restore moved. It goes through once the copy no longer needs
 * the protection, for example once the outstanding erasure or replacement
 * settles; until then the subject keeps its current desired state.
 */
export class CorpusProjectionServedCopyHold extends TaggedError(
  "CorpusProjectionServedCopyHold",
)<{
  message: string;
  copies: CorpusProjectionHeldServedCopy[];
  omittedCopies: number;
}> {}

/** What a written repair reports beside its desired states. */
export type CorpusProjectionRepairWrite = {
  servedCopies: CorpusProjectionWrittenServedCopy[];
};

type DesiredStateValues =
  readonly (typeof corpusIndexProjectionStates.$inferInsert)[];

/**
 * The named copies of the states this write changes, each with the way the
 * write would take it away from readers, if any: judged on the state before
 * the write (`current`) and as the write leaves it (`next`).
 * The caller holds the canonical rows and the states it writes, as every
 * desired writer does, so neither can move before the write.
 */
const readNamedCopiesTx = async (
  tx: Transaction,
  values: DesiredStateValues,
) => {
  if (values.length === 0) {
    return [];
  }
  const states = corpusIndexProjectionStates;
  const intents = corpusIndexProjectionIntents;
  const proposals = JSON.stringify(
    values.map((value) => ({
      family: value.family,
      generation: value.generation,
      entity_id: value.entityId,
      desired_action: value.desiredAction,
      desired_epoch: value.desiredEpoch.toString(),
      desired_fingerprint: value.desiredFingerprint ?? null,
      desired_index_id: value.desiredIndexId ?? null,
    })),
  );
  const current = {
    desiredAction: states.desiredAction,
    desiredEpoch: states.desiredEpoch,
    desiredFingerprint: states.desiredFingerprint,
    desiredIndexId: states.desiredIndexId,
  };
  const next = {
    desiredAction: sql`proposal.desired_action`,
    desiredEpoch: sql`proposal.desired_epoch`,
    desiredFingerprint: sql`proposal.desired_fingerprint`,
    desiredIndexId: sql`proposal.desired_index_id`,
  };
  const restoreCopy = {
    revisionId: intents.id,
    appliedRevision: states.appliedRevision,
    appliedAction: states.appliedAction,
    appliedEpoch: states.appliedEpoch,
    revisionEpoch: intents.epoch,
    revisionFingerprint: intents.fingerprint,
    revisionIndexId: intents.indexId,
    cleanupAttempts: intents.cleanupAttempts,
    revisionAppliedAt: intents.appliedAt,
    lastError: intents.lastError,
  };
  const stalledCleanup = sql`${intents.status} = 'cleanup_stalled'`;
  const namedCopy = {
    appliedRevision: states.appliedRevision,
    appliedAction: states.appliedAction,
    appliedEpoch: states.appliedEpoch,
    appliedFingerprint: states.appliedFingerprint,
    appliedIndexId: states.appliedIndexId,
  };
  const actionChanges = sql`${states.desiredAction} IS DISTINCT FROM ${next.desiredAction}`;
  const restoreProofLost = sql`(
    ${intents.status} = 'cleanup_pending'
    AND ${corpusIndexProjectionRevisionIsRestorable({ ...restoreCopy, ...current })}
    AND ${corpusIndexProjectionRevisionIsRestorable({ ...restoreCopy, ...next })} IS NOT TRUE
  )`;
  const erasureRecorded = sql`(${sql.join(
    CORPUS_FAMILIES.map(
      (family) => sql`(
        ${states.family} = ${family}
        AND ${corpusProjectionErasureIsRecorded({
          family,
          entityId: states.entityId,
          reservedAt: intents.createdAt,
          before: null,
        })}
      )`,
    ),
    sql` OR `,
  )})`;
  // The legacy pass keeps a copy with a recorded erasure, two changes behind,
  // while its work is blocked; a write that resets the work would hand the
  // copy to it. A state trailing its canonical epoch is no protection: the
  // pass decides it like any other.
  const legacyProtectionLost = sql`(
    ${intents.status} = 'applied'
    AND ${corpusIndexProjectionNamedCopyTrailsTwoChanges({ ...namedCopy, ...current })}
    AND ${corpusIndexProjectionNamedCopyTrailsTwoChanges({ ...namedCopy, ...next })}
    AND ${corpusIndexProjectionIsBlocked(states.workStatus)}
    AND ${erasureRecorded}
  )`;
  const rows = await tx
    .select({
      family: states.family,
      generation: states.generation,
      entityId: states.entityId,
      revisionId: intents.id,
      copyIsIntact: sql<boolean>`${corpusIndexProjectionRevisionCopyIsIntact({
        status: intents.status,
        cleanupAttempts: intents.cleanupAttempts,
      })}`,
      risk: sql<CorpusProjectionServedCopyRisk | null>`CASE
        WHEN ${actionChanges}
          THEN ${"desired_action_change" satisfies CorpusProjectionServedCopyRisk}
        WHEN ${restoreProofLost}
          THEN ${"restorable_cleanup" satisfies CorpusProjectionServedCopyRisk}
        WHEN ${stalledCleanup}
          THEN ${"stalled_cleanup" satisfies CorpusProjectionServedCopyRisk}
        WHEN ${legacyProtectionLost}
          THEN ${"legacy_retirement" satisfies CorpusProjectionServedCopyRisk}
      END`,
    })
    .from(states)
    .innerJoin(intents, eq(intents.id, states.appliedRevision))
    .innerJoin(
      sql`jsonb_to_recordset(${proposals}::text::jsonb) AS proposal(
        family text, generation text, entity_id uuid, desired_action text,
        desired_epoch bigint, desired_fingerprint text, desired_index_id text
      )`,
      sql`proposal.family = ${states.family}::text
        AND proposal.generation = ${states.generation}
        AND proposal.entity_id = ${states.entityId}`,
    )
    .where(lifecycleIs(states.appliedAction, "upsert"))
    .orderBy(asc(states.entityId), asc(states.generation))
    .limit(values.length);
  return rows.map((row) => ({
    ...row,
    risk: row.risk === null ? null : requireServedCopyRisk(row.risk),
  }));
};

type NamedCopy = Awaited<ReturnType<typeof readNamedCopiesTx>>[number];
type ServedCopyAtRisk = NamedCopy & { risk: CorpusProjectionServedCopyRisk };

const copiesAtRisk = (named: readonly NamedCopy[]): ServedCopyAtRisk[] =>
  named.flatMap((copy) =>
    copy.risk === null ? [] : [{ ...copy, risk: copy.risk }],
  );

const servedCopyKey = ({ generation, entityId }: ServedCopyKey) =>
  `${entityId}/${generation}`;

const compareServedCopyKeys = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

/**
 * The hold for these copies. A copy found at risk before a rolled-back
 * restore keeps its first risk unless the re-run guard found another.
 */
const servedCopyHold = (
  ...findings: readonly (readonly ServedCopyAtRisk[])[]
) => {
  const held = new Map<string, CorpusProjectionHeldServedCopy>();
  for (const finding of findings) {
    for (const { generation, entityId, risk } of finding) {
      held.set(servedCopyKey({ generation, entityId }), {
        generation,
        entityId,
        outcome: "held",
        risk,
      });
    }
  }
  // The guard's own order: by entity, then generation.
  const copies = [...held.entries()]
    .toSorted(([left], [right]) => compareServedCopyKeys(left, right))
    .map(([, copy]) => copy);
  return Result.err(
    new CorpusProjectionServedCopyHold({
      message: `Corpus projection repair held: ${copies.length} named copies would leave readers`,
      copies: copies.slice(0, MAX_HELD_COPIES),
      omittedCopies: Math.max(0, copies.length - MAX_HELD_COPIES),
    }),
  );
};

const requireServedCopyRisk = (value: string): CorpusProjectionServedCopyRisk =>
  CORPUS_PROJECTION_SERVED_COPY_RISKS.find((risk) => risk === value) ??
  panic(`Unknown served-copy risk: ${value}`);

/**
 * The desired writer for a repair: a write no canonical change stands behind.
 * It holds the whole write, canonical epochs included, when any of it would
 * take a named copy away from readers (`CORPUS_PROJECTION_SERVED_COPY_RISKS`),
 * so a repair that runs first can never retire or expose a copy that a later
 * one would have protected, and none skips another's protection. Every
 * repair, in this repository or outside it, writes through this function or
 * through `reconcileCorpusProjectionDesiredStateTx`. The caller holds the
 * canonical rows and the states it writes.
 *
 * One risk it resolves instead of holding: a queued copy the projection rows
 * alone still prove restorable (`restorable_cleanup`). When that is every
 * risk the write carries, the writer restores those copies first, before any
 * epoch moves, through the claim's own transition
 * (`restoreQueuedNamedCopiesTx`), then runs the whole guard again over every
 * generation it writes. Only a clean second guard lets the write through;
 * otherwise the restores roll back with it and the write is held as before.
 * Any other risk (an action change, which covers an erasure and its undo, a
 * copy whose cleanup stalled, or one the legacy pass would take) holds the
 * write without restoring anything. A queued copy that lost that proof before
 * the repair is no risk of its own: the repair takes nothing more from it, and
 * the claim decides it by the erasure records.
 */
export const writeRepairedCorpusProjectionDesiredStatesTx = async (
  tx: Transaction,
  {
    epochs,
    values,
  }: {
    epochs: CanonicalProjectionEpochUpdate | null;
    values: DesiredStateValues;
  },
): Promise<
  Result<CorpusProjectionRepairWrite, CorpusProjectionServedCopyHold>
> => {
  const write = async (writer: Transaction) => {
    if (epochs !== null) {
      await setCanonicalProjectionEpoch(writer, epochs);
    }
    await writeDesiredStates(writer, values, "repair");
  };
  const named = await readNamedCopiesTx(tx, values);
  const atRisk = copiesAtRisk(named);
  const alreadyCurrent = named.flatMap(
    ({ generation, entityId, risk, copyIsIntact }) =>
      risk === null && copyIsIntact
        ? [{ generation, entityId, outcome: "already_current" } as const]
        : [],
  );
  if (atRisk.length === 0) {
    await write(tx);
    return Result.ok({ servedCopies: alreadyCurrent });
  }
  if (atRisk.some(({ risk }) => risk !== "restorable_cleanup")) {
    return servedCopyHold(atRisk);
  }
  let held: ServedCopyAtRisk[] | undefined;
  const attempted = await Result.tryPromise(
    async () =>
      await withAggregateSavepoint(tx, async (savepoint) => {
        const unrestored = new Set(
          await restoreQueuedNamedCopiesTx(savepoint, atRisk),
        );
        const stillAtRisk = copiesAtRisk(
          await readNamedCopiesTx(savepoint, values),
        );
        if (unrestored.size > 0 || stillAtRisk.length > 0) {
          held = [
            ...atRisk.filter(({ revisionId }) => unrestored.has(revisionId)),
            ...stillAtRisk,
          ];
          savepoint.rollback();
        }
        await write(savepoint);
      }),
  );
  if (attempted.isOk()) {
    return Result.ok({
      servedCopies: [
        ...atRisk.map(
          ({ generation, entityId }) =>
            ({ generation, entityId, outcome: "restored" }) as const,
        ),
        ...alreadyCurrent,
      ],
    });
  }
  if (
    held !== undefined &&
    attempted.error.cause instanceof TransactionRollbackError
  ) {
    return servedCopyHold(atRisk, held);
  }
  return abortTransaction(attempted.error.cause);
};

type DesiredStateSnapshot = {
  generation: string;
  desiredAction: "upsert" | "erase";
  desiredEpoch: bigint;
  desiredFingerprint: string | null;
  desiredIndexId: string | null;
  workStatus: (typeof corpusIndexProjectionStates.$inferSelect)["workStatus"];
  lastFailureKind: (typeof corpusIndexProjectionStates.$inferSelect)["lastFailureKind"];
};

/**
 * A state quarantined because its row could not become projection input. A
 * writer that has just derived the row's descriptor proves that no longer
 * holds, so it rewrites the state even when the descriptor is the one the
 * state already desires, and the write returns it to the queue
 * (`writeDesiredStates`).
 */
const isQuarantinedCanonicalInvalid = (
  state: Pick<DesiredStateSnapshot, "workStatus" | "lastFailureKind">,
): boolean =>
  state.workStatus === "blocked" &&
  state.lastFailureKind === "canonical_invalid";

/**
 * Whether a generation's desired state already holds what the canonical row
 * derives for it. One rule for every reader that asks: reconciliation, the
 * seeding of one generation, and any sweep comparing desired state with the
 * canonical rows (import this; never restate it).
 *
 * Content decides: the action, and for an upsert the fingerprint and index.
 * The desired epoch orders one generation's revisions of the entity; the
 * canonical row's epoch is never behind any of them, and a generation whose
 * content did not change is not drifted for trailing it.
 */
export const corpusProjectionDesiredStateHolds = (
  state: Pick<
    DesiredStateSnapshot,
    "desiredAction" | "desiredEpoch" | "desiredFingerprint" | "desiredIndexId"
  >,
  canonicalEpoch: bigint,
  descriptor: CorpusIndexProjectionDescriptor,
): boolean =>
  state.desiredEpoch <= canonicalEpoch &&
  state.desiredAction === descriptor.action &&
  state.desiredFingerprint ===
    (descriptor.action === "upsert" ? descriptor.fingerprint : null) &&
  state.desiredIndexId ===
    (descriptor.action === "upsert" ? descriptor.indexId : null);

/**
 * Advance one canonical mutation across every active final generation. The
 * caller must invoke this inside the same transaction that changed the
 * projection-relevant canonical fields.
 */
export const advanceCorpusProjectionDesiredStateTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<{ epoch: bigint; generationCount: number }> => {
  const locked = await lockProjectionInput(tx, subject);
  const owed = await subjectProjectionsTx(tx, subject, locked);
  const seeds = await subjectQuarantineSeedsTx(tx, subject, owed);
  const { projections } = owed;
  if (projections.length === 0 && seeds.length === 0) {
    return { epoch: locked.epoch, generationCount: 0 };
  }

  const epoch = locked.epoch + 1n;
  await setCanonicalProjectionEpoch(tx, projectionEpochUpdate(subject, epoch));
  await writeDesiredStates(
    tx,
    [
      ...projections.map(({ generation, descriptor }) =>
        buildCorpusIndexProjectionDesiredStateValues({
          subject,
          generation,
          epoch,
          descriptor,
        }),
      ),
      ...seeds.map((refusal) =>
        quarantineSeedValues({ subject, epoch, refusal }),
      ),
    ],
    "canonical",
  );
  await quarantineRefusedGenerationsTx(
    tx,
    subject.family,
    seeds.map((refusal) => ({ subject, refusal })),
  );
  logCorpusIndexStaleHeldCopies(
    staleHeldSkips(owed.heldSkips, { from: locked.epoch, to: epoch }),
  );
  return { epoch, generationCount: projections.length };
};

type ReconcileProjectionPlanOptions = {
  subject: CorpusIndexProjectionSubject;
  currentEpoch: bigint;
  existing: readonly (DesiredStateSnapshot & { generation: string })[];
  projections: readonly GenerationProjection[];
  /**
   * The quarantine seeds a canonical writer owes (`owedQuarantineSeedsTx`),
   * written beside the projections at the same epoch; a repair owes none.
   */
  seeds?: readonly GenerationRefusal[];
  /**
   * Generations whose state names a copy whose cleanup stalled: a canonical
   * write passes their upserts by (`holdStalledCleanupStatesTx`). Every
   * canonical plan reads them from its locked states (`stalledGenerationsOf`);
   * a repair, held whole on such a state before it writes, passes none.
   */
  passedBy: ReadonlySet<string>;
};

const PASSES_NONE: ReadonlySet<string> = new Set();

/** The generations among a subject's locked states that name a stalled copy. */
const stalledGenerationsOf = (
  existing: readonly { generation: string; namesStalledCopy: boolean }[],
): ReadonlySet<string> =>
  new Set(
    existing.flatMap(({ generation, namesStalledCopy }) =>
      namesStalledCopy ? [generation] : [],
    ),
  );

const reconcileProjectionPlan = ({
  subject,
  currentEpoch,
  existing,
  projections,
  seeds = [],
  passedBy,
}: ReconcileProjectionPlanOptions) => {
  const byGeneration = new Map(
    existing.map((state) => [state.generation, state]),
  );
  // A state the write will pass by keeps its old tuple, so it reads as drift
  // on every write until its cleanup is requeued. Counted, that drift would
  // move every other generation to a new epoch on each canonical write, and
  // each move resets that generation's work: a new revision, a new append and
  // a delete of the copy it replaces, for content that did not change. It
  // moves nothing: only drift the write can apply moves the epoch.
  const existingDrifted = [
    ...projections,
    ...seeds.map(({ generation, seed }) => ({ generation, descriptor: seed })),
  ].some(({ generation, descriptor }) => {
    const state = byGeneration.get(generation);
    return (
      state !== undefined &&
      !(passedBy.has(generation) && descriptor.action !== "erase") &&
      !corpusProjectionDesiredStateHolds(state, currentEpoch, descriptor)
    );
  });

  let epoch = currentEpoch;
  if (existingDrifted || epoch === 0n) {
    epoch += 1n;
  }

  // Only the generations whose content changed move to the new epoch. A
  // generation that still holds keeps its tuple and trails, so a change one
  // generation owes (an erasure after a jurisdiction flip, a new projector)
  // never re-appends the copies the others already serve. Its leases fence
  // on its own desired epoch, which its revisions carry.
  const values = projections
    .filter(({ generation, descriptor }) => {
      const state = byGeneration.get(generation);
      return (
        state === undefined ||
        !corpusProjectionDesiredStateHolds(state, epoch, descriptor) ||
        isQuarantinedCanonicalInvalid(state)
      );
    })
    .map(
      ({
        generation,
        descriptor,
      }): typeof corpusIndexProjectionStates.$inferInsert =>
        buildCorpusIndexProjectionDesiredStateValues({
          subject,
          generation,
          epoch,
          descriptor,
        }),
    );
  return {
    epoch,
    values: [
      ...values,
      ...seeds.map((refusal) =>
        quarantineSeedValues({ subject, epoch, refusal }),
      ),
    ],
  };
};

type ReconcileOutcome = {
  epoch: bigint;
  changed: boolean;
  generationCount: number;
  /** The named copies the repair kept for readers (`CorpusProjectionRepairWrite`). */
  servedCopies: CorpusProjectionWrittenServedCopy[];
};

/**
 * One subject's reconciliation plan, read under its canonical and state
 * locks: the epoch every owed generation moves to, the values that move, and
 * what the row owes (`owed`). A repair moves its `invalid` generations
 * nowhere; a canonical writer (`quarantine`) writes their quarantine seeds
 * (`seeds`, `owedQuarantineSeedsTx`) among the values.
 */
const planSubjectReconciliationTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
  { quarantine }: { quarantine: boolean },
) => {
  const locked = await lockProjectionInput(tx, subject);
  const owed = await subjectProjectionsTx(tx, subject, locked);
  const { projections, generations } = owed;
  const noValues: DesiredStateValues = [];
  const noSeeds: GenerationRefusal[] = [];
  const unwritten = {
    locked,
    generationCount: 0,
    epoch: locked.epoch,
    values: noValues,
    owed,
    seeds: noSeeds,
  };
  if (projections.length === 0 && (!quarantine || owed.invalid.length === 0)) {
    return unwritten;
  }

  const existing = await lockCorpusProjectionSubjectStates(tx, {
    ...subject,
    generations,
  });
  const seeds = quarantine
    ? await subjectQuarantineSeedsTx(tx, subject, owed, existing)
    : [];
  if (projections.length === 0 && seeds.length === 0) {
    return unwritten;
  }
  // A canonical write passes by a state naming a stalled copy
  // (`holdStalledCleanupStatesTx`); a repair is held whole on one before it
  // writes (`readNamedCopiesTx`), so only the canonical plan reads them.
  const passedBy = quarantine ? stalledGenerationsOf(existing) : PASSES_NONE;
  const { epoch, values } = reconcileProjectionPlan({
    subject,
    currentEpoch: locked.epoch,
    existing,
    projections,
    seeds,
    passedBy,
  });
  return {
    locked,
    generationCount: projections.length,
    epoch,
    values,
    owed,
    seeds,
  };
};

/**
 * Repair or seed desired state from authoritative corpus rows, with no
 * canonical change behind it. Plane may call this from bounded sweeps after a
 * projector or source-policy change; exact matches are a fixed point and
 * therefore do not manufacture new epochs. A repair that would take a named
 * copy away from readers is held whole, canonical epoch included
 * (`writeRepairedCorpusProjectionDesiredStatesTx`). A row owed an upsert it
 * cannot become still gets every erasure it owes, and is returned `invalid`
 * for the caller to quarantine, as the batch repair returns it.
 */
export const reconcileCorpusProjectionDesiredStateTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<
  Result<
    ReconcileOutcome & {
      invalid?: CorpusProjectionCanonicalInvalid;
      /** Each refusing generation's own refusal, keyed by generation. */
      refusals?: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
    },
    CorpusProjectionServedCopyHold
  >
> => {
  const { locked, generationCount, epoch, values, owed } =
    await planSubjectReconciliationTx(tx, subject, { quarantine: false });
  const refused = owed.invalid.at(0);
  const written = await writeRepairedCorpusProjectionDesiredStatesTx(tx, {
    epochs:
      epoch === locked.epoch ? null : projectionEpochUpdate(subject, epoch),
    values,
  });
  if (written.isErr()) {
    return Result.err(written.error);
  }
  logCorpusIndexStaleHeldCopies(
    staleHeldSkips(owed.heldSkips, { from: locked.epoch, to: epoch }),
  );
  return Result.ok({
    epoch,
    changed: values.length > 0,
    generationCount,
    servedCopies: written.value.servedCopies,
    ...(refused === undefined
      ? {}
      : {
          invalid: refused.invalid,
          refusals: refusalsByGeneration(owed.invalid),
        }),
  });
};

type CaseLawProjectionTextRefresh =
  | { type: "refreshed"; epoch: bigint; generationCount: number }
  | { type: "stale" }
  | { type: "no-eligible-projection" };

/**
 * Rebuild a decision whose captured payload yields different indexed text.
 * The observed epoch and hash fence the plan against concurrent writes and
 * make a successful plan entry safe to retry. An applied upsert that still
 * matches its desired and canonical descriptor gets a fresh epoch with the
 * same digest. Pending work will use the current projection when it runs.
 */
export const refreshCaseLawProjectionTextTx = async (
  tx: Transaction,
  {
    decisionId,
    expectedEpoch,
    expectedContentHash,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    expectedEpoch: bigint;
    expectedContentHash: string;
  },
): Promise<
  Result<CaseLawProjectionTextRefresh, CorpusProjectionServedCopyHold>
> => {
  const subject = { family: "case_law", entityId: decisionId } as const;
  const locked = await Result.tryPromise({
    try: async () => await lockCaseLawProjectionInput(tx, subject),
    catch: (cause) => cause,
  });
  if (locked.isErr()) {
    return locked.error instanceof CorpusIndexProjectionSubjectMissingError
      ? Result.ok({ type: "stale" })
      : abortTransaction(locked.error);
  }
  const gate = locked.value.row.gate();
  if (
    !gate.ok ||
    gate.value.contentHash !== expectedContentHash ||
    locked.value.epoch !== expectedEpoch
  ) {
    return Result.ok({ type: "stale" });
  }

  const owed = await subjectProjectionsTx(tx, subject, locked.value);
  const upserts = owed.projections.filter(
    ({ descriptor }) => descriptor.action === "upsert",
  );
  if (upserts.length === 0) {
    return Result.ok({ type: "no-eligible-projection" });
  }
  const states = await lockCorpusProjectionRepairStates(tx, {
    family: subject.family,
    entityIds: [decisionId],
    generations: upserts.map(({ generation }) => generation),
  });
  const existing = new Map(states.map((state) => [state.generation, state]));
  const epoch = expectedEpoch + 1n;
  const values = upserts.flatMap(({ generation, descriptor }) => {
    const state = existing.get(generation);
    if (
      state?.appliedAction !== "upsert" ||
      state.appliedEpoch !== state.desiredEpoch ||
      state.appliedFingerprint !== state.desiredFingerprint ||
      state.appliedIndexId !== state.desiredIndexId ||
      !corpusProjectionDesiredStateHolds(state, expectedEpoch, descriptor)
    ) {
      return [];
    }
    return [
      buildCorpusIndexProjectionDesiredStateValues({
        subject,
        generation,
        epoch,
        descriptor,
      }),
    ];
  });
  if (values.length === 0) {
    return Result.ok({ type: "no-eligible-projection" });
  }

  const written = await writeRepairedCorpusProjectionDesiredStatesTx(tx, {
    epochs: projectionEpochUpdate(subject, epoch),
    values,
  });
  return written.map(() => ({
    type: "refreshed",
    epoch,
    generationCount: values.length,
  }));
};

/**
 * Reconcile in the transaction that changed the canonical row: the desired
 * state follows the change at once, an undone erasure included. A generation
 * owed an upsert the row cannot become is written its seed
 * (`owedQuarantineSeedsTx`) and quarantined on it after the write
 * (`quarantineRefusedGenerationsTx`).
 */
const synchronizeCorpusProjectionDesiredStateTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
): Promise<{ held: number }> => {
  const { locked, epoch, values, seeds, owed } =
    await planSubjectReconciliationTx(tx, subject, { quarantine: true });
  if (epoch !== locked.epoch) {
    await setCanonicalProjectionEpoch(
      tx,
      projectionEpochUpdate(subject, epoch),
    );
  }
  const written = await writeDesiredStates(tx, values, "canonical");
  await quarantineRefusedGenerationsTx(
    tx,
    subject.family,
    seeds.map((refusal) => ({ subject, refusal })),
  );
  logCorpusIndexStaleHeldCopies(
    staleHeldSkips(owed.heldSkips, { from: locked.epoch, to: epoch }),
  );
  return written;
};

/**
 * Reconcile after a canonical mutation while retaining its source-lock proof.
 * Returns how many of the subject's states it held on a stalled cleanup
 * (`holdStalledCleanupStatesTx`).
 */
export const synchronizeLockedCorpusProjectionDesiredStateTx = async (
  tx: Transaction,
  {
    lock,
    subject,
  }: {
    lock: ActiveCorpusProjectionSourceLock;
    subject: CorpusIndexProjectionSubject;
  },
): Promise<{ held: number }> => {
  if (lock.family !== subject.family) {
    return panic(
      `Corpus projection source lock family ${lock.family} cannot synchronize ${subject.family}`,
    );
  }
  return await synchronizeCorpusProjectionDesiredStateTx(tx, subject);
};

/**
 * What requeueing one stalled cleanup did to its subject:
 * - `rederived`: requeued, and the subject's desired state re-derived from
 *   its row;
 * - `requeued`: requeued; no active projection or canonical row to derive
 *   from;
 * - `not_stalled`: no longer stalled, someone requeued it first. Nothing
 *   written.
 */
export type StalledCleanupRequeueOutcome =
  StalledCleanupRequeue<unknown>["outcome"];

/** One stalled cleanup's requeue, with what `requeue` reported of it. */
export type StalledCleanupRequeue<R> =
  | { outcome: "rederived" | "requeued"; requeued: R }
  | { outcome: "not_stalled" };

/**
 * Requeue a stalled cleanup of `generation` and re-derive the one subject
 * whose state may name it (the applied revision is unique across states), in
 * one transaction and in the projection lock order: the source, the
 * canonical row (when it still exists), the writer fence, then the subject's
 * states in every projected generation and in `generation`, all before
 * `requeue` locks and moves the revision out of `cleanup_stalled` (intents
 * come last). The re-derivation then finds its row and states already held
 * and takes no lock out of order, and the database guard lets the state's
 * write past. A canonical upsert held on the stall
 * (`holdStalledCleanupStatesTx`) left the state at its old desired tuple;
 * this write brings it to the row. `requeue` returns null when the revision
 * is no longer stalled, and nothing is written then.
 */
export const synchronizeAfterStalledCleanupRequeueTx = async <R>(
  tx: Transaction,
  {
    subject,
    generation,
    requeue,
  }: {
    subject: CorpusIndexProjectionSubject;
    generation: string;
    requeue: (tx: Transaction) => Promise<R | null>;
  },
): Promise<StalledCleanupRequeue<R>> => {
  // A missing row raises before any statement fails, so the transaction
  // stays usable for the requeue alone.
  const lock = await Result.tryPromise({
    try: async () => await lockActiveCorpusProjectionSourceTx(tx, subject),
    catch: (cause) => cause,
  });
  if (
    lock.isErr() &&
    !(lock.error instanceof CorpusIndexProjectionSubjectMissingError)
  ) {
    return abortTransaction(lock.error);
  }
  const derives = lock.isOk() && lock.value !== null;
  let generations = [generation];
  if (derives) {
    await lockProjectionInput(tx, subject);
    const manifests = await projectionManifests(tx, subject.family);
    generations = [
      ...new Set([
        generation,
        ...manifests.map((manifest) => manifest.generation),
      ]),
    ];
  } else {
    await lockCorpusIndexProjectionWriterTx(tx);
  }
  await lockCorpusProjectionSubjectStates(tx, { ...subject, generations });
  const requeued = await requeue(tx);
  if (requeued === null) {
    return { outcome: "not_stalled" };
  }
  if (!derives) {
    return { outcome: "requeued", requeued };
  }
  await synchronizeCorpusProjectionDesiredStateTx(tx, subject);
  return { outcome: "rederived", requeued };
};

/**
 * Seed one newly registered generation without invalidating existing ones.
 * The generation comes from the owner's read, as for every writer; one that
 * is erase-only for the row's jurisdiction is refused, since it takes no new
 * content and keeps only what it already holds.
 */
export const ensureCorpusProjectionDesiredStateTx = async (
  tx: Transaction,
  subject: CorpusIndexProjectionSubject,
  generation: string,
): Promise<{ epoch: bigint; created: boolean }> => {
  const locked = await lockProjectionInput(tx, subject);
  await lockCorpusIndexProjectionWriterTx(tx);
  const projected = (await projectionManifests(tx, subject.family)).find(
    (candidate) => candidate.generation === generation,
  );
  if (
    projected === undefined ||
    !corpusIndexGenerationTakesContent(projected)
  ) {
    return panic(
      `Active corpus generation is not registered: ${subject.family}/${generation}`,
    );
  }
  if (
    corpusIndexGenerationAccepts(projected, locked.row.jurisdiction) ===
    "erase-only"
  ) {
    return panic(
      `${subject.family}/${generation} is erase-only for ${locked.row.jurisdiction}; it takes no seeded state`,
    );
  }
  const { manifest } = projected;
  const outcome = deriveCorpusProjectionRow(manifest, locked.row);
  if (outcome.type === "invalid") {
    return refuseInvalidSubject(subject, outcome.invalid);
  }
  const descriptor: CorpusIndexProjectionDescriptor =
    outcome.type === "erase" ? { action: "erase" } : outcome.descriptor;
  const existing = await tx
    .select({
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
      desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, subject.family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, subject.entityId),
      ),
    )
    .limit(1)
    .for("update");
  const existingState = existing.at(0);
  if (existingState !== undefined) {
    if (
      !corpusProjectionDesiredStateHolds(
        existingState,
        locked.epoch,
        descriptor,
      )
    ) {
      return panic(
        `Existing corpus desired state does not match canonical input: ${subject.family}/${generation}/${subject.entityId}`,
      );
    }
    return { epoch: locked.epoch, created: false };
  }

  const epoch = locked.epoch === 0n ? 1n : locked.epoch;
  if (epoch !== locked.epoch) {
    await setCanonicalProjectionEpoch(
      tx,
      projectionEpochUpdate(subject, epoch),
    );
  }
  await writeDesiredStates(
    tx,
    [
      buildCorpusIndexProjectionDesiredStateValues({
        subject,
        generation,
        epoch,
        descriptor,
      }),
    ],
    "canonical",
  );
  return { epoch, created: true };
};

/**
 * Owe an erasure to one decision a generation still holds although the
 * jurisdiction-serving pointer moved readers to another generation. Run after
 * the gated flip (`case-law-serving-flip.ts`).
 *
 * Only this generation's state changes, and the canonical epoch is left alone:
 * the generation that now serves the decision keeps its applied copy exactly
 * as it is, so no reader sees the decision leave and return. The existing
 * erasure path then deletes the old copy from the old index.
 */
export const eraseServedElsewhereDesiredStateTx = async (
  tx: Transaction,
  subject: Extract<CorpusIndexProjectionSubject, { family: "case_law" }>,
  generation: string,
): Promise<{ changed: boolean }> => {
  const locked = await lockProjectionInput(tx, subject);
  const manifest = await lockActiveCorpusProjectionManifestForMutation(
    tx,
    subject.family,
    generation,
  );
  // Only an erasure is owed here, and it is decided before the row's shape
  // is: a row that cannot become input still leaves this generation.
  if (deriveCorpusProjectionRow(manifest, locked.row).type !== "erase") {
    return { changed: false };
  }
  const descriptor = { action: "erase" } as const;
  const state = (
    await tx
      .select({
        desiredAction: corpusIndexProjectionStates.desiredAction,
        desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.family, subject.family),
          eq(corpusIndexProjectionStates.generation, generation),
          eq(corpusIndexProjectionStates.entityId, subject.entityId),
        ),
      )
      .limit(1)
  ).at(0);
  if (state === undefined || state.desiredAction === "erase") {
    return { changed: false };
  }
  await writeDesiredStates(
    tx,
    [
      buildCorpusIndexProjectionDesiredStateValues({
        subject,
        generation,
        epoch: state.desiredEpoch,
        descriptor,
      }),
    ],
    "canonical",
  );
  return { changed: true };
};

/** A transaction holds at most this many canonical projection locks. */
export const CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE = 32;

type SynchronizeCaseLawProjectionBatchOptions = {
  lock: ActiveCorpusProjectionSourceLock;
  sourceId: SafeId<"caseLawSource">;
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/** What a source batch's derivation quarantined and held. */
export type CaseLawProjectionBatchDerivation = {
  /** Decisions with a generation quarantined on its seed by this batch. */
  quarantined: number;
  /**
   * States the write passed by because they name a copy whose cleanup
   * stalled (`holdStalledCleanupStatesTx`).
   */
  held: number;
};

/**
 * Reconcile a bounded source batch with set-based reads and writes. A
 * decision owed an upsert its row cannot become in some generation gets
 * every erasure and upsert it owes the others, and that generation alone is
 * written its seed (`owedQuarantineSeedsTx`) and quarantined on it after the
 * write (`quarantineRefusedGenerationsTx`); the rest of the batch is written
 * as if it were not there.
 */
export const deriveLockedCaseLawProjectionBatchTx = async (
  tx: Transaction,
  { lock, sourceId, decisionIds }: SynchronizeCaseLawProjectionBatchOptions,
): Promise<CaseLawProjectionBatchDerivation> => {
  if (
    lock.family !== "case_law" ||
    decisionIds.length > CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE
  ) {
    return panic("Invalid case-law projection repair batch");
  }
  if (decisionIds.length === 0) {
    return { quarantined: 0, held: 0 };
  }
  const source = (
    await tx
      .select({ descriptor: caseLawSources.descriptor })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .limit(1)
  ).at(0);
  if (source === undefined) {
    return panic("Projection repair source disappeared");
  }
  const rows = await lockCaseLawProjectionRepairRows(tx, {
    decisions: caseLawDecisions,
    sourceIds: [sourceId],
    decisionIds,
  });
  const ids = rows.map(({ documentId }) => documentId);
  if (ids.length !== decisionIds.length) {
    return panic("Projection repair subject disappeared");
  }
  const { identifiersByDecision: byDecision, invalid: anomalies } =
    groupCaseLawIdentifiersByDecision(
      ids,
      await lockCaseLawProjectionRepairIdentifiers(tx, ids),
    );
  const provisionKeys = await readCaseLawProvisionKeys(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const courtSentences = await readCaseLawCourtSentences(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const vacated = await readCaseLawJurisdictionVacatedTx(
    tx,
    rows.map(({ jurisdiction }) => jurisdiction),
  );
  const rankingSignals = await readCaseLawRankingSignals(tx, ids);
  const manifests = await projectionManifests(tx, "case_law");
  const states = await lockCorpusProjectionRepairStates(tx, {
    family: "case_law",
    entityIds: ids,
    generations: manifests.map(({ generation }) => generation),
  });
  const owedRows = rows.map((row) => {
    const existing = states.filter(
      ({ entityId }) => entityId === row.documentId,
    );
    const owed = projectionsFromSnapshot(
      manifests,
      caseLawProjectionRow(
        {
          ...row,
          identifiers:
            byDecision.get(row.documentId) ??
            panic("Projection repair identifiers missing"),
          courtSentences:
            courtSentences.get(row.documentId) ??
            panic("Projection repair court sentences missing"),
          provisionKeys:
            provisionKeys.get(row.documentId) ??
            panic("Projection repair provision keys missing"),
          rankingSignals:
            rankingSignals.get(row.documentId) ??
            panic("Projection repair ranking signals missing"),
          vacatedFrom: vacated.get(row.jurisdiction) ?? null,
          sourceDescriptor: source.descriptor,
        },
        anomalies.get(row.documentId),
      ),
      heldUpsertsOf(existing),
    );
    return {
      row,
      subject: { family: "case_law", entityId: row.documentId } as const,
      existing,
      owed,
    };
  });
  // Every refused generation of the batch is judged in one read, each by the
  // exact generation that refused it.
  const seeded = await owedQuarantineSeedsTx(
    tx,
    owedRows.flatMap(({ subject, existing, owed }) =>
      owed.invalid.map((refusal) => ({
        subject,
        refusal,
        state: existing.find(
          ({ generation }) => generation === refusal.generation,
        ),
      })),
    ),
  );
  const values: (typeof corpusIndexProjectionStates.$inferInsert)[] = [];
  const advanced: { id: SafeId<"caseLawDecision">; epoch: bigint }[] = [];
  const staleHeld: CorpusIndexHeldContentSkip[] = [];
  for (const { row, subject, existing, owed } of owedRows) {
    const { projections } = owed;
    const seeds = seeded.flatMap((candidate) =>
      candidate.subject.entityId === row.documentId ? [candidate.refusal] : [],
    );
    if (projections.length === 0 && seeds.length === 0) {
      continue;
    }
    const plan = reconcileProjectionPlan({
      subject,
      currentEpoch: row.projectionEpoch,
      existing,
      projections,
      seeds,
      passedBy: stalledGenerationsOf(existing),
    });
    if (plan.epoch !== row.projectionEpoch) {
      advanced.push({ id: row.documentId, epoch: plan.epoch });
    }
    pushEach(values, plan.values);
    pushEach(
      staleHeld,
      staleHeldSkips(owed.heldSkips, {
        from: row.projectionEpoch,
        to: plan.epoch,
      }),
    );
  }

  await setCanonicalProjectionEpoch(tx, {
    family: "case_law",
    epochs: advanced,
  });
  const { held } = await writeDesiredStates(tx, values, "canonical");
  const quarantined = await quarantineRefusedGenerationsTx(
    tx,
    "case_law",
    seeded,
  );
  logCorpusIndexStaleHeldCopies(staleHeld);
  return { quarantined: quarantined.size, held };
};

/** A transaction holds at most this many canonical projection locks. */
export const CORPUS_PROJECTION_REPAIR_BATCH_SIZE =
  CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE;

/**
 * What one subject of a batch repair came to. A subject whose write would take
 * a named copy away from readers is `at_risk`: the batch writes nothing of it,
 * and its own repair (`reconcileCorpusProjectionDesiredStateTx`) restores or
 * holds it alone. One owed an upsert its canonical row cannot become is
 * `invalid`: the erasures it owes other generations are written, and nothing
 * else of it moves.
 */
export type CorpusProjectionBatchRepairOutcome =
  | { type: "reconciled"; outcome: ReconcileOutcome }
  | { type: "at_risk" }
  | { type: "missing" }
  | {
      type: "invalid";
      invalid: CorpusProjectionCanonicalInvalid;
      /** Each refusing generation's own refusal, keyed by generation. */
      refusals: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
    };

type LockedBatchInput = LockedProjectionInput & {
  subject: CorpusIndexProjectionSubject;
};

type LockedBatchInputs = LockedBatchInput[];

const NO_LOCKED_BATCH_INPUTS: LockedBatchInputs = [];

/**
 * Lock a batch of case-law subjects as one subject is locked, each kind of
 * row at once: source policy in source id order, then the canonical rows and
 * their identifiers in decision id order. A subject with no canonical row
 * under its source is left out: it is missing.
 */
const lockCaseLawProjectionInputsTx = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<LockedBatchInputs> => {
  const sources = await lockCaseLawProjectionRepairSources(tx, {
    decisions: caseLawDecisions,
    decisionIds,
  });
  if (sources.length === 0) {
    return NO_LOCKED_BATCH_INPUTS;
  }
  const sourceOf = new Map(
    sources.map((source) => [source.decisionId, source]),
  );
  const rows = (
    await lockCaseLawProjectionRepairRows(tx, {
      decisions: caseLawDecisions,
      sourceIds: [...new Set(sources.map(({ sourceId }) => sourceId))],
      decisionIds: sources.map(({ decisionId }) => decisionId),
    })
  ).filter(
    ({ documentId, sourceId }) =>
      sourceOf.get(documentId)?.sourceId === sourceId,
  );
  if (rows.length === 0) {
    return NO_LOCKED_BATCH_INPUTS;
  }
  const ids = rows.map(({ documentId }) => documentId);
  const { identifiersByDecision: identifiers, invalid } =
    groupCaseLawIdentifiersByDecision(
      ids,
      await lockCaseLawProjectionRepairIdentifiers(tx, ids),
    );
  const provisionKeys = await readCaseLawProvisionKeys(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const courtSentences = await readCaseLawCourtSentences(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const vacated = await readCaseLawJurisdictionVacatedTx(
    tx,
    rows.map(({ jurisdiction }) => jurisdiction),
  );
  const rankingSignals = await readCaseLawRankingSignals(tx, ids);
  return rows.map((row) => ({
    subject: { family: "case_law" as const, entityId: row.documentId },
    epoch: row.projectionEpoch,
    row: caseLawProjectionRow(
      {
        ...row,
        identifiers:
          identifiers.get(row.documentId) ??
          panic(`Identifiers were not loaded for ${row.documentId}`),
        courtSentences:
          courtSentences.get(row.documentId) ??
          panic(`Court sentences were not loaded for ${row.documentId}`),
        provisionKeys:
          provisionKeys.get(row.documentId) ??
          panic(`Provision keys were not loaded for ${row.documentId}`),
        rankingSignals:
          rankingSignals.get(row.documentId) ??
          panic(`Ranking signals were not loaded for ${row.documentId}`),
        vacatedFrom: vacated.get(row.jurisdiction) ?? null,
        // A source without a descriptor is a valid policy: only a source the
        // batch did not lock is a fault.
        sourceDescriptor: (
          sourceOf.get(row.documentId) ??
          panic(`Source was not locked for ${row.documentId}`)
        ).sourceDescriptor,
      },
      invalid.get(row.documentId),
    ),
  }));
};

/** The legislation half of `lockCaseLawProjectionInputsTx`. */
const lockLegislationProjectionInputsTx = async (
  tx: Transaction,
  documentIds: readonly SafeId<"legislationDocument">[],
): Promise<LockedBatchInputs> => {
  const sources = await lockLegislationProjectionRepairSources(tx, {
    sources: legislationSources,
    documentIds,
  });
  if (sources.length === 0) {
    return NO_LOCKED_BATCH_INPUTS;
  }
  const sourceOf = new Map(
    sources.map((source) => [source.documentId, source]),
  );
  const locked = await lockLegislationProjectionRepairRows(tx, {
    sourceIds: [...new Set(sources.map(({ sourceId }) => sourceId))],
    documentIds: sources.map(({ documentId }) => documentId),
  });
  if (locked.length === 0) {
    return NO_LOCKED_BATCH_INPUTS;
  }
  // The rows are locked above: this read sees them as they commit.
  const rows = await tx
    .select({
      ...LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
      projectionEpoch: legislationDocuments.projectionEpoch,
    })
    .from(legislationDocuments)
    .where(
      inArray(
        legislationDocuments.id,
        locked.map(({ documentId }) => documentId),
      ),
    )
    .orderBy(asc(legislationDocuments.id))
    .limit(locked.length);
  return rows.flatMap((row) => {
    const source = sourceOf.get(row.documentId);
    if (source?.sourceId !== row.sourceId) {
      return [];
    }
    return [
      {
        subject: {
          family: "legislation" as const,
          entityId: row.documentId,
        },
        epoch: row.projectionEpoch,
        row: legislationProjectionRow({
          ...row,
          sourceDescriptor: source.sourceDescriptor,
        }),
      },
    ];
  });
};

const lockProjectionInputsTx = async (
  tx: Transaction,
  subjects: readonly CorpusIndexProjectionSubject[],
): Promise<LockedBatchInputs> => {
  const caseLaw = subjects.flatMap((subject) =>
    subject.family === "case_law" ? [subject.entityId] : [],
  );
  const legislation = subjects.flatMap((subject) =>
    subject.family === "legislation" ? [subject.entityId] : [],
  );
  if (caseLaw.length > 0 && legislation.length > 0) {
    return panic("A projection repair batch holds one family");
  }
  return caseLaw.length > 0
    ? await lockCaseLawProjectionInputsTx(tx, caseLaw)
    : await lockLegislationProjectionInputsTx(tx, legislation);
};

/** One canonical epoch statement for every subject of a batch that moved. */
const batchEpochUpdate = (
  family: CorpusIndexProjectionSubject["family"],
  advanced: readonly { subject: CorpusIndexProjectionSubject; epoch: bigint }[],
): CanonicalProjectionEpochUpdate => {
  switch (family) {
    case "case_law":
      return {
        family,
        epochs: advanced.flatMap(({ subject, epoch }) =>
          subject.family === "case_law"
            ? [{ id: subject.entityId, epoch }]
            : [],
        ),
      };
    case "legislation":
      return {
        family,
        epochs: advanced.flatMap(({ subject, epoch }) =>
          subject.family === "legislation"
            ? [{ id: subject.entityId, epoch }]
            : [],
        ),
      };
    default:
      family satisfies never;
      return panic(`Unhandled family: ${String(family)}`);
  }
};

/**
 * `reconcileCorpusProjectionDesiredStateTx` for a batch of one family's
 * subjects in one transaction, each subject ending as its own transaction
 * would have left it. Locks follow the canonical order, each kind at once
 * and in id order: source policy, canonical rows and identifiers, the
 * projection writer fence, then the desired states. The subjects whose write
 * takes no named copy away from readers move together, in one canonical
 * epoch statement and one desired-state statement. Every other subject is
 * at risk and nothing of it moves here: the caller repairs it on its own
 * (`reconcileCorpusProjectionDesiredStateTx`), so its hold, or its restore,
 * touches no other subject. A subject whose canonical row is gone is missing,
 * and nothing of it moves.
 */
export const reconcileCorpusProjectionDesiredStatesTx = async (
  tx: Transaction,
  subjects: readonly CorpusIndexProjectionSubject[],
): Promise<ReadonlyMap<string, CorpusProjectionBatchRepairOutcome>> => {
  const family = subjects.at(0)?.family;
  if (family === undefined) {
    return new Map();
  }
  const distinct = [
    ...new Map(subjects.map((subject) => [subject.entityId, subject])).values(),
  ];
  if (distinct.length > CORPUS_PROJECTION_REPAIR_BATCH_SIZE) {
    return panic(
      `A projection repair batch holds at most ${CORPUS_PROJECTION_REPAIR_BATCH_SIZE} subjects`,
    );
  }
  const outcomes = new Map<string, CorpusProjectionBatchRepairOutcome>(
    distinct.map(({ entityId }) => [entityId, { type: "missing" }]),
  );
  const locked = await lockProjectionInputsTx(tx, distinct);
  if (locked.length === 0) {
    return outcomes;
  }
  const manifests = await projectionManifests(tx, family);
  const states =
    manifests.length === 0
      ? []
      : await lockCorpusProjectionRepairStates(tx, {
          family,
          entityIds: locked.map(({ subject }) => subject.entityId),
          generations: manifests.map(({ generation }) => generation),
        });
  const plans = locked.map(({ subject, epoch: currentEpoch, row }) => {
    const existing = states.filter(
      ({ entityId }) => entityId === subject.entityId,
    );
    const { projections, invalid, heldSkips } = projectionsFromSnapshot(
      manifests,
      row,
      heldUpsertsOf(existing),
    );
    if (projections.length === 0) {
      const values: DesiredStateValues = [];
      return {
        subject,
        currentEpoch,
        epoch: currentEpoch,
        values,
        count: 0,
        invalid,
        heldSkips,
      };
    }
    const { epoch, values } = reconcileProjectionPlan({
      subject,
      currentEpoch,
      existing,
      projections,
      passedBy: PASSES_NONE,
    });
    return {
      subject,
      currentEpoch,
      epoch,
      values,
      count: projections.length,
      invalid,
      heldSkips,
    };
  });
  const named = await readNamedCopiesTx(
    tx,
    plans.flatMap(({ values }) => values),
  );
  const atRisk = new Set(copiesAtRisk(named).map(({ entityId }) => entityId));
  const clean = plans.filter(({ subject }) => !atRisk.has(subject.entityId));
  await setCanonicalProjectionEpoch(
    tx,
    batchEpochUpdate(
      family,
      clean.filter(({ epoch, currentEpoch }) => epoch !== currentEpoch),
    ),
  );
  await writeDesiredStates(
    tx,
    clean.flatMap(({ values }) => values),
    "repair",
  );
  logCorpusIndexStaleHeldCopies(
    clean.flatMap(({ heldSkips, currentEpoch, epoch }) =>
      staleHeldSkips(heldSkips, { from: currentEpoch, to: epoch }),
    ),
  );
  for (const plan of clean) {
    outcomes.set(plan.subject.entityId, {
      type: "reconciled",
      outcome: {
        epoch: plan.epoch,
        changed: plan.values.length > 0,
        generationCount: plan.count,
        servedCopies: named.flatMap(
          ({ generation, entityId, risk, copyIsIntact }) =>
            entityId === plan.subject.entityId && risk === null && copyIsIntact
              ? [{ generation, entityId, outcome: "already_current" } as const]
              : [],
        ),
      },
    });
  }
  for (const entityId of atRisk) {
    outcomes.set(entityId, { type: "at_risk" });
  }
  // Its erasures, if any, were written with the clean plans above.
  for (const { subject, invalid } of clean) {
    const refused = invalid.at(0);
    if (refused !== undefined) {
      outcomes.set(subject.entityId, {
        type: "invalid",
        invalid: refused.invalid,
        refusals: refusalsByGeneration(invalid),
      });
    }
  }
  return outcomes;
};
