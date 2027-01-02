/**
 * Actions a PDF keeps in its object streams.
 *
 * Since PDF 1.5 most writers pack a document's dictionaries into compressed
 * object streams. This scanner inflates exactly those streams and looks for
 * the action names that `signatures.ts` looks for in the file's own bytes. Page contents, fonts and images hold no dictionaries and are not read.
 *
 * Ordinary fillable forms keep small field scripts (formats, sums), so a
 * script in a PDF with a form warns; any other script is refused. What a PDF
 * already shows uncompressed is decided by `signatures.ts` alone.
 *
 * Only names count, never the same letters in a string, a link or a comment.
 * An encrypted or damaged stream yields what can be inflated of it.
 */
import { Result } from "better-result";
import { Readable } from "node:stream";
import { createInflateRaw } from "node:zlib";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { createEventLoopSlicer } from "@stll/concurrency/event-loop";

import {
  ARCHIVE_UNSCANNED,
  byteString,
  isInflateError,
  sliced,
} from "@/api/lib/file-scan/archive";
import { pdfNamesInPlace } from "@/api/lib/file-scan/pdf-names";
import {
  nextPdfToken,
  pdfObjectTokens,
  readPdfDictionary,
} from "@/api/lib/file-scan/pdf-tokens";
import type { PdfDictionary, PdfToken } from "@/api/lib/file-scan/pdf-tokens";
import type { Match, Scanner } from "@/api/lib/file-scan/scanner";
import { evaluateSignatures } from "@/api/lib/file-scan/signatures";

type PdfObjectBudget = {
  /** Bytes all object streams of one PDF may inflate to. */
  maxTotalInflatedBytes: number;
  /** Bytes one object stream may inflate to; it is held while it is read. */
  maxStreamInflatedBytes: number;
  /** Wall-clock time for inspecting one PDF. */
  timeBudgetMs: number;
};

const SCRIPT_NAMES = ["JS", "JavaScript"] as const;
const FORM_NAME = "AcroForm";
const WATCHED_NAMES: ReadonlySet<string> = new Set([
  ...SCRIPT_NAMES,
  FORM_NAME,
  "Launch",
  "SubmitForm",
  "GoToR",
  "GoToE",
  "RichMedia",
]);

/**
 * `pdf_open_action_uri` is left out: a start page and any web link satisfy it,
 * which in compressed form describes most ordinary documents.
 */
const SCRIPT_RULES = ["pdf_javascript_js", "pdf_javascript_full"] as const;
const ACTION_RULES = [
  "pdf_launch",
  "pdf_submit_form",
  "pdf_goto_remote",
  "pdf_goto_embedded",
  "pdf_rich_media",
] as const;

const PDF_FORM_SCRIPT: Match = {
  rule: "pdf_form_script",
  severity: "suspicious",
  meta: { description: "PDF form contains scripts" },
};

const PDF_INSPECTION_FAILED: Match = {
  rule: "pdf-inspection-failed",
  severity: "critical",
  meta: {
    description: "PDF inspection failed, so the file cannot be inspected",
  },
};

const PDF_INSPECTION_BUDGET: Match = {
  rule: "pdf-inspection-budget",
  severity: "critical",
  meta: {
    description:
      "PDF inspection did not finish within its limits, so the file cannot be inspected",
  },
};

/** The two bytes before the deflate data of a zlib stream. */
const ZLIB_HEADER_BYTES = 2;
const OBJECT_START = /(?<=[\s\0\d])obj/gu;
const DATA_START = /[ \t]*(?:\r\n|\n|\r)?/uy;

type ObjectStream = {
  start: number;
  encoding: "none" | "flate" | "other";
  /** How many objects it packs. */
  count: number;
  /** Where the offsets of the packed objects count from. */
  first: number;
};

const isPlainFlate = (value: readonly PdfToken[]) => {
  const inner = value.filter(({ type }) => type !== "open" && type !== "close");
  return (
    inner.length === 1 &&
    inner[0]?.type === "name" &&
    (inner[0].value === "FlateDecode" || inner[0].value === "Fl")
  );
};

/** Parameters that leave the inflated bytes as they are. */
const keepsBytes = (parameters: readonly PdfToken[]) =>
  parameters.every(({ type, value }, at) => {
    if (type === "name" && value === "Predictor") {
      return parameters[at + 1]?.value === "1";
    }
    return type !== "word" || value !== "R";
  });

