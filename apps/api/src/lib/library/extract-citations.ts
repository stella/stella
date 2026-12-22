import { Result } from "better-result";

import { caseNumberMatchKey } from "@stll/api-contract/case-number-match-key";
import {
  LIBRARY_ANCHOR_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
} from "@stll/api-contract/library";
import type {
  LibraryActContextBasis,
  LibraryCitationEvidence,
  LibraryCitationRelation,
  LibraryCitationResolutionStatus,
  LibraryCitationTargetKind,
  LibraryTemporalBasis,
  LibraryWorkKind,
} from "@stll/api-contract/library";
import { pushEach } from "@stll/collections";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  EU_ACT_ALIASES,
  EU_PRIMARY_WORKS,
  type EuActIdentity,
  euProvisionAnchor,
  locateEuProvisionCitations,
  parseEuProvisionReference,
  parseEuWorkIdentifier,
} from "@stll/legal-atlas/eu-provision-citations";
import { locateGazetteCitations } from "@stll/legal-atlas/provision-citation-grammars";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
} from "@stll/legal-atlas/provision-citation-profiles";
import { resolveProvisionCitation } from "@stll/legal-atlas/provision-citation-resolve";
import { todayFor } from "@stll/time";

import type { LibraryShardNote } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

export const LIBRARY_CITATION_EXTRACTOR_VERSION = 3;

export type LibraryCitationSectionInput = {
  id: SafeId<"librarySection">;
  sectionIndex: number;
  slug: string;
  title: string;
  blocks: readonly Block[];
  notes: readonly LibraryShardNote[];
  scopeActEli: string | null;
};

export type ExtractedLibraryCitationOccurrence = {
  sectionId: SafeId<"librarySection">;
  blockAnchorId: string;
  noteId: string | null;
  startOffset: number;
  endOffset: number;
  rawText: string;
  relation: LibraryCitationRelation;
  evidence: LibraryCitationEvidence;
  resolutionStatus: LibraryCitationResolutionStatus;
  targetKind: LibraryCitationTargetKind;
  targetJurisdiction: string | null;
  targetEli: string | null;
  targetProvisionAnchor: string | null;
  targetDecisionId: string | null;
  targetReferenceLabel: string | null;
  actContextBasis: LibraryActContextBasis;
  temporalBasis: LibraryTemporalBasis;
};

type DecisionIdResolver = (
  normalizedKeys: readonly string[],
) =>
  | Result<ReadonlyMap<string, string>, unknown>
  | Promise<Result<ReadonlyMap<string, string>, unknown>>;

export type LibraryCaseLawCitationExtractor = {
  extractCitations: (
    sections: { index: number; text: string }[],
    options?: { language?: string },
  ) => readonly {
    citationText: string;
    identifierType: DecisionIdentifierType;
    identifierValue: string;
  }[];
  normalizeDecisionIdentifierValueIn: (
    jurisdiction: string | undefined,
    type: DecisionIdentifierType,
    value: string,
  ) => string;
};

type ExtractLibraryRevisionCitationsOptions = {
  sections: readonly LibraryCitationSectionInput[];
  workKind: LibraryWorkKind;
  workPrimaryActEli: string | null;
  editionPrimaryActEliOverride: string | null;
  jurisdiction: string | null;
  language: string | null;
  editorialCutoffDate: string | null;
  resolveDecisionIds?: DecisionIdResolver;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
};

const MAX_RAW_TEXT_LENGTH = 512;
const EXPLICIT_PROVISION_LOOKBACK = 120;
// Matches standalone Central European statutory provision references (§ 1729 odst. 1 písm. a), čl. 11 odst. 2).
const IMPLICIT_PROVISION_REGEX =
  /(?:§|čl\.)\s*\d+[a-z]?(?:\s+odst\.\s*\d+[a-z]?)?(?:\s+písm\.\s*[a-z]\))?(?:\s+bod(?:u|em)?\s*\d+)?/giu;

