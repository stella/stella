// parser-output-unchanged: fallback storage identity is derived after parsing; adapter output is unchanged.
import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { splitStoredDecisionTextMetadata } from "@stll/case-law-ingestion-core/decision-text";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  DECISION_IDENTIFIER_TYPES,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import {
  EMPTY_AST,
  persistedDecisionSectionsSchema,
} from "@stll/legal-ast/document-types";
import { sha256Hex } from "@stll/sha256/bun";

import { listingCourtIdentity } from "@/api/lib/case-law/decision-court-identity";
import type { ListingCourtIdentity } from "@/api/lib/case-law/decision-court-identity";
import { FALLBACK_DECISION_IDENTITY_PREFIX } from "@/api/lib/case-law/fallback-decision-identity-constants";
import { judgeNameStorage } from "@/api/lib/case-law/judge-name-storage";
import { toPlainText } from "@/api/lib/case-law/plain-text";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import {
  corpusContentHash,
  EMPTY_CORPUS_CONTENT_HASHES,
} from "@/api/lib/legal-search/corpus-content-hash";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import {
  decisionIdentifiersFromPersistedMetadata,
  storeDecisionIdentifiersInMetadata,
} from "@/api/lib/legal-search/decision-identifier-metadata";
import { caseLawCanonicalPayload } from "@/api/lib/legal-search/decision-payload";
import { PARTIAL_OBSERVATION_KEY } from "@/api/lib/legal-search/partial-observation-sql";
import { sortDeep } from "@/api/lib/sort-deep";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

const MAX_KEY_LENGTH = 320;
const ABSENT_FIELD = { isNull: true } as const;

type FallbackIdentityFields = { language: string; caseNumber: string };
type StrongEvidence =
  { type: "ecli"; value: string } | { type: "sheet-number"; value: string };
type CohortEvidence = {
  ecli: string | null;
  sheetNumber: string | null;
  decisionDate: string | null;
  decisionType: string | null;
};

/** A weak tuple names a cohort; only published content can identify its individual members. */
export type FallbackDecisionIdentity =
  | (FallbackIdentityFields & {
      type: "decision";
      court: Exclude<ListingCourtIdentity, { type: "unknown-court" }>;
      evidence: StrongEvidence;
    })
  | (FallbackIdentityFields & {
      type: "multiple-decisions";
      court: ListingCourtIdentity;
      evidence: CohortEvidence;
    })
  | { type: "unidentifiable" };

type FallbackDecisionIdentityInput = {
  language: string;
  court: string;
  courtId?: string | null | undefined;
  /** Decides whether the court is keyed by id (`listingCourtIdentity`). */
  country?: string | undefined;
  caseNumber: string;
  ecli?: string | null | undefined;
  sheetNumber?: string | null | undefined;
  decisionDate?: string | null | undefined;
  decisionType?: string | null | undefined;
};

/** Listing and storage use the same field conversion and strength rules. */
export const fallbackDecisionIdentity = (
  input: FallbackDecisionIdentityInput,
): FallbackDecisionIdentity => {
  const fields = Result.all([
    toPlainText(input.language),
    toPlainText(input.caseNumber),
    toPlainText(input.ecli ?? ""),
    toPlainText(input.sheetNumber ?? ""),
    toPlainText(input.decisionDate ?? ""),
    toPlainText(input.decisionType ?? ""),
  ]);
  if (fields.isErr()) {
    return { type: "unidentifiable" };
  }
  const [language, caseNumber, ecli, sheetNumber, decisionDate, decisionType] =
    fields.value;
  if (language.length === 0 || caseNumber.length === 0) {
    return { type: "unidentifiable" };
  }
  const court = listingCourtIdentity(input);
  const normalizedEcli = normalizeStructuredDecisionIdentifier({
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value: ecli,
  });
  if (court.type !== "unknown-court" && normalizedEcli.length > 0) {
    return {
      type: "decision",
      language,
      court,
      caseNumber,
      evidence: { type: "ecli", value: normalizedEcli },
    };
  }
  if (court.type !== "unknown-court" && sheetNumber.length > 0) {
    return {
      type: "decision",
      language,
      court,
      caseNumber,
      evidence: { type: "sheet-number", value: sheetNumber },
    };
  }
  return {
    type: "multiple-decisions",
    language,
    court,
    caseNumber,
    evidence: {
      ecli: ecli.length > 0 ? ecli : null,
      sheetNumber: sheetNumber.length > 0 ? sheetNumber : null,
      decisionDate: decisionDate.length > 0 ? decisionDate : null,
      decisionType: decisionType.length > 0 ? decisionType : null,
    },
  };
};

