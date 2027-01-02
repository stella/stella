// parser-output-unchanged: the held-decision identifier bound reads the stored cap; parsed output is unchanged.
import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { docketFamilyKeysToRead } from "@stll/api-contract/decision-docket-reference";
import { compareCodeUnit } from "@stll/collation";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  declareDecisionIdentifiersTx,
  withdrawAttachmentIdentifiersTx,
} from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import { normalizeDecisionIdentifierIn } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  clearUnbackedSourceIdentitiesTx,
  lockSourceIdentitiesTx,
  type ObservedDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  clearIngestionFailureEvidenceTx,
  FAILURE_EVIDENCE_RETENTION,
  type IngestionFailureEvidenceError,
  parkIngestionFailureTx,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
  type ProcessResult,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  RawSourceRecordError,
  writeOwnedRawPayload,
} from "@/api/handlers/case-law/ingestion/pipeline/raw-payload";
import {
  type AttemptStep,
  RECONCILE_CONTENTION,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type CitationGraphTransaction,
  runCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import {
  heldDecisionEcliIdentity,
  readHeldDecisionCandidates,
} from "@/api/lib/case-law/held-decision-candidate-query";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawDecisionRows,
  lockCaseLawSourceRows,
  shareCaseLawSourcePolicy,
} from "@/api/lib/db/aggregate-lock";
import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";
import { type BoundedReadResult, readBounded } from "@/api/lib/db/read-bounded";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import {
  COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
  type CollectionDocumentPart,
  encodeCollectionDocumentBody,
  validateCollectionDocumentPart,
} from "@/api/lib/legal-search/collection-document-part";
import {
  lockActiveCorpusProjectionSourceByIdTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { isRedistributable } from "@/api/lib/legal-search/corpus-source";
import { isirAttachmentRawWindow } from "@/api/lib/legal-search/cz-isir-attachment-raw-store";
import {
  czIsirProceedingFromMetadata,
  isirProceedingWriteDb,
  isIsirProceedingStruckOffTx,
  isIsirProceedingWithdrawal,
} from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { HELD_DECISION_COPY_ADAPTER_KEYS } from "@/api/lib/legal-search/held-decision-attachment";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import {
  HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX,
  HELD_DECISION_MATCH_BASIS,
  HELD_DECISION_REVIEW,
  type HeldDecisionAttachingBasis,
  type HeldDecisionDeclaredIdentifier,
  type HeldDecisionMatchBasis,
  type HeldDecisionMatchEvidence,
  type HeldDecisionReview,
} from "@/api/lib/legal-search/held-decision-attachment-values";
import { resolveHeldDecisionCandidates } from "@/api/lib/legal-search/held-decision-candidates";
import {
  rawCopyTargetMismatchKey,
  type RawSourceWriteWindow,
} from "@/api/lib/legal-search/raw-source-storage";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
import { sortDeep } from "@/api/lib/sort-deep";

/** A record attached to, or refreshed on, the held decision it names. */
const HELD_DECISION_ATTACHED = "case_law.ingestion.held_decision_attached";

/**
 * Several held decisions match a record, so it is parked with no row of its
 * own: an operator reads the candidates off its attachment row.
 */
const HELD_DECISION_AMBIGUOUS = "case_law.ingestion.held_decision_ambiguous";

/**
 * A record's court and docket are held only under another decision date, so
 * it is parked for review; the declaration chose that over a row of its own.
 */
const HELD_DECISION_DOCKET_OTHER_DATE =
  "case_law.ingestion.held_decision_docket_other_date";

/** A record's host was erased or redacted, so the record is parked. */
const HELD_DECISION_WITHDRAWN = "case_law.ingestion.held_decision_withdrawn";

/** The record's raw payload could not be stored under its host's prefix. */
const heldDecisionRawWriteFailed = failureSink({
  event: "case_law.ingestion.held_decision_raw_write_failed",
  expected: [],
});

/** What became of one record of a declaring source. */
type HeldDecisionAttachmentDisposition =
  | {
      type: "attached";
      hostDecisionId: SafeId<"caseLawDecision">;
      basis: HeldDecisionMatchBasis;
    }
  /** Already attached in this version, or a later observation is stored. */
  | { type: "unchanged"; hostDecisionId: SafeId<"caseLawDecision"> }
  | { type: "stale" }
  /** A companion record whose decision no source holds yet; it is parked. */
  | { type: "unmatched" }
  | {
      type: "review";
      review: HeldDecisionReview;
      evidence?: Exclude<HeldDecisionMatchEvidence, { status: "matched" }>;
      basis: HeldDecisionMatchBasis;
      candidateDecisionIds: SafeId<"caseLawDecision">[];
    }
  | { type: "withdrawn"; hostDecisionId: SafeId<"caseLawDecision"> };

/**
 * The attach step's answer: write the record as a decision of its own, or
 * the attempt's outcome, settled here.
 */
export type HeldDecisionAttachmentStep =
  | { type: "own-row" }
  | {
      type: "settled";
      step: AttemptStep;
      disposition: HeldDecisionAttachmentDisposition | null;
    };

/**
 * A held-decision writer acts on the host match's misses, so the graph is
 * held exclusive while it runs: no host insert or other publisher post can
 * land a row beside it. These writers are rare: shared ordinary writers wait
 * only on them, never on each other.
 */
type ExclusiveGraphTransaction = CitationGraphTransaction<
  Transaction,
  "exclusive"
>;

/** A decision row write's held-decision check, reachable only exclusive. */
export type HeldDecisionGate = {
  tx: ExclusiveGraphTransaction;
  check: NonNullable<DecisionRowWrite["heldDecisionCheck"]>;
};

/**
 * Admit a decision row write to the graph: exclusive when it checks for its
 * held decision, which it reads only through the gate this passes.
 */
export const admitDecisionRowWrite = async <T>(
  scopedDb: ScopedDb,
  write: DecisionRowWrite,
  run: (
    tx: CitationGraphTransaction<Transaction>,
    heldDecision: HeldDecisionGate | null,
  ) => Promise<T>,
): Promise<T> => {
  const check = write.heldDecisionCheck;
  return check === undefined
    ? await runCitationGraphTransaction(
        scopedDb,
        async (tx) => await run(tx, null),
      )
    : await runExclusiveCitationGraphTransaction(
        scopedDb,
        async (tx) => await run(tx, { tx, check }),
      );
};

type HostDecision = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  redactedAt: Date | null;
  ecli: string | null;
};

type HostMatch =
  | { type: "none" }
  | { type: "one"; basis: HeldDecisionAttachingBasis; host: HostDecision }
  | Extract<HeldDecisionAttachmentDisposition, { type: "review" }>;

export type AttachToHeldDecisionOptions = {
  declaration: HeldDecisionAttachment<string>;
  observation: ObservedDecision;
  sourceId: SafeId<"caseLawSource">;
  scopedDb: ScopedDb;
  observedAt: Date;
  observationOrder: bigint;
  /**
   * Opened before the read that proves the host is not erased, so the raw
   * write under the host's prefix starts within the window of that read.
   */
  rawWindow: RawSourceWriteWindow;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  /** Boundary for storing immutable payloads under the selected host owner. */
  rawPayloadWriter?: typeof writeOwnedRawPayload;
};

const COMPLETE: ProcessResult = {
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: false,
  kept: PROCESS_DECISION_KEPT.NOTHING,
  searchVectorFailed: false,
};

/** Complete without a write: the record's proceeding was struck off. */
const TAKEN_DOWN: ProcessResult = {
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: false,
  kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
  searchVectorFailed: false,
};

const settled = (
  disposition: HeldDecisionAttachmentDisposition | null,
  step: AttemptStep = COMPLETE,
): HeldDecisionAttachmentStep => ({ type: "settled", step, disposition });

const HOST_COLUMNS = {
  id: caseLawDecisions.id,
  sourceId: caseLawDecisions.sourceId,
  redactedAt: caseLawDecisions.redactedAt,
  ecli: caseLawDecisions.ecli,
};

