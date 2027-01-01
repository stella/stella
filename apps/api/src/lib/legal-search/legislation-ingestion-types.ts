import type { Result } from "better-result";

import type {
  LEGISLATION_WINDOW_DISPOSITION_BASES,
  LegislationBindingStatus,
  LegislationExpressionKind,
} from "@stll/api-contract/legislation-expression";
import type { LegislationPublisherEvidence } from "@stll/api-contract/legislation-publisher-evidence";
import type { LegislationDocumentStatus } from "@stll/api-contract/legislation-status";
import type { LegislationWordingPublication } from "@stll/api-contract/legislation-wording-publication";
import type {
  PublisherRequest,
  SliceCoverage,
  SourceSliceWalk,
  SourceTotalCount,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { OutboundHostPolicy } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import type { SafeId } from "@/api/lib/branded-types";
import type { AdapterFetchError } from "@/api/lib/errors/tagged-errors";

import type { LegislationAmendmentEffect } from "./legislation-amendment-effect";

export const INLINE_SCRIPT_VERSION = 1;

/** A loader can switch only with a comparison over the publisher's originals.
 * Canonicalise unordered fragments, preserving their IDs, order fields and
 * markup. Return null if either envelope cannot establish the wording.
 */
export type LegislationInlineScripts = {
  version: typeof INLINE_SCRIPT_VERSION;
  publisherWording: (sourceRaw: string) => string | null;
};

/**
 * The legislation half of the ingestion contract, mirroring `SourceAdapter`
 * in `ingestion-types.ts`.
 *
 * Everything genuinely shared is imported from there rather than restated:
 * the fetch error, the count answer, the reconciliation marker, the
 * slice-walk conventions and the coverage triple mean the same thing to both
 * families, and two copies of one rule drift silently.
 *
 * What is not shared is the payload. A statute row is one Expression of a
 * Work, keyed `(source, eli, version, language)`; a decision row is keyed by
 * the publisher's document id. Those identities have nothing in common, so
 * `LegislationDocumentInput` stands apart from `IngestionResult` instead of
 * being generalised into it.
 */

/**
 * How the publisher states the close of a consolidation window.
 *
 * The corpus stores every window half-open, `[valid_from, valid_to)`, and
 * publishers do not agree on what their closing date means: eSbírka and
 * Slov-Lex give the last day the text was in force, others give the day the
 * next text opens. A connector declares which one it read and passes the
 * publisher's date through untouched; the pipeline converts once
 * (`storedWindow`). A bare date with an undeclared meaning cannot be
 * expressed, which is what keeps an inclusive end from ever reaching the
 * column as if it were the exclusive bound and leaving the last day of every
 * window covered by nothing.
 */
export type VersionWindowEnd =
  /** Still in force; the publisher states no close. */
  | { type: "open" }
  /** The day the next text opens: already the corpus's own bound. */
  | { type: "exclusive"; on: string }
  /** The last day this text applied; the corpus bound is the day after. */
  | { type: "last-day-in-force"; on: string };

/** Why a version the publisher states never applied carries that reading. */
type NeverInForceBasis =
  (typeof LEGISLATION_WINDOW_DISPOSITION_BASES)["never-in-force"][number];

/** Which way a publisher's stated window fails to place a single day. */
type InvalidWindowBasis =
  (typeof LEGISLATION_WINDOW_DISPOSITION_BASES)["invalid-window"][number];

/**
 * The consolidation a row holds, as the publisher states it.
 *
 * The last two carry a window that answers no point-in-time read, stated with
 * why, so a connector passes the publisher's dates through as they are and
 * never repairs them from a neighbour. Their dates are converted like any
 * other (`storedWindow`) but not required to hold a day: a version that
 * cannot apply has no window to validate, only a basis its dates must match.
 */
export type VersionWindow =
  /** A work kept as one text with no consolidation history. */
  | { type: "unversioned" }
  | { type: "consolidation"; validFrom: string; end: VersionWindowEnd }
  /**
   * The text as first published, for the days before the publisher's first
   * consolidation: from the stated entry into force to that consolidation or
   * the stated end of validity. Its kind is always `as-published`.
   */
  | { type: "as-published"; validFrom: string; end: VersionWindowEnd }
  /** The publisher states the version never took effect. */
  | {
      type: "never-in-force";
      validFrom: string | null;
      end: VersionWindowEnd;
      basis: NeverInForceBasis;
    }
  /** The publisher's window is reversed, empty, or lacks a bound. */
  | {
      type: "invalid-window";
      validFrom: string | null;
      end: VersionWindowEnd;
      basis: InvalidWindowBasis;
    };

/**
 * The publisher's own identity for the version a row holds.
 *
 * `publisherId` is `<namespace>:<native id>`: the source's declared
 * `legislation_sources.expression_namespace`, a colon, then the id the
 * publisher gives this version (a version IRI, say). It is the row's identity
 * within `(source, eli, language)`, so two versions that open on the same day
 * stay two rows, and a later correction of a version's dates or disposition
 * updates the same row. `<namespace>:work:<eli>` is reserved for a work the
 * adapter declares `unversioned`.
 */
type LegislationExpressionIdentity = {
  publisherId: string;
  /**
   * The kind of text the version holds. Omitted, it follows the window: a
   * work declared `unversioned` or `as-published` is one, anything else a
   * consolidation. A connector states `promulgated` for the text as first
   * published that its publisher lists beside the consolidations, and
   * `as-published` with a window that never applied, whose own type cannot
   * say it.
   */
  kind?: LegislationExpressionKind | undefined;
};

/**
 * How an observation reached the writer. Only a `live` fetch shows what the
 * publisher lists now. A `bulk-snapshot` (a publisher's dump, read whenever it
 * was produced) and a `stored-raw-replay` (a reparse of a payload stored
 * earlier) show what it listed then.
 */
type LegislationObservationOrigin =
  "live" | "bulk-snapshot" | "stored-raw-replay";

export const LEGISLATION_AMENDMENT_CHANGE_KINDS = [
  "changed",
  "inserted",
  "repealed",
] as const;
export const LEGISLATION_AMENDMENT_EFFECTIVE_TYPES = [
  "date",
  "not-stated",
] as const;

export type LegislationAmendmentResolvedEffect =
  LegislationAmendmentEffect | { type: "conflicting" };

/** One publisher-identified amendment instruction affecting one provision. */
export type LegislationAmendmentRelation = {
  publisherId: string;
  amendingEli: string;
  /** Null when the fetched publisher data states no title. */
  amendingTitle: string | null;
  /** Exact publisher fragment IRI, not an inferred reader anchor. */
  amendingAnchor: string | null;
  affectedAnchor: string;
  changeKind: (typeof LEGISLATION_AMENDMENT_CHANGE_KINDS)[number];
  effective: LegislationAmendmentEffect;
  /** Original instruction code, retained alongside its normalized kind. */
  publisherInstruction: string | null;
};

export type LegislationAmendmentCoverage =
  | { type: "complete" }
  | { type: "partial"; unlocatedRelations: number; reason: string }
  | { type: "not-stated"; reason: string };

/**
 * Complete observation of incoming relations for this target Work. Missing
 * `amendments` leaves the stored snapshot alone. An empty observation clears
 * it. `observedAt` is the publisher retrieval start, preserved through raw
 * replay; it must never be replaced with the replay's current time.
 */
export type LegislationAmendmentSnapshot = {
  /** Publisher channel; omitted by clients predating channel observations. */
  channel?: string;
  observedAt: string;
  relations: LegislationAmendmentRelation[];
  coverage: LegislationAmendmentCoverage;
};

/** Latest contribution from one publisher channel, retained independently. */
export type LegislationAmendmentPositiveEvidence = {
  observedAt: string;
  relation: LegislationAmendmentRelation;
  /** Bounded same-channel conditional projection, distinct from the latest raw relation. */
  retainedConditional?: {
    /** Time of the latest incorporated conditional contribution, not each field's origin. */
    observedAt: string;
    relation: LegislationAmendmentRelation;
  };
};

export type LegislationAmendmentChannelObservation = { channel: string } & (
  | ({
      status: "present" | "historical";
    } & LegislationAmendmentPositiveEvidence)
  | {
      status: "absent";
      observedAt: string;
      lastPositive: LegislationAmendmentPositiveEvidence | null;
    }
);

export type LegislationAmendmentChannelSnapshot = {
  status: "active" | "historical";
  channel: string;
  observedAt: string;
  coverage: LegislationAmendmentCoverage;
};

/** Cross-channel counts are not unique totals without publisher link identities. */
export type LegislationAmendmentStoredCoverage =
  LegislationAmendmentCoverage & {
    aggregation?: {
      representativeChannel: string;
      channels: { channel: string; coverage: LegislationAmendmentCoverage }[];
      distinctUnlocatedTotal:
        { type: "exact"; count: number } | { type: "unknown" };
    };
  };

/**
 * An observation that brings no document: why, and what becomes of one the row
 * already holds.
 *
 * `keep` leaves it standing: one empty answer says nothing about the text read
 * before. `clear` takes it away, and is for a publisher's own statement that the
 * version has no text, or a corrected parser refusing the payload the document
 * was read from.
 */
type LegislationDocumentAbsence = {
  reason: string;
  storedDocument: "keep" | "clear";
};

/** Normalized legislation document — what every source produces. */
export type LegislationDocumentInput = {
  /**
   * The source row this document belongs to. Stamped by
   * `runLegislationIngestion`, which holds it: whatever an adapter sets is
   * overwritten, so no adapter needs to recover it from its config.
   */
  sourceId: SafeId<"legislationSource">;
  /** Work identifier (ELI / national statute id), shared across versions. */
  eli: string;
  title: string;
  country: string;
  language: string;
  documentType?: string | null;
  status?: LegislationDocumentStatus;
  /** Exclusive day for an in-force claim, independent of the legal window. */
  claimCutoff?: string;
  /**
   * The day the publisher states this text takes effect. Beside a version
   * `as-published` it is the act's entry into force, and the version opens no
   * earlier.
   */
  effectiveDate?: string | null;
  /**
   * The consolidation this row holds. Required: a connector that reads no
   * version history says so with `unversioned`, and one that does says how
   * its publisher closes a window (see `VersionWindowEnd`).
   */
  version: VersionWindow;
  /**
   * Optional while writers built against the earlier contract drain; their
   * rows are matched by version window and given an id later. A connector
   * that can name the publisher's version supplies it, and must for any
   * version other than an effective consolidation or an unversioned work:
   * the window cannot tell two versions opening the same day apart, so a
   * typed version without an id is refused.
   */
  expression?: LegislationExpressionIdentity | undefined;
  /**
   * When the latest wording this version incorporates was published, for a
   * publisher that states it per act. Omitted by a source that makes no such
   * statement; one that does, but not for every incorporated act, says
   * `incomplete-evidence` rather than naming the latest date it found.
   */
  wordingPublication?: LegislationWordingPublication | undefined;
  /**
   * Whether this text is the legally binding one, as the source states.
   * Omitted by a source that makes no such statement, and stored as
   * `not-stated`; a connector never infers it from the kind of text. Each
   * observation is the source's complete statement, so omitting it replaces an
   * earlier status with `not-stated` and never keeps the stored one.
   */
  bindingStatus?: LegislationBindingStatus | undefined;
  /**
   * Where the observation comes from. Only one declared `live` restores a
   * withdrawn version, and only one withdrawn for no longer being listed: an
   * observation of what the publisher listed earlier does not prove it lists
   * the version now. Omitted, it restores none, so a writer that predates the
   * field cannot lift a withdrawal. `runLegislationIngestion` states `live`
   * for the pages it fetches.
   */
  origin?: LegislationObservationOrigin | undefined;
  fulltext?: string | null;
  sections?: DecisionSection[] | null;
  ast?: DocumentAst | EmptyAst | null;
  /**
   * Stated only beside no text, sections or AST. An observation without a
   * document that omits it keeps the stored one: an empty value alone never
   * clears a text.
   */
  documentAbsence?: LegislationDocumentAbsence | undefined;
  sourceUrl?: string | null;
  documentUrl?: string | null;
  /** Exact work aliases for publisher-identity sources; language/edition identifiers are not work aliases. */
  identifiers?: readonly string[] | undefined;
  metadata?: Record<string, unknown> & {
    publisherEvidence?: LegislationPublisherEvidence;
    inlineScriptVersion?: typeof INLINE_SCRIPT_VERSION;
  };
  /**
   * The publisher's response as received (HTML, a JSON string, a structured
   * envelope over several responses), after the pipeline's
   * dangerous-character pass — NUL, BOM, C0 controls and zero-width
   * characters removed, NBSP normalised — the same pass every stored field
   * gets. Not byte-exact, and deliberately so: case-law rule 5 applies it to
   * all fields including this one, and Postgres rejects some of what it
   * strips.
   *
   * Stored so a later parser can be replayed without re-crawling; case-law
   * rule 3 applies unchanged. `rawHash` fingerprints the observation as the
   * adapter saw it, while the storage key addresses the bytes as stored, so
   * the two answer different questions and need not agree.
   *
   * Optional only for a source that publishes no retrievable payload; every
   * adapter that fetches one sets it.
   */
  sourceRaw?: string | undefined;
  /** MIME type recorded with `sourceRaw` in object storage. */
  sourceRawContentType?: string | undefined;
  /**
   * The adapter's fingerprint of this observation, folded into the row's
   * dedup hash.
   *
   * Required, because it is the only field that can tell "the publisher
   * re-served the same bytes" from "the publisher changed something this
   * parser does not yet read". Without it a source whose payload gained a
   * field the parser ignores hashes identically forever, and the row can
   * never be refreshed once the parser learns to read it.
   */
  rawHash: string;
  amendments?: LegislationAmendmentSnapshot | undefined;
};

/**
 * A page of legislation documents plus the cursor that follows it.
 *
 * Cursor conventions are the case-law ones (`ingestion-types.ts`, and rules
 * 13-14 and 19 of the case-law guide): `null` means the source restarts from
 * scratch, so an exhausted walk parks at a bounded recent position instead,
 * and a full page with no continuation token is a failure rather than an
 * ending.
 */
export type LegislationSyncPage = {
  documents: LegislationDocumentInput[];
  nextCursor: string | null;
  /**
   * What the source itself says the slice this page completes holds, against
   * what was collected for it. Omitted by a publisher that states no count;
   * that is a recorded blind spot rather than a silent one.
   */
  coverage?: SliceCoverage | undefined;
  /**
   * Whether the publisher was heard while building this page, as a case-law
   * page states it: only `answered` moves the source's `last_sync_at`.
   */
  publisherRequest: PublisherRequest;
};

/**
 * The legislation slice-walk capability: the publisher can be addressed slice
 * by slice, independently of the cursor the crawl advanced.
 *
 * Deliberately only the walk. Case law pairs it with an item-level listing
 * (`listSlicePage` / `buildDecision`) because a decision is reconciled one
 * publisher identity at a time; a statute is reconciled per Work by counting
 * its Expressions, which is a census rather than a listing and does not exist
 * yet. Declaring the walk alone is what an adapter can honestly promise
 * today, and it is exactly what `tipWindowSlices` consumes.
 */
type LegislationSourceReconciliation = SourceSliceWalk;

/** A legislation source whose forward-only cursor cannot be reconciled. */
type LegislationReconciliationUnsupported = {
  type: "unsupported";
  /** Why this source cannot be reconciled. Printed to operators. */
  reason: string;
};

/**
 * Every legislation source that may be registered.
 *
 * Empty: no adapter exists yet. Adding a key here is a compile error until
 * its adapter is registered, because the registry is a total
 * `Record<LegislationAdapterKey, …>` — and that ordering is the point: the
 * key is the declaration that a source exists, and a declared source with no
 * adapter is one the runner looks up and does not find.
 *
 * An array rather than case law's named-constant object, for the same reason
 * `CASE_LAW_JURISDICTIONS` is one: at zero members `Object.values` over an
 * empty `as const` object has no useful element type, while `[number]` over
 * an empty tuple is `never`, which is the truth.
 */
export const LEGISLATION_ADAPTER_KEYS = [] as const;

export type LegislationAdapterKey = (typeof LEGISLATION_ADAPTER_KEYS)[number];

/**
 * Interface for legislation data source adapters.
 *
 * Each adapter knows how to paginate through one publisher and parse its
 * consolidations into `LegislationDocumentInput`.
 *
 * No `country` / `language` field, unlike `SourceAdapter`: case law carries
 * them because per-jurisdiction policy maps are keyed off the adapter, and
 * legislation has no such map. A source may also publish for more than one
 * language, so the document states both and the adapter states neither.
 */
export type LegislationSourceAdapter = {
  inlineScripts?: LegislationInlineScripts;
  /**
   * The `legislation_sources.adapter_key` this adapter serves.
   *
   * `string` rather than `LegislationAdapterKey`, unlike `SourceAdapter`:
   * that union is empty until the first key is declared, which would make
   * this whole contract uninhabitable and untestable before an adapter
   * exists. Nothing is lost — the registry's mapped type is what binds a key
   * to its slot, so a registered adapter still cannot carry a key other than
   * the one it is registered under.
   */
  key: string;
  name: string;
  /**
   * The origins this publisher's documents may name.
   *
   * Declared as data because the check is applied by the runner over every
   * URL a page returns (case-law rule 21), not by each adapter: a guard every
   * adapter has to remember to call is a guard one adapter will not call.
   */
  outboundHostPolicy: OutboundHostPolicy;
  fetchPage: (
    cursor: string | null,
    config: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<Result<LegislationSyncPage, AdapterFetchError>>;
  /** Minimum ms between requests to respect rate limits. */
  minRequestIntervalMs: number;
  /** Override per-page timeout (ms). Defaults to ADAPTER_TIMEOUT.PAGE. */
  pageTimeoutMs?: number | undefined;
  /**
   * Max pages per pipeline cycle. Shorter cycles persist cursors more often,
   * reducing lost work on interruptions. Defaults to MAX_SYNC_PAGES (100).
   */
  maxSyncPages?: number | undefined;
  /**
   * Override per-adapter cycle timeout (ms). Defaults to MAX_CYCLE_MS
   * (10 min).
   */
  maxCycleMs?: number | undefined;
  /**
   * Ask the source how much legislation it holds, so held-vs-total coverage
   * has a denominator the publisher itself states.
   *
   * Required: a source nobody can count is a source whose coverage nobody can
   * report, and that has to be a stated property of the adapter rather than a
   * field somebody forgot.
   */
  getTotalCount: (signal: AbortSignal) => Promise<SourceTotalCount>;
  /**
   * How this source's history divides into slices the census can address,
   * or `LegislationReconciliationUnsupported` where a forward-only cursor is
   * the only way to reach a document.
   *
   * Required, and answerable with the unsupported marker: an omitted field is
   * a decision nobody made, while the marker is a decision written down with
   * its reason.
   */
  reconciliation:
    LegislationSourceReconciliation | LegislationReconciliationUnsupported;
};
