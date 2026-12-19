// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
import { panic } from "better-result";
// parser-output-unchanged: candidates are validated against their source paragraphs, the text their validation markup held.
/**
 * Which text column of an opinion row becomes its document.
 *
 * Columns are tried in a fixed precedence, structural XML first. A column is
 * dispatched on the structure it holds, not its name: `html_with_citations`
 * may hold Harvard XML, a preformatted body or HTML. An unusable candidate
 * is recorded and the next one tried; a parsed candidate must also pass the
 * shared content-retention check. A candidate needing assets or a spent
 * budget ends the selection: a lower column would stand in for text it does
 * not hold.
 */

// parser-output-unchanged: the candidate check reads the same validateAst verdict; only the logging moved to the pipeline.
// parser-output-unchanged: imports the same snapshot row shape from its pure parser module.
import type { OpinionRow } from "@stll/case-law-parsers/courtlistener/opinion-row";
import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { validateAst } from "@stll/case-law-parsers/validate-ast";

import {
  type FormatInput,
  parseHarvardXml,
  withoutXmlDeclaration,
} from "./harvard-xml";
import { COURTLISTENER_HTML_PARSERS } from "./html";
import {
  COURTLISTENER_TEXT_LIMITS,
  type CourtListenerTextLimit,
  createTextBudget,
  type FormatParse,
  type ParsedOpinionText,
  TEXT_CANDIDATE_UNUSABLE,
  type TextBudget,
  type TextCandidateUnusable,
} from "./outcome";
import { parsePlainText, parsePreformatted } from "./plain-text";
import { plainTextStructureOf } from "./plain-text-structure";
import {
  type PublishedTextDefect,
  publishedTextDefects,
} from "./source-defects";
import {
  classifyCourtListenerText,
  COURTLISTENER_TEXT_USABILITY,
  type CourtListenerTextUsability,
} from "./usability";
import { courtListenerValidationPolicy } from "./validation-policy";

/** Text columns in precedence order. `xml_scan` is never text: see below. */
export const COURTLISTENER_TEXT_FORMATS = [
  "xml_harvard",
  "html_with_citations",
  "html_lawbox",
  "html_columbia",
  "html_anon_2020",
  "html",
  "plain_text",
] as const satisfies readonly (keyof OpinionRow)[];

export type CourtListenerTextFormat =
  (typeof COURTLISTENER_TEXT_FORMATS)[number];

/** The structure a column holds, which decides its parser. */
export type TextStructure = "xml" | "pre" | "plain" | "html";

const OPINION_ROOT = /^<opinion[\s>/]/u;
const PREFORMATTED_ROOT = /^<pre[\s>]/iu;

export const textStructureOf = (
  format: CourtListenerTextFormat,
  text: string,
  budget: TextBudget = createTextBudget(),
): TextStructure => {
  if (format === "plain_text") {
    return plainTextStructureOf(text, budget);
  }
  const head = withoutXmlDeclaration(text).trimStart();
  if (format === "xml_harvard" || OPINION_ROOT.test(head)) {
    return "xml";
  }
  return PREFORMATTED_ROOT.test(head) ? "pre" : "html";
};

/**
 * The column read by the parser of the structure it holds. A body opening
 * with `<pre>` that also carries other markup is HTML, read by the column's
 * HTML entry point.
 */
const parseCandidate = (
  format: CourtListenerTextFormat,
  structure: TextStructure,
  input: FormatInput,
): { structure: TextStructure; parsed: FormatParse } => {
  switch (structure) {
    case "xml":
      return { structure, parsed: parseHarvardXml(input) };
    case "plain":
      return { structure, parsed: parsePlainText(input) };
    case "pre": {
      const parsed = parsePreformatted(input);
      if (parsed !== null) {
        return { structure, parsed };
      }
      return parseCandidate(format, "html", input);
    }
    case "html":
      return format === "xml_harvard"
        ? panic(`${format} is never read as HTML`)
        : {
            structure,
            parsed:
              COURTLISTENER_HTML_PARSERS[
                format === "plain_text" ? "html" : format
              ](input),
          };
    default: {
      structure satisfies never;
      return panic(`Unhandled text structure: ${String(structure)}`);
    }
  }
};

