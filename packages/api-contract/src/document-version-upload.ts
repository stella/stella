export const DOCUMENT_VERSION_UPLOAD_TRANSPORT = {
  capability: {
    abort: "uploads.delete",
    finalize: "uploads.update",
    reserve: "uploads.create",
  },
  pickerToolName: "open_document_version_upload",
  purpose: "entity_version",
  resourceUri: "ui://stella/document-version-upload",
  toolName: "upload_document_version",
} as const;

/**
 * Largest stored matter document: what a presigned upload may declare, and
 * the bound every reader of a stored document reads it under. The bytes go
 * straight to object storage, so no proxy or ingress ceiling applies; what
 * sets it is the API process, which reads, scans and may rewrite the whole
 * file while finalizing it, and parses it whole for list verification. Both
 * hold it under one process byte budget sized from this value.
 *
 * Every client reads this one value: the browser and the CLI refuse a larger
 * file before reading it. The desktop app edits only what it can save back as
 * a multipart checkpoint, the smaller `MULTIPART_DOCUMENT_MAX_BYTES`.
 */
export const UPLOAD_DOCUMENT_MAX_BYTES: number = 200 * 1024 * 1024;

/**
 * The slowest uplink a maximum-size document must still finish on inside
 * `DOCUMENT_UPLOAD_PUT_TIMEOUT_MS`: 128 KiB/s, about one megabit.
 */
export const DOCUMENT_UPLOAD_MIN_BYTES_PER_SECOND: number = 128 * 1024;

/**
 * How long a client lets one presigned document PUT run before it gives up.
 * A stall ceiling, not a target duration: the largest document at the slowest
 * supported link rate fits inside it. The API keeps an upload finalizable for
 * the URL lifetime plus this budget, so a PUT that starts just before its URL
 * expires and runs to this ceiling still finalizes. The web app, the CLI and
 * the API all read this one value.
 */
export const DOCUMENT_UPLOAD_PUT_TIMEOUT_MS = 1_800_000;

/**
 * Maximum time a `scanning` claim can sit before the next finalize
 * caller is allowed to steal it. Covers the worst-case sync scan
 * (a maximum-size DOCX through file signatures + zip-bomb guard). Tuned
 * down once async scanning lands in phase 6. A client that repeats a finalize
 * keeps trying for longer than this.
 */
export const FINALIZE_CLAIM_TIMEOUT_MS = 60_000;

export const DOCUMENT_VERSION_UPLOAD_CAPABILITY_IDS: readonly string[] = [
  DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.reserve,
  DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.finalize,
  DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability.abort,
] as const;

export type DocumentVersionUploadFileMetadata = {
  mimeType: string;
  name: string;
  sha256Hex: string;
  size: number;
};

// These build the input for `write_capability`, whose params speak the public
// vocabulary: the container a caller holds as a `workspaceId` goes on the wire
// as `matterId`. Callers pass the id they have; the rename happens here, once.
export type DocumentVersionUploadReservationInput = {
  body: DocumentVersionUploadFileMetadata & {
    entityId: string;
    purpose: typeof DOCUMENT_VERSION_UPLOAD_TRANSPORT.purpose;
  };
  params: { matterId: string };
};

export type UploadLifecycleInput = {
  params: { uploadId: string; matterId: string };
};

export const buildDocumentVersionUploadReservationInput = ({
  entityId,
  file,
  workspaceId,
}: {
  entityId: string;
  file: DocumentVersionUploadFileMetadata;
  workspaceId: string;
}): DocumentVersionUploadReservationInput => ({
  body: {
    purpose: DOCUMENT_VERSION_UPLOAD_TRANSPORT.purpose,
    entityId,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    sha256Hex: file.sha256Hex,
  },
  params: { matterId: workspaceId },
});

export const buildUploadAbortInput = ({
  uploadId,
  workspaceId,
}: {
  uploadId: string;
  workspaceId: string;
}): UploadLifecycleInput => ({ params: { uploadId, matterId: workspaceId } });

export const buildUploadFinalizeInput: typeof buildUploadAbortInput =
  buildUploadAbortInput;
