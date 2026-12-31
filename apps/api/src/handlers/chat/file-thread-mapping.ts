import { panic } from "better-result";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { ReasoningEffort } from "@stll/ai-catalog";

import {
  chatMessages,
  chatThreads,
  entityVersions,
  fields,
  fileChatThreads,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { StoredChatRunTarget } from "@/api/lib/chat/run-target";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

export type FileThreadLookupInput = {
  entityId: SafeId<"entity">;
  /** The file on screen, of any version of the document. */
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/** The thread columns consumed by file-thread resolution paths. */
export type FileThreadMetadata = StoredChatRunTarget & {
  chatModel: string | null;
  chatReasoningEffort: ReasoningEffort | null;
  contextMatterIds: SafeId<"workspace">[];
  id: SafeId<"chatThread">;
  usedAnonymization: boolean;
  webSearchEnabled: boolean;
};

type FileThreadMapping = {
  id: SafeId<"fileChatThread">;
  mappedChatThreadId: SafeId<"chatThread">;
  thread: FileThreadMetadata | null;
};

const shownField = alias(fields, "shown_field");
const shownFieldVersion = alias(entityVersions, "shown_field_version");

/**
 * The stored files of the document column that `fieldId` belongs to, one for
 * each version: a new version stores its file under a new field.
 */
export const fileVersionFieldIds = (
  tx: Transaction,
  {
    entityId,
    fieldId,
    workspaceId,
  }: Pick<FileThreadLookupInput, "entityId" | "fieldId" | "workspaceId">,
) =>
  tx
    .select({ id: fields.id })
    .from(shownField)
    .innerJoin(
      shownFieldVersion,
      eq(shownFieldVersion.id, shownField.entityVersionId),
    )
    .innerJoin(
      entityVersions,
      eq(entityVersions.entityId, shownFieldVersion.entityId),
    )
    .innerJoin(
      fields,
      and(
        eq(fields.entityVersionId, entityVersions.id),
        eq(fields.propertyId, shownField.propertyId),
      ),
    )
    .where(
      and(
        eq(shownField.id, fieldId),
        eq(shownField.workspaceId, workspaceId),
        eq(shownFieldVersion.entityId, entityId),
        eq(fields.workspaceId, workspaceId),
      ),
    );

/** The document column the file on screen belongs to; the same one on every
 *  version. Absent for a file that is none of this document's. */
export const readFilePropertyId = async (
  tx: Transaction,
  {
    entityId,
    fieldId,
    workspaceId,
  }: Pick<FileThreadLookupInput, "entityId" | "fieldId" | "workspaceId">,
): Promise<SafeId<"property"> | null> => {
  const rows = await tx
    .select({ propertyId: fields.propertyId })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        eq(fields.id, fieldId),
        eq(fields.workspaceId, workspaceId),
        eq(entityVersions.entityId, entityId),
      ),
    )
    .limit(1);
  return rows.at(0)?.propertyId ?? null;
};

/**
 * Lets one first message at a time give a member's file its chat. The unique
 * index holds one link for each stored file only, so two first messages on two
 * versions would each start a chat. An advisory lock, not a row's: a member who
 * may only read has a chat too, and no save of the document waits for it.
 */
export const lockFileChatStart = async (
  tx: Transaction,
  input: Omit<FileThreadLookupInput, "organizationId">,
): Promise<void> => {
  const propertyId = await readFilePropertyId(tx, input);
  // Without the file there is no chat to start; the caller's own check says so.
  if (propertyId !== null) {
    await withAggregateLock({
      aggregate: "fileChatStart",
      id: { userId: input.userId, entityId: input.entityId, propertyId },
      tx,
    });
  }
};

/** Newest message first; a chat nobody has written in comes last. */
export const latestMessageFirst = sql`(SELECT max(${chatMessages.createdAt}) FROM ${chatMessages} WHERE ${chatMessages.threadId} = ${chatThreads.id}) DESC NULLS LAST`;

const openLinksOfFile = (tx: Transaction, input: FileThreadLookupInput) =>
  and(
    eq(fileChatThreads.entityId, input.entityId),
    inArray(fileChatThreads.fieldId, fileVersionFieldIds(tx, input)),
    eq(fileChatThreads.organizationId, input.organizationId),
    eq(fileChatThreads.userId, input.userId),
    eq(fileChatThreads.workspaceId, input.workspaceId),
    isNull(fileChatThreads.detachedAt),
  );

/**
 * A member's chat about a file, whichever version it began on. Of several, the
 * one with the latest message; one the member can no longer open only when
 * there is no other.
 */
const fileChatThreadMappingQuery = (
  tx: Transaction,
  input: FileThreadLookupInput,
) =>
  tx
    .select({
      id: fileChatThreads.id,
      mappedChatThreadId: fileChatThreads.chatThreadId,
      thread: {
        id: chatThreads.id,
        chatModel: chatThreads.chatModel,
        chatReasoningEffort: chatThreads.chatReasoningEffort,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        contextMatterIds: chatThreads.contextMatterIds,
        usedAnonymization: chatThreads.usedAnonymization,
        webSearchEnabled: chatThreads.webSearchEnabled,
      },
    })
    .from(fileChatThreads)
    .leftJoin(chatThreads, eq(fileChatThreads.chatThreadId, chatThreads.id))
    .where(openLinksOfFile(tx, input))
    .orderBy(
      sql`${chatThreads.id} IS NULL`,
      latestMessageFirst,
      desc(fileChatThreads.createdAt),
      desc(fileChatThreads.id),
    )
    .limit(1);

/** Row-locking variant for the materializing POST: the link it resolves stays
 *  as it is for the duration of its transaction. */
export const lockFileChatThreadMapping = async (
  tx: Transaction,
  input: FileThreadLookupInput,
): Promise<FileThreadMapping | undefined> =>
  (
    await fileChatThreadMappingQuery(tx, input).for("update", {
      of: fileChatThreads,
    })
  ).at(0);

/** Lock-free variant for the read-only GET: same shape, no row lock, so a
 *  document open never contends with a concurrent materialization. */
export const readFileChatThreadMapping = async (
  tx: Transaction,
  input: FileThreadLookupInput,
): Promise<FileThreadMapping | undefined> =>
  (await fileChatThreadMappingQuery(tx, input)).at(0);

/**
 * Sets aside every chat the file still opens with. For a file whose chats the
 * member can no longer open: the chats and their links stay, and the file can
 * be given a new one.
 */
export const detachFileChats = async (
  tx: Transaction,
  input: FileThreadLookupInput,
  recordAuditEvent: AuditRecorder,
): Promise<void> => {
  const detached = await tx
    .update(fileChatThreads)
    .set({ detachedAt: sql`now()` })
    .where(openLinksOfFile(tx, input))
    .returning({ chatThreadId: fileChatThreads.chatThreadId });
  if (detached.length === 0) {
    panic("A locked file chat link was not detached");
  }
  await recordAuditEvent(
    tx,
    detached.map(({ chatThreadId }) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: chatThreadId,
      workspaceId: input.workspaceId,
      metadata: {
        entityId: input.entityId,
        fieldId: input.fieldId,
        reason: "replace_inaccessible_file_chat_thread",
      },
    })),
  );
};
