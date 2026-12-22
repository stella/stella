import { LIBRARY_SOURCE_MIME_BY_EXTENSION } from "@stll/api-contract/library-source-files";

/** What the file picker offers; `isBookFile` decides what a drop takes. */
export const ACCEPTED_BOOK_TYPES = [
  ...new Set(Object.entries(LIBRARY_SOURCE_MIME_BY_EXTENSION).flat()),
].join(",");

const isBookFile = ({ name }: File): boolean =>
  Object.keys(LIBRARY_SOURCE_MIME_BY_EXTENSION).some((extension) =>
    name.toLowerCase().endsWith(extension),
  );

/** Dropped files by whether the library can read them, in their order. */
export const splitBookFiles = (files: readonly File[]) => ({
  books: files.filter(isBookFile),
  /** Shown to the person: a file left out silently reads as imported. */
  skippedNames: files
    .filter((file) => !isBookFile(file))
    .map(({ name }) => name),
});
