import { Result } from "better-result";

import { load } from "@stll/html";
import type { AnyNode, Element } from "@stll/html/nodes";
import { isTag, isText } from "@stll/html/nodes";

import { isRecord } from "@/api/lib/type-guards";

/**
 * Independent visible-text and envelope-field extractor for stored case-law
 * originals. Imports NO adapter or parser code; relies solely on `@stll/html`.
 *
 * Every piece of page furniture removed outside the judgment body is named by
 * its exact structural position and allowed occurrence bounds. Unknown
 * furniture or count overflow returns a refusal.
 */

type ExtractedEnvelopeField = {
  readonly value: string;
  /** Exact structural path inside the stored original envelope. */
  readonly sourceField: string;
};

type ExtractedEnvelopeFields = {
  readonly court?: ExtractedEnvelopeField;
  readonly decisionDate?: ExtractedEnvelopeField;
  readonly caseNumber?: ExtractedEnvelopeField;
  readonly ecli?: ExtractedEnvelopeField;
  readonly decisionType?: ExtractedEnvelopeField;
  readonly legalSentence?: ExtractedEnvelopeField;
};

export type ExtractedOriginal = {
  readonly format: "cz_ns_envelope" | "plain_html";
  /** Visible judgment text in document order, whitespace-normalized. */
  readonly bodyText: string;
  /** Distinct visible paragraph-like segments from the judgment body. */
  readonly bodySegments: readonly string[];
  /**
   * Same segments before collapsing internal horizontal spaces, so the gate can
   * prove single-space letter-spacing vs multi-space word gaps from raw bytes.
   */
  readonly rawBodySegments: readonly string[];
  /** Metadata printed outside the judgment body, with exact envelope provenance. */
  readonly envelopeFields: ExtractedEnvelopeFields;
  /** Exact counts of each named structural furniture item removed. */
  readonly furnitureCounts: Readonly<Record<string, number>>;
};

type ExtractOriginalResult =
  | { readonly type: "ok"; readonly original: ExtractedOriginal }
  | {
      readonly type: "refused";
      readonly reason:
        | "unsupported_original_format"
        | "unknown_page_furniture"
        | "unexpected_body_furniture"
        | "empty_original_body";
      readonly detail: string;
    };

const IGNORED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "template",
]);

const FORBIDDEN_BODY_FURNITURE_TAGS: ReadonlySet<string> = new Set([
  "nav",
  "header",
  "footer",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "iframe",
]);

const BLOCK_BREAK_TAGS: ReadonlySet<string> = new Set([
  "p",
  "div",
  "br",
  "li",
  "ul",
  "ol",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "section",
  "article",
  "hr",
]);

const normalizeRawSegmentSpace = (text: string): string =>
  text
    .replaceAll("\u00a0", " ")
    .replaceAll("\u200b", "")
    .replace(/[\r\n]+/gu, " ")
    .trim();

const normalizeVisibleSpace = (text: string): string =>
  normalizeRawSegmentSpace(text).replace(/\s+/gu, " ");

const walkVisibleNodes = (
  nodes: readonly AnyNode[],
  segments: string[],
  rawSegments: string[],
  current: string[],
): string | null => {
  const flush = () => {
    const rawJoined = normalizeRawSegmentSpace(current.join(""));
    const joined = rawJoined.replace(/\s+/gu, " ");
    current.length = 0;
    if (joined.length > 0) {
      segments.push(joined);
      rawSegments.push(rawJoined);
    }
  };

  for (const node of nodes) {
    if (isText(node)) {
      current.push(node.data);
      continue;
    }
    if (!isTag(node)) {
      continue;
    }
    const tag = node.tagName.toLowerCase();
    if (IGNORED_TAGS.has(tag)) {
      continue;
    }
    if (FORBIDDEN_BODY_FURNITURE_TAGS.has(tag)) {
      return `Unexpected <${tag}> inside judgment body`;
    }
    const breaks = BLOCK_BREAK_TAGS.has(tag);
    if (breaks) {
      flush();
    }
    const violation = walkVisibleNodes(
      node.children,
      segments,
      rawSegments,
      current,
    );
    if (violation !== null) {
      return violation;
    }
    if (breaks) {
      flush();
    }
  }
  return null;
};

