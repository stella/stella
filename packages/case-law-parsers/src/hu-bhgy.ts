// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: sections-from-ast moved verbatim to @stll/legal-ast without behavior changes.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: The retention check moved to the pipeline, which runs it against the stored document; the parse itself is unchanged.
import { panic } from "better-result";

// parser-output-unchanged: uses parseIntegerToken/parseDecimalToken from @stll/agent-input/numeric-token; parsed values unchanged.
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
/**
 * Hungarian courts (Bírósági Határozatok Gyűjteménye) decision parser.
 *
 * One parser over both of the collection's eras. The publisher serves
 * decisions born in the current system as DOCX and the 2020-09-29 migration of
 * the old collection as RTF, so the adapter reads each with its own reader —
 * `parseDocx` from `@stll/folio-core/server`, `readRtf` from
 * `lib/legal-search/parsers/rtf-reader` — and both answer in folio's document
 * model. Everything below that point is one reading of one shape.
 *
 * What the two eras do not share is structure. A legacy RTF states the
 * publisher's own typesetting: the decision kind is centred and bold, the
 * anonymised spans carry a colour, the court's name opens the page. A current
 * DOCX states nothing at all — no styles, no bold, no colour, every paragraph
 * left-aligned — so its sections can only be read off the wording (rule 9's
 * "prefer the publisher's structure" has nothing to prefer here, and says so
 * in this file rather than in a heading table nobody can find).
 *
 * Which is why classification is a promotion, never a filter (rule 10): a line
 * this parser does not recognise is emitted as a plain paragraph in document
 * order, and only a line it does recognise gains a heading or a role.
 */
