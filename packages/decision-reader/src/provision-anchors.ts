import { panic } from "better-result";

import type { ProvisionPlacementFailure } from "@stll/api-contract/provision-placement";
import type { Block } from "@stll/legal-ast/document-ast";
import { projectionPieces } from "@stll/legal-ast/projection-digest";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { dropOverlappingSpans } from "@stll/legal-ast/text-spans";
import {
  EU_PROVISION_ARTICLE_LABELS,
  EU_PROVISION_PARAGRAPH_LABELS,
  EU_PROVISION_POINT_LABELS,
  formatInstrumentProvisionReference,
  instrumentIdentityKey,
  instrumentProvisionCitationDetails,
  type InstrumentProvisionCitationResult,
  type InstrumentProvisionSource,
  instrumentProvisionSource,
  readInstrumentProvisionPaths,
} from "@stll/legal-atlas/eu-provision-citations";
import { escapeRegExp } from "@stll/text-normalize";

type ProvisionOccurrenceContext = {
  ordinal: number;
  count: number;
  /** Patterns from all stored rows, including rows without available targets. */
  competingPatterns: readonly string[];
};

/**
 * A provision reference to locate: the sentence the extractor read it from
 * and the reference itself. `id` keys the rendered anchor.
 */
export type ProvisionAnchorSource<T = unknown> = {
  /** Exact rendered span when a local parser located this occurrence. */
  exactSpan?: { blockId: string; end: number; start: number } | undefined;
  id: string;
  reference: Pick<
    ProvisionReference,
    "letter" | "section" | "sectionSuffix" | "subsection" | "unit"
  >;
  sentenceText: string;
  /** Global source offset; distinguishes repeated references in one sentence. */
  spanStart: number;
  /** Computed from every stored row, including unresolved targets. */
  occurrence?: ProvisionOccurrenceContext | undefined;
  target: T;
};

export type ProvisionAnchorSpan<T = unknown> = {
  end: number;
  source: ProvisionAnchorSource<T>;
  start: number;
};

/**
 * The stored sentence has no reliable offsets into rendered text. Match its
 * complete context with publisher whitespace differences before locating the
 * reference; an eight-word prefix cannot distinguish repeated openings.
 */
const sentencePattern = (sentenceText: string): RegExp | null => {
  const tokens = sentenceText.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) {
    return null;
  }
  // A period may or may not be followed by a space in either text
  // ("1.Žalobce" against "1. Žalobce"), so it tolerates one.
  const source = tokens
    .map((token) => escapeRegExp(token).replaceAll("\\.", "\\.\\s*"))
    .join("\\s*");
  return new RegExp(source, "u");
};

const REFERENCE_PATTERN_FLAGS = "giu";
const labelSource = (labels: readonly { pattern: string }[]): string =>
  labels.map(({ pattern }) => String.raw`(?:${pattern})(?!\p{L})`).join("|");

const EU_ARTICLE_LABEL_SOURCE = labelSource(EU_PROVISION_ARTICLE_LABELS);
const EU_PARAGRAPH_LABEL_SOURCE = labelSource(EU_PROVISION_PARAGRAPH_LABELS);
const EU_POINT_LABEL_SOURCE = labelSource(EU_PROVISION_POINT_LABELS);

/**
 * The reference as the decision prints it: the sign or the article word, the
 * number with its inserted-provision letter, then each named
 * subdivision the stored reference carries. `§ 90` also
 * matches "§ 90 odst. 5" when the row states no subsection; a row that does
 * state one extends the match over it when the text agrees.
 *
 * The subdivision word is abbreviated in most judgments and spelled out in
 * some ("§ 273 odstavec 1 tr. zákoníku"), which is the same reference; the
 * Czech and Slovak inflections of the spelled-out word follow the stem.
 */
