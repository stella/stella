import type { StructuralApiRefusalCode } from "./refusal-codes";

const CLIENT_ERROR_STATUS = 400;
const REQUEST_TIMEOUT_STATUS = 408;
const SERVER_ERROR_STATUS = 500;

/**
 * Whether a request that failed may still have done what it asked, by the
 * HTTP status it ended with: `undefined`, or a client's own marker below 100,
 * when no response came. The server says it did nothing only by refusing it
 * (4xx); a lost or unreadable response, a request that timed out on the way
 * (408), or a server that broke off says nothing either way.
 */
export const mayHaveReachedServer = (status: number | undefined): boolean =>
  status === undefined ||
  status < CLIENT_ERROR_STATUS ||
  status === REQUEST_TIMEOUT_STATUS ||
  status >= SERVER_ERROR_STATUS;

const CONTENT_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/** Storing one more file was refused because the plan has no room for it. */
export const STORAGE_FULL_CODE =
  "FILE_USAGE_CAPACITY_EXCEEDED" satisfies StructuralApiRefusalCode;

type CheckpointRefusal = {
  status: number | undefined;
  code?: string | null | undefined;
};

/**
 * Whether an edit checkpoint sent again was refused for what it holds. The
 * server judges the bytes only under the session's current token, so this
 * alone proves that the first attempt was never stored; every other refusal
 * leaves that open and the same bytes have to be sent again. Full storage is
 * such a one, although it answers 413: the first attempt may be what filled it.
 */
export const checkpointNeverStored = ({
  status,
  code,
}: CheckpointRefusal): boolean =>
  status !== undefined &&
  code !== STORAGE_FULL_CODE &&
  CONTENT_REFUSAL_STATUSES.has(status);
