import { panic, Result } from "better-result";

import { indexCitationScopes } from "@stll/case-law-parsers/citation-scopes";
/**
 * One cluster's opinions composed into one document: the rows in their
 * documented order, each row's blocks under its own ID prefix, and a citation
 * scope for every opinion so no short form resolves across an opinion
 * boundary.
 *
 * Every row must yield text. One row that cannot holds the whole cluster;
 * no opinion is published without the others.
 */
import {
  COURTLISTENER_REJECTION_REASON,
  type CourtListenerRejectionReason,
} from "@stll/case-law-parsers/courtlistener/rejection";
import {
  compareOpinionOrder,
  type OpinionType,
} from "@stll/case-law-parsers/courtlistener/vocabulary";
import {
  scanRun,
  US_CITATION_WORK_LIMIT,
} from "@stll/case-law-parsers/us-citation-scanner";
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: lists are appended one element at a time instead of spread into push; same elements, same order.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: imports the unchanged citation scope shape from its pure owner.
// parser-output-unchanged: Unicode owner migration retains native normalization forms, mark classes and operation order; no folding is added.
import { pushEach } from "@stll/collections";
import type { CitationOpinionScope } from "@stll/legal-ast/citation-opinion-scope";
// parser-output-unchanged: imports the document AST from its package owner
import {
  CitationDocument,
  isApparatusRole,
} from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import type {
  DecisionSection,
  DecisionSectionType,
} from "@stll/legal-ast/document-types";
import { stripDangerousChars } from "@stll/legal-ast/text-sanitize";
import { normalizeWordHyphens } from "@stll/legal-ast/word-hyphens";
import { normalizeUnicode } from "@stll/text-normalize";

import { captionPlan, withoutCaptions } from "./caption-paragraphs";
import { columnEditions } from "./column-editions";
import { createColumnWork } from "./column-work";
import {
  composeFrontMatter,
  type CourtListenerFrontMatter,
} from "./front-matter";
import {
  hasUnprovenBoundaries,
  unitClass,
  unrecognizedOpinionType,
} from "./opinion-class";
import { otherColumnsOf, type OtherTextColumn } from "./other-columns";
import {
  COURTLISTENER_TEXT_LIMITS,
  createTextBudget,
  type TextBudget,
  type TextCounts,
  type TextUnit,
} from "./outcome";
import { readingRecord } from "./reading-record";
import { chooseRenderings, type Rendering } from "./rendering-sets";
import {
  type CourtListenerTextOpinion,
  type OpinionTextSelection,
  selectOpinionText,
} from "./select";
import type { PublishedTextDefect } from "./source-defects";

export type { CourtListenerTextOpinion } from "./select";

/** What became of one opinion row, bounded and free of source text. */
type OpinionTextReport = {
  readonly opinionId: string;
  readonly type: OpinionType;
  readonly selection: OpinionTextSelection["status"];
  readonly format:
    Extract<OpinionTextSelection, { format: string }>["format"] | null;
  readonly structure:
    Extract<OpinionTextSelection, { status: "parsed" }>["structure"] | null;
  readonly rendering: Rendering;
  readonly attempts: OpinionTextSelection["attempts"];
  /** The row's other columns that differ from what the decision holds. */
  readonly otherColumns: readonly OtherTextColumn[];
  readonly counts: TextCounts | null;
  readonly sourceDefects: readonly PublishedTextDefect[];
  /** `block-only` where no opinion boundary inside the row is proven. */
  readonly coverage: "opinion" | "block-only" | null;
  readonly scopes: number;
  /** Units whose row type and element type state different classes. */
  readonly classConflicts: number;
  readonly unknownOpinionTypes: Readonly<Record<string, number>>;
  /** Principal text resumed after a nested opinion; scope splitting is conservative. */
  readonly resumedPrincipalRuns: number;
  readonly duplicateCaptionParagraphs: number;
};

type HeldReason =
  | "columns hold different decisions"
  | Extract<
      CourtListenerRejectionReason,
      | "no-usable-text"
      | "requires-assets"
      | "over-limit"
      | "unresolved-overlap"
      | "unknown-role"
      | "decoded-markup"
    >;

