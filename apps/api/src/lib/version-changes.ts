/**
 * What one version changed, told by clause: which clauses are new, gone or
 * edited, how many edits each holds, and which single word was replaced
 * throughout. A negotiation round holds hundreds of edits; the clauses are
 * the level a reader can take in. Counts cover the whole document.
 */

import { panic } from "better-result";

import {
  documentPlaceKey,
  PARAGRAPH_NUMBERING,
} from "@stll/api-contract/document-place";
import type { DocumentPlace } from "@stll/api-contract/document-place";

import { buildLineDiffSegments, buildWordDiffRuns } from "@/api/lib/text-diff";
import type { VersionDiffRun } from "@/api/lib/text-diff";

const HEADING_MAX_LENGTH = 90;
/** "5. Odpovědnost", "§ 12 Smluvní pokuta", "Článek 3 Cena", "Article 4. Term" */
const NUMBERED_HEADING =
  /^(?:(?:§|\p{L}{2,8}\.?)\s*)?(?:\d+(?:\.\d+)*|[IVXLC]+)[.)]?\s+\p{Lu}/u;
/** A replacement seen this often is one decision, not many edits. */
const REPEATED_FROM = 5;
const STEM_LENGTH = 5;
/** Share of words a renamed clause keeps. */
const RENAMED_FROM = 0.6;
/** How many clauses back a renamed clause is looked for. */
const NEARBY_CLAUSES = 12;
/** A text with fewer headings than this has no clauses to tell it by. */
const MIN_HEADINGS = 2;
const EXCERPT_CHARS = 160;
/** What one answer carries at most; the counts say how much there is. */
const MAX_SECTIONS = 500;
const MAX_SECTION_PARAGRAPHS = 200;
const MAX_REPEATED = 20;
/** A longer replacement is a rewritten sentence, whatever digits it holds. */
const FIGURE_MAX_LENGTH = 60;
/** "[Rule 4 amended 2013]": an editor's note about the text, not the text. */
const NOTE = /^[”“"\s]*\[.*\][.\s]*$/u;
const PHRASE = /^[\p{L}\d]+(?: [\p{L}\d]+){0,7}$/u;

export type VersionChangeRun = VersionDiffRun;

type VersionChangeStatus = "edited" | "added" | "removed" | "moved";

/** What a reader looks for first: whole clauses, then figures, then wording;
 *  last what moves no word, and the page's header and footer. */
export type VersionChangeKind = "clause" | "figure" | "wording" | "minor";

/** The header and footer repeat on every page and name no clause. */
type VersionChangeArea = "body" | "margins";

export type VersionChangeSection = {
  /** Names the clause within this comparison. */
  index: number;
  area: VersionChangeArea;
  /** Null for text above the first heading, and in the margins. */
  heading: string | null;
  status: VersionChangeStatus;
  kind: VersionChangeKind;
  /** Places edited, without the repeated replacements. */
  edits: number;
  /** The telling edit with the words around it. */
  excerpt: VersionChangeRun[];
  /** Where its first changed paragraph stands in this version; for a dropped
   *  one, what stands before the gap. Null where the body has no text. */
  place: DocumentPlace | null;
};

type RepeatedReplacement = { from: string; to: string; count: number };

export type VersionChanges = {
  /** What `sections` are: a text without headings is told by paragraph. */
  unit: "clause" | "paragraph";
  /** At most `MAX_SECTIONS` of the body, in document order, then the margins. */
  sections: VersionChangeSection[];
  /** Changed sections of the body in all. */
  changedCount: number;
  /** Sections in this version, and those it removed. */
  sectionCount: number;
  repeated: RepeatedReplacement[];
};

/** What the DOCX reader knows about one paragraph. */
type SourceParagraph = {
  text: string;
  style?: string | undefined;
  bold?: boolean | undefined;
  source?: string | undefined;
  tableRow?:
    | {
        kind: string;
        cells?: readonly {
          paragraphs: readonly { text: string }[];
        }[];
      }
    | undefined;
};

const CELL_SEPARATOR = " · ";
/** The reader writes a table row as "| Calves | $4.51 |". */
const readableText = ({ text, tableRow }: SourceParagraph) =>
  (tableRow === undefined
    ? text
    : text
        .replaceAll("<br>", " ")
        .split("|")
        .map((cell) => cell.trim())
        .filter((cell) => cell !== "")
        .join(CELL_SEPARATOR)
  )
    .replace(/\s+/gu, " ")
    .trim();

const HEADING_STYLE = /heading|nadpis|title/iu;
const isHeading = ({ text, style, bold, tableRow }: SourceParagraph) => {
  if (
    // "3. Notification · $307.50" is a numbered row of a table.
    (tableRow !== undefined && text.includes(CELL_SEPARATOR)) ||
    text.length > HEADING_MAX_LENGTH ||
    NOTE.test(text) ||
    !/\p{L}{2}/u.test(text) ||
    /[.,;:!?…]$/u.test(text) ||
    /^\p{Ll}/u.test(text.replace(PARAGRAPH_NUMBERING, ""))
  ) {
    return false;
  }
  return (
    NUMBERED_HEADING.test(text) ||
    HEADING_STYLE.test(style ?? "") ||
    // A defined term stands bold in brackets: (“the Buyer”).
    (bold === true && style !== "ListParagraph" && !/[)“”"]$/u.test(text))
  );
};

type Clause = {
  heading: string | null;
  /** The heading without its number: what stays as clauses move. */
  title: string;
  /** One line per paragraph, without its numbering. */
  lines: string[];
  /** What `lines` left out, one for one: "(a) ", or nothing. */
  numbers: string[];
  /** The place of its first line among all lines of the text. */
  firstLine: number;
};

const clausesOf = (paragraphs: readonly SourceParagraph[]): Clause[] => {
  const clauses: Clause[] = [
    { heading: null, title: "", lines: [], numbers: [], firstLine: 0 },
  ];
  let at = 0;
  for (const paragraph of paragraphs) {
    const text = readableText(paragraph);
    if (text === "") {
      continue;
    }
    const line = text.replace(PARAGRAPH_NUMBERING, "");
    at += 1;
    if (isHeading({ ...paragraph, text })) {
      clauses.push({
        heading: text,
        title: line,
        lines: [],
        numbers: [],
        firstLine: at,
      });
    } else {
      const clause = clauses.at(-1);
      clause?.lines.push(line);
      clause?.numbers.push(text.slice(0, text.length - line.length));
    }
  }
  return clauses;
};

const isInBody = ({ source }: SourceParagraph) =>
  source === undefined || source === "body";

/** The reader gives headers first; clauses are counted from the body. */
const bodyFirst = (paragraphs: readonly SourceParagraph[]) => [
  ...paragraphs.filter(isInBody),
  ...paragraphs.filter((paragraph) => !isInBody(paragraph)),
];

const marginsOf = (
  paragraphs: readonly SourceParagraph[],
  firstLine: number,
): Clause => {
  const lines = paragraphs
    .filter((paragraph) => !isInBody(paragraph))
    .map(readableText)
    .filter((text) => text !== "");
  return {
    heading: null,
    title: "",
    lines,
    numbers: lines.map(() => ""),
    firstLine,
  };
};

const bodyTexts = (paragraph: SourceParagraph): string[] => {
  if (!isInBody(paragraph)) {
    return [];
  }
  const { tableRow, text } = paragraph;
  return tableRow === undefined
    ? [text]
    : (tableRow.cells ?? []).flatMap((cell) =>
        cell.paragraphs.map((inCell) => inCell.text),
      );
};

/** The place of every line `clausesOf` reads, in its order. An open document
 *  holds each cell of a table row as a paragraph of its own. */
const placesOf = (
  paragraphs: readonly SourceParagraph[],
): (DocumentPlace | null)[] => {
  const seen = new Map<string, number>();
  const places: (DocumentPlace | null)[] = [];
  for (const paragraph of paragraphs) {
    let first: DocumentPlace | null = null;
    for (const one of bodyTexts(paragraph)) {
      const key = documentPlaceKey(one);
      if (key === "") {
        continue;
      }
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      first ??= { key, nth };
    }
    if (readableText(paragraph) !== "") {
      places.push(first);
    }
  }
  return places;
};

/** A line of a page header stands nowhere in the body: the last one before it
 *  that does, else the first one after. */
const nearestPlace = (
  places: readonly (DocumentPlace | null)[],
  line: number,
): DocumentPlace | null =>
  places.slice(0, line + 1).findLast((place) => place !== null) ??
  places.slice(line + 1).find((place) => place !== null) ??
  null;

const headingLine = ({ firstLine, heading }: Clause) =>
  heading === null ? firstLine : firstLine - 1;

/** A changed paragraph and the line of this version it is, or, for a dropped
 *  one, the line before the gap. */
type ChangedParagraph = {
  runs: VersionChangeRun[];
  line: number;
  /** As its paragraph shows it; a new number alone is no change. */
  number: string;
};

/** The paragraph as it reads in the document, with its number. */
const numberedRuns = ({
  number,
  runs,
}: ChangedParagraph): VersionChangeRun[] => {
  const first = runs.at(0);
  if (number === "" || first === undefined) {
    return runs;
  }
  return runs.length === 1
    ? [{ kind: first.kind, text: `${number}${first.text}` }]
    : [{ kind: "same", text: number }, ...runs];
};

type ClausePair =
  | { status: "edited" | "moved"; was: Clause; is: Clause }
  | { status: "added"; is: Clause }
  | { status: "removed"; was: Clause };

const titles = (clauses: readonly Clause[]) =>
  clauses.map(({ title }) => title);

const wordsOf = ({ lines }: Clause) =>
  new Set(
    lines
      .join(" ")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu),
  );

/** A clause under a new name keeps most of its words. */
const isRenamed = (was: Clause, is: Clause) => {
  const before = wordsOf(was);
  const after = wordsOf(is);
  let shared = 0;
  for (const word of before) {
    shared += after.has(word) ? 1 : 0;
  }
  return (
    before.size + after.size > 0 &&
    (2 * shared) / (before.size + after.size) > RENAMED_FROM
  );
};

/**
 * Finds each clause's counterpart by its title, in order; then clauses that
 * moved, then neighbours that were renamed. Comparing clause by clause keeps
 * a long document as quick and as exact as a short one.
 */
const pairClauses = (
  before: readonly Clause[],
  after: readonly Clause[],
): ClausePair[] => {
  const pairs: ClausePair[] = [];
  let was = 0;
  let is = 0;
  for (const part of Bun.diff.arrays(titles(before), titles(after))) {
    for (const _ of part.value) {
      const old = before[was];
      const now = after[is];
      if (part.removed && old !== undefined) {
        pairs.push({ status: "removed", was: old });
        was += 1;
      } else if (part.added && now !== undefined) {
        pairs.push({ status: "added", is: now });
        is += 1;
      } else if (old !== undefined && now !== undefined) {
        pairs.push({ status: "edited", was: old, is: now });
        was += 1;
        is += 1;
      }
    }
  }
  const removedByTitle = new Map<string, number>();
  for (const [at, pair] of pairs.entries()) {
    if (pair.status === "removed") {
      removedByTitle.set(pair.was.title, at);
    }
  }
  const taken = new Set<number>();
  const matched = pairs.map((pair, at): ClausePair => {
    if (pair.status !== "added") {
      return pair;
    }
    const from = removedByTitle.get(pair.is.title);
    const moved =
      from === undefined || taken.has(from) ? undefined : pairs[from];
    if (from !== undefined && moved?.status === "removed") {
      taken.add(from);
      return { status: "moved", was: moved.was, is: pair.is };
    }
    for (
      let near = at - 1;
      near >= 0 && at - near <= NEARBY_CLAUSES;
      near -= 1
    ) {
      const other = pairs[near];
      if (other?.status === "edited") {
        break;
      }
      if (
        other?.status === "removed" &&
        !taken.has(near) &&
        isRenamed(other.was, pair.is)
      ) {
        taken.add(near);
        return { status: "edited", was: other.was, is: pair.is };
      }
    }
    return pair;
  });
  return matched.filter((_, at) => !taken.has(at));
};

/** One entry per changed paragraph, in document order; `gapAt` is the line a
 *  dropped clause stood after. */
const changedParagraphs = (
  pair: ClausePair,
  gapAt: number,
): ChangedParagraph[] => {
  switch (pair.status) {
    case "added":
      return pair.is.lines.map((text, index) => ({
        runs: [{ kind: "ins", text }],
        line: pair.is.firstLine + index,
        number: pair.is.numbers[index] ?? "",
      }));
    case "removed":
      return pair.was.lines.map((text, index) => ({
        runs: [{ kind: "del", text }],
        line: gapAt,
        number: pair.was.numbers[index] ?? "",
      }));
    case "edited":
    case "moved": {
      const changed: ChangedParagraph[] =
        pair.was.title === pair.is.title
          ? []
          : [
              {
                runs: withWholePhrases(
                  buildWordDiffRuns(pair.was.title, pair.is.title),
                ),
                line: headingLine(pair.is),
                // The heading above shows it.
                number: "",
              },
            ];
      const was = pair.was.lines.join("\n");
      const is = pair.is.lines.join("\n");
      if (was === is) {
        return changed;
      }
      let line = pair.is.firstLine;
      let wasAt = 0;
      const numberHere = () => pair.is.numbers[line - pair.is.firstLine] ?? "";
      for (const segment of buildLineDiffSegments(was, is, "whole")) {
        switch (segment.kind) {
          case "changed":
            changed.push({
              runs: withWholePhrases(segment.runs),
              line,
              number: numberHere(),
            });
            line += 1;
            wasAt += 1;
            break;
          case "added":
            for (const text of segment.text.split("\n")) {
              changed.push({
                runs: [{ kind: "ins", text }],
                line,
                number: numberHere(),
              });
              line += 1;
            }
            break;
          case "removed":
            for (const text of segment.text.split("\n")) {
              changed.push({
                runs: [{ kind: "del", text }],
                line: Math.max(line - 1, headingLine(pair.is)),
                number: pair.was.numbers[wasAt] ?? "",
              });
              wasAt += 1;
            }
            break;
          case "unchanged": {
            const { length } = segment.text.split("\n");
            line += length;
            wasAt += length;
            break;
          }
          case "gap":
            return panic("A whole comparison leaves nothing out");
          default:
            segment satisfies never;
            return panic("Unhandled diff segment");
        }
      }
      return changed;
    }
    default:
      pair satisfies never;
      return panic("Unhandled clause pair");
  }
};

/** "je povinen" to "se zavazuje" is one edit, not one per word. */
const withWholePhrases = (
  runs: readonly VersionChangeRun[],
): VersionChangeRun[] => {
  const joined: VersionChangeRun[] = [];
  /** The edit being collected, and the spaces that may join the next one. */
  let removed = "";
  let inserted = "";
  let space = "";
  const close = () => {
    if (removed !== "") {
      joined.push({ kind: "del", text: removed });
    }
    if (inserted !== "") {
      joined.push({ kind: "ins", text: inserted });
    }
    if (space !== "") {
      joined.push({ kind: "same", text: space });
    }
    removed = "";
    inserted = "";
    space = "";
  };
  for (const { kind, text } of runs) {
    if (kind === "same") {
      if (/^\s+$/u.test(text) && removed + inserted !== "" && space === "") {
        space = text;
        continue;
      }
      close();
      joined.push({ kind, text });
      continue;
    }
    if (space !== "") {
      removed += removed === "" ? "" : space;
      inserted += inserted === "" ? "" : space;
      space = "";
    }
    if (kind === "del") {
      removed += text;
    } else {
      inserted += text;
    }
  }
  close();
  return joined;
};

type Replacement = { from: string; to: string };

/** The words an edit swaps, adds (`from` empty) or drops (`to` empty). */
const replacementAt = (
  runs: readonly VersionChangeRun[],
  index: number,
): Replacement | null => {
  const run = runs[index];
  const next = runs[index + 1];
  if (run === undefined || run.kind === "same") {
    return null;
  }
  // The pair is read at its first half.
  if (run.kind === "ins" && runs[index - 1]?.kind === "del") {
    return null;
  }
  const replacement =
    run.kind === "del"
      ? {
          from: run.text.trim(),
          to: next?.kind === "ins" ? next.text.trim() : "",
        }
      : { from: "", to: run.text.trim() };
  const { from, to } = replacement;
  // A lone "and" added in many places is many edits, not one decision.
  const isLoneWord = (from === "" || to === "") && !/\s/u.test(`${from}${to}`);
  return !isLoneWord &&
    [from, to].every((text) => text === "" || PHRASE.test(text))
    ? replacement
    : null;
};

const stems = (text: string) =>
  text
    .toLowerCase()
    .split(/\s+/u)
    .map((word) => (/\d/u.test(word) ? word : word.slice(0, STEM_LENGTH)))
    .join(" ");

/** Case endings and capitals do not make it another replacement. */
const replacementKey = ({ from, to }: Replacement) =>
  `${stems(from)}>${stems(to)}`;

const countEdits = (
  runs: readonly VersionChangeRun[],
  repeated: ReadonlyMap<string, unknown>,
) => {
  let edits = 0;
  let isInside = false;
  for (let index = 0; index < runs.length; index += 1) {
    const replacement = replacementAt(runs, index);
    if (replacement !== null && repeated.has(replacementKey(replacement))) {
      index += replacement.from !== "" && replacement.to !== "" ? 1 : 0;
      isInside = false;
      continue;
    }
    const isEdit =
      runs[index]?.kind !== "same" && runs[index]?.text.trim() !== "";
    if (isEdit && !isInside) {
      edits += 1;
    }
    isInside = isEdit;
  }
  return edits;
};

const figuresIn = (text: string) =>
  text.length <= FIGURE_MAX_LENGTH ? (text.match(/\d+/gu) ?? []).join(" ") : "";

const plainWordsIn = (text: string) =>
  new Set(text.toLowerCase().match(/(?<![\p{L}\d])\p{L}[\p{L}-]*/gu));

/**
 * "the 1st column" to "column 1" keeps its figure. At most one other word may
 * change with it, such as a month: "Schedule 2 that is also used in" to
 * "column 1 of an item of" is new wording.
 */
const isFigureReplaced = (from: string, to: string) => {
  const before = figuresIn(from);
  const after = figuresIn(to);
  if (before === "" || after === "" || before === after) {
    return false;
  }
  const old = plainWordsIn(from);
  const now = plainWordsIn(to);
  return old.difference(now).size <= 1 && now.difference(old).size <= 1;
};

const EDIT_RANK = { minor: 0, note: 1, wording: 2, figure: 3 } as const;
type EditRank = keyof typeof EDIT_RANK;

const clipped = ({ kind, text }: VersionChangeRun, end: "start" | "end") => ({
  kind,
  text:
    end === "end" ? text.slice(-EXCERPT_CHARS) : text.slice(0, EXCERPT_CHARS),
});

type FoundEdit = {
  runs: VersionChangeRun[];
  at: number;
  rank: EditRank;
  length: number;
};

const isMoreTelling = (edit: FoundEdit, than: FoundEdit) =>
  EDIT_RANK[edit.rank] === EDIT_RANK[than.rank]
    ? edit.rank !== "figure" && edit.length > than.length
    : EDIT_RANK[edit.rank] > EDIT_RANK[than.rank];

/**
 * Spaces and punctuation, but not inside or before a number: "1,000" and
 * "10,00" differ. Capitals stay, as a defined term is told by them.
 */
const SPACING_AND_PUNCTUATION =
  /(?<!\d)[.,:](?=\d)|[.,:](?!\d)|(?<!\d)\s|\s(?!\d)|[;!?"'“”„‘’‚«»\u00ad]|[-‐‑–—](?!\d)/gu;

const wordsAndFigures = (
  runs: readonly VersionChangeRun[],
  without: "ins" | "del",
) =>
  runs
    .filter(({ kind }) => kind !== without)
    .map(({ text }) => text)
    .join("")
    .replaceAll(SPACING_AND_PUNCTUATION, "");

/**
 * The edit that tells most, in a few words around it: the first figure
 * replaced by another, else the longest edit, and a note only when nothing
 * else changed.
 */
const excerptOf = (
  paragraphs: readonly ChangedParagraph[],
  repeated: ReadonlyMap<string, unknown>,
): { runs: VersionChangeRun[]; rank: EditRank | null } => {
  let shown: FoundEdit | null = null;
  for (const { runs } of paragraphs) {
    const isNote = ["ins", "del"].some((other) =>
      NOTE.test(
        runs
          .filter(({ kind }) => kind !== other)
          .map(({ text }) => text)
          .join("")
          .trim(),
      ),
    );
    const isMinor =
      wordsAndFigures(runs, "ins") === wordsAndFigures(runs, "del");
    for (const [at, run] of runs.entries()) {
      const replacement = replacementAt(runs, at);
      const isSecondHalf = run.kind === "ins" && runs[at - 1]?.kind === "del";
      if (
        run.kind === "same" ||
        isSecondHalf ||
        (replacement !== null && repeated.has(replacementKey(replacement)))
      ) {
        continue;
      }
      const next = runs[at + 1];
      const inserted = run.kind === "del" && next?.kind === "ins" ? next : null;
      const isFigure =
        inserted !== null && isFigureReplaced(run.text, inserted.text);
      const textRank = isFigure ? "figure" : "wording";
      const wordedRank = isNote ? "note" : textRank;
      const edit: FoundEdit = {
        runs,
        at,
        rank: isMinor ? "minor" : wordedRank,
        length: run.text.length + (inserted?.text.length ?? 0),
      };
      if (shown === null || isMoreTelling(edit, shown)) {
        shown = edit;
      }
    }
  }
  if (shown === null) {
    return { runs: [], rank: null };
  }
  const { runs, at, rank } = shown;
  const before = runs[at - 1];
  return {
    rank,
    runs: [
      ...(before?.kind === "same" ? [clipped(before, "end")] : []),
      ...runs.slice(at, at + 3).map((run) => clipped(run, "start")),
    ],
  };
};

type ComparedClause = {
  area: VersionChangeArea;
  pair: ClausePair;
  paragraphs: ChangedParagraph[];
  /** Where the clause starts in this version, or stood before. */
  line: number;
};

const comparedClauses = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
) => {
  const before = clausesOf(previous.filter(isInBody));
  const after = clausesOf(next.filter(isInBody));
  const unit: VersionChanges["unit"] =
    Math.max(before.length, after.length) > MIN_HEADINGS
      ? "clause"
      : "paragraph";
  let gapAt = 0;
  const inBody = pairClauses(before, after).map((pair): ComparedClause => {
    const paragraphs = changedParagraphs(pair, gapAt);
    if (!("is" in pair)) {
      return { area: "body", pair, paragraphs, line: gapAt };
    }
    gapAt = Math.max(0, pair.is.firstLine + pair.is.lines.length - 1);
    return { area: "body", pair, paragraphs, line: headingLine(pair.is) };
  });
  const bodyLines = placesOf(next.filter(isInBody)).length;
  const margins: ClausePair = {
    status: "edited",
    was: marginsOf(previous, 0),
    is: marginsOf(next, bodyLines),
  };
  const inMargins: ComparedClause = {
    area: "margins",
    pair: margins,
    paragraphs: changedParagraphs(margins, bodyLines),
    line: bodyLines,
  };
  // Nothing names the parts of a text without headings, so each paragraph
  // stands alone.
  const clauses =
    unit === "clause"
      ? inBody
      : inBody.flatMap(({ pair, paragraphs }) =>
          paragraphs.map((paragraph): ComparedClause => ({
            area: "body",
            pair,
            paragraphs: [paragraph],
            line: paragraph.line,
          })),
        );
  return { unit, clauses: [...clauses, inMargins] };
};

type VersionChangeSectionText = {
  paragraphs: { runs: VersionChangeRun[]; place: DocumentPlace | null }[];
  paragraphCount: number;
};

/** The full text of one section `buildVersionChanges` told about. */
export const readVersionChangeSection = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  index: number,
): VersionChangeSectionText | null => {
  const clause = comparedClauses(previous, next).clauses.at(index);
  if (clause === undefined) {
    return null;
  }
  const places = placesOf(bodyFirst(next));
  return {
    paragraphs: clause.paragraphs
      .slice(0, MAX_SECTION_PARAGRAPHS)
      .map((paragraph) => ({
        runs: numberedRuns(paragraph),
        place:
          clause.area === "body" ? nearestPlace(places, paragraph.line) : null,
      })),
    paragraphCount: clause.paragraphs.length,
  };
};

