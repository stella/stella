import { Result } from "better-result";
import { parseXmlFragment } from "slimdom";

import {
  FINDOK_MEMBER_FAILURE_PART,
  FINDOK_SEGMENT_TEXT,
  readFindokOccurrences,
} from "@stll/api-contract/case-law-findok-fields";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
/**
 * The publisher's text of a Findok decision, read from its stored raw.
 *
 * The envelope keeps the manifest row, the archive's decision XML and, where
 * the archive carried one, its headnote XML. The decision XML wraps the
 * ministry's own XHTML, escaped, in each segment's `txt` element; the rest of
 * the XML is bookkeeping (version numbers, dates, subject codes) that no
 * reader sees as the decision. The headnote XML is a separate document whose
 * sentence the row stores as a text field, not as decision text.
 */
import { load } from "@stll/html";
import { sha256Hex } from "@stll/sha256/bun";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_TEXT_ABSENCE,
  type RetentionPolicy,
  type RetentionProjection,
} from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { htmlParagraphs } from "@/api/handlers/case-law/ingestion/retention/sources/html-paragraphs";

/** The adapter's part name for the decision XML (a module constant there). */
const DOCUMENT_XML_PART = "document-xml";

/** The body of each embedded XHTML document, in segment order. */
const embeddedBodies = (xml: string) => {
  // Retention independently inspects the raw member. Fragment parsing
  // disallows DTDs and needs the document declaration removed.
  const source = xml.trimStart();
  const start = /^<\?xml\s/u.test(source) ? source.indexOf("?>") + 2 : 0;
  const parsed = Result.try(() => parseXmlFragment(source.slice(start)));
  if (parsed.isErr()) {
    return { type: "invalid" } as const;
  }
  const root = parsed.value.firstElementChild;
  if (parsed.value.childElementCount !== 1 || !root) {
    return { type: "invalid" } as const;
  }
  const { entry } = readFindokOccurrences(root, xml, sha256Hex);
  if (entry.type === "invalid") {
    return entry;
  }
  const bodies = entry.segmentFields
    .filter((field) => field.localName === FINDOK_SEGMENT_TEXT.text)
    .flatMap((element) => {
      const xhtml = load(element.value);
      const body = xhtml("body").first();
      const markup = body.html() ?? "";
      return body.text().trim() === "" ? [] : [markup];
    });
  return {
    type: "present",
    bodies,
    paragraphs: bodies.flatMap((body) => htmlParagraphs(body)),
  } as const;
};

const projectFindokDecision = (sourceRaw: string): RetentionProjection => {
  const parts = decodeSourceRawEnvelope(sourceRaw);
  if (parts === null) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
    };
  }
  if (parts[FINDOK_MEMBER_FAILURE_PART.decision] !== undefined) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
    };
  }
  const xml = parts[DOCUMENT_XML_PART];
  if (xml === undefined) {
    // A manifest row the archive did not supply a decision document for.
    return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
  }
  const projection = Result.try(() => embeddedBodies(xml));
  if (projection.isErr()) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
    };
  }
  const result = projection.value;
  if (result.type === "invalid") {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
    };
  }
  const { bodies } = result;
  if (bodies.length === 0) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
    };
  }
  return {
    type: "source",
    source: {
      type: "paragraphs",
      paragraphs: result.paragraphs,
    },
  };
};

export const atFindokRetention: RetentionPolicy = {
  type: "checked",
  project: async (sourceRaw) =>
    await Promise.resolve(projectFindokDecision(sourceRaw)),
};
