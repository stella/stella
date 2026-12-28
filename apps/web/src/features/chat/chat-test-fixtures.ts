import { EventType, uiMessagesToWire } from "@tanstack/ai";
import type { ModelMessage, StreamChunk, UIMessage } from "@tanstack/ai";

import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { PUBLIC_COUNTRY_UNAVAILABLE_CODE } from "@stll/api-contract/public-country-capability";

import type { ApprovalCeilingSource } from "@/features/chat/chat-runtime";

type MessagesSnapshotChunk = Extract<
  StreamChunk,
  { type: EventType.MESSAGES_SNAPSHOT }
>;

/** Native wire history uses the SDK serializer without interrupt-time splitting. */
export const buildWireSnapshot = (
  history: readonly (ModelMessage | UIMessage)[],
): MessagesSnapshotChunk => ({
  type: EventType.MESSAGES_SNAPSHOT,
  messages: uiMessagesToWire([...history], {
    includeSnapshotStructuredOutput: true,
  }),
});

/** An organization's permission ceiling the page has not read. */
export const UNREAD_APPROVAL_CEILING: ApprovalCeilingSource = {
  read: () => undefined,
  subscribe: () => () => undefined,
};

/** Bodies of a refusal that name a cause and are not what the API declares
 *  for it. */
export const UNREADABLE_REFUSALS = [
  {
    name: "a provider's diagnostic",
    body: {
      message: "Refused",
      providerDiagnostic: { code: "unregistered-code" },
    },
  },
  {
    name: "an unavailable country",
    body: { code: PUBLIC_COUNTRY_UNAVAILABLE_CODE, message: "Refused" },
  },
] as const;

/**
 * The API's refusal of the command `posted` carries, once it looked for the
 * command's receipt and holds none. A sign-in check, a rate limit or a proxy
 * refuses with a plain response, which does not name the command.
 */
export const commandRefusal = (
  posted: Pick<RequestInit, "headers"> | undefined,
  refusal: { code: string; message: string },
  status: number,
): Response =>
  Response.json(refusal, {
    headers: {
      [CHAT_RESPONSE_HEADER.commandNotAccepted]:
        new Headers(posted?.headers).get(CHAT_COMMAND_ID_HEADER) ?? "",
    },
    status,
  });