const referencePattern = ({
  letter,
  section,
  sectionSuffix,
  subsection,
  unit,
}: ProvisionAnchorSource["reference"]): RegExp => {
  const number = `${String(section)}${sectionSuffix === null ? "" : escapeRegExp(sectionSuffix)}`;
  const head =
    unit === "article"
      ? String.raw`(?:(?<!\p{L})(?:(?:${EU_ARTICLE_LABEL_SOURCE})|člán(?:ek|ok|ku|kem|kom|ky|ků|kov|kům|cích|koch))\s*${number}(?![\p{N}\p{L}])|${number}\.\s*cikk)`
      : String.raw`§\s*${number}(?![\p{N}\p{L}])`;
  const parts = [head];
  if (subsection !== null) {
    const paragraph = escapeRegExp(subsection);
    parts.push(
      String.raw`(?:\s*(?:(?:(?:${EU_PARAGRAPH_LABEL_SOURCE})|odstav\p{Ll}*|odsek\p{Ll}*)\s*${paragraph}(?![\p{N}\p{L}])|\(${paragraph}\)(?:\s*bekezd(?:és)?)?))`,
    );
  }
  if (letter !== null) {
    const point = escapeRegExp(letter);
    parts.push(
      String.raw`(?:\s*(?:(?:(?:${EU_POINT_LABEL_SOURCE})|písmeno)\s*${point}\)?|\(${point}\)|${point}\)\s*pont))`,
    );
  }
  return new RegExp(parts.join(""), REFERENCE_PATTERN_FLAGS);
};

type OccurrenceSource = Pick<
  ProvisionAnchorSource,
  "id" | "reference" | "sentenceText" | "spanStart"
>;

/** Count every stored occurrence before unavailable targets are filtered. */
export const provisionOccurrenceContexts = (
  provisions: readonly OccurrenceSource[],
) => {
  const groups = new Map<string, OccurrenceSource[]>();
  const patternsBySentence = new Map<string, Set<string>>();
  for (const source of [...provisions].toSorted(
    (left, right) => left.spanStart - right.spanStart,
  )) {
    const pattern = referencePattern(source.reference).source;
    const patterns = patternsBySentence.get(source.sentenceText);
    if (patterns === undefined) {
      patternsBySentence.set(source.sentenceText, new Set([pattern]));
    } else {
      patterns.add(pattern);
    }
    const key = JSON.stringify([source.sentenceText, pattern]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [source]);
    } else {
      group.push(source);
    }
  }
  const contexts = new Map<string, ProvisionOccurrenceContext>();
  for (const group of groups.values()) {
    const offsets = [...new Set(group.map(({ spanStart }) => spanStart))];
    for (const source of group) {
      contexts.set(source.id, {
        ordinal: offsets.indexOf(source.spanStart),
        count: offsets.length,
        competingPatterns: [
          ...(patternsBySentence.get(source.sentenceText) ??
            panic("Missing stored provision sentence patterns")),
        ],
      });
    }
  }
  return contexts;
};

type ProvisionAnchorPlacements<T> = {
  anchorsByPieceId: Record<string, ProvisionAnchorSpan<T>[]>;
  failures: ProvisionPlacementFailure[];
};

