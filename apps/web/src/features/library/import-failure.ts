import { panic } from "better-result";

import {
  isLibraryParseErrorCode,
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
} from "@stll/api-contract/library";

import { APIError } from "@/lib/errors/api";

/**
 * Localized message key for a stored library edition whose reading failed with
 * an optional structured `parseErrorCode`. Exhaustive over
 * `LibraryParseErrorCode` so a new server code cannot fall through silently.
 */
export const libraryParseFailureKey = <TFallback extends string>(
  result: object,
  fallbackKey: TFallback,
):
  | "errors.apiCodes.serviceBusy"
  | "errors.apiCodes.documentProcessingLimitExceeded"
  | TFallback => {
  const code =
    "parseErrorCode" in result && isLibraryParseErrorCode(result.parseErrorCode)
      ? result.parseErrorCode
      : null;
  if (code === null) {
    return fallbackKey;
  }
  switch (code) {
    case "service_busy":
    case "document_parser_timeout":
      return "errors.apiCodes.serviceBusy";
    case "document_processing_limit_exceeded":
      return "errors.apiCodes.documentProcessingLimitExceeded";
    default: {
      code satisfies never;
      return panic("Unhandled library parse error code");
    }
  }
};

/**
 * What a person is told when a book or a file did not get into the library,
 * wherever they put it in: the server refuses before it saves anything when a
 * service the book needs does not answer, and before it takes text out of an
 * edition a file is added to.
 */
export const importFailureMessage = (error: unknown) => {
  if (!APIError.is(error)) {
    return "common.unexpectedError";
  }
  if (error.code === "upstream_unavailable") {
    return "internalLibrary.importNothingSaved";
  }
  if (error.code === LIBRARY_EDITION_FILES_INCOMPLETE_CODE) {
    return "internalLibrary.importEditionFilesIncomplete";
  }
  if (error.code === LIBRARY_EDITION_BEING_READ_CODE) {
    return "internalLibrary.readAgainRunning";
  }
  return error.code === LIBRARY_EDITION_CHANGED_CODE
    ? "internalLibrary.importEditionChanged"
    : "common.unexpectedError";
};
