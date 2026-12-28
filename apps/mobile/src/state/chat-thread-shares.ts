import { panic, Result } from "better-result";
import * as v from "valibot";

import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import {
  CHAT_MESSAGE_REWRITE_KINDS,
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_PARTICIPANT_ROLES,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGETS,
  CHAT_THREAD_SHARING,
  type ChatMessageEditMark,
  type ChatMessageRewriteMark,
  type ChatThreadAccess,
  type ChatThreadAuthorship,
  type ChatThreadParticipantRole,
  type ChatThreadPerson,
  type ChatThreadShareRefusalCode,
} from "@stll/api-contract/chat-thread-shares";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import type { MemberCandidate } from "@/state/matters";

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

/** Who last changed the text of a message of a shared thread, and when. */
const chatMessageEditMarkSchema = v.object({
  rewriteId: v.string(),
  editor: v.nullable(chatThreadPersonSchema),
  editedAt: v.string(),
}) satisfies v.GenericSchema<unknown, ChatMessageEditMark>;

/** Who wrote a page of a thread: no one named where its owner alone did. */
export const chatThreadAuthorshipSchema = v.variant("type", [
  v.object({ type: v.literal("owner") }),
  v.object({
    type: v.literal("members"),
    owner: chatThreadPersonSchema,
    authors: v.array(
      v.object({
        messageId: v.string(),
        author: chatThreadPersonSchema,
        edit: v.nullable(chatMessageEditMarkSchema),
        rewrite: v.nullable(chatMessageRewriteMarkSchema),
      }),
    ),
  }),
]) satisfies v.GenericSchema<unknown, ChatThreadAuthorship>;

/**
 * Everyone a chat's pages have named so far: its owner and the author of each
 * message its pages named, kept across reads, a later read winning.
 */
export const namedPeople = (
  known: ReadonlyMap<string, ChatThreadPerson>,
  authorship: ChatThreadAuthorship,
): ReadonlyMap<string, ChatThreadPerson> => {
  if (authorship.type === "owner") {
    return known;
  }
  const people = new Map(known);
  for (const person of [
    authorship.owner,
    ...authorship.authors.map(({ author }) => author),
  ]) {
    people.set(person.id, person);
  }
  return people;
};

/**
 * Who a user id is in a shared chat: a member as the organization lists
 * them, else as the chat's pages named them, else, once the organization's
 * list is read and does not hold them, someone who left. Unknown while
 * neither says, as for a co-worker who has not written yet when the
 * organization's list cannot be read.
 */
export const chatThreadPersonOf = ({
  members,
  named,
  userId,
}: {
  /** The organization's members; null when unreadable, undefined unread. */
  readonly members: readonly MemberCandidate[] | null | undefined;
  readonly named: ReadonlyMap<string, ChatThreadPerson>;
  readonly userId: string;
}): ChatThreadPerson | undefined => {
  const person = named.get(userId);
  // A page read after the list may say they left since.
  if (person?.type === "former_member") {
    return person;
  }
  const member = members?.find((candidate) => candidate.userId === userId);
  if (member !== undefined) {
    return {
      type: "member",
      id: member.userId,
      name: member.name,
      image: member.image ?? null,
    };
  }
  if (person !== undefined) {
    return person;
  }
  return Array.isArray(members)
    ? { type: "former_member", id: userId }
    : undefined;
};

/** A thread of the reader's own, shared with no one: how a new chat starts. */
export const OWN_PRIVATE_ACCESS: ChatThreadAccess = {
  type: CHAT_THREAD_ACCESS_TYPE.owner,
  sharing: CHAT_THREAD_SHARING.private,
};

