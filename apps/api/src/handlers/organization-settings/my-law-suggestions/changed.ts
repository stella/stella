import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** The stored answer is not the one the caller acts on. */
export const lawSuggestionAnswerChanged = () =>
  new HandlerError({
    status: 409,
    code: API_VERSION_CONFLICT_ERROR_CODE,
    message: "Your law suggestions setting changed; reload and try again",
  });