const listingCourtTuple = (court: ListingCourtIdentity) => {
  switch (court.type) {
    case "unknown-court":
      return [court.type] as const;
    case "court-id":
      return [court.type, court.courtId] as const;
    case "court-name":
      return [court.type, court.name] as const;
    default:
      court satisfies never;
      return panic("Unhandled listing court identity");
  }
};

const parseListingCourtTuple = (
  value: unknown,
): ListingCourtIdentity | null => {
  if (!isUnknownArray(value)) {
    return null;
  }
  const [type, name] = value;
  switch (type) {
    case "unknown-court":
      return { type: "unknown-court" };
    case "court-id":
      return typeof name === "string" && name.length > 0
        ? { type: "court-id", courtId: name }
        : null;
    case "court-name":
      return typeof name === "string" && name.length > 0
        ? { type: "court-name", name }
        : null;
    default:
      return null;
  }
};

/** Strong keys exclude weak date/type; cohort keys preserve them without claiming uniqueness. */
export const fallbackDecisionIdentityKey = (
  identity: FallbackDecisionIdentity,
): string | null => {
  if (
    identity.type === "unidentifiable" ||
    identity.language.length === 0 ||
    identity.caseNumber.length === 0
  ) {
    return null;
  }
  if (
    (identity.court.type === "court-name" &&
      identity.court.name.length === 0) ||
    (identity.court.type === "court-id" &&
      identity.court.courtId.length === 0) ||
    (identity.type === "decision" && identity.evidence.value.length === 0)
  ) {
    return null;
  }
  const { court } = identity;
  const evidenceTuple =
    identity.type === "decision"
      ? [identity.evidence.type, identity.evidence.value]
      : [
          identity.evidence.ecli,
          identity.evidence.sheetNumber,
          identity.evidence.decisionDate,
          identity.evidence.decisionType,
        ];
  const key = `${FALLBACK_DECISION_IDENTITY_PREFIX}${JSON.stringify([identity.type, identity.language, listingCourtTuple(court), identity.caseNumber, evidenceTuple])}`;
  return key.length <= MAX_KEY_LENGTH ? key : null;
};

/** Deliberately adjacent to its serializer; old court-less shapes are refused. */
export const parseFallbackDecisionIdentityKey = (
  key: string,
): FallbackDecisionIdentity | null => {
  if (
    !key.startsWith(FALLBACK_DECISION_IDENTITY_PREFIX) ||
    key.length > MAX_KEY_LENGTH
  ) {
    return null;
  }
  const parsed = Result.try({
    try: (): unknown =>
      JSON.parse(key.slice(FALLBACK_DECISION_IDENTITY_PREFIX.length)),
    catch: () => null,
  }).unwrapOr(null);
  if (!isUnknownArray(parsed) || parsed.length !== 5) {
    return null;
  }
  const [type, language, courtTuple, caseNumber, evidenceTuple] = parsed;
  if (
    (type !== "decision" && type !== "multiple-decisions") ||
    typeof language !== "string" ||
    typeof caseNumber !== "string" ||
    !isUnknownArray(evidenceTuple)
  ) {
    return null;
  }
  const court = parseListingCourtTuple(courtTuple);
  if (court === null) {
    return null;
  }
  if (type === "decision") {
    const [kind, value] = evidenceTuple;
    if (
      court.type === "unknown-court" ||
      (kind !== "ecli" && kind !== "sheet-number") ||
      typeof value !== "string" ||
      value.length === 0
    ) {
      return null;
    }
    const identity = {
      type,
      language,
      court,
      caseNumber,
      evidence: { type: kind, value },
    } as const satisfies FallbackDecisionIdentity;
    return fallbackDecisionIdentityKey(identity) === key ? identity : null;
  }
  const [ecli, sheetNumber, decisionDate, decisionType] = evidenceTuple;
  if (
    (ecli !== null && typeof ecli !== "string") ||
    (sheetNumber !== null && typeof sheetNumber !== "string") ||
    (decisionDate !== null && typeof decisionDate !== "string") ||
    (decisionType !== null && typeof decisionType !== "string")
  ) {
    return null;
  }
  const identity = {
    type,
    language,
    court,
    caseNumber,
    evidence: { ecli, sheetNumber, decisionDate, decisionType },
  } as const satisfies FallbackDecisionIdentity;
  return fallbackDecisionIdentityKey(identity) === key ? identity : null;
};

