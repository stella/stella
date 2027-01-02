import { panic, Result } from "better-result";

import { caseNumberMatchKey } from "@stll/api-contract/case-number-match-key";
import {
  LIBRARY_ANCHOR_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_STATED_ADDRESS_MAX_LENGTH,
} from "@stll/api-contract/library";
import type {
  LibraryActContextBasis,
  LibraryCitationEvidence,
  LibraryCitationOrigin,
  LibraryCitationRelation,
  LibraryCitationResolutionStatus,
  LibraryCitationTargetKind,
  LibraryStoredResolutionReason,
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
import {
  locateGazetteCitations,
  locateNumberedProvisions,
} from "@stll/legal-atlas/provision-citation-grammars";
import type {
  LocatedListedProvision,
  LocatedNumberedProvisions,
} from "@stll/legal-atlas/provision-citation-grammars";
import type { AdmittedProvisionJurisdiction } from "@stll/legal-atlas/provision-citation-profile";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
} from "@stll/legal-atlas/provision-citation-profiles";
import { resolveProvisionCitation } from "@stll/legal-atlas/provision-citation-resolve";
import type { Temporal } from "@stll/time";

import type { LibraryShardNote } from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";

import {
  type NationalAct,
  nationalActFromEli,
  nationalActOf,
  normalizeLibraryEli,
} from "./act-address";
import {
  type ActProvisionsReader,
  type CitedActs,
  readCitedActs,
} from "./cited-acts";
import type { MarkdownTextSpan } from "./markdown-book";
import {
  actUnitOf,
  namesAmendingAct,
  readProvisionActContexts,
} from "./provision-act-context";
import type { SectionActScope, SectionStatements } from "./section-statements";
import {
  closingSourceOf,
  isSharedNameOpen,
  meansOlderWording,
  PASSAGE_PIECES,
  type PassagePiece,
} from "./shared-act-name";
import {
  actsOfStatedLinks,
  bookWordingOf,
  citationDay,
  type HeldLawReader,
  type LocatedStatedLink,
  locateStatedLinks,
  statedTargetFields,
  type WordedLink,
} from "./stated-citations";
import { type OffsetSpan, outsideSpans } from "./text-spans";

export const LIBRARY_CITATION_EXTRACTOR_VERSION = 9;

export type LibraryCitationSectionInput = {
  id: SafeId<"librarySection">;
  sectionIndex: number;
  slug: string;
  title: string;
  blocks: readonly Block[];
  notes: readonly LibraryShardNote[];
  stated: SectionStatements;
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
  origin: LibraryCitationOrigin;
  /** Why the target is not confirmed, where that is told. */
  resolutionReason: LibraryStoredResolutionReason | null;
  /** The address the author wrote, for a stated link. */
  statedAddress: string | null;
  /** The day whose wording of the act the citation was read against. */
  appliedOn: string | null;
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
  extractedAt: Temporal.Instant;
  resolveDecisionIds?: DecisionIdResolver;
  readActProvisions?: ActProvisionsReader;
  /** Reads what only the corpus can say of a stated address. */
  readHeldLaws?: HeldLawReader;
  /** The origins whose addresses are the reader's own. */
  readerOrigins?: ReadonlySet<string>;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
};

const MAX_RAW_TEXT_LENGTH = 512;
const EXPLICIT_PROVISION_LOOKBACK = 120;
const trimBounded = (value: string, maxLength: number): string =>
  value.length <= maxLength ? value : value.slice(0, maxLength);
const bounded = (value: string | null, maxLength: number): string | null =>
  value === null ? null : trimBounded(value, maxLength);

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
  const [primary = ""] = language.toLowerCase().split("-");
  switch (primary) {
    case "cs":
      return "CZE";
    case "sk":
      return "SVK";
    default:
      return null;
  }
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

const noHeldLaws: HeldLawReader = async () =>
  await Promise.resolve(Result.ok(new Map()));

