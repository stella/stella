import type {
  ChatTransportErrorCode,
  ChatTransportErrorPayload,
} from "@stll/anonymize-chat";

import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { emitAnonymizationRefusalMetric } from "@/api/lib/observability/request-metrics";
import type {
  AnonymizationRefusalReason,
  AnonymizationRefusalSite,
} from "@/api/lib/observability/request-metrics";

type AnonymizationRefusalStatus = 422 | 500;
const BOUNDARY_REFUSAL_FAILURE_CODE =
  "boundary-refusal" satisfies ChatTurnFailureCode;

/**
 * A tool that only runs anonymized, called in a raw turn. The model reads it as
 * a failed call, so it is no code a chat turn answers the client with.
 */
export const TOOL_REQUIRES_ANONYMIZATION_CODE = "tool_requires_anonymization";

/**
 * A connector's tool whose name anonymizing would change. It fails the listing
 * a running turn reads, so it is no code a chat turn answers the client with.
 */
export const CONNECTOR_TOOL_NAME_REFUSAL_CODE = "connector_tool_name_refusal";

export type AnonymizationRefusalCode =
  | ChatTransportErrorCode
  | typeof CONNECTOR_TOOL_NAME_REFUSAL_CODE
  | typeof TOOL_REQUIRES_ANONYMIZATION_CODE;

type AnonymizationRefusalProps<
  TStatus extends AnonymizationRefusalStatus,
  TCode extends AnonymizationRefusalCode,
> = {
  cause?: unknown;
  code: TCode;
  message: string;
  status: TStatus;
};

export class AnonymizationRefusalError<
  TStatus extends AnonymizationRefusalStatus = AnonymizationRefusalStatus,
  TCode extends AnonymizationRefusalCode = ChatTransportErrorCode,
> extends HandlerError<TStatus> {
  declare code: TCode;
  readonly failureCode = BOUNDARY_REFUSAL_FAILURE_CODE;

  constructor({
    cause,
    code,
    message,
    status,
  }: AnonymizationRefusalProps<TStatus, TCode>) {
    super({
      ...(cause === undefined ? {} : { cause }),
      code,
      message,
      status,
    });
    this.code = code;
    this.name = "AnonymizationRefusalError";
  }
}

/**
 * The error a refused crossing of the anonymized boundary returns, counted as
 * it is built. Every such refusal in the API is built here (the guard in
 * `anonymization-refusal.test.ts` holds that), so a refusal cannot reach a
 * user, or a model as a failed tool call, without being measured.
 *
 * `code` names why, for a client to say so; whether the client offers to send
 * without anonymization follows from it (`CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND`).
 */
export const refuseAnonymizedCrossing = <
  TStatus extends AnonymizationRefusalStatus,
  const TCode extends AnonymizationRefusalCode,
>({
  cause,
  code,
  message,
  reason,
  site,
  status,
}: AnonymizationRefusalProps<TStatus, TCode> & {
  reason: AnonymizationRefusalReason;
  site: AnonymizationRefusalSite;
}): AnonymizationRefusalError<TStatus, TCode> => {
  emitAnonymizationRefusalMetric({ reason, site });
  return new AnonymizationRefusalError({ cause, code, message, status });
};

/**
 * What a chat turn refused at the boundary answers with: the refusal's own
 * code, so the client can say why, and its message.
 */
export const anonymizationRefusalPayload = (
  error: AnonymizationRefusalError,
): ChatTransportErrorPayload => ({
  code: error.code,
  message: error.message,
});