/** The record's order mark, with where a same-source candidate keeps its own. */
const orderMarkFor = (
  declaration: HeldDecisionAttachment<string>,
  observed: ObservedDecision["observed"],
) => {
  const mark = declaration.orderMarkOf?.(observed) ?? null;
  return mark === null
    ? null
    : { ...mark, metadataKey: declaration.metadataKey };
};

type HostMatchOptions = Pick<
  AttachToHeldDecisionOptions,
  "declaration" | "observation" | "sourceId"
>;

/**
 * The held decisions the record names: by its stated ECLI where any host
 * decision carries it as an identifier, otherwise by court, docket and
 * decision date; a companion record by its ECLI alone. A redacted host still
 * matches: the takedown covers the record too, which is the caller's to
 * settle. Without the graph held, a concurrent writer may insert a row this read misses, so only
 * `matchHostDecisionsTx` (graph exclusive) and `readHostMatch` (read-only)
 * reach it.
 */
const hostMatchTx = async (
  tx: Transaction,
  {
    declaration,
    observation: { observed, persistedDecisionDate, statedOrder },
    sourceId,
  }: HostMatchOptions,
): Promise<HostMatch> => {
  const ecliIdentity = heldDecisionEcliIdentity(
    observed.country,
    observed.ecli,
  );
  const docketKeys = docketFamilyKeysToRead(
    observed.caseNumber,
    observed.country,
    "same_case",
  );
  const queryOptions = {
    country: observed.country,
    court: observed.court,
    courtId: observed.courtId,
    sourceId,
    collectionAdapterKeys: HELD_DECISION_COPY_ADAPTER_KEYS,
  };
  const readPaths = async (role: "host" | "collection") => ({
    ecli:
      ecliIdentity === null
        ? { type: "complete" as const, rows: [] }
        : await readHeldDecisionCandidates(tx, {
            ...queryOptions,
            role,
            path: {
              basis: "ecli",
              keys: ecliIdentity.keys,
              primaryValues: ecliIdentity.primaryValues,
            },
          }),
    courtDocketDate:
      declaration.recordKind === "companion" ||
      persistedDecisionDate === null ||
      persistedDecisionDate === undefined ||
      observed.caseNumber.length === 0
        ? { type: "complete" as const, rows: [] }
        : await readHeldDecisionCandidates(tx, {
            ...queryOptions,
            role,
            path: {
              basis: "court-docket-date",
              decisionDate: persistedDecisionDate,
              docketKeys,
              caseNumber: observed.caseNumber,
              statedOrder,
              ecliIdentity,
              orderMark: orderMarkFor(declaration, observed),
            },
          }),
  });
  const hosts = await readPaths("host");
  const collections = await readPaths("collection");
  const matched = resolveHeldDecisionCandidates({ hosts, collections });
  switch (matched.status) {
    case "matched":
      if (
        matched.candidate.sourceId !== sourceId &&
        !declaration.hostAdapterKeys.includes(matched.candidate.adapterKey)
      ) {
        return {
          type: "review",
          review: HELD_DECISION_REVIEW.SOURCE_POLICY,
          basis: HELD_DECISION_MATCH_BASIS.SOURCE_POLICY,
          candidateDecisionIds: [matched.candidate.id],
          evidence: {
            status: "outside-policy",
            adapterKey: matched.candidate.adapterKey,
          },
        };
      }
      return { type: "one", basis: matched.basis, host: matched.candidate };
    case "conflict":
      return {
        type: "review",
        review: HELD_DECISION_REVIEW.SEVERAL_HELD,
        basis: HELD_DECISION_MATCH_BASIS.ECLI,
        evidence: {
          status: "conflict",
          ecliCandidateIds: matched.ecliCandidates.map(({ id }) => id),
          courtDocketDateCandidateIds: matched.courtDocketDateCandidates.map(
            ({ id }) => id,
          ),
        },
        candidateDecisionIds: [
          ...new Set(
            [
              ...matched.ecliCandidates,
              ...matched.courtDocketDateCandidates,
            ].map(({ id }) => id),
          ),
        ].slice(0, HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX),
      };
    case "ambiguous":
      return {
        type: "review",
        review: HELD_DECISION_REVIEW.SEVERAL_HELD,
        basis: matched.basis,
        evidence: { status: "ambiguous", completeness: matched.completeness },
        candidateDecisionIds: matched.candidates.map(({ id }) => id),
      };
    case "absent":
      break;
    default:
      matched satisfies never;
      return panic("Unhandled held candidate resolution");
  }
  if (
    observed.caseNumber.length === 0 ||
    declaration.recordKind === "companion" ||
    declaration.docketHeldUnderOtherDate === "own-row"
  ) {
    return { type: "none" };
  }
  const otherDates = await readHeldDecisionCandidates(tx, {
    ...queryOptions,
    role: "host",
    path: {
      basis: "court-docket-other-date",
      docketKeys,
      caseNumber: observed.caseNumber,
    },
  });
  if (otherDates.type === "complete" && otherDates.rows.length === 0) {
    return { type: "none" };
  }
  return {
    type: "review",
    review: HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE,
    basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_OTHER_DATE,
    candidateDecisionIds:
      otherDates.type === "complete" ? otherDates.rows.map(({ id }) => id) : [],
  };
};

/**
 * The held decisions the record names, for a writer: it acts on this read's
 * misses too, so it runs only with the graph held exclusive, and no host or
 * publisher post can insert a row it would match beside it.
 */
export const matchHostDecisionsTx = async (
  tx: ExclusiveGraphTransaction,
  options: HostMatchOptions,
): Promise<HostMatch> => await hostMatchTx(tx, options);

/**
 * Runs `read` in a transaction it makes `READ ONLY` first, so nothing can be
 * written from an answer read without the attach write's locks: a write in
 * it, or in a caller's transaction a runner hands over, fails with SQLSTATE
 * 25006.
 */
const readOnlyTransaction = async <T>(
  transact: TransactionRunner<Transaction>,
  read: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await transact(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return await read(tx);
  });

/**
 * The held decisions the record names, for a caller that writes nothing
 * from them (a preview or a report), in a read-only transaction of its own.
 */
export const readHostMatch = async (
  transact: TransactionRunner<Transaction>,
  options: HostMatchOptions,
): Promise<HostMatch> =>
  await readOnlyTransaction(
    transact,
    async (tx) => await hostMatchTx(tx, options),
  );

/** The host a stored attachment names, through any alias it was retired into. */
const readHostTx = async (
  tx: Transaction,
  hostDecisionId: SafeId<"caseLawDecision">,
): Promise<HostDecision | undefined> =>
  (
    await tx
      .select(HOST_COLUMNS)
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, canonicalDecisionIdSql(hostDecisionId)))
      .limit(1)
  ).at(0);

/** Canonicalize every proven publisher binding before deciding whether a new row is safe. */
const readPublisherOwnersTx = async (
  tx: Transaction,
  {
    sourceId,
    observation: { exactSourceIdentityCandidates },
  }: Pick<AttachToHeldDecisionOptions, "sourceId" | "observation">,
): Promise<BoundedReadResult<HostDecision>> => {
  const canonicalIds = tx
    .select({
      id: canonicalDecisionIdSql(caseLawDecisionSourceIdentities.decisionId).as(
        "id",
      ),
    })
    .from(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
        inArray(
          caseLawDecisionSourceIdentities.sourceDocumentId,
          exactSourceIdentityCandidates,
        ),
      ),
    )
    .union(
      tx
        .select({ id: canonicalDecisionIdSql(caseLawDecisions.id).as("id") })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            inArray(
              caseLawDecisions.sourceDocumentId,
              exactSourceIdentityCandidates,
            ),
          ),
        ),
    );
  return await readBounded(
    tx
      .selectDistinct(HOST_COLUMNS)
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, canonicalIds))
      .orderBy(caseLawDecisions.id),
    1,
  );
};

