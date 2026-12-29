/**
 * The public decision read, answered from the store alone.
 *
 * No read opens a connection to a publisher. A decision whose document is not
 * stored yet answers at once with its metadata and `documentPending`, and an
 * attributable reader's request is left with the ingestion queue, which alone
 * fetches.
 *
 * This sits between the route and `get.ts` rather than inside it: an import
 * edge added to a module the route tree infers through costs the API typecheck
 * over a million type instantiations (see the typecheck baseline guard).
 */

import { panic } from "better-result";

import { DECISION_BODY_TEXT_SOURCE } from "@stll/api-contract/case-law-body-source";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  decisionBodyAvailability,
} from "@stll/api-contract/case-law-text-field";
import type {
  DecisionBodyUnavailableReason,
  DecisionTextIncompleteReason,
} from "@stll/api-contract/case-law-text-field";
import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";
import {
  absentDecisionTextFields,
  absentTextField,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import type { TextAbsenceReason } from "@stll/case-law-ingestion-core/decision-text";

import { envBase } from "@/api/env-base";
import {
  isDeferredDocumentFetchable,
  requestDeferredDocument,
} from "@/api/handlers/case-law/decisions/document-demand";
import {
  type ProvisionDemand,
  readDecisionHandler,
} from "@/api/handlers/case-law/decisions/get";
import {
  checkDecisionTextCompletion,
  decisionTextCompletionReasons,
  readDecisionTextCompletion,
  readDecisionTextCompletionSafely,
} from "@/api/handlers/case-law/decisions/text-completion";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  DecisionSubjectLocator,
  RedistributableDecisionSubject,
} from "@/api/lib/case-law/public-subject";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import {
  decisionIdentityPage,
  decisionSourceAttributionUrl,
} from "@/api/lib/case-law/source-attribution";
import type {
  TextRead,
  UnsettledText,
} from "@/api/lib/legal-search/derived-text-answer";

type DecisionRead = Awaited<ReturnType<typeof readDecisionHandler>>;
export type ReadableDecision = Extract<
  DecisionRead,
  { documentPending: boolean }
>;

/**
 * Whether the caller's reads may persist demand.
 *
 * Demand is a durable row that steers the ingestion queue: a requested
 * decision goes ahead of the rest of the backlog. That is right for a reader
 * we can attribute (a workspace session, an agent holding a token) and wrong
 * for an unauthenticated one, where anyone walking the public decision ids
 * could decide what the queue fetches next.
 */
type DecisionReadCaller = "anonymous" | "attributed";

/**
 * Whether reads run against a shared public-law database rather than this
 * process's own ingestion database. That mode is strictly read-side: no read
 * writes through the local ingestion database, whose queue serves another
 * corpus.
 */
export const readsSharedPublicLawCorpus = (): boolean =>
  envBase.PUBLIC_LAW_DATABASE_URL !== undefined;

/** Whether the queue can still land the document this read found pending. */
const storedDecisionDocumentFetchable = (
  read: Pick<
    ReadableDecision,
    "source" | "documentUrl" | "documentPending" | "documentReadFailed"
  >,
): boolean =>
  isDeferredDocumentFetchable({
    adapterKey: read.source.adapterKey,
    documentUrl: read.documentUrl,
    documentPending: read.documentPending,
    documentReadFailed: read.documentReadFailed,
  });

const DECISION_READ_FIELD_KIND = {
  METADATA: "metadata",
  TEXT: "text",
  STATE: "state",
} as const;

type DecisionReadFieldKind =
  (typeof DECISION_READ_FIELD_KIND)[keyof typeof DECISION_READ_FIELD_KIND];

/**
 * Every field of a public decision read, classified for the response that
 * withholds text after a failed completion. Metadata is copied, text is
 * replaced by its absence, and state is recomputed. A field added to the read
 * does not compile until it is classified here.
 */
