import {
  DOCX_MIME_TYPE,
  EPUB_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "./mime-types";

/** The files a library book is imported from, by the end of their name. */
export const LIBRARY_SOURCE_MIME_BY_EXTENSION = {
  ".docx": DOCX_MIME_TYPE,
  ".pdf": PDF_MIME_TYPE,
  ".epub": EPUB_MIME_TYPE,
  ".md": MARKDOWN_MIME_TYPE,
  ".markdown": MARKDOWN_MIME_TYPE,
} as const;
