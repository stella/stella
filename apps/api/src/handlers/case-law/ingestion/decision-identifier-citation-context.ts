import { sql, type SQLWrapper } from "drizzle-orm";

import { segmentDecision } from "@stll/case-law-parsers/segment-decision";

import { isRecord } from "@/api/lib/type-guards";

// The driver row and the projected citation can coexist. Body charges also
// cover decoded strings and objects, including scratch allocations from the
// legacy full-text segmenter's split lines, boundaries, and reconstructed text.
export const CITATION_CONTEXT_HEAP_COST = {
  citationRow: 8 * 1024,
  sectionWireByte: 6,
  section: 256,
  fulltextWireByte: 12,
  fulltextLine: 512,
} as const;

export const citationContextHeapBytesSql = (options: {
  sections: SQLWrapper;
  fulltext: SQLWrapper;
}) => {
  const { sections, fulltext } = options;
  return sql`CASE
    WHEN ${sections} IS NOT NULL THEN
      ${CITATION_CONTEXT_HEAP_COST.sectionWireByte}::bigint * octet_length(${sections}::text)
      + ${CITATION_CONTEXT_HEAP_COST.section}::bigint * CASE
        WHEN jsonb_typeof(${sections}) = 'array' THEN jsonb_array_length(${sections}) ELSE 0 END
    WHEN ${fulltext} IS NOT NULL THEN
      ${CITATION_CONTEXT_HEAP_COST.fulltextWireByte}::bigint * octet_length(${fulltext})
      + ${CITATION_CONTEXT_HEAP_COST.fulltextLine}::bigint
        * (1 + octet_length(${fulltext}) - octet_length(replace(${fulltext}, chr(10), '')))
    ELSE 0
  END`;
};

export const readCitationContext = (sections: unknown, fulltext: unknown) => {
  if (sections === null && typeof fulltext === "string") {
    return segmentDecision(fulltext);
  }
  if (!Array.isArray(sections)) {
    return [];
  }
  const parsed = sections.map((section) =>
    isRecord(section) &&
    typeof section["text"] === "string" &&
    typeof section["index"] === "number"
      ? { index: section["index"], text: section["text"] }
      : null,
  );
  return parsed.every((section) => section !== null) ? parsed : [];
};