export const isSolePublisherHostTx = async (
  tx: Transaction,
  { id, ...options }: HostMatchOptions & { id: HostDecision["id"] },
) => {
  const owners = await readPublisherOwnersTx(tx, options);
  if (owners.type !== "complete" || owners.rows.at(0)?.id !== id) {
    return false;
  }
  const match = await hostMatchTx(tx, options);
  return (
    match.type === "none" || (match.type === "one" && match.host.id === id)
  );
};

const attachmentKey = (
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  and(
    eq(caseLawHeldDecisionAttachments.sourceId, sourceId),
    eq(caseLawHeldDecisionAttachments.sourceDocumentId, sourceDocumentId),
  );

/**
 * The record's attachment row. Every ingestion writer of it holds the
 * record's publisher-identity locks, and the erasure that parks it holds its
 * host's row, which the write below locks as well.
 */
const readAttachmentTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  (
    await tx
      .select()
      .from(caseLawHeldDecisionAttachments)
      .where(attachmentKey(sourceId, sourceDocumentId))
      .limit(1)
  ).at(0);

type StoredAttachment = NonNullable<
  Awaited<ReturnType<typeof readAttachmentTx>>
>;

/**
 * Park an attachment whose host is gone or redacted. Its metadata and raw
 * pointer go with the takedown; the raw object itself lives under the host's
 * prefix and goes with the host's sweep.
 */
const parkWithdrawnTx = async (
  tx: Transaction,
  stored: StoredAttachment,
  host: HostDecision | undefined,
): Promise<HeldDecisionAttachmentDisposition> => {
  const hostDecisionId = host?.id ?? stored.hostDecisionId;
  if (hostDecisionId === null) {
    return panic("A parked withdrawn attachment needs its host");
  }
  // audit: skip — background case-law ingestion; public case-law data
  const write = replayWrite(
    caseLawHeldDecisionAttachments,
    {
      hostDecisionId,
      hostWithdrawnAt: new Date(),
      metadata: null,
      sourceRawS3Key: null,
      sourceRawContentType: null,
      documentPart: null,
      documentBodyS3Key: null,
      documentBodySha256: null,
    },
    {
      modifiedAt: {
        column: caseLawHeldDecisionAttachments.updatedAt,
        value: new Date(),
      },
    },
  );
  await tx
    .update(caseLawHeldDecisionAttachments)
    .set(write.set)
    .where(
      and(
        attachmentKey(stored.sourceId, stored.sourceDocumentId),
        write.setWhere,
      ),
    );
  logger.warn(HELD_DECISION_WITHDRAWN, {
    sourceId: stored.sourceId,
    sourceDocumentId: stored.sourceDocumentId,
    hostDecisionId,
  });
  return { type: "withdrawn", hostDecisionId };
};

/** What the first transaction decided for the record. */
type AttachmentPlan =
  | { type: "refused"; error: IngestionFailureEvidenceError }
  | { type: "settled"; step: HeldDecisionAttachmentStep }
  | {
      type: "attach";
      writeRoute: "own-row" | "attachment";
      host: HostDecision;
      basis: HeldDecisionAttachingBasis;
      stored: StoredAttachment | undefined;
      /** Whether the attaching source may declare identifiers on its host. */
      declaresIdentifiers: boolean;
    };

/**
 * A source whose rows may not be served declares nothing on its host: the
 * host's identifiers resolve and index publicly under the host. A missing
 * source row declares nothing either. A write reads it under a share lock on
 * the source row, so a policy change waits for the write to commit and the
 * redistribution mirror, which walks after the change, sees what it
 * declared; a write after the change reads the new policy.
 */
const sourceDeclaresIdentifiersTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  read: "plan" | "write",
): Promise<boolean> => {
  const source =
    read === "write"
      ? await shareCaseLawSourcePolicy({ tx, sourceId })
      : (
          await tx
            .select({ descriptor: caseLawSources.descriptor })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
            .limit(1)
        ).at(0);
  return source !== undefined && isRedistributable(source.descriptor);
};

const readTypedMetadata = (
  declaration: HeldDecisionAttachment<string>,
  observed: ObservedDecision["observed"],
): Result<
  Readonly<Record<string, unknown>>,
  UnpersistableDecisionFieldError
> => {
  const parsed = v.safeParse(
    declaration.metadataSchema,
    observed.metadata[declaration.metadataKey],
  );
  return parsed.success
    ? Result.ok(parsed.output)
    : Result.err(
        new UnpersistableDecisionFieldError({
          message: `Held-decision attachment metadata does not match its schema: ${v.summarize(parsed.issues).slice(0, 200)}`,
          field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
        }),
      );
};

/** The identifier rows the record declares on its host, in a stable order. */
const declaredIdentifiersOf = (
  declaration: HeldDecisionAttachment<string>,
  observed: ObservedDecision["observed"],
): HeldDecisionDeclaredIdentifier[] => {
  const types = new Set<string>(declaration.declaredIdentifierTypes);
  const byKey = new Map<string, HeldDecisionDeclaredIdentifier>();
  if (observed.identifiers === undefined) {
    return [];
  }
  for (const identifier of observed.identifiers) {
    if (!types.has(identifier.type)) {
      continue;
    }
    const normalizedValue = normalizeDecisionIdentifierIn(
      observed.country,
      identifier,
    );
    if (normalizedValue.length === 0) {
      continue;
    }
    byKey.set(`${identifier.type}\u0000${normalizedValue}`, {
      type: identifier.type,
      value: identifier.value,
      normalizedValue,
    });
  }
  return [...byKey.entries()]
    .toSorted(([left], [right]) => compareCodeUnit(left, right))
    .map(([, identifier]) => identifier);
};

const identifierKey = ({
  type,
  normalizedValue,
}: HeldDecisionDeclaredIdentifier) => `${type}\u0000${normalizedValue}`;

/** The identifiers an attachment would declare on its host, or why it cannot. */
type HostIdentifierChange =
  | {
      type: "admitted";
      /** What the attachment stores as declared: none for a source that may not redistribute. */
      admitted: HeldDecisionDeclaredIdentifier[];
      /** The admitted identifiers the host does not hold yet. */
      added: HeldDecisionDeclaredIdentifier[];
    }
  | { type: "too-many-identifiers" };

/**
 * The attach write's identifier rule, one owner for the write and its
 * preview: a source that may not redistribute declares nothing, and the host
 * gains the declared identifiers it does not hold yet, refused past the
 * stored cap. The write reads the source policy under its share lock.
 */
const hostIdentifierChangeTx = async (
  tx: Transaction,
  {
    sourceId,
    hostId,
    declared,
    read,
  }: {
    sourceId: SafeId<"caseLawSource">;
    hostId: SafeId<"caseLawDecision">;
    declared: HeldDecisionDeclaredIdentifier[];
    read: "plan" | "write";
  },
): Promise<HostIdentifierChange> => {
  const admitted = (await sourceDeclaresIdentifiersTx(tx, sourceId, read))
    ? declared
    : [];
  const hostIdentifiers = await tx
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, hostId));
  const held = new Set(
    hostIdentifiers.map((identifier) =>
      identifierKey({ ...identifier, value: "" }),
    ),
  );
  const added = admitted.filter(
    (identifier) => !held.has(identifierKey(identifier)),
  );
  return hostIdentifiers.length + added.length >
    DECISION_IDENTIFIER_STORED_MAX_COUNT
    ? { type: "too-many-identifiers" }
    : { type: "admitted", admitted, added };
};

/**
 * What attaching the record to `hostId` would declare there, by the write's
 * own rule, in a read-only transaction of its own. Nothing is locked, so a
 * concurrent write may change the answer; the write decides again under its
 * locks.
 */
