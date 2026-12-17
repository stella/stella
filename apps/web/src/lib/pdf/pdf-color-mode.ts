import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { keysOf } from "@/lib/arrays";

const INVERT_BY_COLOR_MODE = {
  light: false,
  dark: true,
  system: undefined,
} as const;
export type PDFColorMode = keyof typeof INVERT_BY_COLOR_MODE;
export const PDF_COLOR_MODES = keysOf(INVERT_BY_COLOR_MODE);

/**
 * Whether the PDF toolbar offers the colour-mode control for a file, by the
 * file's own type: a Word document keeps its editor's bar, and a page made
 * from an image has no page colours to invert. The toolbar and its loading
 * face both decide by this, so the control is in the face exactly when the
 * toolbar that replaces it has it.
 */
export const hasPDFColorControl = (mimeType: string): boolean =>
  mimeType !== DOCX_MIME_TYPE && !mimeType.startsWith("image/");

type ResolvePDFInvertColorsOptions = {
  colorMode: PDFColorMode;
  isImageOrigin: boolean;
};

export const resolvePDFInvertColors = ({
  colorMode,
  isImageOrigin,
}: ResolvePDFInvertColorsOptions): boolean | undefined => {
  if (isImageOrigin) {
    return false;
  }
  if (!Object.hasOwn(INVERT_BY_COLOR_MODE, colorMode)) {
    return panic(`Unhandled color mode: ${colorMode}`);
  }
  return INVERT_BY_COLOR_MODE[colorMode];
};
