import { Result } from "better-result";

import { CHAT_SHOWN_CALL_INPUTS_FIELD } from "@stll/api-contract/announced-request-fields";
import {
  type ChatWaitingCallInput,
  chatWaitingCallInputSchema,
} from "@stll/api-contract/chat-waiting-call-input";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { type ApiError, requestApi } from "@/state/api-request";

/**
 * What a call to a connected service will send once it is allowed, and what a
 * standing approval of its tool would cover of the service. A server
 * that keeps nothing for a waiting call has no such answer and says so in its
 * capabilities: there the call sends what the conversation shows.
 */
export const readWaitingCallInput = async ({
  fetch,
  source,
  threadId,
  toolCallId,
  toolName,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly toolCallId: string;
  readonly toolName: string;
}): Promise<Result<ChatWaitingCallInput, ApiError>> => {
  const read = await requestApi({
    fetch,
    path: `/v1/chat/threads/${encodeURIComponent(threadId)}/waiting-calls/${encodeURIComponent(toolCallId)}/input?toolName=${encodeURIComponent(toolName)}`,
    schema: chatWaitingCallInputSchema,
    source,
  });
  if (
    Result.isOk(read) ||
    read.error._tag !== "ApiRequestError" ||
    read.error.status !== 404
  ) {
    return read;
  }
  await source.requestFields.read();
  return source.requestFields.lacks(CHAT_SHOWN_CALL_INPUTS_FIELD)
    ? Result.ok({ type: "none" })
    : read;
};