// parser-output-unchanged: inlines small helper/type aliases to decouple from apps/api; output unchanged.
import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import {
  type BodyDocumentLine,
  createParagraphLineReader,
  type DocumentLine,
} from "@stll/case-law-parsers/document-footnotes";
import { runContentVisibleText } from "@stll/case-law-parsers/run-content-text";
import type {
  BlockContent,
  Document as FolioDocument,
  Hyperlink as FolioHyperlink,
  Paragraph as FolioParagraph,
  ParagraphContent as FolioParagraphContent,
  Run as FolioRun,
  Table as FolioTable,
  TextFormatting,
  TrackedRunContent,
} from "@stll/docx-core/model";
import {
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
// parser-output-unchanged: imports the document AST from its package owner
// parser-output-unchanged: The output is typed as a decision document AST; the emitted AST is unchanged.
import type {
  Block,
  DecisionDocumentAst,
  HeadingBlock,
  Inline,
  ParagraphBlock,
  ParagraphRole,
  TableBlock,
  TableCell,
} from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
// parser-output-unchanged: the inline-line helpers moved unchanged to their package owner.
import {
  normalizeInlineLine,
  stripInlineLinePrefix,
} from "@stll/legal-ast/inline-line";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { collapseSpacedLetters } from "@stll/text-normalize";
import { restoreHungarianLetters } from "@stll/text-normalize/hungarian-letters";
import { parsePlainDate } from "@stll/time";

type DecisionJudgeInput = {
  role: DecisionJudgeRole;
  nameAsPrinted: string;
  czechDeclinedName?: never;
};

const arrayOrEmpty = <T>(
  value: readonly T[] | null | undefined,
): readonly T[] => value ?? [];

/** Publisher recorded on the AST, so a stored document names where it came from. */
const HU_BHGY_SOURCE_SYSTEM = "eakta.birosag.hu";

// ── The document as lines ────────────────────────────────

/** One run of characters sharing a weight and an anonymisation state. */
type DocRun = {
  readonly text: string;
  readonly bold: boolean;
  readonly italic: boolean;
  /** The publisher set this span in a colour: the legacy era's anon marker. */
  readonly colored: boolean;
};

type DocLineData = {
  readonly runs: readonly DocRun[];
  readonly text: string;
  readonly centered: boolean;
};

type DocLine = DocumentLine<DocLineData>;
type DocCell = BodyDocumentLine<DocLineData>;
type DocTable = { readonly rows: readonly (readonly DocCell[])[] };

type DocItem =
  | { readonly type: "line"; readonly line: DocLine }
  | { readonly type: "table"; readonly table: DocTable };

type FolioInlineContent =
  | FolioParagraphContent
  | TrackedRunContent
  | FolioHyperlink["children"][number];

const runsOf = (paragraph: FolioParagraph): DocRun[] => {
  const runs: DocRun[] = [];
  const pushRun = (
    run: FolioRun,
    fallbackFormatting?: TextFormatting,
  ): void => {
    const formatting = run.formatting ?? fallbackFormatting;
    const text = run.content.map(runContentVisibleText).join("");
    if (text.length === 0) {
      return;
    }
    runs.push({
      text,
      bold: formatting?.bold === true,
      italic: formatting?.italic === true,
      colored:
        formatting?.color !== undefined && formatting.color.auto !== true,
    });
  };

  const visit = (items: readonly FolioInlineContent[]): void => {
    for (const item of items) {
      switch (item.type) {
        case "run":
          pushRun(item);
          break;
        case "hyperlink":
          visit(item.children);
          break;
        case "simpleField":
          visit(item.content);
          break;
        case "complexField":
          for (const result of item.fieldResult) {
            pushRun(result, item.formatting);
          }
          break;
        case "inlineSdt":
        case "inlineWrapper":
        case "insertion":
        case "moveTo":
          visit(item.content);
          break;
        case "mathEquation":
          if (item.plainText) {
            runs.push({
              text: item.plainText,
              bold: false,
              italic: false,
              colored: false,
            });
          }
          break;
        case "preservedInline":
          if (item.text) {
            runs.push({
              text: item.text,
              bold: false,
              italic: false,
              colored: false,
            });
          }
          break;
        case "deletion":
        case "moveFrom":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "commentReference":
          break;
        default:
          item satisfies never;
          panic("Unhandled paragraph content");
      }
    }
  };

  visit(paragraph.content);
  // Every line, note and cell is read from these runs, in either format.
  return runs.map((run) => ({
    ...run,
    text: restoreHungarianLetters(run.text),
  }));
};

const lineOf = (paragraph: FolioParagraph): DocLineData => {
  const runs = runsOf(paragraph);
  const alignment = paragraph.formatting?.alignment;
  return {
    runs,
    // Trailing breaks are how this publisher's DOCX ends every paragraph; they
    // are the paragraph mark written twice, not a blank line in the decision.
    // `trimEnd` rather than `/\s+$/`, which re-scans the tail from every start
    // position; it drops the same characters, no-break space included.
    text: runs
      .map(({ text }) => text)
      .join("")
      .trimEnd(),
    centered: alignment === "center",
  };
};

/**
 * A cell's own paragraphs, read through the content controls that wrap them;
 * nested tables retain their paragraphs in source order.
 */
const cellParagraphsOf = (content: readonly BlockContent[]): FolioParagraph[] =>
  content.flatMap((item) => {
    switch (item.type) {
      case "paragraph":
        return [item];
      case "table":
        return item.rows.flatMap((row) =>
          row.cells.flatMap((cell) => cellParagraphsOf(cell.content)),
        );
      case "blockSdt":
      case "blockCustomXml":
        return cellParagraphsOf(item.content);
      // parser-output-unchanged: comment range markers carry no text and
      // were not block content before folio 0.68.
      case "preservedBlock":
      case "bookmarkStart":
      case "bookmarkEnd":
      case "commentRangeStart":
      case "commentRangeEnd":
      case "moveFromRangeStart":
      case "moveFromRangeEnd":
      case "moveToRangeStart":
      case "moveToRangeEnd":
        return [];
      default:
        item satisfies never;
        return panic("Unhandled table-cell block");
    }
  });

type ParagraphLineReader = ReturnType<
  typeof createParagraphLineReader<DocLineData>
>;

const linesWithNotesOf = (
  paragraph: FolioParagraph,
  readLines?: ParagraphLineReader,
): DocLine[] =>
  readLines === undefined
    ? [{ kind: "body", value: lineOf(paragraph) }]
    : readLines(paragraph);

/** Only body-kind lines can enter a cell; notes are separate blocks after
 * their containing row, before any subsequent row or following body paragraph. */
const cellOf = (lines: readonly BodyDocumentLine<DocLineData>[]): DocCell => ({
  kind: "body",
  value: {
    runs: lines.flatMap(({ value }) => value.runs),
    text: lines
      .map(({ value }) => value.text)
      .filter((text) => text.length > 0)
      .join("\n"),
    centered: lines.every(({ value }) => value.centered),
  },
});

const tableItemsOf = (
  table: FolioTable,
  readLines?: ParagraphLineReader,
): DocItem[] => {
  const items: DocItem[] = [];
  let rows: DocCell[][] = [];
  for (const row of table.rows) {
    const notes: Extract<DocLine, { kind: "note" }>[] = [];
    const cells = row.cells.map((cell) => {
      const body: BodyDocumentLine<DocLineData>[] = [];
      for (const paragraph of cellParagraphsOf(cell.content)) {
        for (const line of linesWithNotesOf(paragraph, readLines)) {
          switch (line.kind) {
            case "body":
              body.push(line);
              break;
            case "note":
              notes.push(line);
              break;
            default:
              line satisfies never;
              panic("Unhandled table line membership");
          }
        }
      }
      return cellOf(body);
    });
    rows.push(cells);
    if (notes.length === 0) {
      continue;
    }
    items.push({ type: "table", table: { rows } });
    rows = [];
    for (const line of notes) {
      items.push({ type: "line", line });
    }
  }
  if (rows.length > 0) {
    items.push({ type: "table", table: { rows } });
  }
  return items;
};

/** Walk folio's blocks into the flat line-and-table sequence this parser reads. */
const itemsOf = (
  content: readonly BlockContent[],
  notesAfter?: ParagraphLineReader,
): DocItem[] =>
  content.flatMap((block): DocItem[] => {
    switch (block.type) {
      case "paragraph":
        return linesWithNotesOf(block, notesAfter).map((line) => ({
          type: "line",
          line,
        }));
      case "table":
        return tableItemsOf(block, notesAfter);
      case "blockSdt":
      case "blockCustomXml":
        // A content control is a wrapper; its children are the document's.
        return itemsOf(block.content, notesAfter);
      // No line of the decision: a preserved block is opaque markup folio does
      // not model and holds no text, and a bookmark or move range marker is a
      // position. This parser reads text, so it skips them rather than
      // round-tripping them.
      case "preservedBlock":
      case "bookmarkStart":
      case "bookmarkEnd":
      case "commentRangeStart":
      case "commentRangeEnd":
      case "moveFromRangeStart":
      case "moveFromRangeEnd":
      case "moveToRangeStart":
      case "moveToRangeEnd":
        return [];
      default:
        block satisfies never;
        return panic(`Unhandled folio block: ${JSON.stringify(block)}`);
    }
  });

// ── Hungarian vocabulary ─────────────────────────────────

/**
 * A line's text as the vocabulary below is written: spaced capitals collapsed
 * (`Í T É L E T E T :` is one word in this collection), whitespace squeezed,
 * trailing punctuation dropped, lower-cased for Hungarian.
 */
const HEADING_TRAILING_MARKS = new Set([":", "!", "."]);

/**
 * Drop the punctuation a heading ends with. A scan, because `/[:!.]+$/` has no
 * anchor at its start and re-reads the tail from every position in the line.
 */
const withoutTrailingMarks = (text: string): string => {
  let end = text.length;
  while (end > 0 && HEADING_TRAILING_MARKS.has(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

const headingKey = (text: string): string =>
  withoutTrailingMarks(
    collapseSpacedLetters(text)
      .replaceAll(/[\s ]+/gu, " ")
      .trim(),
  ).toLocaleLowerCase("hu-HU");

/** Where in the document the walk currently is, which decides a body role. */
type Region = "front" | "operative" | "reasoning" | "closing" | "certification";

/**
 * The section headings the collection prints, and the depth each sits at.
 *
 * Level 1 cuts a section (`sectionsFromAst`); level 2 is a title inside one.
 * Written as the publisher writes them, because a DOCX from this source states
 * no structure at all and the wording is the only thing left to read.
 */
type SectionHeading = {
  /** The heading as `headingKey` writes it. */
  readonly key: string;
  /** 1 cuts a section (`sectionsFromAst`); 2 is a title inside one. */
  readonly level: 1 | 2;
  /** The region this heading opens, where it opens one. */
  readonly region?: Region;
};

const SECTION_HEADINGS = [
  { key: "rendelkező rész", level: 1, region: "operative" },
  { key: "indokolás", level: 1, region: "reasoning" },
  { key: "a döntés elvi tartalma", level: 1, region: "reasoning" },
  { key: "a határozat elvi tartalma", level: 1, region: "reasoning" },
  { key: "alkalmazott jogszabályok", level: 1, region: "reasoning" },
  {
    key: "alkalmazott jogszabályok és joggyakorlat",
    level: 1,
    region: "reasoning",
  },
  { key: "záradék", level: 1, region: "closing" },
  { key: "a felülvizsgálat alapjául szolgáló tényállás", level: 2 },
  { key: "a kereseti kérelem és az alperes védekezése", level: 2 },
  { key: "az első- és másodfokú ítélet", level: 2 },
  { key: "a felülvizsgálati kérelem és ellenkérelem", level: 2 },
] as const satisfies readonly SectionHeading[];

/** A heading line's own length; past it, a match is a sentence, not a title. */
const HEADING_LINE_MAX = 60;

/**
 * The heading a line states, or `null`.
 *
 * Equality first. The `endsWith` fallback is for one observed defect and is
 * bounded by the line's length: the collection holds decisions whose heading
 * carries a stray keystroke in front of it (`Re     Rendelkező rész`), and a
 * document with a typo is still the document, so its section is still cut.
 */
const sectionHeadingIn = (key: string): SectionHeading | null =>
  SECTION_HEADINGS.find(
    (heading) =>
      key === heading.key ||
      (key.length <= HEADING_LINE_MAX && key.endsWith(` ${heading.key}`)),
  ) ?? null;

/**
 * A title the court prints inside its reasons, whatever its wording.
 *
 * Courts title the parts of their reasons in their own words (`Kereset`,
 * `Az alperes döntése`, `A törvényszék döntése és jogi indokai`, `Záró rész,
 * perköltség, illeték`), and the DOCX states no style that marks them, so no
 * list of wordings can be complete. What a title has and a reasons paragraph
 * lacks is its shape: it is short, opens with a capital, cites no number or
 * section, and ends without the punctuation every sentence and every
 * introduction to a list ends with. Read only under the reasons heading,
 * where every paragraph the court numbers is `[N]`; the summary and
 * applied-legislation sections list acts by name and are left alone.
 *
 * Shape alone also fits the opening words of a sentence the next paragraph
 * finishes (`A bíróság a keresetet` / `elutasította.`), so a title must also
 * be followed by what a title heads and no broken sentence runs on into: the
 * court's next numbered paragraph, or the decision's closing place and date.
 */
const PRINTED_SUBHEADING_FORBIDDEN = /[\p{N}§\n]/u;
const PRINTED_SUBHEADING_START = /^\p{Lu}/u;
const PRINTED_SUBHEADING_UNFINISHED_END = /[.:;,!?…"'”»)\]-]$/u;

const isPrintedSubheading = (text: string): boolean => {
  const line = text.trim();
  return (
    line.length > 0 &&
    line.length <= HEADING_LINE_MAX &&
    PRINTED_SUBHEADING_START.test(line) &&
    !PRINTED_SUBHEADING_FORBIDDEN.test(line) &&
    !PRINTED_SUBHEADING_UNFINISHED_END.test(line)
  );
};

/**
 * How a finished reasons paragraph ends. A paragraph that ends otherwise ("…
 * jogszabálysértő, mert") runs on into the next one, so a short capitalised
 * line after it (`Magyarország Alaptörvénye`) is the rest of that sentence,
 * not a title, unless the court sets it apart in bold. A colon or semicolon introduces what follows, so it does not
 * finish the paragraph either.
 */
const SENTENCE_FINISHED_END = /[.!?…"'”»)\]]$/u;

/** The level-1 section under which the court titles its own parts. */
const REASONS_HEADING_KEY = "indokolás";

/**
 * The operative part's own introduction, which courts set as a centred, spaced
 * line rather than as a heading: `Í T É L E T E T :`, `v é g z é s t :`.
 *
 * Accusative only. The nominative is what the title block prints above the
 * header (`A Kúria / mint felülvizsgálati bíróság / végzés`), and reading that
 * as the operative part closes the header before any of its labels are seen.
 * In the current era the operative part opens with `Rendelkező rész`, which is
 * a section heading.
 */
const OPERATIVE_INTRODUCTIONS = new Set([
  "ítéletet",
  "részítéletet",
  "közbenső ítéletet",
  "végzést",
  "határozatot",
]);

/** The republic's formula, printed above the operative part in the legacy era. */
const REPUBLIC_FORMULAE = new Set([
  "a magyar köztársaság nevében",
  "magyarország nevében",
]);

/**
 * The labels the current era prints down the left of a decision's header, the
 * role each line carries, and the forms courts write them in.
 *
 * `forms` exists because the same label is printed for one party and for
 * several (`Az alperes:`, `Az alperesek képviselője:`), and a match is the
 * longest form that opens the line: matching the first form that fits would
 * read `Az alperesek képviselője` as a party line, since `az alperes` opens it
 * too. The inventory in the adapter names these labels, so both the parser's
 * roles and the source-field census are read off this one list.
 */
const HEADER_LABELS = [
  {
    label: "Az ügy száma",
    role: "case-number",
    forms: ["az ügy száma"],
  },
  {
    label: "A tanács tagjai",
    role: "panel",
    forms: ["a tanács tagjai"],
  },
  {
    label: "A felperes képviselője",
    role: "counsel",
    forms: ["a felperes képviselője", "a felperesek képviselője"],
  },
  {
    label: "Az alperes képviselője",
    role: "counsel",
    forms: ["az alperes képviselője", "az alperesek képviselője"],
  },
  {
    label: "A kérelmező képviselője",
    role: "counsel",
    forms: ["a kérelmező képviselője", "a kérelmezők képviselője"],
  },
  {
    label: "A felperes",
    role: "parties",
    forms: ["a felperes", "a felperesek"],
  },
  {
    label: "Az alperes",
    role: "parties",
    forms: ["az alperes", "az alperesek"],
  },
  {
    label: "A kérelmező",
    role: "parties",
    forms: ["a kérelmező", "a kérelmezők"],
  },
  {
    label: "A kérelmezett",
    role: "parties",
    forms: ["a kérelmezett", "a kérelmezettek"],
  },
  {
    label: "A terhelt",
    role: "parties",
    forms: ["a terhelt", "a terheltek"],
  },
  {
    label: "A per tárgya",
    role: "front-matter",
    forms: ["a per tárgya"],
  },
  {
    label: "Az ügy tárgya",
    role: "front-matter",
    forms: ["az ügy tárgya"],
  },
  {
    label: "A felülvizsgálati kérelmet benyújtó fél",
    role: "front-matter",
    forms: ["a felülvizsgálati kérelmet benyújtó fél"],
  },
  {
    label: "Az elsőfokú bíróság neve",
    role: "history",
    forms: ["az elsőfokú bíróság neve"],
  },
  {
    label: "A másodfokú bíróság neve",
    role: "history",
    forms: ["a másodfokú bíróság neve"],
  },
  {
    label: "A harmadfokú bíróság neve",
    role: "history",
    forms: ["a harmadfokú bíróság neve"],
  },
] as const satisfies readonly {
  label: string;
  role: ParagraphRole;
  forms: readonly string[];
}[];

/** A label of the decision header, spelled as the adapter's inventory names it. */
export type HuBhgyHeaderLabel = (typeof HEADER_LABELS)[number]["label"];

type HeaderLabelMatch = {
  readonly label: HuBhgyHeaderLabel;
  readonly role: ParagraphRole;
  /** What the line states, with the label and its colon removed. */
  readonly value: string;
};

/**
 * Whether a line opens with a label: the form, perhaps a few more words of a
 * longer label (`A másodfokú bíróság neve és a jogerős határozat száma:`), and
 * its colon; or the form alone with its value on the next line. A sentence
 * that opens with the same words (`A felperes másodfokú eljárásban…`) is the
 * decision's own text.
 */
const LABEL_TAIL = /^[^:.;]{0,80}:/u;

const isLabelOpening = (key: string, form: string): boolean =>
  key.startsWith(form) &&
  (key.length === form.length || LABEL_TAIL.test(key.slice(form.length)));

/**
 * The header label a line opens with, or `null`.
 *
 * Longest form wins, so a plural line is read as the label it is rather than
 * as the shorter one it happens to contain.
 */
const huBhgyHeaderLabelIn = (text: string): HeaderLabelMatch | null => {
  // The heading key without its trailing-mark trim: a label's colon is what
  // tells it from a sentence that opens with the same words.
  const key = collapseSpacedLetters(text)
    .replaceAll(/[\s ]+/gu, " ")
    .trim()
    .toLocaleLowerCase("hu-HU");
  let best: {
    label: HuBhgyHeaderLabel;
    role: ParagraphRole;
    length: number;
  } | null = null;
  for (const { label, role, forms } of HEADER_LABELS) {
    for (const form of forms) {
      if (
        isLabelOpening(key, form) &&
        (best === null || form.length > best.length)
      ) {
        best = { label, role, length: form.length };
      }
    }
  }
  if (best === null) {
    return null;
  }
  const colon = text.indexOf(":");
  return {
    label: best.label,
    role: best.role,
    value: (colon === -1 ? "" : text.slice(colon + 1)).trim(),
  };
};

/**
 * How the bench states each of its members, longest form first.
 *
 * The court prints the part after the name — `Dr. … a tanács elnöke`,
 * `Dr. … előadó bíró`, `Dr. … bíró` — in the header's panel block and again
 * in the signature line, so one suffix table reads both.
 */
const BENCH_ROLES = [
  { suffix: "a tanács elnöke", role: "presiding" },
  { suffix: "tanácselnök", role: "presiding" },
  { suffix: "előadó bíró", role: "rapporteur" },
  { suffix: "bíró", role: "panel-member" },
] as const;

const SIGNATURE_ROLE_SUFFIXES = BENCH_ROLES.map(({ suffix }) => suffix);

/** `s.k.`, optionally followed by one of the publisher's bench roles. */
const SIGNED_IN_ORIGINAL = new RegExp(
  String.raw`\bs\.\s?k\.(?:\s+(?:${SIGNATURE_ROLE_SUFFIXES.join("|")}))?\s*$`,
  "iu",
);

/** Members of one panel line, as the court separates them. */
const PANEL_MEMBER_SEPARATOR = /[/,;]/u;

type BenchRoleMatch = {
  readonly role: DecisionJudgeInput["role"];
  /** The name with the role words and the signature mark taken off. */
  readonly nameAsPrinted: string;
};

/**
 * The bench part one panel segment states, or `null` where it states none.
 *
 * Longest suffix wins: `előadó bíró` ends in `bíró` too, and the rapporteur is
 * the one the reader cares about most.
 */
const huBenchRoleIn = (segment: string): BenchRoleMatch | null => {
  const text = segment.replaceAll(/[\s\u00a0]+/gu, " ").trim();
  const key = text.toLocaleLowerCase("hu-HU");
  let best: { suffix: string; role: DecisionJudgeInput["role"] } | null = null;
  for (const candidate of BENCH_ROLES) {
    if (
      key.endsWith(candidate.suffix) &&
      (best === null || candidate.suffix.length > best.suffix.length)
    ) {
      best = candidate;
    }
  }
  if (best === null) {
    return null;
  }
  const nameAsPrinted = text
    .slice(0, text.length - best.suffix.length)
    .replace(SIGNED_IN_ORIGINAL, "")
    .trim();
  return nameAsPrinted.length === 0 ? null : { role: best.role, nameAsPrinted };
};

/**
 * The bench the panel block names.
 *
 * The court writes one member per line or several on one, so each line is cut
 * on the separators it uses before the part is read off the end. A segment
 * stating no part is dropped rather than guessed at: a name with no role is
 * not a judge this decision named in a role.
 */
const huPanelJudgesFrom = (
  lines: readonly string[],
): readonly DecisionJudgeInput[] => {
  const judges: DecisionJudgeInput[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    for (const segment of line.split(PANEL_MEMBER_SEPARATOR)) {
      const bench = huBenchRoleIn(segment);
      if (bench === null) {
        continue;
      }
      const key = `${bench.role}:${bench.nameAsPrinted}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      judges.push(bench);
    }
  }
  return judges;
};

const KIADMANY = "a kiadmány hiteléül";

/** `Budapest, 2025. október 1.` and `Budapest, 2024.05.06.` */
const HUNGARIAN_MONTHS = [
  "január",
  "február",
  "március",
  "április",
  "május",
  "június",
  "július",
  "augusztus",
  "szeptember",
  "október",
  "november",
  "december",
] as const;

const MONTH_NAMES = HUNGARIAN_MONTHS.join("|");

/** The month each name stands for, one-based, looked up rather than searched. */
const MONTH_NUMBERS = new Map<string, number>(
  HUNGARIAN_MONTHS.map((name, index) => [name, index + 1]),
);

// The words év/évi (year) and hó/hónap (month) are optional parts of the
// publisher's date formula, in both document eras.
const DATE_SOURCE = String.raw`(?<year>\d{4})\.\s*(?:évi?\s+)?(?:(?<monthName>${MONTH_NAMES})\s*(?:hó(?:nap)?\s+)?|(?<monthNumber>\d{1,2})\.\s*)(?<day>\d{1,2})(?:\.|-(?:án|én))`;
const HU_DATE = new RegExp(String.raw`(?<!\d)${DATE_SOURCE}`, "iu");
const DATE_ONLY = new RegExp(
  String.raw`^${DATE_SOURCE}(?:\s*napján\.?)?,?$`,
  "iu",
);

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * Read only a full calendar date. The listing's decisionYear remains a year;
 * neither that nor a document's timestamp reference supplies a month or day.
 */
export const huDecisionDateFrom = (line: string): string | undefined => {
  const groups = HU_DATE.exec(line)?.groups;
  const year = groups?.["year"];
  if (groups === undefined || year === undefined) {
    return undefined;
  }
  const monthName = groups["monthName"];
  const month =
    monthName === undefined
      ? parseIntegerToken(groups["monthNumber"]).unwrapOr(undefined)
      : MONTH_NUMBERS.get(monthName.toLocaleLowerCase("hu-HU"));
  if (month === undefined) {
    return panic("Matched Hungarian month has no calendar number");
  }
  const day = parseIntegerToken(groups["day"]).unwrapOr(0);
  const date = `${year}-${pad(month)}-${pad(day)}`;
  return parsePlainDate(date) === null ? undefined : date;
};

/**
 * A complete place-and-date formula. Anonymisation can replace, shorten or
 * remove the place; a comma still separates it from the date. The publisher
 * also prints the literal placeholder "helység neve" without that separator.
 * Requiring the visual line to end here excludes dates inside running text.
 */
const CLOSING_LINE = new RegExp(
  String.raw`^(?:[\p{L}\d()\-\s]{0,40},|[.…]{2,40},|helység neve)\s*${DATE_SOURCE}(?:\s*napján\.?)?,?$`,
  "iu",
);

/** v34's lexical boundary is retained only to prevent replacing persisted dates.
 * Remove this comparison after retained v34 dates have been adjudicated. */
const V34_DATE_SOURCE = String.raw`(?<year>\d{4})\.\s*(?:évi?\s+)?(?:(?<monthName>${MONTH_NAMES})\s*(?:hó\s+)?|(?<monthNumber>\d{1,2})\.\s*)(?<day>\d{1,2})(?:\.|-(?:án|én))`;
const V34_CLOSING_LINE = new RegExp(
  String.raw`^(?:[\p{L}\d()\-\s]{0,40},|helység neve)\s*${V34_DATE_SOURCE}(?:\s*napján\.?)?$`,
  "iu",
);
const V34_DATE_ONLY = new RegExp(
  String.raw`^${V34_DATE_SOURCE}(?:\s*napján\.?)?$`,
  "iu",
);

export type HuDecisionDateCandidate = {
  readonly date: string;
  readonly text: string;
  readonly item: number;
  readonly visualLine: number;
  readonly qualification:
    | "own-closing"
    | "other-event"
    | "unqualified-label"
    | "not-closing-tail"
    | "bare-without-signature";
};

type HuDecisionDateEvidence = {
  readonly candidates: readonly HuDecisionDateCandidate[];
  readonly legacyV34Candidates: readonly (DateVisualLine & {
    readonly date: string;
    readonly form: "place-and-date" | "bare-date";
  })[];
  readonly proposedDate: string | null;
  readonly listedDecisionYear: number | null;
  readonly docketYear: number | null;
};

export type HuDecisionDateResolution = HuDecisionDateEvidence &
  (
    | { readonly type: "resolved"; readonly date: string }
    | {
        readonly type: "not-resolved";
        readonly reason: "no-supported-closing" | "ownership-unproven";
      }
    | {
        readonly type: "ambiguous";
        readonly reason: "distinct-qualified-dates" | "legacy-date-conflict";
      }
    | {
        readonly type: "contradicts-metadata";
        readonly reason: "listing-year" | "before-docket-year";
      }
  );

type DateVisualLine = {
  readonly item: number;
  readonly visualLine: number;
  readonly text: string;
  readonly table?: true;
};
const dateOfClosingLine = (text: string): string | undefined =>
  CLOSING_LINE.test(text) || DATE_ONLY.test(text)
    ? huDecisionDateFrom(text)
    : undefined;

// A finality endorsement and an authenticated copy date different events.
const dateCertification = (text: string): boolean =>
  headingKey(text).startsWith(KIADMANY) || /^záradék\s*:?[\s]*$/iu.test(text);
const OTHER_DATE_EVENT =
  /első\s*fok|másod\s*fok|tárgyalás|közigazgatási|támadott|szület|határid|idézet|határozat|ítélet|végzés|kelte|ideje|dátuma/iu;
const DATE_EVENT_LABEL =
  /kelte|keltezés|helye és ideje|időpont|születés|határidő/iu;
const quotedDateLine = (text: string): boolean =>
  /[„“”«»"]|^['’]|['’]$/u.test(text);

// These are signature syntax, not a whitelist for arbitrary prose after a date.
const SIGNED_NAME = String.raw`(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+(?:\s+(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+){1,6}\s+s\.?\s*k\.`;
const SIGNATURE_ROLES = [
  ...SIGNATURE_ROLE_SUFFIXES,
  "a tanács tagja",
  "előadó",
].toSorted((a, b) => b.length - a.length);
const SIGNATURE_ROLES_SOURCE = SIGNATURE_ROLES.join("|");
const SIGNED_LINE = new RegExp(
  String.raw`^(?:${SIGNED_NAME}(?:\s+(?:${SIGNATURE_ROLES_SOURCE}))?[,;/\s]*)+$`,
  "u",
);
const ROLE_LINE = new RegExp(
  String.raw`^(?:(?:${SIGNATURE_ROLES_SOURCE})[,;/\s]*)+$`,
  "iu",
);
const SUBSTITUTE_NAMES =
  /^(?:\p{Lu}[\p{L}-]+(?:\s+\p{Lu}[\p{L}-]+)+(?:\s+és\s+\p{Lu}[\p{L}-]+(?:\s+\p{Lu}[\p{L}-]+)+)?)$/u;

const signatureTail = (lines: readonly DateVisualLine[]): boolean => {
  let signed = false;
  let substitute = false;
  for (const { text, table } of lines) {
    if (table !== true && dateCertification(text)) {
      return true;
    }
    if (table !== true && dateOfClosingLine(text) !== undefined) {
      continue;
    }
    if (SIGNED_LINE.test(text)) {
      signed = true;
      continue;
    }
    if (signed && ROLE_LINE.test(text)) {
      continue;
    }
    if (signed && /^az aláírásban akadályozott$/iu.test(text)) {
      substitute = true;
      continue;
    }
    if (
      substitute &&
      (SUBSTITUTE_NAMES.test(text) || /^ülnökök helyett is\.$/iu.test(text))
    ) {
      continue;
    }
    return false;
  }
  return true;
};

/** A lexical superset of every route by which v34 could return a date.
 * It deliberately includes unowned/unsigned bare dates: a compatibility
 * abstention is safer than asserting the old parser's first-wins choice.
 * v34 only read body paragraphs, first or subsequent visual closing lines,
 * and bare dates before a signature; it stopped at the copy marker. */
const legacyV34CandidatesOf = (
  items: readonly DocItem[],
): HuDecisionDateEvidence["legacyV34Candidates"] => {
  const candidates: (DateVisualLine & {
    date: string;
    form: "place-and-date" | "bare-date";
  })[] = [];
  for (const [itemIndex, item] of items.entries()) {
    if (item.type !== "line" || item.line.kind !== "body") {
      continue;
    }
    const paragraph = item.line.value.text.trim();
    // v34 also tested an entire bare-date paragraph: its whitespace could
    // span visual breaks inside the date before a later signature.
    if (paragraph.includes("\n") && V34_DATE_ONLY.test(paragraph)) {
      const date = huDecisionDateFrom(paragraph);
      if (date !== undefined) {
        candidates.push({
          item: itemIndex,
          visualLine: 0,
          text: paragraph,
          date,
          form: "bare-date",
        });
      }
    }
    for (const [visualLine, raw] of item.line.value.text
      .split("\n")
      .entries()) {
      const text = raw.trim();
      if (headingKey(text).includes(KIADMANY)) {
        return candidates;
      }
      const form = V34_CLOSING_LINE.test(text) ? "place-and-date" : "bare-date";
      if (form === "bare-date" && !V34_DATE_ONLY.test(text)) {
        continue;
      }
      const date = huDecisionDateFrom(text);
      if (date !== undefined) {
        candidates.push({ item: itemIndex, visualLine, text, date, form });
      }
    }
  }
  return candidates;
};

const decisionDateLinesOf = (
  items: readonly DocItem[],
): readonly DateVisualLine[] => {
  const lines: DateVisualLine[] = [];
  for (const [itemIndex, item] of items.entries()) {
    // Signature tables can qualify a closing tail, but cannot supply dates.
    if (item.type === "table") {
      for (const row of item.table.rows) {
        for (const cell of row) {
          for (const [visualLine, raw] of cell.value.text
            .split("\n")
            .entries()) {
            const text = raw.trim();
            if (text.length > 0) {
              lines.push({ item: itemIndex, visualLine, text, table: true });
            }
          }
        }
      }
      continue;
    }
    if (item.line.kind !== "body") {
      continue;
    }
    for (const [visualLine, raw] of item.line.value.text
      .split("\n")
      .entries()) {
      const text = raw.trim();
      if (text.length > 0) {
        lines.push({ item: itemIndex, visualLine, text });
      }
    }
  }
  const certification = lines.findIndex(
    ({ text, table }) => table !== true && dateCertification(text),
  );
  const bodyLines =
    certification === -1 ? lines : lines.slice(0, certification);
  return bodyLines;
};

const decisionDateCandidatesOf = (
  bodyLines: readonly DateVisualLine[],
): readonly HuDecisionDateCandidate[] => {
  const candidates: HuDecisionDateCandidate[] = [];
  for (const [index, line] of bodyLines.entries()) {
    if (line.table === true) {
      continue;
    }
    const date = dateOfClosingLine(line.text);
    if (date === undefined) {
      continue;
    }
    const previous = index > 0 ? (bodyLines[index - 1]?.text ?? "") : "";
    const next = bodyLines.at(index + 1)?.text ?? "";
    const otherEvent =
      OTHER_DATE_EVENT.test(line.text) ||
      quotedDateLine(line.text) ||
      (OTHER_DATE_EVENT.test(previous) &&
        (previous.endsWith(":") ||
          (DATE_EVENT_LABEL.test(previous) && previous.length < 90) ||
          /^(?:az?\s+)?(?:első|másod)\s*fokú bíróság$/iu.test(previous)));
    let qualification: HuDecisionDateCandidate["qualification"] = "own-closing";
    if (otherEvent) {
      qualification = "other-event";
    }
    // An explicit label may introduce another document/event even when its
    // vocabulary is unknown. A terminal signature cannot resolve that scope.
    else if (previous.endsWith(":")) {
      qualification = "unqualified-label";
    } else if (!signatureTail(bodyLines.slice(index + 1))) {
      qualification = "not-closing-tail";
    } else if (DATE_ONLY.test(line.text) && !SIGNED_LINE.test(next)) {
      qualification = "bare-without-signature";
    }
    candidates.push({ ...line, date, qualification });
  }
  return candidates;
};

const decisionDateResolutionOf = (
  items: readonly DocItem[],
  input: ParseHuBhgyInput,
): HuDecisionDateResolution => {
  const candidates = decisionDateCandidatesOf(decisionDateLinesOf(items));
  const docket = DECISION_DOCKET_GRAMMARS.HUN.parse(input.listedCaseNumber);
  const docketYear =
    docket === null
      ? null
      : parseIntegerToken(
          /\/(\d{4})(?:\/|\.?$)/u.exec(docket.formatted)?.[1],
        ).unwrapOr(null);
  const legacyV34Candidates = legacyV34CandidatesOf(items);
  const dates = [
    ...new Set(
      candidates
        .filter((candidate) => candidate.qualification === "own-closing")
        .map((candidate) => candidate.date),
    ),
  ];
  const evidence: HuDecisionDateEvidence = {
    candidates,
    legacyV34Candidates,
    proposedDate: dates.length === 1 ? (dates.at(0) ?? null) : null,
    listedDecisionYear: input.listedDecisionYear ?? null,
    docketYear,
  };
  if (dates.length > 1) {
    return {
      ...evidence,
      type: "ambiguous",
      reason: "distinct-qualified-dates",
    };
  }
  const date = dates.at(0);
  if (date === undefined) {
    return {
      ...evidence,
      type: "not-resolved",
      reason:
        candidates.length === 0 ? "no-supported-closing" : "ownership-unproven",
    };
  }
  const year = parseIntegerToken(date.slice(0, 4)).unwrapOr(0);
  if (
    input.listedDecisionYear !== undefined &&
    year !== input.listedDecisionYear
  ) {
    return {
      ...evidence,
      type: "contradicts-metadata",
      reason: "listing-year",
    };
  }
  if (docketYear !== null && year < docketYear) {
    return {
      ...evidence,
      type: "contradicts-metadata",
      reason: "before-docket-year",
    };
  }
  if (legacyV34Candidates.some((candidate) => candidate.date !== date)) {
    return { ...evidence, type: "ambiguous", reason: "legacy-date-conflict" };
  }
  return { ...evidence, type: "resolved", date };
};

/**
 * The decision kinds this collection prints, lowercase, as rule 8 requires.
 * Longest first, so `jogegységi határozat` is not read as `határozat`.
 */
const HU_DECISION_TYPES = [
  "jogegységi határozat",
  "kollégiumi állásfoglalás",
  "kollégiumi vélemény",
  "elvi határozat",
  "részítélet",
  "közbenső ítélet",
  "ítélet",
  "végzés",
  "határozat",
] as const;

/**
 * The decision's kind, from the title lines the document opens with.
 *
 * The publisher prints it in the accusative under the operative part
 * (`ítéletet`, `végzést`) and in the possessive in the title block, whose
 * vowel follows the word's harmony: `ítélete`, `végzése`, but `határozata`
 * (`A Kúria Önkormányzati Tanácsának határozata`) and `állásfoglalása`. So
 * the stem is what matches and the stored value is the dictionary form.
 */
const HU_POSSESSIVE_ENDINGS = ["e", "a"] as const;

export const huDecisionTypeFrom = (
  lines: readonly string[],
): string | undefined => {
  for (const line of lines) {
    const key = headingKey(line);
    const matched = HU_DECISION_TYPES.find(
      (type) =>
        key === type ||
        HU_POSSESSIVE_ENDINGS.some((ending) =>
          key.startsWith(`${type}${ending}`),
        ),
    );
    if (matched !== undefined) {
      return matched;
    }
    const accusative = HU_DECISION_TYPES.find((type) =>
      OPERATIVE_INTRODUCTIONS.has(key)
        ? key.startsWith(type.slice(0, 4))
        : false,
    );
    if (accusative !== undefined) {
      return accusative;
    }
  }
  return undefined;
};

/**
 * Whether a short line introduces the operative part: its accusative
 * introduction (`Í T É L E T E T :`), or, below a header, the kind printed
 * alone (`V é g z é s`). Above a header the same word is the title block's.
 */
const opensOperativePart = (
  key: string,
  text: string,
  belowHeader: boolean,
): boolean =>
  text.length <= 40 &&
  (OPERATIVE_INTRODUCTIONS.has(key) ||
    (belowHeader && HU_DECISION_TYPES.some((type) => type === key)));

/** `Az ügy száma:      Gfv.VI.30.091/2025/4.` */
const DOCKET_LABEL = "az ügy száma:";

/**
 * The legacy era's own docket line, `Pf.III.20.723/2009/5. szám`.
 *
 * Every segment is bounded and terminated by a character the segment class
 * excludes, so there is one way to split the number and nothing to backtrack
 * over: `[\p{L}\d./]*\d` let the class and the digit after it match the same
 * characters, which is super-linear on a long line.
 */
const LEGACY_DOCKET_LINE =
  /^(?<docket>[\p{Lu}\p{Ll}]{1,5}\.(?:[\p{L}\d]{1,6}\.){0,4}\d{1,6}\/\d{4}\/\d{1,4})\.?\s*sz[áa]m/u;

/** The docket a labelled line states, with the sentence's full stop dropped. */
const docketAfterLabel = (line: string): string | undefined => {
  const head = line.slice(0, DOCKET_LABEL.length).toLocaleLowerCase("hu-HU");
  if (head !== DOCKET_LABEL) {
    return undefined;
  }
  const docket = line.slice(DOCKET_LABEL.length).trim();
  if (docket.length === 0) {
    return undefined;
  }
  return docket.endsWith(".") ? docket.slice(0, -1) : docket;
};

/**
 * The docket the corpus can hold as an identifier, or nothing.
 *
 * A docket is forwarded as a second `case-number` identifier and stored in
 * metadata, and both are bounded: `sanitizeResult` refuses an identifier past
 * `DECISION_IDENTIFIER_MAX_LENGTH` or with no visible content, and refuses it
 * by throwing, before the decision is written. So the predicate the corpus
 * applies is applied here, where the value is produced; a header this cannot
 * read leaves the docket unstated, and the listing's own case number stays
 * the identity it already was.
 */
const persistableDocket = (docket: string): string | undefined =>
  isDecisionIdentifier({
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: docket,
  })
    ? docket
    : undefined;

export const huDocketFrom = (lines: readonly string[]): string | undefined => {
  for (const block of lines) {
    // A soft break renders as a newline inside one line rather than ending
    // it (`runContentVisibleText` maps `break` to "\n"), so a header paragraph built
    // with `\line` instead of `\par` carries the rest of the document with
    // it. The docket is stated on its own visual line, so read those: an
    // unbounded slice of the block took the whole body into the docket.
    for (const rawLine of block.split("\n")) {
      const trimmed = rawLine.trim();
      const labelled = docketAfterLabel(trimmed);
      if (labelled !== undefined) {
        return persistableDocket(labelled);
      }
      const legacy = LEGACY_DOCKET_LINE.exec(trimmed)?.groups?.["docket"];
      if (legacy !== undefined) {
        return persistableDocket(legacy);
      }
    }
  }
  return undefined;
};

// ── Anonymisation ────────────────────────────────────────

/**
 * The placeholder vocabulary the publisher substitutes for personal data under
 * Bszi. 166. §, in both of its spellings: the current era's numbered tokens
 * (`név1`, `cég2`, `Terhelt1`) and the legacy era's spelled-out forms
 * (`alperes neve (címe)`, `terhelt születési helye`).
 *
 * Matched on the text rather than on markup because only one era marks them at
 * all: a DOCX places each placeholder in its own run and marks nothing, an RTF
 * sets them in a colour whose table entry is plain black. The colour is kept
 * too — a coloured run is anonymised whatever its words — so the token list is
 * the floor, not the whole rule.
 */
const PLACEHOLDER_STEMS = [
  "név",
  "cím",
  "cég",
  "dátum",
  "szám",
  "felperes",
  "alperes",
  "terhelt",
  "vádlott",
  "gyanúsított",
  "kérelmező",
  "kérelmezett",
  "tanú",
  "sértett",
  "adószám",
  "bankszámlaszám",
  "email",
  "telefonszám",
] as const;

/**
 * `név1`, `Terhelt1`, `Gyanúsított 1.`, `cég12`. The token's number ends the
 * token: a number that runs on into a larger one ("a felperes 2007. évi",
 * "Felperes 5.300.000.-forint", "felperes 925.-Ft/db") is the court's own text
 * about that party, and so is a stem inside a longer word.
 */
const NUMBERED_PLACEHOLDER = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:${PLACEHOLDER_STEMS.join("|")})\s?\d{1,3}(?![\p{L}\p{N}]|[.,]\p{N}|\.-)\.?`,
  "giu",
);

/**
 * `alperes neve (címe)`, `I.rendű felperes neve`, `város neve`,
 * `terhelt születési helye`: the legacy era spells the field out in the
 * possessive instead of numbering it. The field word ends the token, so
 * "a felperes nevezett Rt." stays text.
 */
const SPELLED_PLACEHOLDER =
  /(?<![\p{L}\p{N}])(?:[IVX]+\.\s?rendű\s+)?(?:felperes|alperes|terhelt|vádlott|gyanúsított|kérelmező|kérelmezett|tanú|sértett|város|község|utca|munkáltató|védő)\s+(?:születési\s+)?(?:neve|címe|helye|ideje|lakcíme|székhelye|anyja\s+neve)(?![\p{L}\p{N}])/giu;

type AnonSpan = { readonly start: number; readonly end: number };

const anonSpansIn = (text: string): AnonSpan[] => {
  const spans: AnonSpan[] = [];
  for (const pattern of [NUMBERED_PLACEHOLDER, SPELLED_PLACEHOLDER]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      spans.push({ start, end: start + match[0].length });
    }
  }
  return spans.toSorted((left, right) => left.start - right.start);
};

/** Split one run's text at its placeholder spans, marking each as anonymized. */
const textInlinesOf = (run: DocRun): Inline[] => {
  if (run.colored) {
    // The publisher coloured the whole run; every character in it is redacted.
    return [{ type: "text", text: run.text, anonymized: true }];
  }
  const spans = anonSpansIn(run.text);
  if (spans.length === 0) {
    return [{ type: "text", text: run.text }];
  }
  const inlines: Inline[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    if (start < cursor) {
      continue;
    }
    if (start > cursor) {
      inlines.push({ type: "text", text: run.text.slice(cursor, start) });
    }
    inlines.push({
      type: "text",
      text: run.text.slice(start, end),
      anonymized: true,
    });
    cursor = end;
  }
  if (cursor < run.text.length) {
    inlines.push({ type: "text", text: run.text.slice(cursor) });
  }
  return inlines;
};

const inlinesOf = (runs: readonly DocRun[]): Inline[] =>
  runs.flatMap((run) => {
    const text = textInlinesOf(run);
    const italic: Inline[] = run.italic
      ? [{ type: "italic", children: text }]
      : text;
    return run.bold ? [{ type: "bold", children: italic }] : italic;
  });

// ── Paragraph numbers ────────────────────────────────────

/** `[1]`, `[42]`: the number the court itself cites its paragraphs by. */
const COURT_PARAGRAPH_NUMBER = /^\[(?<number>\d{1,4})\]\s*/u;

/**
 * The bracketed number a body line opens with, on its first line or after
 * the soft break that follows a title (`Kereset` + `w:br` + `[2] …`);
 * undefined for a note, a table or a line without one. After a soft break the
 * number counts only when the line before it is shaped as a title, as only
 * then does the paragraph split there (`Az idézet szövege:` + `w:br` +
 * `[143] …` stays one unnumbered paragraph).
 */
const bracketedNumberOf = (item: DocItem): number | undefined => {
  if (item.type !== "line" || item.line.kind !== "body") {
    return undefined;
  }
  const { runs, text } = item.line.value;
  const opening = COURT_PARAGRAPH_NUMBER.exec(text.trim())?.groups?.["number"];
  if (opening !== undefined) {
    return parseIntegerToken(opening).unwrapOr(undefined);
  }
  const split = titleBeforeSoftBreak(runs);
  if (
    split === null ||
    !isPrintedSubheading(normalizeInlineLine(inlinesOf(split.title)).plainText)
  ) {
    return undefined;
  }
  const rest = split.rest.map((run) => run.text).join("");
  const number = COURT_PARAGRAPH_NUMBER.exec(rest.trimStart())?.groups?.[
    "number"
  ];
  return number === undefined
    ? undefined
    : parseIntegerToken(number).unwrapOr(undefined);
};

type NumberedPosition = { readonly value: number; readonly position: number };

type ChainLink = {
  readonly score: number;
  readonly skipped: number;
  readonly previous: number | undefined;
};

/** Whether a chain scores higher, or the same with fewer skipped numbers. */
const outranks = (link: ChainLink, other: ChainLink | undefined): boolean =>
  other === undefined ||
  link.score > other.score ||
  (link.score === other.score && link.skipped < other.skipped);

/**
 * The court's chain through one run: it opens at the run's first number, the
 * court's first paragraph. A paragraph scores 2 and a step that skips numbers
 * costs 3, so a jump pays off only when more than one paragraph follows it in
 * order. Returns the indices into `run` of the chain's numbers.
 */
const courtChainOf = (run: readonly NumberedPosition[]): number[] => {
  const links: (ChainLink | undefined)[] = [];
  let best = 0;
  for (const [index, { value }] of run.entries()) {
    let link: ChainLink | undefined =
      index === 0 ? { score: 2, skipped: 0, previous: undefined } : undefined;
    for (let earlier = 0; earlier < index; earlier += 1) {
      const from = links[earlier];
      const before = run[earlier]?.value;
      if (from === undefined || before === undefined || before >= value) {
        continue;
      }
      const step = value - before - 1;
      const candidate: ChainLink = {
        score: from.score + 2 - (step === 0 ? 0 : 3),
        skipped: from.skipped + step,
        previous: earlier,
      };
      if (outranks(candidate, link)) {
        link = candidate;
      }
    }
    links[index] = link;
    if (link !== undefined && outranks(link, links[best])) {
      best = index;
    }
  }
  const chain: number[] = [];
  for (
    let index: number | undefined = run.length === 0 ? undefined : best;
    index !== undefined;
    index = links[index]?.previous
  ) {
    chain.push(index);
  }
  return chain;
};

/**
 * Which of the bracketed numbers, given in document order, are the court's
 * own paragraph numbers. A court numbers its paragraphs in order, while a
 * paragraph it quotes from another decision keeps the number it had there
 * (`[43]` of a Constitutional Court ruling between the court's `[114]` and
 * `[115]`). The court's numbers are the rising chain from its first number
 * that keeps the most paragraphs in step, so a quotation numbered below or
 * above the court's run is left out, while a number the court itself skips
 * is kept once its numbering carries on from there. A `[1]` followed by a
 * `[2]` starts a new run, as a court may number each part afresh.
 *
 * Returns the positions (indices into `numbers`) of the court's numbers.
 */
export const courtNumberPositions = (
  numbers: readonly (number | undefined)[],
): Set<number> => {
  const candidates = numbers.flatMap((value, position) =>
    value === undefined ? [] : [{ value, position }],
  );
  const runs: NumberedPosition[][] = [];
  for (const [index, candidate] of candidates.entries()) {
    const restarts =
      index > 0 && candidate.value === 1 && candidates[index + 1]?.value === 2;
    const run = runs.at(-1);
    if (run === undefined || restarts) {
      runs.push([candidate]);
    } else {
      run.push(candidate);
    }
  }
  return new Set(
    runs.flatMap((run) =>
      courtChainOf(run).flatMap((index) => {
        const position = run[index]?.position;
        return position === undefined ? [] : [position];
      }),
    ),
  );
};

/**
 * What the next line of the body is, as evidence for the line before it: a
 * title heads the court's next numbered paragraph, or the closing part when
 * the court titles that too (`Záró rész` before the place and date).
 */
type NextBodyLine = "numbered-paragraph" | "closing" | "other";

/**
 * The next body line after `index`, past the notes and blank lines between.
 * A table is not a numbered paragraph, nor is the end of the document.
 */
const nextBodyLineAfter = (
  items: readonly DocItem[],
  index: number,
  closingItem: number | undefined,
): NextBodyLine => {
  for (let next = index + 1; next < items.length; next += 1) {
    const item = items[next];
    if (item === undefined || item.type === "table") {
      return "other";
    }
    if (item.line.kind === "note") {
      continue;
    }
    const text = item.line.value.text.trim();
    if (text.length === 0) {
      continue;
    }
    if (COURT_PARAGRAPH_NUMBER.test(text)) {
      return "numbered-paragraph";
    }
    return next === closingItem ? "closing" : "other";
  }
  return "other";
};

type RunWeight = "bold" | "regular";

/** Bold when every visible character of the line is set in bold. */
const weightOf = (runs: readonly DocRun[]): RunWeight => {
  const visible = runs.filter(({ text }) => text.trim().length > 0);
  return visible.length > 0 && visible.every(({ bold }) => bold)
    ? "bold"
    : "regular";
};

/**
 * How the last body paragraph ended. One that runs on may continue in the
 * next line, so only a line its weight sets apart can be a title after it.
 */
type PreviousParagraph =
  | { readonly type: "finished" }
  | { readonly type: "runs-on"; readonly weight: RunWeight };

const FINISHED_PARAGRAPH: PreviousParagraph = { type: "finished" };

type TitleBeforeSoftBreak = {
  readonly title: readonly DocRun[];
  readonly rest: readonly DocRun[];
};

/**
 * A title the court sets on the first line of a paragraph and then, after a
 * soft break, the numbered paragraph it heads (`Kereset` + `w:br` + `[2] …`).
 * Splits the runs there, so each part keeps its own formatting; null when the
 * line after the first break does not open a numbered paragraph.
 */
const titleBeforeSoftBreak = (
  runs: readonly DocRun[],
): TitleBeforeSoftBreak | null => {
  const text = runs.map((run) => run.text).join("");
  const breakAt = text.indexOf("\n");
  if (
    breakAt <= 0 ||
    !COURT_PARAGRAPH_NUMBER.test(text.slice(breakAt + 1).trimStart())
  ) {
    return null;
  }
  const title: DocRun[] = [];
  const rest: DocRun[] = [];
  let start = 0;
  for (const run of runs) {
    const end = start + run.text.length;
    if (end <= breakAt) {
      title.push(run);
    } else if (start > breakAt) {
      rest.push(run);
    } else {
      const head = run.text.slice(0, breakAt - start);
      const tail = run.text.slice(breakAt - start + 1);
      if (head.length > 0) {
        title.push({ ...run, text: head });
      }
      if (tail.length > 0) {
        rest.push({ ...run, text: tail });
      }
    }
    start = end;
  }
  return { title, rest };
};

// ── Parse ────────────────────────────────────────────────

export type ParseHuBhgyInput = {
  /** The decision, as either reader answered. */
  document: FolioDocument;
  /** The docket the listing states, which stays the decision's case number. */
  listedCaseNumber: string;
  /** Listing year is consistency evidence, never a complete date. */
  listedDecisionYear: number | undefined;
  court: string;
  sourceUrl: string;
  documentUrl: string;
  documentId: string;
  /** Provisions the listing tagged, for the AST's metadata header. */
  statutes: readonly string[];
};

export type ParseHuBhgyOutput = {
  documentAst: DecisionDocumentAst;
  fulltext: string;
  sections: DecisionSection[];
  /** Read off the document; the listing states only the year. */
  decisionDate: string | undefined;
  decisionDateResolution: HuDecisionDateResolution;
  /** Read off the title lines, lowercase Hungarian (rule 8). */
  decisionType: string | undefined;
  /** The full docket the document prints, where it differs from the listed one. */
  documentDocket: string | undefined;
  /** The instance chain the document names, as printed. */
  relatedProceedings: readonly string[];
  /** The bench, from the panel block the header labels. */
  judges: readonly DecisionJudgeInput[];
  /** Header labels the document printed, for the adapter's field inventory. */
  headerLabels: readonly HuBhgyHeaderLabel[];
  /** Control words the RTF reader did not recognise, for the parse signal. */
  readerWarnings: readonly string[];
};

/**
 * The header labels a document prints, for the adapter's field inventory.
 *
 * The same walk the parse makes, over the same matcher: a label the parse
 * reads a value from and a label the inventory declares cannot be two lists.
 */
export const huBhgyHeaderLabelsOf = (
  document: FolioDocument,
): readonly HuBhgyHeaderLabel[] => {
  const labels = new Set<HuBhgyHeaderLabel>();
  for (const item of itemsOf(document.package.document.content)) {
    if (item.type !== "line" || item.line.kind !== "body") {
      continue;
    }
    // The header ends where the first section does. Past it a sentence can
    // open with a party's name, and a label is only a label in the header.
    if (sectionHeadingIn(headingKey(item.line.value.text)) !== null) {
      break;
    }
    const labelled = huBhgyHeaderLabelIn(item.line.value.text);
    if (labelled !== null) {
      labels.add(labelled.label);
    }
  }
  return [...labels];
};

type HeadingParts = Omit<HeadingBlock, "id" | "anchorId">;
type ParagraphParts = Omit<ParagraphBlock, "id" | "anchorId">;
type TableParts = Omit<TableBlock, "id" | "anchorId">;

/**
 * One counter over every block, so ids and anchors are unique and stable for
 * the document's order. Three entry points rather than one over the union:
 * `Omit` distributes badly over `Block`, and the alternative is a cast.
 */
type BlockBuilder = {
  blocks: Block[];
  heading: (parts: HeadingParts) => void;
  paragraph: (parts: ParagraphParts) => void;
  table: (parts: TableParts) => void;
};

const createBlockBuilder = (): BlockBuilder => {
  const blocks: Block[] = [];
  let index = 0;
  const nextBlockId = (prefix: string): { id: string; anchorId: string } => {
    index += 1;
    return { id: `b${index}`, anchorId: `${prefix}-${index}` };
  };
  return {
    blocks,
    heading: (parts) => {
      blocks.push({ ...nextBlockId("h"), ...parts });
    },
    paragraph: (parts) => {
      blocks.push({ ...nextBlockId("p"), ...parts });
    },
    table: (parts) => {
      blocks.push({ ...nextBlockId("t"), ...parts });
    },
  };
};

const BODY_ROLE = {
  front: "intro",
  operative: "holding",
  reasoning: "argumentation",
  closing: "closing",
  certification: "closing",
} as const satisfies Record<Region, ParagraphRole>;

const HEADING_ROLE_BY_LEVEL = {
  1: "section-heading",
  2: "section-heading",
} as const;

export const parseHuBhgyDecision = (
  input: ParseHuBhgyInput,
): ParseHuBhgyOutput => {
  const items = itemsOf(
    input.document.package.document.content,
    createParagraphLineReader(input.document, lineOf),
  );

  const builder = createBlockBuilder();
  const lineTexts: string[] = [];
  const relatedProceedings: string[] = [];
  const panelLines: string[] = [];
  const statedLabels = new Set<HuBhgyHeaderLabel>();
  /** The header label the lines below a labelled one still belong to. */
  let continuedRole: ParagraphRole | null = null;
  let region: Region = "front";
  /** Whether the last level-1 heading was the reasons' own (`Indokolás`). */
  let underReasonsHeading = false;
  let previousParagraph: PreviousParagraph = FINISHED_PARAGRAPH;
  /**
   * Read through a call: the line handlers move `region`, and a direct
   * comparison after them would still see the value narrowed before them.
   */
  const inFrontMatter = (): boolean => region === "front";
  const decisionDateResolution = decisionDateResolutionOf(items, input);
  const decisionDate =
    decisionDateResolution.type === "resolved"
      ? decisionDateResolution.date
      : undefined;
  // Region changes are independent of metadata resolution, but require a
  // unique owned closing tail, never just a date-shaped first visual line.
  const qualifiedClosings = decisionDateResolution.candidates.filter(
    (candidate) => candidate.qualification === "own-closing",
  );
  const closingItem =
    new Set(qualifiedClosings.map((candidate) => candidate.date)).size === 1
      ? qualifiedClosings.find((candidate) => candidate.visualLine === 0)?.item
      : undefined;
  /** Lines before the first section heading, where the kind is printed. */
  const titleLines: string[] = [];
  /** The items whose bracketed number is the court's own paragraph number. */
  const courtNumbered = courtNumberPositions(items.map(bracketedNumberOf));
  /** The item being read, so a paragraph knows whether its number counts. */
  let currentItem = 0;

  /**
   * Whether a line of the reasons is a title the court prints there. Besides
   * its shape, a title heads the court's next numbered paragraph or the
   * closing part; after a paragraph that runs on, it must also be set apart
   * in bold, since a plain line there may finish that paragraph's sentence.
   */
  const opensTitle = (runs: readonly DocRun[], next: NextBodyLine): boolean => {
    if (
      region !== "reasoning" ||
      !underReasonsHeading ||
      next === "other" ||
      !isPrintedSubheading(normalizeInlineLine(inlinesOf(runs)).plainText)
    ) {
      return false;
    }
    switch (previousParagraph.type) {
      case "finished":
        return true;
      case "runs-on":
        return (
          previousParagraph.weight === "regular" && weightOf(runs) === "bold"
        );
      default:
        previousParagraph satisfies never;
        return panic("Unhandled paragraph ending");
    }
  };

  const emitTitle = (runs: readonly DocRun[]): void => {
    const normalized = normalizeInlineLine(inlinesOf(runs));
    previousParagraph = FINISHED_PARAGRAPH;
    builder.heading({
      type: "heading",
      level: 2,
      role: HEADING_ROLE_BY_LEVEL[2],
      inlines: normalized.inlines,
      plainText: normalized.plainText,
    });
  };

  /**
   * A body line of the decision's own text: a court-numbered paragraph, an
   * unnumbered one, or a title the court prints inside its reasons, on a line
   * of its own or before a soft break.
   */
  const emitBodyText = (runs: readonly DocRun[], next: NextBodyLine): void => {
    const split = titleBeforeSoftBreak(runs);
    if (split !== null && opensTitle(split.title, "numbered-paragraph")) {
      emitTitle(split.title);
      emitBodyText(split.rest, next);
      return;
    }
    const normalized = normalizeInlineLine(inlinesOf(runs));
    const { match: numbered, line: unnumbered } = stripInlineLinePrefix(
      normalized,
      COURT_PARAGRAPH_NUMBER,
    );
    const printedNumber = numbered?.groups?.["number"];
    const number =
      printedNumber !== undefined && courtNumbered.has(currentItem)
        ? printedNumber
        : undefined;
    const role: ParagraphRole = BODY_ROLE[region];
    if (number === undefined && opensTitle(runs, next)) {
      emitTitle(runs);
      return;
    }
    previousParagraph = SENTENCE_FINISHED_END.test(normalized.plainText.trim())
      ? FINISHED_PARAGRAPH
      : { type: "runs-on", weight: weightOf(runs) };
    if (number === undefined) {
      // A quoted paragraph keeps its bracketed number as printed text.
      builder.paragraph({
        type: "paragraph",
        role,
        inlines: normalized.inlines,
        plainText: normalized.plainText,
      });
      return;
    }
    // The bracketed number is the citable paragraph number, so it is kept as
    // structure: a citation names `[31]`, and a prefix inside the text would
    // make every search for the paragraph's words find the number too.
    builder.paragraph({
      type: "paragraph",
      role,
      number: parseIntegerToken(number).unwrapOr(undefined),
      inlines: unnumbered.inlines,
      plainText: unnumbered.plainText,
    });
  };

  const classifyBodyLine = (
    body: BodyDocumentLine<DocLineData>,
    next: NextBodyLine,
  ): void => {
    const line = body.value;
    const key = headingKey(line.text);

    if (region === "certification") {
      builder.paragraph({
        type: "paragraph",
        role: "signature",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }
    if (key.startsWith(KIADMANY)) {
      region = "certification";
      builder.paragraph({
        type: "paragraph",
        role: "closing",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }
    if (region === "front") {
      titleLines.push(line.text);
      // Court numbering ends the caption even when its heading is absent.
      if (COURT_PARAGRAPH_NUMBER.test(line.text.trim())) {
        region = "reasoning";
      }
    }

    // ── A section heading the publisher prints ──
    const heading = sectionHeadingIn(key);
    if (heading !== null) {
      region = heading.region ?? region;
      if (heading.level === 1) {
        underReasonsHeading = heading.key === REASONS_HEADING_KEY;
      }
      previousParagraph = FINISHED_PARAGRAPH;
      builder.heading({
        type: "heading",
        level: heading.level,
        role: HEADING_ROLE_BY_LEVEL[heading.level],
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    // ── The operative part's own introduction ──
    if (
      opensOperativePart(
        key,
        line.text,
        region === "front" && statedLabels.size > 0,
      )
    ) {
      region = "operative";
      underReasonsHeading = false;
      builder.heading({
        type: "heading",
        level: 1,
        role: "section-heading",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    if (REPUBLIC_FORMULAE.has(key)) {
      builder.paragraph({
        type: "paragraph",
        role: "front-matter",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    // ── The document's own title block ──
    // Every earlier region transition emits a block, so an empty builder
    // means this is the document's first unclassified line.
    if (builder.blocks.length === 0) {
      builder.heading({
        type: "heading",
        level: 1,
        role: "decision-title",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    // A closing formula ends even an unlabelled continuation of the header.
    if (currentItem === closingItem) {
      region = "closing";
      builder.paragraph({
        type: "paragraph",
        role: "closing",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    // ── Header labels ──
    //
    // A labelled line runs over as many lines as its value needs — one per
    // judge of the bench, one per defendant, the court below on the line after
    // its own label — so the role carries to the unlabelled lines that follow
    // it and ends where the header does.
    if (region === "front") {
      const labelled = huBhgyHeaderLabelIn(line.text);
      const role = labelled?.role ?? continuedRole;
      if (labelled !== null) {
        statedLabels.add(labelled.label);
      }
      if (role !== null) {
        continuedRole = role;
        if (role === "history") {
          relatedProceedings.push(line.text);
        }
        if (role === "panel") {
          panelLines.push(labelled === null ? line.text : labelled.value);
        }
        builder.paragraph({
          type: "paragraph",
          role,
          inlines: inlinesOf(line.runs),
          plainText: line.text,
        });
        return;
      }
    }

    if (region === "closing") {
      builder.paragraph({
        type: "paragraph",
        role: "signature",
        inlines: inlinesOf(line.runs),
        plainText: line.text,
      });
      return;
    }

    // ── Body text ──
    //
    // A footnote returned above, so a note's date-shaped line never dates the
    // decision; nor does the kiadmány's, which opens the closing region first.
    emitBodyText(line.runs, next);
  };

  const emitLine = (line: DocLine, next: NextBodyLine): void => {
    const value = line.kind === "body" ? line.value : line.note.value;
    if (value.text.trim().length === 0) {
      return;
    }
    lineTexts.push(value.text);
    if (line.kind === "body") {
      classifyBodyLine(line, next);
      // Certification can begin after a soft break and continue in later
      // paragraphs; keep the date found before it, but read no date past it.
      if (
        value.text
          .split("\n")
          .some((text) => headingKey(text).startsWith(KIADMANY))
      ) {
        region = "certification";
      }
      return;
    }
    const { label, noteId } = line.note;
    builder.paragraph({
      type: "paragraph",
      role: "apparatus",
      note: { type: "footnote", label, noteId },
      inlines: inlinesOf(value.runs),
      plainText: value.text,
    });
  };

  for (const [index, item] of items.entries()) {
    currentItem = index;
    if (item.type === "line") {
      emitLine(item.line, nextBodyLineAfter(items, index, closingItem));
      continue;
    }
    const rows: TableCell[][] = item.table.rows.map((row) =>
      row.map((cell) => ({
        inlines: inlinesOf(cell.value.runs),
        plainText: cell.value.text,
      })),
    );
    const plainText = item.table.rows
      .map((row) => row.map(({ value }) => value.text).join("\t"))
      .join("\n");
    if (plainText.trim().length === 0) {
      continue;
    }
    lineTexts.push(plainText);
    // A sentence does not run on through a table into a line after it.
    previousParagraph = FINISHED_PARAGRAPH;
    if (inFrontMatter()) {
      for (const row of item.table.rows) {
        const labelled = huBhgyHeaderLabelIn(
          row.map(({ value }) => value.text).join("\t"),
        );
        if (labelled !== null) {
          statedLabels.add(labelled.label);
        }
      }
    }
    builder.table({ type: "table", rows, plainText });
  }

  const { blocks } = builder;
  const fulltext = blocks
    .map(({ plainText }) => plainText.trim())
    .filter((text) => text.length > 0)
    .join("\n\n");

  const documentDocket = huDocketFrom(lineTexts);
  const ast: DecisionDocumentAst = {
    version: 1,
    source: {
      system: HU_BHGY_SOURCE_SYSTEM,
      documentId: input.documentId,
      webUrl: input.sourceUrl,
      printUrl: input.documentUrl,
    },
    metadata: {
      caseNumber: input.listedCaseNumber,
      // Hungary issues no ECLI.
      ecli: null,
      court: input.court,
      decisionDate: decisionDate ?? null,
      decisionType: huDecisionTypeFrom(titleLines) ?? null,
      keywords: [],
      statutes: [...input.statutes],
    },
    blocks,
  };

  return {
    documentAst: ast,
    fulltext,
    sections: sectionsFromAst(blocks, "paragraph-anchor"),
    decisionDate,
    decisionDateResolution,
    decisionType: huDecisionTypeFrom(titleLines),
    documentDocket,
    relatedProceedings,
    judges: huPanelJudgesFrom(panelLines),
    headerLabels: [...statedLabels],
    readerWarnings: arrayOrEmpty(input.document.warnings),
  };
};
