import { panic, Result, TaggedError } from "better-result";
import { deepEquals } from "bun";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  isEligibleLegislationExpression,
  LEGISLATION_IDENTITY_MODES,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
  openClaimCutoff,
} from "@stll/api-contract/legislation-expression";
import type { LegislationWindowDispositionBasis } from "@stll/api-contract/legislation-expression";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  ADAPTER_TIMEOUT,
  MAX_CYCLE_MS,
  MAX_SYNC_PAGES,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  PUBLISHER_REQUEST,
  type SliceCoverage,
  type StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { resolveLegislationAddressesTx } from "@/api/handlers/legislation/address-owner";
import { restrictLegislationDocumentUrls } from "@/api/handlers/legislation/ingestion/outbound-urls";
import {
  keepsStoredDocument,
  keptSourceHash,
  NO_VISIT_SOURCE_RAW,
  readEmptyVisit,
  withEmptyVisit,
} from "@/api/handlers/legislation/kept-document";
import {
  legislationCorpusDependencies,
  LegislationRevision,
} from "@/api/handlers/legislation/revision";
import type {
  LegislationAmendmentObservation,
  LegislationCorpusDependencies,
  LegislationCutoffRefused,
  LegislationRevisionProjection,
} from "@/api/handlers/legislation/revision";
import {
  textGapRefusal,
  textGapsRefusedError,
} from "@/api/handlers/legislation/text-gap-refusal";
import type {
  RefusedForTextGaps,
  TextGapsRefused,
} from "@/api/handlers/legislation/text-gap-refusal";
import {
  defectiveJunctions,
  impliedExpressionKind,
  opensBeforeEntryIntoForce,
  settleWindows,
  storedWindow,
  windowDisposition,
} from "@/api/handlers/legislation/version-windows";
import type { StoredWindow } from "@/api/handlers/legislation/version-windows";
import {
  isClosedBySuccessor,
  readWorkWindowsTx,
  storedWithSuccessorClose,
  withSuccessorClose,
} from "@/api/handlers/legislation/work-windows";
import type { StoredWorkWindow } from "@/api/handlers/legislation/work-windows";
import { captureError } from "@/api/lib/analytics/capture";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import {
  advanceCorpusIngestionCheckpoint,
  CORPUS_SOURCE_TYPE,
  INGESTION_CHECKPOINT_STATUS,
  type LegislationPublisherCheck,
  PUBLISHER_CHECK,
} from "@/api/lib/corpus-ingestion-checkpoint";
import {
  lockLegislationVersionRows,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { runTransactionAfter } from "@/api/lib/db/fenced-transaction";
import { isCorpusObjectInUseTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  areStillUnheldTx,
  askForUnheldCorpusAddresses,
  deleteHeldCorpusObject,
  lockCorpusAddressesTx,
  readHeldCorpusAddressesTx,
} from "@/api/lib/legal-search/corpus-address-holds";
import type { UnheldCorpusAddresses } from "@/api/lib/legal-search/corpus-address-holds";
import {
  lockActiveCorpusProjectionSourceByIdTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import type { ActiveCorpusProjectionSourceLock } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { storedCorpusWrite } from "@/api/lib/legal-search/corpus-storage";
import {
  canStartCyclePage,
  startCycleDeadline,
} from "@/api/lib/legal-search/cycle-deadline";
import { syncLegislationAmendmentsTx } from "@/api/lib/legal-search/legislation-amendments";
import {
  storedLegislationStatus,
  typedLegislationClassification,
} from "@/api/lib/legal-search/legislation-expression-classification";
import type { LegislationExpressionClassification } from "@/api/lib/legal-search/legislation-expression-classification";
import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";
import type {
  LegislationDocumentInput,
  LegislationInlineScripts,
  LegislationSourceAdapter,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { readLegislationOriginal } from "@/api/lib/legal-search/legislation-stored-original";
import { matchesStoredReading } from "@/api/lib/legal-search/legislation-version-blocks";
import { recoverVersionChanges } from "@/api/lib/legal-search/legislation-version-changes-recovery";
import { syncLegislationWorkIdentifiersTx } from "@/api/lib/legal-search/legislation-work-identifiers";
import { syncLegislationWorkNamesTx } from "@/api/lib/legal-search/legislation-work-names";
import {
  RAW_SOURCE_FAMILY,
  rawCopyTargetMismatchKey,
  rawSourcePayloadKey,
  writeRawSourcePayload,
} from "@/api/lib/legal-search/raw-source-storage";
import type { WriteRawSourcePayload } from "@/api/lib/legal-search/raw-source-storage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

export { legislationSourceHash } from "@/api/handlers/legislation/revision";
export type { LegislationCorpusDependencies } from "@/api/handlers/legislation/revision";

/**
 * Legislation ingestion. The canonical, source-agnostic entry is
 * `processLegislationDocument` (store + upsert), which any source feeds;
 * `runLegislationIngestion` drives one `LegislationSourceAdapter` through it.
 * The substrate (object storage, corpus index, pg-fts projection, search,
 * erasure) is shared with case law via the `legislation` family, and so is
 * the adapter contract — see
 * `apps/api/src/lib/legal-search/legislation-ingestion-types.ts`.
 *
 * Sanitisation is pipeline-level (`sanitizeInput`), so adapters must not
 * sanitise. So is the outbound URL boundary (`restrictLegislationDocumentUrls`),
 * so adapters declare their origins and do not check them.
 */

/** What storing one legislation document produced. */
export type ProcessLegislationResult =
  | {
      type: "text-held-for-reread";
      id: SafeId<"legislationDocument">;
      amendmentObservation: LegislationAmendmentObservation;
    }
  | { type: "publisher-wording-unproven" }
  | {
      type: "stored";
      id: SafeId<"legislationDocument">;
      inserted: boolean;
      skipped: boolean;
      amendmentObservation: LegislationAmendmentObservation;
    }
  | {
      /**
       * The publisher's payload could not be stored, so no row was
       * written either. Writing one would persist the new sourceHash without
       * its raw payload, and the dedup check would then skip this document
       * forever — losing the payload rather than retrying it.
       */
      type: "source-raw-write-failed";
    }
  | { type: "corpus-write-failed" }
  /**
   * A stored payload the row keeps is being removed, or moved while it was
   * written. Nothing was written; the caller holds its cursor.
   */
  | { type: "corpus-address-busy" }
  | { type: "cutoff-refused"; error: LegislationCutoffRefused }
  | TextGapsRefused
  | CountryRefreshRefused;

/**
 * The writer contract this code writes under. A database fence refuses a
 * source-hash write from a transaction that has not declared it, so a writer
 * built before publisher identities existed, whose lookup by version window
 * can land on the wrong one of two same-day versions, cannot overwrite a row.
 */
export const LEGISLATION_WRITER_CONTRACT = "expression-v2";

export const declareWriterContract = async (tx: Transaction): Promise<void> => {
  await tx.execute(
    sql`SELECT set_config('stella.legislation_writer_contract', ${LEGISLATION_WRITER_CONTRACT}, true)`,
  );
};

/** What a write left of its Work's windows, for the report after it commits. */
type WorkWindowsOutcome = {
  /** The other versions whose window this write closed. */
  closed: readonly SafeId<"legislationDocument">[];
  /** Junctions of the versions this write changed that no read should meet. */
  defects: ReturnType<typeof defectiveJunctions<StoredWorkWindow>>;
};

const UNTOUCHED_WINDOWS: WorkWindowsOutcome = { closed: [], defects: [] };

type WorkWindowsOptions = {
  /** The Work's versions as stored, without the one being written. */
  others: readonly StoredWorkWindow[];
  /** The version being written, or null where it is none a read could meet. */
  own: StoredWorkWindow | null;
};

/** The Work's windows with the written version among them, and what moves. */
const planWorkWindows = ({ others, own }: WorkWindowsOptions) => {
  const stored = own === null ? others : [...others, own];
  const settled = settleWindows(stored);
  return {
    settled,
    own: settled.find(({ id }) => id === own?.id) ?? null,
    closes: settled.filter(
      (window, index) => window.id !== own?.id && window !== stored[index],
    ),
  };
};

/** The window a revision states for its row, or null where it has no start. */
const statedWorkWindow = (
  id: SafeId<"legislationDocument">,
  { input, window }: LegislationRevision,
): StoredWorkWindow | null =>
  window.versionValidFrom === null
    ? null
    : {
        id,
        validFrom: window.versionValidFrom,
        validTo: window.versionValidTo,
        closedBySuccessor: isClosedBySuccessor(
          input.metadata,
          window.versionValidTo,
        ),
      };

const synchronizeProjectionTx = async (
  tx: Transaction,
  lock: ActiveCorpusProjectionSourceLock | null,
  entityId: SafeId<"legislationDocument">,
): Promise<void> => {
  if (lock === null) {
    return;
  }
  await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
    lock,
    subject: { family: "legislation", entityId },
  });
};

/**
 * A Work's windows once the closes a write makes are recorded. Only
 * `closeWorkWindowsTx` makes one, and the version's own row is written from
 * one, so no window closes without the audit row that names it.
 */
class ClosedWorkWindows {
  readonly #plan: ReturnType<typeof planWorkWindows>;

  constructor(plan: ReturnType<typeof planWorkWindows>) {
    this.#plan = plan;
  }

  /** The written version's window, or null where no read could meet it. */
  get own() {
    return this.#plan.own;
  }

  /** What a write that changed `written`, or no row of its own, leaves. */
  outcome(written: SafeId<"legislationDocument"> | null): WorkWindowsOutcome {
    const closed = this.#plan.closes.map(({ id }) => id);
    const changed = new Set(written === null ? closed : [written, ...closed]);
    return {
      closed,
      defects: defectiveJunctions(this.#plan.settled).filter(
        ({ earlier, later }) =>
          changed.has(earlier.id) || changed.has(later.id),
      ),
    };
  }
}

type CloseWorkWindowsOptions = WorkWindowsOptions & {
  lock: ActiveCorpusProjectionSourceLock | null;
  /** The written version's row as it stands, where it has one. */
  row: StoredVersion | undefined;
};

/**
 * Close every window a write ends: the other versions' rows here, with their
 * projections, and the written version's own where it already has a successor,
 * which its row write then stores. One audit row names all of them. The source
 * hash stays: it fingerprints what the publisher stated, and the close is not
 * the publisher's statement. The caller holds the rows' locks.
 *
 * An end the publisher states is ingested content and gets no audit row.
 */
const closeWorkWindowsTx = async (
  tx: Transaction,
  { others, own, lock, row }: CloseWorkWindowsOptions,
): Promise<ClosedWorkWindows> => {
  const plan = planWorkWindows({ others, own });
  if (plan.closes.length > 0) {
    const rows = JSON.stringify(
      plan.closes.map(({ id, validTo }) => ({ id, valid_to: validTo })),
    );
    await tx
      .update(legislationDocuments)
      .set({
        versionValidTo: sql`closes.valid_to::date`,
        claimCutoff: null,
        metadata: storedWithSuccessorClose(sql`closes.valid_to`),
      })
      .from(
        sql`jsonb_to_recordset(${rows}::text::jsonb) AS closes(id uuid, valid_to text)`,
      )
      .where(eq(legislationDocuments.id, sql`closes.id`));
  }
  // As for the others, only a window a later version moved from where it was
  // stated, and then only where the row does not hold that close already.
  const ownCloses =
    plan.own !== null &&
    plan.own !== own &&
    plan.own.validTo !== (row?.versionValidTo ?? null)
      ? [plan.own]
      : [];
  const closed = [...plan.closes, ...ownCloses];
  await recordSystemAudit(tx, "system:legislation-window-close", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { closedVersions: closed.length },
    changedIds: closed.map(({ id }) => id),
  });
  for (const { id } of plan.closes) {
    // db-await-in-loop: the one version this write replaces, or those a Work stored open before its windows were settled
    await synchronizeProjectionTx(tx, lock, id);
  }
  return new ClosedWorkWindows(plan);
};

