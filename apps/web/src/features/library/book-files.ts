import { splitFileName } from "@stll/api-contract/file-name-edit";
import { LIBRARY_SOURCE_MIME_BY_EXTENSION } from "@stll/api-contract/library-source-files";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { normalizeUnicode } from "@stll/text-normalize";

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

export const isMarkdownBook = (filename: string): boolean =>
  Object.entries(LIBRARY_SOURCE_MIME_BY_EXTENSION).some(
    ([extension, mimeType]) =>
      mimeType === MARKDOWN_MIME_TYPE &&
      filename.toLowerCase().endsWith(extension),
  );

const comparableName = (name: string): string =>
  normalizeUnicode(name, "NFC")
    .replace(/[-_\s]+/gu, " ")
    .trim()
    .toLowerCase();

/** Whether a file name tells more than the name its part already shows. */
export const filenameAddsToLabel = ({
  filename,
  partLabel,
}: {
  filename: string;
  partLabel: string;
}): boolean =>
  comparableName(splitFileName(filename).baseName) !==
  comparableName(partLabel);
