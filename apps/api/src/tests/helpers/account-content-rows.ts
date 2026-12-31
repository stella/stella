import { panic } from "better-result";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import { sha256Hex } from "@stll/sha256/node";

import {
  aiMemories,
  chatSubagentRuns,
  chatThreads,
  desktopEditHandoffs,
  desktopEditSessions,
  fileChatThreads,
  folioCollabRooms,
  outboundActions,
  pdfSigningSessions,
  pendingUploads,
  skillBlindTests,
  unsavedDocumentCopies,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import type * as holdRules from "@/api/lib/workspaces/legal-holds/holds";
import type { AccountContentTable } from "@/api/lib/workspaces/legal-holds/holds";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { outboundActionInEveryState } from "@/api/tests/helpers/outbound-action-rows";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import type { DriverTransaction } from "@/api/tests/helpers/test-transaction";

const STILL_VALID = new Date("2099-01-01T00:00:00.000Z");
const WRITTEN = new Date("2026-12-27T08:00:00.000Z");
const SEALED = Buffer.from("sealed");

/** Where a row is written: whose, in which matter, and beside which chat. */
export type AccountContentPlace = {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  versionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  /** A chat of the organization a subagent run belongs to. */
  runThreadId: SafeId<"chatThread">;
};

export type AccountContentRow = {
  table: PgTable;
  id: PgColumn;
  /** The rule by which a hold retains the row, as `holds.ts` exports it. */
  held: keyof typeof holdRules;
  /** What the sweep holds while it deletes the row. */
  fencedBy: "chat" | "matter";
  /**
   * Whom the row policies let write it: the tables' owner, or the person in
   * their own scope only.
   */
  writtenBy: "owner" | "person";
  /** Writes one row of the person's that draws on the matter; its id. */
  write: (
    writer: DriverTransaction,
    place: AccountContentPlace,
  ) => Promise<string>;
};

export const writeAccountThread = async (
  writer: DriverTransaction,
  {
    organizationId,
    userId,
    workspaceId,
  }: Pick<AccountContentPlace, "organizationId" | "userId" | "workspaceId">,
) => {
  const id = createSafeId<"chatThread">();
  await writer.insert(chatThreads).values({
    id,
    organizationId,
    userId,
    title: "Lease",
    dataWorkspaceIds: [workspaceId],
  });
  return id;
};

/** A writer for the rows only the person may write, in their own scope. */
export const personsWriter = (
  database: GatedTestDb,
  {
    organizationId,
    userId,
    workspaceId,
  }: Pick<AccountContentPlace, "organizationId" | "userId" | "workspaceId">,
) =>
  createScopedDb(
    markRlsDatabase(database),
    [workspaceId],
    organizationId,
    userId,
  );

/** One row of each kind of a person's content a legal hold can retain. */
export const ACCOUNT_CONTENT_ROWS = {
  pdf_signing_sessions: {
    table: pdfSigningSessions,
    id: pdfSigningSessions.id,
    held: "pdfSigningSessionHeld",
    fencedBy: "matter",
    writtenBy: "person",
    write: async (
      writer,
      { entityId, propertyId, userId, versionId, workspaceId },
    ) => {
      const id = createSafeId<"pdfSigningSession">();
      await writer.insert(pdfSigningSessions).values({
        id,
        workspaceId,
        entityId,
        propertyId,
        createdBy: userId,
        baseVersionId: versionId,
        handoffTokenHash: Bun.randomUUIDv7(),
        handoffExpiresAt: STILL_VALID,
        tokenExpiresAt: STILL_VALID,
      });
      return id;
    },
  },
  chat_subagent_runs: {
    table: chatSubagentRuns,
    id: chatSubagentRuns.id,
    held: "chatSubagentRunHeld",
    fencedBy: "chat",
    writtenBy: "owner",
    write: async (
      writer,
      { organizationId, runThreadId, userId, workspaceId },
    ) => {
      const id = createSafeId<"chatSubagentRun">();
      await writer.insert(chatSubagentRuns).values({
        id,
        organizationId,
        userId,
        threadId: runThreadId,
        documentScope: "all",
        effort: "standard",
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        readWorkspaceIds: [workspaceId],
        status: "completed",
        transcript: [],
      });
      return id;
    },
  },
  chat_threads: {
    table: chatThreads,
    id: chatThreads.id,
    held: "chatThreadHeld",
    fencedBy: "chat",
    writtenBy: "owner",
    write: writeAccountThread,
  },
  ai_memories: {
    table: aiMemories,
    id: aiMemories.id,
    held: "aiMemoryHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (writer, { organizationId, userId, workspaceId }) => {
      const id = createSafeId<"aiMemory">();
      await writer.insert(aiMemories).values({
        id,
        organizationId,
        userId,
        createdBy: userId,
        scope: "user",
        kind: "instruction",
        content: "Cite the lease",
        source: "user",
        dedupKey: sha256Hex(id),
        sourceDataWorkspaceIds: [workspaceId],
      });
      return id;
    },
  },
  skill_blind_tests: {
    table: skillBlindTests,
    id: skillBlindTests.id,
    held: "skillBlindTestHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (writer, { organizationId, userId, workspaceId }) => {
      const id = createSafeId<"skillBlindTest">();
      await writer.insert(skillBlindTests).values({
        id,
        organizationId,
        workspaceId,
        userId,
        skillContentHash: "0".repeat(64),
        status: "completed",
        ...skillBlindTestStateFields("completed"),
        documentCount: 1,
        promptVersion: 1,
        confirmedUnits: 1,
        packetCiphertext: SEALED,
        packetIv: SEALED,
        outcomeCiphertext: SEALED,
        outcomeIv: SEALED,
        expiresAt: STILL_VALID,
      });
      return id;
    },
  },
  pending_uploads: {
    table: pendingUploads,
    id: pendingUploads.id,
    held: "pendingUploadHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (
      writer,
      { entityId, organizationId, userId, workspaceId },
    ) => {
      const id = createSafeId<"pendingUpload">();
      await writer.insert(pendingUploads).values({
        id,
        organizationId,
        workspaceId,
        userId,
        declaredName: "Lease",
        declaredMime: "application/pdf",
        declaredSize: 10,
        declaredSha256: "a".repeat(64),
        expiresAt: STILL_VALID,
        purpose: "entity_version",
        purposeData: {
          type: "entity_version",
          entityId,
          reservedFileId: Bun.randomUUIDv7(),
        },
        status: "scanning",
      });
      return id;
    },
  },
  desktop_edit_sessions: {
    table: desktopEditSessions,
    id: desktopEditSessions.id,
    held: "desktopEditSessionHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (
      writer,
      { entityId, propertyId, userId, versionId, workspaceId },
    ) => {
      const id = createSafeId<"desktopEditSession">();
      await writer.insert(desktopEditSessions).values({
        id,
        workspaceId,
        entityId,
        propertyId,
        createdBy: userId,
        baseVersionId: versionId,
        fileName: "Lease",
        fileType: "docx",
        checkpointFileId: createSafeId<"userFile">(),
        checkpointUpdatedAt: WRITTEN,
        sessionTokenHash: Bun.randomUUIDv7(),
        tokenExpiresAt: WRITTEN,
        status: "expired",
      });
      return id;
    },
  },
  unsaved_document_copies: {
    table: unsavedDocumentCopies,
    id: unsavedDocumentCopies.id,
    held: "unsavedCopyHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (writer, { entityId, propertyId, userId, workspaceId }) => {
      const id = createSafeId<"unsavedDocumentCopy">();
      await writer.insert(unsavedDocumentCopies).values({
        id,
        workspaceId,
        entityId,
        sessionId: createSafeId<"desktopEditSession">(),
        propertyId,
        createdBy: userId,
        fileName: "Lease",
        revision: 1,
        format: "docx",
        fileId: createSafeId<"userFile">(),
        sizeBytes: 1,
        sha256Hex: "a".repeat(64),
      });
      return id;
    },
  },
  desktop_edit_handoffs: {
    table: desktopEditHandoffs,
    id: desktopEditHandoffs.id,
    held: "desktopEditHandoffHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (writer, { entityId, propertyId, userId, workspaceId }) => {
      const id = createSafeId<"desktopEditHandoff">();
      await writer.insert(desktopEditHandoffs).values({
        id,
        workspaceId,
        entityId,
        propertyId,
        createdBy: userId,
        tokenHash: Bun.randomUUIDv7(),
        apiBaseUrl: "https://example.test",
        expiresAt: STILL_VALID,
      });
      return id;
    },
  },
  user_files: {
    table: userFiles,
    id: userFiles.id,
    held: "userFileHeld",
    fencedBy: "chat",
    writtenBy: "owner",
    write: async (writer, place) => {
      const id = createSafeId<"userFile">();
      await writer.insert(userFiles).values({
        id,
        userId: place.userId,
        fileName: "Lease.pdf",
        mimeType: "application/pdf",
        sizeBytes: 10,
        sha256Hex: "a".repeat(64),
        s3Key: createUserFileKey({
          organizationId: place.organizationId,
          fileId: id,
          mimeType: "application/pdf",
        }),
        threadId: await writeAccountThread(writer, place),
      });
      return id;
    },
  },
  file_chat_threads: {
    table: fileChatThreads,
    id: fileChatThreads.id,
    held: "fileChatThreadHeld",
    fencedBy: "chat",
    writtenBy: "owner",
    write: async (writer, place) => {
      const id = createSafeId<"fileChatThread">();
      await writer.insert(fileChatThreads).values({
        id,
        organizationId: place.organizationId,
        workspaceId: place.workspaceId,
        userId: place.userId,
        entityId: place.entityId,
        fieldId: place.fieldId,
        chatThreadId: await writeAccountThread(writer, place),
      });
      return id;
    },
  },
  outbound_actions: {
    table: outboundActions,
    id: outboundActions.id,
    held: "outboundActionHeld",
    fencedBy: "chat",
    writtenBy: "owner",
    write: async (writer, place) => {
      const sent = outboundActionInEveryState({
        organizationId: place.organizationId,
        userId: place.userId,
        chatThreadId: await writeAccountThread(writer, place),
      }).find(({ status }) => status === "sent");
      if (sent === undefined) {
        return panic("An outbound action can be sent");
      }
      await writer.insert(outboundActions).values(sent);
      return sent.id;
    },
  },
  folio_collab_rooms: {
    table: folioCollabRooms,
    id: folioCollabRooms.id,
    held: "folioCollabRoomHeld",
    fencedBy: "matter",
    writtenBy: "owner",
    write: async (
      writer,
      { entityId, propertyId, userId, versionId, workspaceId },
    ) => {
      const id = createSafeId<"folioCollabRoom">();
      await writer.insert(folioCollabRooms).values({
        id,
        workspaceId,
        entityId,
        propertyId,
        baseVersionId: versionId,
        sourceVersionId: versionId,
        fileName: "Lease",
        docxCheckpointFileId: createSafeId<"userFile">(),
        generation: 4,
        seedState: "claimed",
        seedClaimedAt: WRITTEN,
        seedClaimedBy: userId,
        yjsSnapshotFileId: createSafeId<"userFile">(),
        yjsSnapshotRevision: 1,
        yjsSnapshotSizeBytes: 10,
        yjsSnapshotUpdatedAt: WRITTEN,
      });
      return id;
    },
  },
} as const satisfies Record<AccountContentTable, AccountContentRow>;
