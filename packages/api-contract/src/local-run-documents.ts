import { Result } from "better-result";
import * as v from "valibot";

import { STELLA_API_VERSION_PREFIX } from "./api-version";
import { desktopRunnerAttachmentPathSchema } from "./desktop-runner";
import { UPLOAD_DOCUMENT_MAX_BYTES } from "./limits";

/**
 * A matter document's original file, as a run on the member's computer copies
 * it into its folder. The desktop's sidecar asks for one document at a time
 * with the run's own agent token; the agent never sees a link or the token.
 */

/** The largest file copied: any stored document. */
export const LOCAL_RUN_DOCUMENT_MAX_BYTES = UPLOAD_DOCUMENT_MAX_BYTES;

export const localRunDocumentFilePath = (runId: string, documentId: string) =>
  `${STELLA_API_VERSION_PREFIX}/chat/local-runs/${encodeURIComponent(runId)}/documents/${encodeURIComponent(documentId)}/file` as const;

/** The most bytes the computer takes for this file, as a query parameter. */
export const LOCAL_RUN_DOCUMENT_MAX_BYTES_PARAM = "maxBytes";

/** What the file is, beside its bytes or instead of them (304). */
export const LOCAL_RUN_DOCUMENT_HEADER = "x-stella-document";

const SCAN_WARNINGS_SENT = 5;

const localRunDocumentSchema = v.object({
  documentId: v.pipe(v.string(), v.uuid()),
  matterId: v.pipe(v.string(), v.uuid()),
  versionId: v.pipe(v.string(), v.uuid()),
  /** The stored file, a new one with every version: the entity tag. */
  fileId: v.pipe(v.string(), v.uuid()),
  name: v.pipe(v.string(), v.minLength(1)),
  path: desktopRunnerAttachmentPathSchema,
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(0)),
  sha256: v.pipe(v.string(), v.regex(/^[\da-f]{64}$/u)),
  /** What the scan could not read; a file without any may leave it out. */
  scanWarnings: v.optional(v.array(v.string()), []),
});
export type LocalRunDocument = v.InferOutput<typeof localRunDocumentSchema>;

/** Percent-encoded JSON: a header holds no other than ASCII. */
export const encodeLocalRunDocument = (
  document: v.InferInput<typeof localRunDocumentSchema>,
): string =>
  encodeURIComponent(
    JSON.stringify({
      ...document,
      scanWarnings: document.scanWarnings?.slice(0, SCAN_WARNINGS_SENT),
    }),
  );

/** `null` for a header that is absent or not one the API writes. */
export const decodeLocalRunDocument = (
  header: string | null,
): LocalRunDocument | null => {
  if (header === null) {
    return null;
  }
  const json = Result.try((): unknown =>
    JSON.parse(decodeURIComponent(header)),
  );
  if (Result.isError(json)) {
    return null;
  }
  const parsed = v.safeParse(localRunDocumentSchema, json.value);
  return parsed.success ? parsed.output : null;
};

/** Stored files one request names as held; past it, it asks what to send. */
const MAX_HELD_FILES_NAMED = 100;
const ANY_HELD_FILE = "*";

/**
 * The stored files the computer already holds, as `If-None-Match`: a document
 * whose current file is among them is described without sending its bytes.
 * More than a header should carry become `*`: the document is described
 * whichever file it has, and the computer looks for itself.
 */
export const localRunHeldFilesHeader = (fileIds: readonly string[]): string =>
  fileIds.length > MAX_HELD_FILES_NAMED
    ? ANY_HELD_FILE
    : fileIds.map((fileId) => `"${fileId}"`).join(", ");

export const localRunHoldsFile = (
  header: string | null,
  fileId: string,
): boolean =>
  header
    ?.split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag === ANY_HELD_FILE || tag === `"${fileId}"`) ?? false;
