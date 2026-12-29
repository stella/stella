import {
  CONVERTED_DOCUMENT_FORMATS,
  type ConvertedDocumentFormat,
  HTML_RENDERED_DOCUMENT_FORMATS,
  type HtmlRenderedDocumentFormat,
} from "./converted-document-formats";
import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "./desktop-edit-file-types";
import {
  LEGAL_FILE_FORMATS,
  type LegalFileFormatKind,
  legalFileFormatProfiles,
  XML_FILE_FORMAT,
  ZIP_FILE_FORMAT,
} from "./legal-file-formats";
import {
  EML_MIME_TYPE,
  isTnefFileName,
  MARKDOWN_EXTENSIONS,
  MARKDOWN_MIME_TYPE,
  MSG_MIME_TYPE,
  PLAIN_TEXT_EXTENSIONS,
  PLAIN_TEXT_MIME_TYPE,
  TNEF_MIME_ALIASES,
  TNEF_MIME_TYPE,
} from "./mime-types";
import {
  SIGNATURE_CONTENT_CANDIDATES,
  SIGNATURE_FILE_FORMATS,
} from "./signature-file-formats";

/**
 * Media types that only say a file is XML or a ZIP archive. Many formats are
 * uploaded under them (an invoice as XML, an ASiC container or an Office
 * document as a ZIP), so a name whose extension names a format is that
 * format.
 */
const GENERIC_MEDIA_TYPES: ReadonlySet<string> = new Set([
  XML_FILE_FORMAT.mimeType,
  ...XML_FILE_FORMAT.mimeAliases,
  ZIP_FILE_FORMAT.mimeType,
  ...ZIP_FILE_FORMAT.mimeAliases,
]);

/** The family a file's mark stands for; each has its own mark. */
export type DocumentFormatKind =
  | "pdf"
  | "word"
  | "rtf"
  | "openDocumentText"
  | "excel"
  | "powerpoint"
  | "openDocumentSheet"
  | "csv"
  | "image"
  | "audio"
  | "email"
  | ConvertedDocumentFormat["kind"]
  | HtmlRenderedDocumentFormat["kind"]
  | LegalFileFormatKind
  | "markdown"
  | "text"
  | "file";

/**
 * A file's format: its family, the mark it is drawn with, and its short tag
 * ("PDF", "DOCX"), if any. The mark is the family's own unless a profile of
 * the family names one of its own (BDOC within ASiC-E); `@stll/ui`'s
 * `DOCUMENT_MARKS` holds the artwork under the same key.
 */
export type DocumentFormat = {
  readonly kind: DocumentFormatKind;
  readonly mark: string;
  readonly label: string | undefined;
};

export type RecognisedDocumentFormat = {
  readonly kind: DocumentFormatKind;
  /** The mark's key, when it is not the kind's own. */
  readonly mark?: string;
  /** The format's short tag. Formats are not translated. */
  readonly label: string;
  readonly mimeTypes: readonly string[];
  readonly extensions: readonly string[];
};

/** Outlook's TNEF stream: a message, read as an email. */
const TNEF: RecognisedDocumentFormat = {
  kind: "email",
  label: "TNEF",
  mimeTypes: [TNEF_MIME_TYPE, ...TNEF_MIME_ALIASES],
  extensions: [],
};

/**
 * Every format a file is recognised as, by media type and by extension. A
 * format's mark is reserved for it: RTF, ODT and ODS are not Word or Excel.
 */
