import type { Result } from "better-result";

import {
  type ChatWaitingCallInput,
  chatWaitingCallInputSchema,
} from "@stll/api-contract/chat-waiting-call-input";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { type ApiError, requestApi } from "@/state/api-request";

/** What a call to a connected service will send once it is allowed. */
export const readWaitingCallInput = async ({
  fetch,
  source,
  threadId,
  toolCallId,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly toolCallId: string;
}): Promise<Result<ChatWaitingCallInput, ApiError>> =>
  await requestApi({
    fetch,
    path: `/v1/chat/threads/${encodeURIComponent(threadId)}/waiting-calls/${encodeURIComponent(toolCallId)}/input`,
    schema: chatWaitingCallInputSchema,
    source,
  });