const DECISION_READ_FIELD_KINDS = {
  id: DECISION_READ_FIELD_KIND.METADATA,
  resolution: DECISION_READ_FIELD_KIND.METADATA,
  caseNumber: DECISION_READ_FIELD_KIND.METADATA,
  caseNumberType: DECISION_READ_FIELD_KIND.METADATA,
  slug: DECISION_READ_FIELD_KIND.METADATA,
  ecli: DECISION_READ_FIELD_KIND.METADATA,
  identifiers: DECISION_READ_FIELD_KIND.METADATA,
  identifiersOmitted: DECISION_READ_FIELD_KIND.METADATA,
  identifiersOmittedByType: DECISION_READ_FIELD_KIND.METADATA,
  court: DECISION_READ_FIELD_KIND.METADATA,
  courtId: DECISION_READ_FIELD_KIND.METADATA,
  courtAbbreviation: DECISION_READ_FIELD_KIND.METADATA,
  courtTier: DECISION_READ_FIELD_KIND.METADATA,
  country: DECISION_READ_FIELD_KIND.METADATA,
  language: DECISION_READ_FIELD_KIND.METADATA,
  languageGroupKey: DECISION_READ_FIELD_KIND.METADATA,
  decisionDate: DECISION_READ_FIELD_KIND.METADATA,
  decisionType: DECISION_READ_FIELD_KIND.METADATA,
  citationCount: DECISION_READ_FIELD_KIND.STATE,
  appealReviews: DECISION_READ_FIELD_KIND.METADATA,
  sourceUrl: DECISION_READ_FIELD_KIND.STATE,
  sourceAttribution: DECISION_READ_FIELD_KIND.METADATA,
  sourceAttributionUrl: DECISION_READ_FIELD_KIND.STATE,
  documentUrl: DECISION_READ_FIELD_KIND.STATE,
  sourceLanguages: DECISION_READ_FIELD_KIND.METADATA,
  createdAt: DECISION_READ_FIELD_KIND.METADATA,
  updatedAt: DECISION_READ_FIELD_KIND.METADATA,
  judges: DECISION_READ_FIELD_KIND.METADATA,
  languageAlternates: DECISION_READ_FIELD_KIND.METADATA,
  caseFile: DECISION_READ_FIELD_KIND.METADATA,
  documentAst: DECISION_READ_FIELD_KIND.TEXT,
  projectionDigest: DECISION_READ_FIELD_KIND.TEXT,
  documentAstSource: DECISION_READ_FIELD_KIND.TEXT,
  sections: DECISION_READ_FIELD_KIND.TEXT,
  fulltext: DECISION_READ_FIELD_KIND.TEXT,
  bodySource: DECISION_READ_FIELD_KIND.TEXT,
  metadata: DECISION_READ_FIELD_KIND.TEXT,
  provisionQuotations: DECISION_READ_FIELD_KIND.TEXT,
  publisherMetadataConflicts: DECISION_READ_FIELD_KIND.TEXT,
  headnote: DECISION_READ_FIELD_KIND.TEXT,
  textFields: DECISION_READ_FIELD_KIND.TEXT,
  courtLegalSentences: DECISION_READ_FIELD_KIND.TEXT,
  extractionWarnings: DECISION_READ_FIELD_KIND.TEXT,
  citationsFrom: DECISION_READ_FIELD_KIND.TEXT,
  citationsTo: DECISION_READ_FIELD_KIND.TEXT,
  citationsNextCursor: DECISION_READ_FIELD_KIND.TEXT,
  textIncompleteReason: DECISION_READ_FIELD_KIND.STATE,
  textWithheldReason: DECISION_READ_FIELD_KIND.STATE,
  documentPending: DECISION_READ_FIELD_KIND.STATE,
  documentReadFailed: DECISION_READ_FIELD_KIND.STATE,
  documentUnavailable: DECISION_READ_FIELD_KIND.STATE,
  hasDocument: DECISION_READ_FIELD_KIND.STATE,
  bodyUnavailableReason: DECISION_READ_FIELD_KIND.STATE,
  source: DECISION_READ_FIELD_KIND.METADATA,
  aiUse: DECISION_READ_FIELD_KIND.STATE,
} as const satisfies Record<keyof ReadableDecision, DecisionReadFieldKind>;

type DecisionReadFieldsOf<Kind extends DecisionReadFieldKind> = {
  [
    Field in keyof typeof DECISION_READ_FIELD_KINDS
  ]: (typeof DECISION_READ_FIELD_KINDS)[Field] extends Kind ? Field : never;
}[keyof typeof DECISION_READ_FIELD_KINDS];

type DecisionReadPart<Kind extends DecisionReadFieldKind> = Pick<
  ReadableDecision,
  DecisionReadFieldsOf<Kind>
>;

