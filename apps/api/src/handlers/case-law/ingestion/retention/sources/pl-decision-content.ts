// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
/**
 * The publisher text of one Polish decision document, as the shared Polish
 * decision reader receives it: an HTML document or fragment, or plain text
 * with blank lines between paragraphs. Procurement rulings and tax
 * interpretations both hand their document to that reader, so both project
 * their document the same way.
 */
import { load } from "@stll/html";
// parser-output-unchanged: Recorded documents retain their HTML or plain text classification.
import { hasHtmlTags } from "@stll/html/stray-marks";

import {
  RETENTION_TEXT_ABSENCE,
  type RetentionProjection,
} from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { htmlParagraphs } from "@/api/handlers/case-law/ingestion/retention/sources/html-paragraphs";

/** Plain text separates paragraphs with a blank line. */
const plainParagraphs = (text: string): string[] =>
  text
    .split(/\r?\n(?:[ \t]*\r?\n)+/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);

export const plDecisionContentProjection = (
  content: string,
): RetentionProjection => {
  if (content.trim().length === 0) {
    return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
  }
  if (!hasHtmlTags(content)) {
    return {
      type: "source",
      source: { type: "paragraphs", paragraphs: plainParagraphs(content) },
    };
  }
  // The document is the decision alone, with no site navigation around it:
  // its body is the content region, and a fragment parses into a body too.
  const $ = load(content);
  return {
    type: "source",
    source: {
      type: "paragraphs",
      paragraphs: htmlParagraphs($("body").html() ?? ""),
    },
  };
};