export const previewHostIdentifierChange = async (
  transact: TransactionRunner<Transaction>,
  {
    declaration,
    observed,
    sourceId,
    hostId,
  }: {
    declaration: HeldDecisionAttachment<string>;
    observed: ObservedDecision["observed"];
    sourceId: SafeId<"caseLawSource">;
    hostId: SafeId<"caseLawDecision">;
  },
): Promise<HostIdentifierChange> =>
  await readOnlyTransaction(
    transact,
    async (tx) =>
      await hostIdentifierChangeTx(tx, {
        sourceId,
        hostId,
        declared: declaredIdentifiersOf(declaration, observed),
        read: "plan",
      }),
  );

type PlanAttachmentOptions = AttachToHeldDecisionOptions & {
  sourceDocumentId: string;
  metadata: Readonly<Record<string, unknown>>;
  documentPart: CollectionDocumentPart | null;
};

const conflictingCandidateIds = (
  match: HostMatch,
): SafeId<"caseLawDecision">[] => {
  switch (match.type) {
    case "none":
      return [];
    case "one":
      return [match.host.id];
    case "review":
      return match.candidateDecisionIds;
    default:
      match satisfies never;
      return panic("Unhandled held host match");
  }
};

const attachmentParkReason = (match: HostMatch, ownershipConflict: boolean) => {
  if (ownershipConflict) {
    return {
      errorType: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
      errorMessage:
        "Publisher ownership requires reconciliation with a canonical host",
    };
  }
  if (match.type === "review") {
    switch (match.evidence?.status) {
      case "ambiguous":
        return {
          errorType: "held-ambiguous",
          errorMessage:
            "Publisher identity names several possible held decisions",
        };
      case "outside-policy":
        return {
          errorType: "held-source-policy",
          errorMessage:
            "The matched publisher is outside this collection's attachment policy",
        };
      case "conflict":
      case undefined:
        break;
      default:
        match.evidence satisfies never;
        return panic("Unhandled held identity evidence");
    }
  }
  return {
    errorType: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
    errorMessage:
      "Publisher identity does not name one consistent held decision",
  };
};

const settleAttachmentConflictTx = async (
  tx: Transaction,
  {
    options,
    owners,
    stored,
    match,
  }: {
    options: PlanAttachmentOptions;
    owners: BoundedReadResult<HostDecision>;
    stored: StoredAttachment | undefined;
    match: HostMatch;
  },
): Promise<AttachmentPlan | null> => {
  const { sourceId, observation, observationOrder, observedAt } = options;
  const previousHostId = stored?.hostDecisionId ?? null;
  const previousHost =
    previousHostId === null ? undefined : await readHostTx(tx, previousHostId);
  const previousHostAvailable = previousHost?.redactedAt === null;
  if (
    stored !== undefined &&
    previousHostId !== null &&
    !previousHostAvailable
  ) {
    return {
      type: "settled",
      step: settled(await parkWithdrawnTx(tx, stored, previousHost)),
    };
  }
  // A changed court can miss the record's own row. Leave its binding in
  // place for the locked identity check instead of treating it as detached.
  if (
    match.type === "none" &&
    previousHostAvailable &&
    previousHost.sourceId === sourceId &&
    owners.type === "complete" &&
    owners.rows.at(0)?.id === previousHost.id &&
    options.declaration.recordKind !== "companion"
  ) {
    return { type: "settled", step: { type: "own-row" } };
  }
  const ownershipConflict =
    owners.type === "overflow" ||
    owners.rows.some(
      (owner) => match.type !== "one" || match.host.id !== owner.id,
    );
  const associationConflict =
    previousHost !== undefined &&
    (match.type !== "one" ||
      // A companion record's ECLI is its whole identity: the one decision
      // that carries it now is its host, whatever row held it before.
      (match.host.id !== previousHost.id &&
        options.declaration.recordKind !== "companion"));
  if (ownershipConflict || associationConflict || match.type === "review") {
    await clearUnbackedSourceIdentitiesTx(tx, {
      sourceId,
      sourceDocumentIds: observation.exactSourceIdentityCandidates,
    });
    const parked = await parkIngestionFailureTx(tx, {
      sourceId,
      input: observation.observed,
      observation: { order: observationOrder, observedAt },
      ...attachmentParkReason(match, ownershipConflict),
    });
    if (Result.isError(parked)) {
      return { type: "refused", error: parked.error };
    }
    // A conflicting re-observation never replaces an existing verified binding.
    if (ownershipConflict || associationConflict) {
      return {
        type: "settled",
        step: settled({
          type: "review",
          review: HELD_DECISION_REVIEW.SEVERAL_HELD,
          basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
          candidateDecisionIds: conflictingCandidateIds(match),
        }),
      };
    }
  }
  return null;
};

/**
 * Decide, under the record's identity locks, whether it is its own decision,
 * already settled, parked, or to be attached to one host.
 */
const planAttachmentTx = async (
  tx: ExclusiveGraphTransaction,
  options: PlanAttachmentOptions,
): Promise<AttachmentPlan> => {
  const {
    sourceId,
    sourceDocumentId,
    observation,
    observationOrder,
    observedAt,
    metadata,
  } = options;
  await lockSourceIdentitiesTx(
    tx,
    sourceId,
    observation.sourceIdentityCandidates,
  );
  const owners = await readPublisherOwnersTx(tx, options);
  const own =
    owners.type === "complete" && owners.rows.at(0)?.sourceId === sourceId
      ? owners.rows.at(0)
      : undefined;
  const stored = await readAttachmentTx(tx, sourceId, sourceDocumentId);
  if (stored !== undefined && stored.hostWithdrawnAt !== null) {
    return {
      type: "settled",
      step: settled(
        stored.hostDecisionId === null
          ? null
          : { type: "withdrawn", hostDecisionId: stored.hostDecisionId },
      ),
    };
  }
  if (stored !== undefined && stored.observationOrder >= observationOrder) {
    return {
      type: "settled",
      step:
        own !== undefined && stored.hostDecisionId === own.id
          ? { type: "own-row" }
          : settled({ type: "stale" }),
    };
  }
  const match = await matchHostDecisionsTx(tx, options);
  const conflict = await settleAttachmentConflictTx(tx, {
    options,
    owners,
    stored,
    match,
  });
  if (conflict !== null) {
    return conflict;
  }
  switch (match.type) {
    case "none": {
      if (stored !== undefined) {
        // A record parked as ambiguous whose candidates are gone is a
        // decision of its own now.
        // audit: skip — background case-law ingestion; public case-law data
        await tx
          .delete(caseLawHeldDecisionAttachments)
          .where(attachmentKey(sourceId, sourceDocumentId));
      }
      if (options.declaration.recordKind === "companion") {
        const parked = await parkIngestionFailureTx(tx, {
          sourceId,
          input: observation.observed,
          observation: { order: observationOrder, observedAt },
          errorType: INGESTION_PARK_KIND.HELD_UNMATCHED,
          errorMessage: "No held decision carries the record's ECLI",
          evidenceRetention: FAILURE_EVIDENCE_RETENTION.LATEST,
        });
        return Result.isError(parked)
          ? { type: "refused", error: parked.error }
          : { type: "settled", step: settled({ type: "unmatched" }) };
      }
      return { type: "settled", step: { type: "own-row" } };
    }
    case "review": {
      const parked = {
        matchBasis: match.basis,
        matchEvidence: match.evidence ?? null,
        documentPart: null,
        documentBodyS3Key: null,
        documentBodySha256: null,
        hostDecisionId: null,
        hostWithdrawnAt: null,
        candidateDecisionIds: match.candidateDecisionIds,
        metadata: { ...metadata },
        declaredIdentifiers: [],
        sourceUrl: observation.observed.sourceUrl ?? null,
        sourceHash: observation.observed.rawHash,
        sourceRawS3Key: null,
        sourceRawContentType: null,
        observedAt,
        observationOrder,
      };
      const write = replayWrite(caseLawHeldDecisionAttachments, parked, {
        modifiedAt: {
          column: caseLawHeldDecisionAttachments.updatedAt,
          value: new Date(),
        },
      });
      // audit: skip — background case-law ingestion; public case-law data
      await tx
        .insert(caseLawHeldDecisionAttachments)
        .values({ sourceId, sourceDocumentId, ...parked })
        .onConflictDoUpdate({
          target: [
            caseLawHeldDecisionAttachments.sourceId,
            caseLawHeldDecisionAttachments.sourceDocumentId,
          ],
          set: write.set,
          setWhere: write.setWhere,
        });
      logger.warn(
        match.review === HELD_DECISION_REVIEW.SEVERAL_HELD
          ? HELD_DECISION_AMBIGUOUS
          : HELD_DECISION_DOCKET_OTHER_DATE,
        {
          sourceId,
          sourceDocumentId,
          review: match.review,
          basis: match.basis,
          candidates: match.candidateDecisionIds.length,
        },
      );
      return {
        type: "settled",
        step: settled({
          type: "review",
          review: match.review,
          basis: match.basis,
          candidateDecisionIds: match.candidateDecisionIds,
        }),
      };
    }
    case "one": {
      if (match.host.redactedAt !== null) {
        // A takedown covers every publisher's copy of the decision: record
        // that this one belongs to it, and keep nothing of it.
        const withdrawn = {
          matchBasis: match.basis,
          hostDecisionId: match.host.id,
          hostWithdrawnAt: observedAt,
          candidateDecisionIds: [],
          metadata: null,
          declaredIdentifiers: [],
          sourceUrl: observation.observed.sourceUrl ?? null,
          sourceHash: observation.observed.rawHash,
          sourceRawS3Key: null,
          sourceRawContentType: null,
          observedAt,
          observationOrder,
        };
        const write = replayWrite(caseLawHeldDecisionAttachments, withdrawn, {
          modifiedAt: {
            column: caseLawHeldDecisionAttachments.updatedAt,
            value: new Date(),
          },
        });
        // audit: skip — background case-law ingestion; public case-law data
        await tx
          .insert(caseLawHeldDecisionAttachments)
          .values({ sourceId, sourceDocumentId, ...withdrawn })
          .onConflictDoUpdate({
            target: [
              caseLawHeldDecisionAttachments.sourceId,
              caseLawHeldDecisionAttachments.sourceDocumentId,
            ],
            set: write.set,
            setWhere: write.setWhere,
          });
        logger.warn(HELD_DECISION_WITHDRAWN, {
          sourceId,
          sourceDocumentId,
          hostDecisionId: match.host.id,
        });
        return {
          type: "settled",
          step: settled({ type: "withdrawn", hostDecisionId: match.host.id }),
        };
      }
      return {
        type: "attach",
        writeRoute: own?.id === match.host.id ? "own-row" : "attachment",
        host: match.host,
        basis: match.basis,
        stored,
        declaresIdentifiers: await sourceDeclaresIdentifiersTx(
          tx,
          sourceId,
          "plan",
        ),
      };
    }
    default:
      match satisfies never;
      return panic(`Unhandled host match: ${String(match)}`);
  }
};