/** What a statute citation points at, before the acts it names are read. */
type StatuteTarget =
  /** Another act than the book's, which nothing here identifies. */
  | { type: "unknown_act" }
  /** Named by a name an older act bore too, and which is meant is not told. */
  | { type: "shared_name" }
  | { type: "act_alone"; jurisdiction: string; eli: string }
  | { type: "eu_provision"; eli: string; anchor: string }
  | {
      type: "national_provision";
      jurisdiction: AdmittedProvisionJurisdiction;
      /** The address the corpus stores the act under. */
      corpusEli: string;
      anchor: string;
    };

type StatuteTargetFields = Pick<
  ExtractedLibraryCitationOccurrence,
  | "actContextBasis"
  | "resolutionReason"
  | "resolutionStatus"
  | "targetEli"
  | "targetJurisdiction"
  | "targetProvisionAnchor"
>;

const DETECTED = {
  origin: "detected",
  statedAddress: null,
} as const;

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
  resolutionReason: null,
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
  citedActs: CitedActs,
  citedOn: string,
): StatuteTargetFields => {
  switch (target.type) {
    case "unknown_act":
      return UNKNOWN_ACT;
    case "shared_name":
      return { ...UNKNOWN_ACT, resolutionReason: "act_name_shared" };
    case "act_alone":
      return {
        resolutionReason: null,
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
        resolutionReason: null,
        resolutionStatus: "resolved",
        targetJurisdiction: "EU",
        targetEli: boundedEli(target.eli),
        targetProvisionAnchor: boundedAnchor(target.anchor),
        actContextBasis: basis,
      };
    case "national_provision": {
      const { jurisdiction, corpusEli, anchor } = target;
      const provisions = citedActs.provisionsOf({ eli: corpusEli, citedOn });
      const isHeld = provisions.type === "provisions";
      // Nothing names the act: a section the book's act does not have is
      // some other act's.
      if (
        isHeld &&
        basis !== "explicit" &&
        !provisionAnchorLineage({ jurisdiction, anchor }).some((held) =>
          provisions.anchors.has(held),
        ) &&
        provisions.absenceOf(anchor) === "absent"
      ) {
        return UNKNOWN_ACT;
      }
      return {
        resolutionReason: null,
        resolutionStatus:
          isHeld && provisions.anchors.has(anchor) ? "resolved" : "unresolved",
        targetJurisdiction: jurisdiction,
        targetEli: boundedEli(corpusEli),
        targetProvisionAnchor: boundedAnchor(anchor),
        actContextBasis: basis,
      };
    }
    default:
      target satisfies never;
      return panic("Unhandled statute target");
  }
};

type ActInScope = Pick<PieceContext, "actContextBasis" | "scopeActEli">;

const NO_ACT = {
  scopeActEli: null,
  actContextBasis: "none",
} as const satisfies ActInScope;

const actInScope = (
  scope: SectionActScope,
  editionPrimaryActEli: string | null,
): ActInScope => {
  switch (scope.type) {
    case "act":
      return { scopeActEli: scope.eli, actContextBasis: "section_scope" };
    case "edition":
      return editionPrimaryActEli === null
        ? NO_ACT
        : {
            scopeActEli: editionPrimaryActEli,
            actContextBasis: "edition_primary_act",
          };
    case "none":
      return NO_ACT;
    default:
      scope satisfies never;
      return panic("Unhandled act scope");
  }
};

type PieceContext = {
  sectionId: SafeId<"librarySection">;
  blockAnchorId: string;
  noteId: string | null;
  evidence: LibraryCitationEvidence;
  text: string;
  scopeActEli: string | null;
  actContextBasis: LibraryActContextBasis;
  statedLinks: readonly WordedLink[];
  codeSpans: readonly MarkdownTextSpan[];
};

/** The pieces that may still belong to the passage a piece stands in. */
const passageAfter = (
  pieces: readonly PieceContext[],
  index: number,
): PassagePiece[] => {
  const piece = pieces[index] ?? panic("A piece is not among its own pieces");
  return pieces
    .slice(index + 1, index + 1 + PASSAGE_PIECES)
    .filter(
      ({ sectionId, noteId }) =>
        sectionId === piece.sectionId && noteId === piece.noteId,
    )
    .map(({ text, evidence }) => ({ text, isHeading: evidence === "heading" }));
};

