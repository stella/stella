import { panic } from "better-result";
import * as v from "valibot";

// parser-output-unchanged: only the Italian archive uses the massima limits. The shared citation schema is unchanged.
// A distinct lead consumes at least one byte in the annual XML member.
export const MASSIMA_XML_BYTE_LIMIT = 32 * 1024 * 1024;
export const MAX_MASSIMA_CITATIONS = MASSIMA_XML_BYTE_LIMIT;

export const PROVISION_CITATION_TYPE = {
  PARSED: "parsed",
  UNVERIFIED: "unverified",
} as const;

const offsetSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const provisionCitationSchema = v.pipe(
  v.variant("type", [
    v.strictObject({
      type: v.literal(PROVISION_CITATION_TYPE.PARSED),
      text: v.pipe(
        v.string(),
        v.nonEmpty(),
        v.check((value) => value.isWellFormed()),
      ),
    }),
    v.strictObject({
      type: v.literal(PROVISION_CITATION_TYPE.UNVERIFIED),
      leadStart: offsetSchema,
      clauseEnd: offsetSchema,
    }),
  ]),
  v.check(
    (citation) =>
      citation.type === PROVISION_CITATION_TYPE.PARSED ||
      citation.leadStart < citation.clauseEnd,
  ),
  v.brand("ValidatedProvisionCitation"),
);

export type ProvisionCitation = v.InferInput<typeof provisionCitationSchema>;
export const PROVISION_QUOTATION_STATUS = {
  QUOTED: "quoted",
  UNAVAILABLE: "unavailable",
  OMITTED: "omitted",
} as const;

// Coordinates are UTF-16 boundaries. A high surrogate alone costs three
// bytes, but extending it through the low surrogate adds only one byte.
const splitsPair = (text: string, index: number) =>
  (text.codePointAt(index - 1) ?? 0) > 0xff_ff;

const unitBytes = (text: string, i: number) => {
  const unit = text.codePointAt(i) ?? panic("Missing code point");
  if (unit < 0x80 || splitsPair(text, i)) {
    return 1;
  }
  return unit < 0x8_00 ? 2 : 3;
};
const exceedsBudget = (text: string, remainingBytes: number) => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    bytes += unitBytes(text, i);
    if (bytes > remainingBytes) {
      return true;
    }
  }
  return false;
};

// Keep only requested UTF-16 boundaries. Several article leads may
// share a clause end, even on a document with millions of characters.
export const indexedProvisionText = (
  text: string,
  endpoints: Iterable<number>,
) => {
  if (!text.isWellFormed()) {
    return null;
  }
  const positions = new Map<number, number>();
  const pending = new Set(endpoints);
  let bytes = 0;
  for (let cursor = 0; cursor <= text.length && pending.size > 0; cursor++) {
    if (pending.delete(cursor)) {
      positions.set(cursor, bytes);
    }
    if (cursor < text.length) {
      bytes += unitBytes(text, cursor);
    }
  }
  return {
    text,
    byteLength: (start: number, end: number) => {
      const left = positions.get(start) ?? panic("Missing start offset");
      const right = positions.get(end) ?? panic("Missing end offset");
      return right - left + (splitsPair(text, start) ? 2 : 0);
    },
  };
};

// Check bounds even when the caller has exhausted its display budget.
export const provisionCitationText = (
  citation: v.InferOutput<typeof provisionCitationSchema>,
  ...args:
    | [text: string | null]
    | [index: ReturnType<typeof indexedProvisionText>, remainingBytes: number]
) => {
  const [source, remainingBytes = Number.MAX_SAFE_INTEGER] = args;
  const { QUOTED, UNAVAILABLE, OMITTED } = PROVISION_QUOTATION_STATUS;
  switch (citation.type) {
    case PROVISION_CITATION_TYPE.PARSED:
      if (
        citation.text.length > remainingBytes ||
        (citation.text.length * 3 > remainingBytes &&
          exceedsBudget(citation.text, remainingBytes))
      ) {
        return { status: OMITTED } as const;
      }
      return { status: QUOTED, quotation: citation.text } as const;
    case PROVISION_CITATION_TYPE.UNVERIFIED: {
      const { leadStart, clauseEnd } = citation;
      const text = typeof source === "string" ? source : source?.text;
      if (
        text === undefined ||
        (typeof source === "string" && !source.isWellFormed()) ||
        clauseEnd > text.length ||
        splitsPair(text, leadStart) ||
        splitsPair(text, clauseEnd)
      ) {
        return { status: UNAVAILABLE } as const;
      }
      if (
        source !== null &&
        typeof source !== "string" &&
        source.byteLength(leadStart, clauseEnd) > remainingBytes
      ) {
        return { status: OMITTED } as const;
      }
      return {
        status: QUOTED,
        quotation: text.slice(leadStart, clauseEnd),
      } as const;
    }
    default:
      citation satisfies never;
      return panic("Unknown provision citation type");
  }
};
