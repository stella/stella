import { panic } from "better-result";
import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS,
  type ChatLocalRunDocument,
  type ChatLocalRunDocumentCallDecline,
  chatLocalRunDocumentSchema,
} from "@stll/api-contract/chat-local-run-document-call";

import { desktopRunnerDocumentCalls, desktopRunnerRuns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  contentLookupKey,
  decryptContent,
  encryptContent,
} from "@/api/lib/content-encryption";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { type BoundedReadResult, readBounded } from "@/api/lib/db/read-bounded";
import { transitionLifecycle } from "@/api/lib/db/transitions";
import { exactArgumentsText } from "@/api/lib/desktop-runner/app-calls";
import { goingChatRun } from "@/api/lib/desktop-runner/run-standing";
import { DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS } from "@/api/lib/desktop-runner/run-transitions";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { brandPersistedChatThreadId } from "@/api/lib/safe-id-boundaries";

/**
 * The changes a run asked the page showing its open document to make.
 *
 * A call opens for the run's own document, is claimed by one page of the run's
 * member and is answered by that page alone. A call no page claimed in time is
 * closed, so no page can act on it later. A claimed call takes its page's
 * answer however late it comes: the change is in the member's review list by
 * then, and the row says so. One whose page never answered is closed only when
 * the change is asked for again and nothing of it was stored.
 */

const calls = desktopRunnerDocumentCalls;
const runs = desktopRunnerRuns;

/** A run asks for at most this many changes; one call may carry many. */
const MAX_DOCUMENT_CALLS_PER_RUN = 100;

const parseDocument = (stored: unknown): ChatLocalRunDocument | null => {
  if (stored === null) {
    return null;
  }
  const parsed = v.safeParse(chatLocalRunDocumentSchema, stored);
  return parsed.success
    ? parsed.output
    : panic("A stored run names an unreadable document");
};

/** The document the member's going run may change; null when there is none. */
export const readRunDocument = async (
  db: Pick<DesktopRunnerDb, "select">,
  options: { owner: RunOwner; runId: string },
): Promise<ChatLocalRunDocument | null> => {
  const run = (
    await db
      .select({ document: runs.openDocument })
      .from(runs)
      .where(goingChatRun(db, options))
      .limit(1)
  ).at(0);
  return run === undefined ? null : parseDocument(run.document);
};

/** Opened so lately that a page may still take it at `now`. */
const inClaimTime = (now: Date) =>
  sql`${calls.createdAt} >= ${new Date(now.getTime() - CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS)}::timestamptz`;

// Asking changes nothing of the document: each suggestion a page stores keeps
// who decided on it and when, as in a cloud chat.
const skipCallAudit = async () => await Promise.resolve();

const closeOpenCall = async (
  tx: Transaction,
  { callId, now }: { callId: string; now: Date },
) =>
  await transitionLifecycle({
    tx,
    spec: DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
    id: callId,
    moves: { state: { from: ["open"], to: "closed" } },
    set: { settledAt: now },
    recordTransitionAuditEvent: skipCallAudit,
  });

/** Close a call no page claimed; one just claimed keeps its page. */
export const closeUnclaimedDocumentCall = async (
  db: DesktopRunnerDb,
  { callId, now }: { callId: string; now: Date },
): Promise<void> => {
  await withAggregateTransaction(
    db,
    async (tx) => await closeOpenCall(tx, { callId, now }),
  );
};

/** Claimed so long ago that its page has stored the change or is gone. */
const isLeftBehind = (now: Date) =>
  sql`${calls.claimedAt} < ${new Date(now.getTime() - CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS)}::timestamptz`;

/**
 * Close a call its page left behind, so that the change is asked for anew. The
 * caller has seen that the page stored nothing of it.
 */
export const closeLeftBehindDocumentCall = async (
  db: DesktopRunnerDb,
  { callId, now }: { callId: string; now: Date },
): Promise<void> => {
  await withAggregateTransaction(
    db,
    async (tx) =>
      await transitionLifecycle({
        tx,
        spec: DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
        id: callId,
        moves: { state: { from: ["claimed"], to: "closed" } },
        guard: isLeftBehind(now),
        set: { claimId: null, claimedAt: null, settledAt: now },
        recordTransitionAuditEvent: skipCallAudit,
      }),
  );
};

type OpenDocumentCallOptions = {
  owner: RunOwner;
  runId: string;
  toolName: string;
  args: Record<string, unknown>;
  /**
   * The answered call of the same change whose suggestions the member has all
   * decided on: the change is then asked for anew.
   */
  decidedCallId: string | null;
  /** Read once the run is held, however long that took. */
  now: () => Date;
};

