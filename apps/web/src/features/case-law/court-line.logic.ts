import type { Block } from "@stll/legal-ast/document-ast";
import { foldSearchMatchText } from "@stll/text-normalize";

/**
 * How much of the text counts as its start: a caption and the sentence that
 * names the panel, about what a phone shows first.
 */
const TEXT_START_CHARACTERS = 600;

/** Letters alone: courts print their names in capitals and letter-spaced. */
const letters = (text: string): string =>
  foldSearchMatchText(text).replaceAll(/[^\p{L}]/gu, "");

/**
 * The words of a court's name but for an abbreviated state ("SR"), which the
 * court itself prints in full. A name made of capitals alone stays as it is.
 */
const courtWords = (court: string): string => {
  const words = court.split(/\s+/u);
  const written = words.filter((word) => !/^\p{Lu}{2,3}$/u.test(word));
  return (written.length === 0 ? words : written).join(" ");
};

/** Whether the decision's own text says near its start which court this is. */
export const textNamesCourt = ({
  blocks,
  court,
  fulltext,
}: {
  /** The text as the reader shows it, in reading order. */
  blocks: readonly Block[];
  court: string;
  /** Shown where the decision has no blocks. */
  fulltext: string | null;
}): boolean => {
  let start =
    blocks.length === 0 ? (fulltext ?? "").slice(0, TEXT_START_CHARACTERS) : "";
  for (const { plainText } of blocks) {
    if (start.length >= TEXT_START_CHARACTERS) {
      break;
    }
    start += plainText.slice(0, TEXT_START_CHARACTERS - start.length);
  }
  return letters(start).includes(letters(courtWords(court)));
};