const trimBounded = (value: string, maxLength: number): string =>
  value.length <= maxLength ? value : value.slice(0, maxLength);

/**
 * Normalizes a statutory ELI (full URL, leading-slash path, or bare `eli/...`)
 * into a canonical host-independent path (`eli/cz/sb/2012/89`) so writes and
 * reverse lookups always match regardless of publisher host or leading slash.
 */
export const normalizeLibraryEli = (raw: string): string => {
  const trimmed = raw.trim();
  const withoutOrigin = trimmed.replace(/^https?:\/\/[^/]+/iu, "");
  return withoutOrigin.replace(/^\/+/u, "");
};

const admittedProfileFor = (
  jurisdiction: string | null,
): AdmittedProfile | null => {
  const normalized = jurisdiction?.trim().toUpperCase();
  if (normalized === "CZE" || normalized === "CZ") {
    return ADMITTED_PROVISION_PROFILES.CZE;
  }
  if (normalized === "SVK" || normalized === "SK") {
    return ADMITTED_PROVISION_PROFILES.SVK;
  }
  return null;
};

const syntheticActSuffixFromEli = (
  eli: string,
): { jurisdiction: "CZE" | "SVK"; suffix: string } | null => {
  const normalized = normalizeLibraryEli(eli);
  const czMatch = /^eli\/cz\/sb\/(\d{4})\/(\d+)$/u.exec(normalized);
  if (czMatch) {
    const [, year, num] = czMatch;
    if (year !== undefined && num !== undefined) {
      return { jurisdiction: "CZE", suffix: `zák. č. ${num}/${year} Sb.` };
    }
  }
  const skMatch = /^eli\/sk\/zb\/(\d{4})\/(\d+)$/u.exec(eli);
  if (skMatch) {
    const [, year, num] = skMatch;
    if (year !== undefined && num !== undefined) {
      return { jurisdiction: "SVK", suffix: `zák. č. ${num}/${year} Zb.` };
    }
  }
  return null;
};