type CandidateAttempt = {
  readonly format: CourtListenerTextFormat;
  readonly structure: TextStructure;
  readonly reason: TextCandidateUnusable;
};

export type OpinionTextSelection =
  | {
      readonly status: "parsed";
      readonly format: CourtListenerTextFormat;
      readonly structure: TextStructure;
      readonly text: ParsedOpinionText;
      readonly sourceDefects: readonly PublishedTextDefect[];
      readonly attempts: readonly CandidateAttempt[];
    }
  | {
      readonly status: "requires-assets";
      /** `xml_scan` when a scan layout was the only representation left. */
      readonly format: CourtListenerTextFormat | "xml_scan";
      /** Graphic constructs by element name; none for a scan layout. */
      readonly graphics: Readonly<Record<string, number>>;
      readonly attempts: readonly CandidateAttempt[];
    }
  | {
      readonly status: "over-limit";
      readonly limit: CourtListenerTextLimit;
      readonly attempts: readonly CandidateAttempt[];
    }
  | {
      readonly status: "no-usable-text";
      readonly attempts: readonly CandidateAttempt[];
    };

const RESIDUE = "MARKUP_RESIDUE";

type CandidateValidation =
  | { status: "accepted"; sourceDefects: PublishedTextDefect[] }
  | { status: "refused"; reason: TextCandidateUnusable };

const validateCandidate = (text: ParsedOpinionText): CandidateValidation => {
  // Measured, not logged: the verdict decides whether this column is used or
  // the next one tried, a refusal is recorded in the attempts, and the
  // pipeline reports retention for the document it stores.
  const result = validateAst(
    { type: "paragraphs", paragraphs: text.validationParagraphs },
    text.units.flatMap(({ blocks }) => [...blocks]),
    { sourcePolicy: courtListenerValidationPolicy },
  );
  const sourceDefects = publishedTextDefects(text, result);
  if (sourceDefects !== null) {
    return { status: "accepted", sourceDefects };
  }
  return {
    status: "refused",
    reason: result.issues.some(({ code }) => code === RESIDUE)
      ? TEXT_CANDIDATE_UNUSABLE.MARKUP_RESIDUE
      : TEXT_CANDIDATE_UNUSABLE.CONTENT_LOSS,
  };
};

export type CourtListenerTextOpinion = {
  readonly row: OpinionRow;
  readonly type: OpinionType;
};

type ReadColumnOptions = CourtListenerTextOpinion & {
  readonly budget: TextBudget;
  readonly format: CourtListenerTextFormat;
};

/** One column, read by the parser of the structure it holds. */
const parseColumn = ({ budget, format, row, type }: ReadColumnOptions) =>
  parseCandidate(format, textStructureOf(format, row[format], budget), {
    text: row[format],
    prefix: `o${row.id}`,
    rowType: type,
    budget,
  });

/** Whether a parsed column holds an opinion, not a notice in its place. */
export const columnUsability = (
  units: ParsedOpinionText["units"],
): CourtListenerTextUsability =>
  classifyCourtListenerText(
    units
      .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
      .join("\n\n"),
  );

/** One column, parsed and held to the checks of shown text. */
type ColumnReading =
  | {
      readonly status: "accepted";
      readonly structure: TextStructure;
      readonly text: ParsedOpinionText;
      readonly sourceDefects: readonly PublishedTextDefect[];
    }
  | {
      readonly status: "unusable";
      readonly structure: TextStructure;
      readonly reason: TextCandidateUnusable;
    }
  | Exclude<FormatParse, { status: "parsed" | "unusable" }>;