/**
 * Report a Work whose windows do not meet edge to edge once a write has
 * committed, or a text as first published that opens before its act takes
 * effect.
 *
 * Every connector's rows pass through here, so this is where the class of
 * defect that leaves a day uncovered (a publisher's inclusive end date stored
 * as the exclusive bound) or doubly covered (overlapping windows) is caught,
 * on the first crawl that writes two adjacent versions, rather than at a
 * point-in-time read months later. It reads the state the write leaves, after
 * the windows its versions close are closed, so a version that merely arrived
 * before or after its neighbour is no report. Telemetry, not a refusal: the
 * row is still the best text the corpus has for its window, and the fix is in
 * the connector. A wider gap is a version not yet ingested and is not
 * reported; the coverage census owns it.
 */
const reportWorkWindows = ({
  input,
  documentId,
  classification,
  defects,
}: {
  input: LegislationDocumentInput;
  documentId: SafeId<"legislationDocument">;
  /** What the write stored the version as, or null where it wrote none. */
  classification: LegislationExpressionClassification | null;
  defects: WorkWindowsOutcome["defects"];
}): void => {
  const entryIntoForce = input.effectiveDate ?? null;
  if (
    classification !== null &&
    isEligibleLegislationExpression(classification) &&
    opensBeforeEntryIntoForce(input.version, entryIntoForce)
  ) {
    logger.error("legislation.ingestion.version_before_entry_into_force", {
      documentId,
      sourceId: input.sourceId,
      eli: input.eli,
      language: input.language,
      validFrom: storedWindow(input.version).versionValidFrom ?? "",
      entryIntoForce: entryIntoForce ?? "",
    });
  }
  for (const defect of defects) {
    logger.error("legislation.ingestion.version_window_discontiguous", {
      documentId,
      sourceId: input.sourceId,
      eli: input.eli,
      language: input.language,
      earlierValidFrom: defect.earlier.validFrom,
      earlierValidTo: defect.earlier.validTo ?? "open",
      laterValidFrom: defect.later.validFrom,
      junction: defect.junction.type,
      overlapDays:
        defect.junction.type === "overlap" ? defect.junction.days : 0,
    });
  }
};

/** The raw-payload pointers a row carries, and what a run may write to them. */
type StoredSourceRaw = {
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
};

type StoreSourceRawOptions = {
  input: LegislationDocumentInput;
  existing: StoredSourceRaw | undefined;
  writeSourceRaw: WriteRawSourcePayload;
};

/**
 * Store this observation's payload and return the pointers the row
 * should carry, or null when the write failed.
 *
 * An observation that carries no payload keeps whatever the row already
 * records: a later listing-only refresh must not erase a payload an earlier
 * fetch proved.
 */
type StoreSourceRawOutcome =
  { status: "stored"; value: StoredSourceRaw } | { status: "write-failed" };

