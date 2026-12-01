/**
 * How dictated text joins the text right before where it goes, as if typed
 * there: a space where a word meets a word, none before a comma or after an
 * opening bracket, and a capital only where a sentence starts. Mid-sentence
 * the first word loses the capital a speech model gives every transcript,
 * unless it is a name or written in capitals, or the language is German,
 * where nouns keep theirs. A mark the text before already ends with is not
 * written twice, and a comma or a full stop goes right after the word
 * before it, so the spaces after that word are taken back.
 *
 * The twin of the desktop's continuation join
 * (`apps/desktop/src-tauri/src/dictation_join.rs`): both pass the cases in
 * `join.fixtures.json`.
 */

import { fold } from "./spelling";

/** Marks that end a sentence, the Arabic and full-width ones among them. */
const SENTENCE_ENDS = new Set([".", "!", "?", "…", "؟", "。", "！", "？"]);
/** Quotes and brackets that close what precedes them. */
const CLOSING = new Set([")", "]", "}", "»", "”", "“", "’", "'", '"']);
/** Quotes and brackets that open what follows them. */
const OPENING = new Set(["(", "[", "{", "«", "„", "‚", "¿", "¡", "/"]);
/** Quotes that open or close depending on what stands before them. */
const EITHER_QUOTE = new Set(['"', "'", "“", "‘"]);
/** Marks that attach to the word before them: no space goes before one. */
const ATTACHING = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "…",
  ")",
  "]",
  "}",
  "»",
  "%",
  "،",
  "؛",
  "؟",
]);
/** Marks that are not written twice in a row across the join. */
const DOUBLED = new Set([".", ",", ";", ":", "!", "?", "،", "؛", "؟"]);

type JoinDictationOptions = {
  /** The text right before where the dictation goes; empty at the start. */
  readonly before: string;
  readonly text: string;
  /** Names a first word keeps its capital for, as "Nováka" of "Novák". */
  readonly names: readonly string[];
  /** The language spoken: in German, nouns keep their capital mid-sentence. */
  readonly locale: string;
};

/** What to type: `erase` spaces taken back from the end of `before` first, then `text`. */
type DictationJoin = { readonly erase: number; readonly text: string };

/** `text` as it joins `before`. */
export const joinDictation = ({
  before,
  text,
  names,
  locale,
}: JoinDictationOptions): DictationJoin => {
  let body = text.trimStart();
  const spaces = trailingSpaces(before);
  const prior = before.slice(0, before.length - spaces);
  const last = Array.from(prior).at(-1);
  const [first, second] = Array.from(body);
  if (
    last !== undefined &&
    first === last &&
    second !== last &&
    DOUBLED.has(last)
  ) {
    body = body.slice(first.length).trimStart();
  }
  if (body === "") {
    return { erase: 0, text: "" };
  }
  const attaches = ATTACHING.has(Array.from(body).at(0) ?? "");
  const erase = attaches && prior !== "" && !prior.endsWith("\n") ? spaces : 0;
  const kept = before.slice(0, before.length - erase);
  const leading = /^\P{L}*/u.exec(body)?.at(0) ?? "";
  if (startsSentence(`${kept}${leading}`)) {
    body = capitalizeFirst(body);
  } else if (!locale.toLowerCase().startsWith("de")) {
    body = lowercaseFirstWord(body, names);
  }
  return {
    erase,
    text: needsSpaceBefore(kept, body) ? ` ${body}` : body,
  };
};

/** How many spaces and tabs `text` ends with. */
const trailingSpaces = (text: string): number => {
  let end = text.length;
  while (
    end > 0 &&
    (text.charAt(end - 1) === " " || text.charAt(end - 1) === "\t")
  ) {
    end -= 1;
  }
  return text.length - end;
};

/** Whether text typed after `before` starts a sentence: at the start, after a line break or a sentence's end. */
const startsSentence = (before: string): boolean => {
  // A line break with only spaces after it: a new line starts.
  const lineStart = before.lastIndexOf("\n");
  if (lineStart !== -1 && before.slice(lineStart + 1).trim() === "") {
    return true;
  }
  const characters = Array.from(before.trimEnd());
  let index = characters.length;
  while (index > 0 && CLOSING.has(characters[index - 1] ?? "")) {
    index -= 1;
  }
  return index === 0 || SENTENCE_ENDS.has(characters[index - 1] ?? "");
};

const needsSpaceBefore = (before: string, text: string): boolean => {
  const characters = Array.from(before);
  const last = characters.at(-1);
  if (
    last === undefined ||
    /\s/u.test(last) ||
    ATTACHING.has(Array.from(text).at(0) ?? "") ||
    OPENING.has(last)
  ) {
    return false;
  }
  // A quote right after a space or at the start opens a quotation.
  if (EITHER_QUOTE.has(last)) {
    const prior = characters.at(-2);
    return prior !== undefined && !/\s/u.test(prior);
  }
  return true;
};

/** The first word with a capital, unless it has one inside, as "iPhone". */
const capitalizeFirst = (text: string): string => {
  const first = /^\P{L}*(\p{L}+)/u.exec(text)?.at(1) ?? "";
  if (first === "" || first !== first.toLowerCase()) {
    return text;
  }
  const at = text.indexOf(first);
  const [letter = ""] = Array.from(first);
  return `${text.slice(0, at)}${letter.toUpperCase()}${text.slice(at + letter.length)}`;
};

/**
 * The first word in lower case when only its first letter is a capital and
 * it is no name; "I" and its contractions stay.
 */
const lowercaseFirstWord = (text: string, names: readonly string[]): string => {
  const first = /^\P{L}*(\p{L}[\p{L}\p{M}'’-]*)/u.exec(text)?.at(1) ?? "";
  const [letter = "", ...restLetters] = Array.from(first);
  const rest = restLetters.join("");
  if (
    first === "" ||
    !startsUpper(first) ||
    rest !== rest.toLowerCase() ||
    /^I(?:['’]|$)/u.test(first) ||
    isName(first, names)
  ) {
    return text;
  }
  const at = text.indexOf(first);
  return `${text.slice(0, at)}${letter.toLowerCase()}${text.slice(at + letter.length)}`;
};

/** Whether a word is one of the names, or a name with a case ending, as "Nováka" of "Novák". */
const isName = (word: string, names: readonly string[]): boolean => {
  const folded = fold(word);
  return names.some((name) => {
    const head = fold(name.trim().split(/\s/u).at(0) ?? "");
    return head !== "" && folded.startsWith(head) && startsUpper(name.trim());
  });
};

const startsUpper = (word: string): boolean => /^\p{Lu}/u.test(word);
