import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_WITHOUT_TEXT_CODE,
} from "@stll/api-contract/library";

import { APIError } from "@/lib/errors/api";

/** What a person is told when a book cannot be searched. */
export const bookSearchFailureMessage = (error: unknown) => {
  if (!APIError.is(error)) {
    return "common.somethingWentWrong";
  }
  if (error.code === LIBRARY_EDITION_BEING_READ_CODE) {
    return "internalLibrary.readAgainRunning";
  }
  return error.code === LIBRARY_EDITION_WITHOUT_TEXT_CODE
    ? "internalLibrary.statusNotRead"
    : "common.somethingWentWrong";
};
