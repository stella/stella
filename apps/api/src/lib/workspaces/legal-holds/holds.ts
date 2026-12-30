import { panic, Result } from "better-result";
import {
  and,
  eq,
  getColumns,
  inArray,
  isNull,
  notInArray,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnyPgColumn, PgColumn, PgTable } from "drizzle-orm/pg-core";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { isUuid } from "@stll/uuid-codec";

import { organization } from "@/api/db/auth-schema";
import {
  aiMemories,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  chatKeptQueuedMessages,
  chatQueuedMessages,
  chatSubagentRuns,
  chatThreadCompactions,
  chatThreads,
  desktopEditHandoffs,
  desktopEditSessions,
  documentProcessingRuns,
  docxSuggestions,
  entities,
  entityVersions,
  fields,
  fileChatThreads,
  folioCollabRooms,
  legalHolds,
  outboundActions,
  pdfSigningSessions,
  PENDING_UPLOAD_RECOVERABLE_STATUSES,
  pendingUploads,
  skillBlindTests,
  unsavedDocumentCopies,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockChatThreadWithLegalHoldFence,
  lockDepartingOrganizations,
  lockDepartingOrganizationWithHoldFence,
  lockLegalHoldOrganizations,
  lockOrganizationRowWithLegalHoldFence,
  readLockedLegalHolds,
} from "@/api/lib/db/aggregate-lock";
import { NEVER_SENT_OUTBOUND_ACTION_STATUSES } from "@/api/lib/email/outbound-action-delivery";
import { objectKeyOwner } from "@/api/lib/files/object-key-owner";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { typedPgArray } from "@/api/lib/search/sql";

import { LegalHoldActiveError, LegalHoldRecord } from "./errors";
import type { HoldSummary } from "./errors";

export type HoldTarget =
  | { type: "matter"; workspaceId: SafeId<"workspace"> }
  | { type: "matterDeletion"; workspaceId: SafeId<"workspace"> }
  | { type: "entity"; entityId: SafeId<"entity"> }
  | { type: "entities"; entityIds: readonly SafeId<"entity">[] }
  | { type: "entityVersion"; entityVersionId: SafeId<"entityVersion"> }
  | {
      type: "file";
      fileId: string;
      workspaceId?: SafeId<"workspace">;
      objectKey?: string;
    }
  | { type: "files"; objectKeys: readonly string[] }
  | { type: "contactIds"; ids: readonly SafeId<"contact">[] }
  | { type: "thread"; threadId: SafeId<"chatThread"> }
  | { type: "memory"; memoryId: SafeId<"aiMemory"> }
  | { type: "account"; userId: SafeId<"user"> }
  | { type: "organization" };

type FenceMode = "share" | "update";

/**
 * What one transaction already holds: the organization fences it took and the
 * hold targets it proved clear under them. Both last until the transaction
 * ends (the fences are transaction-scoped advisory locks), so a second take
 * of a fence the transaction holds, or a second check of a target it proved
 * clear, is answered here without a statement.
 */
type TransactionHoldState = {
  fences: Map<string, FenceMode>;
  clear: Set<string>;
  /** Organizations this transaction read without any active hold. */
  clearOrganizations: Set<string>;
};
const transactionHoldStates = new WeakMap<Transaction, TransactionHoldState>();

const holdStateOf = (tx: Transaction): TransactionHoldState => {
  const existing = transactionHoldStates.get(tx);
  if (existing !== undefined) {
    return existing;
  }
  const created: TransactionHoldState = {
    fences: new Map(),
    clear: new Set(),
    clearOrganizations: new Set(),
  };
  transactionHoldStates.set(tx, created);
  return created;
};

const holdsFence = (held: FenceMode | undefined, mode: FenceMode) =>
  held === "update" || (held === "share" && mode === "share");

// An empty active-hold set cannot be locked with FOR SHARE. The organization
// row is the placement fence, including the first hold. Lock order is the
// organization fence, then hold rows, then resource rows. One statement takes
// every fence the transaction does not hold yet, in organization ID order.
const fenceOrganizations = async ({
  tx,
  organizationIds,
  mode,
}: {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
  mode: FenceMode;
}) => {
  const state = holdStateOf(tx);
  const missing = [...new Set(organizationIds)].filter(
    (id) => !holdsFence(state.fences.get(id), mode),
  );
  if (missing.length === 0) {
    return;
  }
  await lockLegalHoldOrganizations({
    tx,
    predicate: inArray(organization.id, missing),
    mode,
  });
  for (const id of missing) {
    state.fences.set(id, mode);
  }
};

export const lockLegalHoldOrganization = async ({
  tx,
  organizationId,
  mode = "update",
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  mode?: FenceMode;
}) => {
  await fenceOrganizations({ tx, organizationIds: [organizationId], mode });
};

/**
 * Share the fences of every organization a sweep deletes records of. The
 * sweep takes them before its first row lock and deletes in a later
 * statement, which then sees every hold placed before its fence; a placement
 * after it waits for the sweep to commit.
 */
export const shareLegalHoldFences = async ({
  tx,
  organizationIds,
}: {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
}) => {
  await fenceOrganizations({ tx, organizationIds, mode: "share" });
};

/**
 * Open a member's removal: the organization's row, then its shared fence, in
 * one statement and in the order work on a whole organization takes them.
 * "busy" when the organization is gone.
 */
export const shareDepartingOrganizationFence = async ({
  tx,
  organizationId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
}): Promise<"busy" | "locked"> => {
  const outcome = await lockDepartingOrganizationWithHoldFence(
    tx,
    organizationId,
  );
  const { fences } = holdStateOf(tx);
  if (
    outcome === "locked" &&
    !holdsFence(fences.get(organizationId), "share")
  ) {
    fences.set(organizationId, "share");
  }
  return outcome;
};

/**
 * Placement and release change the hold set under the exclusive fence, so a
 * target this transaction proved clear before must be checked again.
 */
export const forgetClearHoldTargets = (tx: Transaction) => {
  const state = holdStateOf(tx);
  state.clear.clear();
  state.clearOrganizations.clear();
};

/**
 * Open a transaction that works on a whole organization (the review reset):
 * one statement locks the organization row, takes the object-intent lifecycle
 * lock and the exclusive hold fence, in the order every deletion takes them.
 * Later takes of either lock in this transaction are no-ops. Returns whether
 * the organization exists.
 */
export const lockOrganizationForWholeOrganizationWork = async ({
  tx,
  organizationId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
}): Promise<boolean> => {
  const exists = await lockOrganizationRowWithLegalHoldFence({
    tx,
    organizationId,
  });
  if (exists) {
    holdStateOf(tx).fences.set(organizationId, "update");
  }
  return exists;
};

/**
 * Open a rewrite of a chat's history: share the organization's fence and lock
 * the thread, in one statement. A later statement reads `chatThreadHeld` of
 * the thread, which then sees every hold placed before the fence. Answers
 * whether the caller has the thread's lock.
 */
export const lockChatThreadForHistoryRewrite = async ({
  tx,
  organizationId,
  threadId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
}): Promise<boolean> => {
  const { fences } = holdStateOf(tx);
  const locked = await lockChatThreadWithLegalHoldFence({
    tx,
    organizationId,
    threadId,
  });
  if (locked && !fences.has(organizationId)) {
    fences.set(organizationId, "share");
  }
  return locked;
};