/** Exact sentence context may cross pieces; competing occurrences remain explicit. */
export const locateProvisionAnchors = <T>({
  blocks,
  provisions,
}: {
  blocks: readonly Block[];
  provisions: readonly ProvisionAnchorSource<T>[];
}): ProvisionAnchorPlacements<T> => {
  const pieces = projectionPieces({ blocks: [...blocks] });
  const texts: { pieceId: string; text: string; start: number; end: number }[] =
    [];
  let offset = 0;
  for (const { pieceId, text } of pieces) {
    texts.push({ pieceId, text, start: offset, end: offset + text.length });
    offset += text.length + 1;
  }
  const joined = texts.map(({ text }) => text).join("\n");
  const failures: ProvisionPlacementFailure[] = [];
  const hitsByPiece = new Map<string, ProvisionAnchorSpan<T>[]>();
  const contexts = provisionOccurrenceContexts(provisions);
  for (const source of provisions) {
    let pieceId: string;
    let start: number;
    let end: number;
    if (source.exactSpan !== undefined) {
      const piece = texts.find(
        (candidate) => candidate.pieceId === source.exactSpan?.blockId,
      );
      if (
        piece === undefined ||
        source.exactSpan.start < 0 ||
        source.exactSpan.end <= source.exactSpan.start ||
        source.exactSpan.end > piece.text.length
      ) {
        failures.push({ id: source.id, reason: "span-out-of-bounds" });
        continue;
      }
      pieceId = piece.pieceId;
      start = source.exactSpan.start;
      end = source.exactSpan.end;
    } else {
      const pattern = sentencePattern(source.sentenceText);
      if (pattern === null) {
        failures.push({ id: source.id, reason: "sentence-unlocatable" });
        continue;
      }
      const sentences = [...joined.matchAll(new RegExp(pattern.source, "gu"))];
      const sentence = sentences.at(0);
      if (sentence === undefined) {
        failures.push({ id: source.id, reason: "sentence-unlocatable" });
        continue;
      }
      if (sentences.length > 1) {
        failures.push({ id: source.id, reason: "ambiguous-placement" });
        continue;
      }
      const reference = referencePattern(source.reference);
      const occurrence =
        source.occurrence ??
        contexts.get(source.id) ??
        panic("Missing provision occurrence context");
      const competingMatches = occurrence.competingPatterns.flatMap(
        (competingPattern) =>
          competingPattern === reference.source
            ? []
            : [
                ...sentence[0].matchAll(
                  new RegExp(competingPattern, REFERENCE_PATTERN_FLAGS),
                ),
              ],
      );
      // A subsection or letter stored in the same sentence owns its longer
      // span; a section-only pattern must not count that span a second time.
      const occurrences = [
        ...sentence[0].matchAll(
          new RegExp(reference.source, REFERENCE_PATTERN_FLAGS),
        ),
      ].filter(
        (match) =>
          !competingMatches.some(
            (competing) =>
              competing.index === match.index &&
              competing[0].length > match[0].length,
          ),
      );
      if (occurrences.length === 0) {
        failures.push({ id: source.id, reason: "reference-unlocatable" });
        continue;
      }
      if (occurrences.length !== occurrence.count) {
        failures.push({ id: source.id, reason: "ambiguous-placement" });
        continue;
      }
      const match = occurrences.at(occurrence.ordinal);
      if (match === undefined) {
        failures.push({ id: source.id, reason: "ambiguous-placement" });
        continue;
      }
      const globalStart = sentence.index + match.index;
      const globalEnd = globalStart + match[0].length;
      const piece = texts.find(
        (candidate) =>
          candidate.start <= globalStart && globalEnd <= candidate.end,
      );
      if (piece === undefined) {
        failures.push({ id: source.id, reason: "span-out-of-bounds" });
        continue;
      }
      pieceId = piece.pieceId;
      start = globalStart - piece.start;
      end = globalEnd - piece.start;
    }
    const span = { end, source, start };
    const hits = hitsByPiece.get(pieceId);
    if (hits === undefined) {
      hitsByPiece.set(pieceId, [span]);
    } else {
      hits.push(span);
    }
  }
  const anchorsByPieceId = new Map<string, ProvisionAnchorSpan<T>[]>();
  for (const [pieceId, spans] of hitsByPiece) {
    const kept = dropOverlappingSpans(spans);
    const keptSources = new Set(kept.map(({ source }) => source));
    for (const { source } of spans) {
      if (!keptSources.has(source)) {
        failures.push({ id: source.id, reason: "span-overlap" });
      }
    }
    anchorsByPieceId.set(pieceId, kept);
  }
  return { anchorsByPieceId: Object.fromEntries(anchorsByPieceId), failures };
};

export type InstrumentProvisionAnchorSource = {
  id: string;
  citation: InstrumentProvisionCitationResult;
  /** The identity, path, and offsets derive from `pieceText`, the original whole projection piece. */
  occurrence: {
    pieceId: string;
    pieceText: string;
    /** The boundaries of `citation.provisionSpan` within `pieceText`. */
    start: number;
    end: number;
    text: string;
  };
};
export type InstrumentProvisionAnchorTarget = InstrumentProvisionAnchorSource &
  InstrumentProvisionSource & {
    label: string;
  };
export type InstrumentProvisionAnchorSpan = {
  start: number;
  end: number;
  /** All atomic targets on these words; a renderer must not select the first. */
  targets: InstrumentProvisionAnchorTarget[];
};

type InstrumentPlacementGroup = {
  pieceId: string;
  span: InstrumentProvisionAnchorSpan;
  expected: string[];
  sourceIndices: number[];
};

