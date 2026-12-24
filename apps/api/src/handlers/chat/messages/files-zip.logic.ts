import { userFileIdFromUrl } from "@stll/api-contract/user-file-url";
import { Temporal, todayFor } from "@stll/time";

import { headOf } from "@/api/lib/chat/text-head";
import {
  type SanitizedFileName,
  sanitizeFilename,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";

const MAX_ARCHIVE_TITLE_CHARS = 100;
const FALLBACK_ARCHIVE_PREFIX = "stella-files";
const ARCHIVE_DATE_TIME_ZONE = "UTC";

/**
 * Make a sanitized ZIP entry filename unique within `seen` by inserting `-2`,
 * `-3`, ... before the file extension. Strips path traversal and unsafe
 * characters via `sanitizeFilenamePreservingExtension`.
 */
export const uniqueZipEntryName = (
  seen: Set<string>,
  rawName: string,
): string => {
  const sanitized = sanitizeFilenamePreservingExtension(rawName);
  if (!seen.has(sanitized)) {
    seen.add(sanitized);
    return sanitized;
  }

  const dotIndex = sanitized.lastIndexOf(".");
  const hasExtension = dotIndex > 0;
  const base = hasExtension ? sanitized.slice(0, dotIndex) : sanitized;
  const extension = hasExtension ? sanitized.slice(dotIndex) : "";

  let suffix = 2;
  while (seen.has(`${base}-${String(suffix)}${extension}`)) {
    suffix += 1;
  }
  const unique = `${base}-${String(suffix)}${extension}`;
  seen.add(unique);
  return unique;
};

/**
 * Build the ZIP download filename from the sanitized thread title and date,
 * falling back to `stella-files-YYYY-MM-DD.zip` when the title is blank.
 */
export const buildMessageFilesZipName = (
  threadTitle: string | null | undefined,
  now: Date,
  timeZone: string = ARCHIVE_DATE_TIME_ZONE,
): SanitizedFileName => {
  const datePart = todayFor(
    timeZone,
    Temporal.Instant.fromEpochMilliseconds(now.getTime()),
  ).toString();
  const trimmedTitle = threadTitle?.trim() ?? "";
  if (trimmedTitle === "") {
    return sanitizeFilename(`${FALLBACK_ARCHIVE_PREFIX}-${datePart}.zip`);
  }
  const sanitizedTitle = headOf(
    sanitizeFilename(trimmedTitle),
    MAX_ARCHIVE_TITLE_CHARS,
  ).trim();
  const prefix =
    sanitizedTitle === "" || sanitizedTitle === "file"
      ? FALLBACK_ARCHIVE_PREFIX
      : sanitizedTitle;
  return sanitizeFilename(`${prefix}-${datePart}.zip`);
};

type MessagePartLike = {
  readonly type: string;
  readonly source?: { readonly type?: string; readonly value?: unknown };
};

/**
 * Extract unique `stella://file::` user-file IDs in message order from an
 * assistant message's persisted parts.
 */
export const extractMessageUserFileIds = (
  parts: readonly MessagePartLike[],
): string[] => {
  const seen = new Set<string>();
  const fileIds: string[] = [];
  for (const part of parts) {
    if (part.type !== "document" && part.type !== "image") {
      continue;
    }
    if (part.source?.type !== "url" || typeof part.source.value !== "string") {
      continue;
    }
    const fileId = userFileIdFromUrl(part.source.value);
    if (fileId === null || seen.has(fileId)) {
      continue;
    }
    seen.add(fileId);
    fileIds.push(fileId);
  }
  return fileIds;
};