export type OpenedDocumentCall =
  | { type: "opened" | "joined"; callId: string }
  /** The same change was made before; its suggestions decide what follows. */
  | { type: "answered"; callId: string }
  /** A page took it and is gone; what it stored decides what follows. */
  | { type: "left_behind"; callId: string; claimedAt: Date }
  | { type: "no_document" | "limit_reached" };

/**
 * Open a call, or find the one that already asks for exactly this change.
 * Calls of a run are settled one at a time on the run's row, so a change that
 * is sent twice is open once.
 */
export const openDocumentCall = async (
  db: DesktopRunnerDb,
  { owner, runId, toolName, args, decidedCallId, now }: OpenDocumentCallOptions,
): Promise<OpenedDocumentCall> => {
  const argumentsHash = await contentLookupKey(
    owner.organizationId,
    exactArgumentsText(args),
  );
  const sealed = await encryptContent(
    owner.organizationId,
    JSON.stringify(args),
  );
  return await withAggregateTransaction(db, async (tx) => {
    // audit: skip - takes the run's row for the write below; changes nothing
    const run = (
      await tx
        .update(runs)
        .set({ openDocument: sql`${runs.openDocument}` })
        .where(goingChatRun(tx, { owner, runId }))
        .returning({ document: runs.openDocument })
    ).at(0);
    if (run === undefined || parseDocument(run.document) === null) {
      return { type: "no_document" };
    }
    const at = now();
    const latest = (
      await tx
        .select({
          id: calls.id,
          state: calls.state,
          claimable: sql<boolean>`${inClaimTime(at)}`,
          claimedAt: calls.claimedAt,
          leftBehind: sql<boolean>`coalesce(${isLeftBehind(at)}, false)`,
        })
        .from(calls)
        .where(
          and(
            eq(calls.runId, runId),
            eq(calls.toolName, toolName),
            eq(calls.argumentsHash, argumentsHash),
          ),
        )
        .orderBy(desc(calls.createdAt), desc(calls.id))
        .limit(1)
    ).at(0);
    if (latest?.state === "open" && !latest.claimable) {
      // The task that waited on it is gone, and no page can claim it now.
      await closeOpenCall(tx, { callId: latest.id, now: at });
    } else if (
      latest?.state === "claimed" &&
      latest.leftBehind &&
      latest.claimedAt !== null
    ) {
      return {
        type: "left_behind",
        callId: latest.id,
        claimedAt: latest.claimedAt,
      };
    } else if (latest?.state === "open" || latest?.state === "claimed") {
      return { type: "joined", callId: latest.id };
    }
    if (latest?.state === "answered" && latest.id !== decidedCallId) {
      return { type: "answered", callId: latest.id };
    }
    const held = (
      await tx
        .select({ rows: count(calls.id) })
        .from(calls)
        .where(eq(calls.runId, runId))
    ).at(0);
    if ((held?.rows ?? 0) >= MAX_DOCUMENT_CALLS_PER_RUN) {
      return { type: "limit_reached" };
    }
    const callId = Bun.randomUUIDv7();
    // audit: skip - run bookkeeping; asking changes nothing of the document
    await tx.insert(calls).values({
      id: callId,
      runId,
      toolName,
      argumentsHash,
      argumentsEncrypted: sealed.ciphertext,
      argumentsIv: sealed.iv,
      state: "open",
      createdAt: at,
    });
    return { type: "opened", callId };
  });
};

/** Opening a call refuses past the cap while it holds the run's row. */
const allCallsOfRun = <TRow>(read: BoundedReadResult<TRow>): TRow[] =>
  read.type === "complete"
    ? read.rows
    : panic("A run holds more document calls than may be opened");

type ListOpenDocumentCallsOptions = { runId: string; now: Date };

/** The run's calls a page may still claim, oldest first. */
export const listOpenDocumentCalls = async (
  db: Pick<DesktopRunnerDb, "select">,
  { runId, now }: ListOpenDocumentCallsOptions,
): Promise<string[]> => {
  const open = await readBounded(
    db
      .select({ id: calls.id })
      .from(calls)
      .where(
        and(eq(calls.runId, runId), eq(calls.state, "open"), inClaimTime(now)),
      )
      .orderBy(asc(calls.createdAt), asc(calls.id)),
    MAX_DOCUMENT_CALLS_PER_RUN,
  );
  return allCallsOfRun(open).map(({ id }) => id);
};

export type PlacedSuggestions = {
  threadId: SafeId<"chatThread"> | null;
  suggestionIds: string[];
};

