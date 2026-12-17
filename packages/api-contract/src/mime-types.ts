// The named MIME type values. Other modules import the `*_MIME_TYPE`
// constant instead of spelling the value: the `mime-type-owner` lint rules and
// the `raw-mime-type-literals` ratchet metric read these exports, so a
// constant added here is enforced everywhere.

export const PDF_MIME_TYPE = "application/pdf";
/** Content type for binary endpoint responses consumed through the API
 *  client, which decodes `application/octet-stream` as an `ArrayBuffer`.
 *  The concrete type travels in the Content-Disposition filename and is
 *  reattached client-side. */
export const OCTET_STREAM_MIME_TYPE = "application/octet-stream";
export const DOC_MIME_TYPE = "application/msword";
export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const DOCM_MIME_TYPE =
  "application/vnd.ms-word.document.macroEnabled.12";
export const XLS_MIME_TYPE = "application/vnd.ms-excel";
export const XLSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const XLSB_MIME_TYPE =
  "application/vnd.ms-excel.sheet.binary.macroEnabled.12";
export const PPT_MIME_TYPE = "application/vnd.ms-powerpoint";
export const PPTX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const PPSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow";
export const ODT_MIME_TYPE = "application/vnd.oasis.opendocument.text";
export const ODS_MIME_TYPE = "application/vnd.oasis.opendocument.spreadsheet";
export const ODP_MIME_TYPE = "application/vnd.oasis.opendocument.presentation";
export const RTF_MIME_TYPE = "application/rtf";
export const EPUB_MIME_TYPE = "application/epub+zip";
export const PLAIN_TEXT_MIME_TYPE = "text/plain";
export const MARKDOWN_MIME_TYPE = "text/markdown";
export const MARKDOWN_EXTENSIONS = [".md", ".markdown"] as const;
export const PLAIN_TEXT_EXTENSIONS = [".txt"] as const;
export const CSV_MIME_TYPE = "text/csv";
export const EML_MIME_TYPE = "message/rfc822";
export const MSG_MIME_TYPE = "application/vnd.ms-outlook";
/**
 * Outlook's Transport-Neutral Encapsulation Format: a message (its body,
 * its attachments, its MAPI properties) as Outlook sends it beside or
 * instead of a MIME message, usually as an attachment named `winmail.dat`.
 */
export const TNEF_MIME_TYPE = "application/vnd.ms-tnef";

/** Other media types a TNEF stream is declared as. */
export const TNEF_MIME_ALIASES = ["application/ms-tnef"] as const;

/** The name Outlook gives the TNEF stream it attaches to a message. */
const TNEF_FILE_NAME = "winmail.dat";

export const EMAIL_MIME_TYPES = {
  [EML_MIME_TYPE]: null,
  [MSG_MIME_TYPE]: null,
  [TNEF_MIME_TYPE]: null,
} as const satisfies Record<string, null>;

const EMAIL_EXTENSION_MIME_TYPES: Record<string, string> = {
  eml: EML_MIME_TYPE,
  msg: MSG_MIME_TYPE,
};

export const isEmailMimeType = (mimeType: string | null | undefined): boolean =>
  mimeType !== null &&
  mimeType !== undefined &&
  Object.hasOwn(EMAIL_MIME_TYPES, mimeType);

type ResolveEmailMimeTypeOptions = {
  fileName?: string | null | undefined;
  mimeType?: string | null | undefined;
};

/** Whether a media type is TNEF, in any case and with any parameters. */
const isTnefMimeType = (mimeType: string): boolean => {
  const essence = (mimeType.split(";", 1).at(0) ?? "").trim().toLowerCase();
  return [TNEF_MIME_TYPE, ...TNEF_MIME_ALIASES].some(
    (type) => type === essence,
  );
};

/** Whether a name is the one Outlook gives a TNEF stream, in any case. */
export const isTnefFileName = (fileName: string | null | undefined): boolean =>
  (fileName?.trim().split(/[/\\]/u).at(-1)?.toLowerCase() ?? "") ===
  TNEF_FILE_NAME;

/**
 * The email MIME type a file carries, falling back to its name: an `.eml`
 * or `.msg` extension, or the `winmail.dat` Outlook names a TNEF stream.
 */
export const resolveEmailMimeType = ({
  fileName,
  mimeType,
}: ResolveEmailMimeTypeOptions): string | null => {
  if (
    mimeType !== null &&
    mimeType !== undefined &&
    isEmailMimeType(mimeType)
  ) {
    return mimeType;
  }
  if (
    (mimeType !== null && mimeType !== undefined && isTnefMimeType(mimeType)) ||
    isTnefFileName(fileName)
  ) {
    return TNEF_MIME_TYPE;
  }
  const dotIndex = fileName?.lastIndexOf(".") ?? -1;
  if (!fileName || dotIndex === -1) {
    return null;
  }
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  return EMAIL_EXTENSION_MIME_TYPES[extension] ?? null;
};