type PublicationFieldsInput = {
  decisionDate?: string | null | undefined;
  ecli?: string | null | undefined;
  sheetNumber?: string | null | undefined;
  decisionType?: string | null | undefined;
  judges?: readonly unknown[] | null | undefined;
  sourceUrl?: string | null | undefined;
  documentUrl?: string | null | undefined;
  metadata?: Record<string, unknown> | null | undefined;
};

/** Availability describes the observation, not contradictory publication evidence. */
const OBSERVATION_METADATA_KEYS = new Set([
  PARTIAL_OBSERVATION_KEY,
  "sourceUrlStatus",
  "ecliAvailability",
  "decisionDateAvailability",
  "detailUnavailable",
]);

const publicationEvidence = (result: PublicationFieldsInput) => ({
  ecli: fallbackEcliComparisonKey(result.ecli ?? "") || undefined,
  sheetNumber: result.sheetNumber ?? undefined,
});

/** A judge the stored row can name: a stored decision never states another. */
const isStorableJudge = (judge: unknown): boolean =>
  !isRecord(judge) ||
  typeof judge["nameAsPrinted"] !== "string" ||
  judgeNameStorage(judge["nameAsPrinted"]).type === "storable";

const publicationFields = (result: PublicationFieldsInput) => {
  const metadata = splitStoredDecisionTextMetadata(
    result.metadata ?? {},
  ).metadata;
  const identifiers = decisionIdentifiersFromPersistedMetadata(metadata);
  return {
    decisionDate: result.decisionDate ?? undefined,
    decisionType: result.decisionType ?? undefined,
    evidence: publicationEvidence(result),
    judges: result.judges?.filter(isStorableJudge) ?? result.judges,
    sourceUrl: result.sourceUrl ?? undefined,
    documentUrl: result.documentUrl ?? undefined,
    identifiers: identifiers?.map((identifier) => ({
      type: identifier.type,
      value:
        identifier.type === DECISION_IDENTIFIER_TYPES.ECLI
          ? normalizeStructuredDecisionIdentifier(identifier)
          : identifier.value,
    })),
    metadata: Object.fromEntries(
      Object.entries(
        storeDecisionIdentifiersInMetadata(metadata, undefined),
      ).filter(([key]) => !OBSERVATION_METADATA_KEYS.has(key)),
    ),
  };
};

/** Absence is not evidence; every value stated by both observations must agree.
 * Collections may gain members on enrichment, but disjoint stated collections conflict.
 */
const sharedPublicationFieldsAgree = ({
  left,
  right,
  mode,
}: {
  left: unknown;
  right: unknown;
  mode: "shared" | "contained";
}): boolean => {
  if (left === undefined || left === null || left === "") {
    return true;
  }
  if (right === undefined || right === null || right === "") {
    return mode === "shared";
  }
  if (isUnknownArray(left) && isUnknownArray(right)) {
    const [smaller, larger] =
      mode === "contained" || left.length <= right.length
        ? [left, right]
        : [right, left];
    return smaller.every((entry) =>
      larger.some(
        (other) =>
          JSON.stringify(sortDeep(entry)) === JSON.stringify(sortDeep(other)),
      ),
    );
  }
  if (isRecord(left) && isRecord(right)) {
    return Object.entries(left).every(([key, value]) =>
      sharedPublicationFieldsAgree({ left: value, right: right[key], mode }),
    );
  }
  return left === right;
};

export const decisionPublicationCompatible = (
  storage: DecisionStorageIdentity,
  stored: PublicationFieldsInput & { hasStoredDocument?: boolean },
) =>
  (storage.type === "content" || storage.type === "strong") &&
  sharedPublicationFieldsAgree({
    left: storage.publicationFields,
    right: publicationFields(stored),
    mode:
      storage.type === "content" &&
      storage.documentState === "metadata-only" &&
      stored.hasStoredDocument
        ? "contained"
        : "shared",
  });

/** Equal document text does not override contradictory publication evidence. */
export const decisionContentEvidenceCompatible = (
  storage: DecisionStorageIdentity,
  stored: PublicationFieldsInput,
) =>
  (storage.type === "content" || storage.type === "strong") &&
  sharedPublicationFieldsAgree({
    left: storage.publicationFields.evidence,
    right: publicationEvidence(stored),
    mode: "shared",
  });

