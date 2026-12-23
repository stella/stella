/**
 * A suggestion accepted in a browser edit session stays `pending` until the
 * version that holds its text is stored. Until then the row names the session
 * that applied it, and since when that session's stored draft holds the text.
 *
 * Nothing has to withdraw this when a session ends without a version: every
 * reader derives it from the session, so one that can no longer store a
 * version counts for nothing and the suggestion is offered again.
 */

import { Result } from "better-result";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_SUGGESTIONS_PENDING_MAX } from "@stll/api-contract";

import { allOf } from "@/api/db/predicates";
import {
  desktopEditSessions,
  DOCX_SUGGESTION_APPLY_MODES,
  docxSuggestions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockDocxSuggestions,
  shareNewestDesktopEditSession,
} from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { resumableEditSession } from "@/api/lib/desktop-edit-session-predicates";
import { syncReviewFindingsForSuggestions } from "@/api/lib/document-review/suggestion-finding-sync";
import { moveSuggestion } from "@/api/lib/docx/suggestion-state";
import type {
  DraftMention,
  SuggestionState,
} from "@/api/lib/docx/suggestion-state";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/** The session a suggestion names, while it may still store a version. */
const inEditSession = (now: Date, session?: SQL) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${desktopEditSessions} WHERE ${allOf([
    eq(desktopEditSessions.id, docxSuggestions.editSessionId),
    ...resumableEditSession(now),
    ...(session ? [session] : []),
  ])})`;

const appliedByOthers = (userId: SafeId<"user">, now: Date) =>
  inEditSession(now, sql`${desktopEditSessions.createdBy} <> ${userId}`);

/** The person's own unfinished draft holds the suggestion's text. */
const heldByOwnDraft = (userId: SafeId<"user">, now: Date) =>
  allOf([
    eq(docxSuggestions.status, "pending"),
    isNotNull(docxSuggestions.draftHeldAt),
    inEditSession(now, eq(desktopEditSessions.createdBy, userId)),
  ]);

export type DocxSuggestionDraftHolder = "self" | "other";

/**
 * Whose unfinished draft the suggestion was accepted in; null when in none.
 * For others it counts from the acceptance on, which is when their own
 * decision starts to be refused; for the person editing, once a stored draft
 * holds the text, which is what a reopened editor shows.
 */
export const draftHolder = (userId: SafeId<"user">, now: Date) =>
  sql<DocxSuggestionDraftHolder | null>`CASE
    WHEN ${docxSuggestions.status} = 'pending' AND ${appliedByOthers(userId, now)} THEN 'other'
    WHEN ${heldByOwnDraft(userId, now)} THEN 'self'
    END`;

type FindingFixHeldOptions = {
  findingId: SQL;
  userId: SafeId<"user">;
  now: Date;
};

/** The review finding's staged fix is in the person's own unfinished draft. */
export const findingFixHeldByOwnDraft = ({
  findingId,
  userId,
  now,
}: FindingFixHeldOptions) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${docxSuggestions} WHERE ${allOf([
    eq(docxSuggestions.originReviewFindingId, findingId),
    heldByOwnDraft(userId, now),
  ])})`;

type LockSuggestionStatesOptions = {
  tx: Transaction;
  where: SQL | undefined;
  limit: number;
  now: Date;
};

/** Lock suggestions and read where each one stands once the locks are held. */
export const lockSuggestionStates = async ({
  tx,
  where,
  limit,
  now,
}: LockSuggestionStatesOptions) => {
  const rows = await lockDocxSuggestions(tx, where, limit);
  if (rows.length === 0) {
    return [];
  }
  // Read after the locks: a session opened while they were awaited counts.
  const sessions = await tx
    .select({
      suggestionId: docxSuggestions.id,
      sessionId: desktopEditSessions.id,
      ownerId: desktopEditSessions.createdBy,
    })
    .from(docxSuggestions)
    .innerJoin(
      desktopEditSessions,
      allOf([
        eq(desktopEditSessions.id, docxSuggestions.editSessionId),
        ...resumableEditSession(now),
      ]),
    )
    .where(
      inArray(
        docxSuggestions.id,
        rows.map(({ id }) => id),
      ),
    )
    .limit(rows.length);
  const sessionBySuggestion = new Map(
    sessions.map(({ suggestionId, sessionId, ownerId }) => [
      suggestionId,
      { sessionId, ownerId: brandPersistedUserId(ownerId) },
    ]),
  );
  return rows.map((row) => {
    const session = sessionBySuggestion.get(row.id);
    const readState = (): SuggestionState => {
      if (row.status !== "pending") {
        return { type: "decided" };
      }
      if (session === undefined) {
        return { type: "free" };
      }
      return row.draftHeldAt === null
        ? { type: "claimed", ...session }
        : { type: "held", ...session };
    };
    return { ...row, state: readState() };
  });
};

type OwnEditSessionOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  /** The session the client names; absent, the person's newest open one. */
  editSessionId: SafeId<"desktopEditSession"> | undefined;
};