const extractSegments = (
  nodes: readonly AnyNode[],
): {
  readonly segments: string[];
  readonly rawSegments: string[];
  readonly violation: string | null;
} => {
  const segments: string[] = [];
  const rawSegments: string[] = [];
  const current: string[] = [];
  const violation = walkVisibleNodes(nodes, segments, rawSegments, current);
  const rawTail = normalizeRawSegmentSpace(current.join(""));
  const tail = rawTail.replace(/\s+/gu, " ");
  if (tail.length > 0) {
    segments.push(tail);
    rawSegments.push(rawTail);
  }
  return { segments, rawSegments, violation };
};

const normalizeCzNsDate = (raw: string): string => {
  const us = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(raw);
  if (us !== null) {
    return `${us[3]}-${us[1]}-${us[2]}`;
  }
  const cz = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/u.exec(raw);
  if (cz?.[1] !== undefined && cz[2] !== undefined && cz[3] !== undefined) {
    return `${cz[3]}-${cz[2].padStart(2, "0")}-${cz[1].padStart(2, "0")}`;
  }
  return raw;
};

const CZ_NS_KNOWN_ROW_LABELS: ReadonlySet<string> = new Set([
  "Soud:",
  "Datum rozhodnutí:",
  "Spisová značka:",
  "Senátní značka:",
  "ECLI:",
  "Typ rozhodnutí:",
  "Heslo:",
  "Dotčené předpisy:",
  "Kategorie rozhodnutí:",
  "Název judikátu:",
  "Právní věta:",
  "Publikováno ve sbírce pod číslem:",
]);

const extractCzNsBoxTable = (
  $: ReturnType<typeof load>,
  table: Element,
): ExtractedEnvelopeFields => {
  let court: ExtractedEnvelopeField | undefined;
  let decisionDate: ExtractedEnvelopeField | undefined;
  let caseNumber: ExtractedEnvelopeField | undefined;
  let ecli: ExtractedEnvelopeField | undefined;
  let decisionType: ExtractedEnvelopeField | undefined;
  let legalSentence: ExtractedEnvelopeField | undefined;

  for (const row of $(table).find("tr").toArray()) {
    const cells = $(row).children("td").toArray();
    if (cells.length < 2) {
      continue;
    }
    const label = normalizeVisibleSpace($(cells[0]).text());
    const value = normalizeVisibleSpace($(cells[1]).text());
    if (!CZ_NS_KNOWN_ROW_LABELS.has(label) || value.length === 0) {
      continue;
    }
    const sourceField = `printHtml:table#box-table-a:${label}`;
    switch (label) {
      case "Soud:":
        court = { value, sourceField };
        break;
      case "Datum rozhodnutí:":
        decisionDate = { value: normalizeCzNsDate(value), sourceField };
        break;
      case "Spisová značka:":
      case "Senátní značka:":
        caseNumber ??= { value, sourceField };
        break;
      case "ECLI:":
        ecli = { value, sourceField };
        break;
      case "Typ rozhodnutí:":
        decisionType = { value: value.toLowerCase(), sourceField };
        break;
      case "Právní věta:":
        legalSentence = { value, sourceField };
        break;
      default:
        break;
    }
  }
  return {
    ...(court === undefined ? {} : { court }),
    ...(decisionDate === undefined ? {} : { decisionDate }),
    ...(caseNumber === undefined ? {} : { caseNumber }),
    ...(ecli === undefined ? {} : { ecli }),
    ...(decisionType === undefined ? {} : { decisionType }),
    ...(legalSentence === undefined ? {} : { legalSentence }),
  };
};