const scopedPublicationHash = (
  identity: Exclude<FallbackDecisionIdentity, { type: "unidentifiable" }>,
  publishedHash: string,
) =>
  sha256Hex(
    JSON.stringify([
      identity.language,
      listingCourtTuple(identity.court),
      identity.caseNumber,
      publishedHash,
    ]),
  );

const scopedDocumentHash = ({
  identity,
  evidence,
  publishedContentHash,
}: {
  identity: Exclude<FallbackDecisionIdentity, { type: "unidentifiable" }>;
  evidence: ReturnType<typeof publicationEvidence>;
  publishedContentHash: string;
}) =>
  scopedPublicationHash(
    identity,
    sha256Hex(JSON.stringify([evidence, publishedContentHash])),
  );

type MetadataFingerprintInput = PublicationFieldsInput & {
  textFields: unknown;
};

// Even a nonempty printed roster can have lost unmatched or ambiguous entries.
// Only a saved crawl hash can attest to the whole metadata observation.
const storedFingerprintFields = {
  language: "exact",
  caseNumber: "exact",
  court: "exact",
  courtId: "exact",
  country: "exact",
  identifiers: "uncertain",
  decisionDate: "exact",
  decisionType: "exact",
  ecli: "exact",
  sheetNumber: "exact",
  sourceUrl: "exact",
  documentUrl: "exact",
  judges: "uncertain",
  metadata: "uncertain",
  textFields: "uncertain",
} as const satisfies Record<
  | keyof MetadataFingerprintInput
  | keyof FallbackDecisionIdentityInput
  | Exclude<keyof ReturnType<typeof publicationFields>, "evidence">
  | keyof ReturnType<typeof publicationEvidence>,
  "exact" | "uncertain"
>;

const metadataFingerprint = (
  identity: Exclude<FallbackDecisionIdentity, { type: "unidentifiable" }>,
  result: MetadataFingerprintInput,
) => {
  const fields = sortDeep({
    publicationHash: scopedPublicationHash(identity, ""),
    publicationFields: publicationFields(result),
    metadata: result.metadata,
    textFields: result.textFields,
  });
  return scopedPublicationHash(identity, sha256Hex(JSON.stringify(fields)));
};

export type DecisionStorageIdentity =
  | { type: "document"; sourceDocumentId: string }
  | {
      type: "strong";
      publishedContentHash: string | null;
      identity: Extract<FallbackDecisionIdentity, { type: "decision" }>;
      key: string;
      publicationHash: string;
      publicationFields: ReturnType<typeof publicationFields>;
      aliases: readonly {
        identity: Extract<FallbackDecisionIdentity, { type: "decision" }>;
        key: string;
      }[];
    }
  | {
      type: "content";
      identity: Extract<
        FallbackDecisionIdentity,
        { type: "multiple-decisions" }
      >;
      cohortKey: string;
      contentHash: string;
      publishedContentHash: string;
      publicationHash: string;
      publicationFields: ReturnType<typeof publicationFields>;
      documentState: "metadata-only" | "document";
    }
  | { type: "unkeyable"; identity: FallbackDecisionIdentity };

/** Publisher ids avoid hashing payloads; fallback evidence also carries canonical content proof. */
export const decisionStorageIdentity = (
  result: IngestionResult,
): Result<DecisionStorageIdentity, StoredCorpusValidationError> => {
  if (result.sourceDocumentId) {
    return Result.ok({
      type: "document",
      sourceDocumentId: result.sourceDocumentId,
    });
  }
  const identity = fallbackDecisionIdentity(result);
  const key = fallbackDecisionIdentityKey(identity);
  if (key === null || identity.type === "unidentifiable") {
    return Result.ok({ type: "unkeyable", identity });
  }
  const publicationHash = scopedPublicationHash(identity, "");
  // Read once: the corpus reader reports every rejected structure it reads.
  const canonical = caseLawCanonicalPayload(result);
  if (canonical.isErr()) {
    return canonical;
  }
  const payload = canonical.value;
  if (identity.type === "decision") {
    const sheetIdentity = fallbackDecisionIdentity({
      ...result,
      ecli: undefined,
    });
    const sheetKey = fallbackDecisionIdentityKey(sheetIdentity);
    const aliases = [{ identity, key }];
    if (
      sheetIdentity.type === "decision" &&
      sheetKey !== null &&
      sheetKey !== key
    ) {
      aliases.push({ identity: sheetIdentity, key: sheetKey });
    }
    return Result.ok({
      type: "strong",
      publishedContentHash: payloadCarriesDocument(payload)
        ? corpusContentHash(payload)
        : null,
      identity,
      key,
      aliases,
      publicationHash,
      publicationFields: publicationFields(result),
    });
  }
  const publishedContentHash = corpusContentHash(payload);
  const documentState = payloadCarriesDocument(payload)
    ? "document"
    : "metadata-only";
  // The nonunique scope stays stable as publication fields and document content arrive.
  const contentHash =
    documentState === "metadata-only"
      ? metadataFingerprint(identity, result)
      : scopedDocumentHash({
          identity,
          evidence: publicationEvidence(result),
          publishedContentHash,
        });
  return Result.ok({
    type: "content",
    identity,
    cohortKey: key,
    contentHash,
    publishedContentHash,
    publicationHash,
    publicationFields: publicationFields(result),
    documentState,
  });
};

