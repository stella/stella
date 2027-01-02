/**
 * Which names a PDF's uncompressed bytes hold as names.
 *
 * The bytes `/JavaScript/` are a name in an action and plain text in a link, a
 * title or a page. They count unless they are known to be text: in a string or
 * the data of an object that reads cleanly and holds no start of another one.
 * What cannot be told apart counts.
 */
import { createEventLoopSlicer } from "@stll/concurrency/event-loop";

import {
  nextPdfToken,
  pdfNameOffsets,
  pdfObjectTokens,
} from "@/api/lib/file-scan/pdf-tokens";

/** Longer than any object seen; it bounds one uninterrupted step. */
const MAX_OBJECT_BYTES = 1024 * 1024;
/** The keyword before an indirect object or the file's own dictionary. */
const READ_START = /(?<![a-z])obj|trailer/giu;
const STREAM_END = "endstream";
const HEXADECIMAL_STRING = /<[\da-f\s\0]*>/iuy;

type Span = { start: number; end: number };
type ReadObject = {
  strings: Span[];
  /** Whether its data may hold objects, as an object stream's does. */
  packsObjects: boolean;
  end: number;
};

const isHexadecimalString = (text: string, start: number) => {
  HEXADECIMAL_STRING.lastIndex = start;
  return HEXADECIMAL_STRING.test(text);
};

/**
 * The object at `from`, or null when it does not end in `text` or readers may
 * disagree on where its parts end.
 */
const readObject = (text: string, from: number): ReadObject | null => {
  const strings: Span[] = [];
  const open: string[] = [];
  let packsObjects = false;
  let end = text.length;
  let dictionaryStart = -1;
  for (const token of pdfObjectTokens(text, from)) {
    ({ end } = token);
    if (token.type === "string") {
      strings.push({ start: token.start, end });
    } else if (token.type === "name") {
      packsObjects ||= token.value === "First";
    } else if (token.type === "open") {
      open.push(token.value);
      // The second half of `<<` begins nothing of its own.
      if (token.value === "<" && token.start !== dictionaryStart + 1) {
        if (text.charAt(end) === "<") {
          dictionaryStart = token.start;
        } else if (!isHexadecimalString(text, token.start)) {
          return null;
        }
      }
    } else if (
      token.type === "close" &&
      open.pop() !== (token.value === ">" ? "<" : "[")
    ) {
      return null;
    }
  }
  return open.length === 0 && end < text.length
    ? { strings, packsObjects, end }
    : null;
};

/** The parts of the object at `from` that are text, and where it ends. */
const readText = (
  text: string,
  from: number,
): { parts: Span[]; end: number } | null => {
  const object = readObject(text.slice(0, from + MAX_OBJECT_BYTES), from);
  if (object === null) {
    return null;
  }
  const near = text.slice(0, object.end + MAX_OBJECT_BYTES);
  const keyword = nextPdfToken(near, object.end);
  if (keyword === null) {
    return near.length < text.length
      ? null
      : { parts: object.strings, end: text.length };
  }
  if (keyword.type !== "word" || keyword.value !== "stream") {
    return { parts: object.strings, end: keyword.start };
  }
  const end = text.indexOf(STREAM_END, keyword.end);
  if (end === -1) {
    return null;
  }
  return {
    parts: object.packsObjects
      ? object.strings
      : [...object.strings, { start: keyword.end, end }],
    end,
  };
};

/** Those of `names` (each with its slash) that count. */
export const pdfNamesInPlace = async (
  text: string,
  names: readonly string[],
): Promise<ReadonlySet<string>> => {
  const held = new Set(
    names.filter((name) => !pdfNameOffsets(text, name).next().done),
  );
  const yieldToEventLoop = createEventLoopSlicer();
  const isText = new Uint8Array(text.length);
  let parts: Span[] = [];
  let end = 0;
  for (const { index, 0: keyword } of text.matchAll(READ_START)) {
    if (index < end) {
      // Another object begins inside this one, so neither is clearly text.
      parts = [];
      continue;
    }
    for (const part of parts) {
      isText.fill(1, part.start, part.end);
    }
    await yieldToEventLoop();
    const read = readText(text, index + keyword.length);
    if (read === null) {
      return held;
    }
    ({ parts, end } = read);
  }
  for (const part of parts) {
    isText.fill(1, part.start, part.end);
  }

  const counts = (name: string) => {
    for (const offset of pdfNameOffsets(text, name)) {
      if (isText[offset] === 0) {
        return true;
      }
    }
    return false;
  };
  return new Set([...held].filter(counts));
};
