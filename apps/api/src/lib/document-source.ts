/**
 * Provenance of a stored document version: where its bytes came from.
 *
 * A discriminated union (not a boolean flag) keyed on `kind` so a later
 * import slice can add the `sharepoint` branch without migrating a
 * yes/no column, and so callers must switch exhaustively:
 *   - "upload": the user uploaded the file directly (presigned PUT).
 *   - "desktop-edit": the bytes came back from a desktop Word edit round-trip.
 *   - "collaboration": the version was published from a browser collaboration room.
 *   - "comparison": the version is a tracked-changes redline generated from
 *     two stored versions of the same document.
 *   - "signature": the version is the base version's PDF with a PAdES
 *     signature appended. The payload pins what was signed and with which
 *     certificate, so provenance survives without re-parsing the bytes.
 *   - "sharepoint": the version was copied (one-way, read-only) from a
 *     Microsoft Graph drive item the user had permission to read. The
 *     payload pins the exact item, its ETag and the content digest at copy
 *     time so a later re-import can detect drift without a sync loop.
 *   - "browser-download": the member's browser downloaded the file for a
 *     chat, and it was filed into the chat's matter. The payload keeps where
 *     it came from (the file's address, the page it came from when known,
 *     when it arrived) and the digest of the bytes as downloaded.
 *   - "import": the file was brought in from another system. The payload
 *     keeps what that system recorded and stella cannot recreate: its id
 *     for the file, the original creation and modification times, and the
 *     author's name when the author is not a stella user. The version's own
 *     `createdAt`/`createdBy` stay the import's, so queues, retention and
 *     audit keep reading when the bytes entered stella.
 */

import * as v from "valibot";

import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import { browserDownloadOriginSchema } from "@stll/api-contract/browser-downloads";
import { TRACKED_CHANGE_DISPOSITIONS } from "@stll/api-contract/document-review";

import {
  EXTERNAL_ID_MAX_LENGTH,
  EXTERNAL_SOURCE_MAX_LENGTH,
  EXTERNAL_SOURCE_PATTERN,
} from "@/api/lib/imports/external-ref-limits";

export const ORIGINAL_AUTHOR_NAME_MAX_LENGTH = 256;

export const documentSourceSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("upload") }),
  v.strictObject({ kind: v.literal("desktop-edit") }),
  v.strictObject({ kind: v.literal("collaboration") }),
  v.strictObject({
    kind: v.literal("comparison"),
    baseVersionId: v.pipe(v.string(), v.uuid()),
    targetVersionId: v.pipe(v.string(), v.uuid()),
    mode: v.picklist(["strict", "best-effort"]),
    granularity: v.picklist(["word", "character"]),
    baseTrackedChanges: v.picklist(TRACKED_CHANGE_DISPOSITIONS),
    targetTrackedChanges: v.picklist(TRACKED_CHANGE_DISPOSITIONS),
    /**
     * Tracked changes of each version that could be neither accepted nor
     * rejected; absent when there were none, or not counted yet.
     */
    unresolvedTrackedChanges: v.optional(
      v.strictObject({
        base: v.pipe(v.number(), v.integer(), v.minValue(0)),
        target: v.pipe(v.number(), v.integer(), v.minValue(0)),
      }),
    ),
  }),
  v.strictObject({
    kind: v.literal("signature"),
    baseVersionId: v.pipe(v.string(), v.uuid()),
    certificateSha256Hex: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
    signingTime: apiDateTimeSchema,
    level: v.picklist(["B-B", "B-T", "B-LT", "B-LTA"]),
    /** The authority whose trusted time the signature carries. */
    timestampAuthorityUrl: v.nullable(v.pipe(v.string(), v.url())),
    /** Why `level` is what it is when it fell short of the configuration. */
    warnings: v.pipe(
      v.array(
        v.strictObject({
          code: v.pipe(v.string(), v.maxLength(64)),
          message: v.pipe(v.string(), v.maxLength(500)),
        }),
      ),
      v.maxLength(20),
    ),
  }),
  v.strictObject({
    kind: v.literal("sharepoint"),
    driveId: v.pipe(v.string(), v.minLength(1)),
    itemId: v.pipe(v.string(), v.minLength(1)),
    eTag: v.string(),
    webUrl: v.pipe(v.string(), v.url()),
    /** SHA-256 of the bytes as copied, so a re-import detects a real change. */
    contentHash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  }),
  v.strictObject({
    kind: v.literal("browser-download"),
    /** The address the member's browser fetched the file from. */
    sourceUrl: browserDownloadOriginSchema.entries.sourceUrl,
    /** The page it came from; null when not known or on another site. */
    pageUrl: browserDownloadOriginSchema.entries.pageUrl,
    downloadedAt: apiDateTimeSchema,
    /** SHA-256 of the bytes as downloaded. */
    contentHash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  }),
  v.strictObject({
    kind: v.literal("import"),
    externalSource: v.pipe(
      v.string(),
      v.maxLength(EXTERNAL_SOURCE_MAX_LENGTH),
      v.regex(EXTERNAL_SOURCE_PATTERN),
    ),
    externalId: v.nullable(
      v.pipe(v.string(), v.minLength(1), v.maxLength(EXTERNAL_ID_MAX_LENGTH)),
    ),
    contentHash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
    originalCreatedAt: v.nullable(apiDateTimeSchema),
    originalModifiedAt: v.nullable(apiDateTimeSchema),
    originalAuthorName: v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(ORIGINAL_AUTHOR_NAME_MAX_LENGTH),
      ),
    ),
  }),
]);

export type DocumentSource = v.InferOutput<typeof documentSourceSchema>;

export type ImportDocumentSource = Extract<DocumentSource, { kind: "import" }>;

/** Constant provenance of a direct upload. */
export const UPLOAD_DOCUMENT_SOURCE: DocumentSource = { kind: "upload" };

/** Constant desktop-edit provenance — produced by edit round-trip paths. */
export const DESKTOP_EDIT_DOCUMENT_SOURCE: DocumentSource = {
  kind: "desktop-edit",
};

/** Constant browser-collaboration provenance, used by room publications. */
export const COLLABORATION_DOCUMENT_SOURCE: DocumentSource = {
  kind: "collaboration",
};