const decisionReadMetadata = (
  read: ReadableDecision,
): DecisionReadPart<"metadata"> => ({
  id: read.id,
  resolution: read.resolution,
  caseNumber: read.caseNumber,
  caseNumberType: read.caseNumberType,
  slug: read.slug,
  ecli: read.ecli,
  identifiers: read.identifiers,
  ...(read.identifiersOmitted === undefined
    ? {}
    : { identifiersOmitted: read.identifiersOmitted }),
  ...(read.identifiersOmittedByType === undefined
    ? {}
    : { identifiersOmittedByType: read.identifiersOmittedByType }),
  court: read.court,
  courtId: read.courtId,
  courtAbbreviation: read.courtAbbreviation,
  courtTier: read.courtTier,
  country: read.country,
  language: read.language,
  languageGroupKey: read.languageGroupKey,
  decisionDate: read.decisionDate,
  decisionType: read.decisionType,
  appealReviews: read.appealReviews,
  ...(read.sourceAttribution === undefined
    ? {}
    : { sourceAttribution: read.sourceAttribution }),
  sourceLanguages: read.sourceLanguages,
  createdAt: read.createdAt,
  updatedAt: read.updatedAt,
  judges: read.judges,
  languageAlternates: read.languageAlternates,
  caseFile: read.caseFile,
  source: read.source,
});

/** Every text field as its absence; nothing here is read from a decision. */
const withheldDecisionText = (reason: TextAbsenceReason) =>
  ({
    documentAst: null,
    projectionDigest: null,
    documentAstSource: null,
    sections: null,
    fulltext: null,
    bodySource: { textSource: DECISION_BODY_TEXT_SOURCE.HOST },
    metadata: {},
    headnote: absentTextField(reason),
    textFields: absentDecisionTextFields(reason),
    extractionWarnings: [],
    citationsFrom: [],
    citationsTo: [],
    citationsNextCursor: null,
  }) satisfies DecisionReadPart<"text">;

type WithheldDecisionCompletion = Exclude<
  ReturnType<typeof checkDecisionTextCompletion>,
  { type: "eligible" }
>;

const incompleteTextAbsenceReason = (
  reason: DecisionTextIncompleteReason,
): TextAbsenceReason => {
  switch (reason) {
    case "text_changed":
      return TEXT_ABSENCE_REASON.TEXT_CHANGED;
    case "redistribution_withheld":
      return TEXT_ABSENCE_REASON.REDISTRIBUTION_WITHHELD;
    // The check could not run, or this surface no longer serves the decision;
    // either way nothing is known beyond the text's absence, and least of all
    // that its publisher stopped publishing it.
    case "gate_failed":
    case "not_served":
      return TEXT_ABSENCE_REASON.MISSING_TEXT;
    default:
      reason satisfies never;
      return panic("Unhandled decision text incomplete reason");
  }
};

const withheldTextAbsenceReason = (
  completion: WithheldDecisionCompletion,
): TextAbsenceReason => {
  switch (completion.type) {
    case "withheld":
      return TEXT_ABSENCE_REASON.REDISTRIBUTION_WITHHELD;
    case "incomplete":
      return incompleteTextAbsenceReason(completion.reason);
    default:
      completion satisfies never;
      return panic("Unhandled withheld decision completion");
  }
};

/**
 * The body reason a held text reports. Derived from the hold the agent tools
 * answer from, so a reader cannot tell a retryable hold from a terminal one
 * differently than they do.
 */
const heldBodyReason = (
  hold: DecisionTextHold,
): DecisionBodyUnavailableReason => {
  switch (hold) {
    case DECISION_TEXT_HOLD.keptBack:
      return DECISION_BODY_UNAVAILABLE_REASON.withheld;
    case DECISION_TEXT_HOLD.leftCorpus:
      return DECISION_BODY_UNAVAILABLE_REASON.leftCorpus;
    case DECISION_TEXT_HOLD.changed:
    case DECISION_TEXT_HOLD.checkFailed:
      return DECISION_BODY_UNAVAILABLE_REASON.readFailed;
    case DECISION_TEXT_HOLD.none:
      return panic("A withheld read names why its text was held");
    default:
      hold satisfies never;
      return panic("Unhandled decision text hold");
  }
};

type WithheldDecisionReadOptions = {
  read: ReadableDecision;
  completion: WithheldDecisionCompletion;
  allowsDerivedAi: boolean;
};

/**
 * The response for a decision whose text may no longer travel. Built from
 * the classified parts rather than the prepared read, so a text field the
 * read gains cannot reach this response unclassified.
 */
