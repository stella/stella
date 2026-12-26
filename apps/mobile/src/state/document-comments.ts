import type { Result } from "better-result";
import * as v from "valibot";

import type { NamedPerson } from "@stll/api-contract/document-comment";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

const keptSchema = v.object({ kept: v.boolean() });

type SendCommentMentionsOptions = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly workspaceId: string;
  /** The edit the comment was written in. */
  readonly sessionId: string;
  readonly commentId: number;
  readonly mentions: readonly NamedPerson[];
};

/**
 * Sends whom a comment written in an open document names. The server tells
 * them once a saved version holds the comment.
 */
export const sendCommentMentions = async ({
  commentId,
  fetch,
  mentions,
  sessionId,
  source,
  workspaceId,
}: SendCommentMentionsOptions): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: { commentId, holder: { type: "session", sessionId }, mentions },
    fetch,
    method: "POST",
    path: `/v1/entities/${encodeURIComponent(workspaceId)}/comment-mentions`,
    schema: keptSchema,
    source,
  });
