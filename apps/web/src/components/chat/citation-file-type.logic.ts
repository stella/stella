import { panic } from "better-result";

import type { ChatSourceCitationTarget } from "@stll/api-contract";
import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";

/**
 * The file type an inline citation points into, read from the citation's own
 * data. A citation format exists for exactly one file format or names its
 * file's type, so the chip can draw the same file-type glyph as the source
 * chips without a lookup.
 */
export const sourceCitationMimeType = (
  target: ChatSourceCitationTarget,
): string => {
  switch (target.type) {
    case "docx-folio":
      return DOCX_MIME_TYPE;
    case "pdf-bates":
    case "pdf-passage":
      return PDF_MIME_TYPE;
    case "document-version":
      return target.mimeType;
    default:
      target satisfies never;
      return panic(`Unhandled source citation: ${String(target)}`);
  }
};

/** `#folio:` citations address blocks of an open DOCX. */
export const FOLIO_CITATION_MIME_TYPE = DOCX_MIME_TYPE;

/**
 * Office citation block ids carry their format as a prefix
 * (`xlsx-…` or `pptx-…`, enforced by the href parser).
 */
export const officeCitationMimeType = (blockId: string): string => {
  if (blockId.startsWith("xlsx-")) {
    return XLSX_MIME_TYPE;
  }
  if (blockId.startsWith("pptx-")) {
    return PPTX_MIME_TYPE;
  }
  return panic(`Unhandled office citation block id: ${blockId}`);
};