type StoredInlineDocument = {
  fulltext?: string | null;
  sections?: CorpusPayload["sections"];
  documentAst?: CorpusPayload["ast"];
};

/** Reconstruct proof only from the stored payload, using the corpus canonicalization and hash owner. */
const storedInlineDocumentProof = (stored: StoredInlineDocument) => {
  // jsonb reorders object keys. Restore the section writer's order before hashing.
  const sections = v.safeParse(
    persistedDecisionSectionsSchema,
    stored.sections ?? null,
  );
  const payload = caseLawCanonicalPayload({
    fulltext: stored.fulltext ?? undefined,
    sections: sections.success
      ? (sections.output ?? undefined)
      : (stored.sections ?? undefined),
    documentAst: stored.documentAst ?? EMPTY_AST,
  });
  // A stored structure the corpus reader rejects without text carries no
  // document, so it proves none.
  if (payload.isErr()) {
    return null;
  }
  return payloadCarriesDocument(payload.value)
    ? corpusContentHash(payload.value)
    : null;
};

/** Complete legacy claims while the original publication fields are still available. */
export const removalFingerprint = (
  row: FallbackDecisionIdentityInput &
    PublicationFieldsInput &
    Omit<StoredFallbackState, "hasStoredDocument">,
) => {
  const identity = fallbackDecisionIdentity(row);
  if (identity.type === "unidentifiable") {
    return {
      type: "exact",
      fallbackContentHash: row.fallbackContentHash,
      fallbackDocumentHash: row.fallbackDocumentHash,
      fallbackPublicationHash: row.fallbackPublicationHash,
    } as const;
  }
  const document =
    row.fallbackDocumentHash ??
    (row.contentHash && !EMPTY_CORPUS_CONTENT_HASHES.includes(row.contentHash)
      ? row.contentHash
      : storedInlineDocumentProof(row));
  const fallbackPublicationHash =
    row.fallbackPublicationHash ?? scopedPublicationHash(identity, "");
  if (row.fallbackContentHash !== null || identity.type === "decision") {
    return {
      type: "exact",
      fallbackDocumentHash: document,
      fallbackPublicationHash,
      fallbackContentHash: row.fallbackContentHash,
    } as const;
  }
  if (document === null) {
    // A scope without a strong key, document or content claim records uncertainty.
    return {
      type: "uncertain",
      fields: storedFingerprintFields,
      fallbackPublicationHash,
      fallbackDocumentHash: null,
      fallbackContentHash: null,
    } as const;
  }
  return {
    type: "exact",
    fallbackDocumentHash: document,
    fallbackPublicationHash,
    fallbackContentHash: scopedDocumentHash({
      identity,
      evidence: publicationEvidence(row),
      publishedContentHash: document,
    }),
  } as const;
};

export const decisionStoredDocumentMatches = (
  storage: DecisionStorageIdentity,
  stored: StoredInlineDocument & {
    contentHash: string | null;
    fallbackDocumentHash: string | null;
  },
) =>
  (storage.type === "content" || storage.type === "strong") &&
  storage.publishedContentHash !== null &&
  storage.publishedContentHash ===
    (stored.fallbackDocumentHash ??
      stored.contentHash ??
      storedInlineDocumentProof(stored));

type StoredFallbackState = StoredInlineDocument & {
  fallbackIdentityKey: string | null;
  fallbackCohortKey: string | null;
  fallbackPublicationHash: string | null;
  fallbackContentHash: string | null;
  fallbackDocumentHash: string | null;
  contentHash: string | null;
  hasStoredDocument: boolean;
  ecli: string | null;
  sheetNumber: string | null;
  decisionDate: string | null;
  decisionType: string | null;
};

