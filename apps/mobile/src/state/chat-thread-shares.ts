import { Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_MESSAGE_REWRITE_KINDS,
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLES,
  CHAT_THREAD_SHARE_TARGETS,
  CHAT_THREAD_SHARING,
  type ChatMessageRewriteMark,
  type ChatThreadAccess,
  type ChatThreadAuthorship,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** A person a shared thread names: a member with their face, or one who left. */
const chatThreadPersonSchema = v.variant("type", [
  v.object({
    type: v.literal("member"),
    id: v.string(),
    name: v.string(),
    image: v.nullable(v.string()),
  }),
  v.object({ type: v.literal("former_member"), id: v.string() }),
]) satisfies v.GenericSchema<unknown, ChatThreadPerson>;

/** How the reader reaches a thread: as its owner, or through a share of it. */
export const chatThreadAccessSchema = v.variant("type", [
  v.object({
    type: v.literal(CHAT_THREAD_ACCESS_TYPE.owner),
    sharing: v.picklist(Object.values(CHAT_THREAD_SHARING)),
  }),
  v.object({
    type: v.literal(CHAT_THREAD_ACCESS_TYPE.participant),
    role: v.picklist(CHAT_THREAD_PARTICIPANT_ROLES),
    owner: chatThreadPersonSchema,
    via: v.picklist(CHAT_THREAD_SHARE_TARGETS),
  }),
]) satisfies v.GenericSchema<unknown, ChatThreadAccess>;

/** Who last rewrote a message of a shared thread (edited or regenerated it), and when. */
const chatMessageRewriteMarkSchema = v.object({
  rewriteId: v.string(),
  kind: v.picklist(CHAT_MESSAGE_REWRITE_KINDS),
  editor: v.nullable(chatThreadPersonSchema),
  editedAt: v.string(),
}) satisfies v.GenericSchema<unknown, ChatMessageRewriteMark>;

/** Who wrote a page of a thread: no one in a private one. */
export const chatThreadAuthorshipSchema = v.variant("type", [
  v.object({ type: v.literal("private") }),
  v.object({
    type: v.literal("shared"),
    owner: chatThreadPersonSchema,
    authors: v.array(
      v.object({
        messageId: v.string(),
        author: chatThreadPersonSchema,
        rewrite: v.nullable(chatMessageRewriteMarkSchema),
      }),
    ),
  }),
]) satisfies v.GenericSchema<unknown, ChatThreadAuthorship>;

/** A thread of the reader's own, shared with no one: how a new chat starts. */
export const OWN_PRIVATE_ACCESS: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.owner,
  sharing: CHAT_THREAD_SHARING.private,
};

const threadPath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}`;

const scopeQuery = (matterId: string | undefined) =>
  matterId === undefined ? "" : `?workspaceId=${encodeURIComponent(matterId)}`;

/**
 * Copies a chat, whole, into a private chat of the reader's own in the same
 * matter, under `newThreadId`, the id the phone picked: a retry after a lost
 * answer names the same id, so the server returns the copy it made instead
 * of a second.
 */
export const continueInOwnChat = async ({
  fetch,
  matterId,
  newThreadId,
  source,
  threadId,
}: {
  readonly fetch: Fetch;
  readonly matterId: string | undefined;
  readonly newThreadId: string;
  readonly source: AccessTokenSource;
  readonly threadId: string;
}): Promise<
  Result<{ readonly threadId: string; readonly title: string }, ApiError>
> =>
  await Result.gen(async function* () {
    const copy = yield* Result.await(
      requestApi({
        body: { newThreadId },
        fetch,
        method: "POST",
        path: `${threadPath(threadId)}/fork${scopeQuery(matterId)}`,
        schema: v.object({
          threadId: v.pipe(v.string(), v.minLength(1)),
          title: v.string(),
        }),
        source,
      }),
    );
    return Result.ok({ threadId: copy.threadId, title: copy.title });
  });
