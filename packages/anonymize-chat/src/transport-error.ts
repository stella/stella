/**
 * Wire codes for chat turns refused at the anonymized boundary, each naming
 * why: `third_party_boundary_refusal` for an attachment of the sent message
 * that stella cannot anonymize, `earlier_attachment_refusal` for one an earlier
 * message of the chat already holds, `anonymized_tool_media_refusal` for an
 * image or file the chat already holds from a tool,
 * `connector_tool_name_refusal` for a connector's tool whose name anonymizing
 * would change, `agent_run_anonymized_refusal` for a turn in the
 * agent sandbox and `local_run_anonymized_refusal` for one on the member's
 * computer, whose agents read their matters as they are and so never run
 * anonymized, `anonymization_failed` for an anonymizer that did not finish, and
 * `anonymization_limit_reached` for a chat that holds as many values as it can
 * keep anonymous.
 */
export const CHAT_TRANSPORT_ERROR_CODE = {
  thirdPartyBoundaryRefusal: "third_party_boundary_refusal",
  earlierAttachmentRefusal: "earlier_attachment_refusal",
  connectorToolNameRefusal: "connector_tool_name_refusal",
  anonymizedToolMediaRefusal: "anonymized_tool_media_refusal",
  agentRunAnonymizedRefusal: "agent_run_anonymized_refusal",
  localRunAnonymizedRefusal: "local_run_anonymized_refusal",
  anonymizationFailed: "anonymization_failed",
  anonymizationLimitReached: "anonymization_limit_reached",
} as const;

const CHAT_TRANSPORT_ERROR_CODE_VALUES = [
  CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal,
  CHAT_TRANSPORT_ERROR_CODE.earlierAttachmentRefusal,
  CHAT_TRANSPORT_ERROR_CODE.connectorToolNameRefusal,
  CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal,
  CHAT_TRANSPORT_ERROR_CODE.agentRunAnonymizedRefusal,
  CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal,
  CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
  CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached,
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
 * Never after a failed anonymization, where the member asked for an anonymized
 * send and the same send can succeed on another try, nor at the limit, where
 * the whole chat would go out as it is written.
 */
export const CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND = {
  [CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.earlierAttachmentRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.connectorToolNameRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.agentRunAnonymizedRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal]: true,
  [CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed]: false,
  [CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached]: false,
} as const satisfies Record<ChatTransportErrorCode, boolean>;
