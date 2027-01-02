/**
 * The tokens of a PDF's objects (ISO 32000-1, 7.2 and 7.3), enough to tell a
 * name from the same letters in a string, a link or a comment. Offsets count
 * bytes of a `byteString`.
 */

import { byteString } from "@/api/lib/file-scan/archive";

/** Strings are skipped: `string` says only that one stood there. */
export type PdfToken = {
  type: "name" | "word" | "open" | "close" | "string";
  /** A name without its slash and with `#xx` decoded, or the word. */
  value: string;
  start: number;
  end: number;
};

const WHITE_SPACE = "\0\t\n\f\r ";
const DELIMITERS = "()<>[]{}/%";
const NAME_ENDS = `${WHITE_SPACE}\v${DELIMITERS}`;

/**
 * Where the bytes of a whole name stand, be it a name there or only text; a
 * longer name that it begins does not count.
 */
export function* pdfNameOffsets(text: string, pdfName: string, from = 0) {
  for (
    let offset = text.indexOf(pdfName, from);
    offset !== -1;
    offset = text.indexOf(pdfName, offset + 1)
  ) {
    const delimiter = text.charAt(offset + pdfName.length);
    if (delimiter !== "" && NAME_ENDS.includes(delimiter)) {
      yield offset;
    }
  }
}

const isRegular = (text: string, at: number) => {
  const character = text.charAt(at);
  return (
    character !== "" &&
    !WHITE_SPACE.includes(character) &&
    !DELIMITERS.includes(character)
  );
};

const regularEnd = (text: string, start: number) => {
  let end = start;
  while (isRegular(text, end)) {
    end += 1;
  }
  return end;
};

const stringEnd = (text: string, start: number) => {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    const character = text.charAt(at);
    if (character === "\\") {
      at += 1;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return at + 1;
      }
    }
  }
  return text.length;
};

/** Past white space and comments. */
const tokenStart = (text: string, from: number) => {
  let at = from;
  while (at < text.length) {
    const character = text.charAt(at);
    if (character === "%") {
      while (at < text.length && !"\r\n".includes(text.charAt(at))) {
        at += 1;
      }
    } else if (WHITE_SPACE.includes(character)) {
      at += 1;
    } else {
      return at;
    }
  }
  return at;
};

const decodedName = (name: string) =>
  name.replaceAll(/#(?<hex>[0-9a-f]{2})/giu, (_escape, hex: string) =>
    byteString(Buffer.from(hex, "hex")),
  );

/** The token at or after `from`, or null at the end of `text`. */
export const nextPdfToken = (text: string, from: number): PdfToken | null => {
  const start = tokenStart(text, from);
  if (start >= text.length) {
    return null;
  }
  const character = text.charAt(start);
  switch (character) {
    case "/": {
      const end = regularEnd(text, start + 1);
      return {
        type: "name",
        value: decodedName(text.slice(start + 1, end)),
        start,
        end,
      };
    }
    case "(":
      return { type: "string", value: "", start, end: stringEnd(text, start) };
    // `<<` opens twice and `>>` closes twice, so a hexadecimal string
    // balances like a dictionary does.
    case "<":
    case "[":
      return { type: "open", value: character, start, end: start + 1 };
    case ">":
    case "]":
      return { type: "close", value: character, start, end: start + 1 };
    default: {
      const end = Math.max(start + 1, regularEnd(text, start));
      return { type: "word", value: text.slice(start, end), start, end };
    }
  }
};

/** The tokens of the one object that begins at `from`. */
export function* pdfObjectTokens(
  text: string,
  from: number,
): Generator<PdfToken> {
  let depth = 0;
  for (
    let token = nextPdfToken(text, from);
    token !== null;
    token = nextPdfToken(text, token.end)
  ) {
    yield token;
    if (token.type === "open") {
      depth += 1;
    } else if (token.type === "close") {
      depth -= 1;
    }
    if (depth <= 0) {
      return;
    }
  }
}

export type PdfDictionary = {
  /** In the order written; a key may be repeated. */
  entries: { key: string; value: PdfToken[] }[];
  end: number;
};

/** Depth of a dictionary's own keys: `<<` opens twice. */
const KEY_DEPTH = 2;

/**
 * The dictionary at `from`, read in one go and so only up to `maxBytes`. Null
 * when another object or none is there, or when it does not end in the text.
 * `readBytes` is what finding that out cost.
 */
export const readPdfDictionary = (
  whole: string,
  from: number,
  maxBytes: number,
): { dictionary: PdfDictionary | "too-long" | null; readBytes: number } => {
  const text = whole.slice(0, from + maxBytes);
  const start = tokenStart(text, from);
  if (!text.startsWith("<<", start)) {
    return { dictionary: null, readBytes: start - from };
  }
  const entries: PdfDictionary["entries"] = [];
  let value: PdfToken[] | null = null;
  let depth = 0;
  let end = start;
  for (const token of pdfObjectTokens(text, start)) {
    ({ end } = token);
    if (token.type === "close") {
      depth -= 1;
    }
    const isKey =
      depth === KEY_DEPTH &&
      token.type === "name" &&
      (value === null || value.length > 0);
    if (isKey) {
      value = [];
      entries.push({ key: token.value, value });
    } else if (depth >= KEY_DEPTH) {
      value?.push(token);
    }
    if (token.type === "open") {
      depth += 1;
    }
  }
  const readBytes = end - from;
  if (depth === 0) {
    return { dictionary: { entries, end }, readBytes };
  }
  return {
    dictionary: text.length < whole.length ? "too-long" : null,
    readBytes,
  };
};
