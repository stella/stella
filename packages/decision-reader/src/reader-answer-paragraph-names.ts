import { escapeRegExp } from "@stll/text-normalize";

/** A reader answer's citation marker: `[[decisionId#paragraphId]]`. */
const READER_ANSWER_CITATION_MARKER = /\[\[([^#[\]\n]+)#([^[\]\n]+)\]\]/gu;

const isWhitespace = (character: string | undefined) =>
  character?.trim() === "";

/** How a web address starts, in any letter case. */
const ADDRESS_PREFIX = /^(?:https?:\/\/|www\.)/iu;

/** Where a link destination opened just before `from` closes; null if not. */
const linkDestinationEnd = (prose: string, from: number): number | null => {
  let index = from;
  while (index < prose.length) {
    const character = prose[index];
    if (character === ")") {
      return index + 1;
    }
    if (isWhitespace(character)) {
      return null;
    }
    if (character === "(") {
      // One level of parentheses inside the destination.
      index += 1;
      while (
        index < prose.length &&
        prose[index] !== "(" &&
        prose[index] !== ")" &&
        !isWhitespace(prose[index])
      ) {
        index += 1;
      }
      if (prose[index] !== ")") {
        return null;
      }
    }
    index += 1;
  }
  return null;
};

/** Where text that is not words and starts at `start` ends; null if none. */
const verbatimEnd = (prose: string, start: number): number | null => {
  const character = prose[start];
  if (character === "`") {
    // Code: a fence or a span of any number of backticks, across lines,
    // closed by the same run; an unclosed run is code to the end.
    let runEnd = start;
    while (prose[runEnd] === "`") {
      runEnd += 1;
    }
    const closer = prose.indexOf(prose.slice(start, runEnd), runEnd);
    return closer === -1 ? prose.length : closer + runEnd - start;
  }
  if (character === "]" && prose[start + 1] === "(") {
    return linkDestinationEnd(prose, start + 2);
  }
  if (character === "[" && prose[start + 1] === "[") {
    // A marker the stream left unclosed.
    let end = start + 2;
    while (end < prose.length && prose[end] !== "]" && prose[end] !== "\n") {
      end += 1;
    }
    return end;
  }
  const prefix = ADDRESS_PREFIX.exec(prose.slice(start, start + 8))?.[0];
  if (prefix === undefined) {
    return null;
  }
  let end = start + prefix.length;
  while (end < prose.length && !isWhitespace(prose[end])) {
    end += 1;
  }
  return end > start + prefix.length ? end : null;
};

/**
 * The ranges of prose that are not words, in one pass: code, a link's
 * destination (one level of parentheses inside it), an address, or a marker
 * the stream left unclosed. Nothing in them is renamed.
 */
const verbatimRanges = (prose: string) => {
  const ranges: (readonly [number, number])[] = [];
  let index = 0;
  while (index < prose.length) {
    const end = verbatimEnd(prose, index);
    if (end === null) {
      index += 1;
    } else {
      ranges.push([index, end]);
      index = end;
    }
  }
  return ranges;
};

/** A pattern matching each of `words` whole, never inside a longer word. */
const wholeWords = (words: readonly string[]) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${words
      .toSorted((left, right) => right.length - left.length)
      .map(escapeRegExp)
      .join("|")})(?![\\p{L}\\p{N}])`,
    "gu",
  );

type ReaderAnswerParagraphNamingOptions = {
  /** The open decision, whose paragraph anchors the prose must not name. */
  decisionId: string;
  /** Its paragraphs: each anchor, with the number the court printed on it. */
  paragraphs: readonly { paragraphId: string; number?: number | undefined }[];
  /** Citations the model has seen; another decision's anchors stay as written. */
  citations: readonly { decisionId: string; paragraphId: string }[];
  /** The thread's earlier messages, as the model read them. */
  thread: readonly { content: string }[];
};

/**
 * How a reader answer's prose names the open decision's paragraphs: every
 * anchor it names becomes the number the court printed, which is what the
 * reader shows, so an answer that writes "odst. n10" reads "odst. 10". The API
 * applies it as it stores an answer; the reader applies it to answers stored
 * before that, so both read alike.
 *
 * An anchor stays as written when it has no printed number (no name a reader
 * knows), when it is all digits (prose cannot tell it from a printed number),
 * when another decision the model has seen uses it too (a cited paragraph, or
 * a citation earlier in the thread), and when an earlier message's text
 * outside its closed markers shows it. Every exclusion leaves an anchor as
 * written, never a wrong number. Text that is not words (code, a link's
 * destination, an address, an unclosed marker) is never renamed.
 */
export const readerAnswerParagraphNaming = ({
  decisionId,
  paragraphs,
  citations,
  thread,
}: ReaderAnswerParagraphNamingOptions): ((prose: string) => string) => {
  const elsewhere = new Set([
    ...citations.flatMap((citation) =>
      citation.decisionId === decisionId ? [] : [citation.paragraphId],
    ),
    ...thread.flatMap(({ content }) =>
      Array.from(content.matchAll(READER_ANSWER_CITATION_MARKER)).flatMap(
        ([, citedDecisionId, paragraphId]) =>
          citedDecisionId === decisionId || paragraphId === undefined
            ? []
            : [paragraphId],
      ),
    ),
  ]);
  const numbers = new Map(
    paragraphs.flatMap(({ paragraphId, number }) =>
      number === undefined ||
      /^\d+$/u.test(paragraphId) ||
      elsewhere.has(paragraphId)
        ? []
        : [[paragraphId, String(number)] as const],
    ),
  );
  if (numbers.size > 0) {
    const threadProse = thread
      .map(({ content }) =>
        content.replaceAll(READER_ANSWER_CITATION_MARKER, " "),
      )
      .join("\n");
    for (const [kept] of threadProse.matchAll(
      wholeWords([...numbers.keys()]),
    )) {
      numbers.delete(kept);
    }
  }
  if (numbers.size === 0) {
    return (prose) => prose;
  }
  const anchors = wholeWords([...numbers.keys()]);
  const rename = (words: string) =>
    words.replaceAll(anchors, (anchor) => numbers.get(anchor) ?? anchor);
  return (prose) => {
    let renamed = "";
    let cursor = 0;
    for (const [start, end] of verbatimRanges(prose)) {
      renamed += `${rename(prose.slice(cursor, start))}${prose.slice(start, end)}`;
      cursor = end;
    }
    return `${renamed}${rename(prose.slice(cursor))}`;
  };
};

/**
 * An answer's stored text with `name` applied to its prose between closed
 * citation markers; the markers themselves stay as stored.
 */
export const nameReaderAnswerParagraphs = (
  content: string,
  name: (prose: string) => string,
): string => {
  let named = "";
  let cursor = 0;
  for (const match of content.matchAll(READER_ANSWER_CITATION_MARKER)) {
    named += `${name(content.slice(cursor, match.index))}${match[0]}`;
    cursor = match.index + match[0].length;
  }
  return `${named}${name(content.slice(cursor))}`;
};

/**
 * The paragraphs an answer's text cites by its closed markers, whatever its
 * stored citation list says: a reader that names a stored answer's paragraphs
 * keeps the anchors those markers give to other decisions as written.
 */
export const readerAnswerMarkedCitations = (
  content: string,
): { decisionId: string; paragraphId: string }[] =>
  Array.from(
    content.matchAll(READER_ANSWER_CITATION_MARKER),
    ([, decisionId = "", paragraphId = ""]) => ({ decisionId, paragraphId }),
  );