export const buildVersionChanges = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
): VersionChanges => {
  const { unit, clauses } = comparedClauses(previous, next);

  const replacements = new Map<string, RepeatedReplacement>();
  for (const { area, paragraphs } of clauses) {
    // One header stored for several sections is one edit, not many.
    for (const { runs } of area === "body" ? paragraphs : []) {
      for (const index of runs.keys()) {
        const replacement = replacementAt(runs, index);
        if (replacement === null) {
          continue;
        }
        const key = replacementKey(replacement);
        const known = replacements.get(key);
        replacements.set(key, {
          // The shortest form is the closest to the word itself.
          ...(known !== undefined &&
          known.from.length + known.to.length <=
            replacement.from.length + replacement.to.length
            ? { from: known.from, to: known.to }
            : replacement),
          count: (known?.count ?? 0) + 1,
        });
      }
    }
  }
  const repeated = new Map(
    [...replacements].filter(([, { count }]) => count >= REPEATED_FROM),
  );

  const places = placesOf(bodyFirst(next));
  const sections = clauses.flatMap((clause, index): VersionChangeSection[] => {
    const { area, line, pair, paragraphs } = clause;
    let edits = 0;
    for (const { runs } of paragraphs) {
      edits += countEdits(runs, repeated);
    }
    const { status } = pair;
    if (status === "edited" && edits === 0) {
      return [];
    }
    const { runs: excerpt, rank } = excerptOf(paragraphs, repeated);
    const wordedAs = rank === "figure" ? "figure" : "wording";
    const editKind =
      area === "margins" || rank === "minor" ? "minor" : wordedAs;
    return [
      {
        index,
        area,
        heading:
          unit === "clause"
            ? ("is" in pair ? pair.is : pair.was).heading
            : null,
        status,
        kind: status === "edited" ? editKind : "clause",
        edits,
        // "Moved" says more than the note about it.
        excerpt:
          status === "moved" && (rank === "note" || rank === "minor")
            ? []
            : excerpt,
        place:
          area === "body"
            ? nearestPlace(places, paragraphs.at(0)?.line ?? line)
            : null,
      },
    ];
  });
  const inBody = sections.filter(({ area }) => area === "body");
  return {
    unit,
    sections: [
      ...inBody.slice(0, MAX_SECTIONS),
      ...sections.filter(({ area }) => area === "margins"),
    ],
    changedCount: inBody.length,
    sectionCount:
      unit === "clause"
        ? clauses.filter(({ pair }) =>
            "is" in pair ? pair.is.heading !== null : true,
          ).length
        : next.filter(
            (paragraph) => isInBody(paragraph) && paragraph.text.trim() !== "",
          ).length,
    repeated: [...repeated.values()]
      .toSorted((a, b) => b.count - a.count)
      .slice(0, MAX_REPEATED),
  };
};
