/**
 * The authors of a book as a person edits them: one on each line, for a name
 * may itself hold a comma ("Novák, Jan"). A line is kept as typed until the
 * import, so that a new line can be started.
 */
export const authorLinesOf = (text: string): string[] => text.split("\n");

export const authorTextOf = (lines: readonly string[]): string =>
  lines.join("\n");

export const authorsToImport = (lines: readonly string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => line !== "");
