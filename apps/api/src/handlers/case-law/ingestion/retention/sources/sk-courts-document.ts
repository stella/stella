/**
 * The listing and PDF arrive separately. The parser reports the rows it
 * removed before building blocks. Only excuse their text if the stored
 * decision accounts for every value and an independent read of the PDF
 * confirms the entire prefix. Never derive the body from the parser.
 */
import { panic } from "better-result";

import type { RetentionProjection } from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { projectPdfText } from "@/api/handlers/case-law/ingestion/retention/sources/pdf-text";

type StoredHeader = {
  court: string;
  caseNumber: string;
  ecli: string | null;
  decisionDate: string | null;
  identifikacneCislo: string | null;
  judge: string | null;
};

const JUDGE_LABEL = "Meno a priezvisko sudcu, VSÚ";

/** The name the header table of a decision's PDF states, as printed. */
export const printedHeaderJudge = (rows: readonly string[]): string | null => {
  const prefix = `${JUDGE_LABEL}:`;
  const name = rows
    .find((row) => row.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
  return name === undefined || name === "" ? null : name;
};

const accountedFor = (
  rows: readonly string[],
  stored: StoredHeader,
): boolean => {
  const values = new Map([
    ["Súd", stored.court],
    ["Spisová značka", stored.caseNumber],
    ["Identifikačné číslo súdneho spisu", stored.identifikacneCislo],
    ["Dátum vydania rozhodnutia", stored.decisionDate],
    [JUDGE_LABEL, stored.judge],
    ["ECLI", stored.ecli],
  ]);
  for (const row of rows) {
    const colon = row.indexOf(":");
    const label = row.slice(0, colon);
    const expected = values.get(label);
    if (
      expected === undefined ||
      expected === null ||
      expected === "" ||
      colon < 1
    ) {
      return false;
    }
    values.delete(label);
    const printed = row.slice(colon + 1).trim();
    if (label === "Dátum vydania rozhodnutia") {
      const iso = printed.replace(
        /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/u,
        (_, day: string, month: string, year: string) =>
          `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
      );
      if (iso !== expected) {
        return false;
      }
    } else if (printed !== expected) {
      return false;
    }
  }
  return (
    !values.has("Súd") && !values.has("Spisová značka") && !values.has("ECLI")
  );
};

const compact = (value: string) => value.replace(/\s+/gu, "");

type HeaderEvidence = {
  /** The printed lines the parser reports it left out. */
  omittedLines: {
    metadataRows: readonly string[];
    pageHeaders: readonly { pageNumber: number; text: string }[];
  };
  decision: StoredHeader;
};

type LinesWithoutPageHeaders = {
  lines: readonly string[];
  /** Reported headers that are none, or that the file does not print. */
  unaccountedHeaders: number;
};

type PageHeaderOptions = { text: string; pageNumber: number; docket: string };

/**
 * A page's own number, a space, then the stored docket and nothing else. Read
 * here and not asked of the parser, whose reading is what the check judges.
 * The space counts: `27Ssk/1/2024` is another docket, not page 2 of `7Ssk`.
 */
const isPageHeader = ({
  text,
  pageNumber,
  docket,
}: PageHeaderOptions): boolean => {
  const [printedNumber, ...printedDocket] = text.trim().split(/\s+/u);
  return (
    pageNumber >= 2 &&
    printedNumber === String(pageNumber) &&
    printedDocket.join("") === compact(docket)
  );
};

/**
 * The file prints a header on one line, but this reading of it may give the
 * number and the docket, set far apart, as two.
 */
const HEADER_LINE_COUNTS = [1, 2] as const;

/**
 * The lines without the running headers the parser reported. Each page has
 * one, in page order, and only that page's header for the stored docket is
 * excused; any other line stays compared.
 */
export const withoutPageHeaders = (
  printed: readonly string[],
  { omittedLines, decision }: HeaderEvidence,
): LinesWithoutPageHeaders => {
  const docket = decision.caseNumber;
  const pages: number[] = [];
  for (const { pageNumber, text } of omittedLines.pageHeaders) {
    if (
      pageNumber > (pages.at(-1) ?? 0) &&
      isPageHeader({ text, pageNumber, docket })
    ) {
      pages.push(pageNumber);
    }
  }
  const lines: string[] = [];
  let found = 0;
  let index = 0;
  while (index < printed.length) {
    const start = index;
    const line = printed[start] ?? panic("The index stays inside the lines");
    const pageNumber = pages.at(found);
    const length =
      pageNumber === undefined
        ? undefined
        : HEADER_LINE_COUNTS.find((count) =>
            isPageHeader({
              text: printed.slice(start, start + count).join(" "),
              pageNumber,
              docket,
            }),
          );
    if (length === undefined) {
      lines.push(line);
      index += 1;
    } else {
      found += 1;
      index += length;
    }
  }
  return {
    lines,
    unaccountedHeaders: omittedLines.pageHeaders.length - found,
  };
};

export const decisionTextLines = (
  lines: readonly string[],
  { omittedLines, decision }: HeaderEvidence,
): readonly string[] => {
  if (!accountedFor(omittedLines.metadataRows, decision)) {
    return lines;
  }
  const prefix = compact(omittedLines.metadataRows.join(""));
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const part = compact(line);
    if (!prefix.startsWith(part, offset)) {
      return lines;
    }
    offset += part.length;
    if (offset === prefix.length) {
      return lines.slice(index + 1);
    }
  }
  return lines;
};

type SkCourtsProjection =
  | Exclude<RetentionProjection, { type: "source" }>
  | (Extract<RetentionProjection, { type: "source" }> &
      Pick<LinesWithoutPageHeaders, "unaccountedHeaders">);

export const projectSkCourtsDocument = async (
  pdfBytes: Uint8Array,
  evidence: HeaderEvidence,
  maxBytes?: number,
): Promise<SkCourtsProjection> => {
  const projection = await projectPdfText(pdfBytes, maxBytes);
  if (projection.type !== "source") {
    return projection;
  }
  if (typeof projection.source === "string") {
    return panic("A PDF's text is projected as its lines");
  }
  const { lines, unaccountedHeaders } = withoutPageHeaders(
    projection.source.paragraphs,
    evidence,
  );
  return {
    ...projection,
    source: {
      type: "paragraphs",
      paragraphs: decisionTextLines(lines, evidence),
    },
    unaccountedHeaders,
  };
};