const extractCzNsPrintHtml = (printHtml: string): ExtractOriginalResult => {
  const $ = load(printHtml);
  const body = $("body").get(0);
  if (body === undefined) {
    return {
      type: "refused",
      reason: "unsupported_original_format",
      detail: "cz-ns printHtml has no <body> element",
    };
  }

  let styleCount = 0;
  let backButtonCount = 0;
  let boxTableCount = 0;
  let boxTable: Element | null = null;
  const bodyNodes: AnyNode[] = [];

  for (const child of body.children) {
    if (boxTable !== null) {
      bodyNodes.push(child);
      continue;
    }
    if (isText(child)) {
      const text = normalizeVisibleSpace(child.data);
      if (text.length > 0) {
        return {
          type: "refused",
          reason: "unknown_page_furniture",
          detail: `Unaccounted text before table#box-table-a: ${text.slice(0, 40)}`,
        };
      }
      continue;
    }
    if (!isTag(child)) {
      continue;
    }
    const tag = child.tagName.toLowerCase();
    if (tag === "style") {
      styleCount += 1;
      if (styleCount > 4) {
        return {
          type: "refused",
          reason: "unknown_page_furniture",
          detail: `body > style count ${styleCount} exceeds max 4`,
        };
      }
      continue;
    }
    if (tag === "div" && $(child).hasClass("tlacitko")) {
      backButtonCount += 1;
      const text = normalizeVisibleSpace($(child).text());
      if (backButtonCount > 1 || (text.length > 0 && text !== "Zpět")) {
        return {
          type: "refused",
          reason: "unknown_page_furniture",
          detail: `Unexpected body > div.tlacitko (#${backButtonCount}, text="${text.slice(0, 30)}")`,
        };
      }
      continue;
    }
    if (tag === "table" && $(child).attr("id") === "box-table-a") {
      boxTableCount += 1;
      boxTable = child;
      continue;
    }
    return {
      type: "refused",
      reason: "unknown_page_furniture",
      detail: `Unaccounted <${tag}> before table#box-table-a`,
    };
  }

  if (boxTable === null || boxTableCount !== 1) {
    return {
      type: "refused",
      reason: "unknown_page_furniture",
      detail: `Expected exactly 1 body > table#box-table-a, found ${boxTableCount}`,
    };
  }

  const envelopeFields = extractCzNsBoxTable($, boxTable);
  const { segments, rawSegments, violation } = extractSegments(bodyNodes);
  if (violation !== null) {
    return {
      type: "refused",
      reason: "unexpected_body_furniture",
      detail: violation,
    };
  }
  const bodyText = normalizeVisibleSpace(segments.join(" "));
  if (bodyText.length === 0) {
    return {
      type: "refused",
      reason: "empty_original_body",
      detail: "Judgment body after table#box-table-a is empty",
    };
  }

  return {
    type: "ok",
    original: {
      format: "cz_ns_envelope",
      bodyText,
      bodySegments: segments,
      rawBodySegments: rawSegments,
      envelopeFields,
      furnitureCounts: {
        "body > style": styleCount,
        "body > div.tlacitko": backButtonCount,
        "body > table#box-table-a": boxTableCount,
      },
    },
  };
};

const extractPlainHtml = (html: string): ExtractOriginalResult => {
  const $ = load(html);
  const body = $("body").get(0);
  if (body === undefined) {
    return {
      type: "refused",
      reason: "unsupported_original_format",
      detail: "HTML original has no <body> element",
    };
  }
  const { segments, rawSegments, violation } = extractSegments(body.children);
  if (violation !== null) {
    return {
      type: "refused",
      reason: "unexpected_body_furniture",
      detail: violation,
    };
  }
  const bodyText = normalizeVisibleSpace(segments.join(" "));
  if (bodyText.length === 0) {
    return {
      type: "refused",
      reason: "empty_original_body",
      detail: "Plain HTML original body is empty",
    };
  }
  return {
    type: "ok",
    original: {
      format: "plain_html",
      bodyText,
      bodySegments: segments,
      rawBodySegments: rawSegments,
      envelopeFields: {},
      furnitureCounts: {},
    },
  };
};

/**
 * Independently extract visible judgment text and named envelope fields from
 * the exact raw bytes the parser read.
 */
export const extractRereadOriginal = (
  rawBytes: Uint8Array,
): ExtractOriginalResult => {
  const decodedResult = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(rawBytes),
  );
  if (decodedResult.isErr()) {
    return {
      type: "refused",
      reason: "unsupported_original_format",
      detail: "Stored raw payload is not valid UTF-8",
    };
  }
  const decoded = decodedResult.value;
  const trimmed = decoded.trimStart();
  if (trimmed.startsWith("{")) {
    const parsedResult = Result.try((): unknown => JSON.parse(trimmed));
    if (
      parsedResult.isOk() &&
      isRecord(parsedResult.value) &&
      typeof parsedResult.value["printHtml"] === "string"
    ) {
      return extractCzNsPrintHtml(parsedResult.value["printHtml"]);
    }
    return {
      type: "refused",
      reason: "unsupported_original_format",
      detail: "JSON raw envelope does not carry printHtml",
    };
  }
  if (trimmed.startsWith("<")) {
    return extractPlainHtml(decoded);
  }
  return {
    type: "refused",
    reason: "unsupported_original_format",
    detail: "Stored raw payload is neither a supported envelope nor HTML",
  };
};
