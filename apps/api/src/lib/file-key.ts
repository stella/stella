import * as v from "valibot";

import { DATA_BOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";

import type { SafeId } from "@/api/lib/branded-types";

const fileExtensionMap: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/tiff": "tiff",
  "image/svg+xml": "svg",
  "application/zip": "zip",
  "application/json": "json",
  "application/xml": "xml",
  "message/rfc822": "eml",
  "application/vnd.ms-outlook": "msg",
  // Storage suffixes are persisted. Recognizing a new viewer format must not
  // change the keys used to retrieve previously uploaded files.
  [DATA_BOX_FILE_FORMAT.mimeType]: "zfo",
  "application/rtf": "rtf",
};

export const getFileExtension = (mimeType: string): string =>
  Object.hasOwn(fileExtensionMap, mimeType)
    ? (fileExtensionMap[mimeType] ?? "bin")
    : "bin";

type CreateFileKeyProps = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  fileId: string;
  mimeType: string;
};

/**
 * An object key under which only scanned uploads or server-built output are
 * stored. Reading one back is how `readStoredFile` proves bytes may reach a
 * parser, so presigned staging keys must never be minted as a `FileKey`. The
 * key builders below, `file-scan/stored-object.ts` (keys whose row records a
 * scanned file), and `tests/helpers/file-key.ts` are the only modules the
 * `scanned-file-boundary` lint rule lets parse with this schema.
 */
export const fileKeySchema = v.pipe(v.string(), v.brand("FileKey"));

export type FileKey = v.InferOutput<typeof fileKeySchema>;

export const createFileKey = ({
  organizationId,
  workspaceId,
  fileId,
  mimeType,
}: CreateFileKeyProps): FileKey =>
  v.parse(
    fileKeySchema,
    `${organizationId}/${workspaceId}/${fileId}.${getFileExtension(mimeType)}`,
  );

type CreateOcrDerivativeKeyProps = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  runId: SafeId<"documentProcessingRun">;
};

/** Deterministic key: retries overwrite the same immutable-source derivative. */
export const createOcrSearchablePdfKey = ({
  organizationId,
  workspaceId,
  runId,
}: CreateOcrDerivativeKeyProps): string =>
  `${organizationId}/${workspaceId}/ocr/${runId}.pdf`;

type CreateUserFileKeyProps = {
  fileId: string;
  mimeType: string;
  organizationId: SafeId<"organization">;
};

export const createUserFileKey = ({
  fileId,
  mimeType,
  organizationId,
}: CreateUserFileKeyProps): FileKey =>
  // Chat attachments are scanned before they are written here
  // (`uploadMessageFiles`), so the key addresses scanned bytes.
  v.parse(
    fileKeySchema,
    `${organizationId}/${fileId}.${getFileExtension(mimeType)}`,
  );

type CreateLibrarySourceKeyProps = {
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  sanitizedFileName: string;
};

/** Mints an immutable organization-scoped S3 key for an internal library source file. */
export const createLibrarySourceKey = ({
  organizationId,
  editionId,
  sanitizedFileName,
}: CreateLibrarySourceKeyProps): FileKey =>
  v.parse(
    fileKeySchema,
    `${organizationId}/library/${editionId}/${Bun.randomUUIDv7()}-${sanitizedFileName}`,
  );

/** Returns the persisted key only when it belongs to the given organization. */
export const storedKeyForOrganization = <StoredKey extends string>(
  key: StoredKey,
  organizationId: SafeId<"organization">,
): StoredKey | null => (key.startsWith(`${organizationId}/`) ? key : null);

type StoredUserFileKeyProps<StoredKey extends string> = {
  key: StoredKey;
  organizationId: SafeId<"organization">;
  uploaderUserId: SafeId<"user">;
};

/** Accepts current organization-owned keys and uploader-owned legacy keys. */
export const storedUserFileKey = <StoredKey extends string>({
  key,
  organizationId,
  uploaderUserId,
}: StoredUserFileKeyProps<StoredKey>): StoredKey | null =>
  key.startsWith(`${organizationId}/`) || key.startsWith(`${uploaderUserId}/`)
    ? key
    : null;

type CreateUserFileThumbnailKeyProps = Omit<
  StoredUserFileKeyProps<string>,
  "key"
> & {
  sourceKey: string;
  thumbnailFileId: string;
};

export const createUserFileThumbnailKey = ({
  sourceKey,
  thumbnailFileId,
  organizationId,
  uploaderUserId,
}: CreateUserFileThumbnailKeyProps): FileKey | null => {
  if (
    storedUserFileKey({ key: sourceKey, organizationId, uploaderUserId }) ===
    null
  ) {
    return null;
  }
  const ownerId = sourceKey.startsWith(`${organizationId}/`)
    ? organizationId
    : uploaderUserId;
  return v.parse(
    fileKeySchema,
    `${ownerId}/${thumbnailFileId}.${getFileExtension("image/webp")}`,
  );
};
