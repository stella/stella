/**
 * What one version changed, told by clause: which clauses are new, gone or
 * edited, how many edits each holds, and which single word was replaced
 * throughout. A negotiation round holds hundreds of edits; the clauses are
 * the level a reader can take in. Counts cover the whole document.
 */

import { panic } from "better-result";

import { documentPlaceKey } from "@stll/api-contract/document-place";
import type {
  CountedDocumentPlace,
  DocumentPlace,
} from "@stll/api-contract/document-place";
import {
  findSearchMatchRanges,
  foldSearchMatchText,
  hasFoldedSearchMatch,
  normalizeUnicode,
} from "@stll/text-normalize";
import type { SearchMatchRange } from "@stll/text-normalize";

import {
  isMonthName,
  isRenumbered,
  isTypedList,
  numberingOf,
  paragraphNumber,
} from "@/api/lib/entity-versions/version-change-numbering";
import type {
  DocumentNumbering,
  ParagraphNumber,
} from "@/api/lib/entity-versions/version-change-numbering";
import { buildLineDiffSegments, buildWordDiffRuns } from "@/api/lib/text-diff";
import type { VersionDiffRun } from "@/api/lib/text-diff";

const HEADING_MAX_LENGTH = 90;
/** "5. Odpovědnost", "§ 12 Smluvní pokuta", "Článek 3 Cena", "Article 4. Term" */
const NUMBERED_HEADING =
  /^(?:(?:§|\p{L}{2,8}\.?)\s*)?(?:\d+(?:\.\d+)*|[IVXLC]+)[.)]?\s+\p{Lu}/u;
/** A replacement seen this often is one decision, not many edits. */
const REPEATED_FROM = 5;
/** Two forms of one word share this much, and differ by this much. */
const SHARED_LETTERS = 5;
const ENDING_MAX_LENGTH = 3;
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
const MAX_FOUND_SECTIONS = 100;
/** A longer replacement is a rewritten sentence, whatever digits it holds. */
const FIGURE_MAX_LENGTH = 60;
const BRACKETED = /^[”“"\s]*\[.*\][.\s]*$/u;
/** What an editor's note says was done to the text, by the word's stem. */
const EDITORIAL =
  /(?<!\p{L})(?:amend|insert|delet|repeal|substitut|renumber|omitted|gazette|novel|vlož|zruš|změn|doplněn|doplnen|zmenen|geändert|eingefügt|aufgehoben|neu gefasst|modifié|inséré|abrog|derogad|modificad|añadid|inserid|revogad|modificat|inserit|uchylon|zmienion|dodan|módosít|hatályon)/iu;
const AMOUNT =
  /\p{Sc}|[%‰]|\d[\s.,-]{0,3}(?:Kč|\p{Lu}{3}(?!\p{L}))|\p{Lu}{3}\s?\d/u;
/** "[Rule 4 amended 2013]": an editor's note about the text, not the text.
 *  Brackets alone say nothing: "[The cap is EUR 1,000,000.]" is a term. */
const isEditorsNote = (text: string) =>
  BRACKETED.test(text) && EDITORIAL.test(text) && !AMOUNT.test(text);
const isEditorialWord = (word: string) => EDITORIAL.test(word);
const PHRASE = /^[\p{L}\d]+(?: [\p{L}\d]+){0,7}$/u;

export type VersionChangeRun = VersionDiffRun;

type VersionChangeStatus = "edited" | "added" | "removed" | "moved";

/** What a reader looks for first: whole clauses, then figures, then wording;
 *  last what moves no word, and the page's header and footer. */
export type VersionChangeKind = "clause" | "figure" | "wording" | "minor";

/** The header and footer repeat on every page and name no clause; neither do
 *  the footnotes and endnotes. `numbers` holds the paragraphs of the body whose
 *  typed number came or went while their list stayed, told once for all. */
type VersionChangeArea = "body" | "numbers" | "margins" | "notes";

/** A paragraph of this version. Where `twins` of its paragraphs say the same,
 *  a document open now that holds another number of them was edited since:
 *  `nth` may then lead to the wrong one. */
export type VersionChangePlace = CountedDocumentPlace;

export type VersionChangeSection = {
  /** Names the clause within this comparison. */
  index: number;
  area: VersionChangeArea;
  /** Null for text above the first heading, and outside the body. */
  heading: string | null;
  status: VersionChangeStatus;
  kind: VersionChangeKind;
  /** Places edited, without the repeated replacements. None in notes that
   *  differ but could not be read. */
  edits: number;
  /** The telling edit with the words around it. */
  excerpt: VersionChangeRun[];
  /** Where its first changed paragraph stands in this version; for a dropped
   *  one, what stands before the gap. Null where the body has no text. */
  place: VersionChangePlace | null;
};

type RepeatedReplacement = {
  from: string;
  to: string;
  /** How often it was made, in all its forms. */
  count: number;
  /** Every other pair counted here, as written and the most frequent first.
   *  Spelling alone cannot tell a form of a word from another word. */
  others: { from: string; to: string }[];
};

export type VersionChanges = {
  /** What `sections` are: a text without headings is told by paragraph. */
  unit: "clause" | "paragraph";
  /** At most `MAX_SECTIONS` of the body, in document order, then typed
   *  numbers, the margins and the notes, one section each. */
  sections: VersionChangeSection[];
  /** Changed sections of the body in all. */
  changedCount: number;
  /** Sections in this version, and those it removed; the text above the first
   *  heading is one. */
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
const CELL_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["&#124;", "|"],
  ["&#32;", " "],
  ["&#9;", " "],
]);

