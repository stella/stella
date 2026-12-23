import { Result } from "better-result";
import { decodeHTMLStrict } from "entities";
import pathUtils from "node:path";

import { MARKDOWN_EXTENSIONS } from "@stll/api-contract/mime-types";

const { posix } = pathUtils;

/**
 * Which files a move can change, told without parsing them: a Markdown parse
 * takes seconds on the largest files. A wrong "no" would leave a dead link,
 * so every test here answers "yes" when it cannot tell.
 */

const isMarkdownPath = (path: string) => {
  const name = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((extension) => name.endsWith(extension));
};

// What CommonMark reads as an escape in a link destination, left to right.
const MARKDOWN_ESCAPE =
  /\\[!-/:-@[-`{-~]|&(?:#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});/giu;
const PERCENT_RUN = /(?:%[\da-f]{2})+/giu;

const readEscapes = (text: string) =>
  text.replace(MARKDOWN_ESCAPE, (escape) =>
    escape.startsWith("\\") ? escape.slice(1) : decodeHTMLStrict(escape),
  );
const readPercents = (text: string) =>
  text.replace(PERCENT_RUN, (run) =>
    Result.try(() => decodeURIComponent(run)).unwrapOr(run),
  );

/**
 * A file name cut at U+FFFD: CommonMark reads every character reference it
 * refuses as that character, so any of them can stand there.
 */
const nameParts = (path: string) =>
  posix
    .basename(path)
    .split("\uFFFD")
    .filter((part) => part !== "");

/**
 * Whether a text can name one of `paths`. Every link to a file ends in the
 * file's name, however it reaches the folder; only the name's spelling varies.
 */
const createNameTest = (paths: Iterable<string>) => {
  const names = [...paths].map(nameParts);
  return (content: string) => {
    const escaped = readEscapes(content);
    // A code span is literal, a destination is unescaped, and it is percent
    // decoded only when all of it decodes.
    const readings = new Set([content, escaped, readPercents(escaped)]);
    return names.some((parts) =>
      [...readings].some((reading) =>
        parts.every((part) => reading.includes(part)),
      ),
    );
  };
};

export type MovedText = { content: string; from: string; to: string };

/** Whether moving `moved` can change the links of a text moving with it. */
export const createMovedLinkFilter = (moved: ReadonlyMap<string, string>) => {
  const namesMoved = createNameTest(moved.keys());
  return ({ content, from, to }: MovedText) => {
    if (!isMarkdownPath(from) && !isMarkdownPath(to)) {
      return false;
    }
    const hasLink = content.includes("](") || content.includes("]:");
    if (!hasLink && !content.includes("`")) {
      return false;
    }
    if (hasLink && posix.dirname(from) !== posix.dirname(to)) {
      return true;
    }
    // `..` names a folder above without its name. A file is no folder in a
    // valid skill, but stored paths can predate that rule.
    for (const path of moved.keys()) {
      if (posix.join(from).startsWith(`${path}/`)) {
        return true;
      }
    }
    return namesMoved(content);
  };
};
