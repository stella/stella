import { panic, Result } from "better-result";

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
import { statuteGazetteAbbreviation } from "@stll/api-contract/statute-gazette";
import { pushEach } from "@stll/collections";
import { mapWithConcurrency } from "@stll/concurrency";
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
import type { AdmittedProvisionJurisdiction } from "@stll/legal-atlas/provision-citation-profile";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
} from "@stll/legal-atlas/provision-citation-profiles";
import { resolveProvisionCitation } from "@stll/legal-atlas/provision-citation-resolve";
import { todayFor } from "@stll/time";

import type { LibraryShardNote } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";

import {
  actUnitOf,
  readProvisionActContexts,
  type ScopeWork,
} from "./provision-act-context";

export const LIBRARY_CITATION_EXTRACTOR_VERSION = 4;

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

/** What the public corpus can say of the provisions an act has. */
export type ActProvisions =
  | { type: "provisions"; anchors: ReadonlySet<string> }
  /** The corpus does not hold the act's provisions, so none can be confirmed. */
  | { type: "not_held" };

export type ActProvisionsReader = (act: {
  /** The address the corpus stores the act under. */
  eli: string;
  jurisdiction: AdmittedProvisionJurisdiction;
  citedOn: string;
}) => Promise<Result<ActProvisions, unknown>>;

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
  readActProvisions?: ActProvisionsReader;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
};

const MAX_RAW_TEXT_LENGTH = 512;
const EXPLICIT_PROVISION_LOOKBACK = 120;
/** Whole acts are read and parsed, so few are held at once. */
const ACT_READ_CONCURRENCY = 3;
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

const admittedJurisdictionOf = (
  jurisdiction: string | null,
): AdmittedProvisionJurisdiction | null => {
  const normalized = jurisdiction?.trim().toUpperCase();
  if (normalized === "CZE" || normalized === "CZ") {
    return "CZE";
  }
  if (normalized === "SVK" || normalized === "SK") {
    return "SVK";
  }
  return null;
};

/** Whose way of citing a book without a national act of its own is read in. */
const citingJurisdictionOf = (
  jurisdiction: string | null,
  language: string,
): AdmittedProvisionJurisdiction | null => {
  const own = admittedJurisdictionOf(jurisdiction);
  if (own !== null) {
    return own;
  }
  switch (language.toLowerCase().split("-").at(0)) {
    case "cs":
      return "CZE";
    case "sk":
      return "SVK";
    default:
      return null;
  }
};

type NationalAct = {
  jurisdiction: AdmittedProvisionJurisdiction;
  /** How a citation prints the act (`zák. č. 1/2000 Sb.`). */
  suffix: string;
  /** The address the corpus stores the act under. */
  corpusEli: string;
  work: ScopeWork;
};

/** The national act an ELI names, or null for one no admitted profile reads. */
const nationalActFromEli = (eli: string): NationalAct | null => {
  const { country, collection, year, number } =
    /^eli\/(?<country>cz|sk)\/(?<collection>[a-z]+)\/(?<year>\d{4})\/(?<number>\d+)$/u.exec(
      normalizeLibraryEli(eli),
    )?.groups ?? {};
  if (collection === undefined) {
    return null;
  }
  const work = { number: Number(number), year: Number(year) };
  // Works stored before the Slovak segment was settled carry `zb`.
  const abbreviation = statuteGazetteAbbreviation(
    collection === "zb" ? "zz" : collection,
    work.year,
  );
  if (abbreviation === null) {
    return null;
  }
  const suffix = `zák. č. ${String(work.number)}/${String(work.year)} ${abbreviation}`;
  const corpusEli = locateGazetteCitations(suffix).at(0)?.eli;
  return corpusEli === undefined
    ? null
    : {
        jurisdiction: country === "cz" ? "CZE" : "SVK",
        suffix,
        corpusEli,
        work,
      };
};