/** The reader writes a table row as "| Calves | $4.51 |". */
const cellsOf = (row: string) =>
  row
    .replaceAll("<br>", " ")
    .replace(/^\s*\|/u, "")
    .replace(/\|\s*$/u, "")
    .split("|")
    .map((cell) =>
      cell
        .replaceAll(
          /&#(?:124|32|9);/gu,
          (escape) => CELL_ESCAPES.get(escape) ?? "",
        )
        .trim(),
    );

/** What a reader sees of a paragraph. */
type Reading = {
  text: string;
  /** The same row with its empty cells, where a text moved a column. */
  spaced: string;
  /** Which cells of a row hold the text; nothing for a paragraph. */
  columns: string;
};

const plain = (text: string) => text.replace(/\s+/gu, " ").trim();

const readingOf = ({ text, tableRow }: SourceParagraph): Reading => {
  if (tableRow === undefined) {
    return { text: plain(text), spaced: plain(text), columns: "" };
  }
  const cells = cellsOf(text);
  const filled = cells.flatMap((cell, column) => (cell === "" ? [] : [column]));
  return {
    text: plain(cells.filter((cell) => cell !== "").join(CELL_SEPARATOR)),
    spaced: plain(
      cells.slice(0, (filled.at(-1) ?? -1) + 1).join(CELL_SEPARATOR),
    ),
    columns: filled.join(","),
  };
};

/** Rows only a Markdown table needs: "| --- | --- |" and an empty header. */
const isInDocument = ({ tableRow }: SourceParagraph) =>
  tableRow === undefined ||
  (tableRow.kind !== "delimiter" && tableRow.kind !== "syntheticHeader");

/** Word keeps a style's id in the language it was made in, without the
 *  letters beyond ASCII ("Überschrift 1" is "berschrift1"), and where none
 *  are left, as in Cyrillic, as the level alone. */
const HEADING_STYLE =
  /heading|nadpis|title|^(?:ü?berschrift|titre|t[ií]?tulo|titolo|titlu|kop|nag(?:łó)?wek|rubrik|overskrift|otsikko|c[ií]?msor|baş?lı?k|naslov|antra(?:štė|t)|virsraksts|pealkiri)[\s_-]?[1-9]$|^[1-9]$/iu;