const rangesOverlap = (
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean => aStart < bEnd && bStart < aEnd;

const emptyDecisionIdResolver: DecisionIdResolver = () => Result.ok(new Map());

const actContextBasisFor = (
  sectionScopeActEli: string | null,
  editionPrimaryActEli: string | null,
): LibraryActContextBasis => {
  if (sectionScopeActEli !== null) {
    return "section_scope";
  }
  if (editionPrimaryActEli !== null) {
    return "edition_primary_act";
  }
  return "none";
};

type PieceContext = {
  sectionId: SafeId<"librarySection">;
  blockAnchorId: string;
  noteId: string | null;
  evidence: LibraryCitationEvidence;
  text: string;
  scopeActEli: string | null;
  actContextBasis: LibraryActContextBasis;
};

const collectSectionPieces = (
  sections: readonly LibraryCitationSectionInput[],
  editionPrimaryActEli: string | null,
): PieceContext[] => {
  const pieces: PieceContext[] = [];
  for (const section of sections) {
    const scopeActEli = section.scopeActEli ?? editionPrimaryActEli;
    const actContextBasis = actContextBasisFor(
      section.scopeActEli,
      editionPrimaryActEli,
    );

    const collect = (block: Block, noteId: string | null) => {
      for (const piece of readerAnchorPiecesOf(block)) {
        if (piece.text.trim().length === 0) {
          continue;
        }
        let evidence: LibraryCitationEvidence = "prose";
        if (noteId !== null) {
          evidence = "footnote";
        } else if (block.type === "heading") {
          evidence = "heading";
        }
        pieces.push({
          sectionId: section.id,
          blockAnchorId: piece.anchorId,
          noteId,
          evidence,
          text: piece.text,
          scopeActEli,
          actContextBasis,
        });
      }
    };
    for (const block of section.blocks) {
      const note =
        block.type === "paragraph" || block.type === "table"
          ? block.note
          : undefined;
      collect(block, note?.noteId ?? null);
    }
    for (const note of section.notes) {
      for (const block of note.blocks) {
        collect(block, note.noteId);
      }
    }
  }
  return pieces;
};

// Only bind an unqualified heading when the work identity is known.
// Inferring CELEX numbers from arbitrary ELI paths loses instrument qualifiers.
const scopedEuWork = (scope: string): EuActIdentity | null => {
  const eli = normalizeLibraryEli(scope);
  return (
    [...Object.values(EU_ACT_ALIASES), ...Object.values(EU_PRIMARY_WORKS)].find(
      (work) => normalizeLibraryEli(work.eli) === eli,
    ) ?? parseEuWorkIdentifier(scope)
  );
};

const extractStatuteOccurrencesFromPiece = ({
  piece,
  citedOn,
  temporalBasis,
  workKind,
  fallbackJurisdiction,
}: {
  piece: PieceContext;
  citedOn: string;
  temporalBasis: LibraryTemporalBasis;
  workKind: LibraryWorkKind;
  fallbackJurisdiction: string | null;
}): ExtractedLibraryCitationOccurrence[] => {
  const results: ExtractedLibraryCitationOccurrence[] = [];
  const explicitSpans: { start: number; end: number }[] = [];

  const addProvision = ({
    start,
    end,
    jurisdiction,
    eli,
    anchor,
    label,
    basis,
  }: {
    start: number;
    end: number;
    jurisdiction: string | null;
    eli: string;
    anchor: string | null;
    label?: string;
    basis: LibraryActContextBasis;
  }) => {
    const rawText = trimBounded(
      piece.text.slice(start, end).trim(),
      MAX_RAW_TEXT_LENGTH,
    );
    results.push({
      sectionId: piece.sectionId,
      blockAnchorId: piece.blockAnchorId,
      noteId: piece.noteId,
      startOffset: start,
      endOffset: end,
      rawText,
      relation:
        piece.evidence === "heading" && workKind === "commentary"
          ? "comments_on"
          : "cites",
      evidence: piece.evidence,
      resolutionStatus: anchor === null ? "unresolved" : "resolved",
      targetKind: "statute_provision",
      targetJurisdiction:
        jurisdiction === null
          ? null
          : trimBounded(jurisdiction, LIBRARY_JURISDICTION_MAX_LENGTH),
      targetEli: trimBounded(normalizeLibraryEli(eli), LIBRARY_ELI_MAX_LENGTH),
      targetProvisionAnchor:
        anchor === null ? null : trimBounded(anchor, LIBRARY_ANCHOR_MAX_LENGTH),
      targetDecisionId: null,
      targetReferenceLabel: label ?? rawText,
      actContextBasis: basis,
      temporalBasis,
    });
  };

  const euReferences = locateEuProvisionCitations(piece.text, { citedOn });
  // A caption belongs in the outline, but only the provision label is a
  // citation. Require a delimiter so ordinary prose cannot supply the scope.
  const headingLabel =
    piece.evidence === "heading"
      ? piece.text
          .trim()
          .split(/(?<=[\p{Nd})])[.:]\s+|(?<=\s)[-–\u2014](?=\s)/u, 1)
          .at(0)
          ?.trimEnd()
      : undefined;
  const headingStart = headingLabel ? piece.text.indexOf(headingLabel) : 0;
  const scopedHeading =
    headingLabel &&
    workKind === "commentary" &&
    piece.scopeActEli !== null &&
    euReferences.length === 0
      ? parseEuProvisionReference(headingLabel)
      : null;
  const scopedAct =
    scopedHeading && piece.scopeActEli ? scopedEuWork(piece.scopeActEli) : null;
  const euMatches =
    scopedHeading && scopedAct && headingLabel
      ? [
          {
            start: headingStart,
            end: headingStart + headingLabel.length,
            act: scopedAct,
            reference: scopedHeading,
          },
        ]
      : euReferences;
  for (const { start, end, act, reference } of euMatches) {
    explicitSpans.push({ start, end });
    addProvision({
      start,
      end,
      jurisdiction: "EU",
      eli: act.eli,
      anchor: euProvisionAnchor(reference),
      label: act.celex,
      basis: scopedAct ? piece.actContextBasis : "explicit",
    });
  }

  // 1. Explicit gazette citations (e.g. "§ 1729 odst. 1 zák. č. 89/2012 Sb.")
  const gazetteMatches = locateGazetteCitations(piece.text);
  for (const match of gazetteMatches) {
    const windowStart = Math.max(0, match.start - EXPLICIT_PROVISION_LOOKBACK);
    const windowText = piece.text.slice(windowStart, match.end);
    const profile = admittedProfileFor(match.jurisdiction);
    let anchor: string | null = null;
    let spanStart = match.start;

    if (profile !== null) {
      const resolved = resolveProvisionCitation({
        text: windowText,
        profile,
        citedOn,
        context: "prose",
      });
      if (resolved.status === "resolved") {
        anchor = resolved.anchor;
        const symbolIdx = windowText.lastIndexOf("§");
        const artIdx = windowText.toLowerCase().lastIndexOf("čl.");
        const localStart = Math.max(symbolIdx, artIdx);
        if (localStart >= 0) {
          spanStart = windowStart + localStart;
        }
      }
    }

    explicitSpans.push({ start: spanStart, end: match.end });
    addProvision({
      start: spanStart,
      end: match.end,
      jurisdiction: match.jurisdiction,
      eli: match.eli,
      anchor,
      basis: "explicit",
    });
  }

  // 2. Implicit provision citations resolved against section/edition primaryActEli
  if (piece.scopeActEli !== null) {
    const synthetic = syntheticActSuffixFromEli(piece.scopeActEli);
    const jurisdiction = synthetic?.jurisdiction ?? fallbackJurisdiction;
    const profile = admittedProfileFor(jurisdiction);
    if (synthetic !== null && profile !== null) {
      for (const match of piece.text.matchAll(IMPLICIT_PROVISION_REGEX)) {
        const matchStart = match.index;
        const matchText = match[0];
        const matchEnd = matchStart + matchText.length;
        if (
          explicitSpans.some((span) =>
            rangesOverlap(matchStart, matchEnd, span.start, span.end),
          )
        ) {
          continue;
        }
        const resolved = resolveProvisionCitation({
          text: `${matchText} ${synthetic.suffix}`,
          profile,
          citedOn,
          context: "prose",
        });
        if (resolved.status !== "resolved") {
          continue;
        }
        addProvision({
          start: matchStart,
          end: matchEnd,
          jurisdiction,
          eli: piece.scopeActEli,
          anchor: resolved.anchor,
          basis: piece.actContextBasis,
        });
      }
    }
  }

  return results;
};