const withheldDecisionRead = ({
  read,
  completion,
  allowsDerivedAi,
}: WithheldDecisionReadOptions): ReadableDecision => {
  const { textIncompleteReason, textWithheldReason } =
    decisionTextCompletionReasons(completion);
  const identityOnly = textIncompleteReason === "not_served";
  const adapterKey = read.source.adapterKey;
  const sourceUrl = identityOnly
    ? decisionIdentityPage({ adapterKey, sourceUrl: read.sourceUrl })
    : read.sourceUrl;
  const state: DecisionReadPart<"state"> = {
    citationCount: identityOnly ? null : read.citationCount,
    documentUrl: identityOnly ? null : read.documentUrl,
    sourceUrl,
    sourceAttributionUrl: identityOnly
      ? decisionSourceAttributionUrl({ adapterKey, sourceUrl })
      : read.sourceAttributionUrl,
    textIncompleteReason,
    textWithheldReason,
    documentPending: false,
    documentReadFailed: false,
    documentUnavailable: true,
    hasDocument: false,
    // Withholding keeps the prepared response's shape: a read that carried
    // the resolved body state reports why the text was held, and a legacy
    // read without it gains none.
    ...(read.bodyUnavailableReason === undefined
      ? {}
      : decisionBodyAvailability(
          heldBodyReason(
            decisionTextHold({ textIncompleteReason, textWithheldReason }),
          ),
        )),
    aiUse: { text: allowsDerivedAi, publisherFields: allowsDerivedAi },
  };
  return {
    ...decisionReadMetadata(read),
    ...withheldDecisionText(withheldTextAbsenceReason(completion)),
    ...state,
  };
};

type PrepareDecisionDocumentReadOptions = {
  provisionDemand?: ProvisionDemand | undefined;
  subject: RedistributableDecisionSubject;
  citationsCursor?: string | null | undefined;
  caseFileCursor?: string | null | undefined;
};

const PREPARED_DOCUMENT: unique symbol = Symbol("preparedDecisionDocument");

/** Bind the text-return proof to the same snapshot that produced the initial read. */
export const prepareDecisionDocumentRead = async ({
  provisionDemand,
  subject,
  citationsCursor,
  caseFileCursor,
}: PrepareDecisionDocumentReadOptions) => {
  const read = await readDecisionHandler({
    provisionDemand,
    subject,
    citationsCursor,
    caseFileCursor,
  });
  if (!("documentPending" in read)) {
    return { type: "response" as const, read };
  }
  const completion = await readDecisionTextCompletion({
    tx: subject.tx,
    decisionId: read.id,
    countries: subject.countries,
  });
  if (completion === undefined) {
    // The gate already found this published id, country and source in
    // subject.tx's repeatable-read snapshot. Text visibility cannot remove it.
    return panic("Prepared public decision has no text-completion snapshot");
  }
  return {
    type: "decision" as const,
    read,
    completion,
    countries: subject.countries,
    [PREPARED_DOCUMENT]: true as const,
  };
};

type PreparedDecisionDocument = Awaited<
  ReturnType<typeof prepareDecisionDocumentRead>
>;

type CompleteDecisionDocumentReadOptions = {
  prepared: PreparedDecisionDocument;
  caseLawDb: CaseLawPublicReadDb;
  caller: DecisionReadCaller;
  /**
   * Serves another document in place of the stored one, for this response
   * only. The development reparse (`dev-reparse.ts`) is its one use.
   */
  replaceDocument?: (read: ReadableDecision) => Promise<ReadableDecision>;
  requestDocument?: typeof requestDeferredDocument;
};

/**
 * Every response boundary completes its prepared proof: the text leaves only
 * if the decision is still eligible after the gated transaction has closed.
 */
