import {
  absentTextComparison,
  SOURCE_ABSENT_TEXT,
} from "@stll/case-law-ingestion-core/decision-text";
import { visibleHtmlText } from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";
import { createSha256 } from "@stll/sha256/bun";

export type CorpusPayload = {
  text: string | null;
  sections: DecisionSection[] | null;
  ast: DocumentAst | EmptyAst | null;
};

const BODY_MARKERS = new Set(
  SOURCE_ABSENT_TEXT.map(({ text }) => absentTextComparison(text)),
);
const MAX_MARKER_CHARS = Math.max(
  128,
  ...Array.from(BODY_MARKERS, (marker) => marker.length),
);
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
  // Ordinary prose exceeds any whole-field signature. Only collapse
  // whitespace on candidates, since fulltext can be several MB.
  if (
    text.length > MAX_MARKER_CHARS &&
    !/\s{2}/u.test(text.slice(0, MAX_MARKER_CHARS + 1))
  ) {
    return { type: "present" };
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
export const decisionBodyState = ({
  text,
  sections,
  ast,
}: CorpusPayload): BodyState => {
  let state: BodyState = { type: "absent", reason: "empty" };
  const blocks = hasUsableAst(ast) ? ast.blocks : [];
  const channels: readonly (readonly BodyPiece[])[] = [
    text === null ? [] : [text],
    sections ?? [],
    blocks,
  ];
  for (const pieces of channels) {
    if (pieces.length === 0) {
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

export const payloadCarriesDocument = (payload: CorpusPayload): boolean =>
  decisionBodyState(payload).type === "present";

/**
 * Separates the payload's fields inside the hash, so a document whose
 * text ends where the next field begins cannot collide with a different
 * split of the same bytes. NUL cannot occur in a payload: the pipeline
 * strips it from every stored string. Spelled as an escape because a
 * literal NUL in source makes the file binary to half the toolchain —
 * the byte, and therefore every hash, is unchanged.
 */
const FIELD_SEPARATOR = "\u0000";

/** sha256 over the canonical payload; what object storage is keyed on. */
export const corpusContentHash = ({
  text,
  sections,
  ast,
}: CorpusPayload): string =>
  storedCorpusContentHash({
    text: text ?? "",
    sections: JSON.stringify(sections ?? null),
    ast: JSON.stringify(ast ?? null),
  });

/**
 * The same hash over the payload as stored: the decoded strings of its
 * text, sections and ast frames. A reader that holds the stored bytes
 * checks them against a recorded hash without parsing them first.
 */
export const storedCorpusContentHash = ({
  text,
  sections,
  ast,
}: {
  text: string;
  sections: string;
  ast: string;
}): string => {
  const hasher = createSha256();
  hasher.update(text);
  hasher.update(FIELD_SEPARATOR);
  hasher.update(sections);
  hasher.update(FIELD_SEPARATOR);
  hasher.update(ast);
  return hasher.digest("hex");
};

/**
 * The content hashes of a payload that carries no document.
 *
 * A metadata-first ingest stores the decision's identity and leaves the
 * document to a later fetch, so under dual-write or canonical storage it
 * still writes a corpus payload — an empty one. Those objects are
 * indistinguishable from a real payload by key alone, so the hash is
 * what identifies them: a row still carrying one of these has nothing
 * readable in object storage, whatever its Postgres columns say.
 *
 * Derived rather than written down, so a change to the hash function or
 * to the empty shapes cannot leave a stale constant behind. `null` and
 * `""` text hash alike (the hasher coalesces), so the variants are the
 * cross product of the empty sections shapes (none, or a stored `[]`)
 * with the constant empty AST shapes (the `EMPTY_AST` placeholder, or
 * none at all). A structurally valid AST with no blocks is deliberately
 * NOT here — its envelope carries per-document metadata, so its hash is
 * row-specific and no constant can name it. The write planner classifies
 * payloads structurally before persisting any corpus pointers.
 */
const EMPTY_SECTION_SHAPES: readonly (DecisionSection[] | null)[] = [null, []];
// A full `DocumentAst` with an empty `blocks` array is NOT representable
// here: it carries per-document `source`/`metadata`, so its hash is
// row-specific and no constant can name it. The write planner refuses such
// a payload structurally; these hashes identify only content-independent
// empty shapes already recorded by older writers.
const EMPTY_AST_SHAPES: readonly (DocumentAst | EmptyAst | null)[] = [
  EMPTY_AST,
  null,
];

export const EMPTY_CORPUS_CONTENT_HASHES: readonly string[] =
  EMPTY_SECTION_SHAPES.flatMap((sections) =>
    EMPTY_AST_SHAPES.map((ast) =>
      corpusContentHash({ text: null, sections, ast }),
    ),
  );
