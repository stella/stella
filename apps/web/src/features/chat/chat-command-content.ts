import { panic } from "better-result";

import type { ChatSendRequest } from "@stll/api-contract";
import { answeredChatCalls } from "@stll/api-contract/chat-command-ledger";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { createSubmitFingerprint } from "@/lib/idempotency/idempotent-submit-fingerprint";

import type { ChatCommand } from "./chat-fetch";

const fingerprint = createSubmitFingerprint(() =>
  panic("A chat request carries its files as data"),
);

/**
 * A request without what every try of the same renews by itself: the run it is
 * posted in, with the interrupts that run resolves, whether the page has seen
 * the chat stored by then, and what the browser's extension reports. Anything
 * else a request carries, now or later, tells two commands apart.
 */
const saidByRequest = ({
  browserExtension: _browserExtension,
  expectedThread: _expectedThread,
  message: _message,
  parentRunId: _parentRunId,
  resume: _resume,
  runId: _runId,
  ...said
}: ChatSendRequest) => said;

/**
 * What a message says: its parts and its metadata, but neither its id nor its
 * time, or the answers the continued message holds. The answers are read from
 * the message, because another try may carry no list of the interrupts it
 * resolves.
 */
const saidByMessage = (message: PersistedChatMessage) =>
  message.role === "assistant"
    ? {
        id: message.id,
        answers: message.parts.flatMap((part) => {
          if (part.type !== "tool-call") {
            return [];
          }
          const output: unknown = part.output;
          const approved =
            "approval" in part ? part.approval.approved : undefined;
          return [{ approved, id: part.id, output }];
        }),
      }
    : { metadata: message.metadata, parts: message.parts };

/** The member's command that `request` posts with `message`. */
export const chatCommandOf = (
  message: PersistedChatMessage,
  request: ChatSendRequest,
): ChatCommand => ({
  content: fingerprint([saidByRequest(request), saidByMessage(message)]),
  showsAs:
    message.role === "assistant" ? answeredChatCalls(message) : [message.id],
});