export type CourtListenerTextOutcome =
  | {
      readonly status: "parsed";
      readonly blocks: Block[];
      readonly furtherEditions?: NonNullable<DocumentAst["furtherEditions"]>;
      readonly sections: DecisionSection[];
      readonly sourceDefects: readonly PublishedTextDefect[];
      readonly textFields: {
        headnotes: string;
        syllabus: string;
        summary: string;
      };
      readonly citationScopes: readonly CitationOpinionScope[];
      readonly principal: {
        readonly body: string;
        /** Whitespace-collapsed principal length in Unicode code points. */
        readonly length: number;
        readonly bodyParagraphCount: number;
        /** Supported full and short citations, excluding note and apparatus text. */
        readonly inBodyCitationCount:
          | { readonly status: "counted"; readonly count: number }
          | {
              readonly status: "unavailable";
              readonly reason: "scan-work-limit";
            };
      };
      readonly opinions: readonly OpinionTextReport[];
    }
  | {
      readonly status: "held";
      readonly reason: HeldReason;
      readonly opinions: readonly OpinionTextReport[];
    }
  /** The composed scopes failed their own validation: a parser defect. */
  | {
      readonly status: "scope-defect";
      readonly defect: string;
      readonly opinions: readonly OpinionTextReport[];
    };

/** The roles that carry the court's own running text. */
const isPrincipalBody = (block: Block): boolean =>
  block.type === "paragraph" &&
  block.note === undefined &&
  !isApparatusRole(block.role) &&
  block.role !== "panel" &&
  block.role !== "parties" &&
  block.role !== "front-matter" &&
  block.role !== "case-number";

/**
 * Consecutive blocks of one footnote stay one scope: a note is one unit of
 * text even where the opinion around it is not proven.
 */
const blockGroups = (blocks: readonly Block[]): Block[][] => {
  const groups: Block[][] = [];
  let previousNote: string | undefined;
  for (const block of blocks) {
    const noteId = "note" in block ? block.note?.noteId : undefined;
    const last = groups.at(-1);
    if (last !== undefined && noteId !== undefined && noteId === previousNote) {
      last.push(block);
    } else {
      groups.push([block]);
    }
    previousNote = noteId;
  }
  return groups;
};

type ScopedRow = {
  readonly scopes: CitationOpinionScope[];
  readonly coverage: "opinion" | "block-only";
  readonly classConflicts: number;
  readonly principal: TextUnit[];
};

/**
 * Scopes for one row. A unit whose markup proves its boundaries is one
 * scope: the row's first is `cl-opinion:<id>`, each further one
 * `cl-opinion:<id>/<n>`. A unit whose boundaries are not proven (layout
 * text, where notes are not marked, or a combined row without a stated
 * class) scopes each block, or each whole note, alone as
 * `cl-opinion:<id>/block-<n>`. Text outside every opinion element is in no
 * scope.
 */
const scopeRow = (
  { row, type }: CourtListenerTextOpinion,
  units: readonly TextUnit[],
  scopeId = row.id,
): ScopedRow => {
  const base = `cl-opinion:${scopeId}`;
  const scopes: CitationOpinionScope[] = [];
  const principal: TextUnit[] = [];
  let proven = 0;
  let unproven = 0;
  let classConflicts = 0;
  let outsideNotes = 0;
  for (const unit of units) {
    if (unit.kind === "outside") {
      // Some HTML conversions append marked notes after the opinion container.
      // Their own boundaries are explicit even when ownership by a sub-opinion is not.
      for (const group of blockGroups(unit.blocks)) {
        const first = group.at(0);
        if (
          first === undefined ||
          !("note" in first) ||
          first.note === undefined
        ) {
          continue;
        }
        outsideNotes += 1;
        scopes.push({
          opinionId: `${base}/note-${outsideNotes}`,
          blockIds: group.map(({ id }) => id),
          boundaries: unit.boundaries === "markup" ? "proven" : "unproven",
        });
      }
      continue;
    }
    const unitType = unitClass(type, unit.domType, unit.position);
    classConflicts += unitType.conflict ? 1 : 0;
    if (unitType.principal) {
      principal.push(unit);
    }
    if (
      unit.boundaries === "layout" ||
      hasUnprovenBoundaries(type, unit.domType, unit.position)
    ) {
      for (const group of blockGroups(unit.blocks)) {
        unproven += 1;
        scopes.push({
          opinionId: `${base}/block-${unproven}`,
          blockIds: group.map(({ id }) => id),
          boundaries: "unproven",
        });
      }
      continue;
    }
    proven += 1;
    scopes.push({
      opinionId: proven === 1 ? base : `${base}/${proven}`,
      blockIds: unit.blocks.map(({ id }) => id),
      boundaries: "proven",
    });
  }
  return {
    scopes,
    coverage: unproven > 0 ? "block-only" : "opinion",
    classConflicts,
    principal,
  };
};

