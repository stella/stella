import { Result } from "better-result";

import { RECOGNISED_DOCUMENT_FORMATS } from "@stll/api-contract/document-format";
import type { DocumentFormatKind } from "@stll/api-contract/document-format";

import type { TranslationKey } from "@/i18n/types";
import { apiUrl } from "@/lib/api-url";

/** Rows shown before collapsing behind a "Show more" toggle. */
export const GENERATED_FILES_COLLAPSE_LIMIT = 5;

const STAR_FILENAME_RE = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/iu;
const PLAIN_FILENAME_RE = /filename\s*=\s*"([^"]+)"/iu;

export type FileNameParts = {
  stem: string;
  extension: string;
};

/**
 * Split a filename into its truncatable stem and trailing extension so long
 * names keep their extension visible (e.g. `contract-2026-draft` + `.docx`).
 * Leading-dot names like `.env` have no extension split.
 */
export const splitFileNameForTruncation = (fileName: string): FileNameParts => {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return { stem: fileName, extension: "" };
  }
  const extension = fileName.slice(dotIndex);
  // Only preserve plausible extensions (up to 10 chars including dot).
  if (extension.length > 10 || /\s/u.test(extension)) {
    return { stem: fileName, extension: "" };
  }
  return {
    stem: fileName.slice(0, dotIndex),
    extension,
  };
};

const FILE_TYPE_LABEL_KEYS: ReadonlyMap<DocumentFormatKind, TranslationKey> =
  new Map([
    ["csv", "chat.generatedFiles.fileTypes.csv"],
    ["excel", "chat.generatedFiles.fileTypes.excel"],
    ["file", "chat.generatedFiles.fileTypes.file"],
    ["image", "chat.generatedFiles.fileTypes.image"],
    ["markdown", "chat.generatedFiles.fileTypes.markdown"],
    ["pdf", "chat.generatedFiles.fileTypes.pdf"],
    ["powerpoint", "chat.generatedFiles.fileTypes.powerpoint"],
    ["text", "chat.generatedFiles.fileTypes.text"],
    ["word", "chat.generatedFiles.fileTypes.word"],
  ]);

/** Localized label key for common document format kinds, or null to fall back to the short format tag. */
export const fileTypeLabelKey = (
  kind: DocumentFormatKind,
): TranslationKey | null => FILE_TYPE_LABEL_KEYS.get(kind) ?? null;

/**
 * The name a file is saved under: the one its row shows, with the ending of
 * its media type when it has none that names a format.
 */
export const savedFileName = (title: string, mimeType: string): string => {
  const lower = title.toLowerCase();
  if (
    RECOGNISED_DOCUMENT_FORMATS.some(({ extensions }) =>
      extensions.some((extension) => lower.endsWith(extension)),
    )
  ) {
    return title;
  }
  const extension = RECOGNISED_DOCUMENT_FORMATS.find(({ mimeTypes }) =>
    mimeTypes.includes(mimeType),
  )?.extensions.at(0);
  return `${title}${extension ?? ""}`;
};

/** Endpoint streaming all generated files of one assistant message as a ZIP. */
export const chatMessageFilesZipUrl = (
  threadId: string,
  messageId: string,
): string =>
  apiUrl(`/chat/threads/${threadId}/messages/${messageId}/files.zip`);

/**
 * Extract the suggested download filename from a `Content-Disposition` header,
 * supporting both RFC 5987 `filename*` and quoted `filename="..."`.
 */
export const parseDownloadFileName = (
  contentDisposition: string | null,
  fallback: string,
): string => {
  if (!contentDisposition) {
    return fallback;
  }
  const starMatch = STAR_FILENAME_RE.exec(contentDisposition);
  const rawStar = starMatch?.[1];
  if (rawStar !== undefined) {
    const decoded = Result.try(() => decodeURIComponent(rawStar.trim()));
    if (Result.isOk(decoded) && decoded.value !== "") {
      return decoded.value;
    }
  }
  const plainMatch = PLAIN_FILENAME_RE.exec(contentDisposition);
  if (plainMatch?.[1]?.trim()) {
    return plainMatch[1].trim();
  }
  return fallback;
};
