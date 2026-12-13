import { TaggedError } from "better-result";

/** No usable answer: the request failed, timed out, was throttled, or the API failed. */
export class NormattivaUnavailableError extends TaggedError(
  "NormattivaUnavailableError",
)<{
  cause?: unknown;
  message: string;
}> {}

/** The API answered with a status or payload this client does not read. */
export class NormattivaResponseError extends TaggedError(
  "NormattivaResponseError",
)<{
  message: string;
  httpStatus: number;
  apiCode: string | null;
}> {}

/** The API has no act, or no such article of the act, at this URN. */
export class NormattivaNotFoundError extends TaggedError(
  "NormattivaNotFoundError",
)<{
  message: string;
  /** The OpenData spelling that was sent. */
  urn: string;
}> {}

/**
 * Input refused before sending (`httpStatus` null) or by the API itself. The
 * API answers 400 both for a URN it cannot read and for one that names no act.
 */
export class NormattivaValidationError extends TaggedError(
  "NormattivaValidationError",
)<{
  message: string;
  httpStatus: number | null;
}> {}

export type NormattivaError =
  | NormattivaUnavailableError
  | NormattivaResponseError
  | NormattivaNotFoundError
  | NormattivaValidationError;