const completeInstrumentGroup = (group: InstrumentPlacementGroup): boolean => {
  const labels = group.span.targets.map(({ label }) => label);
  return (
    group.expected.length === labels.length &&
    group.expected.every(
      (label) => labels.filter((value) => value === label).length === 1,
    ) &&
    new Set(
      group.span.targets.map(({ citation }) =>
        instrumentIdentityKey(
          instrumentProvisionCitationDetails(citation).identity,
        ),
      ),
    ).size === 1
  );
};

const instrumentExpansionIndices = (
  group: InstrumentPlacementGroup,
):
  | { type: "none" }
  | { type: "invalid" }
  | { type: "expanded"; indices: number[] } => {
  if (
    !group.span.targets.some(
      ({ citation }) =>
        "provenance" in citation &&
        citation.provenance.type === "expanded-list",
    )
  ) {
    return { type: "none" };
  }
  let shared: number[] | undefined;
  let key: string | undefined;
  for (const { citation } of group.span.targets) {
    if (
      !("provenance" in citation) ||
      citation.provenance.type !== "expanded-list"
    ) {
      return { type: "invalid" };
    }
    const indices = citation.provenance.legacyIndices;
    if (
      indices.length === 0 ||
      indices.length > 32 ||
      new Set(indices).size !== indices.length
    ) {
      return { type: "invalid" };
    }
    const current = JSON.stringify(indices);
    if (key !== undefined && key !== current) {
      return { type: "invalid" };
    }
    key = current;
    shared = indices;
  }
  return shared === undefined
    ? { type: "invalid" }
    : { type: "expanded", indices: shared };
};

const instrumentOccurrenceMatchesCitation = ({
  citation: { provisionSpan },
  occurrence: { start, end },
}: InstrumentProvisionAnchorSource): boolean =>
  start === provisionSpan.start && end === provisionSpan.end;

/** A complete, marked expansion may replace its indexed baseline only for placement. */
const expandedInstrumentSources = (
  groups: readonly InstrumentPlacementGroup[],
  sources: readonly InstrumentProvisionAnchorSource[],
): { covered: Set<number>; refused: Set<InstrumentPlacementGroup> } => {
  const covered = new Set<number>();
  const refused = new Set<InstrumentPlacementGroup>();
  for (const group of groups) {
    if (!completeInstrumentGroup(group)) {
      continue;
    }
    const expansion = instrumentExpansionIndices(group);
    if (expansion.type === "none") {
      continue;
    }
    if (expansion.type === "invalid") {
      refused.add(group);
      continue;
    }
    const indices = expansion.indices;
    let marked = true;
    const first = group.span.targets.at(0);
    if (first === undefined) {
      panic("A complete instrument group lost its first target");
    }
    const identity = instrumentIdentityKey(
      instrumentProvisionCitationDetails(first.citation).identity,
    );
    for (const index of indices) {
      const source = sources.at(index);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        source === undefined ||
        "identity" in source.citation ||
        !instrumentOccurrenceMatchesCitation(source) ||
        source.occurrence.pieceId !== group.pieceId ||
        source.occurrence.pieceText !== first.occurrence.pieceText ||
        source.occurrence.start < group.span.start ||
        source.occurrence.end > group.span.end
      ) {
        marked = false;
        break;
      }
      if (
        source.citation.instrumentSpan.start !==
          first.citation.instrumentSpan.start ||
        source.citation.instrumentSpan.end !== first.citation.instrumentSpan.end
      ) {
        marked = false;
        break;
      }
      const details = instrumentProvisionCitationDetails(source.citation);
      if (
        instrumentIdentityKey(details.identity) !== identity ||
        !group.expected.includes(
          formatInstrumentProvisionReference(details.reference),
        )
      ) {
        marked = false;
        break;
      }
    }
    if (marked) {
      for (const index of indices) {
        covered.add(index);
      }
    } else {
      refused.add(group);
    }
  }
  return { covered, refused };
};