const DOCUMENT_FORMATS: readonly RecognisedDocumentFormat[] = [
  {
    kind: "pdf",
    label: "PDF",
    mimeTypes: ["application/pdf"],
    extensions: [".pdf"],
  },
  {
    kind: "word",
    label: "DOC",
    mimeTypes: ["application/msword"],
    extensions: [".doc"],
  },
  {
    kind: "word",
    label: "DOCX",
    mimeTypes: [DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mimeType],
    extensions: [DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.extension],
  },
  {
    kind: "rtf",
    label: "RTF",
    mimeTypes: ["application/rtf", "text/rtf"],
    extensions: [".rtf"],
  },
  {
    kind: "openDocumentText",
    label: "ODT",
    mimeTypes: ["application/vnd.oasis.opendocument.text"],
    extensions: [".odt"],
  },
  {
    kind: "excel",
    label: "XLS",
    mimeTypes: ["application/vnd.ms-excel"],
    extensions: [".xls"],
  },
  {
    kind: "excel",
    label: "XLSX",
    mimeTypes: [DESKTOP_EDIT_FILE_TYPE_CONFIG.xlsx.mimeType],
    extensions: [DESKTOP_EDIT_FILE_TYPE_CONFIG.xlsx.extension],
  },
  {
    kind: "powerpoint",
    label: "PPT",
    mimeTypes: ["application/vnd.ms-powerpoint"],
    extensions: [".ppt"],
  },
  {
    kind: "powerpoint",
    label: "PPTX",
    mimeTypes: [DESKTOP_EDIT_FILE_TYPE_CONFIG.pptx.mimeType],
    extensions: [DESKTOP_EDIT_FILE_TYPE_CONFIG.pptx.extension],
  },
  {
    kind: "openDocumentSheet",
    label: "ODS",
    mimeTypes: ["application/vnd.oasis.opendocument.spreadsheet"],
    extensions: [".ods"],
  },
  {
    kind: "csv",
    label: "CSV",
    mimeTypes: ["text/csv", "application/csv"],
    extensions: [".csv"],
  },
  {
    kind: "image",
    label: "JPEG",
    mimeTypes: ["image/jpeg"],
    extensions: [".jpg", ".jpeg"],
  },
  {
    kind: "image",
    label: "PNG",
    mimeTypes: ["image/png"],
    extensions: [".png"],
  },
  {
    kind: "image",
    label: "GIF",
    mimeTypes: ["image/gif"],
    extensions: [".gif"],
  },
  {
    kind: "image",
    label: "WEBP",
    mimeTypes: ["image/webp"],
    extensions: [".webp"],
  },
  {
    kind: "audio",
    label: "MP3",
    mimeTypes: ["audio/mpeg", "audio/mp3"],
    extensions: [".mp3"],
  },
  {
    kind: "audio",
    label: "M4A",
    mimeTypes: ["audio/mp4", "audio/m4a", "audio/x-m4a"],
    extensions: [".m4a"],
  },
  {
    kind: "audio",
    label: "OGG",
    mimeTypes: ["audio/ogg", "audio/opus"],
    extensions: [".ogg", ".oga", ".opus"],
  },
  {
    kind: "audio",
    label: "WAV",
    mimeTypes: ["audio/wav", "audio/x-wav", "audio/wave"],
    extensions: [".wav"],
  },
  // A sequence (a burst) previews as its first picture, like the still.
  {
    kind: "image",
    label: "HEIC",
    mimeTypes: ["image/heic", "image/heic-sequence"],
    extensions: [".heic", ".heics"],
  },
  {
    kind: "image",
    label: "HEIF",
    mimeTypes: ["image/heif", "image/heif-sequence"],
    extensions: [".heif", ".heifs", ".hif"],
  },
  ...[...CONVERTED_DOCUMENT_FORMATS, ...HTML_RENDERED_DOCUMENT_FORMATS].map(
    ({
      kind,
      label,
      mimeType,
      mimeAliases,
      extensions,
    }): RecognisedDocumentFormat => ({
      kind,
      label,
      mimeTypes: [mimeType, ...mimeAliases],
      extensions,
    }),
  ),
  // A profile follows its format, so its extensions name it rather than the
  // format; the format alone answers to the shared media type.
  ...LEGAL_FILE_FORMATS.flatMap((format): RecognisedDocumentFormat[] => [
    {
      kind: format.kind,
      label: format.label,
      mimeTypes: [format.mimeType, ...format.mimeAliases],
      extensions: format.extensions,
    },
    ...legalFileFormatProfiles(format).map(({ extensions, label, mark }) => ({
      kind: format.kind,
      mark,
      label,
      mimeTypes: [],
      extensions,
    })),
  ]),
  {
    kind: "email",
    label: "EML",
    mimeTypes: [EML_MIME_TYPE],
    extensions: [".eml"],
  },
  {
    kind: "email",
    label: "MSG",
    mimeTypes: [MSG_MIME_TYPE],
    extensions: [".msg"],
  },
  // Known by its media type, or by the one name Outlook gives it
  // (`winmail.dat`): `.dat` alone names no format.
  TNEF,
  {
    kind: "markdown",
    label: "MD",
    mimeTypes: [MARKDOWN_MIME_TYPE],
    extensions: MARKDOWN_EXTENSIONS,
  },
];

const PLAIN_TEXT: RecognisedDocumentFormat = {
  kind: "text",
  label: "TXT",
  mimeTypes: [PLAIN_TEXT_MIME_TYPE],
  extensions: PLAIN_TEXT_EXTENSIONS,
};

/**
 * Every format a file is recognised as, with the media types and extensions
 * that name it, so a test can walk each one through `documentFormat`.
 */
export const RECOGNISED_DOCUMENT_FORMATS: readonly RecognisedDocumentFormat[] =
  [...DOCUMENT_FORMATS, PLAIN_TEXT];

// Maps, so a media type or extension named like an object key
// ("constructor") finds nothing rather than an inherited property.
const BY_MIME_TYPE: ReadonlyMap<string, RecognisedDocumentFormat> = new Map(
  DOCUMENT_FORMATS.flatMap((entry) =>
    entry.mimeTypes.map((mimeType) => [mimeType, entry] as const),
  ),
);

const BY_EXTENSION: ReadonlyMap<string, RecognisedDocumentFormat> = new Map(
  RECOGNISED_DOCUMENT_FORMATS.flatMap((entry) =>
    entry.extensions.map((extension) => [extension, entry] as const),
  ),
);

