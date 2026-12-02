import * as v from "valibot";

import {
  InfoSoudAPIError,
  InfoSoudParseError,
  InfoSoudPragueCourtResolutionError,
  InfoSoudRequestError,
} from "@stll/infosoud";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { infoSoudFileNumberSchema } from "@/api/lib/infosoud/client";

export { getInfoSoudClient } from "@/api/lib/infosoud/client";

export const infosoudLookupBodySchema = v.strictObject({
  courtCode: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(16)),
  spisZn: infoSoudFileNumberSchema,
});

export const toInfoSoudLookupError = (error: unknown): HandlerError => {
  if (error instanceof InfoSoudParseError) {
    return new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "InfoSoud returned an invalid response",
      cause: error,
    });
  }

  if (error instanceof InfoSoudAPIError && error.status === 400) {
    return new HandlerError({
      status: 404,
      message: "InfoSoud case not found",
      cause: error,
    });
  }

  if (error instanceof InfoSoudAPIError) {
    return new HandlerError({
      status: 502,
      code: error.status >= 500 ? "upstream_unavailable" : "internal_error",
      message: "InfoSoud returned an error",
      cause: error,
    });
  }

  if (error instanceof InfoSoudPragueCourtResolutionError) {
    return new HandlerError({
      status: 404,
      message: "InfoSoud case not found",
      cause: error,
    });
  }

  if (error instanceof InfoSoudRequestError) {
    return new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "InfoSoud request failed",
      cause: error,
    });
  }

  return new HandlerError({
    status: 500,
    message: "InfoSoud lookup failed",
    cause: error,
  });
};
