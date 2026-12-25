// The mock model's answer to a document translation
// (apps/api/src/lib/document-translation/ai.ts and bilingual/ai.ts). It answers
// from the request: the caller matches segments or rows by id and refuses a
// text whose formatting changed, so a fixed answer would translate nothing.

import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { CELL_OPEN } from "@/api/handlers/workspaces/cells/translate-marks";
import type {
  dispositionSchema,
  formattedTranslationSchema,
} from "@/api/lib/bilingual/ai";

const SEGMENTS = "Segments to translate:\n";
const TARGET =
  /^(?:Source language: .+?\. )?Target language: (?<target>[^.]+)\./u;
const OPENING_MARKER = /\[\[stella-translation:[^\]]+\]\]/gu;

/** Long enough for a person to leave the page while the job still runs. */
const TRANSLATION_DELAY_MS = 3000;

/**
 * Each text with its language in front, such as `[DE] The rent is due.`, or
 * `DE: The rent is due.` for an answer in a table.
 */
export const mockTranslatedSegments = (request: string) => {
  const target = TARGET.exec(request)?.groups?.["target"];
  const start = request.lastIndexOf(SEGMENTS);
  if (target === undefined || start === -1) {
    return null;
  }
  return request
    .slice(start + SEGMENTS.length)
    .split("\n")
    .flatMap((line) => {
      const separator = line.indexOf(": ");
      return separator === -1
        ? []
        : [
            {
              id: line.slice(0, separator),
              text: line.slice(separator + 2).replaceAll(
                OPENING_MARKER,
                // A table answer must keep its bracket marks as they are.
                (marker) =>
                  marker === CELL_OPEN
                    ? `${marker}${target}: `
                    : `${marker}[${target}] `,
              ),
            },
          ];
    });
};

const FORMATTED_ROWS = "\n\nFormatted rows to translate:\n";
const FORMATTED_ROW = /^#(?<ordinal>\d+): (?<inline>\[.*\])$/gmu;
// The source document stands before the language, without a line break.
const ROW_TARGET = /Target language: (?<target>[^.]+)\./gu;
const inlineSchema = v.array(
  v.variant("type", [
    v.object({ type: v.literal("text"), id: v.string(), text: v.string() }),
    v.object({ type: v.literal("control") }),
  ]),
);

/** Each row of a two-column document, with the language before its text. */
export const mockTranslatedRows = (
  request: string,
): v.InferOutput<typeof formattedTranslationSchema> | null => {
  const start = request.lastIndexOf(FORMATTED_ROWS);
  if (start === -1) {
    return null;
  }
  const target = [...request.slice(0, start).matchAll(ROW_TARGET)].at(-1)
    ?.groups?.["target"];
  if (target === undefined) {
    return null;
  }
  const rows = request.slice(start + FORMATTED_ROWS.length);
  return {
    items: [...rows.matchAll(FORMATTED_ROW)].map(({ groups }) => ({
      n: parseIntegerToken(groups?.["ordinal"]).unwrap(
        "a numbered row carries its number",
      ),
      spans: v
        .parse(inlineSchema, JSON.parse(groups?.["inline"] ?? "[]"))
        .flatMap((token) => (token.type === "text" ? [token] : []))
        .map(({ id, text }, index) => ({
          id,
          text: index === 0 ? `[${target}] ${text}` : text,
        })),
    })),
  };
};

const UNDECIDED_ROW = /^#\d+ \[[^\]]*\] \(DECIDE\) /mu;
const GLOSSARY = "\n\nDefined terms found:\n";

/** No opinion on a row's layout and no terms: the caller's defaults apply. */
const mockRowPreparation = (
  request: string,
): v.InferOutput<typeof dispositionSchema> | { terms: [] } | null => {
  if (request.includes(GLOSSARY)) {
    return { terms: [] };
  }
  return UNDECIDED_ROW.test(request) ? { rows: [] } : null;
};

export const answerMockTranslation = async (request: string) => {
  const items = mockTranslatedSegments(request);
  const translated = items === null ? mockTranslatedRows(request) : { items };
  if (translated === null) {
    return mockRowPreparation(request);
  }
  await Bun.sleep(TRANSLATION_DELAY_MS);
  return translated;
};
