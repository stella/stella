import type { InferOk } from "better-result";

import type { openDarklineDocument } from "@/api/lib/files/darkline-document";

type DarklineDocument = InferOk<
  Awaited<ReturnType<typeof openDarklineDocument>>
>;

type PageLines = InferOk<ReturnType<DarklineDocument["lines"]>>;

/** The page's text as the viewer reads it, with four box values a character. */
type PageGlyphs = InferOk<ReturnType<DarklineDocument["glyphs"]>>;

const BOX_VALUES = 4;

/**
 * The share of a line's height under which a space reads as closed. Setting a
 * line to its full width stretches a break mark a little; the narrowest space
 * between words stays wider than this.
 */
const NO_ROOM = 0.1;

const BREAK_CHARACTERS: ReadonlySet<string | undefined> = new Set([
  "-",
  "\u2010",
  "\u2011",
  "/",
]);

type DropBreakMarksOptions = { lines: PageLines; glyphs: PageGlyphs };

/**
 * Publishers mark where a word may break after a hyphen or a slash with a
 * space set to no width (`one-stop`, `12/34`). The words read as closed on the
 * page, so a reader of books drops it. After any other character the space
 * stays: joined words are the worse error. Stored marks count these spaces
 * and read the glyphs as they are.
 */
export const dropBreakMarks = ({
  lines,
  glyphs,
}: DropBreakMarksOptions): PageLines => {
  const takesNoRoom = (at: number) => {
    const width = glyphs.boxes[at * BOX_VALUES + 2];
    const height = glyphs.boxes[at * BOX_VALUES + 3];
    return (
      width !== undefined && height !== undefined && width < NO_ROOM * height
    );
  };
  let end = 0;
  return lines.map((line) => {
    // Both readings hold the same characters in the same order; the lines only
    // leave out the gaps between columns.
    const start = glyphs.text.indexOf(line.text, end);
    if (start === -1) {
      return line;
    }
    end = start + line.text.length;
    const text = line.text.replaceAll(" ", (space, at: number) =>
      at + 1 < line.text.length &&
      BREAK_CHARACTERS.has(line.text[at - 1]) &&
      takesNoRoom(start + at)
        ? ""
        : space,
    );
    return { ...line, text };
  });
};

/** The lines of a page for a reader of books: words, not places to break them. */
export const readBookLines = (
  pdf: Pick<DarklineDocument, "glyphs" | "lines">,
  index: number,
) =>
  pdf
    .lines(index)
    .andThen((lines) =>
      pdf.glyphs(index).map((glyphs) => dropBreakMarks({ lines, glyphs })),
    );
