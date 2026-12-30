import {
  absentTextComparison,
  SOURCE_ABSENT_TEXT,
} from "@stll/case-law-ingestion-core/decision-text";
import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
/**
 * Whether a decision's payload carries a readable body.
 *
 * Kept apart from `corpus-content-hash.ts`: the database schema reads the empty
 * hashes from there, and this judgement needs an HTML parser.
 */
import { maxOf } from "@stll/collections";
import { load } from "@stll/html";
import { hasReadableAst, hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";

const BODY_MARKERS = new Set(
  SOURCE_ABSENT_TEXT.map(({ text }) => absentTextComparison(text)),
);
const MAX_MARKER_CHARS = maxOf([
  128,
  ...Array.from(BODY_MARKERS, (marker) => marker.length),
]);
const ERROR_REASON =
  "(?:bad request|unauthorized|forbidden|access denied|(?:page )?not found|internal server error|bad gateway|service unavailable|gateway time(?:out| out))";
/**
 * An HTML page's title naming an HTTP error. The page shell is the evidence,
 * so the status code may be left out (`<title>Not Found</title>`).
 */
const ERROR_TITLE = new RegExp(
  `^(?:(?:http(?: error)?\\s*)?[45]\\d\\d\\s*[-:–.]?\\s*)?${ERROR_REASON}\\.?$`,
  "iu",
);
/**
 * A plain status line. Without a page shell only the code is evidence: a
 * bare `Forbidden.` or `Not found.` may be what a court printed.
 */
const ERROR_STATUS_LINE = new RegExp(
  `^(?:http(?: error)?\\s*)?[45]\\d\\d\\s*[-:–.]?\\s*${ERROR_REASON}\\.?$`,
  "iu",
);
/** The server signature a default error page prints under its status. */
const SERVER_SIGNATURE =
  /^(?:nginx|apache|openresty|cloudflare|microsoft-iis|varnish|envoy|caddy|litespeed|awselb)(?:[/ ][\w.\-/ ()]*)?$/iu;

/**
 * A server's default error page as plain text: a status line, then only
 * repeats of it or server signatures (`404 Not Found` / `nginx/1.24.0`).
 */
const isPlainErrorPage = (text: string): boolean => {
  const [first, ...rest] = text
    .split(/\r?\n/u)
    .map((line) => absentTextComparison(line))
    .filter((line) => line.length > 0);
  return (
    first !== undefined &&
    ERROR_STATUS_LINE.test(first) &&
    rest.every((line) => SERVER_SIGNATURE.test(line) || ERROR_TITLE.test(line))
  );
};

type BodyState =
  | { type: "present" }
  | { type: "absent"; reason: "empty" | "placeholder" | "error-page" };

const bodyTextState = (raw: string): BodyState => {
  let text = raw.trim();
  if (/^<(?:!doctype\s+html|html\b|body\b)/iu.test(text)) {
    const $ = load(text);
    if (ERROR_TITLE.test(absentTextComparison($("title").text()))) {
      return { type: "absent", reason: "error-page" };
    }
    text = visibleHtmlText($("body")).trim();
  }
  if (!text) {
    return { type: "absent", reason: "empty" };
  }
  if (!/[\p{L}\p{N}]/u.test(text)) {
    return { type: "absent", reason: "placeholder" };
  }
  // A page of repeated status lines can exceed the marker length limit.
  // Inspect only a bounded prefix before normalizing multi-MB documents.
  const prefix = text.slice(0, MAX_MARKER_CHARS + 1);
  if (prefix.length > MAX_MARKER_CHARS && !/\s{2}/u.test(prefix)) {
    const newline = prefix.indexOf("\n");
    if (
      newline === -1 ||
      !ERROR_STATUS_LINE.test(absentTextComparison(prefix.slice(0, newline)))
    ) {
      return { type: "present" };
    }
  }
  const compact = absentTextComparison(text);
  // A bare word (`None`, `Null`) may be printed text; `N/A` is no word, and a
  // publisher's own declared markers are evidence.
  if (/^n\s*\/\s*a$/iu.test(compact) || BODY_MARKERS.has(compact)) {
    return { type: "absent", reason: "placeholder" };
  }
  return isPlainErrorPage(text)
    ? { type: "absent", reason: "error-page" }
    : { type: "present" };
};

type BodyPiece = string | DecisionSection | DocumentAst["blocks"][number];

const bodyPieceText = (piece: BodyPiece): string => {
  if (typeof piece === "string") {
    return piece;
  }
  return "plainText" in piece ? piece.plainText : piece.text;
};

/** A nonempty array alone says nothing about the body it carries. */
const bodyState = (
  { text, sections }: CorpusPayload,
  blocks: DocumentAst["blocks"],
): BodyState => {
  let state: BodyState = { type: "absent", reason: "empty" };
  const channels: readonly (readonly BodyPiece[] | null)[] = [
    text === null ? [] : [text],
    sections,
    blocks,
  ];
  for (const pieces of channels) {
    if (pieces === null || pieces.length === 0) {
      continue;
    }
    let channel: BodyState = { type: "absent", reason: "empty" };
    for (const piece of pieces) {
      const reading = bodyTextState(bodyPieceText(piece));
      if (reading.type === "present") {
        channel = reading;
        break;
      }
      if (reading.reason !== "empty") {
        channel = reading;
      }
    }
    if (channel.type === "present") {
      state = channel;
    } else if (channel.reason !== "empty") {
      return channel;
    }
  }
  return state;
};

export const decisionBodyState = (payload: CorpusPayload): BodyState =>
  bodyState(payload, hasUsableAst(payload.ast) ? payload.ast.blocks : []);

export const storedPayloadCarriesDocument = (payload: CorpusPayload): boolean =>
  bodyState(payload, hasReadableAst(payload.ast) ? payload.ast.blocks : [])
    .type === "present";

export const payloadCarriesDocument = (payload: CorpusPayload): boolean =>
  decisionBodyState(payload).type === "present";