const rangesOverlap = (
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean => aStart < bEnd && bStart < aEnd;

const emptyDecisionIdResolver: DecisionIdResolver = () => Result.ok(new Map());

const noActProvisions: ActProvisionsReader = async () =>
  await Promise.resolve(Result.ok({ type: "not_held" }));

/** What a statute citation points at, before the acts it names are read. */
type StatuteTarget =
  /** Another act than the book's, which nothing here identifies. */
  | { type: "unknown_act" }
  | { type: "act_alone"; jurisdiction: string; eli: string }
  | { type: "eu_provision"; eli: string; anchor: string }
  | {
      type: "national_provision";
      jurisdiction: AdmittedProvisionJurisdiction;
      /** The address the corpus stores the act under. */
      corpusEli: string;
      eli: string;
      anchor: string;
    };

type StatuteTargetFields = Pick<
  ExtractedLibraryCitationOccurrence,
  | "actContextBasis"
  | "resolutionStatus"
  | "targetEli"
  | "targetJurisdiction"
  | "targetProvisionAnchor"
>;

type PendingStatuteOccurrence = {
  occurrence: Omit<
    ExtractedLibraryCitationOccurrence,
    keyof StatuteTargetFields
  >;
  target: StatuteTarget;
  /** How the act was told. */
  basis: LibraryActContextBasis;
};

const UNKNOWN_ACT = {
  resolutionStatus: "unresolved",
  targetJurisdiction: null,
  targetEli: null,
  targetProvisionAnchor: null,
  actContextBasis: "none",
} as const satisfies StatuteTargetFields;

const boundedEli = (eli: string): string =>
  trimBounded(normalizeLibraryEli(eli), LIBRARY_ELI_MAX_LENGTH);

const boundedAnchor = (anchor: string): string =>
  trimBounded(anchor, LIBRARY_ANCHOR_MAX_LENGTH);

/**
 * The one place a statute citation becomes resolved. A national provision is
 * resolved only when the act's text that was read has that very provision; one
 * that cannot be confirmed keeps the target it means, for a later run.
 */
const statuteTargetFields = (
  { target, basis }: Pick<PendingStatuteOccurrence, "target" | "basis">,
  provisionsByAct: ReadonlyMap<string, ActProvisions>,
): StatuteTargetFields => {
  switch (target.type) {
    case "unknown_act":
      return UNKNOWN_ACT;
    case "act_alone":
      return {
        resolutionStatus: "unresolved",
        targetJurisdiction: trimBounded(
          target.jurisdiction,
          LIBRARY_JURISDICTION_MAX_LENGTH,
        ),
        targetEli: boundedEli(target.eli),
        targetProvisionAnchor: null,
        actContextBasis: basis,
      };
    case "eu_provision":
      return {
        resolutionStatus: "resolved",
        targetJurisdiction: "EU",
        targetEli: boundedEli(target.eli),
        targetProvisionAnchor: boundedAnchor(target.anchor),
        actContextBasis: basis,
      };
    case "national_provision": {
      const { jurisdiction, corpusEli, eli, anchor } = target;
      const provisions = provisionsByAct.get(corpusEli);
      if (provisions === undefined) {
        return panic("A cited act was not read");
      }
      const isHeld = provisions.type === "provisions";
      // Nothing names the act: a section the book's act does not have is
      // some other act's.
      if (
        isHeld &&
        basis !== "explicit" &&
        !provisionAnchorLineage({ jurisdiction, anchor }).some((held) =>
          provisions.anchors.has(held),
        )
      ) {
        return UNKNOWN_ACT;
      }
      return {
        resolutionStatus:
          isHeld && provisions.anchors.has(anchor) ? "resolved" : "unresolved",
        targetJurisdiction: jurisdiction,
        targetEli: boundedEli(eli),
        targetProvisionAnchor: boundedAnchor(anchor),
        actContextBasis: basis,
      };
    }
    default:
      target satisfies never;
      return panic("Unhandled statute target");
  }
};

/** Every act a provision is cited from, read once. */
const readCitedActs = async (
  pending: readonly PendingStatuteOccurrence[],
  readActProvisions: ActProvisionsReader,
  citedOn: string,
): Promise<Result<ReadonlyMap<string, ActProvisions>, unknown>> => {
  const jurisdictionByAct = new Map<string, AdmittedProvisionJurisdiction>();
  for (const { target } of pending) {
    if (target.type === "national_provision") {
      jurisdictionByAct.set(target.corpusEli, target.jurisdiction);
    }
  }
  const reads = await mapWithConcurrency({
    items: [...jurisdictionByAct],
    limit: ACT_READ_CONCURRENCY,
    operation: async ([eli, jurisdiction]) => ({
      eli,
      read: await readActProvisions({ eli, jurisdiction, citedOn }),
    }),
  });
  const provisionsByAct = new Map<string, ActProvisions>();
  for (const { eli, read } of reads) {
    if (Result.isError(read)) {
      return read;
    }
    provisionsByAct.set(eli, read.value);
  }
  return Result.ok(provisionsByAct);
};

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

type ProvisionActReference = ReturnType<
  typeof readProvisionActContexts
>[number];

type GazetteTargetOptions = {
  match: ReturnType<typeof locateGazetteCitations>[number];
  text: string;
  citedOn: string;
  contextsIn: (profile: AdmittedProfile) => readonly ProvisionActReference[];
};

/** The provision a gazette number is cited for, and where the citation starts. */
const gazetteTargetOf = ({
  match,
  text,
  citedOn,
  contextsIn,
}: GazetteTargetOptions): { target: StatuteTarget; start: number } => {
  const actAlone = {
    target: {
      type: "act_alone" as const,
      jurisdiction: match.jurisdiction,
      eli: match.eli,
    },
    start: match.start,
  };
  const jurisdiction = admittedJurisdictionOf(match.jurisdiction);
  if (jurisdiction === null) {
    return actAlone;
  }
  const profile = ADMITTED_PROVISION_PROFILES[jurisdiction];
  const windowStart = Math.max(0, match.start - EXPLICIT_PROVISION_LOOKBACK);
  const windowText = text.slice(windowStart, match.end);
  const resolved = resolveProvisionCitation({
    text: windowText,
    profile,
    citedOn,
    context: "prose",
  });
  if (resolved.status !== "resolved") {
    return actAlone;
  }
  const localStart = Math.max(
    windowText.lastIndexOf("§"),
    windowText.toLowerCase().lastIndexOf("čl."),
  );
  const reference = contextsIn(profile).find(
    ({ start }) => start === windowStart + localStart,
  );
  // A number in a later sentence, or one that only says which act amended the
  // reference's own (`ve znění zákona č. …`), is not the act the reference is
  // cited from.
  if (reference?.context.type === "unnamed") {
    return actAlone;
  }
  return {
    target: {
      type: "national_provision",
      jurisdiction,
      corpusEli: match.eli,
      eli: match.eli,
      anchor: resolved.anchor,
    },
    start: localStart >= 0 ? windowStart + localStart : match.start,
  };
};

type OwnTargetOptions = {
  reference: Pick<ProvisionActReference, "text" | "unit" | "context">;
  act: NationalAct;
  /** The address the book states its act under. */
  eli: string;
  citedOn: string;
};

/** The provision of the book's act a reference means, if it means one. */
const ownTargetOf = ({
  reference: { text, unit, context },
  act: { jurisdiction, suffix, corpusEli, work },
  eli,
  citedOn,
}: OwnTargetOptions): StatuteTarget => {
  const profile = ADMITTED_PROVISION_PROFILES[jurisdiction];
  const actUnit = actUnitOf(work, profile);
  if (context.type === "other_act" || (actUnit !== null && actUnit !== unit)) {
    return { type: "unknown_act" };
  }
  const resolved = resolveProvisionCitation({
    text: `${text} ${suffix}`,
    profile,
    citedOn,
    context: "prose",
  });
  return resolved.status === "resolved"
    ? {
        type: "national_provision",
        jurisdiction,
        corpusEli,
        eli,
        anchor: resolved.anchor,
      }
    : { type: "unknown_act" };
};

const extractStatuteOccurrencesFromPiece = ({
  piece,
  citedOn,
  temporalBasis,
  workKind,
  citingJurisdiction,
}: {
  piece: PieceContext;
  citedOn: string;
  temporalBasis: LibraryTemporalBasis;
  workKind: LibraryWorkKind;
  /** Whose references are read where the book has no national act. */
  citingJurisdiction: AdmittedProvisionJurisdiction | null;
}): PendingStatuteOccurrence[] => {
  const results: PendingStatuteOccurrence[] = [];
  const explicitSpans: { start: number; end: number }[] = [];

  const addProvision = ({
    start,
    end,
    target,
    label,
    basis,
  }: {
    start: number;
    end: number;
    target: StatuteTarget;
    label?: string;
    basis: LibraryActContextBasis;
  }) => {
    const rawText = trimBounded(
      piece.text.slice(start, end).trim(),
      MAX_RAW_TEXT_LENGTH,
    );
    results.push({
      occurrence: {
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
        targetKind: "statute_provision",
        targetDecisionId: null,
        targetReferenceLabel: label ?? rawText,
        temporalBasis,
      },
      target,
      basis,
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
      target: {
        type: "eu_provision",
        eli: act.eli,
        anchor: euProvisionAnchor(reference),
      },
      label: act.celex,
      basis: scopedAct ? piece.actContextBasis : "explicit",
    });
  }

  // 1. Explicit gazette citations (e.g. "§ 1729 odst. 1 zák. č. 89/2012 Sb.")
  const scopeAct =
    piece.scopeActEli === null ? null : nationalActFromEli(piece.scopeActEli);
  const contextsByProfile = new Map<
    AdmittedProfile,
    ReturnType<typeof readProvisionActContexts>
  >();
  const contextsIn = (profile: AdmittedProfile) => {
    const known = contextsByProfile.get(profile);
    if (known !== undefined) {
      return known;
    }
    const contexts = readProvisionActContexts({
      text: piece.text,
      evidence: piece.evidence,
      profile,
      scope: scopeAct?.work ?? null,
      citedOn,
    });
    contextsByProfile.set(profile, contexts);
    return contexts;
  };
  const gazetteMatches = locateGazetteCitations(piece.text);
  for (const match of gazetteMatches) {
    const { target, start: spanStart } = gazetteTargetOf({
      match,
      text: piece.text,
      citedOn,
      contextsIn,
    });

    explicitSpans.push({ start: spanStart, end: match.end });
    addProvision({
      start: spanStart,
      end: match.end,
      target,
      basis: "explicit",
    });
  }

  // 2. References that print no gazette number: the book's act where nothing
  // beside them names another. Every other one is kept, unresolved: a link to
  // the wrong act is worse than none.
  const jurisdiction = scopeAct?.jurisdiction ?? citingJurisdiction;
  if (jurisdiction === null) {
    return results;
  }
  for (const reference of contextsIn(
    ADMITTED_PROVISION_PROFILES[jurisdiction],
  )) {
    const { start, end, text, context } = reference;
    if (
      explicitSpans.some((span) =>
        rangesOverlap(start, end, span.start, span.end),
      )
    ) {
      continue;
    }
    const target: StatuteTarget =
      piece.scopeActEli === null || scopeAct === null
        ? { type: "unknown_act" }
        : ownTargetOf({
            reference,
            act: scopeAct,
            eli: piece.scopeActEli,
            citedOn,
          });
    addProvision({
      start,
      end,
      target,
      label: text,
      basis: context.type === "scope_act" ? "explicit" : piece.actContextBasis,
    });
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
  readActProvisions = noActProvisions,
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
  const citingJurisdiction = citingJurisdictionOf(
    jurisdiction,
    effectiveLanguage,
  );
  const pendingStatutes: PendingStatuteOccurrence[] = [];
  const pendingCaseLaw: PendingCaseLawOccurrence[] = [];

  for (const piece of pieces) {
    const statuteHits = extractStatuteOccurrencesFromPiece({
      piece,
      citedOn,
      temporalBasis,
      workKind,
      citingJurisdiction,
    });
    pushEach(pendingStatutes, statuteHits);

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

  const citedActs = await readCitedActs(
    pendingStatutes,
    readActProvisions,
    citedOn,
  );
  if (Result.isError(citedActs)) {
    return citedActs;
  }
  const occurrences: ExtractedLibraryCitationOccurrence[] = pendingStatutes.map(
    ({ occurrence, target, basis }) => ({
      ...occurrence,
      ...statuteTargetFields({ target, basis }, citedActs.value),
    }),
  );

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
