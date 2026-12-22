/**
 * The listing and PDF arrive separately. The parser reports the rows it
 * removed before building blocks. Only excuse their text if the stored
 * decision accounts for every value and an independent read of the PDF
 * confirms the entire prefix. Never derive the body from the parser.
 */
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

const accountedFor = (
  rows: readonly string[],
  stored: StoredHeader,
): boolean => {
  const values = new Map([
    ["Súd", stored.court],
    ["Spisová značka", stored.caseNumber],
    ["Identifikačné číslo súdneho spisu", stored.identifikacneCislo],
    ["Dátum vydania rozhodnutia", stored.decisionDate],
    ["Meno a priezvisko sudcu, VSÚ", stored.judge],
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
  omittedMetadataRows: readonly string[];
  decision: StoredHeader;
};

export const decisionTextLines = (
  lines: readonly string[],
  { omittedMetadataRows, decision }: HeaderEvidence,
): readonly string[] => {
  if (!accountedFor(omittedMetadataRows, decision)) {
    return lines;
  }
  const prefix = compact(omittedMetadataRows.join(""));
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

export const projectSkCourtsDocument = async (
  pdfBytes: Uint8Array,
  evidence: HeaderEvidence,
): Promise<RetentionProjection> => {
  const projection = await projectPdfText(pdfBytes);
  if (projection.type !== "source" || typeof projection.source === "string") {
    return projection;
  }
  return {
    ...projection,
    source: {
      type: "paragraphs",
      paragraphs: decisionTextLines(projection.source.paragraphs, evidence),
    },
  };
};