type PendingCaseLawOccurrence = {
  piece: PieceContext;
  startOffset: number;
  endOffset: number;
  rawText: string;
  normalizedKey: string;
  citationKey: string;
};

const extractCaseLawPendingFromPiece = ({
  piece,
  language,
  jurisdiction,
  caseLawExtractor,
}: {
  piece: PieceContext;
  language: string;
  jurisdiction: string | null;
  caseLawExtractor: LibraryCaseLawCitationExtractor;
}): PendingCaseLawOccurrence[] => {
  const extracted = caseLawExtractor.extractCitations(
    [{ index: 0, text: piece.text }],
    {
      language,
    },
  );
  const pending: PendingCaseLawOccurrence[] = [];
  const seenOffsets = new Set<string>();

  for (const citation of extracted) {
    const printed = citation.citationText;
    if (printed.length === 0) {
      continue;
    }
    let searchFrom = 0;
    while (searchFrom < piece.text.length) {
      const idx = piece.text.indexOf(printed, searchFrom);
      if (idx === -1) {
        break;
      }
      const end = idx + printed.length;
      const offsetKey = `${idx}:${end}`;
      if (!seenOffsets.has(offsetKey)) {
        seenOffsets.add(offsetKey);
        const normalizedKey =
          caseLawExtractor.normalizeDecisionIdentifierValueIn(
            jurisdiction ?? undefined,
            citation.identifierType,
            citation.identifierValue,
          );
        pending.push({
          piece,
          startOffset: idx,
          endOffset: end,
          rawText: trimBounded(printed, MAX_RAW_TEXT_LENGTH),
          normalizedKey,
          citationKey: citation.identifierValue,
        });
      }
      searchFrom = end;
    }
  }
  return pending;
};