/**
 * The browser session the person is editing this document in. An acceptance
 * without a named session joins it too: the text reaches a version only when
 * that session finishes, whichever client recorded the decision.
 */
export const findOwnBrowserEditSession = async ({
  tx,
  workspaceId,
  entityId,
  userId,
  editSessionId,
}: OwnEditSessionOptions) => {
  const now = new Date();
  return (
    await shareNewestDesktopEditSession(
      tx,
      allOf([
        eq(desktopEditSessions.workspaceId, workspaceId),
        eq(desktopEditSessions.entityId, entityId),
        eq(desktopEditSessions.createdBy, userId),
        eq(desktopEditSessions.fileType, "docx"),
        eq(desktopEditSessions.onExpiry, "finalize"),
        ...resumableEditSession(now),
        ...(editSessionId === undefined
          ? []
          : [eq(desktopEditSessions.id, editSessionId)]),
      ]),
    )
  )?.id;
};

/**
 * Room for every suggestion a document may have pending, at some 90
 * characters each, so no list a client can hold is refused with its file.
 */
export const DRAFT_SUGGESTIONS_MAX_LENGTH = DOCX_SUGGESTIONS_PENDING_MAX * 256;

const draftSuggestionsSchema = v.pipe(
  v.array(
    v.object({
      id: resourceIdSchema("docxSuggestion"),
      appliedMode: v.picklist(DOCX_SUGGESTION_APPLY_MODES),
    }),
  ),
  v.maxLength(DOCX_SUGGESTIONS_PENDING_MAX),
);

export type DraftSuggestions =
  /** The client did not say what its document holds. */
  | { type: "absent" }
  | { type: "unreadable" }
  | { type: "listed"; items: v.InferOutput<typeof draftSuggestionsSchema> };

/** Never refuses the request: the document's text is worth more than the list. */
export const parseDraftSuggestions = (
  value: string | undefined,
): DraftSuggestions => {
  if (value === undefined) {
    return { type: "absent" };
  }
  const json = Result.try((): unknown => JSON.parse(value));
  const parsed = v.safeParse(
    draftSuggestionsSchema,
    Result.isError(json) ? undefined : json.value,
  );
  return parsed.success
    ? { type: "listed", items: parsed.output }
    : { type: "unreadable" };
};

type DraftSession = {
  id: SafeId<"desktopEditSession">;
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
};

const claimedBySession = (session: DraftSession) =>
  and(
    eq(docxSuggestions.workspaceId, session.workspaceId),
    eq(docxSuggestions.entityId, session.entityId),
    eq(docxSuggestions.editSessionId, session.id),
    eq(docxSuggestions.status, "pending"),
  );

/** What a checkpoint answers about the suggestions it listed. */
export type DraftSuggestionsResult =
  | { type: "absent" }
  | { type: "unreadable" }
  | { type: "recorded"; refusedIds: SafeId<"docxSuggestion">[] };

const answerDraftSuggestions = (
  draft: DraftSuggestions,
  held: ReadonlySet<string>,
): DraftSuggestionsResult =>
  draft.type === "listed"
    ? {
        type: "recorded",
        refusedIds: draft.items.flatMap(({ id }) => (held.has(id) ? [] : [id])),
      }
    : { type: draft.type };