type DecisionFallbackStateOptions = {
  storage: DecisionStorageIdentity;
  previous?: StoredFallbackState | undefined;
  persistedSourceDocumentId?: string | undefined;
};

const previousDocumentProof = (previous: StoredFallbackState | undefined) =>
  previous?.hasStoredDocument
    ? (previous.fallbackDocumentHash ??
      previous.contentHash ??
      storedInlineDocumentProof(previous))
    : null;

const incomingDocumentProof = (
  storage: Exclude<DecisionStorageIdentity, { type: "document" | "unkeyable" }>,
) => {
  if (storage.type === "content" && storage.documentState === "metadata-only") {
    return null;
  }
  return storage.publishedContentHash;
};

const retainedWeakContentClaim = ({
  identity,
  previous,
  documentHash,
}: {
  identity: Exclude<FallbackDecisionIdentity, { type: "unidentifiable" }>;
  previous: StoredFallbackState | undefined;
  documentHash: string | null;
}) => {
  if (!previous?.hasStoredDocument) {
    return null;
  }
  if (previous.fallbackContentHash !== null) {
    return previous.fallbackContentHash;
  }
  if (previous.fallbackIdentityKey !== null || documentHash === null) {
    return null;
  }
  return scopedDocumentHash({
    identity,
    evidence: publicationEvidence({}),
    publishedContentHash: documentHash,
  });
};

const preferredStrongKey = (
  storage: Extract<DecisionStorageIdentity, { type: "strong" }>,
  previous: StoredFallbackState | undefined,
) => {
  const key = previous?.fallbackIdentityKey;
  if (!key) {
    return storage.key;
  }
  const identity = parseFallbackDecisionIdentityKey(key);
  if (identity?.type !== "decision") {
    return panic("A stored strong identity key is invalid");
  }
  return identity.evidence.type === "ecli" ? key : storage.key;
};

const effectiveFallbackIdentity = (
  storage: Exclude<DecisionStorageIdentity, { type: "document" | "unkeyable" }>,
  previous: StoredFallbackState | undefined,
) => {
  const { identity, publicationFields: fields } = storage;
  const input = {
    language: identity.language,
    caseNumber: identity.caseNumber,
    court: identity.court.type === "court-name" ? identity.court.name : "",
    courtId:
      identity.court.type === "court-id" ? identity.court.courtId : undefined,
    ecli: fields.evidence.ecli ?? previous?.ecli,
    sheetNumber: fields.evidence.sheetNumber ?? previous?.sheetNumber,
    decisionDate: fields.decisionDate ?? previous?.decisionDate,
    decisionType: fields.decisionType ?? previous?.decisionType,
  };
  return {
    identity: fallbackDecisionIdentity(input),
    sheetIdentity: fallbackDecisionIdentity({ ...input, ecli: undefined }),
  };
};

