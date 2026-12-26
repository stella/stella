import { TaggedError } from "better-result";

export class OutlookAPIError extends TaggedError("OutlookAPIError")<{
  status: number;
  message: string;
}> {}

const SERVER_ERROR_THRESHOLD = 500;

/** A server error's own text is not for people; a refusal's text is. */
export const outlookUserErrorMessage = <Fallback extends string | null>(
  error: OutlookAPIError,
  fallback: Fallback,
): string | Fallback =>
  error.status >= SERVER_ERROR_THRESHOLD ? fallback : error.message;