type CollectPiecesOptions = {
  sections: readonly LibraryCitationSectionInput[];
  editionPrimaryActEli: string | null;
  editorialCutoffDate: string | null;
  extractedAt: Temporal.Instant;
};

const collectSectionPieces = ({
  sections,
  editionPrimaryActEli,
  editorialCutoffDate,
  extractedAt,
}: CollectPiecesOptions): PieceContext[] => {
  const pieces: PieceContext[] = [];
  for (const section of sections) {
    const { links, codeSpans, lawDay, actScope } = section.stated;
    const act = actInScope(actScope, editionPrimaryActEli);
    const bookWording = bookWordingOf({
      editorialCutoffDate,
      lawDay,
      now: extractedAt,
    });

    const linksByAnchor = Map.groupBy(
      links.map((link) => ({ link, bookWording })),
      ({ link }) => link.blockAnchorId,
    );
    const codeByAnchor = Map.groupBy(
      codeSpans,
      ({ blockAnchorId }) => blockAnchorId,
    );
    let placedLinks = 0;

    const collect = (block: Block, noteId: string | null) => {
      for (const piece of readerAnchorPiecesOf(block)) {
        if (piece.text.trim().length === 0) {
          continue;
        }
        const statedLinks = arrayOrEmpty(linksByAnchor.get(piece.anchorId));
        placedLinks += statedLinks.length;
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
          ...act,
          statedLinks,
          codeSpans: arrayOrEmpty(codeByAnchor.get(piece.anchorId)),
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
    if (placedLinks !== links.length) {
      return panic("A stated link does not stand in its section once");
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

type ReadReferences = {
  /** In reading order. */
  references: readonly ProvisionActReference[];
  /** The same by offset: every citation of a long text looks its own up. */
  byStart: ReadonlyMap<number, ProvisionActReference>;
};

type GazetteTargetOptions = {
  match: ReturnType<typeof locateGazetteCitations>[number];
  text: string;
  citedOn: string;
  contextsIn: (profile: AdmittedProfile) => ReadReferences;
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
  const localStart = Math.max(
    windowText.lastIndexOf("§"),
    windowText.toLowerCase().lastIndexOf("čl."),
  );
  const reference = contextsIn(profile).byStart.get(windowStart + localStart);
  // Another reference or act before this one leaves the window ambiguous. One
  // printed directly before the number is cited from it whatever precedes it.
  const isDirect = reference?.actNumberStart === match.start;
  const resolved = resolveProvisionCitation({
    text: isDirect ? windowText.slice(localStart) : windowText,
    profile,
    citedOn,
    context: "prose",
  });
  if (resolved.status !== "resolved") {
    return actAlone;
  }
  // A number in a later sentence, or one that only says which act amended the
  // reference's own (`ve znění zákona č. …`), is not the act the reference is
  // cited from.
  if (
    reference !== undefined &&
    (reference.context.type === "unnamed" ||
      namesAmendingAct(text.slice(reference.end, match.start), profile))
  ) {
    return actAlone;
  }
  return {
    target: {
      type: "national_provision",
      jurisdiction,
      corpusEli: match.eli,
      anchor: resolved.anchor,
    },
    start: localStart >= 0 ? windowStart + localStart : match.start,
  };
};

type ListedOccurrencesOptions = Pick<GazetteTargetOptions, "contextsIn"> & {
  list: LocatedNumberedProvisions;
};

/** The provisions a list gives its act, each where it is printed. */
const listedOccurrences = ({
  list: { act, provisions },
  contextsIn,
}: ListedOccurrencesOptions) => {
  const jurisdiction =
    admittedJurisdictionOf(act.jurisdiction) ??
    panic("A list was read in a jurisdiction without a profile");
  const { byStart } = contextsIn(ADMITTED_PROVISION_PROFILES[jurisdiction]);
  const labelOf = ({ start, end }: LocatedListedProvision) => {
    const reference = byStart.get(start);
    return reference?.end === end ? reference.text : undefined;
  };
  const [first] = provisions;
  // An act named before the list may be the one its items belong to; only the
  // provision printed at the number is certain then.
  const isGoverned =
    first !== undefined && byStart.get(first.start)?.followsAct === true;
  const last = provisions.at(-1);
  return provisions
    .filter((provision) => !isGoverned || provision === last)
    .map((provision) => {
      const { start, anchor } = provision;
      const target = {
        type: "national_provision",
        jurisdiction,
        corpusEli: act.eli,
        anchor,
      } as const satisfies StatuteTarget;
      const label = labelOf(provision);
      return provision === last || label === undefined
        ? { start, end: provision === last ? act.end : provision.end, target }
        : { start, end: provision.end, target, label };
    });
};

type OwnTargetOptions = {
  reference: ProvisionActReference;
  piece: PieceContext;
  /** What follows the piece in its section or note. */
  following: readonly PassagePiece[];
  act: NationalAct;
  citedOn: string;
};

/** The provision of the book's act a reference means, if it means one. */
const ownTargetOf = ({
  reference,
  piece,
  following,
  act,
  citedOn,
}: OwnTargetOptions): StatuteTarget => {
  const { context, list } = reference;
  const { jurisdiction } = act;
  const profile = ADMITTED_PROVISION_PROFILES[jurisdiction];
  if (context.type === "other_act") {
    return { type: "unknown_act" };
  }
  // A heading says itself what it comments on; no source closes it.
  if (
    context.type === "scope_act" &&
    context.nameSharedSince !== null &&
    piece.evidence !== "heading"
  ) {
    const after = piece.text.slice(list.end);
    if (
      isSharedNameOpen({
        since: context.nameSharedSince,
        before: piece.text.slice(0, list.start),
        after,
        source: closingSourceOf({ after, following, profile, citedOn }),
        profile,
      })
    ) {
      return { type: "shared_name" };
    }
  }
  return provisionOf({ reference, act, citedOn });
};

type ProvisionOfOptions = Pick<OwnTargetOptions, "act" | "citedOn"> & {
  reference: Pick<ProvisionActReference, "text" | "unit">;
};

/** The provision a reference names in an act, numbered as the act numbers. */
const provisionOf = ({
  reference: { text, unit },
  act: { jurisdiction, suffix, corpusEli, work },
  citedOn,
}: ProvisionOfOptions): StatuteTarget => {
  const profile = ADMITTED_PROVISION_PROFILES[jurisdiction];
  const actUnit = actUnitOf(work, profile);
  if (actUnit !== null && actUnit !== unit) {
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
        anchor: resolved.anchor,
      }
    : { type: "unknown_act" };
};

type NamedTargetOptions = {
  reference: ProvisionActReference;
  text: string;
  jurisdiction: AdmittedProvisionJurisdiction;
  citedOn: string;
};

/**
 * The provision of another act a reference names by an abbreviation only that
 * act bears. Beside words for an older wording it stays open: the link would
 * show one the book does not mean.
 */
const namedTargetOf = ({
  reference,
  text,
  jurisdiction,
  citedOn,
}: NamedTargetOptions): StatuteTarget | null => {
  const { context, list } = reference;
  if (context.type !== "other_act" || context.named === null) {
    return null;
  }
  const act = nationalActOf(context.named, jurisdiction);
  return act === null ||
    meansOlderWording({
      before: text.slice(0, list.start),
      after: text.slice(list.end),
      profile: ADMITTED_PROVISION_PROFILES[jurisdiction],
    })
    ? null
    : provisionOf({ reference, act, citedOn });
};

const extractStatuteOccurrencesFromPiece = ({
  piece,
  following,
  citedOn,
  temporalBasis,
  workKind,
  citingJurisdiction,
}: {
  piece: PieceContext;
  /** What follows the piece in its section or note. */
  following: readonly PassagePiece[];
  citedOn: string;
  temporalBasis: LibraryTemporalBasis;
  workKind: LibraryWorkKind;
  /** Whose references are read where the book has no national act. */
  citingJurisdiction: AdmittedProvisionJurisdiction | null;
}): PendingStatuteOccurrence[] => {
  const results: PendingStatuteOccurrence[] = [];
  const explicitSpans: OffsetSpan[] = [];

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
        // A heading that states a link says itself what it comments on.
        relation:
          piece.evidence === "heading" &&
          workKind === "commentary" &&
          piece.statedLinks.length === 0
            ? "comments_on"
            : "cites",
        evidence: piece.evidence,
        ...DETECTED,
        appliedOn: citedOn,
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
  const contextsByProfile = new Map<AdmittedProfile, ReadReferences>();
  const contextsIn = (profile: AdmittedProfile) => {
    const known = contextsByProfile.get(profile);
    if (known !== undefined) {
      return known;
    }
    const references = readProvisionActContexts({
      text: piece.text,
      evidence: piece.evidence,
      profile,
      scope: scopeAct?.work ?? null,
      citedOn,
    });
    const contexts = {
      references,
      byStart: new Map(
        references.map((reference) => [reference.start, reference]),
      ),
    };
    contextsByProfile.set(profile, contexts);
    return contexts;
  };
  const listsByActStart = new Map(
    locateNumberedProvisions(piece.text).map((list) => [list.act.start, list]),
  );
  const gazetteMatches = locateGazetteCitations(piece.text);
  for (const match of gazetteMatches) {
    const list = listsByActStart.get(match.start);
    if (list !== undefined) {
      for (const listed of listedOccurrences({ list, contextsIn })) {
        explicitSpans.push({ start: listed.start, end: listed.end });
        addProvision({ ...listed, basis: "explicit" });
      }
      continue;
    }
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
  for (const reference of outsideSpans(
    contextsIn(ADMITTED_PROVISION_PROFILES[jurisdiction]).references,
    explicitSpans,
  )) {
    const { start, end, text, context } = reference;
    const named = namedTargetOf({
      reference,
      text: piece.text,
      jurisdiction,
      citedOn,
    });
    const own: StatuteTarget =
      scopeAct === null
        ? { type: "unknown_act" }
        : ownTargetOf({ reference, piece, following, act: scopeAct, citedOn });
    addProvision({
      start,
      end,
      target: named ?? own,
      label: text,
      basis:
        context.type === "scope_act" || named !== null
          ? "explicit"
          : piece.actContextBasis,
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

/** Whether the author linked any part of the text or set it as code. */
const isAuthored = (
  { statedLinks, codeSpans }: PieceContext,
  { startOffset, endOffset }: { startOffset: number; endOffset: number },
): boolean =>
  [...statedLinks.map(({ link }) => link), ...codeSpans].some((span) =>
    rangesOverlap(startOffset, endOffset, span.startOffset, span.endOffset),
  );

type StatedOccurrencesOptions = {
  pieces: readonly PieceContext[];
  /** The links of the pieces, in the pieces' order. */
  located: readonly LocatedStatedLink[];
  citedActs: CitedActs;
  workKind: LibraryWorkKind;
};

const statedOccurrences = ({
  pieces,
  located,
  citedActs,
  workKind,
}: StatedOccurrencesOptions): ExtractedLibraryCitationOccurrence[] =>
  pieces
    .flatMap((piece) => piece.statedLinks.map(() => piece))
    .map((piece, index) => {
      const statedLink = located[index] ?? panic("A stated link was lost");
      const { startOffset, endOffset, text } = statedLink.link;
      const target = statedTargetFields(statedLink, citedActs);
      const rawText = trimBounded(text.trim(), MAX_RAW_TEXT_LENGTH);
      return {
        ...target,
        sectionId: piece.sectionId,
        blockAnchorId: piece.blockAnchorId,
        noteId: piece.noteId,
        startOffset,
        endOffset,
        rawText,
        relation:
          piece.evidence === "heading" &&
          workKind === "commentary" &&
          target.targetKind === "statute_provision"
            ? "comments_on"
            : "cites",
        evidence: piece.evidence,
        targetJurisdiction: bounded(
          target.targetJurisdiction,
          LIBRARY_JURISDICTION_MAX_LENGTH,
        ),
        targetEli: bounded(target.targetEli, LIBRARY_ELI_MAX_LENGTH),
        targetProvisionAnchor: bounded(
          target.targetProvisionAnchor,
          LIBRARY_ANCHOR_MAX_LENGTH,
        ),
        targetReferenceLabel: target.targetReferenceLabel ?? rawText,
        statedAddress: bounded(
          target.statedAddress,
          LIBRARY_STATED_ADDRESS_MAX_LENGTH,
        ),
        actContextBasis: "explicit",
        origin: "stated",
      };
    });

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
  extractedAt,
  resolveDecisionIds = emptyDecisionIdResolver,
  readActProvisions = noActProvisions,
  readHeldLaws = noHeldLaws,
  readerOrigins = new Set(),
  caseLawExtractor,
}: ExtractLibraryRevisionCitationsOptions): Promise<
  Result<ExtractedLibraryCitationOccurrence[], unknown>
> => {
  const editionPrimaryActEli =
    editionPrimaryActEliOverride ?? workPrimaryActEli;
  const citedOn = citationDay(editorialCutoffDate, extractedAt);
  const temporalBasis: LibraryTemporalBasis =
    editorialCutoffDate !== null ? "editorial_cutoff" : "unknown";
  const effectiveLanguage = language ?? "cs";

  const pieces = collectSectionPieces({
    sections,
    editionPrimaryActEli,
    editorialCutoffDate,
    extractedAt,
  });
  const citingJurisdiction = citingJurisdictionOf(
    jurisdiction,
    effectiveLanguage,
  );
  const pendingStatutes: PendingStatuteOccurrence[] = [];
  const pendingCaseLaw: PendingCaseLawOccurrence[] = [];

  for (const [index, piece] of pieces.entries()) {
    const statuteHits = extractStatuteOccurrencesFromPiece({
      piece,
      following: passageAfter(pieces, index),
      citedOn,
      temporalBasis,
      workKind,
      citingJurisdiction,
    });
    pushEach(
      pendingStatutes,
      statuteHits.filter(({ occurrence }) => !isAuthored(piece, occurrence)),
    );

    if (caseLawExtractor !== undefined) {
      const caseHits = extractCaseLawPendingFromPiece({
        piece,
        language: effectiveLanguage,
        jurisdiction,
        caseLawExtractor,
      });
      pushEach(
        pendingCaseLaw,
        caseHits.filter((hit) => !isAuthored(piece, hit)),
      );
    }
  }

  const located = await locateStatedLinks({
    links: pieces.flatMap(({ statedLinks }) => statedLinks),
    readerOrigins,
    readHeldLaws,
  });
  if (Result.isError(located)) {
    return located;
  }
  const citedActs = await readCitedActs(
    [
      ...pendingStatutes.flatMap(({ target }) =>
        target.type === "national_provision"
          ? [
              {
                eli: target.corpusEli,
                jurisdiction: target.jurisdiction,
                citedOn,
              },
            ]
          : [],
      ),
      ...actsOfStatedLinks(located.value),
    ],
    readActProvisions,
  );
  if (Result.isError(citedActs)) {
    return citedActs;
  }
  const occurrences: ExtractedLibraryCitationOccurrence[] = pendingStatutes.map(
    ({ occurrence, target, basis }) => ({
      ...occurrence,
      ...statuteTargetFields({ target, basis }, citedActs.value, citedOn),
    }),
  );
  pushEach(
    occurrences,
    statedOccurrences({
      pieces,
      located: located.value,
      citedActs: citedActs.value,
      workKind,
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
      ...DETECTED,
      resolutionReason: null,
      appliedOn: null,
    });
  }

  return Result.ok(occurrences);
};