const storeSourceRaw = async ({
  input,
  existing,
  writeSourceRaw,
}: StoreSourceRawOptions): Promise<StoreSourceRawOutcome> => {
  const stored = {
    sourceRawS3Key: existing?.sourceRawS3Key ?? null,
    sourceRawContentType: existing?.sourceRawContentType ?? null,
  };
  const data = input.sourceRaw;
  if (data === undefined) {
    return { status: "stored", value: stored };
  }
  const contentType = input.sourceRawContentType ?? PLAIN_TEXT_MIME_TYPE;
  const written = await Result.tryPromise({
    try: async () =>
      await writeSourceRaw({
        owner: {
          family: RAW_SOURCE_FAMILY.LEGISLATION,
          sourceId: input.sourceId,
        },
        data,
        contentType,
        storedKey: stored.sourceRawS3Key,
        storedContentType: stored.sourceRawContentType,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(written)) {
    const mismatchKey = rawCopyTargetMismatchKey(written);
    logger.error("legislation.ingestion.source_raw_write_failed", {
      sourceId: input.sourceId,
      eli: input.eli,
      ...(mismatchKey === null ? {} : { key: mismatchKey }),
    });
    captureError(
      written.error,
      handlerErrorContext("legislation.storeSourceRaw.written_error", {
        sourceId: input.sourceId,
        step: "processLegislationDocument.sourceRawWrite",
      }),
    );
    return { status: "write-failed" };
  }
  return {
    status: "stored",
    value: { sourceRawS3Key: written.value, sourceRawContentType: contentType },
  };
};

/**
 * What the input says the version is: the kind its connector states, or the
 * one its window implies, and the disposition its window declares.
 *
 * A typed version (anything but an effective consolidation or unversioned
 * work) must carry the publisher's id. Without one it is found by its start
 * date, which two versions opening the same day share, so its classification
 * could land on the other one; that is a connector defect, named here.
 */
const statedClassification = (
  input: LegislationDocumentInput,
): LegislationExpressionClassification => {
  const implied = impliedExpressionKind(input.version);
  const expressionKind = input.expression?.kind ?? implied;
  // `unversioned` and `as-published` windows hold that kind and no other, and
  // an unversioned text has no other window. A text as published may still
  // carry a window that never applied, which names no kind.
  if (
    expressionKind !== implied &&
    (implied !== "consolidation" ||
      expressionKind === "unversioned" ||
      (expressionKind === "as-published" &&
        input.version.type === "consolidation"))
  ) {
    return panic("legislation expression kind contradicts its window", {
      eli: input.eli,
      kind: expressionKind,
      window: input.version.type,
    });
  }
  const classification = {
    expressionKind,
    ...windowDisposition(input.version),
  };
  if (
    input.expression === undefined &&
    typedLegislationClassification(classification) !== null
  ) {
    return panic("a typed legislation version needs the publisher's id", {
      eli: input.eli,
      ...classification,
    });
  }
  return classification;
};

/**
 * Whether a live listing of the version lifts its withdrawal. It does where
 * the withdrawal says only that the publisher stopped listing the version (or
 * kept it out of the corpus), which a listing now answers. A withdrawal for
 * any other reason is the census's to lift, whatever a writer sees. Total over
 * the reasons, so one added there does not compile until it is decided here.
 */
const LIFTED_BY_A_LIVE_LISTING = {
  "publisher-unlisted": true,
  "listed-not-stored": true,
  "deferred-promulgated": false,
  "taken-down": false,
} as const satisfies Record<
  (typeof LEGISLATION_WINDOW_DISPOSITION_BASES)["withdrawn"][number],
  boolean
>;

const LIFTABLE_WITHDRAWAL_BASES: readonly LegislationWindowDispositionBasis[] =
  LEGISLATION_WINDOW_DISPOSITION_BASES.withdrawn.filter(
    (basis) => LIFTED_BY_A_LIVE_LISTING[basis],
  );

/**
 * Whether this observation returns a withdrawn row to readers. Only one
 * declared `live` does: a snapshot, a replay of a stored payload, or a writer
 * that states no origin proves what the publisher listed at some point, not
 * now. Nor does one that brings no document lift the withdrawal of a row that
 * keeps its own: the withdrawal took that text from readers, and only a text
 * read again gives one back. Nor one whose document comes without an original
 * where the row has one: its words would stand beside an original they were
 * not read from.
 */
const liftsWithdrawal = (
  revision: LegislationRevision,
  existing: StoredVersion | undefined,
): boolean =>
  existing?.windowDisposition === "withdrawn" &&
  revision.origin === "live" &&
  !keepsStoredDocument(existing, revision) &&
  (!revision.carriesDocument ||
    revision.carriesOriginal ||
    existing.sourceRawS3Key === null) &&
  existing.windowDispositionBasis !== null &&
  LIFTABLE_WITHDRAWAL_BASES.includes(existing.windowDispositionBasis);

/** What the stored wording says of a visit's reading, its withdrawal aside. */
type WordingComparison = "ordinary" | "publish" | "hold";

/**
 * What a visit does with the version's words, and what the row will say the
 * version is. Lifting a withdrawal always publishes the visit's own reading:
 * it is a kind of its own, so it can never also be a hold.
 */
type VersionDecision = {
  type: "lift" | "publish" | "hold";
  classification: LegislationExpressionClassification;
};

type DecideVersionOptions = {
  revision: LegislationRevision;
  stated: LegislationExpressionClassification;
  existing: StoredVersion | undefined;
  wording: WordingComparison;
};

/**
 * The one place a version is decided, before the payload write and again from
 * the locked row. The row says what the input states, unless it is a
 * withdrawal this observation cannot lift. Then the row keeps exactly what it
 * holds (kind, disposition and basis), and only its payload is refreshed.
 */
const decideVersion = ({
  revision,
  stated,
  existing,
  wording,
}: DecideVersionOptions): VersionDecision => {
  if (liftsWithdrawal(revision, existing)) {
    return { type: "lift", classification: stated };
  }
  return {
    type: wording === "hold" ? "hold" : "publish",
    classification:
      existing?.windowDisposition === "withdrawn"
        ? {
            expressionKind: existing.expressionKind,
            windowDisposition: existing.windowDisposition,
            windowDispositionBasis: existing.windowDispositionBasis,
          }
        : stated,
  };
};

const hasStoredClassification = (
  row: StoredVersion,
  classification: LegislationExpressionClassification,
): boolean =>
  row.expressionKind === classification.expressionKind &&
  row.windowDisposition === classification.windowDisposition &&
  row.windowDispositionBasis === classification.windowDispositionBasis;

/**
 * Serialise every write that could give one publisher identity a row: the
 * claim of a legacy row and the insert of a new one. Until the identity is
 * unique in the database (a later release builds that index online), this
 * transaction-scoped lock is what keeps two writers from storing one version
 * twice.
 */
const lockExpressionIdentity = async (
  tx: Transaction,
  input: LegislationDocumentInput,
  publisherId: string,
): Promise<void> => {
  const key = JSON.stringify([
    "legislation-expression",
    input.sourceId,
    input.eli,
    input.language,
    publisherId,
  ]);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
};

const STORED_VERSION_COLUMNS = {
  metadata: legislationDocuments.metadata,
  country: legislationDocuments.country,
  id: legislationDocuments.id,
  sourceHash: legislationDocuments.sourceHash,
  sourceObservationOrder: legislationDocuments.sourceObservationOrder,
  publisherExpressionId: legislationDocuments.publisherExpressionId,
  slug: legislationDocuments.slug,
  // The write the row records for its corpus payload, so the corpus
  // write can refuse re-PUTting objects it already proved.
  contentHash: legislationDocuments.contentHash,
  textS3Key: legislationDocuments.textS3Key,
  normalizedS3Key: legislationDocuments.normalizedS3Key,
  astS3Key: legislationDocuments.astS3Key,
  sourceRawS3Key: legislationDocuments.sourceRawS3Key,
  sourceRawContentType: legislationDocuments.sourceRawContentType,
  expressionKind: legislationDocuments.expressionKind,
  windowDisposition: legislationDocuments.windowDisposition,
  windowDispositionBasis: legislationDocuments.windowDispositionBasis,
  versionValidTo: legislationDocuments.versionValidTo,
  holdsDocument: rowHoldsDocumentFor(legislationDocuments),
};

type StoredVersion = {
  holdsDocument: boolean;
  versionValidTo: string | null;
  metadata: Record<string, unknown> | null;
  country: string;
  slug: string | null;
  id: SafeId<"legislationDocument">;
  sourceHash: string | null;
  sourceObservationOrder: bigint;
  publisherExpressionId: string | null;
  contentHash: string | null;
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
} & LegislationExpressionClassification;

class LegislationCountryChangeRefused extends TaggedError(
  "LegislationCountryChangeRefused",
)<{
  message: string;
  documentId: SafeId<"legislationDocument">;
  storedCountry: string;
  requestedCountry: string;
}> {}

const COUNTRY_DISAGREEMENT_IDENTITY_CAP = 8;

type CountryDisagreementEntry = {
  requestedCountry: string;
  publisherIdentity: string | null;
  firstRefusedAt: string;
  lastRefusedAt: string;
};

type CountryDisagreement = {
  type: "country-disagreement";
  /** Identity keys are JSON encodings, including null for a missing identity. */
  entries: Record<string, CountryDisagreementEntry>;
  overflow: boolean;
  /** Every observation beyond the cap, repeats included; NOT distinct identities. */
  overflowObservationCount: number;
};

type CountryRefreshRefused = {
  type: "country-refresh-refused";
  id: SafeId<"legislationDocument">;
  error: LegislationCountryChangeRefused;
};

const cutoffFailure = failureSink({
  event: "legislation.ingestion.cutoff_refused",
  expected: [],
});

const countryRefreshFailure = failureSink({
  event: "legislation.ingestion.country_refresh_refused",
  expected: [],
});

const originalReadFailure = failureSink({
  event: "legislation.ingestion.original_read_failed",
  expected: [],
});

const uploadReclaimFailure = failureSink({
  event: "legislation.ingestion.upload_reclaim_failed",
  expected: [],
});

const canSkipStoredVersion = (
  row: StoredVersion,
  classification: LegislationExpressionClassification,
): boolean =>
  row.country.trim() !== "" && hasStoredClassification(row, classification);

const readCountryDisagreement = (
  row: StoredVersion,
): CountryDisagreement | undefined => {
  const value = row.metadata?.["countryDisagreement"];
  if (!isRecord(value) || value["type"] !== "country-disagreement") {
    return undefined;
  }
  if (
    !isRecord(value["entries"]) ||
    typeof value["overflow"] !== "boolean" ||
    typeof value["overflowObservationCount"] !== "number" ||
    !Number.isSafeInteger(value["overflowObservationCount"]) ||
    value["overflowObservationCount"] < 0 ||
    Object.keys(value["entries"]).length > COUNTRY_DISAGREEMENT_IDENTITY_CAP
  ) {
    return panic("Stored country observation note has an invalid shape");
  }
  const entries = Object.fromEntries(
    Object.entries(value["entries"]).map(([key, entry]) => {
      if (
        !isRecord(entry) ||
        typeof entry["requestedCountry"] !== "string" ||
        (entry["publisherIdentity"] !== null &&
          typeof entry["publisherIdentity"] !== "string") ||
        typeof entry["firstRefusedAt"] !== "string" ||
        typeof entry["lastRefusedAt"] !== "string" ||
        key !== JSON.stringify(entry["publisherIdentity"])
      ) {
        return panic("Stored country observation entry has an invalid shape");
      }
      return [
        key,
        {
          requestedCountry: entry["requestedCountry"],
          publisherIdentity: entry["publisherIdentity"],
          firstRefusedAt: entry["firstRefusedAt"],
          lastRefusedAt: entry["lastRefusedAt"],
        },
      ] as const;
    }),
  );
  return {
    type: "country-disagreement",
    entries,
    overflow: value["overflow"],
    overflowObservationCount: value["overflowObservationCount"],
  };
};

const countryDiffers = (
  row: StoredVersion,
  input: LegislationDocumentInput,
): boolean =>
  row.country.trim() !== "" &&
  row.country.trim().toUpperCase() !== input.country.trim().toUpperCase();

/** Called only with the row locked, before any publisher attachment or derived write. */
const observeStoredCountryTx = async (
  tx: Transaction,
  row: StoredVersion | undefined,
  input: LegislationDocumentInput,
): Promise<CountryRefreshRefused | undefined> => {
  if (row === undefined) {
    return undefined;
  }
  if (countryDiffers(row, input)) {
    const previous = readCountryDisagreement(row);
    const requestedCountry = input.country.trim().toUpperCase();
    const publisherIdentity = input.expression?.publisherId ?? null;
    const key = JSON.stringify(publisherIdentity);
    const now = Temporal.Now.instant().toString();
    const entries = new Map(
      previous === undefined ? [] : Object.entries(previous.entries),
    );
    const existing = entries.get(key);
    let overflow = previous?.overflow ?? false;
    let overflowObservationCount = previous?.overflowObservationCount ?? 0;
    if (
      existing !== undefined ||
      entries.size < COUNTRY_DISAGREEMENT_IDENTITY_CAP
    ) {
      entries.set(key, {
        requestedCountry,
        publisherIdentity,
        firstRefusedAt: existing?.firstRefusedAt ?? now,
        lastRefusedAt: now,
      });
    } else {
      // Keep the oldest entries; count EVERY overflow observation, repeats included.
      overflow = true;
      overflowObservationCount += 1;
    }
    const signal: CountryDisagreement = {
      type: "country-disagreement",
      entries: Object.fromEntries(entries),
      overflow,
      overflowObservationCount,
    };
    // audit: skip — a refusal records evidence without changing the published revision
    await tx
      .update(legislationDocuments)
      .set({
        metadata: { ...row.metadata, countryDisagreement: signal },
        updatedAt: sql`${legislationDocuments.updatedAt}`,
      })
      .where(eq(legislationDocuments.id, row.id));
    return {
      type: "country-refresh-refused",
      id: row.id,
      error: new LegislationCountryChangeRefused({
        message:
          "An existing legislation expression cannot change country during refresh",
        documentId: row.id,
        storedCountry: row.country,
        requestedCountry,
      }),
    };
  }
  return undefined;
};

const workOf = (input: LegislationDocumentInput): SQL | undefined =>
  and(
    eq(legislationDocuments.sourceId, input.sourceId),
    eq(legislationDocuments.eli, input.eli),
    eq(legislationDocuments.language, input.language),
  );

const storedVersionQuery = (tx: Transaction, where: SQL | undefined) =>
  tx
    .select(STORED_VERSION_COLUMNS)
    .from(legislationDocuments)
    .where(where)
    // Deterministic should a duplicate ever exist.
    .orderBy(asc(legislationDocuments.id))
    .limit(1);

/**
 * Lock every version row a write can change, and read the written version's
 * own as it then stands. The one place this writer locks version rows: a
 * single statement takes them in the id order every writer of several
 * versions uses. The caller finds `stored` first, under the Work's lock, which
 * keeps it the row of this version.
 */
const lockVersionRowsTx = async (
  tx: Transaction,
  stored: StoredVersion | undefined,
  alongside: readonly SafeId<"legislationDocument">[],
): Promise<StoredVersion | undefined> => {
  if (stored === undefined) {
    await lockLegislationVersionRows(tx, alongside);
    return undefined;
  }
  await lockLegislationVersionRows(tx, [stored.id, ...alongside]);
  return (
    await storedVersionQuery(tx, eq(legislationDocuments.id, stored.id))
  ).at(0);
};

/** `objectKey` is the object a removal holds: the pack, or the address itself. */
type KeptAddress = { address: string; objectKey: string };

/**
 * The addresses a write keeps from an earlier read of its row: its payloads
 * when it uploaded none, and a fetched original that was already in a pack.
 */
const keptAddresses = (
  { revision: { input }, pointers, write }: LegislationRevisionProjection,
  { sourceRawS3Key }: StoredSourceRaw,
): KeptAddress[] => {
  const payloads =
    write?.type === "uploaded"
      ? []
      : [
          pointers.textS3Key,
          pointers.normalizedS3Key,
          pointers.astS3Key,
        ].flatMap((address) => {
          if (address === null) {
            return [];
          }
          const location = parseCorpusLocation(address);
          return [
            {
              address,
              objectKey:
                location.type === "packed" ? location.packKey : address,
            },
          ];
        });
  // Without a fetched original the locked row's own address is kept. An
  // original outside a pack is never removed.
  if (input.sourceRaw === undefined || sourceRawS3Key === null) {
    return payloads;
  }
  const original = parseCorpusLocation(sourceRawS3Key);
  return original.type === "packed"
    ? [...payloads, { address: sourceRawS3Key, objectKey: original.packKey }]
    : payloads;
};

const rowHoldsAddress = (
  row: StoredVersion | undefined,
  address: string,
): boolean =>
  row !== undefined &&
  (row.textS3Key === address ||
    row.normalizedS3Key === address ||
    row.astS3Key === address ||
    row.sourceRawS3Key === address);

type LostAddressOptions = {
  kept: readonly KeptAddress[];
  /** What the write uploaded to, or null when it uploaded nothing. */
  uploaded: UnheldCorpusAddresses | null;
  row: StoredVersion | undefined;
  input: LegislationDocumentInput;
  sourceRaw: StoredSourceRaw;
};

/**
 * Why a write may not rely on its addresses, or null. Asked under their locks
 * and the row's: a row that left an address since it was read no longer kept
 * it in storage.
 */
const lostAddressTx = async (
  tx: Transaction,
  { kept, uploaded, row, input, sourceRaw }: LostAddressOptions,
): Promise<"moved" | "corpus-address-held" | null> => {
  // Without a fetched original the stored one is kept, and a row that is gone
  // keeps nothing in storage. The next attempt starts from no stored original.
  if (
    row === undefined &&
    input.sourceRaw === undefined &&
    sourceRaw.sourceRawS3Key !== null
  ) {
    return "moved";
  }
  if (kept.some(({ address }) => !rowHoldsAddress(row, address))) {
    return "moved";
  }
  const held = await readHeldCorpusAddressesTx(
    tx,
    kept.map(({ objectKey }) => objectKey),
  );
  if (held.size > 0) {
    return "corpus-address-held";
  }
  return uploaded === null || (await areStillUnheldTx(tx, uploaded))
    ? null
    : "corpus-address-held";
};

const samePointers = (
  row: StoredVersion,
  pointers: LegislationRevisionProjection["pointers"],
) =>
  Object.is(row.contentHash, pointers.contentHash) &&
  Object.is(row.textS3Key, pointers.textS3Key) &&
  Object.is(row.normalizedS3Key, pointers.normalizedS3Key) &&
  Object.is(row.astS3Key, pointers.astS3Key);

/**
 * Whether the row already closes where its window has to. The source hash
 * covers only the window the publisher stated, and a successor can have moved
 * the close since.
 */
const hasStoredClose = (
  row: StoredVersion,
  { own }: ClosedWorkWindows,
): boolean => own === null || row.versionValidTo === own.validTo;

type CompleteVersion = ReturnType<LegislationRevision["values"]> &
  LegislationExpressionClassification &
  LegislationRevisionProjection["pointers"] & {
    sourceObservationOrder: bigint;
    sourceHash: string;
    publisherExpressionId: string | null;
  };

type VersionRowWrite =
  | {
      type: "insert";
      id: SafeId<"legislationDocument">;
      values: Omit<typeof legislationDocuments.$inferInsert, "id">;
    }
  | {
      type: "update";
      id: SafeId<"legislationDocument">;
      values: Partial<Omit<typeof legislationDocuments.$inferInsert, "id">>;
    };

/** The one place a version's own row is written. */
const writeVersionRowTx = async (tx: Transaction, write: VersionRowWrite) => {
  // audit: skip — background legislation ingestion of public documents
  if (write.type === "insert") {
    await tx
      .insert(legislationDocuments)
      .values({ id: write.id, ...write.values });
    return;
  }
  await tx
    .update(legislationDocuments)
    .set(write.values)
    .where(eq(legislationDocuments.id, write.id));
};

/** Never bind the new parse, its marker or its hash to the old document. */
const refreshHeldListingTx = async (
  tx: Transaction,
  id: SafeId<"legislationDocument">,
  {
    fulltext: _text,
    sections: _sections,
    documentAst: _ast,
    textS3Key: _textKey,
    normalizedS3Key: _sectionsKey,
    astS3Key: _astKey,
    contentHash: _hash,
    sourceRawS3Key: original,
    sourceRawContentType: _media,
    metadata: { inlineScriptVersion: _version, ...metadata },
    sourceObservationOrder,
    sourceHash,
    ...fields
  }: CompleteVersion,
) => {
  const listing = { ...fields, metadata };
  const doc = legislationDocuments;
  const [stored] = await tx
    .select({
      sourceId: doc.sourceId,
      eli: doc.eli,
      slug: doc.slug,
      title: doc.title,
      country: doc.country,
      language: doc.language,
      documentType: doc.documentType,
      status: doc.status,
      claimCutoff: doc.claimCutoff,
      effectiveDate: doc.effectiveDate,
      versionValidFrom: doc.versionValidFrom,
      versionValidTo: doc.versionValidTo,
      wordingPublication: doc.wordingPublication,
      bindingStatus: doc.bindingStatus,
      sourceUrl: doc.sourceUrl,
      documentUrl: doc.documentUrl,
      metadata: doc.metadata,
      expressionKind: doc.expressionKind,
      windowDisposition: doc.windowDisposition,
      windowDispositionBasis: doc.windowDispositionBasis,
      publisherExpressionId: doc.publisherExpressionId,
    } satisfies Record<keyof typeof listing, unknown>)
    .from(doc)
    .where(eq(doc.id, id));
  if (stored?.metadata?.["inlineScriptVersion"] === INLINE_SCRIPT_VERSION) {
    listing.metadata = {
      ...metadata,
      inlineScriptVersion: INLINE_SCRIPT_VERSION,
    };
  }
  if (deepEquals(stored, listing)) {
    // Even an identical listing must fence delayed uploads.
    await confirmLegislationObservationTx(tx, {
      documentId: id,
      order: sourceObservationOrder,
    });
    return;
  }
  await writeVersionRowTx(tx, {
    type: "update",
    id,
    values: {
      ...listing,
      sourceObservationOrder,
      sourceHash: keptSourceHash(original, sourceHash),
    },
  });
};

type WriteDecidedVersionOptions = {
  id: SafeId<"legislationDocument">;
  /** The version as stated; its stored close comes from `windows`. */
  stated: CompleteVersion;
  windows: ClosedWorkWindows;
  operation: "insert" | "update" | "hold";
};

const writeDecidedVersionTx = async (
  tx: Transaction,
  { id, stated, windows, operation }: WriteDecidedVersionOptions,
) => {
  const values =
    windows.own === null
      ? stated
      : {
          ...stated,
          versionValidTo: windows.own.validTo,
          claimCutoff: openClaimCutoff({
            versionValidTo: windows.own.validTo,
            claimCutoff: stated.claimCutoff,
          }),
          metadata: withSuccessorClose(stated.metadata, windows.own),
        };
  if (operation === "hold") {
    await refreshHeldListingTx(tx, id, values);
  } else {
    await writeVersionRowTx(tx, { type: operation, id, values });
  }
  await syncLegislationWorkNamesTx(tx, [
    {
      id,
      country: values.country,
      title: values.title,
      documentType: values.documentType,
    },
  ]);
};

type KeepStoredDocumentOptions = {
  lock: ActiveCorpusProjectionSourceLock | null;
  /** The row as locked: it holds a document the observation does not carry. */
  row: StoredVersion;
  order: bigint;
  revision: LegislationRevision;
  decided: LegislationExpressionClassification;
  windows: ClosedWorkWindows;
  /** The original this visit brought, if it brought one. */
  sourceRaw: StoredSourceRaw;
};

/**
 * Take over what an observation without a document lists about the version,
 * and leave the row's document and all that was read with it as they are
 * (`./kept-document`).
 */
const keepStoredDocumentTx = async (
  tx: Transaction,
  {
    lock,
    row,
    order,
    revision,
    decided,
    windows,
    sourceRaw,
  }: KeepStoredDocumentOptions,
) => {
  const { input, window } = revision;
  const observation = revision.sourceHash(decided);
  const publisherExpressionId =
    input.expression?.publisherId ?? row.publisherExpressionId;
  if (
    readEmptyVisit(row.metadata)?.observation === observation &&
    hasStoredClassification(row, decided) &&
    hasStoredClose(row, windows)
  ) {
    await confirmLegislationObservationTx(tx, {
      documentId: row.id,
      order,
      publisherExpressionId,
    });
    await synchronizeProjectionTx(tx, lock, row.id);
    return {
      type: "skipped",
      id: row.id,
      windows: windows.outcome(null),
    } as const;
  }
  const versionValidTo =
    windows.own === null ? window.versionValidTo : windows.own.validTo;
  await writeVersionRowTx(tx, {
    type: "update",
    id: row.id,
    values: {
      ...decided,
      ...window,
      versionValidTo,
      status: storedLegislationStatus(input.status, decided),
      claimCutoff: openClaimCutoff({
        versionValidTo,
        claimCutoff: input.claimCutoff ?? null,
      }),
      effectiveDate: input.effectiveDate,
      publisherExpressionId,
      sourceObservationOrder: order,
      sourceHash: keptSourceHash(row.sourceHash, observation),
      metadata: withSuccessorClose(
        withEmptyVisit(row.metadata, {
          observedAt: Temporal.Now.instant().toString(),
          reason: input.documentAbsence?.reason ?? null,
          observation,
          ...(input.sourceRaw === undefined ? NO_VISIT_SOURCE_RAW : sourceRaw),
        }),
        windows.own,
      ),
    },
  });
  await syncLegislationWorkIdentifiersTx(tx, input);
  await synchronizeProjectionTx(tx, lock, row.id);
  return {
    type: "published",
    id: row.id,
    inserted: false,
    classification: decided,
    windows: windows.outcome(row.id),
  } as const;
};

type ConfirmLegislationObservationOptions = {
  documentId: SafeId<"legislationDocument">;
  order: bigint;
  publisherExpressionId?: string | null;
  sourceRaw?: StoredSourceRaw | undefined;
};

/** A newer identical observation fences delayed uploads without changing publication time. */
export const confirmLegislationObservationTx = async (
  tx: Transaction,
  {
    documentId,
    order,
    publisherExpressionId,
    sourceRaw,
  }: ConfirmLegislationObservationOptions,
) => {
  // audit: skip — confirmation of a locked public version
  await tx
    .update(legislationDocuments)
    .set({
      sourceObservationOrder: order,
      publisherExpressionId,
      sourceRawS3Key: sourceRaw?.sourceRawS3Key,
      sourceRawContentType: sourceRaw?.sourceRawContentType,
      updatedAt: sql`${legislationDocuments.updatedAt}`,
    })
    .where(eq(legislationDocuments.id, documentId));
};

/**
 * `metadata` with the row's recorded country disagreement and no other:
 * historical disagreement evidence survives all ordinary refreshes.
 */
const withStoredCountryDisagreement = (
  { countryDisagreement: _incoming, ...metadata }: Record<string, unknown>,
  row: StoredVersion | undefined,
): Record<string, unknown> => {
  const stored = row === undefined ? undefined : readCountryDisagreement(row);
  return stored === undefined
    ? metadata
    : { ...metadata, countryDisagreement: stored };
};

/**
 * The version's public address: the row's own once published, while a new
 * expression inherits its Work's address across title revisions.
 */
const versionAddressTx = async (
  tx: Transaction,
  input: LegislationRevision["input"],
  row: StoredVersion | undefined,
): Promise<{ country: string; slug: string | null }> => {
  const published =
    row !== undefined && row.country.trim() !== "" ? row : undefined;
  const country = published?.country ?? input.country;
  const slug = published?.slug ?? null;
  const [address] = await resolveLegislationAddressesTx(tx, [
    {
      ...input,
      country,
      existingAddress: slug === null ? null : { country, slug },
    },
  ]);
  return address === undefined
    ? panic("Legislation address assignment is missing")
    : { country, slug: address.slug };
};

/** Only original publisher data can distinguish an amended wording from a
 * different interpretation of the same words. A changed envelope alone is
 * inconclusive, since listings and binding order can vary between visits. */
const comparePublisherWording = async ({
  scopedDb,
  input,
  revision,
  stored,
  inlineScripts,
  readSourceRaw,
}: {
  input: LegislationDocumentInput;
  revision: LegislationRevision;
  stored: StoredVersion | undefined;
  scopedDb: ScopedDb;
  inlineScripts: LegislationInlineScripts | undefined;
  readSourceRaw: StoredRawResultReader | undefined;
}): Promise<WordingComparison | "unproven"> => {
  if (!revision.carriesDocument || input.origin === "stored-raw-replay") {
    return "ordinary";
  }
  // Only words a reader is shown are kept over a new reading of them.
  if (!stored?.holdsDocument || liftsWithdrawal(revision, stored)) {
    return "publish";
  }
  const { sourceRaw, sourceId } = input;
  const key = stored.sourceRawS3Key;
  // Equality of the captured bytes is evidence for every writer, including
  // loaders that cannot yet certify a script-aware reading.
  const identicalOriginal =
    sourceRaw !== undefined &&
    key !== null &&
    rawSourcePayloadKey({
      owner: { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId },
      data: sourceRaw,
    }) === key;
  if (
    !identicalOriginal &&
    (inlineScripts === undefined ||
      stored.metadata?.["inlineScriptVersion"] === inlineScripts.version)
  ) {
    return "publish";
  }
  if (
    stored.sourceHash === revision.sourceHash(stored) ||
    stored.contentHash === revision.contentHash
  ) {
    return "publish";
  }
  const sameReading = await matchesStoredReading({
    scopedDb,
    id: stored.id,
    fulltext: input.fulltext ?? null,
    ast: input.ast ?? null,
  });
  if (sameReading) {
    return "publish";
  }
  if (identicalOriginal || inlineScripts === undefined) {
    return "hold";
  }
  if (sourceRaw === undefined || key === null) {
    return "unproven";
  }
  const original = await readLegislationOriginal({
    sourceId,
    key,
    read: readSourceRaw,
  });
  if (original.type === "read-failed") {
    observeFailure(original.error, {
      sink: originalReadFailure,
      ctx: { source: sourceId, stage: "read-original" },
    });
    return "unproven";
  }
  if (original.type === "unproven") {
    return "unproven";
  }
  const before = inlineScripts.publisherWording(original.data);
  const after = inlineScripts.publisherWording(sourceRaw);
  if (!before || !after) {
    return "unproven";
  }
  return before === after ? "hold" : "publish";
};

/** Everything a comparison and the decision on it read from the stored row. */
const sameWordingEvidence = (
  before: StoredVersion | undefined,
  locked: StoredVersion | undefined,
) =>
  before?.id === locked?.id &&
  before?.windowDisposition === locked?.windowDisposition &&
  before?.windowDispositionBasis === locked?.windowDispositionBasis &&
  before?.holdsDocument === locked?.holdsDocument &&
  before?.sourceHash === locked?.sourceHash &&
  before?.sourceRawS3Key === locked?.sourceRawS3Key &&
  before?.metadata?.["inlineScriptVersion"] ===
    locked?.metadata?.["inlineScriptVersion"];

type CommitLegislationVersionOptions = {
  /** The row `wording` was compared with. */
  compared: StoredVersion | undefined;
  wording: WordingComparison;
  documentId: SafeId<"legislationDocument">;
  order: bigint;
  stated: LegislationExpressionClassification;
  sourceRaw: StoredSourceRaw;
  projection: LegislationRevisionProjection;
  scopedDb: ScopedDb;
};

const publishVersionTx = async (
  tx: Transaction,
  {
    input,
    revision,
    row,
    sourceRaw,
    decision: { type: decisionType, classification: decided },
    windows,
    documentId,
    order,
    pointers,
    sourceHash,
  }: Pick<
    CommitLegislationVersionOptions,
    "sourceRaw" | "documentId" | "order"
  > & {
    input: LegislationRevision["input"];
    revision: LegislationRevision;
    row: StoredVersion | undefined;
    decision: VersionDecision;
    windows: ClosedWorkWindows;
    pointers: LegislationRevisionProjection["pointers"];
    sourceHash: string;
  },
) => {
  const publisherId = input.expression?.publisherId;
  const standardWrite = row === undefined ? "insert" : "update";
  const revisionValues = revision.values(
    input.sourceRaw === undefined && row !== undefined ? row : sourceRaw,
    decided,
  );
  const metadata = withStoredCountryDisagreement(
    input.documentAbsence === undefined
      ? { ...revisionValues.metadata }
      : withEmptyVisit(revisionValues.metadata, {
          observedAt: Temporal.Now.instant().toString(),
          reason: input.documentAbsence.reason,
          observation: sourceHash,
          ...NO_VISIT_SOURCE_RAW,
        }),
    row,
  );
  const { country, slug } = await versionAddressTx(tx, input, row);
  const decidedValues = {
    ...revisionValues,
    metadata,
    country,
    slug,
    ...decided,
    ...pointers,
    publisherExpressionId: publisherId ?? row?.publisherExpressionId ?? null,
    sourceObservationOrder: order,
    sourceHash,
  };
  await writeDecidedVersionTx(tx, {
    id: documentId,
    stated: decidedValues,
    windows,
    operation: decisionType === "hold" ? "hold" : standardWrite,
  });
};

/**
 * Update the version's row, or insert it, and close the windows it ends, in
 * one transaction. The Work's lock is taken first, so versions of one Work are
 * written one after another: each write reads every window the one before it
 * left, whatever lane or order it came in, and no reader sees a version open
 * beside the one it replaces (`settleWindows`).
 *
 * Under the identity lock a writer that found nothing looks once more before
 * inserting: a concurrent writer may have stored the version since, and then
 * its row is this version's row.
 *
 * The row is read again under its lock and the version decided from that
 * read, not the one before the payload write: a withdrawal committed in
 * between is what the row now says, and a write decided from the older read
 * would lift it.
 */
const commitLegislationVersion = async ({
  compared,
  wording,
  documentId,
  order,
  stated,
  sourceRaw,
  projection,
  scopedDb,
}: CommitLegislationVersionOptions) => {
  const { revision, pointers } = projection;
  const input = revision.input;
  const kept = keptAddresses(projection, sourceRaw);
  const corpusWrite = projection.write;
  const uploaded = corpusWrite?.type === "uploaded" ? corpusWrite.unheld : null;
  // Before any other lock, the caller's own fence included, as everything that
  // removes an address takes it (`CASE_LAW_CORPUS_LOCK_ORDER`).
  const lockAddresses = async (tx: Transaction) =>
    await lockCorpusAddressesTx(tx, [
      ...kept.map(({ objectKey }) => objectKey),
      ...(uploaded === null ? [] : uploaded.addresses),
    ]);
  return await runTransactionAfter(scopedDb, lockAddresses, async (tx) => {
    await declareWriterContract(tx);
    // Share the registered Work fence with amendment observations before
    // expression locks, including when no amendment snapshot was observed.
    await withAggregateLock({
      aggregate: "legislationAmendmentWork",
      id: input,
      tx,
    });
    const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "legislation",
      sourceId: input.sourceId,
    });
    const publisherId = input.expression?.publisherId;
    if (publisherId !== undefined) {
      await lockExpressionIdentity(tx, input, publisherId);
    }
    const stored = await findStoredVersionTx(tx, revision);
    const versionId = stored?.id ?? documentId;
    const others = (await readWorkWindowsTx(tx, input)).filter(
      ({ id }) => id !== versionId,
    );
    // Counting this version as one that applies only adds rows to lock: its
    // classification is decided under the lock.
    const planned = planWorkWindows({
      others,
      own: statedWorkWindow(versionId, revision),
    });
    const row = await lockVersionRowsTx(
      tx,
      stored,
      planned.closes.map(({ id }) => id),
    );
    // Documents of one page share its order and are written in page order.
    if (row !== undefined && row.sourceObservationOrder > order) {
      return {
        type: "skipped",
        id: row.id,
        windows: UNTOUCHED_WINDOWS,
      } as const;
    }
    const refusal = await observeStoredCountryTx(tx, row, input);
    if (refusal !== undefined) {
      return refusal;
    }
    // A concurrent first insert chose its own UUID. Object keys contain it,
    // so finish this observation outside the locks under the durable identity.
    if (row !== undefined && row.id !== documentId) {
      return { type: "rebind", id: row.id, row } as const;
    }
    // The comparison happened before object writes, outside the transaction.
    // Retry if a concurrent writer replaced either side of its evidence.
    if (wording !== "ordinary" && !sameWordingEvidence(compared, row)) {
      return { type: "moved", id: documentId, row } as const;
    }
    const lost = await lostAddressTx(tx, {
      kept,
      uploaded,
      row,
      input,
      sourceRaw,
    });
    if (lost !== null) {
      return { type: lost, id: documentId, row } as const;
    }
    await syncLegislationAmendmentsTx(tx, {
      work: input,
      snapshot: input.amendments,
    });
    const decision = decideVersion({
      revision,
      stated,
      existing: row,
      wording,
    });
    const decided = decision.classification;
    const windows = await closeWorkWindowsTx(tx, {
      others,
      own: isEligibleLegislationExpression(decided)
        ? statedWorkWindow(documentId, revision)
        : null,
      lock: projectionLock,
      row,
    });
    if (row !== undefined && keepsStoredDocument(row, revision)) {
      return await keepStoredDocumentTx(tx, {
        lock: projectionLock,
        row,
        order,
        revision,
        decided,
        windows,
        sourceRaw,
      });
    }
    const sourceHash = revision.sourceHash(decided);
    if (
      decision.type !== "hold" &&
      row?.sourceHash === sourceHash &&
      canSkipStoredVersion(row, decided) &&
      samePointers(row, pointers) &&
      hasStoredClose(row, windows)
    ) {
      await confirmLegislationObservationTx(tx, {
        documentId,
        order,
        publisherExpressionId: publisherId ?? row.publisherExpressionId,
        sourceRaw: input.sourceRaw === undefined ? undefined : sourceRaw,
      });
      await synchronizeProjectionTx(tx, projectionLock, documentId);
      return {
        type: "skipped",
        id: documentId,
        windows: windows.outcome(null),
      } as const;
    }
    await publishVersionTx(tx, {
      input,
      revision,
      row,
      sourceRaw,
      decision,
      windows,
      documentId,
      order,
      pointers,
      sourceHash,
    });
    await syncLegislationWorkIdentifiersTx(tx, input);
    await synchronizeProjectionTx(tx, projectionLock, documentId);
    return {
      type: decision.type === "hold" ? "text-held-for-reread" : "published",
      id: documentId,
      inserted: row === undefined,
      classification: decided,
      windows: windows.outcome(documentId),
    } as const;
  });
};

const byPublisherId = (
  input: LegislationDocumentInput,
  publisherId: string,
): SQL | undefined =>
  and(
    workOf(input),
    eq(legislationDocuments.publisherExpressionId, publisherId),
  );

type LegacyRowColumns = {
  metadata: SQLWrapper;
  versionValidFrom: SQLWrapper;
};

/**
 * Which row written before publisher identities this version is, and which to
 * prefer when more than one could be.
 *
 * The stored version IRI is the proof, whatever the row's window says: a
 * publisher that has since moved the version's start still names the same
 * version, and adopting by the old start would leave that row behind and
 * store the version twice. Only a row that stores no IRI falls back to the
 * version window. A work kept as one text is its single windowless row.
 * Null when the id names nothing a legacy row can be matched on, so nothing is
 * adopted by guess.
 */
const legacyIdentityMatch = (
  input: LegislationDocumentInput,
  publisherId: string,
  window: StoredWindow,
  legacy: LegacyRowColumns,
): { match: SQL; preference: SQL } | null => {
  const separator = publisherId.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const native = publisherId.slice(separator + 1);
  if (input.version.type === "unversioned") {
    return native === `work:${input.eli}`
      ? {
          match: sql`${legacy.versionValidFrom} IS NULL`,
          preference: sql`${legacy.versionValidFrom} IS NULL DESC`,
        }
      : null;
  }
  const storedIri = sql`(${legacy.metadata}->>'versionIri')`;
  const provenByIri = sql`${storedIri} = ${native}`;
  return {
    match: sql`(${provenByIri} OR (coalesce(${storedIri}, '') = '' AND ${legacy.versionValidFrom} IS NOT DISTINCT FROM ${window.versionValidFrom}))`,
    // An IRI match wins over a window-only one.
    preference: sql`(${provenByIri}) IS TRUE DESC`,
  };
};

/**
 * Probe without mutation before upload, then repeat under the Work lock. It
 * takes no row lock: which rows a write locks is known only once this one is
 * (`lockVersionRowsTx`).
 */
const findStoredVersionTx = async (
  tx: Transaction,
  revision: LegislationRevision,
): Promise<StoredVersion | undefined> => {
  const { input, window } = revision;
  const read = async (where: SQL | undefined) =>
    (await storedVersionQuery(tx, where)).at(0);
  if (input.expression === undefined) {
    return await read(
      and(
        workOf(input),
        sql`${legislationDocuments.versionValidFrom} IS NOT DISTINCT FROM ${window.versionValidFrom}`,
      ),
    );
  }
  const { publisherId } = input.expression;
  const stored = await read(byPublisherId(input, publisherId));
  if (stored !== undefined) {
    return stored;
  }
  const legacy = alias(legislationDocuments, "legacy");
  const identity = legacyIdentityMatch(input, publisherId, window, legacy);
  if (identity === null) {
    return undefined;
  }
  const candidate = tx
    .select({ id: legacy.id })
    .from(legacy)
    .where(
      and(
        eq(legacy.sourceId, input.sourceId),
        eq(legacy.eli, input.eli),
        eq(legacy.language, input.language),
        isNull(legacy.publisherExpressionId),
        identity.match,
      ),
    )
    .orderBy(identity.preference, asc(legacy.id))
    .limit(1);
  return await read(
    and(
      sql`${legislationDocuments.id} = (${candidate})`,
      isNull(legislationDocuments.publisherExpressionId),
    ),
  );
};

type ProcessLegislationDocumentOptions = {
  readSourceRaw?: StoredRawResultReader | undefined;
  inlineScripts?: LegislationInlineScripts | undefined;
  corpus?: LegislationCorpusDependencies | undefined;
  /** Test seam; production writes through the object-storage client. */
  writeSourceRaw?: WriteRawSourcePayload | undefined;
  /**
   * `served` states that every deployed reader names the places a statute's
   * text marks as missing (`InlineTextGap`). A reader older than the mark
   * shows its bare sign, and the writer cannot see which reader is deployed,
   * so a document that marks one is refused (`text-gaps-refused`) until its
   * caller states it.
   */
  textGaps?: "served" | undefined;
};

type AllocatedObservation = Pick<
  typeof legislationSources.$inferSelect,
  "identityMode"
> & { order: bigint; sourceId: SafeId<"legislationSource"> };

/** Only `allocateLegislationObservation` makes one, so no caller states an order. */
class LegislationObservation {
  readonly #allocated: AllocatedObservation;

  constructor(allocated: AllocatedObservation) {
    this.#allocated = allocated;
  }

  get identityMode() {
    return this.#allocated.identityMode;
  }

  get order() {
    return this.#allocated.order;
  }

  get sourceId() {
    return this.#allocated.sourceId;
  }
}

export type { LegislationObservation };

/** Reserve one order before fetching a page or census batch. */
export const allocateLegislationObservation = async (
  sourceId: SafeId<"legislationSource">,
  scopedDb: ScopedDb,
) =>
  await scopedDb(async (tx) => {
    // audit: skip — the source counter orders observations before external I/O
    const [source] = await tx
      .update(legislationSources)
      .set({
        observationOrder: sql`${legislationSources.observationOrder} + 1`,
        updatedAt: sql`${legislationSources.updatedAt}`,
      })
      .where(eq(legislationSources.id, sourceId))
      .returning({
        sourceId: legislationSources.id,
        identityMode: legislationSources.identityMode,
        order: legislationSources.observationOrder,
      });
    if (!source) {
      return panic("Legislation source disappeared before observation");
    }
    return new LegislationObservation(source);
  });

const reportRejectedAmendments = ({
  amendmentObservation,
  input: { sourceId },
}: LegislationRevision): void => {
  if (amendmentObservation.type !== "rejected") {
    return;
  }
  captureError(
    amendmentObservation.error,
    handlerErrorContext(
      "legislation.processLegislationDocument.amendmentObservation",
      {
        reason: amendmentObservation.error.reason,
        sourceId,
        step: "processLegislationDocument.amendmentObservation",
      },
    ),
  );
};

type ReclaimUnusedUploadOptions = {
  documentId: SafeId<"legislationDocument">;
  projection: LegislationRevisionProjection;
  reclaim: NonNullable<LegislationCorpusDependencies["reclaim"]>;
  scopedDb: ScopedDb;
  sourceId: SafeId<"legislationSource">;
};

/** Remove what was uploaded for a document that was not inserted. */
const reclaimUnusedUpload = async ({
  documentId,
  projection: { write },
  reclaim,
  scopedDb,
  sourceId,
}: ReclaimUnusedUploadOptions): Promise<void> => {
  if (write?.type !== "uploaded") {
    return;
  }
  const released = await Result.tryPromise(
    async () =>
      await reclaim({
        keys: write.outcome.written,
        deleteObject: deleteHeldCorpusObject({
          isInUse: isCorpusObjectInUseTx,
          scopedDb,
        }),
      }),
  );
  if (released.isErr()) {
    observeFailure(released.error, {
      sink: uploadReclaimFailure,
      ctx: { source: sourceId, documentId, stage: "upload-reclaim" },
    });
  }
};

const confirmCountry = async (
  scopedDb: ScopedDb,
  {
    revision,
    revisionInput,
  }: {
    revision: LegislationRevision;
    revisionInput: LegislationRevision["input"];
  },
  found: StoredVersion | undefined,
) => {
  if (found !== undefined && countryDiffers(found, revisionInput)) {
    const refusal = await scopedDb(async (tx) => {
      await declareWriterContract(tx);
      await withAggregateLock({
        aggregate: "legislationAmendmentWork",
        id: revisionInput,
        tx,
      });
      const row = await lockVersionRowsTx(
        tx,
        await findStoredVersionTx(tx, revision),
        [],
      );
      return await observeStoredCountryTx(tx, row, revisionInput);
    });
    return refusal;
  }
  return undefined;
};

/**
 * Store + upsert one legislation document. Deduplicates by a source hash
 * over the corpus payload plus all persisted metadata: an unchanged
 * re-ingest is skipped. The publisher's payload is stored first,
 * because a row written without it would dedup-skip forever. When corpus
 * storage is on, the canonical payload is written to object storage (outside
 * the tx). Its row pointers and desired corpus projection settle together;
 * the PostgreSQL full-text projection remains asynchronous.
 */
export const processLegislationDocument = async (
  input: LegislationDocumentInput,
  scopedDb: ScopedDb,
  {
    corpus: {
      mode: corpusMode,
      reclaim,
      write: writeCorpus,
    } = legislationCorpusDependencies(),
    writeSourceRaw = writeRawSourcePayload,
    readSourceRaw,
    inlineScripts,
    observation,
    textGaps,
  }: ProcessLegislationDocumentOptions & {
    observation: LegislationObservation;
  },
): Promise<ProcessLegislationResult> => {
  if (observation.sourceId !== input.sourceId) {
    panic("Legislation observation belongs to another source");
  }
  if (
    observation.identityMode === LEGISLATION_IDENTITY_MODES.publisher &&
    input.expression === undefined
  ) {
    panic("Publisher-identity legislation source requires an expression id");
  }
  if (
    input.identifiers?.some((identifier) => identifier !== input.eli) &&
    observation.identityMode !== LEGISLATION_IDENTITY_MODES.publisher
  ) {
    panic("Legislation work aliases require a publisher-identity source");
  }
  const admitted = LegislationRevision.create(input, inlineScripts);
  if (Result.isError(admitted)) {
    return { type: "cutoff-refused", error: admitted.error };
  }
  const revision = admitted.value;
  const revisionInput = revision.input;
  if (revisionInput.documentAbsence !== undefined && revision.carriesDocument) {
    panic(
      "A legislation observation states why it carries no document, and carries one",
      {
        eli: revisionInput.eli,
      },
    );
  }
  const gapRefusal = textGapRefusal(revision, textGaps);
  if (gapRefusal !== null) {
    return gapRefusal;
  }
  const amendmentObservation = revision.amendmentObservation;
  reportRejectedAmendments(revision);
  const stated = statedClassification(revisionInput);
  const found = await scopedDb(
    async (tx) => await findStoredVersionTx(tx, revision),
  );
  const refusal = await confirmCountry(
    scopedDb,
    { revision, revisionInput },
    found,
  );
  if (refusal !== undefined) {
    return refusal;
  }
  const publish = async (existing: typeof found) => {
    const wording = await comparePublisherWording({
      scopedDb,
      revision,
      input: revisionInput,
      stored: existing,
      inlineScripts,
      readSourceRaw,
    });
    if (wording === "unproven") {
      return { type: "publisher-wording-unproven" } as const;
    }
    const decision = decideVersion({ revision, stated, existing, wording });
    const raw =
      decision.type === "hold" && existing !== undefined
        ? { status: "stored" as const, value: existing }
        : await storeSourceRaw({
            input: revisionInput,
            // An empty visit's original stands beside the document's, in the note.
            existing: keepsStoredDocument(existing, revision)
              ? (readEmptyVisit(existing?.metadata ?? null) ?? undefined)
              : existing,
            writeSourceRaw,
          });
    if (raw.status === "write-failed") {
      return { type: "source-raw-write-failed" } as const;
    }
    const documentId = existing?.id ?? createSafeId<"legislationDocument">();
    const stored = existing === undefined ? null : storedCorpusWrite(existing);
    const uploaded =
      decision.type === "hold" || corpusMode === "off"
        ? Result.ok({
            type: "projected" as const,
            projection: revision.withoutCorpusWrite(decision.classification),
          })
        : (
            await Result.tryPromise(
              async () =>
                await revision.writeCorpus({
                  documentId,
                  stored,
                  classification: decision.classification,
                  askForUnheld: async (addresses) =>
                    await askForUnheldCorpusAddresses(scopedDb, addresses),
                  write: writeCorpus,
                }),
            )
          ).andThen((result) => result);
    if (uploaded.isErr()) {
      captureError(
        uploaded.error,
        handlerErrorContext("legislation.processLegislationDocument", {
          documentId,
          sourceId: revisionInput.sourceId,
          step: "processLegislationDocument.corpusWrite",
        }),
      );
      return { type: "corpus-write-failed" } as const;
    }
    if (uploaded.value.type === "address-held") {
      return { type: "corpus-address-held" } as const;
    }
    const { projection } = uploaded.value;
    const written = await commitLegislationVersion({
      documentId,
      order: observation.order,
      stated,
      sourceRaw: raw.value,
      compared: existing,
      wording,
      projection,
      scopedDb,
    });
    // Only a definitive loss of a fresh UUID proves exclusive ownership.
    // Existing identities can share keys, and a commit error can be ambiguous.
    if (existing === undefined && written.id !== documentId && reclaim) {
      await reclaimUnusedUpload({
        documentId,
        projection,
        reclaim,
        scopedDb,
        sourceId: revisionInput.sourceId,
      });
    }
    return written;
  };

  const first = await publish(found);
  const written =
    first.type === "rebind" || first.type === "moved"
      ? await publish(first.row)
      : first;
  switch (written.type) {
    case "publisher-wording-unproven":
    case "corpus-write-failed":
    case "country-refresh-refused":
    case "source-raw-write-failed":
      return written;
    // Held, or moved twice: read it again on the next pass.
    case "corpus-address-held":
    case "moved":
      return { type: "corpus-address-busy" };
    case "rebind":
      return first.type === "moved"
        ? { type: "corpus-address-busy" }
        : panic(
            "Legislation expression changed identity twice during publication",
          );
    case "text-held-for-reread":
    case "published":
    case "skipped":
      reportWorkWindows({
        input: revisionInput,
        documentId: written.id,
        classification:
          written.type === "skipped" ? null : written.classification,
        defects: written.windows.defects,
      });
      break;
    default:
      written satisfies never;
      return panic(`Unhandled publication: ${String(written)}`);
  }
  // A moved window is a new revision of its row, which its summary names.
  await recoverVersionChanges({
    db: scopedDb,
    works: [revisionInput],
    around: [written.id, ...written.windows.closed],
  });
  if (written.type === "text-held-for-reread") {
    return { type: written.type, id: written.id, amendmentObservation };
  }
  return {
    type: "stored",
    id: written.id,
    inserted: written.type === "published" && written.inserted,
    skipped: written.type === "skipped",
    amendmentObservation,
  };
};

type LegislationIngestionSource = {
  id: SafeId<"legislationSource">;
  syncCursor: string | null;
  config?: Record<string, unknown> | undefined;
};

export type RunLegislationIngestionOptions =
  ProcessLegislationDocumentOptions & {
    adapter: LegislationSourceAdapter;
    source: LegislationIngestionSource;
    scopedDb: ScopedDb;
    signal: AbortSignal;
    /** Cap for this cycle; defaults to the adapter's own, then MAX_SYNC_PAGES. */
    maxPages?: number | undefined;
  };

export type RunLegislationIngestionResult = {
  inserted: number;
  skipped: number;
  textHeldForReread: number;
  /**
   * URL fields nulled at the outbound boundary, across every document of
   * every page. Fields, not documents: the document is still stored, since a
   * statute must not become unreachable because one of its links was
   * off-policy.
   */
  urlsRefused: number;
  /** Decided country mismatches reported and skipped without holding the page. */
  countryRefreshRefused: number;
  /**
   * What the source said each fully persisted slice holds. Returned rather
   * than persisted: legislation has no coverage ledger yet (it arrives with
   * the census), and dropping the adapter's own count on the floor is how a
   * short crawl becomes indistinguishable from a quiet slice.
   */
  coverage: SliceCoverage[];
  nextCursor: string | null;
};

type PageHeld = Extract<
  ProcessLegislationResult,
  {
    type:
      | "publisher-wording-unproven"
      | "cutoff-refused"
      | "source-raw-write-failed"
      | "corpus-write-failed"
      | "corpus-address-busy";
  }
>;

/** Whether the act may still be stored later, so its page is read again. */
const isPageHeld = (result: ProcessLegislationResult): result is PageHeld =>
  result.type === "publisher-wording-unproven" ||
  result.type === "cutoff-refused" ||
  result.type === "source-raw-write-failed" ||
  result.type === "corpus-write-failed" ||
  result.type === "corpus-address-busy";

const reportPageHeld = (
  result: PageHeld,
  act: { eli: string; sourceId: string },
): void => {
  switch (result.type) {
    case "publisher-wording-unproven":
      logger.error("legislation.ingestion.publisher_wording_unproven", act);
      return;
    case "cutoff-refused":
      observeFailure(result.error, {
        sink: cutoffFailure,
        ctx: { source: act.sourceId, stage: "cutoff" },
      });
      return;
    case "corpus-address-busy":
      logger.warn("legislation.ingestion.corpus_address_busy", act);
      return;
    // The write that failed reported itself.
    case "source-raw-write-failed":
    case "corpus-write-failed":
      return;
    default:
      result satisfies never;
      panic(`Unhandled held page: ${String(result)}`);
  }
};

/**
 * Drive a legislation adapter: fetch pages, check every URL against the
 * adapter's declared origins, persist each document, and advance the source
 * cursor. Bounded by pages per cycle, by the adapter's cycle timeout, and by
 * its per-page timeout.
 */
export const runLegislationIngestion = async ({
  adapter,
  source,
  scopedDb,
  signal,
  maxPages,
  corpus,
  writeSourceRaw,
  readSourceRaw,
  inlineScripts = adapter.inlineScripts,
  textGaps,
}: RunLegislationIngestionOptions): Promise<RunLegislationIngestionResult> => {
  let cursor = source.syncCursor;
  let inserted = 0;
  let textHeldForReread = 0;
  let skipped = 0;
  let urlsRefused = 0;
  let countryRefreshRefused = 0;
  const textGapsRefused: RefusedForTextGaps[] = [];
  let publisherCheck: LegislationPublisherCheck =
    PUBLISHER_CHECK.NOT_ASKED_OR_FAILED;
  const coverage: SliceCoverage[] = [];

  const pageLimit = maxPages ?? adapter.maxSyncPages ?? MAX_SYNC_PAGES;
  const deadline = startCycleDeadline({
    budgetMs: adapter.maxCycleMs ?? MAX_CYCLE_MS,
    abortEarlyOn: [signal],
  });
  const pageTimeoutMs = adapter.pageTimeoutMs ?? ADAPTER_TIMEOUT.PAGE;

  /**
   * The publisher pause and the request as one step, so the pause spaces this
   * page from the previous one and the page timeout starts at the request.
   */
  const fetchPagePaced = async (
    pageIndex: number,
    pageCursor: string | null,
  ) => {
    if (pageIndex > 0 && adapter.minRequestIntervalMs > 0) {
      await Bun.sleep(adapter.minRequestIntervalMs);
    }
    const observation = await allocateLegislationObservation(
      source.id,
      scopedDb,
    );
    const pageResult = await adapter.fetchPage(
      pageCursor,
      source.config ?? {},
      AbortSignal.any([deadline.signal, AbortSignal.timeout(pageTimeoutMs)]),
    );
    return { observation, pageResult };
  };

  for (let page = 0; page < pageLimit; page += 1) {
    // The pause and the page timeout are what the next page costs. Starting
    // one the remaining budget cannot cover only throws its work away: the
    // cycle deadline aborts the fetch mid-flight and the cursor stays where
    // the last completed page left it either way.
    const nextPageMs =
      pageTimeoutMs + (page > 0 ? adapter.minRequestIntervalMs : 0);
    if (!canStartCyclePage(deadline, nextPageMs)) {
      break;
    }
    // db-await-in-loop: one observation order per page, taken before its paced fetch
    const { observation, pageResult } = await fetchPagePaced(page, cursor);
    if (Result.isError(pageResult)) {
      // Hold the cursor: the page this cursor names was never read, so
      // advancing past it would skip whatever it held, permanently.
      logger.error("legislation.ingestion.page_fetch_failed", {
        adapterKey: adapter.key,
        sourceId: source.id,
        cursor: cursor ?? "",
      });
      break;
    }

    const {
      documents,
      nextCursor,
      coverage: pageCoverage,
      publisherRequest,
    } = pageResult.value;
    if (publisherRequest === PUBLISHER_REQUEST.ANSWERED) {
      publisherCheck = PUBLISHER_CHECK.ANSWERED;
    }
    let uploadFailed = false;
    for (const document of documents) {
      const checked = restrictLegislationDocumentUrls({
        // The runner holds the source row, so it stamps the identity rather
        // than making every adapter recover it from its config. A page an
        // adapter fetched is live unless the adapter says otherwise.
        document: {
          ...document,
          sourceId: source.id,
          origin: document.origin ?? "live",
        },
        hostPolicy: adapter.outboundHostPolicy,
      });
      for (const refusal of checked.refusals) {
        urlsRefused += 1;
        // Redacted by construction: the refused value stays inside the
        // boundary, which reports only the field, host and reason.
        logger.error("legislation.ingestion.document_url_refused", {
          adapterKey: adapter.key,
          sourceId: source.id,
          eli: document.eli,
          field: refusal.field,
          host: refusal.host,
          reason: refusal.reason,
        });
      }
      // db-await-in-loop: per-document store-and-upsert pipeline; the page cursor is held on write failure
      const result = await processLegislationDocument(
        checked.document,
        scopedDb,
        {
          corpus,
          writeSourceRaw,
          readSourceRaw,
          inlineScripts,
          observation,
          textGaps,
        },
      );
      if (result.type === "text-held-for-reread") {
        textHeldForReread += 1;
        continue;
      }
      if (isPageHeld(result)) {
        reportPageHeld(result, { eli: document.eli, sourceId: source.id });
        uploadFailed = true;
        continue;
      }
      if (result.type === "text-gaps-refused") {
        const { type: _type, ...refused } = result;
        textGapsRefused.push(refused);
        continue;
      }
      if (result.type === "country-refresh-refused") {
        countryRefreshRefused += 1;
        const error = result.error;
        observeFailure(error, {
          sink: countryRefreshFailure,
          ctx: {
            source: source.id,
            documentId: result.id,
            stage: "country-refresh",
          },
        });
        continue;
      }
      if (result.skipped) {
        skipped += 1;
      } else {
        inserted += 1;
      }
    }
    if (uploadFailed || textGapsRefused.length > 0) {
      // A cursor source may never emit this page again once acknowledged.
      break;
    }
    // A refused refresh is collected: its durable note committed on the row.
    if (pageCoverage !== undefined) {
      coverage.push(pageCoverage);
    }
    cursor = nextCursor;
    if (nextCursor === null || documents.length === 0) {
      break;
    }
  }

  const checkpoint = await advanceCorpusIngestionCheckpoint({
    expectedCursor: source.syncCursor,
    nextCursor: cursor,
    scopedDb,
    source: {
      id: source.id,
      publisherCheck,
      type: CORPUS_SOURCE_TYPE.LEGISLATION,
    },
  });
  if (checkpoint.status === INGESTION_CHECKPOINT_STATUS.MISSING) {
    return panic("Legislation ingestion source disappeared before checkpoint");
  }
  if (checkpoint.status === INGESTION_CHECKPOINT_STATUS.SUPERSEDED) {
    logger.warn("legislation.ingestion.checkpoint_superseded", {
      sourceId: source.id,
    });
  }
  cursor = checkpoint.cursor;
  // No row keeps a refused act, so its page stays unacknowledged: the refusal
  // recurs, loudly, until the act or its caller is mended.
  if (textGapsRefused.length > 0) {
    const error = textGapsRefusedError(textGapsRefused);
    return panic(error.message, error);
  }

  return {
    inserted,
    skipped,
    textHeldForReread,
    urlsRefused,
    countryRefreshRefused,
    coverage,
    nextCursor: cursor,
  };
};
