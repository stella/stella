import { inArray } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ChunkGrant } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import type { BulkRecordWrites } from "@/api/handlers/case-law/ingestion/bulk-load/record-writes";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { observedIdentifiers } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import type { ReplacementKeptColumn } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-replacer";
import { printedDecisionJudgesForStorage } from "@/api/handlers/case-law/judges/decision-judges";
import type { SafeId } from "@/api/lib/branded-types";
import type { DecisionIdentifierClaim } from "@/api/lib/case-law/decision-identifier-claims";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { CORPUS_PAYLOAD_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";
import {
  storedCorpusWrite,
  type WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";
import { sortDeep } from "@/api/lib/sort-deep";

/**
 * The record's columns that say how it was read, not what the decision is.
 * The parser version is compared on its own: an older one is replaced even
 * when nothing else differs.
 */
type ProvenanceColumn =
  | "parserVersion"
  | "citationExtractionVersion"
  | "sourceRawContentType"
  | "sourceRawPartPresence"
  | "sourceHash"
  | "sourceHashVersion"
  | "sourceObservationHash";

type StatedColumn = Exclude<
  keyof BulkDecisionRecord["row"],
  ProvenanceColumn | ReplacementKeptColumn
>;

/**
 * Every column a record states about its decision and a replacement writes:
 * one the contract gains does not compile until it is compared here, named
 * as provenance above, or kept by the replacement.
 */
export const STATED_COLUMNS = {
  caseNumber: caseLawDecisions.caseNumber,
  caseNumberType: caseLawDecisions.caseNumberType,
  citationKey: caseLawDecisions.citationKey,
  docketFamilyKey: caseLawDecisions.docketFamilyKey,
  sheetNumber: caseLawDecisions.sheetNumber,
  ecli: caseLawDecisions.ecli,
  court: caseLawDecisions.court,
  courtId: caseLawDecisions.courtId,
  country: caseLawDecisions.country,
  language: caseLawDecisions.language,
  languageGroupKey: caseLawDecisions.languageGroupKey,
  decisionDate: caseLawDecisions.decisionDate,
  decisionType: caseLawDecisions.decisionType,
  sourceUrl: caseLawDecisions.sourceUrl,
  documentUrl: caseLawDecisions.documentUrl,
  metadata: caseLawDecisions.metadata,
} as const satisfies Record<StatedColumn, PgColumn>;

type StoredIdentifier = {
  type: string;
  value: string;
  normalizedValue: string;
  declaredAt: Date | null;
  independentClaims: DecisionIdentifierClaim[];
};

type StoredJudge = { role: string; nameAsPrinted: string };

/** A decision with no row in a satellite table. */
const NONE: readonly never[] = [];

/** What stands beside a stored decision's row that its parser also wrote. */
export type StoredSatellites = {
  identifiers: readonly StoredIdentifier[];
  /** In role and position order. */
  judges: readonly StoredJudge[];
};

/** Both sides of one part of a decision, as the content hash covers them. */
type Compared = { stored: unknown; incoming: unknown };

/** The canonical form of a stored value: key order and absence say nothing. */
const canonical = (value: unknown): string =>
  JSON.stringify(sortDeep(value ?? null));

/** The snapshot of its publisher's bulk data a decision was read from. */
const SNAPSHOT_METADATA = v.looseObject({
  courtListener: v.looseObject({ snapshot: v.string() }),
});

/** A decision's snapshot, or null where its metadata names none. */
export const snapshotOf = (metadata: unknown): string | null => {
  const read = v.safeParse(SNAPSHOT_METADATA, metadata);
  return read.success ? read.output.courtListener.snapshot : null;
};

/**
 * The metadata without the snapshot it was read from: every decision of a
 * later snapshot names another, whether or not the publisher changed it.
 */
const statedMetadata = (metadata: unknown): unknown => {
  const read = v.safeParse(SNAPSHOT_METADATA, metadata);
  if (!read.success) {
    return metadata;
  }
  const { snapshot: _snapshot, ...courtListener } = read.output.courtListener;
  return { ...read.output, courtListener };
};

const statedRow = (row: Readonly<Record<string, unknown>>) => ({
  ...Object.fromEntries(
    Object.keys(STATED_COLUMNS).map((column) => [column, row[column] ?? null]),
  ),
  metadata: statedMetadata(row["metadata"]),
});

/** Where a stored row keeps its document and its raw envelope. */
export type StoredFiles = {
  written: WriteCorpusResult;
  fulltextBytes: number | null;
  sourceRawS3Key: string;
};

const FILE_KEYS = {
  text: "textKey",
  sections: "sectionsKey",
  ast: "astKey",
} as const satisfies Record<
  (typeof CORPUS_PAYLOAD_MEMBER_KINDS)[number],
  keyof WriteCorpusResult
>;

const holdsFrame = (address: string, sha256: string): boolean => {
  const location = parseCorpusLocation(address);
  return location.type === "packed" && location.sha256 === sha256;
};

/**
 * The stored row's own files, where they are byte for byte what the record
 * would store again: its document and its raw envelope, under the same
 * jurisdiction's packs. Null when any of them is not.
 */
export const reusableFilesOf = (
  stored: Parameters<typeof storedCorpusWrite>[0] & {
    country: string;
    sourceRawS3Key: string | null;
  },
  { row, raw, payload }: BulkDecisionRecord,
): StoredFiles | null => {
  const written = storedCorpusWrite(stored);
  const { sourceRawS3Key } = stored;
  if (
    payload.type !== "corpus" ||
    written === null ||
    sourceRawS3Key === null ||
    stored.country !== row.country ||
    written.contentHash !== payload.contentHash ||
    !holdsFrame(sourceRawS3Key, raw.member.sha256) ||
    !payload.members.every(({ kind, sha256 }) =>
      holdsFrame(written[FILE_KEYS[kind]], sha256),
    )
  ) {
    return null;
  }
  return { written, fulltextBytes: payload.fulltextBytes, sourceRawS3Key };
};

const identifierKeys = (
  identifiers: readonly Pick<
    StoredIdentifier,
    "type" | "value" | "normalizedValue"
  >[],
): string[] =>
  [
    ...new Set(
      identifiers.map(({ type, value, normalizedValue }) =>
        JSON.stringify([type, normalizedValue, value]),
      ),
    ),
  ].toSorted(compareCodeUnit);

/**
 * The bench, or nothing on both sides where the record does not say what
 * would be stored: it states no judges, which leaves the stored ones, or a
 * declined name, which only the court's roster resolves.
 */
const comparedJudges = (
  decisionId: SafeId<"caseLawDecision">,
  judges: BulkRecordWrites["judges"],
  stored: readonly StoredJudge[],
): Compared => {
  const printed =
    judges === undefined
      ? null
      : printedDecisionJudgesForStorage(decisionId, judges);
  return printed === null
    ? { stored: null, incoming: null }
    : {
        stored: stored.map(({ role, nameAsPrinted }) => [role, nameAsPrinted]),
        incoming: printed.map(({ role, nameAsPrinted }) => [
          role,
          nameAsPrinted,
        ]),
      };
};

export type StoredContentComparison = {
  /** Over everything the parser stores of a decision, both sides alike. */
  storedHash: string;
  incomingHash: string;
  identifiersDiffer: boolean;
  judgesDiffer: boolean;
};

/** The satellites a record states, which say what of the stored ones it answers for. */
export type StatedSatellites = Pick<
  BulkRecordWrites,
  "identifierRows" | "judges"
>;

type StoredContent = Readonly<Record<StatedColumn, unknown>> & {
  contentHash: string | null;
  extractionWarnings: unknown;
};

const contentHashOf = (parts: {
  contentHash: string | null;
  row: Record<string, unknown>;
  extractionWarnings: unknown;
  identifiers: readonly string[];
  judges: unknown;
}) => sha256Hex(new TextEncoder().encode(canonical(parts)));

const comparedSatellites = (
  decisionId: SafeId<"caseLawDecision">,
  satellites: StoredSatellites,
  { identifierRows, judges }: StatedSatellites,
) => ({
  identifiers: {
    stored: identifierKeys(
      observedIdentifiers(satellites.identifiers, identifierRows),
    ),
    incoming: identifierKeys(identifierRows),
  },
  judges: comparedJudges(decisionId, judges, satellites.judges),
});

/**
 * The canonical hash of what a row stores, as far as a record that states
 * these satellites answers for it: the record's own hash once it is written.
 */
export const hashStoredContent = ({
  decisionId,
  stored,
  satellites,
  writes,
}: {
  decisionId: SafeId<"caseLawDecision">;
  stored: StoredContent;
  satellites: StoredSatellites;
  writes: StatedSatellites;
}): string => {
  const { identifiers, judges } = comparedSatellites(
    decisionId,
    satellites,
    writes,
  );
  return contentHashOf({
    contentHash: stored.contentHash,
    row: statedRow(stored),
    extractionWarnings: stored.extractionWarnings,
    identifiers: identifiers.stored,
    judges: judges.stored,
  });
};

/**
 * Compare a stored decision with its record by one canonical content hash:
 * the document (its own hash over text, sections and AST), every stated
 * column with the metadata but its snapshot, the extraction warnings, the
 * identifiers the observation answers for and the judges it states. Equal
 * hashes mean a replacement would store what is already there, at most under
 * a later snapshot's date.
 */
export const compareStoredContent = ({
  decisionId,
  stored,
  satellites,
  record,
  writes,
  contentHash,
}: {
  decisionId: SafeId<"caseLawDecision">;
  stored: StoredContent;
  satellites: StoredSatellites;
  record: BulkDecisionRecord;
  writes: BulkRecordWrites;
  /** The record's document, as its pack stores it. */
  contentHash: string;
}): StoredContentComparison => {
  const { identifiers, judges } = comparedSatellites(
    decisionId,
    satellites,
    writes,
  );
  return {
    storedHash: hashStoredContent({ decisionId, stored, satellites, writes }),
    incomingHash: contentHashOf({
      contentHash,
      row: statedRow(record.row),
      extractionWarnings: storedExtractionWarnings(writes),
      identifiers: identifiers.incoming,
      judges: judges.incoming,
    }),
    identifiersDiffer:
      canonical(identifiers.stored) !== canonical(identifiers.incoming),
    judgesDiffer: canonical(judges.stored) !== canonical(judges.incoming),
  };
};

/** The warnings a decision's row holds: a record that names none stores none. */
const storedExtractionWarnings = ({
  extractionWarnings = [],
}: Pick<BulkRecordWrites, "extractionWarnings">) => extractionWarnings;

/** The identifiers and judges of stored decisions, in two statements. */
export const readStoredSatellitesTx = async (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  grant: ChunkGrant,
): Promise<(decisionId: SafeId<"caseLawDecision">) => StoredSatellites> => {
  grant.assertCovers(decisionIds.length);
  if (decisionIds.length === 0) {
    return () => ({ identifiers: [], judges: [] });
  }
  const identifiers = Map.groupBy(
    await tx
      .select({
        decisionId: caseLawDecisionIdentifiers.decisionId,
        type: caseLawDecisionIdentifiers.type,
        value: caseLawDecisionIdentifiers.value,
        normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
        declaredAt: caseLawDecisionIdentifiers.declaredAt,
        independentClaims: caseLawDecisionIdentifiers.independentClaims,
      })
      .from(caseLawDecisionIdentifiers)
      .where(inArray(caseLawDecisionIdentifiers.decisionId, [...decisionIds])),
    ({ decisionId }) => decisionId,
  );
  const judges = Map.groupBy(
    await tx
      .select({
        decisionId: caseLawDecisionJudges.decisionId,
        role: caseLawDecisionJudges.role,
        nameAsPrinted: caseLawDecisionJudges.nameAsPrinted,
        position: caseLawDecisionJudges.position,
      })
      .from(caseLawDecisionJudges)
      .where(inArray(caseLawDecisionJudges.decisionId, [...decisionIds])),
    ({ decisionId }) => decisionId,
  );
  return (decisionId) => ({
    identifiers: [...(identifiers.get(decisionId)?.values() ?? NONE)],
    judges: [...(judges.get(decisionId)?.values() ?? NONE)].toSorted(
      (left, right) =>
        compareCodeUnit(left.role, right.role) ||
        left.position - right.position,
    ),
  });
};