const unitReport = (units: readonly TextUnit[]) => {
  const counts = new Map<string, number>();
  let interrupted = false;
  let resumedPrincipalRuns = 0;
  for (const unit of units) {
    const unknown = unrecognizedOpinionType(unit.domType);
    if (unknown !== null) {
      counts.set(unknown, (counts.get(unknown) ?? 0) + 1);
    }
    if (unit.position === "nested") {
      interrupted = true;
    } else if (
      unit.kind === "opinion" &&
      unit.position === "row" &&
      interrupted
    ) {
      resumedPrincipalRuns++;
      interrupted = false;
    }
  }
  return {
    unknownOpinionTypes: Object.fromEntries(counts),
    resumedPrincipalRuns,
  };
};
const report = (
  { row, type }: CourtListenerTextOpinion,
  selection: OpinionTextSelection,
  scoped: ScopedRow | null,
  details?: {
    rendering: Rendering;
    otherColumns: readonly OtherTextColumn[];
    duplicateCaptionParagraphs: number;
  },
): OpinionTextReport => ({
  opinionId: row.id,
  rendering: details?.rendering ?? {
    outcome: "held",
    reason: "not-parsed",
    primaryId: null,
  },
  type,
  selection: selection.status,
  format: "format" in selection ? selection.format : null,
  structure: selection.status === "parsed" ? selection.structure : null,
  attempts: selection.attempts,
  otherColumns: details?.otherColumns ?? [],
  counts: selection.status === "parsed" ? selection.text.counts : null,
  sourceDefects: selection.status === "parsed" ? selection.sourceDefects : [],
  coverage: scoped?.coverage ?? null,
  scopes: scoped?.scopes.length ?? 0,
  classConflicts: scoped?.classConflicts ?? 0,
  ...unitReport(selection.status === "parsed" ? selection.text.units : []),
  duplicateCaptionParagraphs: details?.duplicateCaptionParagraphs ?? 0,
});

/** Why a cluster is held, the most fundamental reason first. */
const heldReason = (
  selections: readonly OpinionTextSelection[],
): HeldReason | null => {
  const statuses = new Set(selections.map(({ status }) => status));
  if (statuses.has("over-limit")) {
    return COURTLISTENER_REJECTION_REASON.OVER_LIMIT;
  }
  if (statuses.has("requires-assets")) {
    return COURTLISTENER_REJECTION_REASON.REQUIRES_ASSETS;
  }
  if (statuses.has("no-usable-text")) {
    return COURTLISTENER_REJECTION_REASON.NO_USABLE_TEXT;
  }
  return null;
};

const appendSections = (
  sections: DecisionSection[],
  blocks: readonly Block[],
  bodyType: DecisionSectionType,
): void => {
  let current: DecisionSection | undefined;
  for (const block of blocks) {
    let type = bodyType;
    if ("note" in block && block.note !== undefined && bodyType === "header") {
      type = "unknown";
    } else if (block.type === "paragraph") {
      if (
        isApparatusRole(block.role) ||
        block.role === "panel" ||
        block.role === "parties" ||
        block.role === "front-matter" ||
        block.role === "case-number"
      ) {
        type = "header";
      } else if (block.role === "history") {
        type = "history";
      }
    }
    if (current === undefined || current.type !== type) {
      current = {
        index: sections.length,
        type,
        title: null,
        text: block.plainText,
      };
      sections.push(current);
    } else {
      current.text += `\n\n${block.plainText}`;
    }
  }
};

const displayBudget = (rows: readonly { spent: TextBudget }[]) => {
  const total = createTextBudget();
  for (const { spent } of rows) {
    total.blocks += spent.blocks;
    total.domNodes += spent.domNodes;
  }
  return total;
};

type ParsedSelection = Extract<OpinionTextSelection, { status: "parsed" }>;

type SelectedOpinion<Selection = OpinionTextSelection> = {
  readonly opinion: CourtListenerTextOpinion;
  readonly selection: Selection;
  readonly spent: TextBudget;
};

