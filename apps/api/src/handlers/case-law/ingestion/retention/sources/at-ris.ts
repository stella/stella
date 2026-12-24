// Type-only: the part name stays the adapter's, without running its code.
import type { AT_RIS_PART } from "@stll/case-law-adapters/at-ris-fields";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
/**
 * The publisher's text of an Austrian RIS decision, read from its stored raw.
 *
 * Every RIS application (Justiz, VfGH, VwGH, BVwG, LVwG, AsylGH, UBAS, UVS,
 * BVA, US, BKS) stores the same envelope: the listing item, the decision's
 * own XML document and, where one was fetched, the headnote answer. The
 * decision text is the XML's `nutzdaten` element. Its `kzinhalt` and
 * `fzinhalt` children are the printed page header and footer (the host name,
 * the page number, the court and date repeated on every page), which are not
 * part of the decision.
 */
import { load } from "@stll/html";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";

import {
  RETENTION_PROJECTION_FAILURE,
  RETENTION_TEXT_ABSENCE,
  type RetentionPolicy,
  type RetentionProjection,
} from "@/api/handlers/case-law/ingestion/retention/retention-policy";

const DOCUMENT_XML_PART: (typeof AT_RIS_PART)["DOCUMENT_XML"] = "document-xml";

/** Page furniture the document prints around the decision. */
const PAGE_FURNITURE = new Set(["kzinhalt", "fzinhalt"]);

/**
 * Elements the RIS schema sets as one printed paragraph each: headings,
 * paragraphs and the empty spacer between them.
 */
const PARAGRAPH_ELEMENTS = new Set([
  "absatz",
  "ueberschrift",
  "abstand",
  "listelem",
  "schluss",
]);

/** Elements that hold paragraphs: sections and the lists. */
const CONTAINER_ELEMENTS = new Set([
  "abschnitt",
  "liste",
  "ziffernliste",
  "literaliste",
  "aufzaehlung",
  "strichliste",
]);

/**
 * Elements printed as a character rather than as their content: the schema
 * spells a tab stop, a line break, a protected dash and the two angle
 * brackets as elements of their own, so `B<gdash/>VG` reads as "B-VG".
 */
const PRINTED_AS = new Map<string, string>(
  Object.entries({
    tab: " ",
    nbsp: " ",
    // An optional hyphen, printed only where a line breaks.
    bdash: "",
    br: " ",
    gdash: "-",
    gt: ">",
    lt: "<",
    amp: "&",
  }),
);

/**
 * A picture prints as a marker and then what stands beside its address. The
 * address (the first `src` of text alone) is the one part it does not print.
 */
const PICTURE = "binary";
const PICTURE_MARKER = "\u{FFFC}";
const pictureText = ({ children }: Element): string => {
  const address = children.findIndex(
    (child) =>
      isTag(child) && child.name === "src" && child.children.every(isText),
  );
  const beside = children
    .filter((_, index) => index !== address)
    .map(printedText)
    .join("");
  return beside.trim() === "" ? PICTURE_MARKER : `${PICTURE_MARKER} ${beside}`;
};

/** Run-level markup that sits inside a paragraph's line of text. */
const INLINE_ELEMENTS = new Set([
  "b",
  "i",
  "u",
  "super",
  "sup",
  "sub",
  "span",
  "feld",
  "gs",
  "n",
  "gldsym",
  "link",
  "symbol",
  "aw",
  "wechsel",
  PICTURE,
]);

const collapsed = (text: string): string =>
  text.replace(/[\s ]+/gu, " ").trim();

/** One element's text as the reader sees it printed. */
const printedText = (node: AnyNode): string => {
  if (isText(node)) {
    return node.data;
  }
  if (!isTag(node)) {
    return "";
  }
  const printed = PRINTED_AS.get(node.name);
  if (printed !== undefined) {
    return printed;
  }
  if (node.name === PICTURE) {
    return pictureText(node);
  }
  const text = node.children.map(printedText).join("");
  // Read within a line, a block still stands apart from its neighbours.
  return PARAGRAPH_ELEMENTS.has(node.name) || CONTAINER_ELEMENTS.has(node.name)
    ? ` ${text} `
    : text;
};

const holdsParagraph = (node: AnyNode): boolean =>
  isTag(node) &&
  // A picture and what stands beside it are one run of the line.
  node.name !== PICTURE &&
  (PARAGRAPH_ELEMENTS.has(node.name) || node.children.some(holdsParagraph));

/**
 * The printed paragraphs under `node`, page furniture left out.
 *
 * A container (a section, a table) is read child by child; text between two
 * paragraphs is a paragraph of its own; an element that holds no paragraph
 * and is not run-level markup (a table cell, say) is one paragraph.
 */
const collectParagraphs = (node: AnyNode, paragraphs: string[]): void => {
  if (!isTag(node)) {
    return;
  }
  let run = "";
  const flush = () => {
    const text = collapsed(run);
    if (text !== "") {
      paragraphs.push(text);
    }
    run = "";
  };
  for (const child of node.children) {
    if (isTag(child) && PAGE_FURNITURE.has(child.name)) {
      continue;
    }
    if (!isTag(child)) {
      run += printedText(child);
      continue;
    }
    if (PARAGRAPH_ELEMENTS.has(child.name)) {
      flush();
      run = printedText(child);
      flush();
      continue;
    }
    if (holdsParagraph(child)) {
      flush();
      collectParagraphs(child, paragraphs);
      continue;
    }
    if (INLINE_ELEMENTS.has(child.name) || PRINTED_AS.has(child.name)) {
      run += printedText(child);
      continue;
    }
    flush();
    run = printedText(child);
    flush();
  }
  flush();
};

const projectRisDecision = (sourceRaw: string): RetentionProjection => {
  const parts = decodeSourceRawEnvelope(sourceRaw);
  if (parts === null) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_ENVELOPE,
    };
  }
  const xml = parts[DOCUMENT_XML_PART];
  if (xml === undefined) {
    // A listing-only row: the publisher listed the decision without a
    // document the crawl could fetch.
    return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
  }
  const $ = load(xml, { xml: true });
  const content = $("nutzdaten").first().get(0);
  if (content === undefined) {
    return {
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.MISSING_TEXT_PART,
    };
  }
  const paragraphs: string[] = [];
  collectParagraphs(content, paragraphs);
  if (paragraphs.length === 0) {
    return { type: "no-text", reason: RETENTION_TEXT_ABSENCE.NOT_PUBLISHED };
  }
  return { type: "source", source: { type: "paragraphs", paragraphs } };
};

/** One projection for every RIS application: they store one raw shape. */
export const atRisRetention: RetentionPolicy = {
  type: "checked",
  project: async (sourceRaw) =>
    await Promise.resolve(projectRisDecision(sourceRaw)),
};
