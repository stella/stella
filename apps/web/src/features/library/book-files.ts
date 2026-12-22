/** What the file picker offers; `isBookFile` decides what a drop takes. */
export const ACCEPTED_BOOK_TYPES =
  ".docx,.pdf,.epub,.md,.markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf,application/epub+zip,text/markdown";

const isBookFile = ({ name }: File): boolean =>
  /\.(?:docx|pdf|epub|md|markdown)$/iu.test(name);

/** Dropped files by whether the library can read them, in their order. */
export const splitBookFiles = (files: readonly File[]) => ({
  books: files.filter(isBookFile),
  /** Shown to the person: a file left out silently reads as imported. */
  skippedNames: files
    .filter((file) => !isBookFile(file))
    .map(({ name }) => name),
});
