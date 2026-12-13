/**
 * Wire codes for chat transport refusals where anonymization is the member's
 * way on: `third_party_boundary_refusal` for content stella cannot anonymize,
 * `local_run_anonymized_refusal` for a turn on the member's computer, whose
 * agent reads their matters as they are and so never runs anonymized.
 */
export const CHAT_TRANSPORT_ERROR_CODE = {
  thirdPartyBoundaryRefusal: "third_party_boundary_refusal",
  localRunAnonymizedRefusal: "local_run_anonymized_refusal",
} as const;

const CHAT_TRANSPORT_ERROR_CODE_VALUES = [
  CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
  CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal,
] as const;

type ChatTransportErrorCodeValue =
  (typeof CHAT_TRANSPORT_ERROR_CODE)[keyof typeof CHAT_TRANSPORT_ERROR_CODE];
type MissingChatTransportErrorCode = Exclude<
  ChatTransportErrorCodeValue,
  (typeof CHAT_TRANSPORT_ERROR_CODE_VALUES)[number]
>;

true satisfies MissingChatTransportErrorCode extends never ? true : never;

export const CHAT_TRANSPORT_ERROR_CODES = CHAT_TRANSPORT_ERROR_CODE_VALUES;
export type ChatTransportErrorCode = ChatTransportErrorCodeValue;