/**
 * Stop unless this transaction holds the organization's hold fence: what the
 * caller is about to delete is checked against the holds, and the fence comes
 * before the rows it has locked.
 */
export const requireLegalHoldFence = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): void => {
  if (!holdStateOf(tx).fences.has(organizationId)) {
    panic("Take the organization's hold fence before ending work in a chat");
  }
};

/**
 * Whether the organization has an active hold, as a column for a statement
 * that runs after the organization's fence in the same transaction.
 */
export const organizationHasActiveHold = (
  organizationId: SafeId<"organization">,
): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${legalHolds} WHERE ${legalHolds.organizationId} = ${organizationId} AND ${legalHolds.releasedAt} IS NULL)`;

/**
 * Settle an `organizationHasActiveHold` read taken under this transaction's
 * fence. A clear organization answers every later hold check in the
 * transaction without a statement; an active hold refuses with the holds
 * that block it.
 */
export const settleOrganizationHoldRead = async ({
  tx,
  organizationId,
  activeHold,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  activeHold: boolean;
}): Promise<Result<void, LegalHoldActiveError>> => {
  const state = holdStateOf(tx);
  if (state.fences.get(organizationId) === undefined) {
    return panic("A hold read must follow the organization's fence");
  }
  if (!activeHold) {
    state.clearOrganizations.add(organizationId);
    return Result.ok();
  }
  return await requireNoHold({
    tx,
    organizationId,
    target: { type: "organization" },
  });
};

/**
 * Whether the hold row in scope is on one of the matters, itself or through a
 * held document in it. A member may not read that document (its matter is
 * closed to them, or a feature hides it), so no statement here looks its
 * matter up: the database function does, and answers the same on every
 * connection.
 */
const holdIsOnMatter = (workspaceIds: SQL) =>
  sql`public.stella_hold_is_on_matter(${legalHolds.id}, ${workspaceIds})`;

/**
 * Whether the hold row in scope is on the one matter the record in scope
 * belongs to, which also names the record's organization.
 */
const holdIsOnOwnMatter = (workspaceId: PgColumn) =>
  sql`${legalHolds.organizationId} = (SELECT w.organization_id FROM ${workspaces} w WHERE w.id = ${workspaceId}) AND ${holdIsOnMatter(sql`ARRAY[${workspaceId}]::uuid[]`)}`;

/** {@link holdIsOnMatter} for a record's own matter and those it draws on. */
const holdIsOnRecordMatter = (record: {
  workspaceId: PgColumn;
  sources: PgColumn;
}) =>
  holdIsOnMatter(sql`array_append(${record.sources}, ${record.workspaceId})`);

/**
 * Whether the hold row in scope reaches the `chat_subagent_runs` row in
 * scope by itself: the hold is in the run's organization and the run ran in
 * the held matter or read it. A run whose reads were not recorded may have
 * read any matter of its organization, so every hold there reaches it.
 */
const subagentRunTouchesHeldMatter = sql`${chatSubagentRuns.organizationId} = ${legalHolds.organizationId} AND (
  ${chatSubagentRuns.readAttribution} = 'unattributable'
  OR ${holdIsOnRecordMatter({ workspaceId: chatSubagentRuns.workspaceId, sources: chatSubagentRuns.readWorkspaceIds })}
)`;

/**
 * Whether the hold row in scope retains one of the chats `threadIds` selects,
 * with the messages, file links, subagent runs and compactions in them.
 * Deleting a chat cascades all of these, a colleague's run in a shared chat
 * included, while row policies hide from a member what is not theirs: the
 * database function reads them without those policies, and answers the same
 * on every connection. It is the only statement of the rule.
 */
const retainsChatThreads = (threadIds: SQL) =>
  sql`public.stella_hold_retains_chat_threads(${legalHolds.id}, ${threadIds})`;

/**
 * Those of the contacts the hold row in scope retains, as an array: the
 * clients and linked contacts of the held matter, which the deleting member
 * may not read. The database function is the only statement of the rule.
 */
const retainedContacts = (contactIds: readonly SafeId<"contact">[]) =>
  sql`public.stella_hold_retained_contacts(${legalHolds.id}, ARRAY[${sql.join(
    contactIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[])`;

/** A run the hold row in scope retains: it reaches the run or its thread. */
const subagentRunMatterPredicate = sql`(${subagentRunTouchesHeldMatter}) OR ${retainsChatThreads(sql`ARRAY[${chatSubagentRuns.threadId}]`)}`;

/** {@link subagentRunMatterPredicate} for a hold of the run's organization. */
const subagentRunRetained = sql`${legalHolds.organizationId} = ${chatSubagentRuns.organizationId} AND (${subagentRunMatterPredicate})`;

/** Whether the hold row in scope retains the `chat_threads` row in scope. */
const chatThreadRetained = sql`${legalHolds.organizationId} = ${chatThreads.organizationId} AND ${retainsChatThreads(sql`ARRAY[${chatThreads.id}]`)}`;

/**
 * Whether the hold row in scope retains the `chat_thread_compactions` row in
 * scope: it retains the compaction's thread, which is held with every
 * compaction in it that the hold reaches. The thread names the organization;
 * row policies show a compaction only with its thread.
 */
const chatThreadCompactionRetained = sql`${legalHolds.organizationId} = (SELECT ct.organization_id FROM ${chatThreads} ct WHERE ct.id = ${chatThreadCompactions.threadId}) AND ${retainsChatThreads(sql`ARRAY[${chatThreadCompactions.threadId}]`)}`;

/**
 * Whether the hold row in scope retains the `ai_memories` row in scope: the
 * memory belongs to the held matter or draws on it.
 */
const aiMemoryRetained = sql`${legalHolds.organizationId} = ${aiMemories.organizationId} AND ${holdIsOnRecordMatter({ workspaceId: aiMemories.workspaceId, sources: aiMemories.sourceDataWorkspaceIds })}`;

/**
 * Whether the hold row in scope retains the `docx_suggestions` row in scope:
 * its document is in the held matter, or the suggestion draws on it. Its own
 * matter names the organization; row policies show a suggestion only with it.
 */
const docxSuggestionRetained = sql`${legalHolds.organizationId} = (SELECT w.organization_id FROM ${workspaces} w WHERE w.id = ${docxSuggestions.workspaceId}) AND ${holdIsOnRecordMatter({ workspaceId: docxSuggestions.workspaceId, sources: docxSuggestions.sourceDataWorkspaceIds })}`;

/**
 * Whether the hold row in scope retains the `pdf_signing_sessions` row in
 * scope: its document is in the held matter. The row says who was asked to
 * sign which version, when, and with which certificate.
 */
const pdfSigningSessionRetained = holdIsOnOwnMatter(
  pdfSigningSessions.workspaceId,
);

/** Whether the hold row in scope is on the matter of the row in scope. */
const desktopEditHandoffRetained = holdIsOnOwnMatter(
  desktopEditHandoffs.workspaceId,
);
const desktopEditSessionRetained = holdIsOnOwnMatter(
  desktopEditSessions.workspaceId,
);
const unsavedCopyRetained = holdIsOnOwnMatter(
  unsavedDocumentCopies.workspaceId,
);
const folioCollabRoomRetained = holdIsOnOwnMatter(folioCollabRooms.workspaceId);
const pendingUploadRetained = holdIsOnOwnMatter(pendingUploads.workspaceId);

/**
 * Whether the hold row in scope retains the `file_chat_threads` row in scope:
 * it retains the chat, whose link says which matter the chat was about.
 */
const fileChatThreadRetained = sql`${legalHolds.organizationId} = ${fileChatThreads.organizationId} AND ${retainsChatThreads(sql`ARRAY[${fileChatThreads.chatThreadId}]`)}`;

/**
 * Whether the hold row in scope retains the `outbound_actions` row in scope:
 * it retains the chat the action was prepared in, and the action was sent or
 * may have been. A prepared email that never left goes with its person.
 */
const outboundActionRetained = sql`${legalHolds.organizationId} = ${outboundActions.organizationId} AND ${notInArray(outboundActions.status, NEVER_SENT_OUTBOUND_ACTION_STATUSES)} AND ${retainsChatThreads(sql`ARRAY[${outboundActions.chatThreadId}]`)}`;

/**
 * Whether the hold row in scope retains the `user_files` row in scope: it
 * retains the chat the file was added to, which names the organization.
 */
const userFileRetained = sql`${legalHolds.organizationId} = (SELECT ct.organization_id FROM ${chatThreads} ct WHERE ct.id = ${userFiles.threadId}) AND ${retainsChatThreads(sql`ARRAY[${userFiles.threadId}]`)}`;

/**
 * Whether the hold row in scope retains the `skill_blind_tests` row in scope:
 * the test holds texts of the held matter.
 */
const skillBlindTestRetained = sql`${legalHolds.organizationId} = ${skillBlindTests.organizationId} AND ${holdIsOnMatter(sql`ARRAY[${skillBlindTests.workspaceId}]::uuid[]`)}`;

/** An active hold retains the row in scope, by the given `...Retained` rule. */
const retainedByActiveHold = (retained: SQL): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${legalHolds} WHERE ${legalHolds.releasedAt} IS NULL AND ${retained})`;

/**
 * Whether an active legal hold retains the `chat_subagent_runs` row in
 * scope, as a column of a statement over that table. Every path that deletes
 * runs by age, by member or by a matter they read keeps these. It reads the
 * holds in the statement that deletes, through the active-hold index.
 */
export const chatSubagentRunHeld = retainedByActiveHold(subagentRunRetained);

/**
 * Whether an active legal hold retains the `chat_threads` row in scope, as
 * a column of a statement over that table.
 */
export const chatThreadHeld = retainedByActiveHold(chatThreadRetained);

/** Whether an active legal hold retains the chat a row in scope is part of. */
const inHeldChat = (organizationId: AnyPgColumn, threadId: AnyPgColumn) =>
  retainedByActiveHold(
    sql`${legalHolds.organizationId} = ${organizationId} AND ${retainsChatThreads(sql`ARRAY[${threadId}]`)}`,
  );

/** For a statement over `chat_queued_messages`. */
export const chatQueuedMessageHeld = inHeldChat(
  chatQueuedMessages.organizationId,
  chatQueuedMessages.threadId,
);

/** For a statement over `chat_kept_queued_messages`. */
export const chatKeptQueuedMessageHeld = inHeldChat(
  chatKeptQueuedMessages.organizationId,
  chatKeptQueuedMessages.threadId,
);

/**
 * Whether an active legal hold retains the `ai_memories` row in scope, as a
 * column of a statement over that table.
 */
export const aiMemoryHeld = retainedByActiveHold(aiMemoryRetained);

/**
 * Whether an active legal hold retains the `pdf_signing_sessions` row in
 * scope, as a column of a statement over that table. A member's departure and
 * an account deletion both cancel the open sessions and expire their tokens,
 * then delete every session but these.
 */
export const pdfSigningSessionHeld = retainedByActiveHold(
  pdfSigningSessionRetained,
);

/**
 * Whether an active legal hold retains the `skill_blind_tests` row in scope,
 * as a column of a statement over that table.
 */
export const skillBlindTestHeld = retainedByActiveHold(skillBlindTestRetained);

/**
 * Whether an active legal hold retains the row in scope, as a column of a
 * statement over its table. A person's departure ends their open exchanges
 * and expires the tokens, then deletes every row but these.
 */
export const desktopEditHandoffHeld = retainedByActiveHold(
  desktopEditHandoffRetained,
);
export const desktopEditSessionHeld = retainedByActiveHold(
  desktopEditSessionRetained,
);
export const unsavedCopyHeld = retainedByActiveHold(unsavedCopyRetained);
export const fileChatThreadHeld = retainedByActiveHold(fileChatThreadRetained);
export const folioCollabRoomHeld = retainedByActiveHold(
  folioCollabRoomRetained,
);
export const outboundActionHeld = retainedByActiveHold(outboundActionRetained);
export const pendingUploadHeld = retainedByActiveHold(pendingUploadRetained);
export const userFileHeld = retainedByActiveHold(userFileRetained);

/** Whether an active legal hold is on the `workspaces` row in scope, itself or
 *  through a document in it. */
export const matterHeld = retainedByActiveHold(
  sql`${legalHolds.organizationId} = ${workspaces.organizationId} AND ${holdIsOnMatter(sql`ARRAY[${workspaces.id}]::uuid[]`)}`,
);

/**
 * One kind of record that names every matter its content draws on, so it can
 * hold data of a matter other than the one being deleted.
 */
export type MatterDerivedRecord = {
  table: PgTable;
  /** The matters the record's content draws on. */
  sources: PgColumn;
  ofOrganization: (organizationId: SafeId<"organization">) => SQL;
  /** Whether the hold row in scope retains the record in scope. */
  retained: SQL;
  /**
   * How a matter's deletion takes the record through foreign keys, whatever
   * the record draws on. `with-matter`: from the matter's row or its
   * documents, so the record's own rule must refuse the deletion.
   * `with-chat`: only with its chat, and a chat is held with it.
   */
  cascade:
    | { type: "with-matter"; inMatter: (id: SafeId<"workspace">) => SQL }
    | { type: "with-chat" };
};

/**
 * Every kind of record a matter's deletion removes because it draws on the
 * matter, with the hold rule that keeps it. The deletion, the sweep that
 * finishes it after a release, and the refusal below all read this map, so a
 * kind cannot be deleted without its rule.
 */
export const MATTER_DERIVED_RECORDS = {
  aiMemories: {
    table: aiMemories,
    sources: aiMemories.sourceDataWorkspaceIds,
    ofOrganization: (id) => sql`${aiMemories.organizationId} = ${id}`,
    retained: aiMemoryRetained,
    cascade: {
      type: "with-matter",
      inMatter: (id) => sql`${aiMemories.workspaceId} = ${id}`,
    },
  },
  chatSubagentRuns: {
    table: chatSubagentRuns,
    sources: chatSubagentRuns.readWorkspaceIds,
    ofOrganization: (id) => sql`${chatSubagentRuns.organizationId} = ${id}`,
    retained: subagentRunRetained,
    cascade: {
      type: "with-matter",
      inMatter: (id) => sql`${chatSubagentRuns.workspaceId} = ${id}`,
    },
  },
  chatThreadCompactions: {
    table: chatThreadCompactions,
    sources: chatThreadCompactions.memoryExtractionDataWorkspaceIds,
    ofOrganization: (id) =>
      sql`${chatThreadCompactions.threadId} IN (SELECT ct.id FROM ${chatThreads} ct WHERE ct.organization_id = ${id})`,
    retained: chatThreadCompactionRetained,
    cascade: { type: "with-chat" },
  },
  docxSuggestions: {
    table: docxSuggestions,
    sources: docxSuggestions.sourceDataWorkspaceIds,
    ofOrganization: (id) =>
      sql`${docxSuggestions.workspaceId} IN (SELECT w.id FROM ${workspaces} w WHERE w.organization_id = ${id})`,
    retained: docxSuggestionRetained,
    cascade: {
      type: "with-matter",
      inMatter: (id) => sql`${docxSuggestions.workspaceId} = ${id}`,
    },
  },
} as const satisfies Record<string, MatterDerivedRecord>;

export type MatterDerivedRecordKind = keyof typeof MATTER_DERIVED_RECORDS;

/** The kind's records of the organization that draw on the matter. */
export const matterDerivedRecordDrawsOn = (
  record: MatterDerivedRecord,
  {
    organizationId,
    workspaceId,
  }: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  },
): SQL =>
  sql`(${record.ofOrganization(organizationId)} AND ${record.sources} @> ARRAY[${workspaceId}]::uuid[])`;

/** Whether an active legal hold retains the kind's record in scope. */
export const matterDerivedRecordHeld = (
  record: MatterDerivedRecord,
): SQL<boolean> => retainedByActiveHold(record.retained);

/**
 * The chats a matter's deletion takes with it: those of the matter and those
 * that read it. The teardown deletes exactly these, and the matter-deletion
 * hold check refuses while a hold retains one of them.
 */
export const matterOwnedChatThread = (workspaceId: SafeId<"workspace">) =>
  sql`(${chatThreads.workspaceId} = ${workspaceId} OR ${chatThreads.dataWorkspaceIds} @> ARRAY[${workspaceId}]::uuid[])`;

/** Every record of the matter that its foreign keys take and a hold retains. */
const retainedRecordsInMatter = (workspaceId: SafeId<"workspace">): SQL[] =>
  Object.values(MATTER_DERIVED_RECORDS).flatMap(
    ({ cascade, retained, table }) =>
      cascade.type === "with-matter"
        ? [
            sql`SELECT 1 FROM ${table} WHERE ${cascade.inMatter(workspaceId)} AND ${retained}`,
          ]
        : [],
  );

/**
 * Whether the hold row in scope retains something a matter's deletion would
 * take with it: the matter, one of its chats (with the subagent runs,
 * compactions and attachments in it), or a record the matter's foreign keys
 * cascade while it draws on another matter.
 */
// sql-perf-allow: bounded by the active holds of the matter's organization (legal_holds_active_org_idx); the matter's chats and records are read through their workspace indexes.
const matterDeletionPredicate = (workspaceId: SafeId<"workspace">) =>
  sql`(${holdIsOnMatter(sql`ARRAY[${workspaceId}]::uuid[]`)} OR EXISTS (${sql.join(
    [
      sql`SELECT 1 WHERE ${retainsChatThreads(sql`ARRAY(SELECT ${chatThreads.id} FROM ${chatThreads} WHERE ${matterOwnedChatThread(workspaceId)})`)}`,
      ...retainedRecordsInMatter(workspaceId),
    ],
    sql` UNION ALL `,
  )}))`;

/**
 * Whether the room in scope is one the account claims. A room it once claimed
 * and that is seeded since belongs to its matter.
 */
export const accountRoomClaim = (userId: SafeId<"user">) =>
  sql`(${folioCollabRooms.seedClaimedBy} = ${userId} AND ${folioCollabRooms.seedState} = 'claimed')`;

const accountMatterPredicate = (userId: SafeId<"user">) => sql`EXISTS (
  SELECT 1 WHERE ${retainsChatThreads(sql`ARRAY(SELECT ${chatThreads.id} FROM ${chatThreads} WHERE ${chatThreads.userId} = ${userId})`)}
  UNION ALL SELECT 1 FROM ${chatSubagentRuns} WHERE ${chatSubagentRuns.userId} = ${userId} AND (${subagentRunMatterPredicate})
  UNION ALL SELECT 1 FROM ${userFiles} WHERE ${userFiles.userId} = ${userId} AND ${userFileRetained}
  UNION ALL SELECT 1 FROM ${fileChatThreads} WHERE ${fileChatThreads.userId} = ${userId} AND ${fileChatThreadRetained}
  UNION ALL SELECT 1 FROM ${outboundActions} WHERE ${outboundActions.userId} = ${userId} AND ${outboundActionRetained}
  UNION ALL SELECT 1 FROM ${folioCollabRooms} WHERE ${accountRoomClaim(userId)} AND ${folioCollabRoomRetained}
  UNION ALL SELECT 1 FROM ${desktopEditSessions} WHERE ${desktopEditSessions.createdBy} = ${userId} AND ${desktopEditSessionRetained}
  UNION ALL SELECT 1 FROM ${unsavedDocumentCopies} WHERE ${unsavedDocumentCopies.createdBy} = ${userId} AND ${unsavedCopyRetained}
  UNION ALL SELECT 1 FROM ${desktopEditHandoffs} WHERE ${desktopEditHandoffs.createdBy} = ${userId} AND ${desktopEditHandoffRetained}
  UNION ALL SELECT 1 FROM ${pdfSigningSessions} WHERE ${pdfSigningSessions.createdBy} = ${userId} AND ${pdfSigningSessionRetained}
  UNION ALL SELECT 1 FROM ${skillBlindTests} WHERE ${skillBlindTests.userId} = ${userId} AND ${skillBlindTestRetained}
  UNION ALL SELECT 1 FROM ${pendingUploads} WHERE ${pendingUploads.userId} = ${userId} AND ${pendingUploadRetained}
  UNION ALL SELECT 1 FROM ${aiMemories} WHERE (${aiMemories.userId} = ${userId} OR ${aiMemories.createdBy} = ${userId}) AND ${aiMemoryRetained}
)`;

/**
 * What a key says about its object: the organization, the matter and the id in
 * `{org}/{matter}/…/{id}[.ext]`, or the upload in `tmp/{upload}`, whose row
 * names the matter. A key of another form says none of them.
 */
const requestedObject = (objectKey: string) => {
  const owner = objectKeyOwner(objectKey);
  const parts = objectKey.split("/");
  const matterId = parts.at(1) ?? "";
  const objectId = parts.at(-1)?.split(".").at(0) ?? "";
  const inMatter =
    owner.type === "owned" && isUuid(matterId) && isUuid(objectId);
  return {
    objectKey,
    organizationId: inMatter ? owner.ownerId : null,
    matterId: inMatter ? matterId : null,
    objectId: inMatter ? objectId : null,
    legacyUploadId: owner.type === "legacy-upload" ? owner.uploadId : null,
  };
};

/**
 * Those of the keys that a room, an edit session, an upload or a cleanup
 * intent of the key's own matter names. Each of those rows stays while any
 * hold is on its matter (`holdIsOnOwnMatter`), so the object it names does
 * too. A finalized upload's object belongs to the document it became.
 */
const keysNamedByMatterRow = (
  objects: readonly ReturnType<typeof requestedObject>[],
) => {
  const inMatter = objects.filter(({ matterId }) => matterId !== null);
  if (inMatter.length === 0) {
    return sql`ARRAY[]::text[]`;
  }
  const uploadStatuses = sql.join(
    PENDING_UPLOAD_RECOVERABLE_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  // Arrays, so the planner knows how few they are and reads the matters' rows.
  const keys = typedPgArray(
    inMatter.map(({ objectKey }) => objectKey),
    "text",
  );
  const organizations = typedPgArray(
    inMatter.map((object) => object.organizationId),
    "text",
  );
  const matters = typedPgArray(
    inMatter.map(({ matterId }) => matterId),
    "uuid",
  );
  const ids = typedPgArray(
    inMatter.map(({ objectId }) => objectId),
    "uuid",
  );
  return sql`ARRAY(
    SELECT q.object_key FROM unnest(${keys}, ${matters}, ${ids}) q(object_key, matter_id, object_id) JOIN (
      SELECT r.workspace_id, r.yjs_snapshot_file_id::text AS object_id FROM ${folioCollabRooms} r WHERE r.workspace_id = ANY(${matters}) AND r.yjs_snapshot_file_id = ANY(${ids})
      UNION ALL SELECT r.workspace_id, r.docx_checkpoint_file_id::text FROM ${folioCollabRooms} r WHERE r.workspace_id = ANY(${matters}) AND r.docx_checkpoint_file_id = ANY(${ids})
      UNION ALL SELECT d.workspace_id, d.checkpoint_file_id::text FROM ${desktopEditSessions} d WHERE d.workspace_id = ANY(${matters}) AND d.checkpoint_file_id = ANY(${ids})
      UNION ALL SELECT c.workspace_id, c.file_id::text FROM ${unsavedDocumentCopies} c WHERE c.workspace_id = ANY(${matters}) AND c.file_id = ANY(${ids})
      UNION ALL SELECT p.workspace_id, p.id::text FROM ${pendingUploads} p WHERE p.id = ANY(${ids}) AND p.workspace_id = ANY(${matters}) AND p.status <> 'finalized'
      UNION ALL SELECT p.workspace_id, p.purpose_data->>'reservedFileId' FROM ${pendingUploads} p WHERE p.workspace_id = ANY(${matters}) AND p.status IN (${uploadStatuses}) AND p.purpose_data->>'reservedFileId' = ANY(${ids}::text[])
    ) named ON named.workspace_id = q.matter_id AND named.object_id = q.object_id::text
    UNION SELECT i.object_key FROM ${bufferObjectCleanupIntents} i JOIN unnest(${keys}, ${organizations}, ${matters}) q(object_key, organization_id, matter_id) ON i.object_key = q.object_key AND i.organization_id = q.organization_id AND i.workspace_id = q.matter_id WHERE i.workspace_id = ANY(${matters}) AND i.object_key = ANY(${keys}) AND i.status <> ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT}
  )`;
};

/**
 * Whether the requested object is an automatic save of an open edit that a
 * newer save replaced. A hold keeps the newest save, the draft of an ended
 * edit and every version, but not each step in between: saving again always
 * replaced the text before it, under a hold too. This lifts only what keeps an
 * object for its place in the matter; one that any row still names stays.
 */
const requestedIsReplacedDraft = sql`EXISTS (
  SELECT 1 FROM ${bufferObjectCleanupIntents} i
  WHERE i.workspace_id = requested.matter_id
    AND i.organization_id = requested.organization_id
    AND i.object_key = requested.object_key
    AND i.status = ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT}
)`;

const fieldFilePredicate = (fileId: SQL) => sql`EXISTS (
  SELECT 1 FROM ${fields} f JOIN ${entityVersions} v ON v.id = f.entity_version_id
  WHERE (f.file_id::text = ${fileId} OR f.content->>'id' = ${fileId} OR f.content->>'pdfFileId' = ${fileId} OR f.content->>'thumbnailFileId' = ${fileId})
    AND (${legalHolds.workspaceId} = f.workspace_id OR ${legalHolds.entityId} = v.entity_id)
)`;

/**
 * Those of the stored objects that the hold row in scope retains, as rows. A
 * document's file is matched by its id alone, which no two organizations
 * share; were a key of another one to name it, the object would be kept.
 */
const retainedObjects = (objectKeys: readonly string[]) => {
  const objects = objectKeys.map(requestedObject);
  const column = (
    read: (object: (typeof objects)[number]) => string | null,
    type: "text" | "uuid",
  ) => typedPgArray(objects.map(read), type);
  return sql`SELECT requested.object_key FROM unnest(
      ${column(({ objectKey }) => objectKey, "text")},
      ${column((object) => object.organizationId, "text")},
      ${column(({ matterId }) => matterId, "uuid")},
      ${column(({ legacyUploadId }) => legacyUploadId, "uuid")}
    ) requested(object_key, organization_id, matter_id, legacy_upload_id)
    WHERE EXISTS (
      SELECT 1 WHERE ${legalHolds.workspaceId}::text = split_part(requested.object_key, '/', 2) AND NOT ${requestedIsReplacedDraft}
      UNION ALL SELECT 1 WHERE ${fieldFilePredicate(sql`split_part(split_part(requested.object_key, '/', 3), '.', 1)`)}
      UNION ALL SELECT 1 FROM ${documentProcessingRuns} dp WHERE dp.id::text = split_part(split_part(requested.object_key, '/', 4), '.', 1) AND dp.entity_id = ${legalHolds.entityId}
      UNION ALL SELECT 1 FROM ${userFiles} uf WHERE (uf.s3_key = requested.object_key OR uf.thumbnail_file_id = split_part(split_part(requested.object_key, '/', 2), '.', 1)) AND ${retainsChatThreads(sql`ARRAY[uf.thread_id]`)}
      UNION ALL SELECT 1 WHERE requested.organization_id = ${legalHolds.organizationId} AND requested.object_key = ANY(${keysNamedByMatterRow(objects)}) AND ${holdIsOnMatter(sql`ARRAY[requested.matter_id]`)}
      UNION ALL SELECT 1 FROM ${pendingUploads} p WHERE p.id = requested.legacy_upload_id AND p.organization_id = ${legalHolds.organizationId} AND p.status <> 'finalized' AND ${holdIsOnMatter(sql`ARRAY[p.workspace_id]`)}
    )`;
};

/**
 * Whether the hold row in scope retains one of the documents, or a suggestion
 * on one that draws on the held matter; the document's foreign key would
 * cascade it. A member may delete a document whose suggestion draws on a
 * matter closed to them, so row policies hide that suggestion from this
 * statement while the cascade still takes it: the database function reads it.
 */
const entitiesPredicate = (entityIds: readonly SafeId<"entity">[]) => {
  const ids = sql.join(
    entityIds.map((id) => sql`${id}`),
    sql`, `,
  );
  // sql-perf-allow: bounded by the active holds of the documents' organization (legal_holds_active_org_idx); both operands read the named documents by key.
  return sql`(EXISTS (SELECT 1 FROM ${entities} e WHERE e.id IN (${ids}) AND (${legalHolds.entityId} = e.id OR ${legalHolds.workspaceId} = e.workspace_id)) OR public.stella_hold_retains_document_suggestion(${legalHolds.id}, ARRAY[${ids}]::uuid[]))`;
};

export const holdTargetPredicate = (target: HoldTarget): SQL => {
  switch (target.type) {
    case "organization":
      return sql`true`;
    case "matter":
      return holdIsOnMatter(sql`ARRAY[${target.workspaceId}]::uuid[]`);
    case "matterDeletion":
      return matterDeletionPredicate(target.workspaceId);
    case "entity":
      return entitiesPredicate([target.entityId]);
    case "entities":
      return target.entityIds.length === 0
        ? sql`false`
        : entitiesPredicate(target.entityIds);
    case "entityVersion":
      return sql`EXISTS (SELECT 1 FROM ${entityVersions} v WHERE v.id = ${target.entityVersionId} AND (${legalHolds.entityId} = v.entity_id OR ${legalHolds.workspaceId} = v.workspace_id))`;
    case "contactIds":
      return target.ids.length === 0
        ? sql`false`
        : sql`cardinality(${retainedContacts(target.ids)}) > 0`;
    case "thread":
      return retainsChatThreads(sql`ARRAY[${target.threadId}]::uuid[]`);
    case "memory":
      return sql`EXISTS (SELECT 1 FROM ${aiMemories} WHERE ${aiMemories.id} = ${target.memoryId} AND ${aiMemoryRetained})`;
    case "account":
      return accountMatterPredicate(target.userId);
    case "files":
      return target.objectKeys.length === 0
        ? sql`false`
        : sql`EXISTS (${retainedObjects(target.objectKeys)})`;
    case "file":
      return sql`EXISTS (
      SELECT 1 WHERE ${target.objectKey ? holdTargetPredicate({ type: "files", objectKeys: [target.objectKey] }) : sql`false`}
      UNION ALL SELECT 1 WHERE ${target.workspaceId ? sql`${legalHolds.workspaceId} = ${target.workspaceId}` : sql`false`}
      UNION ALL SELECT 1 WHERE ${fieldFilePredicate(sql`${target.fileId}`)}
      UNION ALL SELECT 1 FROM ${userFiles} uf WHERE (uf.id::text = ${target.fileId} OR uf.thumbnail_file_id = ${target.fileId}) AND ${retainsChatThreads(sql`ARRAY[uf.thread_id]`)}
    )`;
    default:
      target satisfies never;
      return panic("Unknown hold target");
  }
};

type HoldOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  target: HoldTarget;
};
type HoldsAcrossOptions = {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
  target: HoldTarget;
};

const clearTargetKey = (
  organizationIds: readonly SafeId<"organization">[],
  target: HoldTarget,
) => JSON.stringify([[...organizationIds].toSorted(), target]);

/** The holds as a refusal names them, each with the matter it is on. */
const describeHolds = async (
  tx: Transaction,
  rows: readonly (typeof legalHolds.$inferSelect)[],
): Promise<HoldSummary[]> => {
  const entityIds = [
    ...new Set(rows.flatMap((row) => (row.entityId ? [row.entityId] : []))),
  ];
  const entityRows =
    entityIds.length === 0
      ? []
      : await tx
          .select({ id: entities.id, workspaceId: entities.workspaceId })
          .from(entities)
          .where(
            sql`${entities.id} IN (${sql.join(
              entityIds.map((id) => sql`${id}`),
              sql`, `,
            )})`,
          );
  const workspaceByEntityId = new Map(
    entityRows.map((entity) => [entity.id, entity.workspaceId]),
  );
  return rows.map(
    (row) =>
      new LegalHoldRecord({
        id: row.id,
        scope: row.scopeType,
        workspaceId:
          row.workspaceId ??
          (row.entityId === null
            ? panic("Legal hold has no target")
            : (workspaceByEntityId.get(row.entityId) ?? null)),
        entityId: row.entityId,
        placedAt: row.placedAt,
        placedBy: row.placedBy,
        reason: row.reason,
      }),
  );
};

/**
 * The active holds that block `target` in any of the organizations: their
 * fences first (one statement for those the transaction does not hold), then
 * one read of the holds after the fences.
 */
const holdsBlockingAcross = async ({
  tx,
  organizationIds,
  target,
}: HoldsAcrossOptions): Promise<
  { type: "clear" } | { type: "held"; holds: HoldSummary[] }
> => {
  if (organizationIds.length === 0) {
    return { type: "clear" };
  }
  const state = holdStateOf(tx);
  const key = clearTargetKey(organizationIds, target);
  if (
    state.clear.has(key) ||
    organizationIds.every((id) => state.clearOrganizations.has(id))
  ) {
    return { type: "clear" };
  }
  await fenceOrganizations({
    tx,
    organizationIds,
    mode: target.type === "contactIds" ? "update" : "share",
  });
  const rows = await readLockedLegalHolds({
    tx,
    predicate:
      and(
        inArray(legalHolds.organizationId, [...new Set(organizationIds)]),
        isNull(legalHolds.releasedAt),
        holdTargetPredicate(target),
      ) ?? panic("Missing hold predicate"),
    mode: "share",
  });
  if (rows.length === 0) {
    state.clear.add(key);
    return { type: "clear" };
  }
  return { type: "held", holds: await describeHolds(tx, rows) };
};

/**
 * Those of the contacts an active hold retains, for a deletion that keeps
 * them and takes the rest. It names the contacts only: the member may not
 * read the hold's matter, so nothing here tells them which one it is.
 */
export const heldContactIds = async ({
  tx,
  organizationId,
  contactIds,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  contactIds: readonly SafeId<"contact">[];
}): Promise<ReadonlySet<string>> => {
  if (
    contactIds.length === 0 ||
    holdStateOf(tx).clearOrganizations.has(organizationId)
  ) {
    return new Set();
  }
  await fenceOrganizations({
    tx,
    organizationIds: [organizationId],
    mode: "update",
  });
  const rows = await tx
    .select({
      id: sql<string>`unnest(${retainedContacts(contactIds)})`,
    })
    .from(legalHolds)
    .where(
      and(
        eq(legalHolds.organizationId, organizationId),
        isNull(legalHolds.releasedAt),
      ),
    );
  return new Set(rows.map(({ id }) => id));
};

export const requireNoHold = async ({
  tx,
  organizationId,
  target,
}: HoldOptions): Promise<Result<void, LegalHoldActiveError>> =>
  await requireNoHoldAcross({
    tx,
    organizationIds: [organizationId],
    target,
  });

const activeHoldError = (holds: HoldSummary[]) =>
  new LegalHoldActiveError({
    code: LEGAL_HOLD_ACTIVE,
    message: "An active legal hold prevents deletion.",
    holds,
  });

/** One fenced check of `target` across several organizations. */
export const requireNoHoldAcross = async (
  options: HoldsAcrossOptions,
): Promise<Result<void, LegalHoldActiveError>> => {
  const outcome = await holdsBlockingAcross(options);
  if (outcome.type === "clear") {
    return Result.ok();
  }
  return Result.err(activeHoldError(outcome.holds));
};

/**
 * Those of the stored objects an active hold retains, with the refusal that
 * names the holds; `null` when a deletion may take them all.
 */
export const retainedObjectsAcross = async ({
  tx,
  organizationIds,
  objectKeys,
}: Omit<HoldsAcrossOptions, "target"> & {
  objectKeys: readonly string[];
}): Promise<{
  error: LegalHoldActiveError;
  objectKeys: ReadonlySet<string>;
} | null> => {
  const state = holdStateOf(tx);
  if (organizationIds.every((id) => state.clearOrganizations.has(id))) {
    return null;
  }
  await fenceOrganizations({ tx, organizationIds, mode: "share" });
  // One statement for the holds and what each keeps: the rows that name an
  // object change without the fence, so a second read could differ. The fence
  // keeps the holds themselves as they are.
  const rows = await tx
    .select({
      hold: getColumns(legalHolds),
      objectKey: sql<string>`unnest(ARRAY(${retainedObjects(objectKeys)}))`,
    })
    .from(legalHolds)
    .where(
      and(
        inArray(legalHolds.organizationId, [...new Set(organizationIds)]),
        isNull(legalHolds.releasedAt),
      ),
    );
  if (rows.length === 0) {
    return null;
  }
  const holds = new Map(rows.map(({ hold }) => [hold.id, hold]));
  return {
    error: activeHoldError(await describeHolds(tx, [...holds.values()])),
    objectKeys: new Set(rows.map(({ objectKey }) => objectKey)),
  };
};

type AccountHoldOptions = {
  tx: Transaction;
  /** The organizations the account is a member of. */
  organizationIds: readonly SafeId<"organization">[];
  userId: SafeId<"user">;
};

/** Where a row of an account's content is, and what fences its deletion. */
type AccountContentPlace =
  | { type: "chat"; id: PgColumn }
  /** `held` tells the rows a deletion leaves as they are. */
  | { type: "matter"; id: PgColumn; held: SQL<boolean> };

type AccountContentSource = {
  /** The table, with the one that names its organization where it does not. */
  from: SQL;
  organizationId: PgColumn;
  ownedBy: (userId: SafeId<"user">) => SQL;
  place: AccountContentPlace;
};

const joinedToMatter = (table: PgTable, workspaceId: PgColumn) =>
  sql`${table} JOIN ${workspaces} ON ${workspaces.id} = ${workspaceId}`;

/**
 * Every row of the account's that a hold can retain, by table: its
 * organization, and the chat or matter it is in. Account erasure is
 * system-scoped: former memberships must not hide retained evidence.
 *
 * What a hold governs in an erasure is decided here: a governed step takes
 * only these tables (`holdGovernedRows`), what is left of them hands the
 * account to `legalHolds.finishAccountDeletions`, and that sweep locks the
 * chats and matters named here before it deletes from them.
 */
const ACCOUNT_CONTENT = {
  chat_threads: {
    from: sql`${chatThreads}`,
    organizationId: chatThreads.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(chatThreads.userId, userId),
    place: { type: "chat", id: chatThreads.id },
  },
  user_files: {
    from: sql`${userFiles} JOIN ${chatThreads} ON ${chatThreads.id} = ${userFiles.threadId}`,
    organizationId: chatThreads.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(userFiles.userId, userId),
    place: { type: "chat", id: userFiles.threadId },
  },
  file_chat_threads: {
    from: sql`${fileChatThreads}`,
    organizationId: fileChatThreads.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(fileChatThreads.userId, userId),
    place: { type: "chat", id: fileChatThreads.chatThreadId },
  },
  outbound_actions: {
    from: sql`${outboundActions}`,
    organizationId: outboundActions.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(outboundActions.userId, userId),
    place: { type: "chat", id: outboundActions.chatThreadId },
  },
  chat_subagent_runs: {
    from: sql`${chatSubagentRuns}`,
    organizationId: chatSubagentRuns.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(chatSubagentRuns.userId, userId),
    place: { type: "chat", id: chatSubagentRuns.threadId },
  },
  ai_memories: {
    from: sql`${aiMemories}`,
    organizationId: aiMemories.organizationId,
    ownedBy: (userId: SafeId<"user">) =>
      sql`(${aiMemories.userId} = ${userId} OR ${aiMemories.createdBy} = ${userId})`,
    place: { type: "matter", id: aiMemories.workspaceId, held: aiMemoryHeld },
  },
  pending_uploads: {
    from: sql`${pendingUploads}`,
    organizationId: pendingUploads.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(pendingUploads.userId, userId),
    place: {
      type: "matter",
      id: pendingUploads.workspaceId,
      held: pendingUploadHeld,
    },
  },
  skill_blind_tests: {
    from: sql`${skillBlindTests}`,
    organizationId: skillBlindTests.organizationId,
    ownedBy: (userId: SafeId<"user">) => eq(skillBlindTests.userId, userId),
    place: {
      type: "matter",
      id: skillBlindTests.workspaceId,
      held: skillBlindTestHeld,
    },
  },
  folio_collab_rooms: {
    from: joinedToMatter(folioCollabRooms, folioCollabRooms.workspaceId),
    organizationId: workspaces.organizationId,
    ownedBy: (userId: SafeId<"user">) => accountRoomClaim(userId),
    place: {
      type: "matter",
      id: folioCollabRooms.workspaceId,
      held: folioCollabRoomHeld,
    },
  },
  desktop_edit_sessions: {
    from: joinedToMatter(desktopEditSessions, desktopEditSessions.workspaceId),
    organizationId: workspaces.organizationId,
    ownedBy: (userId: SafeId<"user">) =>
      eq(desktopEditSessions.createdBy, userId),
    place: {
      type: "matter",
      id: desktopEditSessions.workspaceId,
      held: desktopEditSessionHeld,
    },
  },
  unsaved_document_copies: {
    from: joinedToMatter(
      unsavedDocumentCopies,
      unsavedDocumentCopies.workspaceId,
    ),
    organizationId: workspaces.organizationId,
    ownedBy: (userId: SafeId<"user">) =>
      eq(unsavedDocumentCopies.createdBy, userId),
    place: {
      type: "matter",
      id: unsavedDocumentCopies.workspaceId,
      held: unsavedCopyHeld,
    },
  },
  desktop_edit_handoffs: {
    from: joinedToMatter(desktopEditHandoffs, desktopEditHandoffs.workspaceId),
    organizationId: workspaces.organizationId,
    ownedBy: (userId: SafeId<"user">) =>
      eq(desktopEditHandoffs.createdBy, userId),
    place: {
      type: "matter",
      id: desktopEditHandoffs.workspaceId,
      held: desktopEditHandoffHeld,
    },
  },
  pdf_signing_sessions: {
    from: joinedToMatter(pdfSigningSessions, pdfSigningSessions.workspaceId),
    organizationId: workspaces.organizationId,
    ownedBy: (userId: SafeId<"user">) =>
      eq(pdfSigningSessions.createdBy, userId),
    place: {
      type: "matter",
      id: pdfSigningSessions.workspaceId,
      held: pdfSigningSessionHeld,
    },
  },
} as const satisfies Record<string, AccountContentSource>;

export type AccountContentTable = keyof typeof ACCOUNT_CONTENT;

const ACCOUNT_CONTENT_SOURCES: readonly AccountContentSource[] =
  Object.values(ACCOUNT_CONTENT);

/** The account's rows of every table; of one kind of place where asked. */
const accountContent = (
  userId: SafeId<"user">,
  only?: AccountContentPlace["type"],
) =>
  sql`(${sql.join(
    ACCOUNT_CONTENT_SOURCES.filter(
      ({ place }) => only === undefined || place.type === only,
    ).map(
      (source) =>
        sql`SELECT ${source.organizationId} AS organization_id, ${source.place.id} AS place_id FROM ${source.from} WHERE ${source.ownedBy(userId)}${
          only === "matter" && source.place.type === "matter"
            ? sql` AND ${source.place.id} IS NOT NULL AND NOT ${source.place.held}`
            : sql``
        }`,
    ),
    sql` UNION ALL `,
  )}) content`;

const accountContentOrganizations = (userId: SafeId<"user">) =>
  sql`SELECT content.organization_id FROM ${accountContent(userId)}`;

/**
 * The chats an account's erasure takes content from: its own, and those that
 * hold a file, a file link, an outbound action or a subagent run of it.
 * Holding them, a hold's reach over that content cannot grow between the steps
 * that delete it.
 */
export const accountContentChatIds = (
  userId: SafeId<"user">,
  organizationId?: SafeId<"organization">,
) =>
  sql`(SELECT content.place_id FROM ${accountContent(userId, "chat")}${
    organizationId === undefined
      ? sql``
      : sql` WHERE content.organization_id = ${organizationId}`
  })`;

/**
 * The matters in which the end of a deleted account's kept content changes a
 * row: those of every row of it that is in a matter and that no hold retains.
 * The caller has the organization's hold fence, so what a hold keeps now stays
 * kept.
 */
export const readAccountContentMatterIds = async (
  tx: Transaction,
  { organizationId, userId }: AccountContentScope,
): Promise<SafeId<"workspace">[]> => {
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      sql`${workspaces.id} IN (SELECT content.place_id FROM ${accountContent(userId, "matter")} WHERE content.organization_id = ${organizationId})`,
    );
  return rows.map(({ id }) => id).toSorted();
};

/** Every organization whose holds can concern the account, as a condition. */
const holdsAccountContent = ({
  organizationIds,
  userId,
}: Omit<AccountHoldOptions, "tx">) => {
  const membershipOrganizations =
    organizationIds.length === 0
      ? sql`false`
      : sql`${organization.id} IN (${sql.join(
          organizationIds.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  return sql`${organization.id} IN (SELECT id FROM ${organization} WHERE ${membershipOrganizations} UNION SELECT id FROM ${organization} WHERE ${organization.id} IN (${accountContentOrganizations(userId)}))`;
};

/**
 * The organizations that still have content of the account a hold can retain.
 * After an erasure's steps that is what a hold kept, and nothing else.
 */
export const organizationsWithAccountContent = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<SafeId<"organization">[]> => {
  const rows = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(sql`${organization.id} IN (${accountContentOrganizations(userId)})`);
  return rows.map(({ id }) => brandPersistedOrganizationId(id));
};

/**
 * How long what a released hold kept outlasts it, so that a hold released by
 * mistake can be placed again before anything is gone.
 */
const HOLD_RELEASE_GRACE_HOURS = 24;

const releasedWithinGraceOf = (
  organizationId: SafeId<"organization"> | AnyPgColumn,
) =>
  and(
    sql`${legalHolds.organizationId} = ${organizationId}`,
    sql`${legalHolds.releasedAt} > now() - make_interval(hours => ${HOLD_RELEASE_GRACE_HOURS}::int)`,
  );

/**
 * Whether a hold of the organization was released within the grace period, as
 * a condition. The caller has the organization's hold fence, so no release is
 * under way.
 */
export const holdReleasedWithinGrace = (
  organizationId: SafeId<"organization"> | AnyPgColumn,
): SQL =>
  sql`EXISTS (SELECT 1 FROM ${legalHolds} WHERE ${releasedWithinGraceOf(organizationId)})`;

/** `holdReleasedWithinGrace`, read by itself. */
export const releasedHoldWithinGrace = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<boolean> => {
  const released = await tx
    .select({ id: legalHolds.id })
    .from(legalHolds)
    .where(releasedWithinGraceOf(organizationId))
    .limit(1);
  return released.length > 0;
};

/** One account's content in one organization. */
export type AccountContentScope = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** How many of the account's rows a hold can retain are in the organization. */
export const countAccountContent = async (
  tx: Transaction,
  { organizationId, userId }: AccountContentScope,
): Promise<number> => {
  const rows = await tx
    .select({
      count: sql<number>`(SELECT count(*)::int FROM ${accountContent(userId)} WHERE content.organization_id = ${organizationId})`,
    })
    .from(organization)
    .where(eq(organization.id, organizationId));
  return rows.at(0)?.count ?? 0;
};

/**
 * Open an account's erasure: take the exclusive hold fence of every
 * organization that can hold content of it, each organization's row before its
 * fence and without waiting for it. Each step then reads the holds in the
 * statement that deletes, and `retainedMatterIdsForAccount` closes it.
 */
export const lockAccountHoldFences = async ({
  tx,
  ...account
}: AccountHoldOptions): Promise<"busy" | "locked"> => {
  const reached = (
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(holdsAccountContent(account))
  ).map(({ id }) => brandPersistedOrganizationId(id));
  if (
    (await lockDepartingOrganizations({
      tx,
      organizationIds: reached,
      wait: "nowait",
    })) === "busy"
  ) {
    return "busy";
  }
  if (reached.length === 0) {
    return "locked";
  }
  const organizations = await lockLegalHoldOrganizations({
    tx,
    predicate: inArray(organization.id, reached),
  });
  const { fences } = holdStateOf(tx);
  for (const { id } of organizations) {
    fences.set(id, "update");
  }
  return "locked";
};

/** Whether this transaction holds the fence of each of the organizations. */
export const holdsLegalHoldFences = ({
  tx,
  organizationIds,
}: {
  tx: Transaction;
  organizationIds: readonly string[];
}): boolean => {
  const { fences } = holdStateOf(tx);
  return organizationIds.every((id) => fences.has(id));
};

/**
 * Close an account's erasure: the matters a hold retained content for, read
 * from the content that is left. `unfenced` when the account reaches an
 * organization whose fence the erasure did not take when it opened; waiting
 * for that fence now would invert the lock order.
 */
export const retainedMatterIdsForAccount = async ({
  tx,
  ...account
}: AccountHoldOptions): Promise<
  { type: "unfenced" } | { type: "read"; workspaceIds: SafeId<"workspace">[] }
> => {
  const organizationIds = (
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(holdsAccountContent(account))
  ).map(({ id }) => id);
  if (!holdsLegalHoldFences({ tx, organizationIds })) {
    return { type: "unfenced" };
  }
  return {
    type: "read",
    workspaceIds: await readHeldMatterIdsForAccount({
      tx,
      organizationIds,
      userId: account.userId,
    }),
  };
};

/**
 * The matters whose active holds, in these organizations, reach content of the
 * account that is left. The caller has the organizations' hold fences.
 */
export const readHeldMatterIdsForAccount = async ({
  tx,
  organizationIds,
  userId,
}: {
  tx: Transaction;
  organizationIds: readonly string[];
  userId: SafeId<"user">;
}) => {
  if (organizationIds.length === 0) {
    return [];
  }
  const ids = sql.join(
    organizationIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const userContent = accountMatterPredicate(userId);
  const rows = await readLockedLegalHolds({
    tx,
    predicate:
      and(
        sql`${legalHolds.organizationId} IN (${ids})`,
        isNull(legalHolds.releasedAt),
        userContent,
      ) ?? panic("Missing account hold predicate"),
    mode: "share",
  });
  const entityIds = rows.flatMap((row) => (row.entityId ? [row.entityId] : []));
  const entityRows =
    entityIds.length === 0
      ? []
      : await tx
          .select({ workspaceId: entities.workspaceId })
          .from(entities)
          .where(
            sql`${entities.id} IN (${sql.join(
              entityIds.map((id) => sql`${id}`),
              sql`, `,
            )})`,
          );
  return [
    ...new Set([
      ...rows.flatMap((row) => (row.workspaceId ? [row.workspaceId] : [])),
      ...entityRows.map((row) => row.workspaceId),
    ]),
  ];
};