const readColumn = (options: ReadColumnOptions): ColumnReading => {
  const { budget, format, row } = options;
  const source = row[format];
  if (source.trim() === "") {
    return {
      status: "unusable",
      structure: textStructureOf(format, source),
      reason: TEXT_CANDIDATE_UNUSABLE.BLANK,
    };
  }
  const { parsed, structure } = parseColumn(options);
  switch (parsed.status) {
    case "parsed": {
      const usability = columnUsability(parsed.text.units);
      if (usability !== COURTLISTENER_TEXT_USABILITY.USABLE) {
        return { status: "unusable", structure, reason: usability };
      }
      const validation = validateCandidate(parsed.text);
      switch (validation.status) {
        case "accepted":
          budget.blocks += parsed.text.units.reduce(
            (sum, { blocks }) => sum + blocks.length,
            0,
          );
          return {
            status: "accepted",
            structure,
            text: parsed.text,
            sourceDefects: validation.sourceDefects,
          };
        case "refused":
          return { status: "unusable", structure, reason: validation.reason };
        default:
          validation satisfies never;
          return panic("Unhandled candidate validation");
      }
    }
    case "unusable":
      return { status: "unusable", structure, reason: parsed.reason };
    case "requires-assets":
    case "over-limit":
      return parsed;
    default: {
      parsed satisfies never;
      return panic(`Unhandled text outcome: ${String(parsed)}`);
    }
  }
};

/** The columns of `row` after `selected` in precedence that hold anything. */
export const lowerColumnFormats = (
  row: OpinionRow,
  selected: CourtListenerTextFormat,
): CourtListenerTextFormat[] =>
  COURTLISTENER_TEXT_FORMATS.slice(
    COURTLISTENER_TEXT_FORMATS.indexOf(selected) + 1,
  ).filter((format) => row[format].trim() !== "");

/**
 * One lower column, parsed on a budget of its own: it is compared with the
 * selected text, so one that costs too much says nothing against the opinion.
 * It is never shown, so it skips the checks of shown text; its parser still
 * refuses a column whose text it does not keep. No tree is built past
 * `domNodes`, and `domNodes` of the result counts every node built, whatever
 * the outcome: a refused column has cost its work too.
 */
export const parseLowerColumn = (
  opinion: CourtListenerTextOpinion,
  format: CourtListenerTextFormat,
  domNodes: number,
) => {
  const budget = createTextBudget();
  const unavailable = Math.max(
    0,
    COURTLISTENER_TEXT_LIMITS.DOM_NODES - domNodes,
  );
  budget.domNodes = unavailable;
  const { parsed } = parseColumn({ ...opinion, budget, format });
  return {
    parsed,
    domNodes: budget.domNodes - unavailable + budget.probedNodes,
  };
};

/**
 * The first usable column of `row`, or why there is none. Scan-layout XML
 * holds positioned glyphs, not text: where it is all that is left, the
 * opinion needs its page images.
 */
export const selectOpinionText = ({
  budget,
  row,
  type,
}: CourtListenerTextOpinion & {
  readonly budget: TextBudget;
}): OpinionTextSelection => {
  const attempts: CandidateAttempt[] = [];
  for (const format of COURTLISTENER_TEXT_FORMATS) {
    const reading = readColumn({ budget, format, row, type });
    switch (reading.status) {
      case "accepted":
        return {
          status: "parsed",
          format,
          structure: reading.structure,
          text: reading.text,
          sourceDefects: reading.sourceDefects,
          attempts,
        };
      case "unusable":
        attempts.push({
          format,
          structure: reading.structure,
          reason: reading.reason,
        });
        if (
          reading.reason === TEXT_CANDIDATE_UNUSABLE.UNCLASSIFIED_PAGE_CHROME
        ) {
          return { status: "no-usable-text", attempts };
        }
        break;
      case "requires-assets":
        return {
          status: "requires-assets",
          format,
          graphics: reading.graphics,
          attempts,
        };
      case "over-limit":
        return { status: "over-limit", limit: reading.limit, attempts };
      default: {
        reading satisfies never;
        return panic(`Unhandled column reading: ${String(reading)}`);
      }
    }
  }
  return row.xml_scan.trim() === ""
    ? { status: "no-usable-text", attempts }
    : { status: "requires-assets", format: "xml_scan", graphics: {}, attempts };
};
