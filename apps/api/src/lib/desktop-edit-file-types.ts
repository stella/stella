import {
  DESKTOP_EDIT_FILE_TYPE_CONFIG as officeConfig,
  DESKTOP_EDIT_FILE_TYPES as officeTypes,
  desktopEditFileTypeForMimeType as officeFileType,
} from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

// The native Office launcher and Office-to-PDF conversion still use the
// narrower contract. PDF is a browser-only client of the session store.
export const EDIT_SESSION_FILE_TYPES = [...officeTypes, "pdf"] as const;
export type EditSessionFileType = (typeof EDIT_SESSION_FILE_TYPES)[number];
export const EDIT_SESSION_FILE_TYPE_CONFIG = {
  ...officeConfig,
  pdf: { extension: ".pdf", mimeType: PDF_MIME_TYPE },
} as const;
export const sessionFileTypeForMimeType = (mimeType: string) =>
  mimeType.split(";", 1).at(0)?.trim().toLowerCase() === PDF_MIME_TYPE
    ? ("pdf" as const)
    : officeFileType(mimeType);
export const desktopEditMimeTypeForFileType = (fileType: EditSessionFileType) =>
  EDIT_SESSION_FILE_TYPE_CONFIG[fileType].mimeType;

export const browserEditTypes = [
  "docx",
  "pdf",
] as const satisfies readonly EditSessionFileType[];
export const supportsBrowserEdit = (fileType: EditSessionFileType) =>
  browserEditTypes.some((type) => type === fileType);