const wholeNumber = ({ type, value }: PdfToken) =>
  type === "word"
    ? parseIntegerToken(value.replace(/^\+/u, ""), {
        sign: "unsigned",
      }).unwrapOr(null)
    : null;

/** The one number a key holds, or null for a reference or anything else. */
const directNumber = (values: readonly PdfToken[][]) => {
  const [token, ...others] = values.flat();
  return token === undefined || others.length > 0 ? null : wholeNumber(token);
};

/**
 * An object stream is known by its `/N` and `/First`, as readers use it, not
 * by its `/Type`. Without a direct number neither can be followed here.
 */
const objectStreamOf = (
  { entries }: PdfDictionary,
  start: number,
): ObjectStream | null => {
  const valuesOf = (...keys: readonly string[]) =>
    entries.flatMap(({ key, value }) => (keys.includes(key) ? [value] : []));
  const firsts = valuesOf("First");
  const counts = valuesOf("N");
  if (firsts.length === 0 || counts.length === 0) {
    return null;
  }
  const first = directNumber(firsts);
  const count = directNumber(counts);
  if (first === null || count === null) {
    return { start, encoding: "other", count: 0, first: 0 };
  }
  const filters = valuesOf("Filter", "F");
  const parameters = valuesOf("DecodeParms", "DP");
  if (filters.length === 0) {
    return { start, encoding: "none", count, first };
  }
  return {
    start,
    encoding:
      filters.every(isPlainFlate) && parameters.every(keepsBytes)
        ? "flate"
        : "other",
    count,
    first,
  };
};

/** Longer than any dictionary seen; it bounds one uninterrupted step. */
const MAX_DICTIONARY_BYTES = 1024 * 1024;
/** Tokens of one packed object read before other work gets its turn. */
const TOKENS_PER_TURN = 4096;

/**
 * Objects do not overlap in a file a writer made, so reading them all costs
 * about the size of the text. A file that makes its parts be read over and
 * over is past its budget.
 */
const createReadingAllowance = (textBytes: number) => {
  let left = 4 * textBytes + 4 * MAX_DICTIONARY_BYTES;
  return (readBytes: number) => {
    left -= readBytes;
    return left >= 0;
  };
};

/** Every indirect object of the file, as its object stream if it is one. */
function* objectStreams(
  text: string,
): Generator<ObjectStream | "over-budget" | null> {
  const mayRead = createReadingAllowance(text.length);
  for (const { index } of text.matchAll(OBJECT_START)) {
    const from = index + "obj".length;
    const { dictionary, readBytes } = readPdfDictionary(
      text,
      from,
      MAX_DICTIONARY_BYTES,
    );
    if (!mayRead(readBytes)) {
      yield "over-budget";
      return;
    }
    if (dictionary === null) {
      yield null;
      continue;
    }
    if (dictionary === "too-long") {
      yield { start: index, encoding: "other", count: 0, first: 0 };
      continue;
    }
    const keyword = nextPdfToken(text, dictionary.end);
    if (!mayRead((keyword?.end ?? text.length) - dictionary.end)) {
      yield "over-budget";
      return;
    }
    if (keyword?.type !== "word" || keyword.value !== "stream") {
      yield null;
      continue;
    }
    DATA_START.lastIndex = keyword.end;
    const gap = DATA_START.exec(text)?.[0].length ?? 0;
    yield objectStreamOf(dictionary, keyword.end + gap);
  }
}

/**
 * Names in each packed object, read from where the stream says it begins, and
 * null wherever the reading may pause.
 */
function* packedNames(
  text: string,
  { count, first }: ObjectStream,
): Generator<{ name: string } | "over-budget" | null> {
  const mayRead = createReadingAllowance(text.length);
  let from = 0;
  let tokens = 0;
  for (let object = 0; object < count; object++) {
    // A pair: the object's number and its offset.
    const number = nextPdfToken(text, from);
    if (number === null) {
      return;
    }
    const offset = nextPdfToken(text, number.end);
    if (offset === null) {
      return;
    }
    const at = wholeNumber(offset);
    if (at === null) {
      return;
    }
    let readTo = first + at;
    for (const { type, value, end } of pdfObjectTokens(text, readTo)) {
      if (!mayRead(end - readTo)) {
        yield "over-budget";
        return;
      }
      readTo = end;
      if (type === "name") {
        yield { name: value };
      }
      tokens += 1;
      if (tokens % TOKENS_PER_TURN === 0) {
        yield null;
      }
    }
    yield null;
    from = offset.end;
  }
}