const threadPath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}` as const;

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

const shareRoleSchema = v.picklist(CHAT_THREAD_PARTICIPANT_ROLES);

const threadSharesSchema = v.object({
  requiredMatters: v.optional(
    v.object({
      visible: v.array(
        v.object({
          id: v.string(),
          name: v.string(),
          color: v.nullable(v.string()),
        }),
      ),
      unavailableCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  ),
  participants: v.array(
    v.object({
      userId: v.pipe(v.string(), v.minLength(1)),
      name: v.string(),
      email: v.string(),
      role: shareRoleSchema,
    }),
  ),
  matterShare: v.nullable(
    v.object({ workspaceId: v.string(), role: shareRoleSchema }),
  ),
});

/** Who the owner shared a thread with: named colleagues, and its matter. */
export type ChatThreadShares = v.InferOutput<typeof threadSharesSchema>;

/**
 * Whether the thread is still seen by its owner alone. The first share of
 * such a thread asks once, since everything said in it so far becomes
 * readable to the people added.
 */
export const isPrivateThread = (shares: ChatThreadShares): boolean =>
  shares.participants.length === 0 && shares.matterShare === null;

type ThreadRequest = {
  readonly fetch: Fetch;
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/** The owner's view of who can read their thread. */
export const readChatThreadShares = async ({
  fetch,
  matterId,
  source,
  threadId,
}: ThreadRequest): Promise<Result<ChatThreadShares, ApiError>> =>
  await requestApi({
    fetch,
    path: `${threadPath(threadId)}/shares${scopeQuery(matterId)}`,
    schema: threadSharesSchema,
    source,
  });

/**
 * One change the owner makes to who can read their thread, or a reader
 * leaving a thread shared with them by name.
 */
export type ChatThreadShareChange =
  | {
      readonly type: "addMember";
      readonly userId: string;
      readonly role: ChatThreadParticipantRole;
    }
  | {
      readonly type: "changeMemberRole";
      readonly userId: string;
      readonly role: ChatThreadParticipantRole;
    }
  | { readonly type: "removeMember"; readonly userId: string }
  | {
      readonly type: "shareWithMatter";
      readonly role: ChatThreadParticipantRole;
    }
  | { readonly type: "stopSharingWithMatter" }
  | { readonly type: "leave" };

/** The request one change makes, under the thread's path. */
const shareChangeRequest = (
  change: ChatThreadShareChange,
): {
  readonly body: unknown;
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
  readonly path: `/shares${string}`;
} => {
  switch (change.type) {
    case "addMember":
      return {
        body: { userId: change.userId, role: change.role },
        method: "POST",
        path: "/shares",
      };
    case "changeMemberRole":
      return {
        body: { role: change.role },
        method: "PATCH",
        path: `/shares/members/${encodeURIComponent(change.userId)}`,
      };
    case "removeMember":
      return {
        body: undefined,
        method: "DELETE",
        path: `/shares/members/${encodeURIComponent(change.userId)}`,
      };
    case "shareWithMatter":
      return {
        body: { role: change.role },
        method: "PUT",
        path: "/shares/matter",
      };
    case "stopSharingWithMatter":
      return { body: undefined, method: "DELETE", path: "/shares/matter" };
    case "leave":
      return { body: undefined, method: "DELETE", path: "/shares/me" };
    default:
      change satisfies never;
      return panic("Unhandled chat thread share change");
  }
};

/** Makes one change to who can read a thread. */
export const changeChatThreadShares = async ({
  change,
  fetch,
  matterId,
  source,
  threadId,
}: ThreadRequest & {
  readonly change: ChatThreadShareChange;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    const { body, method, path } = shareChangeRequest(change);
    yield* Result.await(
      requestApi({
        body,
        fetch,
        method,
        path: `${threadPath(threadId)}${path}${scopeQuery(matterId)}` as const,
        // Only whether it took matters; the sheet reads the shares again.
        schema: v.unknown(),
        source,
      }),
    );
    return Result.ok(undefined);
  });

const namedMattersSchema = v.object({
  matters: v.array(v.object({ name: v.string() })),
});

/**
 * The refusals particular to a shared chat: a share change the server did
 * not take, or a message a co-worker or viewer could not send.
 */
export type SharedChatRefusalCode =
  ChatThreadShareRefusalCode | typeof CHAT_QUEUE_ERROR_CODE.senderFull;

/** A shared chat's refusal, with the matters it names when it names any. */
export type SharedChatRefusal = {
  readonly type: "shared-chat";
  readonly code: SharedChatRefusalCode;
  readonly matters: readonly string[];
};

const SHARED_CHAT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...Object.values(CHAT_THREAD_SHARE_REFUSAL_CODE),
  CHAT_QUEUE_ERROR_CODE.senderFull,
]);

const isSharedChatRefusalCode = (code: string): code is SharedChatRefusalCode =>
  SHARED_CHAT_REFUSAL_CODES.has(code);

/** The shared chat's refusal an error is, or null for any other failure. */
export const sharedChatRefusalOf = (
  error: ApiError,
): SharedChatRefusal | null => {
  if (
    error._tag !== "ApiRequestError" ||
    error.code === undefined ||
    !isSharedChatRefusalCode(error.code)
  ) {
    return null;
  }
  const named = v.safeParse(namedMattersSchema, error.refusal);
  return {
    type: "shared-chat",
    code: error.code,
    matters: named.success ? named.output.matters.map(({ name }) => name) : [],
  };
};