/** Owns the complete persisted state and cumulative alias claims for every row transition. */
export const decisionFallbackState = ({
  storage,
  previous,
  persistedSourceDocumentId,
}: DecisionFallbackStateOptions) => {
  if (persistedSourceDocumentId !== undefined || storage.type === "document") {
    return {
      columns: {
        fallbackIdentityKey: null,
        fallbackCohortKey: null,
        fallbackPublicationHash: null,
        fallbackContentHash: null,
        fallbackDocumentHash: null,
      },
      aliases: [],
    };
  }
  if (storage.type === "unkeyable") {
    return panic("An unkeyable identity cannot be persisted as a decision");
  }
  const documentHash =
    incomingDocumentProof(storage) ?? previousDocumentProof(previous);
  const aliases = new Set(
    storage.type === "strong" ? storage.aliases.map(({ key }) => key) : [],
  );
  if (previous?.fallbackIdentityKey) {
    aliases.add(previous.fallbackIdentityKey);
  }
  const { identity: effective, sheetIdentity } = effectiveFallbackIdentity(
    storage,
    previous,
  );
  if (sheetIdentity.type === "decision") {
    const sheetKey = fallbackDecisionIdentityKey(sheetIdentity);
    if (sheetKey !== null) {
      aliases.add(sheetKey);
    }
  }
  const effectiveKey = fallbackDecisionIdentityKey(effective);
  if (effective.type === "unidentifiable" || effectiveKey === null) {
    return panic("A persisted fallback observation lost its identity");
  }
  const contentClaim = retainedWeakContentClaim({
    identity: storage.identity,
    previous,
    documentHash,
  });
  let fallbackContentHash = contentClaim;
  if (storage.type === "content" && storage.documentState === "document") {
    fallbackContentHash ??= storage.contentHash;
  }
  if (effective.type === "decision") {
    aliases.add(effectiveKey);
    const identityKey =
      storage.type === "strong"
        ? preferredStrongKey(storage, previous)
        : effectiveKey;
    return {
      columns: {
        fallbackIdentityKey: identityKey,
        fallbackCohortKey: null,
        fallbackPublicationHash: storage.publicationHash,
        fallbackContentHash,
        fallbackDocumentHash: documentHash,
      },
      aliases: [...aliases],
    };
  }
  if (
    previous?.hasStoredDocument &&
    storage.type === "content" &&
    storage.documentState === "metadata-only"
  ) {
    return {
      columns: {
        fallbackIdentityKey: null,
        fallbackCohortKey: effectiveKey,
        fallbackPublicationHash: storage.publicationHash,
        fallbackContentHash: contentClaim,
        fallbackDocumentHash: documentHash,
      },
      aliases: [...aliases],
    };
  }
  if (storage.type !== "content") {
    return panic("Strong evidence became a weak identity");
  }
  return {
    columns: {
      fallbackIdentityKey: null,
      fallbackCohortKey: effectiveKey,
      fallbackPublicationHash: storage.publicationHash,
      fallbackContentHash: storage.contentHash,
      fallbackDocumentHash: documentHash,
    },
    aliases: [...aliases],
  };
};

type FallbackColumn = keyof ReturnType<typeof decisionFallbackState>["columns"];

/**
 * The fallback columns of a row named by the publisher's id, as a schema for
 * rows that cross a file: every one is null, as decisionFallbackState writes
 * them. Typed against its columns, so a column it adds must be named here.
 */
export const publisherIdentifiedFallbackColumnsSchema = {
  fallbackIdentityKey: v.null(),
  fallbackCohortKey: v.null(),
  fallbackPublicationHash: v.null(),
  fallbackContentHash: v.null(),
  fallbackDocumentHash: v.null(),
} satisfies Record<FallbackColumn, v.NullSchema<undefined>>;

/** Exact indexed identity, with content proof for rows predating the new columns. */
export const decisionStorageIdentityMatch = (
  storage: DecisionStorageIdentity,
) => {
  if (storage.type === "document") {
    return { sourceDocumentId: storage.sourceDocumentId };
  }
  if (storage.type === "unkeyable") {
    return panic("An unkeyable identity cannot select a stored decision");
  }
  const { identity } = storage;
  const courtFields = fallbackDecisionCourtMatch(identity);
  const legacyScope = {
    fallbackIdentityKey: ABSENT_FIELD,
    fallbackCohortKey: ABSENT_FIELD,
    caseNumber: identity.caseNumber,
    language: identity.language,
    ...courtFields,
  };
  if (storage.type === "strong") {
    return {
      sourceDocumentId: ABSENT_FIELD,
      OR: [
        { fallbackIdentityKey: { in: storage.aliases.map(({ key }) => key) } },
        ...storage.aliases.flatMap(({ identity: alias }) =>
          alias.evidence.type === "sheet-number"
            ? [{ ...legacyScope, sheetNumber: alias.evidence.value }]
            : [],
        ),
      ],
    };
  }
  return {
    sourceDocumentId: ABSENT_FIELD,
    OR: [
      { fallbackContentHash: storage.contentHash },
      ...(storage.documentState === "document"
        ? [
            {
              ...legacyScope,
              ...(identity.court.type === "unknown-court"
                ? {}
                : { ecli: ABSENT_FIELD, sheetNumber: ABSENT_FIELD }),
              contentHash: storage.publishedContentHash,
            },
          ]
        : []),
    ],
  };
};

/** Full documents adopt textless publications or a weak full row with canonical content proof.
 * Metadata-only replay may reuse an unambiguous publication; callers require exactly one candidate.
 */