type WriteAttachmentOptions = PlanAttachmentOptions & {
  host: HostDecision;
  basis: HeldDecisionAttachingBasis;
  /** The attachment state the plan read; a different one is contention. */
  planned: StoredAttachment | undefined;
  raw: { key: string | null; contentType: string | null };
  body: { key: string; sha256: string } | null;
  declared: HeldDecisionDeclaredIdentifier[];
};

type AttachmentWrite =
  | { type: "written" }
  | { type: "contention" }
  | { type: "too-many-identifiers" };

const heldEcliDiscrepancy = (
  basis: HeldDecisionAttachingBasis,
  observation: ObservedDecision,
  host: HostDecision,
) =>
  basis === HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE &&
  observation.observed.ecli !== undefined &&
  host.ecli !== null &&
  normalizeDecisionIdentifierIn(observation.observed.country, {
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: observation.observed.ecli,
  }) !==
    normalizeDecisionIdentifierIn(observation.observed.country, {
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      value: host.ecli,
    })
    ? { sourceValue: observation.observed.ecli, hostValue: host.ecli }
    : null;

const attachmentMatchesPlan = ({
  current,
  planned,
}: {
  current: StoredAttachment | undefined;
  planned: StoredAttachment | undefined;
}) =>
  current?.observationOrder === planned?.observationOrder &&
  current?.hostDecisionId === planned?.hostDecisionId &&
  current?.sourceHash === planned?.sourceHash &&
  current?.documentBodySha256 === planned?.documentBodySha256 &&
  (current?.hostWithdrawnAt ?? null) === null;

/** The decision whose search document carries what is attached to `hostId`. */
const projectedHostTx = async (
  tx: Transaction,
  hostId: SafeId<"caseLawDecision">,
) =>
  (
    await tx
      .select({ id: caseLawDecisions.id, sourceId: caseLawDecisions.sourceId })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, canonicalDecisionIdSql(hostId)))
      .limit(1)
  ).at(0);

/**
 * Lock the sources of the hosts whose search documents one write derives,
 * in one call and so in id order, before any of their rows.
 */
const lockHostProjectionsTx = async (
  tx: Transaction,
  hosts: readonly [
    Pick<HostDecision, "id" | "sourceId">,
    ...Pick<HostDecision, "id" | "sourceId">[],
  ],
) => {
  const sourceIds = [...new Set(hosts.map(({ sourceId }) => sourceId))];
  if (sourceIds.length > 1) {
    await lockCaseLawSourceRows({ tx, sourceIds, strength: "share" });
  }
  const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "case_law",
    sourceId: hosts[0].sourceId,
  });
  await lockCaseLawDecisionRows({
    tx,
    decisionIds: [...new Set(hosts.map(({ id }) => id))],
  });
  return lock;
};

/**
 * Write the attachment and its declared identifiers, with the host's
 * projection, under the record's identity locks and a lock on the host
 * row: an erasure that takes the host after this commits sees the attachment
 * and parks it, and one that took it before leaves this write nothing to
 * attach to.
 */