/** Every opinion's selection, where each one is parsed. */
const parsedOpinions = (
  selected: readonly SelectedOpinion[],
): SelectedOpinion<ParsedSelection>[] =>
  selected.map(({ selection, ...opinion }) =>
    selection.status === "parsed"
      ? { ...opinion, selection }
      : panic("Unparsed writing after selection"),
  );

const choicesFor = (selected: readonly SelectedOpinion<ParsedSelection>[]) =>
  chooseRenderings(
    selected.map(({ opinion: { row, type }, selection }) => ({
      row,
      type,
      format: selection.format,
    })),
  );

const scopeDefect = (
  defect: string,
  opinions: readonly OpinionTextReport[],
) => ({ status: "scope-defect" as const, defect, opinions });
const chooseRows = (
  opinions: readonly CourtListenerTextOpinion[],
  record: boolean,
) =>
  opinions.toSorted(compareOpinionOrder).map((opinion): SelectedOpinion => {
    const spent = createTextBudget();
    if (record) {
      spent.recordRanges = true;
    }
    return {
      opinion,
      spent,
      selection: selectOpinionText({ ...opinion, budget: spent }),
    };
  });
const principalReport = (
  principal: TextUnit[],
): Extract<CourtListenerTextOutcome, { status: "parsed" }>["principal"] => {
  const bodyBlocks = principal
    .flatMap((unit) => unit.blocks)
    .filter(isPrincipalBody);
  const body = bodyBlocks.map(({ plainText }) => plainText).join("\n");
  const citationBudget = { limit: US_CITATION_WORK_LIMIT, spent: 0 };
  const citationCount = Result.gen(function* () {
    let count = 0;
    for (const block of bodyBlocks) {
      if (block.type !== "paragraph") {
        continue;
      }
      const scanned = yield* scanRun(block.inlines, {
        budget: citationBudget,
        identityKey: ({ value }) => value,
      });
      for (const event of scanned.events) {
        if (event.kind === "token" && event.token.kind !== "barrier") {
          count += 1;
        }
      }
    }
    return Result.ok(count);
  });
  return {
    body,
    length: Array.from(
      normalizeUnicode(stripDangerousChars(normalizeWordHyphens(body)), "NFC")
        .replace(/\s+/gu, " ")
        .trim(),
    ).length,
    bodyParagraphCount: bodyBlocks.length,
    inBodyCitationCount: Result.isError(citationCount)
      ? { status: "unavailable", reason: "scan-work-limit" }
      : { status: "counted", count: citationCount.value },
  };
};
/**
 * Parses and composes a cluster's opinion rows. Pure: every candidate is a
 * string already in the rows.
 */