const extensionOf = (fileName: string | null | undefined): string | null => {
  const extension = fileName?.trim().match(/(\.[a-z0-9]{1,8})$/iu)?.[1];
  return extension === undefined ? null : extension.toLowerCase();
};

/** A name's extension as a tag ("výpis.Xlsx" is "XLSX"), for formats unknown. */
const extensionLabel = (
  fileName: string | null | undefined,
): string | undefined =>
  fileName
    ?.trim()
    .match(/\.([a-z0-9]{1,5})$/iu)?.[1]
    ?.toUpperCase();

const markOf = (entry: RecognisedDocumentFormat): string =>
  entry.mark ?? entry.kind;

const formatOf = (entry: RecognisedDocumentFormat): DocumentFormat => ({
  kind: entry.kind,
  mark: markOf(entry),
  label: entry.label,
});

/** Whether two extensions name one format, as ".jpg" and ".jpeg" do. */
export const isSameFormatExtension = (
  first: string,
  second: string,
): boolean => {
  const a = first.toLowerCase();
  const b = second.toLowerCase();
  return (
    a === b ||
    RECOGNISED_DOCUMENT_FORMATS.some(
      ({ extensions }) => extensions.includes(a) && extensions.includes(b),
    )
  );
};

/** A media type without its parameters, in the form the table holds. */
const mediaTypeOf = (mimeType: string | null | undefined): string =>
  mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/**
 * The extension a media type stands for, for a file whose name has none; ""
 * for an unknown type and for one that many formats are stored under.
 */
export const documentFormatExtension = (
  mimeType: string | null | undefined,
): string => {
  const media = mediaTypeOf(mimeType);
  if (GENERIC_MEDIA_TYPES.has(media)) {
    return "";
  }
  const format =
    media === PLAIN_TEXT_MIME_TYPE ? PLAIN_TEXT : BY_MIME_TYPE.get(media);
  return format?.extensions.at(0) ?? "";
};

/**
 * A file's format from its media type, else its name's extension. A plain
 * text type is the weakest hint: "notes.md" stored as text/plain is Markdown,
 * and only a text file with no better name is plain text. A profile shares
 * its format's media type, so where both name the same family, the name's
 * profile (a ".bdoc" stored as ASiC-E) keeps its own tag and mark.
 */
export const documentFormat = (
  mimeType: string | null | undefined,
  fileName?: string | null,
): DocumentFormat => {
  const media = mediaTypeOf(mimeType);
  const byMimeType = BY_MIME_TYPE.get(media);
  const extension = extensionOf(fileName);
  const byExtension =
    extension === null ? undefined : BY_EXTENSION.get(extension);
  if (
    byExtension !== undefined &&
    byExtension.kind !== byMimeType?.kind &&
    GENERIC_MEDIA_TYPES.has(media)
  ) {
    return formatOf(byExtension);
  }
  if (byMimeType !== undefined) {
    return formatOf(
      byExtension?.kind === byMimeType.kind &&
        markOf(byExtension) !== markOf(byMimeType)
        ? byExtension
        : byMimeType,
    );
  }
  if (isTnefFileName(fileName)) {
    return formatOf(TNEF);
  }
  if (byExtension !== undefined) {
    return formatOf(byExtension);
  }
  if (media === PLAIN_TEXT_MIME_TYPE) {
    return formatOf(PLAIN_TEXT);
  }
  // A type outside the table still names its family: an image/avif picture
  // is an image, as an unlisted text/ type is text.
  const label = extensionLabel(fileName);
  if (media.startsWith("image/")) {
    return { kind: "image", mark: "image", label };
  }
  if (media.startsWith("audio/")) {
    return { kind: "audio", mark: "audio", label };
  }
  if (media.startsWith("text/")) {
    return { kind: "text", mark: "text", label };
  }
  return { kind: "file", mark: "file", label };
};

export const legalFileFormat = (
  mimeType?: string | null,
  fileName?: string | null,
) => {
  const { kind } = documentFormat(mimeType, fileName);
  return LEGAL_FILE_FORMATS.find((format) => format.kind === kind);
};

/**
 * The signature format a file is read as only if its bytes are one: a `.sig`
 * file that holds CMS, an `.xml` file that holds an XAdES signature (which
 * otherwise reads as XML). Undefined for a file whose type or name names any
 * other format, and for any other file.
 */
export const signatureFormatCandidate = (
  mimeType?: string | null,
  fileName?: string | null,
) => {
  const family = documentFormat(mimeType, fileName).kind;
  if (family !== "file" && family !== "text" && family !== "xml") {
    return undefined;
  }
  const media = mediaTypeOf(mimeType);
  const extension = extensionOf(fileName);
  const candidate = SIGNATURE_CONTENT_CANDIDATES.find(
    ({ extensions, mimeTypes }) =>
      mimeTypes.some((type) => type === media) ||
      extensions.some((value) => value === extension),
  );
  return candidate === undefined
    ? undefined
    : SIGNATURE_FILE_FORMATS.find(({ kind }) => kind === candidate.kind);
};