const writeAttachmentTx = async (
  tx: ExclusiveGraphTransaction,
  {
    sourceId,
    sourceDocumentId,
    declaration: optionsDeclaration,
    observation,
    observationOrder,
    observedAt,
    metadata,
    host,
    basis,
    planned,
    raw,
    body,
    documentPart,
    declared,
  }: WriteAttachmentOptions,
): Promise<AttachmentWrite> => {
  await lockSourceIdentitiesTx(
    tx,
    sourceId,
    observation.sourceIdentityCandidates,
  );
  const matched = await matchHostDecisionsTx(tx, {
    declaration: optionsDeclaration,
    observation,
    sourceId,
  });
  if (
    matched.type !== "one" ||
    matched.host.id !== host.id ||
    matched.host.sourceId !== host.sourceId ||
    matched.host.ecli !== host.ecli
  ) {
    return { type: "contention" };
  }
  // Source lock before the row lock, the order every decision writer and
  // the erasure take them in.
  const companion = optionsDeclaration.recordKind === "companion";
  // A companion record follows its decision, so it may leave another one.
  const plannedHostId = planned?.hostDecisionId ?? null;
  const left =
    companion && plannedHostId !== null
      ? await projectedHostTx(tx, plannedHostId)
      : undefined;
  const leaves = left === undefined || left.id === host.id ? undefined : left;
  const projectionLock = await lockHostProjectionsTx(
    tx,
    leaves === undefined ? [host] : [host, leaves],
  );
  const liveHost = (
    await tx
      .select({ redactedAt: caseLawDecisions.redactedAt })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, host.id))
      .limit(1)
  ).at(0);
  const current = await readAttachmentTx(tx, sourceId, sourceDocumentId);
  const hostAvailable = liveHost?.redactedAt === null;
  if (!hostAvailable || !attachmentMatchesPlan({ current, planned })) {
    return { type: "contention" };
  }
  // Read again under the write, which decides what is stored: callers pass
  // every identifier the record declares.
  const change = await hostIdentifierChangeTx(tx, {
    sourceId,
    hostId: host.id,
    declared,
    read: "write",
  });
  if (change.type === "too-many-identifiers") {
    return change;
  }
  const { admitted, added } = change;
  const previous = current === undefined ? [] : current.declaredIdentifiers;
  const incoming = new Set(admitted.map(identifierKey));
  const withdrawn = previous.filter(
    (identifier) => !incoming.has(identifierKey(identifier)),
  );

  const values = {
    matchBasis: basis,
    hostDecisionId: host.id,
    hostWithdrawnAt: null,
    candidateDecisionIds: [],
    metadata: { ...metadata },
    documentPart,
    documentBodyS3Key: body?.key ?? null,
    documentBodySha256: body?.sha256 ?? null,
    matchEvidence: {
      status: "matched",
      basis,
      ecliDiscrepancy: heldEcliDiscrepancy(basis, observation, host),
    } as const,
    declaredIdentifiers: admitted,
    sourceUrl: observation.observed.sourceUrl ?? null,
    sourceHash: observation.observed.rawHash,
    sourceRawS3Key: raw.key,
    sourceRawContentType: raw.contentType,
    observedAt,
    observationOrder,
  };
  const write = replayWrite(caseLawHeldDecisionAttachments, values, {
    modifiedAt: {
      column: caseLawHeldDecisionAttachments.updatedAt,
      value: new Date(),
    },
  });
  // audit: skip — background case-law ingestion; public case-law data
  await tx
    .insert(caseLawHeldDecisionAttachments)
    .values({ sourceId, sourceDocumentId, ...values })
    .onConflictDoUpdate({
      target: [
        caseLawHeldDecisionAttachments.sourceId,
        caseLawHeldDecisionAttachments.sourceDocumentId,
      ],
      set: write.set,
      setWhere: write.setWhere,
    });

  // The host's identifiers change under its resolution write, which reopens
  // and announces what the withdrawn and the declared ones answer.
  await writeDecisionResolution(
    tx,
    [host.id],
    async (hostTx) => {
      await withdrawAttachmentIdentifiersTx(hostTx, {
        decisionId: host.id,
        identifiers: withdrawn,
      });
      await declareDecisionIdentifiersTx(hostTx, {
        decisionId: host.id,
        identifiers: admitted,
        claim: { type: "attachment", observedAt },
      });
      return { value: undefined, written: writtenDecisions([host]) };
    },
    { countedInputs: "kept" },
  );
  // The search document is built from the host's identifiers and from what a
  // companion record says about it.
  if (
    projectionLock !== null &&
    (companion || added.length > 0 || withdrawn.length > 0)
  ) {
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock: projectionLock,
      subject: { family: "case_law", entityId: host.id },
    });
    if (leaves !== undefined) {
      await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
        lock: projectionLock,
        subject: { family: "case_law", entityId: leaves.id },
      });
    }
  }
  await clearUnbackedSourceIdentitiesTx(tx, {
    sourceId,
    sourceDocumentIds: observation.exactSourceIdentityCandidates,
  });
  if (host.sourceId !== sourceId) {
    await clearIngestionFailureEvidenceTx(tx, { sourceId, sourceDocumentId });
  }
  return { type: "written" };
};

const prepareDocumentPart = (
  declaration: HeldDecisionAttachment<string>,
  observed: ObservedDecision["observed"],
) => {
  const parsedPart =
    declaration.documentPartSchema === undefined
      ? null
      : v.safeParse(
          declaration.documentPartSchema,
          observed.metadata[declaration.metadataKey],
        );
  if (parsedPart !== null && !parsedPart.success) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message: "Collection document part does not match its source schema",
        field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
      }),
    );
  }
  const documentPart = parsedPart?.output ?? null;
  const payload = {
    text: observed.fulltext ?? null,
    sections: observed.sections ?? null,
    ast: observed.documentAst,
  };
  if (documentPart !== null) {
    const checked = validateCollectionDocumentPart(documentPart, payload);
    if (Result.isError(checked)) {
      return Result.err(
        new UnpersistableDecisionFieldError({
          message: checked.error.message,
          field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
        }),
      );
    }
  }
  const encodedBody =
    documentPart === null
      ? Result.ok(null)
      : encodeCollectionDocumentBody(payload);
  if (Result.isError(encodedBody)) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message: encodedBody.error.message,
        field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
      }),
    );
  }
  return Result.ok({ documentPart, encodedBody: encodedBody.value });
};

export type OwnCollectionPart = {
  metadata: Readonly<Record<string, unknown>>;
  documentPart: CollectionDocumentPart;
  body: { key: string; sha256: string };
};

type OwnCollectionPartStage =
  | { type: "not-declared" }
  | { type: "stored"; part: OwnCollectionPart }
  | { type: "unavailable" };

type StageOwnCollectionPartOptions = Pick<
  AttachToHeldDecisionOptions,
  | "declaration"
  | "observation"
  | "sourceId"
  | "signal"
  | "s3Policy"
  | "rawPayloadWriter"
> & {
  decisionId: SafeId<"caseLawDecision">;
  rawWindow: RawSourceWriteWindow;
  onWriteStart: () => void;
};

/** Upload before insertion; the row transaction will retain the only durable reference. */
export const stageOwnCollectionPart = async ({
  declaration,
  observation: { observed },
  sourceId,
  decisionId,
  rawWindow,
  onWriteStart,
  signal,
  s3Policy,
  rawPayloadWriter = writeOwnedRawPayload,
}: StageOwnCollectionPartOptions): Promise<
  Result<
    OwnCollectionPartStage,
    UnpersistableDecisionFieldError | RawSourceRecordError
  >
> => {
  const prepared = prepareDocumentPart(declaration, observed);
  if (Result.isError(prepared)) {
    return prepared;
  }
  const { documentPart, encodedBody } = prepared.value;
  if (documentPart === null || encodedBody === null) {
    return Result.ok({ type: "not-declared" });
  }
  const metadata = readTypedMetadata(declaration, observed);
  if (Result.isError(metadata)) {
    return metadata;
  }
  const attempted = await Result.tryPromise({
    try: async () =>
      await rawPayloadWriter({
        result: {
          ...observed,
          sourceRawBytes: encodedBody,
          sourceRawObjects: undefined,
        },
        sourceId,
        ownerId: decisionId,
        contentType: COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
        storedKey: null,
        storedContentType: null,
        window: rawWindow,
        onWriteStart,
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
      }),
    catch: (cause) => cause,
  });
  const stored = attempted.andThen((result) => result);
  if (Result.isError(stored)) {
    signal?.throwIfAborted();
    const targetMismatchKey = rawCopyTargetMismatchKey(stored);
    if (targetMismatchKey !== null) {
      logger.warn("case_law.ingestion.source_raw_target_mismatch", {
        sourceId,
        decisionId,
        key: targetMismatchKey,
      });
    }
    const refusal = RawSourceRecordError.fromWrite(stored.error, decisionId);
    if (refusal !== null) {
      return Result.err(refusal);
    }
    observeFailure(stored.error, {
      sink: heldDecisionRawWriteFailed,
      ctx: { source: sourceId, decisionId, step: "stageOwnCollectionPart" },
    });
    return Result.ok({ type: "unavailable" });
  }
  const key =
    stored.value ??
    panic("A supplied own collection body needs its immutable key");
  return Result.ok({
    type: "stored",
    part: {
      documentPart,
      metadata: metadata.value,
      body: { key, sha256: sha256Hex(encodedBody) },
    },
  });
};