export const composeCourtListenerText = (
  opinions: readonly CourtListenerTextOpinion[],
  frontMatter: CourtListenerFrontMatter = {},
  onRecord?: (
    record: Exclude<ReturnType<typeof readingRecord>, string>,
  ) => void,
): CourtListenerTextOutcome => {
  const chosen = chooseRows(opinions, !!onRecord);
  const hold = (reason: HeldReason): CourtListenerTextOutcome => ({
    status: "held",
    reason,
    opinions: chosen.map(({ opinion, selection }) =>
      report(opinion, selection, null),
    ),
  });
  const held = heldReason(chosen.map((x) => x.selection));
  if (held !== null) {
    return hold(held);
  }
  const selected = parsedOpinions(chosen);
  const budget = displayBudget(selected);
  const overLimit = () =>
    budget.blocks > COURTLISTENER_TEXT_LIMITS.BLOCKS ||
    budget.domNodes > COURTLISTENER_TEXT_LIMITS.DOM_NODES;
  if (overLimit()) {
    return hold("over-limit");
  }
  const choices = choicesFor(selected);
  const rendering = (id: string) =>
    choices.get(id) ?? panic("Missing source outcome");
  const shown = selected.filter(
    ({ opinion }) => rendering(opinion.row.id).outcome === "shown",
  );
  const blocks: Block[] = [];
  const sections: DecisionSection[] = [];
  const existing = shown.flatMap(({ selection }) =>
    selection.text.units.flatMap((unit) => [...unit.blocks]),
  );
  if (onRecord) {
    budget.recordRanges = true;
  }
  const front = composeFrontMatter({
    budget,
    source: frontMatter,
    existing,
  });
  if (front.status === "held") {
    return hold(front.reason);
  }

  // Only headmatter equality removes a paragraph; repeated body language is
  // never deduplicated. Scope construction follows removal, so no stale IDs remain.
  const plan = captionPlan(front.blocks, existing);
  const composed = [
    ...shown,
    ...selected.filter((x) => rendering(x.opinion.row.id).outcome !== "shown"),
  ].map(({ opinion, selection }) => {
    const choice = rendering(opinion.row.id);
    const captions =
      choice.outcome === "other-edition" ? new Set<string>() : plan.captions;
    return {
      opinion,
      selection,
      choice,
      captions,
      ...withoutCaptions(selection.text.units, captions, plan.transfer),
    };
  });
  const otherColumns = otherColumnsOf({
    frontMatter: front.blocks,
    opinions: composed.map(({ captions, opinion, selection, units }) => ({
      opinion,
      format: selection.format,
      units,
      captions,
    })),
    work: createColumnWork(),
  });
  pushEach(blocks, front.blocks);
  appendSections(sections, front.blocks, "header");
  const citationScopes: CitationOpinionScope[] = [];
  const principal: TextUnit[] = [];
  const furtherEditions: NonNullable<DocumentAst["furtherEditions"]> = [];
  const reports = new Map<string, OpinionTextReport>();
  for (const { choice, opinion, removed, selection, units } of composed) {
    const scoped = scopeRow(opinion, units);
    // A damaged note span leaves principal-body membership as unproven too.
    if (selection.text.counts.noteSpanDefects > 0) {
      scoped.principal.length = 0;
    }
    pushEach(citationScopes, scoped.scopes);
    if (choice.outcome === "shown") {
      for (const unit of units) {
        pushEach(blocks, unit.blocks);
        let section: DecisionSectionType = "header";
        if (unit.kind !== "outside") {
          const { body } = unitClass(opinion.type, unit.domType, unit.position);
          section =
            body === "argumentation" || body === "dissent" ? body : "unknown";
        }
        appendSections(sections, unit.blocks, section);
      }
      pushEach(principal, scoped.principal);
    } else {
      furtherEditions.push({
        sourceRowId: opinion.row.id,
        blocks: units.flatMap((unit) => unit.blocks),
      });
    }
    reports.set(
      opinion.row.id,
      report(opinion, selection, scoped, {
        duplicateCaptionParagraphs: removed,
        otherColumns:
          otherColumns.get(opinion.row.id) ??
          panic("An opinion's other columns were not read"),
        rendering: choice,
      }),
    );
  }
  const extra = columnEditions(composed, front.blocks, budget);
  if (typeof extra === "string") {
    return hold(extra);
  }
  if (overLimit()) {
    return hold("over-limit");
  }
  for (const { opinion, selection, units } of extra) {
    const id = `${opinion.row.id}:${selection.format}`;
    furtherEditions.push({
      sourceRowId: id,
      blocks: units.flatMap((u) => u.blocks),
    });
    pushEach(citationScopes, scopeRow(opinion, units, id).scopes);
  }
  const opinionsInOrder = selected.map(
    (x) => reports.get(x.opinion.row.id) ?? panic("Missing row report"),
  );

  const document = {
    blocks,
    ...(furtherEditions.length ? { furtherEditions } : {}),
  };
  const indexed = indexCitationScopes(
    new CitationDocument(document),
    citationScopes,
  );
  if (Result.isError(indexed)) {
    return scopeDefect(indexed.error.defect, opinionsInOrder);
  }

  if (onRecord) {
    const result = readingRecord({
      front: frontMatter,
      header: front.blocks,
      rows: [...composed, ...extra],
      fields: front.recorded,
    });
    if (typeof result === "string") {
      return scopeDefect(result, opinionsInOrder);
    }
    onRecord(result);
  }
  return {
    status: "parsed",
    ...document,
    sections,
    textFields: front.textFields,
    sourceDefects: [
      ...front.sourceDefects,
      ...opinionsInOrder.flatMap((opinionReport) =>
        opinionReport.rendering.outcome === "shown"
          ? opinionReport.sourceDefects
          : [],
      ),
    ],
    citationScopes,
    principal: principalReport(principal),
    opinions: opinionsInOrder,
  };
};