export const completeDecisionDocumentRead = async ({
  prepared,
  caseLawDb,
  caller,
  replaceDocument,
  requestDocument = requestDeferredDocument,
}: CompleteDecisionDocumentReadOptions): Promise<DecisionRead> => {
  if (prepared.type === "response") {
    return prepared.read;
  }
  const { read } = prepared;
  if (!prepared.completion.textShown) {
    return withheldDecisionRead({
      read,
      completion: { type: "incomplete", reason: "not_served" },
      allowsDerivedAi: false,
    });
  }
  const served =
    replaceDocument === undefined ? read : await replaceDocument(read);
  const current = await readDecisionTextCompletionSafely(
    async () =>
      await caseLawDb(
        async (tx) =>
          await readDecisionTextCompletion({
            tx,
            decisionId: read.id,
            countries: prepared.countries,
          }),
      ),
  );
  const currentSnapshot = current.isOk() ? current.value : undefined;
  const completion = current.match({
    ok: (snapshot) =>
      checkDecisionTextCompletion(prepared.completion, snapshot),
    err: (error) => ({ type: "incomplete", reason: error.reason }) as const,
  });
  if (completion.type !== "eligible") {
    return withheldDecisionRead({
      read,
      completion,
      allowsDerivedAi:
        currentSnapshot?.textShown === true &&
        currentSnapshot.textWithheldReason === null &&
        currentSnapshot.textIncompleteReason === null,
    });
  }
  if (
    caller === "attributed" &&
    !readsSharedPublicLawCorpus() &&
    storedDecisionDocumentFetchable(read)
  ) {
    requestDocument({
      decisionId: read.id,
      textRevisionFingerprint: prepared.completion.textRevisionFingerprint,
      documentUrl: read.documentUrl,
    });
  }
  return served;
};

export type ReadGatedDecisionOptions = {
  provisionDemand?: ProvisionDemand | undefined;
  caseLawDb: CaseLawPublicReadDb;
  locator: DecisionSubjectLocator;
  caller: DecisionReadCaller;
  citationsCursor?: string | null | undefined;
  /** The surface the read serves; its country list decides publication. */
  surface: PublicCountrySurface;
};

/**
 * Whether a read's document is stored, still coming, or not coming at all.
 *
 * `documentPending` alone cannot answer that. It stays set when no fetch will
 * ever land: a source that does not defer its documents, a payload object
 * storage refused (`documentReadFailed`), or a process reading a shared corpus,
 * whose queue runs elsewhere. A caller told "pending" for one of those waits
 * for something that will never arrive, and if it withholds the stored
 * metadata while waiting, the decision reads as missing rather than as one
 * whose text is not served here.
 *
 * Derived from the same test that decides whether a reader's request is left
 * with the queue. A decision the queue parked after its last attempt keeps
 * this state until it is requeued: the read does not see the attempt count.
 */
export const DECISION_DOCUMENT_STATE = {
  /** Stored and readable. */
  available: "available",
  /** Not stored, and the ingestion queue can still land it. */
  pending: "pending",
  /** Not stored, and nothing this deployment does will change that. */
  unavailable: "unavailable",
} as const;

export type DecisionDocumentState =
  (typeof DECISION_DOCUMENT_STATE)[keyof typeof DECISION_DOCUMENT_STATE];

export const decisionDocumentState = (
  read: DecisionRead,
  /**
   * Whether this process reads a shared corpus, passed in rather than read
   * here: it is the one part of the answer that belongs to the deployment
   * rather than to the row, and a caller that has it already should not make
   * this a second reader of the environment.
   */
  readsSharedCorpus: boolean,
): DecisionDocumentState => {
  if (
    "bodyUnavailableReason" in read &&
    read.bodyUnavailableReason !== undefined
  ) {
    const reason = read.bodyUnavailableReason;
    switch (reason) {
      case null:
        return DECISION_DOCUMENT_STATE.available;
      case DECISION_BODY_UNAVAILABLE_REASON.pending:
        return !readsSharedCorpus && storedDecisionDocumentFetchable(read)
          ? DECISION_DOCUMENT_STATE.pending
          : DECISION_DOCUMENT_STATE.unavailable;
      case DECISION_BODY_UNAVAILABLE_REASON.absent:
      case DECISION_BODY_UNAVAILABLE_REASON.emptyPayload:
      case DECISION_BODY_UNAVAILABLE_REASON.readFailed:
      case DECISION_BODY_UNAVAILABLE_REASON.unavailable:
      case DECISION_BODY_UNAVAILABLE_REASON.withheld:
      case DECISION_BODY_UNAVAILABLE_REASON.leftCorpus:
        return DECISION_DOCUMENT_STATE.unavailable;
      default:
        reason satisfies never;
        return panic(`Unhandled resolved body reason: ${String(reason)}`);
    }
  }
  if ("documentUnavailable" in read && read.documentUnavailable) {
    return DECISION_DOCUMENT_STATE.unavailable;
  }
  if (!("documentPending" in read) || !read.documentPending) {
    return DECISION_DOCUMENT_STATE.available;
  }
  // A shared-corpus process is strictly read-side: nothing it runs will store
  // this document.
  if (readsSharedCorpus) {
    return DECISION_DOCUMENT_STATE.unavailable;
  }
  return storedDecisionDocumentFetchable(read)
    ? DECISION_DOCUMENT_STATE.pending
    : DECISION_DOCUMENT_STATE.unavailable;
};