/** A new canonical row and its self-part become visible in the same transaction. */
export const persistOwnCollectionPartTx = async (
  heldDecision: HeldDecisionGate | null,
  write: DecisionRowWrite,
  scopedDb: ScopedDb,
): Promise<void> => {
  const part = write.ownCollectionPart;
  if (part === undefined) {
    return;
  }
  const { tx, check } =
    heldDecision ??
    panic("A self-part needs its source attachment declaration");
  const sourceDocumentId =
    check.observation.observed.sourceDocumentId ??
    panic("A self-part needs its publisher post identity");
  const planned = await readAttachmentTx(tx, write.sourceId, sourceDocumentId);
  const written = await writeAttachmentTx(tx, {
    declaration: check.declaration,
    observation: check.observation,
    sourceId: write.sourceId,
    scopedDb,
    observedAt: write.observedAt,
    observationOrder: write.observationOrder,
    rawWindow: write.rawWrites.window,
    sourceDocumentId,
    metadata: part.metadata,
    documentPart: part.documentPart,
    body: part.body,
    host: {
      id: write.decisionId,
      sourceId: write.sourceId,
      redactedAt: null,
      ecli: write.result.ecli ?? null,
    },
    basis:
      write.persistedDecisionDate === null ||
      write.persistedDecisionDate === undefined
        ? HELD_DECISION_MATCH_BASIS.ECLI
        : HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    planned,
    raw: {
      key: write.rawArtifact.sourceRawS3Key,
      contentType: write.rawArtifact.sourceRawContentType,
    },
    declared: declaredIdentifiersOf(
      check.declaration,
      check.observation.observed,
    ),
  });
  if (written.type !== "written") {
    panic("A newly inserted self-part must settle under its insertion fence");
  }
};

type WriteAttachmentPayloadsOptions = {
  options: AttachToHeldDecisionOptions;
  host: HostDecision;
  stored: StoredAttachment | undefined;
  encodedBody: Uint8Array | null;
  contentType: string;
};

const writeAttachmentPayloads = async ({
  options,
  host,
  stored,
  encodedBody,
  contentType,
}: WriteAttachmentPayloadsOptions) => {
  const {
    observation: { observed },
    signal,
    s3Policy,
    rawPayloadWriter = writeOwnedRawPayload,
  } = options;
  const attempted = await Result.tryPromise({
    try: async () => {
      const raw = await rawPayloadWriter({
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        result: observed,
        sourceId: host.sourceId,
        ownerId: host.id,
        contentType,
        storedKey: stored?.sourceRawS3Key ?? null,
        storedContentType: stored?.sourceRawContentType ?? null,
        window: options.rawWindow,
      });
      if (Result.isError(raw)) {
        return raw;
      }
      if (encodedBody === null) {
        return Result.ok({ rawKey: raw.value, body: null });
      }
      const storedBodyKey = stored?.documentBodyS3Key ?? null;
      const body = await rawPayloadWriter({
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        result: {
          ...observed,
          sourceRawBytes: encodedBody,
          sourceRawObjects: undefined,
        },
        sourceId: host.sourceId,
        ownerId: host.id,
        contentType: COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
        storedKey: storedBodyKey,
        storedContentType:
          storedBodyKey === null ? null : COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
        window: options.rawWindow,
      });
      return body.map((key) => ({
        rawKey: raw.value,
        body:
          key === undefined
            ? panic("A supplied collection body must have its immutable key")
            : { key, sha256: sha256Hex(encodedBody) },
      }));
    },
    catch: (cause) => cause,
  });
  return attempted.andThen((result) => result);
};

const attachmentPublisherIdentity = (
  observation: ObservedDecision,
): Result<string, UnpersistableDecisionFieldError> => {
  const { observed } = observation;
  const sourceDocumentId = observed.sourceDocumentId;
  if (sourceDocumentId === undefined || sourceDocumentId.length === 0) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message:
          "A collection post requires its stable publisher document identity",
        field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
      }),
    );
  }
  const hasTuple =
    observed.caseNumber.length > 0 &&
    observation.persistedDecisionDate !== null &&
    observation.persistedDecisionDate !== undefined;
  const hasEcli =
    heldDecisionEcliIdentity(observed.country, observed.ecli) !== null;
  if (!hasTuple && !hasEcli) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message:
          "A collection post needs a decision date or ECLI to establish its ruling identity",
        field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
      }),
    );
  }
  return Result.ok(sourceDocumentId);
};

type AttachmentVersion = {
  stored: StoredAttachment | undefined;
  rawHash: string;
  declared: ReturnType<typeof declaredIdentifiersOf>;
  documentPart: PlanAttachmentOptions["documentPart"];
  encodedBody: Uint8Array | null;
  metadata: PlanAttachmentOptions["metadata"];
};

const sameAttachmentVersion = ({
  stored,
  rawHash,
  declared,
  documentPart,
  encodedBody,
  metadata,
}: AttachmentVersion): boolean =>
  stored?.sourceHash === rawHash &&
  JSON.stringify(sortDeep(stored.documentPart)) ===
    JSON.stringify(sortDeep(documentPart)) &&
  stored.documentBodySha256 ===
    (encodedBody === null ? null : sha256Hex(encodedBody)) &&
  JSON.stringify(sortDeep(stored.declaredIdentifiers)) ===
    JSON.stringify(sortDeep(declared)) &&
  JSON.stringify(sortDeep(stored.metadata)) ===
    JSON.stringify(sortDeep(metadata));

/**
 * What an observation changes on the stored attachment. One without text never
 * replaces a stored document: only the version already held is unchanged.
 */
const attachmentChange = (
  observed: ObservedDecision["observed"],
  version: AttachmentVersion,
): "unchanged" | "changed" | "loses-document" => {
  if (sameAttachmentVersion(version)) {
    return "unchanged";
  }
  const { stored, rawHash, documentPart } = version;
  if (
    stored === undefined ||
    payloadCarriesDocument({
      text: observed.fulltext ?? null,
      sections: observed.sections ?? null,
      ast: observed.documentAst,
    })
  ) {
    return "changed";
  }
  if (stored.documentBodyS3Key !== null) {
    return "loses-document";
  }
  // A part stored before its document was kept is read from its page, so the
  // page is its document. A source without document parts keeps none.
  if (documentPart === null || stored.sourceRawS3Key === null) {
    return "changed";
  }
  return stored.sourceHash === rawHash ? "unchanged" : "loses-document";
};

/**
 * The host a stored attachment still belongs to when a raw rewrite meets other
 * bytes at its target, or null when no attached raw pointer exists to retain.
 */
const retainedHostOnTargetMismatch = (
  stored: StoredAttachment | undefined,
): SafeId<"caseLawDecision"> | null => {
  if (stored === undefined) {
    return null;
  }
  return stored.hostDecisionId !== null && stored.sourceRawS3Key !== null
    ? stored.hostDecisionId
    : null;
};

/**
 * The write-time step of a source that declares `HeldDecisionAttachment`:
 * attach the record to the one held decision it names, park it when several
 * or a withdrawn one match, or hand it back to be written as a decision of
 * its own. Replays are a fixed point: an unchanged or older observation of
 * an attached record writes nothing.
 */
export const attachToHeldDecision = async (
  options: AttachToHeldDecisionOptions,
): Promise<
  Result<
    HeldDecisionAttachmentStep,
    | UnpersistableDecisionFieldError
    | IngestionFailureEvidenceError
    | RawSourceRecordError
  >
