import { TaggedError } from "better-result";

export class OutlookAPIError extends TaggedError("OutlookAPIError")<{
  status: number;
  message: string;
  /** The refusal's own code, for what the pane says in its language. */
  code?: string;
  /** `none`: the server gave no reason, and `message` is for us alone. */
  explanation?: "none";
}> {}

const SERVER_ERROR_THRESHOLD = 500;

/** A server error's own text is not for people; a refusal's text is, when the
 *  server gave one. */
export const outlookUserErrorMessage = <Fallback extends string | null>(
  error: OutlookAPIError,
  fallback: Fallback,
): string | Fallback =>
  error.status >= SERVER_ERROR_THRESHOLD || error.explanation === "none"
    ? fallback
    : error.message;