/**
 * Extracts occurrence-level statutory provision and court-decision citations
 * from every section block and note in a library revision, without cross-section
 * deduplication.
 */
export const extractLibraryRevisionCitations = async ({
  sections,
  workKind,
  workPrimaryActEli,
  editionPrimaryActEliOverride,
  jurisdiction,
  language,
  editorialCutoffDate,
  resolveDecisionIds = emptyDecisionIdResolver,
  caseLawExtractor,
}: ExtractLibraryRevisionCitationsOptions): Promise<
  Result<ExtractedLibraryCitationOccurrence[], unknown>
> => {
  const editionPrimaryActEli =
    editionPrimaryActEliOverride ?? workPrimaryActEli;
  const citedOn = editorialCutoffDate ?? todayFor("Europe/Prague").toString();
  const temporalBasis: LibraryTemporalBasis =
    editorialCutoffDate !== null ? "editorial_cutoff" : "unknown";
  const effectiveLanguage = language ?? "cs";

  const pieces = collectSectionPieces(sections, editionPrimaryActEli);
  const occurrences: ExtractedLibraryCitationOccurrence[] = [];
  const pendingCaseLaw: PendingCaseLawOccurrence[] = [];

  for (const piece of pieces) {
    const statuteHits = extractStatuteOccurrencesFromPiece({
      piece,
      citedOn,
      temporalBasis,
      workKind,
      fallbackJurisdiction: jurisdiction,
    });
    pushEach(occurrences, statuteHits);

    if (caseLawExtractor !== undefined) {
      const caseHits = extractCaseLawPendingFromPiece({
        piece,
        language: effectiveLanguage,
        jurisdiction,
        caseLawExtractor,
      });
      pushEach(pendingCaseLaw, caseHits);
    }
  }

  const resolvedDecisions = await resolveDecisionIds(
    pendingCaseLaw.map((item) => item.normalizedKey),
  );
  if (Result.isError(resolvedDecisions)) {
    return resolvedDecisions;
  }
  const decisionIdByKey = resolvedDecisions.value;

  for (const item of pendingCaseLaw) {
    const resolvedDecisionId =
      decisionIdByKey.get(caseNumberMatchKey(item.normalizedKey)) ??
      decisionIdByKey.get(item.normalizedKey) ??
      null;
    occurrences.push({
      sectionId: item.piece.sectionId,
      blockAnchorId: item.piece.blockAnchorId,
      noteId: item.piece.noteId,
      startOffset: item.startOffset,
      endOffset: item.endOffset,
      rawText: item.rawText,
      relation: "cites",
      evidence: item.piece.evidence,
      resolutionStatus: resolvedDecisionId !== null ? "resolved" : "unresolved",
      targetKind: "case_law_decision",
      targetJurisdiction:
        jurisdiction !== null
          ? trimBounded(jurisdiction, LIBRARY_JURISDICTION_MAX_LENGTH)
          : null,
      targetEli: null,
      targetProvisionAnchor: null,
      targetDecisionId: resolvedDecisionId,
      targetReferenceLabel: trimBounded(
        item.citationKey || item.rawText,
        MAX_RAW_TEXT_LENGTH,
      ),
      actContextBasis: "none",
      temporalBasis: "unknown",
    });
  }

  return Result.ok(occurrences);
};