/** The run's chat, and the suggestions its answered calls placed there. */
export const readPlacedSuggestions = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId }: { owner: RunOwner; runId: string },
): Promise<PlacedSuggestions> => {
  const placed = await readBounded(
    db
      .select({
        threadId: runs.chatThreadId,
        suggestionIds: calls.suggestionIds,
      })
      .from(calls)
      .innerJoin(runs, eq(runs.runId, calls.runId))
      .where(
        and(
          eq(calls.runId, runId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      ),
    MAX_DOCUMENT_CALLS_PER_RUN,
  );
  const rows = allCallsOfRun(placed);
  const threadId = rows.at(0)?.threadId;
  return {
    threadId:
      threadId === undefined || threadId === null
        ? null
        : brandPersistedChatThreadId(threadId),
    suggestionIds: rows.flatMap(({ suggestionIds }) => suggestionIds),
  };
};

/** The page's side of a call: the member, their chat and the document shown. */
export type DocumentCallPage = {
  owner: RunOwner;
  threadId: SafeId<"chatThread">;
  callId: string;
  claimId: string;
};

type OwnedCall = {
  runId: string;
  document: ChatLocalRunDocument | null;
};

const readOwnedCall = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, threadId, callId }: Omit<DocumentCallPage, "claimId">,
): Promise<OwnedCall | null> => {
  const row = (
    await db
      .select({ runId: calls.runId, document: runs.openDocument })
      .from(calls)
      .innerJoin(runs, eq(runs.runId, calls.runId))
      .where(
        and(
          eq(calls.id, callId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
          eq(runs.chatThreadId, threadId),
        ),
      )
      .limit(1)
  ).at(0);
  return row === undefined
    ? null
    : { runId: row.runId, document: parseDocument(row.document) };
};

const sameDocument = (
  left: ChatLocalRunDocument | null,
  right: ChatLocalRunDocument,
) =>
  left !== null &&
  left.workspaceId === right.workspaceId &&
  left.entityId === right.entityId &&
  left.fileFieldId === right.fileFieldId;

export type ClaimedDocumentCall =
  | {
      type: "claimed";
      runId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  /** Another page has it, or its time is over. */
  | { type: "unavailable" }
  | { type: "not_found" }
  | { type: "other_document" };

const argumentsSchema = v.record(v.string(), v.unknown());

/**
 * Give an open call to one page. A page whose claim was lost on the way asks
 * again with the same claim id and gets the same call. Whether the call's time
 * is over is asked once the run is held, however long the page waited for it.
 */
export const claimDocumentCall = async (
  db: DesktopRunnerDb,
  {
    owner,
    threadId,
    callId,
    claimId,
    document,
    now,
  }: DocumentCallPage & { document: ChatLocalRunDocument; now: () => Date },
): Promise<ClaimedDocumentCall> => {
  const owned = await readOwnedCall(db, { owner, threadId, callId });
  if (owned === null) {
    return { type: "not_found" };
  }
  if (!sameDocument(owned.document, document)) {
    return { type: "other_document" };
  }
  const { runId } = owned;
  const claimed = await withAggregateTransaction(db, async (tx) => {
    // audit: skip - takes the run's row, so a stop and a claim never cross
    const going = await tx
      .update(runs)
      .set({ openDocument: sql`${runs.openDocument}` })
      .where(goingChatRun(tx, { owner, runId }))
      .returning({ runId: runs.runId });
    if (going.length === 0) {
      return null;
    }
    const at = now();
    await transitionLifecycle({
      tx,
      spec: DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
      id: callId,
      moves: { state: { from: ["open"], to: "claimed" } },
      guard: inClaimTime(at),
      set: { claimId, claimedAt: at },
      recordTransitionAuditEvent: skipCallAudit,
    });
    // This page's claim, whether taken now or by a request whose reply it lost.
    return (
      (
        await tx
          .select({
            toolName: calls.toolName,
            argumentsEncrypted: calls.argumentsEncrypted,
            argumentsIv: calls.argumentsIv,
          })
          .from(calls)
          .where(
            and(
              eq(calls.id, callId),
              eq(calls.state, "claimed"),
              eq(calls.claimId, claimId),
            ),
          )
          .limit(1)
      ).at(0) ?? null
    );
  });
  if (claimed === null) {
    return { type: "unavailable" };
  }
  const args = v.parse(
    argumentsSchema,
    JSON.parse(
      await decryptContent(
        owner.organizationId,
        claimed.argumentsEncrypted,
        claimed.argumentsIv,
      ),
    ),
  );
  return { type: "claimed", runId, toolName: claimed.toolName, args };
};

/** Note why a page cannot take an open call; another page still may. */
export const declineDocumentCall = async (
  db: Pick<DesktopRunnerDb, "select" | "update">,
  {
    owner,
    threadId,
    callId,
    reason,
  }: Omit<DocumentCallPage, "claimId"> & {
    reason: ChatLocalRunDocumentCallDecline;
  },
): Promise<boolean> => {
  if ((await readOwnedCall(db, { owner, threadId, callId })) === null) {
    return false;
  }
  // audit: skip - run bookkeeping; nothing of the document changed
  await db
    .update(calls)
    .set({ declineReason: reason })
    .where(and(eq(calls.id, callId), eq(calls.state, "open")));
  return true;
};

type AnswerDocumentCallOptions = DocumentCallPage & {
  /** What the editor returned. */
  result: Record<string, unknown>;
  /** The suggestions the call placed, as stored for the member. */
  suggestionIds: readonly string[];
  now: Date;
};

/**
 * Store what the claiming page's editor returned, also after the run stopped
 * waiting or ended. The first answer stands; a repeat is told it was taken.
 */
export const answerDocumentCall = async (
  db: DesktopRunnerDb,
  {
    owner,
    threadId,
    callId,
    claimId,
    result,
    suggestionIds,
    now,
  }: AnswerDocumentCallOptions,
): Promise<{ type: "answered"; runId: string } | { type: "not_found" }> => {
  const owned = await readOwnedCall(db, { owner, threadId, callId });
  if (owned === null) {
    return { type: "not_found" };
  }
  const sealed = await encryptContent(
    owner.organizationId,
    JSON.stringify(result),
  );
  await withAggregateTransaction(
    db,
    async (tx) =>
      await transitionLifecycle({
        tx,
        spec: DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
        id: callId,
        moves: { state: { from: ["claimed"], to: "answered" } },
        guard: eq(calls.claimId, claimId),
        set: {
          resultEncrypted: sealed.ciphertext,
          resultIv: sealed.iv,
          suggestionIds: [...suggestionIds],
          settledAt: now,
        },
        recordTransitionAuditEvent: skipCallAudit,
      }),
  );
  const answered = await db
    .select({ id: calls.id })
    .from(calls)
    .where(
      and(
        eq(calls.id, callId),
        eq(calls.claimId, claimId),
        eq(calls.state, "answered"),
      ),
    )
    .limit(1);
  return answered.length === 0
    ? { type: "not_found" }
    : { type: "answered", runId: owned.runId };
};

export type DocumentCallView =
  | { type: "open" }
  | { type: "claimed"; claimedAt: Date }
  | { type: "closed"; declineReason: ChatLocalRunDocumentCallDecline | null }
  | {
      type: "answered";
      claimedAt: Date;
      result: Record<string, unknown>;
      suggestionIds: string[];
    };

/** Where the run's call stands; null when the run made no such call. */
export const readDocumentCall = async (
  db: Pick<DesktopRunnerDb, "select">,
  { owner, runId, callId }: { owner: RunOwner; runId: string; callId: string },
): Promise<DocumentCallView | null> => {
  const row = (
    await db
      .select({
        state: calls.state,
        claimedAt: calls.claimedAt,
        declineReason: calls.declineReason,
        resultEncrypted: calls.resultEncrypted,
        resultIv: calls.resultIv,
        suggestionIds: calls.suggestionIds,
      })
      .from(calls)
      .innerJoin(runs, eq(runs.runId, calls.runId))
      .where(
        and(
          eq(calls.id, callId),
          eq(calls.runId, runId),
          eq(runs.userId, owner.userId),
          eq(runs.organizationId, owner.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return null;
  }
  switch (row.state) {
    case "open":
      return { type: "open" };
    case "claimed":
      return {
        type: "claimed",
        claimedAt: row.claimedAt ?? panic("A claimed call has no claim time"),
      };
    case "closed":
      return { type: "closed", declineReason: row.declineReason };
    case "answered": {
      if (
        row.resultEncrypted === null ||
        row.resultIv === null ||
        row.claimedAt === null
      ) {
        return panic("An answered call has no stored answer");
      }
      const text = await decryptContent(
        owner.organizationId,
        row.resultEncrypted,
        row.resultIv,
      );
      return {
        type: "answered",
        claimedAt: row.claimedAt,
        result: v.parse(argumentsSchema, JSON.parse(text)),
        suggestionIds: row.suggestionIds,
      };
    }
    default:
      row.state satisfies never;
      return panic("Unknown document call state");
  }
};