export const decisionStorageEnrichmentMatch = (
  storage: DecisionStorageIdentity,
) => {
  if (storage.type !== "content" && storage.type !== "strong") {
    return null;
  }
  const legacy = {
    fallbackPublicationHash: ABSENT_FIELD,
    fallbackIdentityKey: ABSENT_FIELD,
    fallbackCohortKey: ABSENT_FIELD,
    language: storage.identity.language,
    caseNumber: storage.identity.caseNumber,
    ...fallbackDecisionCourtMatch(storage.identity),
    // A legacy known-court ECLI/sheet already names a strong publication.
    ...(storage.identity.court.type === "unknown-court"
      ? {}
      : { ecli: ABSENT_FIELD, sheetNumber: ABSENT_FIELD }),
  };
  const scope = {
    // Removed publication fields cannot establish a textless match.
    redactedAt: ABSENT_FIELD,
    sourceDocumentId: ABSENT_FIELD,
    OR: [{ fallbackPublicationHash: storage.publicationHash }, legacy],
  };
  if (storage.type === "strong" || storage.documentState === "document") {
    const textless = {
      ...scope,
      fallbackIdentityKey: ABSENT_FIELD,
      RAW: (table: Parameters<typeof rowHoldsDocumentFor>[0]) =>
        sql<boolean>`not ${rowHoldsDocumentFor(table)}`,
    };
    if (storage.publishedContentHash === null) {
      return textless;
    }
    return {
      OR: [
        textless,
        {
          sourceDocumentId: ABSENT_FIELD,
          language: storage.identity.language,
          caseNumber: storage.identity.caseNumber,
          ...fallbackDecisionCourtMatch(storage.identity),
          OR: [
            { fallbackDocumentHash: storage.publishedContentHash },
            { contentHash: storage.publishedContentHash },
            {
              ...legacy,
              contentHash: ABSENT_FIELD,
              fallbackDocumentHash: ABSENT_FIELD,
              fallbackContentHash: ABSENT_FIELD,
              RAW: rowHoldsDocumentFor,
            },
            {
              fallbackContentHash: scopedDocumentHash({
                identity: storage.identity,
                evidence: publicationEvidence({}),
                publishedContentHash: storage.publishedContentHash,
              }),
            },
          ],
        },
      ],
    };
  }
  return {
    OR: [
      {
        ...scope,
        AND: [
          {
            OR: [
              { fallbackIdentityKey: ABSENT_FIELD },
              { RAW: rowHoldsDocumentFor },
            ],
          },
        ],
      },
      {
        sourceDocumentId: ABSENT_FIELD,
        redactedAt: { isNotNull: true as const },
        ...(storage.identity.court.type === "unknown-court"
          ? {}
          : { ecli: ABSENT_FIELD, sheetNumber: ABSENT_FIELD }),
        ...(storage.identity.evidence.decisionDate === null
          ? {}
          : {
              OR: [
                { decisionDate: ABSENT_FIELD },
                { decisionDate: storage.identity.evidence.decisionDate },
              ],
            }),
        fallbackPublicationHash: storage.publicationHash,
        fallbackIdentityKey: ABSENT_FIELD,
        fallbackDocumentHash: ABSENT_FIELD,
        fallbackContentHash: ABSENT_FIELD,
      },
    ],
  };
};

/** Same owner as citation identifiers; spelling changes do not create ECLI aliases. */
export const fallbackEcliComparisonKey = (value: string) =>
  normalizeStructuredDecisionIdentifier({
    type: DECISION_IDENTIFIER_TYPES.ECLI,
    value,
  });

/**
 * The stored columns a fallback identity's court is matched on. A court-name
 * identity matches the name whether or not the row carries an id: a
 * printed-name jurisdiction's court is keyed by its canonical name, which
 * rows stored before the id existed already carry without one.
 */
export const fallbackDecisionCourtMatch = (
  identity: Exclude<FallbackDecisionIdentity, { type: "unidentifiable" }>,
) =>
  identity.court.type === "court-id"
    ? { courtId: identity.court.courtId }
    : {
        court: identity.court.type === "court-name" ? identity.court.name : "",
      };

export const decisionStorageLockKeys = (
  storage: DecisionStorageIdentity,
): string[] => {
  switch (storage.type) {
    case "strong":
      return [
        ...storage.aliases.map(({ key }) => key),
        `publication:${storage.publicationHash}`,
      ].toSorted();
    case "content":
      return [
        `content:${storage.contentHash}`,
        `publication:${storage.publicationHash}`,
      ].toSorted();
    case "document":
      return [];
    case "unkeyable":
      return panic("Unkeyable decisions have no storage lock");
    default:
      storage satisfies never;
      return panic("Unhandled storage lock identity");
  }
};