> => {
  const { declaration, observation, sourceId, scopedDb, signal } = options;
  const { observed } = observation;
  const publisherIdentity = attachmentPublisherIdentity(observation);
  if (Result.isError(publisherIdentity)) {
    return publisherIdentity;
  }
  const sourceDocumentId = publisherIdentity.value;
  const metadata = readTypedMetadata(declaration, observed);
  if (Result.isError(metadata)) {
    return metadata;
  }
  const preparedPart = prepareDocumentPart(declaration, observed);
  if (Result.isError(preparedPart)) {
    return preparedPart;
  }
  const { documentPart, encodedBody } = preparedPart.value;
  const planOptions: PlanAttachmentOptions = {
    ...options,
    sourceDocumentId,
    metadata: metadata.value,
    documentPart,
  };
  const proceeding = czIsirProceedingFromMetadata(observed.metadata);
  const writeDb = isirProceedingWriteDb(scopedDb, sourceId, proceeding);
  const plan = await runExclusiveCitationGraphTransaction(
    writeDb,
    async (tx): Promise<AttachmentPlan> =>
      (await isIsirProceedingStruckOffTx(tx, sourceId, proceeding))
        ? { type: "settled", step: settled(null, TAKEN_DOWN) }
        : await planAttachmentTx(tx, planOptions),
  );
  if (plan.type === "refused") {
    return Result.err(plan.error);
  }
  if (plan.type === "settled") {
    return Result.ok(plan.step);
  }
  const { host, basis, stored, writeRoute, declaresIdentifiers } = plan;
  const declared = declaredIdentifiersOf(declaration, observed);
  const change = attachmentChange(observed, {
    stored,
    rawHash: observed.rawHash,
    // Compared as stored: a source that may not declare stores none.
    declared: declaresIdentifiers ? declared : [],
    documentPart,
    encodedBody,
    metadata: metadata.value,
  });
  if (change === "loses-document") {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message:
          "A textless collection observation cannot replace its retained document snapshot",
        field: UNPERSISTABLE_DECISION_FIELDS.HELD_DECISION_ATTACHMENT,
      }),
    );
  }
  // A record that moved to another host is written there, unchanged or not.
  const staysOnHost =
    declaration.recordKind !== "companion" ||
    stored?.hostDecisionId === host.id;
  if (staysOnHost && change === "unchanged") {
    return Result.ok(
      writeRoute === "own-row"
        ? { type: "own-row" }
        : settled({ type: "unchanged", hostDecisionId: host.id }),
    );
  }

  signal?.throwIfAborted();
  const contentType = observed.sourceRawContentType ?? "text/plain";
  const rawWindow =
    proceeding === null || host.sourceId === sourceId
      ? options.rawWindow
      : isirAttachmentRawWindow(scopedDb, options.rawWindow, {
          ...proceeding,
          sourceId,
          sourceDocumentId,
          hostDecisionId: host.id,
          hostSourceId: host.sourceId,
        });
  const raw = await writeAttachmentPayloads({
    options: { ...options, rawWindow },
    host,
    stored,
    encodedBody,
    contentType,
  });
  if (Result.isError(raw)) {
    signal?.throwIfAborted();
    if (isIsirProceedingWithdrawal(raw.error)) {
      return Result.ok(settled(null, TAKEN_DOWN));
    }
    const targetMismatchKey = rawCopyTargetMismatchKey(raw);
    if (targetMismatchKey !== null) {
      logger.warn("case_law.ingestion.source_raw_target_mismatch", {
        sourceId,
        hostDecisionId: host.id,
        sourceDocumentId,
        key: targetMismatchKey,
        storedKey: stored?.sourceRawS3Key ?? null,
      });
      const retainedHostId = retainedHostOnTargetMismatch(stored);
      if (retainedHostId !== null) {
        return Result.ok(
          writeRoute === "own-row"
            ? { type: "own-row" }
            : settled({
                type: "unchanged",
                hostDecisionId: retainedHostId,
              }),
        );
      }
    }
    const refusal = RawSourceRecordError.fromWrite(raw.error);
    if (refusal !== null) {
      return Result.err(refusal);
    }
    // Transport failures hold the cursor.
    observeFailure(raw.error, {
      sink: heldDecisionRawWriteFailed,
      ctx: {
        source: sourceId,
        decisionId: host.id,
        step: "attachToHeldDecision.rawWrite",
      },
    });
    return Result.ok(
      settled(null, {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE,
      }),
    );
  }
  const rawKey = raw.value.rawKey ?? null;

  signal?.throwIfAborted();
  const written = await runExclusiveCitationGraphTransaction(
    writeDb,
    async (tx) =>
      (await isIsirProceedingStruckOffTx(tx, sourceId, proceeding))
        ? { type: "proceeding-struck-off" as const }
        : await writeAttachmentTx(tx, {
            ...planOptions,
            host,
            basis,
            planned: stored,
            raw: {
              key: rawKey,
              contentType: rawKey === null ? null : contentType,
            },
            body: raw.value.body,
            declared,
          }),
  );
  switch (written.type) {
    case "proceeding-struck-off":
      return Result.ok(settled(null, TAKEN_DOWN));
    case "contention":
      return Result.ok(settled(null, RECONCILE_CONTENTION));
    case "too-many-identifiers":
      return Result.err(
        new UnpersistableDecisionFieldError({
          message: `Declaring these identifiers would give the held decision more than ${DECISION_IDENTIFIER_STORED_MAX_COUNT}`,
          field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER_COUNT,
        }),
      );
    case "written":
      break;
    default:
      written satisfies never;
      return panic(`Unhandled attachment write: ${String(written)}`);
  }
  logger.info(HELD_DECISION_ATTACHED, {
    sourceId,
    sourceDocumentId,
    hostDecisionId: host.id,
    basis,
  });
  return Result.ok(
    writeRoute === "own-row"
      ? { type: "own-row" }
      : settled({ type: "attached", hostDecisionId: host.id, basis }),
  );
};

export type HeldAttachmentRemoval = { type: "absent" } | { type: "removed" };

/**
 * Remove a record its publisher no longer serves from the decision it
 * enriches: the attachment row goes, its declared identifiers leave the host
 * unless another claim still holds them. The caller erases its listed
 * payloads once this has committed. A later observation, should the
 * publisher serve the record again, attaches it anew.
 *
 * No stored object is deleted. The record's raw payload and document body
 * are content-addressed under the host's prefix, where the host row, a
 * self-part or another post with the same bytes may name the same key, so
 * they stay there unserved and go with the host's erasure, which deletes the
 * whole prefix. A record observed again with the same bytes reuses its keys.
 * Payloads superseded by a rewrite are not reclaimed while the host lives.
 */
export const removeHeldAttachmentAtPublisher = async ({
  scopedDb,
  sourceId,
  sourceDocumentId,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
}): Promise<HeldAttachmentRemoval> =>
  await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
    await lockSourceIdentitiesTx(tx, sourceId, [sourceDocumentId]);
    const stored = await readAttachmentTx(tx, sourceId, sourceDocumentId);
    if (stored === undefined) {
      return { type: "absent" };
    }
    const host =
      stored.hostDecisionId === null
        ? undefined
        : (
            await tx
              .select({
                id: caseLawDecisions.id,
                sourceId: caseLawDecisions.sourceId,
              })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.id, stored.hostDecisionId))
              .limit(1)
          ).at(0);
    // A host retired since is searched as the decision it was retired into,
    // also once its own row is gone.
    const projected =
      stored.hostDecisionId === null
        ? undefined
        : await projectedHostTx(tx, stored.hostDecisionId);
    const projectionLock =
      projected === undefined
        ? null
        : await lockHostProjectionsTx(
            tx,
            host === undefined ? [projected] : [projected, host],
          );
    // audit: skip — publisher removal of a source record; its host decision stays
    await tx
      .delete(caseLawHeldDecisionAttachments)
      .where(attachmentKey(sourceId, sourceDocumentId));
    if (host !== undefined) {
      // After the row is gone, so its own claim no longer holds them.
      await writeDecisionResolution(
        tx,
        [host.id],
        async (hostTx) => {
          await withdrawAttachmentIdentifiersTx(hostTx, {
            decisionId: host.id,
            identifiers: stored.declaredIdentifiers,
          });
          return { value: undefined, written: writtenDecisions([host]) };
        },
        { countedInputs: "kept" },
      );
    }
    if (projected !== undefined && projectionLock !== null) {
      await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
        lock: projectionLock,
        subject: { family: "case_law", entityId: projected.id },
      });
      if (host !== undefined && host.id !== projected.id) {
        await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
          lock: projectionLock,
          subject: { family: "case_law", entityId: host.id },
        });
      }
    }
    await clearIngestionFailureEvidenceTx(tx, { sourceId, sourceDocumentId });
    return { type: "removed" };
  });