type RecordDraftSuggestionsOptions = {
  tx: Transaction;
  session: DraftSession;
  draft: DraftSuggestions;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * Make the held set exactly what the stored bytes contain, in the transaction
 * that stores them. A listed suggestion of this document that nobody else is
 * applying is held, one left out is open again, and a draft that does not say
 * what it contains holds none.
 */
export const recordDraftSuggestions = async ({
  tx,
  session,
  draft,
  now,
  recordAuditEvent,
}: RecordDraftSuggestionsOptions): Promise<DraftSuggestionsResult> => {
  const listed = new Map(
    draft.type === "listed"
      ? draft.items.map(({ id, appliedMode }) => [id, appliedMode])
      : [],
  );
  const rows = await lockSuggestionStates({
    tx,
    where: and(
      eq(docxSuggestions.workspaceId, session.workspaceId),
      eq(docxSuggestions.entityId, session.entityId),
      eq(docxSuggestions.status, "pending"),
      or(
        eq(docxSuggestions.editSessionId, session.id),
        inArray(docxSuggestions.id, [...listed.keys()]),
      ),
    ),
    limit: DOCX_SUGGESTIONS_PENDING_MAX,
    now,
  });
  const mentionOf = (id: SafeId<"docxSuggestion">): DraftMention => {
    if (draft.type !== "listed") {
      return "unknown";
    }
    return listed.has(id) ? "contained" : "omitted";
  };
  const moves = rows.map((row) => ({
    ...row,
    move: moveSuggestion(row.state, {
      type: "save",
      sessionId: session.id,
      mention: mentionOf(row.id),
    }),
  }));
  const heldBefore = moves
    .filter(
      ({ state }) => state.type === "held" && state.sessionId === session.id,
    )
    .map(({ id }) => id);
  const stillHeld = moves
    .filter(({ state, move }) => state.type === "held" && move.type === "kept")
    .map(({ id }) => id);
  const newlyHeld = moves
    .filter(({ move }) => move.type === "held")
    .map(({ id }) => id);
  const claimed = moves
    .filter(({ move }) => move.type === "claimed")
    .map(({ id }) => id);
  const keptHold = new Set(stillHeld);
  const held = moves
    .filter(({ id, move }) => move.type === "held" || keptHold.has(id))
    .map(({ id }) => id);
  const answer = answerDraftSuggestions(draft, new Set(held));
  const changed = moves.filter(({ id, move, appliedMode }) =>
    move.type === "kept"
      ? keptHold.has(id) && appliedMode !== listed.get(id)
      : move.type !== "refused",
  );
  if (changed.length === 0) {
    return answer;
  }
  await tx
    .update(docxSuggestions)
    .set({
      appliedMode: sqlCaseFragment({
        branches: [
          ...DOCX_SUGGESTION_APPLY_MODES.map(
            (mode) =>
              sql`WHEN ${inArray(
                docxSuggestions.id,
                held.filter((id) => listed.get(id) === mode),
              )} THEN ${mode}::text`,
          ),
          sql`WHEN ${inArray(docxSuggestions.id, claimed)} THEN ${docxSuggestions.appliedMode}`,
        ],
        fallback: sql`NULL`,
      }),
      editSessionId: sql`CASE WHEN ${inArray(docxSuggestions.id, [...held, ...claimed])}
        THEN ${sql.param(session.id, docxSuggestions.editSessionId)}::uuid
        END`,
      draftHeldAt: sql`CASE
        WHEN ${inArray(docxSuggestions.id, stillHeld)} THEN ${docxSuggestions.draftHeldAt}
        WHEN ${inArray(docxSuggestions.id, newlyHeld)} THEN ${sql.param(now, docxSuggestions.draftHeldAt)}::timestamptz
        END`,
    })
    .where(
      inArray(
        docxSuggestions.id,
        changed.map(({ id }) => id),
      ),
    );
  if (heldBefore.length === held.length && newlyHeld.length === 0) {
    return answer;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
    resourceId: session.id,
    changes: { heldSuggestionIds: { old: heldBefore, new: held } },
  });
  return answer;
};

const heldBySession = (session: DraftSession) =>
  and(claimedBySession(session), isNotNull(docxSuggestions.draftHeldAt));

/** What the session's stored draft holds. */
export const readHeldSuggestions = async (
  tx: Transaction,
  session: DraftSession,
) =>
  await tx
    .select({
      id: docxSuggestions.id,
      appliedMode: docxSuggestions.appliedMode,
    })
    .from(docxSuggestions)
    .where(heldBySession(session))
    .orderBy(asc(docxSuggestions.id))
    .limit(DOCX_SUGGESTIONS_PENDING_MAX);

/** The answer to a checkpoint sent again, read without writing. */
export const readDraftSuggestionsAnswer = async (
  tx: Transaction,
  session: DraftSession,
  draft: DraftSuggestions,
): Promise<DraftSuggestionsResult> =>
  answerDraftSuggestions(
    draft,
    new Set(
      draft.type === "listed"
        ? (await readHeldSuggestions(tx, session)).map(({ id }) => id)
        : [],
    ),
  );

type AcceptHeldSuggestionsOptions = {
  tx: Transaction;
  session: DraftSession;
  userId: SafeId<"user">;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * Accept what the published draft holds, in the transaction that stores its
 * version. The session row is locked, so the held set is the one stored with
 * the very bytes being published.
 */
export const acceptHeldSuggestions = async ({
  tx,
  session,
  userId,
  now,
  recordAuditEvent,
}: AcceptHeldSuggestionsOptions) => {
  const held = await lockDocxSuggestions(
    tx,
    heldBySession(session),
    DOCX_SUGGESTIONS_PENDING_MAX,
  );
  if (held.length === 0) {
    return;
  }
  await transitionBatch({
    tx,
    spec: TRANSITIONS.docxSuggestions,
    ids: held.map(({ id }) => id),
    options: {
      from: ["pending"],
      to: "accepted",
      set: { resolvedByUserId: userId, resolvedAt: now, draftHeldAt: null },
    },
    // Each row records who resolved it and when; the linked review finding is
    // audited here, as every other decision on it is.
    recordTransitionAuditEvent: async (_tx, moved) => {
      const accepted = new Set<string>(moved.map(({ id }) => id));
      await syncReviewFindingsForSuggestions({
        tx,
        workspaceId: session.workspaceId,
        findingIds: held.flatMap(({ id, originReviewFindingId }) =>
          originReviewFindingId === null || !accepted.has(id)
            ? []
            : [originReviewFindingId],
        ),
        status: "accepted",
        userId,
        recordAuditEvent,
      });
    },
  });
};