const isHeading = (
  { style, bold }: SourceParagraph,
  text: string,
  title: string,
) => {
  if (
    text.length > HEADING_MAX_LENGTH ||
    BRACKETED.test(text) ||
    !/\p{L}{2}/u.test(text) ||
    /[.,;:!?…]$/u.test(text) ||
    /^\p{Ll}/u.test(title)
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

/** One paragraph with text. */
type Line = {
  reading: Reading;
  /** Without its number: what stays as paragraphs come and go. */
  body: string;
  /** What `body` left out: "(a) ", or nothing. */
  number: string;
  /** Its place among all lines of the text. */
  at: number;
};

type Clause = {
  heading: Line | null;
  lines: readonly Line[];
};

type VersionLines = { clauses: Clause[]; numbering: DocumentNumbering };

type HeadingUse = "clauses" | "paragraphs";

const clausesOf = (
  paragraphs: readonly SourceParagraph[],
  headings: HeadingUse,
): VersionLines => {
  const clauses: { heading: Line | null; lines: Line[] }[] = [
    { heading: null, lines: [] },
  ];
  const numbers: {
    number: ParagraphNumber | null;
    role: "heading" | "body";
  }[] = [];
  for (const paragraph of paragraphs) {
    const reading = readingOf(paragraph);
    const { columns, text } = reading;
    if (text === "") {
      continue;
    }
    const found = paragraphNumber(text)?.text ?? "";
    const isClause =
      headings === "clauses" &&
      // "3. Notification · $307.50" is a numbered row of a table.
      !columns.includes(",") &&
      isHeading(paragraph, text, text.slice(found.length));
    // What a table cell starts with is its text. A clause is still known by
    // its name alone.
    const number = columns === "" ? paragraphNumber(text) : null;
    const shown = isClause ? found : (number?.text ?? "");
    const line: Line = {
      reading,
      body: text.slice(shown.length),
      number: shown,
      at: numbers.length,
    };
    numbers.push({ number, role: isClause ? "heading" : "body" });
    if (isClause) {
      clauses.push({ heading: line, lines: [] });
    } else {
      clauses.at(-1)?.lines.push(line);
    }
  }
  return { clauses, numbering: numberingOf(numbers) };
};

const titleOf = ({ heading }: Clause) => heading?.body ?? "";

/** A text that left its column for another says something else. */
const isInOtherColumn = (was: Line, is: Line) =>
  was.reading.columns !== "" &&
  is.reading.columns !== "" &&
  was.reading.columns !== is.reading.columns;

/** Whether two paragraphs with one wording also agree on their numbers and,
 *  in a table, on their columns. */
type LinesAgree = (was: Line, is: Line) => boolean;

type Matching = {
  agree: LinesAgree;
  /** New line to old, where a list lost or got its typed numbers. */
  typed: Map<Line, Line>;
};

/** One paragraph of both versions, whose clause says nothing of its number. */
const settle = ({ typed }: Matching, was: Line, is: Line) => {
  if ((was.number === "") !== (is.number === "")) {
    typed.set(is, was);
  }
};

const linesAgree =
  (before: DocumentNumbering, after: DocumentNumbering): LinesAgree =>
  (was, is) => {
    if (isInOtherColumn(was, is)) {
      return false;
    }
    if (was.number === is.number) {
      return true;
    }
    const old = before.placeOf(was.at);
    const now = after.placeOf(is.at);
    if (old !== null && now !== null) {
      return isRenumbered(old, now);
    }
    return (
      (was.number === "" && now !== null && isTypedList(now, before)) ||
      (is.number === "" && old !== null && isTypedList(old, after))
    );
  };

const areaOf = ({ source }: SourceParagraph): VersionChangeArea => {
  switch (source) {
    case undefined:
    case "body":
      return "body";
    case NOTE_SOURCE:
      return "notes";
    default:
      return "margins";
  }
};

/** Text that names no clause is compared as it reads. */
const plainClause = (
  paragraphs: readonly SourceParagraph[],
  area: VersionChangeArea,
  at: number,
): Clause => ({
  heading: null,
  lines: paragraphs
    .filter(
      (paragraph) => areaOf(paragraph) === area && isInDocument(paragraph),
    )
    .map(readingOf)
    .filter(({ text }) => text !== "")
    .map((reading) => ({ reading, body: reading.text, number: "", at })),
});

const bodyTexts = ({ tableRow, text }: SourceParagraph): string[] => {
  if (tableRow === undefined) {
    return [text];
  }
  const { cells = [] } = tableRow;
  return cells.flatMap((cell) => cell.paragraphs.map((inCell) => inCell.text));
};

/** The place of every line `clausesOf` reads, in its order. An open document
 *  holds each cell of a table row as a paragraph of its own. A line that
 *  stands nowhere takes the last place before it, else the first one after. */
const placesOf = (
  body: readonly SourceParagraph[],
): (VersionChangePlace | null)[] => {
  const seen = new Map<string, number>();
  const places: (DocumentPlace | null)[] = [];
  let before: DocumentPlace | null = null;
  for (const paragraph of body) {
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
    if (readingOf(paragraph).text !== "") {
      before = first ?? before;
      places.push(before);
    }
  }
  const firstPlace = places.find((place) => place !== null) ?? null;
  return places.map((place) => {
    const near = place ?? firstPlace;
    return near === null ? null : { ...near, twins: seen.get(near.key) ?? 1 };
  });
};

/** A changed paragraph and the line of this version it is, or, for a dropped
 *  one, the line before the gap. */
type ChangedParagraph = {
  runs: VersionChangeRun[];
  /** Only its list label differs: told, but it says little. */
  isRelabelled?: boolean;
  line: number;
  /** As its paragraph shows it; a number that only moved is no change. */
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

const wordsOf = ({ lines }: Clause) =>
  new Set(
    lines
      .map(({ body }) => body)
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
  for (const part of Bun.diff.arrays(before.map(titleOf), after.map(titleOf))) {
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
      removedByTitle.set(titleOf(pair.was), at);
    }
  }
  const taken = new Set<number>();
  const matched = pairs.map((pair, at): ClausePair => {
    if (pair.status !== "added") {
      return pair;
    }
    const from = removedByTitle.get(titleOf(pair.is));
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

/** The lines of `lines` that `others` holds too, in the same order, each with
 *  the one it is. */
const sharedLines = (
  lines: readonly Line[],
  others: readonly Line[],
  agree: LinesAgree,
): Map<Line, Line> => {
  const shared = new Map<Line, Line>();
  let at = 0;
  let other = 0;
  for (const { added, removed, value } of Bun.diff.arrays(
    lines.map(({ body }) => body),
    others.map(({ body }) => body),
  )) {
    for (const _ of value) {
      const line = lines[at];
      const same = others[other];
      if (
        !added &&
        !removed &&
        line !== undefined &&
        same !== undefined &&
        agree(line, same)
      ) {
        shared.set(line, same);
      }
      at += added ? 0 : 1;
      other += removed ? 0 : 1;
    }
  }
  return shared;
};

const withoutLines = (
  clause: Clause,
  gone: { has: (line: Line) => boolean },
): Clause => ({
  heading: clause.heading,
  lines: clause.lines.filter((line) => !gone.has(line)),
});

const linesWithHeading = ({ heading, lines }: Clause) =>
  heading === null ? lines : [heading, ...lines];

/**
 * A heading put into a clause takes the paragraphs below it along, and a
 * dropped one hands them to the clause above. They did not change, so neither
 * clause tells them.
 */
const withCarriedLines = (
  pairs: readonly ClausePair[],
  matching: Matching,
): ClausePair[] => {
  const { agree } = matching;
  const settled: ClausePair[] = [];
  let at = 0;
  while (at < pairs.length) {
    const anchor = pairs[at];
    at += 1;
    if (anchor === undefined) {
      break;
    }
    if (anchor.status === "added" || anchor.status === "removed") {
      settled.push(anchor);
      continue;
    }
    const followers: (ClausePair & { status: "added" | "removed" })[] = [];
    for (
      let next = pairs[at];
      next?.status === "added" || next?.status === "removed";
      next = pairs[at]
    ) {
      followers.push(next);
      at += 1;
    }
    if (followers.length === 0) {
      settled.push(anchor);
      continue;
    }
    const stayed = sharedLines(anchor.was.lines, anchor.is.lines, agree);
    const stayedNow = new Set(stayed.values());
    // Old line to new line, for what now stands below a new heading, and for
    // what stood below one that is gone.
    const handedOn = sharedLines(
      withoutLines(anchor.was, stayed).lines,
      followers.flatMap((pair) =>
        pair.status === "added" ? linesWithHeading(pair.is) : [],
      ),
      agree,
    );
    const takenIn = sharedLines(
      followers.flatMap((pair) =>
        pair.status === "removed" ? linesWithHeading(pair.was) : [],
      ),
      withoutLines(anchor.is, stayedNow).lines,
      agree,
    );
    for (const [was, is] of [...handedOn, ...takenIn]) {
      settle(matching, was, is);
    }
    const wasOf = new Map([...handedOn].map(([was, is]) => [is, was]));
    settled.push({
      status: anchor.status,
      was: withoutLines(anchor.was, handedOn),
      is: withoutLines(anchor.is, new Set(takenIn.values())),
    });
    for (const pair of followers) {
      if (pair.status === "added") {
        const heading =
          pair.is.heading === null ? undefined : wasOf.get(pair.is.heading);
        const old = pair.is.lines
          .map((line) => wasOf.get(line))
          .filter((line) => line !== undefined);
        settled.push(
          // The heading was there, only not as one.
          heading === undefined
            ? { status: "added", is: withoutLines(pair.is, wasOf) }
            : { status: "edited", was: { heading, lines: old }, is: pair.is },
        );
        continue;
      }
      const rest = withoutLines(pair.was, takenIn);
      const isHeadingKept =
        pair.was.heading !== null && takenIn.has(pair.was.heading);
      if (!isHeadingKept || rest.lines.length > 0) {
        settled.push({ status: "removed", was: rest });
      }
    }
  }
  return settled;
};

type ChangedParagraphsOptions = {
  pair: ClausePair;
  /** The line a dropped clause stood after. */
  gapAt: number;
  matching: Matching;
  isOver: () => boolean;
};

/** "(b)", never a figure, or no label at all. */
const LETTER_LABEL_OR_NONE = /^(?:\(?\p{Ll}+\))?$/u;
/** "2.", "2)", "(2)"; "2.1" and "Section 2." can be more than that. */
const DIGIT_LABEL = /^(?:\d+\.|\(?\d+\p{Ll}{0,2}\))$/u;

/** A paragraph with the one before and the one after it in its clause. */
type PlacedLine = { line: Line; beside: readonly Line[] };

const placedLine = (lines: readonly Line[], index: number, line: Line) => ({
  line,
  beside: [lines[index - 1], lines[index + 1]]
    .filter((near) => near !== undefined)
    // What moved to another clause is missing between two lines.
    .filter((near) => Math.abs(near.at - line.at) === 1),
});

const labelOf = ({ number }: Line) => number.trim();
const labelShape = (line: Line) => labelOf(line).replace(/\d+\p{Ll}*/u, "0");

const isListed = ({ beside, line }: PlacedLine) =>
  beside.some((near) => labelShape(near) === labelShape(line));

/** "(2)" became "(1)" as the "(1)" beside it went, with no list left to see. */
const hasTakenLabel = (from: PlacedLine, to: PlacedLine) =>
  from.beside.some((near) => labelOf(near) === labelOf(to.line)) &&
  labelShape(from.line) === labelShape(to.line);

/** Whether only the list label differs. A digit alone can be a figure ("15.
 *  den"), so it takes a list around it to call it a label. */
const differsInLabel = (was: PlacedLine, is: PlacedLine): boolean => {
  const labels = [labelOf(was.line), labelOf(is.line)];
  if (was.line.body !== is.line.body || labels[0] === labels[1]) {
    return false;
  }
  if (labels.every((label) => LETTER_LABEL_OR_NONE.test(label))) {
    return true;
  }
  return (
    labels.every(
      (label) => DIGIT_LABEL.test(label) || LETTER_LABEL_OR_NONE.test(label),
    ) &&
    ((isListed(was) && isListed(is)) ||
      hasTakenLabel(was, is) ||
      hasTakenLabel(is, was))
  );
};

/** What changed in one paragraph: with its number, unless that only moved. */
const changedLine = (
  was: Line,
  is: Line,
  matching: Matching,
): ChangedParagraph => {
  if (matching.agree(was, is)) {
    settle(matching, was, is);
    return {
      runs: withWholePhrases(buildWordDiffRuns(was.body, is.body)),
      line: is.at,
      number: is.number,
    };
  }
  if (isInOtherColumn(was, is)) {
    return {
      runs: withWholePhrases(
        buildWordDiffRuns(was.reading.spaced, is.reading.spaced),
      ),
      line: is.at,
      number: "",
    };
  }
  const numbers: VersionChangeRun[] = [
    { kind: "del", text: was.number },
    { kind: "ins", text: is.number },
  ];
  return {
    runs: withWholePhrases([
      ...numbers.filter(({ text }) => text !== ""),
      ...buildWordDiffRuns(was.body, is.body),
    ]),
    line: is.at,
    number: "",
  };
};

/** One entry per changed paragraph, in document order. */
const changedParagraphs = ({
  gapAt,
  isOver,
  matching,
  pair,
}: ChangedParagraphsOptions): ChangedParagraph[] => {
  const { agree } = matching;
  switch (pair.status) {
    case "added":
      return pair.is.lines.map(({ at, body, number }) => ({
        runs: [{ kind: "ins", text: body }],
        line: at,
        number,
      }));
    case "removed":
      return pair.was.lines.map(({ body, number }) => ({
        runs: [{ kind: "del", text: body }],
        line: gapAt,
        number,
      }));
    case "edited":
    case "moved": {
      const old = pair.was.heading;
      const now = pair.is.heading;
      const changed: ChangedParagraph[] = [];
      if (old !== null && now !== null) {
        if (old.body === now.body && agree(old, now)) {
          settle(matching, old, now);
        } else {
          // The heading above shows its number.
          changed.push({ ...changedLine(old, now, matching), number: "" });
        }
      }
      const wasLines = pair.was.lines;
      const isLines = pair.is.lines;
      let wasAt = 0;
      let isAt = 0;
      /** The next lines, which both hold with the same wording. */
      const passShared = (count: number) => {
        for (let index = 0; index < count; index += 1) {
          const was = wasLines[wasAt];
          const is = isLines[isAt];
          if (was !== undefined && is !== undefined) {
            if (agree(was, is)) {
              settle(matching, was, is);
            } else {
              changed.push({
                ...changedLine(was, is, matching),
                isRelabelled: differsInLabel(
                  placedLine(wasLines, wasAt, was),
                  placedLine(isLines, isAt, is),
                ),
              });
            }
          }
          wasAt += 1;
          isAt += 1;
        }
      };
      const segments = buildLineDiffSegments(
        wasLines.map(({ body }) => body).join("\n"),
        isLines.map(({ body }) => body).join("\n"),
        "whole",
        isOver,
      );
      if (segments.length === 0) {
        passShared(Math.min(wasLines.length, isLines.length));
      }
      for (const segment of segments) {
        switch (segment.kind) {
          case "changed": {
            const was = wasLines[wasAt];
            const is = isLines[isAt];
            if (was !== undefined && is !== undefined) {
              changed.push(changedLine(was, is, matching));
            }
            wasAt += 1;
            isAt += 1;
            break;
          }
          case "added":
            for (const text of segment.text.split("\n")) {
              const is = isLines[isAt];
              changed.push({
                runs: [{ kind: "ins", text }],
                line: is?.at ?? gapAt,
                number: is?.number ?? "",
              });
              isAt += 1;
            }
            break;
          case "removed":
            for (const text of segment.text.split("\n")) {
              changed.push({
                runs: [{ kind: "del", text }],
                line: isLines[isAt - 1]?.at ?? now?.at ?? 0,
                number: wasLines[wasAt]?.number ?? "",
              });
              wasAt += 1;
            }
            break;
          case "unchanged":
            passShared(1 + (segment.text.match(/\n/gu)?.length ?? 0));
            break;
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

/** A replacement exactly as written: "services" to "Services" is one, and its
 *  opposite another. */
const replacementKey = ({ from, to }: Replacement) =>
  JSON.stringify([from, to]);

/** The replacements told once for the whole text, by `replacementKey`. */
type ToldOnce = ReadonlySet<string>;

const FINAL_VOWEL = /^[aeiouyаеёиоуыэюяіїєαεηιουω]$/u;
const isFinalVowel = (letter: string) =>
  FINAL_VOWEL.test(normalizeUnicode(letter, "NFD").slice(0, 1));

/** "seven" and "seventy" differ as an ending does, yet by ten times. */
const NUMERALS: ReadonlySet<string> = new Set([
  ...["seven", "eight"],
  ...["jeden", "devět", "deväť", "sedem", "siedem", "osiem"],
]);

/** "Provider" and "Providers", "smlouva" and "smlouvy", but never "Licensor"
 *  and "Licensee": in doubt they are two words, and each is told. */
const isSameWord = (one: string, other: string): boolean => {
  if (one === other) {
    return true;
  }
  const [short, long] =
    one.length <= other.length ? [one, other] : [other, one];
  if (!/^\p{L}+$/u.test(long) || NUMERALS.has(short)) {
    return false;
  }
  if (long.startsWith(short)) {
    return (
      short.length >= SHARED_LETTERS &&
      long.length - short.length <= ENDING_MAX_LENGTH
    );
  }
  return (
    short.length === long.length &&
    short.length > SHARED_LETTERS &&
    short.slice(0, -1) === long.slice(0, -1) &&
    isFinalVowel(short.slice(-1)) &&
    isFinalVowel(long.slice(-1))
  );
};

const wordsIn = (text: string) => text.toLowerCase().split(/\s+/u);

const isSamePhrase = (one: string, other: string) => {
  const words = wordsIn(one);
  const others = wordsIn(other);
  return (
    words.length === others.length &&
    words.every((word, at) => isSameWord(word, others[at] ?? ""))
  );
};

/** What all forms of one word share, to look for them only among these. */
const openingOf = (text: string) =>
  wordsIn(text)
    .map((word) => word.slice(0, SHARED_LETTERS))
    .join(" ");

const countEdits = (runs: readonly VersionChangeRun[], toldOnce: ToldOnce) => {
  let edits = 0;
  let isInside = false;
  let isRepeated = false;
  for (let index = 0; index < runs.length; index += 1) {
    const replacement = replacementAt(runs, index);
    if (replacement !== null && toldOnce.has(replacementKey(replacement))) {
      index += replacement.from !== "" && replacement.to !== "" ? 1 : 0;
      isInside = false;
      isRepeated = true;
      continue;
    }
    const isEdit =
      runs[index]?.kind !== "same" && runs[index]?.text.trim() !== "";
    if (isEdit && !isInside) {
      edits += 1;
    }
    isInside = isEdit;
  }
  // "5 %" to "5%": spaces count where nothing else in the paragraph changed.
  return edits === 0 &&
    !isRepeated &&
    runs.some(({ kind, text }) => kind !== "same" && text !== "")
    ? 1
    : edits;
};

/** Each number with its sign and a decimal point before it: ".5" is not 5. */
const FIGURE =
  /(?:(?<![\p{L}\d])[-‐‑–—−+]\s?(?=[.,]?\d))?(?:(?<![\p{L}\d.,])[.,](?=\d))?\d+/gu;
const figuresIn = (text: string) =>
  text.length <= FIGURE_MAX_LENGTH
    ? Array.from(text.matchAll(FIGURE), ([figure]) => figure)
        .map((figure) => figure.replace(/\s/gu, "").replace(/^[‐‑–—−]/u, "-"))
        .join(" ")
    : "";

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

/** "5 %" to "- 5 %", ".5" to "5": a sign or a point makes another figure. */
const isSignOrPoint = (
  changed: readonly VersionChangeRun[],
  following: VersionChangeRun | undefined,
) =>
  changed.every(({ text }) => /^[-‐‑–—−+.,]$/u.test(text.trim())) &&
  following?.kind === "same" &&
  /^\s*[.,]?\d/u.test(following.text);

/** "30 dnů" in brackets is a term; "Rule 4 amended 2013" counts nothing, nor
 *  does "Sch. 3 cl. 39". */
const isQuantity = (
  changed: readonly VersionChangeRun[],
  following: VersionChangeRun | undefined,
) =>
  changed.some(({ text }) =>
    Array.from(
      `${text}${following?.kind === "same" ? following.text : ""}`.matchAll(
        /\d\s?(?!\p{Ll}+\.\s?\d)(\p{Ll}+)/gu,
      ),
      ({ index, 1: word = "" }) => ({ index, word }),
    ).some(
      ({ index, word }) =>
        index < text.length && !isEditorialWord(word) && !isMonthName(word),
    ),
  );

const EDIT_RANK = {
  label: 0,
  minor: 1,
  note: 2,
  wording: 3,
  figure: 4,
} as const;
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
 * Spaces and punctuation, but nothing that makes a number: "1,000" and
 * "10,00" differ, as do ".5" and "5", or "- 5" and "5". Capitals stay, as a
 * defined term is told by them.
 */
const SPACING_AND_PUNCTUATION =
  /(?<=\p{Ll})[.,:](?=\d)|[.,:](?!\d)|(?<!\d)\s|\s(?!\d)|[;!?"'“”„‘’‚«»\u00ad]|(?<!\d\s?)[-‐‑–—](?!\s?[.,]?\d)/gu;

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
  toldOnce: ToldOnce,
): { runs: VersionChangeRun[]; rank: Exclude<EditRank, "label"> | null } => {
  let shown: FoundEdit | null = null;
  for (const { isRelabelled, runs } of paragraphs) {
    const isNote = ["ins", "del"].some((other) =>
      isEditorsNote(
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
        (replacement !== null && toldOnce.has(replacementKey(replacement)))
      ) {
        continue;
      }
      const next = runs[at + 1];
      const inserted = run.kind === "del" && next?.kind === "ins" ? next : null;
      const edited = inserted === null ? [run] : [run, inserted];
      const following = runs[at + edited.length];
      const isFigure =
        (inserted !== null && isFigureReplaced(run.text, inserted.text)) ||
        isSignOrPoint(edited, following);
      const textRank = isFigure ? "figure" : "wording";
      const wordedRank =
        isNote && !(isFigure && isQuantity(edited, following))
          ? "note"
          : textRank;
      const textualRank = isMinor ? "minor" : wordedRank;
      const edit: FoundEdit = {
        runs,
        at,
        rank: isRelabelled === true ? "label" : textualRank,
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
    rank: rank === "label" ? "minor" : rank,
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

/** What a footnote or endnote is marked with, next to the reader's own
 *  "body", "header" and "footer". */
export const NOTE_SOURCE = "note";

export type VersionComparisonOptions = {
  /** `unread`: the notes of the two versions differ, but one of them could
   *  not be read. The answer then says so, without their text. */
  notes?: "read" | "unread";
  /** Once true, the work stops where it is. Its answer is then incomplete:
   *  whoever passes this refuses it. */
  isOver?: () => boolean;
};

/** Whether its paragraphs stand in the running text, where a place leads. */
const isInText = ({ area }: ComparedClause) =>
  area === "body" || area === "numbers";

const isInComparedBody = (paragraph: SourceParagraph) =>
  areaOf(paragraph) === "body" && isInDocument(paragraph);

const NO_LINES: Clause = { heading: null, lines: [] };

const typedNumbers = ({ typed }: Matching): ComparedClause => {
  const paragraphs = [...typed]
    .toSorted(([a], [b]) => a.at - b.at)
    .map(([is, was]): ChangedParagraph => ({
      runs: [
        was.number === ""
          ? { kind: "ins", text: is.number }
          : { kind: "del", text: was.number },
        { kind: "same", text: is.body },
      ],
      line: is.at,
      number: "",
    }));
  return {
    area: "numbers",
    pair: { status: "edited", was: NO_LINES, is: NO_LINES },
    paragraphs,
    line: paragraphs.at(0)?.line ?? 0,
  };
};

const comparedClauses = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  isOver: () => boolean,
) => {
  const wasBody = previous.filter(isInComparedBody);
  const isBody = next.filter(isInComparedBody);
  let before = clausesOf(wasBody, "clauses");
  let after = clausesOf(isBody, "clauses");
  const unit: VersionChanges["unit"] =
    Math.max(before.clauses.length, after.clauses.length) > MIN_HEADINGS
      ? "clause"
      : "paragraph";
  if (unit === "paragraph") {
    // A lone heading names no clause: it is a paragraph like the others.
    before = clausesOf(wasBody, "paragraphs");
    after = clausesOf(isBody, "paragraphs");
  }
  const matching: Matching = {
    agree: linesAgree(before.numbering, after.numbering),
    typed: new Map(),
  };
  const pairs = withCarriedLines(
    pairClauses(before.clauses, after.clauses),
    matching,
  );
  const inBody: ComparedClause[] = [];
  let gapAt = 0;
  for (const pair of pairs) {
    if (isOver()) {
      break;
    }
    const paragraphs = changedParagraphs({ gapAt, isOver, matching, pair });
    if (!("is" in pair)) {
      inBody.push({ area: "body", pair, paragraphs, line: gapAt });
      continue;
    }
    const { heading, lines } = pair.is;
    inBody.push({
      area: "body",
      pair,
      paragraphs,
      line: heading?.at ?? lines.at(0)?.at ?? 0,
    });
    gapAt = lines.at(-1)?.at ?? heading?.at ?? gapAt;
  }
  const apart = (["margins", "notes"] as const).map((area): ComparedClause => {
    const pair: ClausePair = {
      status: "edited",
      was: plainClause(previous, area, gapAt),
      is: plainClause(next, area, gapAt),
    };
    return {
      area,
      pair,
      paragraphs: changedParagraphs({ gapAt, isOver, matching, pair }),
      line: gapAt,
    };
  });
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
  return {
    unit,
    clauses: [...clauses, typedNumbers(matching), ...apart],
    places: placesOf(isBody),
    /** Paragraphs or clauses of this version, and those it dropped. */
    sectionCount:
      unit === "clause"
        ? pairs.filter(
            (pair) =>
              !("is" in pair) ||
              pair.is.heading !== null ||
              pair.is.lines.length > 0 ||
              (pair.status !== "added" && pair.was.lines.length > 0),
          ).length
        : after.clauses.reduce((count, { lines }) => count + lines.length, 0) +
          clauses.filter(({ paragraphs }) =>
            paragraphs.every(({ runs }) =>
              runs.every(({ kind }) => kind === "del"),
            ),
          ).length,
  };
};

const neverOver = () => false;

type VersionChangeSectionText = {
  paragraphs: { runs: VersionChangeRun[]; place: VersionChangePlace | null }[];
  /** All changed paragraphs of the section; the list stops at 200. */
  paragraphCount: number;
};

/** The full text of one section `buildVersionChanges` told about. */
export const readVersionChangeSection = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  index: number,
  { isOver = neverOver }: VersionComparisonOptions = {},
): VersionChangeSectionText | null => {
  const { clauses, places } = comparedClauses(previous, next, isOver);
  const clause = clauses.at(index);
  if (clause === undefined) {
    return null;
  }
  return {
    paragraphs: clause.paragraphs
      .slice(0, MAX_SECTION_PARAGRAPHS)
      .map((paragraph) => ({
        runs: numberedRuns(paragraph),
        place: isInText(clause) ? (places[paragraph.line] ?? null) : null,
      })),
    paragraphCount: clause.paragraphs.length,
  };
};

type WrittenReplacement = Replacement & { count: number };

/** Whether two replacements read as one in other forms, and not as one and
 *  its opposite: "service" to "services" may be undone elsewhere. */
const isSameReplacement = (one: Replacement, other: Replacement) =>
  isSamePhrase(one.from, other.from) &&
  isSamePhrase(one.to, other.to) &&
  !(isSamePhrase(one.from, other.to) && isSamePhrase(one.to, other.from));

/** Groups only forms that read as one in every pair. */
const replacementsOf = (
  written: readonly WrittenReplacement[],
  isOver: () => boolean,
): RepeatedReplacement[] => {
  const groups: WrittenReplacement[][] = [];
  // The shortest form is the closest to the word itself.
  for (const form of written.toSorted(
    (a, b) => a.from.length + a.to.length - b.from.length - b.to.length,
  )) {
    if (isOver()) {
      break;
    }
    const group = groups.find((forms) =>
      forms.every((other) => isSameReplacement(form, other)),
    );
    if (group === undefined) {
      groups.push([form]);
    } else {
      group.push(form);
    }
  }
  return groups.flatMap((forms) => {
    const [first, ...others] = forms;
    return first === undefined
      ? []
      : [
          {
            from: first.from,
            to: first.to,
            count: forms.reduce((sum, { count }) => sum + count, 0),
            others: others
              .toSorted((a, b) => b.count - a.count)
              .map(({ from, to }) => ({ from, to })),
          },
        ];
  });
};

const repeatedReplacements = (
  clauses: readonly ComparedClause[],
  isOver: () => boolean,
): RepeatedReplacement[] => {
  const written = new Map<string, WrittenReplacement>();
  for (const { area, paragraphs } of clauses) {
    // One header stored for several sections is one edit, not many; it and
    // the notes tell their own.
    for (const { runs } of area === "body" ? paragraphs : []) {
      for (const index of runs.keys()) {
        const replacement = replacementAt(runs, index);
        if (replacement === null) {
          continue;
        }
        const key = replacementKey(replacement);
        const known = written.get(key);
        if (known === undefined) {
          written.set(key, { ...replacement, count: 1 });
        } else {
          known.count += 1;
        }
      }
    }
  }
  // One beyond those listed is told by its clauses, as any other edit.
  return [
    ...Map.groupBy(
      written.values(),
      ({ from, to }) => `${openingOf(from)}>${openingOf(to)}`,
    ).values(),
  ]
    .filter(
      (forms) =>
        forms.reduce((sum, { count }) => sum + count, 0) >= REPEATED_FROM,
    )
    .flatMap((forms) => replacementsOf(forms, isOver))
    .filter(({ count }) => count >= REPEATED_FROM)
    .toSorted((a, b) => b.count - a.count)
    .slice(0, MAX_REPEATED);
};

const NOT_TOLD: ToldOnce = new Set();

type ToldVersion = Pick<VersionChanges, "unit" | "sectionCount"> & {
  sections: { section: VersionChangeSection; paragraphs: ChangedParagraph[] }[];
  repeated: RepeatedReplacement[];
};

/** Every section that changed, however many. */
const tellVersion = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  { isOver = neverOver, notes = "read" }: VersionComparisonOptions,
): ToldVersion => {
  const { clauses, places, sectionCount, unit } = comparedClauses(
    previous,
    next,
    isOver,
  );
  const repeated = repeatedReplacements(clauses, isOver);
  const toldInBody: ToldOnce = new Set(
    repeated.flatMap((one) => [one, ...one.others].map(replacementKey)),
  );
  const sections = clauses.flatMap((clause, index): ToldVersion["sections"] => {
    const { area, line, pair, paragraphs } = clause;
    // The count leaves out the margins and the notes, so they tell their own.
    const toldOnce = area === "body" ? toldInBody : NOT_TOLD;
    let edits = 0;
    for (const { runs } of paragraphs) {
      edits += countEdits(runs, toldOnce);
    }
    const { status } = pair;
    const isUnread = area === "notes" && notes === "unread";
    if (status === "edited" && edits === 0 && !isUnread) {
      return [];
    }
    const { runs: excerpt, rank } = excerptOf(paragraphs, toldOnce);
    const wordedAs = rank === "figure" ? "figure" : "wording";
    const editKind =
      area === "margins" || area === "numbers" || rank === "minor"
        ? "minor"
        : wordedAs;
    const { heading } = "is" in pair ? pair.is : pair.was;
    return [
      {
        paragraphs,
        section: {
          index,
          area,
          heading: unit === "clause" ? (heading?.reading.text ?? null) : null,
          status,
          kind: status === "edited" ? editKind : "clause",
          edits,
          // "Moved" says more than the note about it.
          excerpt:
            status === "moved" && (rank === "note" || rank === "minor")
              ? []
              : excerpt,
          place: isInText(clause)
            ? (places[paragraphs.at(0)?.line ?? line] ?? null)
            : null,
        },
      },
    ];
  });
  return { unit, sectionCount, sections, repeated };
};

export const buildVersionChanges = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  options: VersionComparisonOptions = {},
): VersionChanges => {
  const told = tellVersion(previous, next, options);
  const sections = told.sections.map(({ section }) => section);
  const inBody = sections.filter(({ area }) => area === "body");
  return {
    unit: told.unit,
    sections: [
      ...inBody.slice(0, MAX_SECTIONS),
      ...sections.filter(({ area }) => area !== "body"),
    ],
    changedCount: inBody.length,
    sectionCount: told.sectionCount,
    repeated: told.repeated,
  };
};

/** One version of a changed paragraph, without what only the other holds. */
const sideOf = (
  runs: readonly VersionChangeRun[],
  without: "ins" | "del",
): string =>
  runs
    .filter(({ kind }) => kind !== without)
    .map(({ text }) => text)
    .join("");

const SIDES = ["ins", "del"] as const;

const holds = (runs: readonly VersionChangeRun[], query: string) =>
  SIDES.some((without) =>
    hasFoldedSearchMatch(foldSearchMatchText(sideOf(runs, without)), query),
  );

type HitWindow = { range: SearchMatchRange; isChanged: boolean };

/** The words around one place of a paragraph, with their changes. */
const excerptAt = (
  runs: readonly VersionChangeRun[],
  without: "ins" | "del",
  { start, end }: SearchMatchRange,
): VersionChangeRun[] => {
  const from = start - EXCERPT_CHARS / 2;
  const to = end + EXCERPT_CHARS / 2;
  const shown: VersionChangeRun[] = [];
  let at = 0;
  for (const { kind, text } of runs) {
    if (kind === without) {
      // Stands between the words of this version, so it has no width here.
      if (at >= from && at <= to) {
        shown.push({ kind, text: text.slice(0, EXCERPT_CHARS) });
      }
      continue;
    }
    const part = text.slice(Math.max(0, from - at), Math.max(0, to - at));
    if (part !== "") {
      shown.push({ kind, text: part });
    }
    at += text.length;
  }
  return shown;
};

/** A hit in words that changed tells more than one beside them. */
const hitIn = (
  runs: readonly VersionChangeRun[],
  query: string,
): { excerpt: VersionChangeRun[]; isChanged: boolean } | null => {
  let found: { excerpt: VersionChangeRun[]; isChanged: boolean } | null = null;
  for (const without of SIDES) {
    const windows = findSearchMatchRanges(sideOf(runs, without), query).map(
      (range): HitWindow => {
        let at = 0;
        const isChanged = runs.some(({ kind, text }) => {
          if (kind === without) {
            return false;
          }
          const start = at;
          at += text.length;
          return kind !== "same" && start < range.end && at > range.start;
        });
        return { range, isChanged };
      },
    );
    const best = windows.find(({ isChanged }) => isChanged) ?? windows.at(0);
    if (best !== undefined && (found === null || best.isChanged)) {
      found = {
        excerpt: excerptAt(runs, without, best.range),
        isChanged: best.isChanged,
      };
      if (best.isChanged) {
        return found;
      }
    }
  }
  return found;
};

export type VersionChangeSearch = {
  /** At most `MAX_FOUND_SECTIONS`, in the order of the overview. */
  sections: VersionChangeSection[];
  /** Sections found in all, also beyond those the overview lists. */
  sectionCount: number;
  repeated: RepeatedReplacement[];
};

/** The sections whose heading or changed paragraphs hold the words, in the old
 *  or the new text, whatever their accents and capitals. */
export const searchVersionChanges = (
  previous: readonly SourceParagraph[],
  next: readonly SourceParagraph[],
  words: string,
  options: VersionComparisonOptions = {},
): VersionChangeSearch => {
  const isOver = options.isOver ?? neverOver;
  const query = foldSearchMatchText(words.trim());
  const told = tellVersion(previous, next, options);
  const sections: VersionChangeSection[] = [];
  let sectionCount = 0;
  for (const { paragraphs, section } of told.sections) {
    if (isOver()) {
      break;
    }
    const isInHeading =
      section.heading !== null &&
      hasFoldedSearchMatch(foldSearchMatchText(section.heading), query);
    const hits = paragraphs
      .map(numberedRuns)
      .filter((runs) => holds(runs, query));
    if (!isInHeading && hits.length === 0) {
      continue;
    }
    sectionCount += 1;
    if (sections.length === MAX_FOUND_SECTIONS) {
      continue;
    }
    if (hits.length === 0 || holds(section.excerpt, query)) {
      sections.push(section);
      continue;
    }
    let shown: ReturnType<typeof hitIn> = null;
    for (const runs of hits) {
      const hit = hitIn(runs, query);
      if (hit !== null && (shown === null || hit.isChanged)) {
        shown = hit;
      }
      if (shown?.isChanged === true) {
        break;
      }
    }
    sections.push(
      shown === null ? section : { ...section, excerpt: shown.excerpt },
    );
  }
  return {
    sections,
    sectionCount,
    repeated: told.repeated.filter((one) =>
      [one, ...one.others].some(({ from, to }) =>
        [from, to].some((text) =>
          hasFoldedSearchMatch(foldSearchMatchText(text), query),
        ),
      ),
    ),
  };
};
