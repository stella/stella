import type { ChatBackgroundAbsence } from "@stll/api-contract/chat-background-absence";

import {
  ActionUnavailableError,
  refusedByCloud,
} from "@/api/lib/errors/action-unavailable-error";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";

export const NOT_FOR_THIS_CHAT = {
  type: "not_for_this_chat",
} as const satisfies ChatBackgroundAbsence;

/** Why a background answer that was asked for is absent. */
export const absenceOf = (error: unknown): ChatBackgroundAbsence =>
  error instanceof ActionUnavailableError
    ? { type: "unavailable", code: error.code }
    : { type: "failed" };

/** The same for a member who may start no AI work at all. */
export const barredAbsence = (refusal: HandlerError): ChatBackgroundAbsence =>
  absenceOf(refusedByCloud({ type: "barred" }, refusal));