const overlappingInstrumentGroups = (
  groups: readonly InstrumentPlacementGroup[],
): Set<InstrumentPlacementGroup> => {
  const overlaps = new Set<InstrumentPlacementGroup>();
  const byPiece = new Map<string, InstrumentPlacementGroup[]>();
  for (const group of groups) {
    const bucket = byPiece.get(group.pieceId);
    if (bucket === undefined) {
      byPiece.set(group.pieceId, [group]);
    } else {
      bucket.push(group);
    }
  }
  for (const bucket of byPiece.values()) {
    const ordered = bucket.toSorted(
      (a, b) => a.span.start - b.span.start || b.span.end - a.span.end,
    );
    let first: InstrumentPlacementGroup | undefined;
    let end = 0;
    for (const group of ordered) {
      if (first === undefined || group.span.start >= end) {
        first = group;
        end = group.span.end;
      } else {
        overlaps.add(first);
        overlaps.add(group);
        end = Math.max(end, group.span.end);
      }
    }
  }
  return overlaps;
};

/**
 * Rich paths use their verified printed occurrence, not the flat article
 * matcher. Lists form one placement with all targets. Missing list members,
 * partial overlaps, changed text and split projection pieces refuse placement.
 */
export const locateInstrumentProvisionAnchors = ({
  blocks,
  provisions,
}: {
  blocks: readonly Block[];
  provisions: readonly InstrumentProvisionAnchorSource[];
}): {
  anchorsByPieceId: Record<string, InstrumentProvisionAnchorSpan[]>;
  failures: ProvisionPlacementFailure[];
} => {
  const pieces = new Map(
    projectionPieces({ blocks: [...blocks] }).map(({ pieceId, text }) => [
      pieceId,
      text,
    ]),
  );
  const failures: ProvisionPlacementFailure[] = [];
  const groups = new Map<string, InstrumentPlacementGroup>();
  for (const [sourceIndex, source] of provisions.entries()) {
    const { pieceId, pieceText, start, end, text } = source.occurrence;
    const piece = pieces.get(pieceId);
    if (
      piece === undefined ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > piece.length
    ) {
      failures.push({ id: source.id, reason: "span-out-of-bounds" });
      continue;
    }
    if (
      !instrumentOccurrenceMatchesCitation(source) ||
      piece !== pieceText ||
      piece.slice(start, end) !== text
    ) {
      failures.push({ id: source.id, reason: "reference-unlocatable" });
      continue;
    }
    const reading = readInstrumentProvisionPaths(text);
    const citation = instrumentProvisionCitationDetails(source.citation);
    const label = formatInstrumentProvisionReference(citation.reference);
    if (
      reading.status !== "resolved" ||
      !reading.references.some(
        (reference) => formatInstrumentProvisionReference(reference) === label,
      )
    ) {
      failures.push({ id: source.id, reason: "reference-unlocatable" });
      continue;
    }
    const target = {
      ...source,
      label,
      ...instrumentProvisionSource(citation.identity, citation.reference),
    };
    const key = JSON.stringify([pieceId, start, end]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        pieceId,
        span: { start, end, targets: [target] },
        expected: reading.references.map(formatInstrumentProvisionReference),
        sourceIndices: [sourceIndex],
      });
    } else {
      group.span.targets.push(target);
      group.sourceIndices.push(sourceIndex);
    }
  }
  const allGroups = [...groups.values()];
  const { covered, refused } = expandedInstrumentSources(allGroups, provisions);
  const candidates = allGroups.filter(
    (group) => !group.sourceIndices.every((index) => covered.has(index)),
  );
  const overlaps = overlappingInstrumentGroups(candidates);
  const placements = new Map<string, InstrumentProvisionAnchorSpan[]>();
  for (const group of candidates) {
    const complete = completeInstrumentGroup(group) && !refused.has(group);
    const overlap = overlaps.has(group);
    if (!complete || overlap) {
      for (const target of group.span.targets) {
        failures.push({
          id: target.id,
          reason: overlap ? "span-overlap" : "ambiguous-placement",
        });
      }
      continue;
    }
    const existing = placements.get(group.pieceId);
    if (existing === undefined) {
      placements.set(group.pieceId, [group.span]);
    } else {
      existing.push(group.span);
    }
  }
  return { anchorsByPieceId: Object.fromEntries(placements), failures };
};
