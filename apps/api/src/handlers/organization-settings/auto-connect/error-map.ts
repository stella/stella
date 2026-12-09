import { panic } from "better-result";

import { AUTO_CONNECT_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/auto-connect";

import type { AutoConnectIssuerError } from "@/api/lib/db/trusted-issuers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const mapAutoConnectIssuerError = (
  error: AutoConnectIssuerError,
): HandlerError => {
  switch (error.reason) {
    case AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerInUse:
    case AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerLimitReached:
      return new HandlerError({
        status: 409,
        code: error.reason,
        message: error.message,
      });
    case AUTO_CONNECT_SETTINGS_REFUSAL_CODE.issuerNotFound:
      return new HandlerError({
        status: 404,
        code: error.reason,
        message: error.message,
      });
    default:
      error.reason satisfies never;
      return panic("Unhandled auto-connect issuer error reason");
  }
};
