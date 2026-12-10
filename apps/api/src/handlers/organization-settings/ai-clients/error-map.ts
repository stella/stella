import { panic } from "better-result";

import { AI_CLIENT_SETTINGS_REFUSAL_CODE } from "@stll/api-contract/ai-client-access";

import type { AiClientPolicyError } from "@/api/lib/db/ai-client-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const mapAiClientPolicyError = (
  error: AiClientPolicyError,
): HandlerError => {
  switch (error.reason) {
    case AI_CLIENT_SETTINGS_REFUSAL_CODE.actorNotPermitted:
      return new HandlerError({
        status: 403,
        code: error.reason,
        message: error.message,
      });
    case AI_CLIENT_SETTINGS_REFUSAL_CODE.memberNotFound:
      return new HandlerError({
        status: 404,
        code: error.reason,
        message: error.message,
      });
    default:
      error.reason satisfies never;
      return panic("Unhandled AI assistant policy error reason");
  }
};
