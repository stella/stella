/**
 * Shared types and helpers for the presigned-upload migration
 * (issue #184). Each upload surface (entity create, entity version,
 * agent skills, chat attachments) plugs its own purpose-specific
 * validation into `presignUpload` and its own domain-transaction
 * callback into `runFinalize`; everything else (S3 staging area,
 * claim FSM, head verification, scan, server-side copy, status
 * bookkeeping) is identical and lives here.
 */
import { Result, TaggedError } from "better-result";

import { DOCUMENT_UPLOAD_PUT_TIMEOUT_MS } from "@stll/api-contract";
import type { ApiFileSecurityIssue } from "@stll/api-contract";

import type { SafeId } from "@/api/lib/branded-types";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";

/**
 * S3 lifetime of the issued URL. Short enough that an intercepted
 * URL has a tight window for abuse. S3 checks it when a PUT starts,
 * so a slow client still finishes a maximum-size PUT that began in
 * time. The matching `tmp/` bucket-level lifecycle is 24h — plenty
 * of margin either way.
 */
export const PRESIGN_URL_EXPIRY_SECONDS = 5 * 60;

/**
 * Maximum time a `scanning` claim can sit before the next finalize
 * caller is allowed to steal it. Covers the worst-case sync scan
 * (a maximum-size DOCX through file signatures + zip-bomb guard). Tuned
 * down once async scanning lands in phase 6.
 */
export const FINALIZE_CLAIM_TIMEOUT_MS = 60_000;

/**
 * Time after the longest client PUT for its finalize to land: the finalize
 * admission wait, the client's retries of a finalize whose response it did
 * not receive, and one claim cool-down after a transient finalize failure.
 */
const FINALIZE_AFTER_PUT_WINDOW_MS = 10 * 60 * 1000;

export type UploadTimeline = {
  /** When S3 stops accepting a PUT to the issued URL (checked at its start). */
  urlExpiresAt: Date;
  /**
   * The last moment the upload can be finalized, stored as
   * `pending_uploads.expires_at`. A PUT may start just before `urlExpiresAt`
   * and run for `DOCUMENT_UPLOAD_PUT_TIMEOUT_MS`, the ceiling every client
   * applies, so the deadline covers that whole PUT and its finalize.
   */
  finalizeDeadline: Date;
};

/** The URL expiry and finalize deadline of an upload reserved at `issuedAt`. */
export const uploadTimeline = (issuedAt: Date): UploadTimeline => {
  const urlExpiresAtMs = issuedAt.getTime() + PRESIGN_URL_EXPIRY_SECONDS * 1000;
  return {
    urlExpiresAt: new Date(urlExpiresAtMs),
    finalizeDeadline: new Date(
      urlExpiresAtMs +
        DOCUMENT_UPLOAD_PUT_TIMEOUT_MS +
        FINALIZE_AFTER_PUT_WINDOW_MS,
    ),
  };
};

type TmpUploadKeyProps = {
  organizationId: SafeId<"organization">;
  uploadId: SafeId<"pendingUpload">;
  workspaceId: SafeId<"workspace">;
};

/**
 * New presigned uploads stage under the same organization/workspace prefix
 * as durable file objects, so scoped STS credentials can sign the URL.
 */
export const tmpUploadKey = ({
  organizationId,
  uploadId,
  workspaceId,
}: TmpUploadKeyProps): string =>
  `${organizationId}/${workspaceId}/tmp/${uploadId}`;

/** Pre-scoped-signing staging key. Kept only for pending upload migration. */
export const legacyTmpUploadKey = (uploadId: SafeId<"pendingUpload">): string =>
  `tmp/${uploadId}`;

export const tmpUploadKeys = (props: TmpUploadKeyProps): string[] => [
  tmpUploadKey(props),
  legacyTmpUploadKey(props.uploadId),
];

export class UploadFinalizeError extends TaggedError("UploadFinalizeError")<{
  code?: HandlerErrorCode;
  status: 400 | 404 | 409 | 422 | 500;
  message: string;
  hint?: string;
  issues?: ApiFileSecurityIssue[];
  /** Optional reason persisted on the pending_uploads row. */
  rejectReason?: string;
}> {}

/**
 * Re-export of the better-result helper for cases where a non-OK
 * value still represents a logically completed finalize (e.g.
 * idempotent replay returning the cached result). Callers narrow
 * on `status` to know which branch to take.
 */
export const finalizeOk = <T>(value: T): Result<T, UploadFinalizeError> =>
  Result.ok(value);

export const finalizeErr = (
  error: ConstructorParameters<typeof UploadFinalizeError>[0],
): Result<never, UploadFinalizeError> =>
  Result.err(new UploadFinalizeError(error));