/** What the completion check left of a read's text. */
export const DECISION_TEXT_HOLD = {
  /** The check passed: the read's own state answers. */
  none: "none",
  /** The text was there and its terms took it back. */
  keptBack: "kept-back",
  /**
   * The decision left the corpus this read admits during the read: it was
   * unpublished, deleted, or moved outside the admitted countries.
   */
  leftCorpus: "left-corpus",
  /** The text changed during the read; reading again answers it. */
  changed: "changed",
  /** The check itself failed; retrying answers it. */
  checkFailed: "check-failed",
} as const;

export type DecisionTextHold =
  (typeof DECISION_TEXT_HOLD)[keyof typeof DECISION_TEXT_HOLD];

/**
 * Why the completion check kept a read's text back, if it did. A read it kept
 * back reports its body as unavailable, so its document state alone would
 * answer a text its terms took back (`redistribution_withheld`) as one that
 * is not there, and could not tell it from a decision that left the corpus
 * meanwhile (`not_served`).
 */
export const decisionTextHold = (
  read: Pick<ReadableDecision, "textIncompleteReason" | "textWithheldReason">,
): DecisionTextHold => {
  if (read.textWithheldReason !== null) {
    return DECISION_TEXT_HOLD.keptBack;
  }
  const reason = read.textIncompleteReason;
  switch (reason) {
    case null:
      return DECISION_TEXT_HOLD.none;
    case "redistribution_withheld":
      return DECISION_TEXT_HOLD.keptBack;
    case "not_served":
      return DECISION_TEXT_HOLD.leftCorpus;
    case "text_changed":
      return DECISION_TEXT_HOLD.changed;
    case "gate_failed":
      return DECISION_TEXT_HOLD.checkFailed;
    default:
      reason satisfies never;
      return panic("Unhandled decision text incomplete reason");
  }
};

/**
 * A decision's text as the read left it. The completion check strips a text
 * its terms keep back or the read did not settle; a missing text without
 * either is still to be stored (`pending`) or not held at all.
 */
export const decisionTextRead = (
  read: DecisionRead &
    Pick<ReadableDecision, "textIncompleteReason" | "textWithheldReason">,
  text: string | null,
  readsSharedCorpus: boolean,
): TextRead<string> | UnsettledText => {
  const hold = decisionTextHold(read);
  switch (hold) {
    case DECISION_TEXT_HOLD.keptBack:
      return { type: "not-read" };
    case DECISION_TEXT_HOLD.leftCorpus:
      return { type: "unavailable" };
    case DECISION_TEXT_HOLD.changed:
    case DECISION_TEXT_HOLD.checkFailed:
      return { type: "retry" };
    case DECISION_TEXT_HOLD.none:
      break;
    default:
      hold satisfies never;
      return panic("Unhandled decision text hold");
  }
  if (text !== null && text.trim().length > 0) {
    return { type: "read", text };
  }
  return decisionDocumentState(read, readsSharedCorpus) ===
    DECISION_DOCUMENT_STATE.pending
    ? { type: "pending" }
    : { type: "unavailable" };
};

/**
 * Gate, read, then complete, in that order and for that reason.
 *
 * The gate and every row of the read share one transaction, so the content
 * cannot come from a state the gate did not approve. Once that transaction
 * has closed, the current gate is checked before the text leaves.
 *
 * Null is "no such decision for the public": it does not exist, or its
 * source may not be redistributed.
 */
export const readGatedDecisionWithDocument = async ({
  provisionDemand,
  caseLawDb,
  locator,
  caller,
  citationsCursor,
  surface,
}: ReadGatedDecisionOptions): Promise<DecisionRead | null> => {
  const prepared = await withRedistributableSubject(
    caseLawDb,
    surface,
    locator,
    async (subject) =>
      await prepareDecisionDocumentRead({
        citationsCursor,
        subject,
        provisionDemand,
      }),
  );

  return prepared === null
    ? null
    : await completeDecisionDocumentRead({ prepared, caseLawDb, caller });
};