type Inflated =
  | { type: "read"; objects: Buffer }
  | { type: "over-budget" }
  | { type: "failed"; failure: unknown };

/** What can be inflated up to the end or the first damage. */
const inflate = async (
  bytes: Uint8Array,
  accepts: (pieceBytes: number) => boolean,
): Promise<Inflated> => {
  const source = Readable.from(sliced(bytes.subarray(ZLIB_HEADER_BYTES)));
  const output: AsyncIterable<Uint8Array> = source.pipe(createInflateRaw());
  const pieces: Uint8Array[] = [];
  const accepted = await Result.tryPromise({
    try: async () => {
      for await (const piece of output) {
        if (!accepts(piece.length)) {
          return false;
        }
        pieces.push(piece);
      }
      return true;
    },
    catch: (cause) => cause,
  });
  source.destroy();
  if (Result.isError(accepted) && !isInflateError(accepted.error)) {
    return { type: "failed", failure: accepted.error };
  }
  return Result.isOk(accepted) && !accepted.value
    ? { type: "over-budget" }
    : { type: "read", objects: Buffer.concat(pieces) };
};

export const createPdfObjectScanner = (
  {
    maxTotalInflatedBytes,
    maxStreamInflatedBytes,
    timeBudgetMs,
  }: PdfObjectBudget,
  now: () => number = performance.now.bind(performance),
): Scanner => ({
  async scan(bytes) {
    const text = byteString(bytes);
    if (!text.includes("%PDF-")) {
      return [];
    }
    const deadline = now() + timeBudgetMs;
    const yieldToEventLoop = createEventLoopSlicer();
    const found = new Set<string>();
    let unsupported = false;
    let total = 0;
    const streamAllowance = () => {
      let size = 0;
      return (pieceBytes: number) => {
        size += pieceBytes;
        total += pieceBytes;
        return (
          size <= maxStreamInflatedBytes &&
          total <= maxTotalInflatedBytes &&
          now() <= deadline
        );
      };
    };
    for (const stream of objectStreams(text)) {
      await yieldToEventLoop();
      if (stream === "over-budget" || now() > deadline) {
        return [PDF_INSPECTION_BUDGET];
      }
      // Without a filter the byte rules have already read it.
      if (stream?.encoding !== "flate") {
        unsupported ||= stream?.encoding === "other";
        continue;
      }
      const inflated = await inflate(
        bytes.subarray(stream.start),
        streamAllowance(),
      );
      if (inflated.type === "over-budget") {
        return [PDF_INSPECTION_BUDGET];
      }
      if (inflated.type === "failed") {
        return [{ ...PDF_INSPECTION_FAILED, failure: inflated.failure }];
      }
      for (const read of packedNames(byteString(inflated.objects), stream)) {
        if (read === "over-budget") {
          return [PDF_INSPECTION_BUDGET];
        }
        if (read === null) {
          await yieldToEventLoop();
          if (now() > deadline) {
            return [PDF_INSPECTION_BUDGET];
          }
        } else if (WATCHED_NAMES.has(read.name)) {
          found.add(read.name);
        }
      }
    }

    const evidence = `%PDF-\n${[...found].map((name) => `/${name}\n`).join("")}`;
    const hasScript = SCRIPT_NAMES.some((name) => found.has(name));
    const hasForm =
      hasScript &&
      (found.has(FORM_NAME) ||
        (await pdfNamesInPlace(text, [`/${FORM_NAME}`])).size > 0);
    return [
      ...evaluateSignatures(ACTION_RULES, evidence),
      ...(hasScript && hasForm ? [PDF_FORM_SCRIPT] : []),
      ...(hasScript && !hasForm
        ? evaluateSignatures(SCRIPT_RULES, evidence)
        : []),
      ...(unsupported ? [ARCHIVE_UNSCANNED.unsupportedCompression] : []),
    ];
  },
});
