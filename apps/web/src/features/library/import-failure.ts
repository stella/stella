import { APIError } from "@/lib/errors/api";

/**
 * What a person is told when a book did not get into the library, wherever
 * they put it in: the server refuses before it saves anything when a service
 * the book needs does not answer.
 */
export const importFailureMessage = (error: unknown) =>
  APIError.is(error) && error.code === "upstream_unavailable"
    ? "internalLibrary.importNothingSaved"
    : "common.unexpectedError";
