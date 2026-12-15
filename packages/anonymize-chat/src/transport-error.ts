/**
 * Wire codes for chat turns refused at the anonymized boundary, each naming
 * why: `third_party_boundary_refusal` for content stella cannot anonymize,
 * `anonymized_tool_media_refusal` for an image or file a tool returned earlier
 * in the chat, `local_run_anonymized_refusal` for a turn on the member's
 * computer, whose agent reads their matters as they are and so never runs
 * anonymized, and `anonymization_failed` for an anonymizer that did not finish.
 */
export const CHAT_TRANSPORT_ERROR_CODE = {
  thirdPartyBoundaryRefusal: "third_party_boundary_refusal",
  anonymizedToolMediaRefusal: "anonymized_tool_media_refusal",
  localRunAnonymizedRefusal: "local_run_anonymized_refusal",
  anonymizationFailed: "anonymization_failed",
} as const;

const CHAT_TRANSPORT_ERROR_CODE_VALUES = [
  CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
  CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
  CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal,
  CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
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

/**
 * Whether a client offers to send the refused message without anonymization.
 * Never after a failed anonymization: the member asked for an anonymized send,
 * and the same send can succeed on another try.
 */
export const CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND = {
  [CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed]: false,
} as const satisfies Record<ChatTransportErrorCode, boolean>;
