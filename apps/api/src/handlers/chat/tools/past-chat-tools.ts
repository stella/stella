import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  collectAdmittedChatHits,
  DECISION_ID_PATTERN,
  hiddenSubjectRowsSql,
  indexedDecisionIdsSql,
  readHiddenSubjectDecisionIds,
  widenChatToolCopyProjection,
} from "@/api/handlers/chat/tools/chat-tool-copies";
import type { ReadChatToolCopies } from "@/api/handlers/chat/tools/chat-tool-copies";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import type { ChatMessageRole } from "@/api/handlers/chat/types";
import { titleWasTyped } from "@/api/lib/ai-generation/thread-title";
import type { SafeId } from "@/api/lib/branded-types";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { decodeRawThreadArtefactProvenance } from "@/api/lib/chat/artefact-provenance";
import {
  type ChatRefRegistry,
  neutralizeChatRefTokens,
} from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { buildSearchTsQuery } from "@/api/lib/search/query";
import { typedPgArray } from "@/api/lib/search/sql";

export const SEARCH_PAST_CHATS_TOOL_NAME = "search-past-chats";
export const SEARCH_ALL_PAST_CHATS_TOOL_NAME = "search-all-past-chats";

export const PAST_CHAT_SCOPE_TYPE = {
  matters: "matters",
  allChats: "all-chats",
  /** No other chat: a turn in a shared thread reads only that thread. */
  none: "none",
} as const;

/**
 * Which of the user's other chats `search-past-chats` reads. A chat bound to
 * a matter, or pinned to matters, searches only chats about those matters;
 * `search-all-past-chats` widens to every chat after the user approves it.
 * This is a consent boundary against mixing matters, not an access boundary:
 * RLS already limits every read to the user's own chats in accessible matters.
 */
export type PastChatScope =
  | {
      type: typeof PAST_CHAT_SCOPE_TYPE.matters;
      workspaceIds: readonly SafeId<"workspace">[];
    }
  | { type: typeof PAST_CHAT_SCOPE_TYPE.allChats }
  | { type: typeof PAST_CHAT_SCOPE_TYPE.none };

type ResolvePastChatScopeArgs = {
  threadWorkspaceId: SafeId<"workspace"> | null;
  /** Pins already intersected with the accessible set. */
  contextMatterIds: readonly SafeId<"workspace">[];
};

export const resolvePastChatScope = ({
  threadWorkspaceId,
  contextMatterIds,
}: ResolvePastChatScopeArgs): PastChatScope => {
  const workspaceIds = [
    ...new Set([
      ...(threadWorkspaceId === null ? [] : [threadWorkspaceId]),
      ...contextMatterIds,
    ]),
  ];
  return workspaceIds.length === 0
    ? { type: PAST_CHAT_SCOPE_TYPE.allChats }
    : { type: PAST_CHAT_SCOPE_TYPE.matters, workspaceIds };
};

const PAST_CHAT_HEADLINE_CONFIG =
  "StartSel=<hit>, StopSel=</hit>, MaxWords=40, MinWords=10, ShortWord=3";

const MATTER_SCOPE_HINT = `Only chats about this chat's matters were searched. If the answer may be in another chat, call ${SEARCH_ALL_PAST_CHATS_TOOL_NAME}; the user is asked to approve that wider search.`;

const searchPastChatsInputSchema = v.strictObject({
  query: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(LIMITS.searchQueryMaxLength),
    v.description("Text to search for in the user's earlier chats."),
  ),
  limit: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(LIMITS.chatHistorySearchPageSizeMax),
      v.description("Maximum number of matching messages to return."),
    ),
    LIMITS.chatHistorySearchPageSizeDefault,
  ),
});

const searchPastChatsOutputSchema = v.strictObject({
  query: v.string(),
  scope: v.picklist(Object.values(PAST_CHAT_SCOPE_TYPE)),
  hint: v.nullable(v.string()),
  results: v.array(
    v.strictObject({
      threadId: v.string(),
      threadTitle: v.string(),
      matterRef: v.nullable(v.string()),
      messageId: v.string(),
      role: v.string(),
      revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
      edited: v.boolean(),
      excerpt: v.string(),
      createdAt: v.string(),
    }),
  ),
});

type PastChatSearchRow = {
  content: unknown;
  createdAt: Date;
  dataWorkspaceIds: SafeId<"workspace">[];
  excerpt: string;
  generation_provenance: unknown;
  indexedDecisionIds: string[];
  messageId: SafeId<"chatMessage">;
  role: ChatMessageRole;
  revision: number;
  subjectDecisionId: SafeId<"caseLawDecision"> | null;
  threadId: SafeId<"chatThread">;
  threadTitle: string;
  threadTitleSource: string;
  workspaceId: SafeId<"workspace"> | null;
};

type CreatePastChatToolsProps = {
  organizationId: SafeId<"organization">;
  /** Withdrawal status of the decisions the rows name; tests pass their own reader. */
  readCopies?: ReadChatToolCopies | undefined;
  refRegistry: ChatRefRegistry;
  safeDb: SafeDb;
  scope: PastChatScope;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/**
 * `AND …` predicate over a `chat_threads` row aliased `t`. A matter scope
 * admits a chat only when every matter it touches is in scope: its own matter
 * (if any) and every matter whose data it embedded. A chat that also carries
 * another matter's data is reachable only through the approval-gated
 * widening. A global chat with no matter data is about no matter, so it too
 * waits for the widening.
 */
export const pastChatScopeSql = (scope: PastChatScope): SQL => {
  switch (scope.type) {
    case PAST_CHAT_SCOPE_TYPE.allChats:
      return sql``;
    case PAST_CHAT_SCOPE_TYPE.none:
      return sql`AND FALSE`;
    case PAST_CHAT_SCOPE_TYPE.matters: {
      const workspaceIds = typedPgArray(scope.workspaceIds, "uuid");
      return sql`AND (t.workspace_id IS NULL OR t.workspace_id = ANY(${workspaceIds}))
        AND t.data_workspace_ids <@ ${workspaceIds}
        AND (t.workspace_id IS NOT NULL OR cardinality(t.data_workspace_ids) > 0)`;
    }
    default:
      scope satisfies never;
      return panic(`Unhandled past-chat scope: ${String(scope)}`);
  }
};

/** Whether a hit's title is judged by its chat's messages: generated, no subject. */
const titleNeedsMessages = (row: PastChatSearchRow) =>
  !titleWasTyped(row.threadTitleSource) && row.subjectDecisionId === null;

type TitleReferences = {
  /** Identifiers named in the first messages of each chat read. */
  named: readonly { threadId: string; id: string }[];
  /** Chats whose messages or identifiers went past a bound. */
  unchecked: ReadonlySet<string>;
};

const searchFailed = (cause: unknown) =>
  new ChatToolError({
    kind: "server-defect",
    message: "Failed to search past chats.",
    cause,
  });

/** A failed read is the tool's error, which the model is told, not a defect. */
const valueOrToolError = <T>(result: Result<T, ChatToolError>): T =>
  Result.isError(result) ? raiseChatToolError(result.error) : result.value;

/**
 * One read for a page: the identifiers named in the first
 * `LIMITS.chatHistorySearchTitleMessagesMax` messages of each of the page's
 * chats whose generated title has no subject to be judged by, matched or
 * not, at most `LIMITS.chatHistorySearchTitleReferencesMax` per chat. The
 * input is bounded too: at most the page's chats, and per chat one more
 * message than the bound, read in order, to tell that it has more.
 */
const readTitleReferences = async (
  safeDb: SafeDb,
  hits: readonly PastChatSearchRow[],
): Promise<TitleReferences> => {
  const threadIds = [
    ...new Set(hits.filter(titleNeedsMessages).map((row) => row.threadId)),
  ];
  if (threadIds.length === 0) {
    return { named: [], unchecked: new Set() };
  }
  const messagesMax = LIMITS.chatHistorySearchTitleMessagesMax;
  const referencesMax = LIMITS.chatHistorySearchTitleReferencesMax;
  const rows = valueOrToolError(
    (
      await safeDb((tx) =>
        tx.execute<{
          threadId: string;
          messagesOver: boolean;
          ids: string[];
        }>(sql`
        SELECT
          page.id AS "threadId",
          (
            SELECT count(*) FROM (
              SELECT 1 FROM chat_messages m
              WHERE m.thread_id = page.id
              LIMIT ${messagesMax + 1}
            ) AS counted
          ) > ${messagesMax} AS "messagesOver",
          ARRAY(
            SELECT DISTINCT lower(u.found[1])
            FROM (
              SELECT m.content FROM chat_messages m
              WHERE m.thread_id = page.id
              ORDER BY m.created_at, m.id
              LIMIT ${messagesMax}
            ) AS first
            CROSS JOIN LATERAL regexp_matches(first.content::text, ${DECISION_ID_PATTERN}, 'g') AS u(found)
            LIMIT ${referencesMax + 1}
          ) AS ids
        FROM unnest(${typedPgArray(threadIds, "uuid")}) AS page(id)
      `),
      )
    ).mapError(searchFailed),
  );
  return {
    named: rows.flatMap((row) =>
      row.ids.map((id) => ({ threadId: row.threadId, id })),
    ),
    unchecked: new Set(
      rows
        .filter((row) => row.messagesOver || row.ids.length > referencesMax)
        .map((row) => row.threadId),
    ),
  };
};

/**
 * A generated title that names a withdrawn decision reads as the marker, as
 * in the thread list; a title the user wrote stays. A generated title with
 * no subject is judged with every decision its chat's messages name, as the
 * search preview judges it with the messages it shows; when those could not
 * all be read, it reads as the marker.
 */
const pastChatTitle = (
  projection: WithdrawnCopyProjection,
  row: PastChatSearchRow,
  references: TitleReferences,
): string => {
  const provenance = decodeRawThreadArtefactProvenance(row).unwrap(
    "Failed to search past chats.",
  );
  if (titleNeedsMessages(row) && references.unchecked.has(row.threadId)) {
    return projection.uncheckedMarker();
  }
  return (
    projection.threadTitleMarker({
      title: row.threadTitle,
      titleSource: row.threadTitleSource,
      subjectDecisionId: row.subjectDecisionId,
      ...provenance,
      messages: {
        decisionIds: references.named
          .filter((named) => named.threadId === row.threadId)
          .map((named) => named.id),
      },
    }) ?? row.threadTitle
  );
};

export const createPastChatTools = ({
  organizationId,
  readCopies = readWithdrawnCopyProjection,
  refRegistry,
  safeDb,
  scope,
  threadId,
  userId,
}: CreatePastChatToolsProps) => {
  const searchPastChats = async ({
    limit: requestedLimit,
    query,
    searchScope,
  }: {
    limit: number | undefined;
    query: string;
    searchScope: PastChatScope;
  }) => {
    const limit = normalizeTenantPageLimit(
      requestedLimit ?? LIMITS.chatHistorySearchPageSizeDefault,
    );
    const normalizedQuery = query.trim();
    const hint =
      searchScope.type === PAST_CHAT_SCOPE_TYPE.matters
        ? MATTER_SCOPE_HINT
        : null;
    // The schema requires one character, so only a whitespace query lands here.
    if (!normalizedQuery) {
      return {
        query: normalizedQuery,
        scope: searchScope.type,
        hint,
        results: [],
      };
    }

    const tsQuery = buildSearchTsQuery(normalizedQuery);
    // RLS scopes both tables to the caller's own chats in accessible matters;
    // the explicit user/org predicates keep the query correct on its own.
    const hidden = valueOrToolError(
      await readHiddenSubjectDecisionIds({
        readCopies,
        message: "Failed to search past chats.",
        readSubjects: async () =>
          (
            await safeDb((tx) =>
              tx.execute<{ subjectDecisionId: string }>(sql`
        SELECT t.subject_decision_id AS "subjectDecisionId"
        FROM chat_threads t
        WHERE t.subject_decision_id IS NOT NULL
          AND t.id <> ${threadId}
          AND t.user_id = ${userId}
          AND t.organization_id = ${organizationId}
          ${pastChatScopeSql(searchScope)}
        GROUP BY t.subject_decision_id
        ORDER BY max(t.updated_at) DESC
        LIMIT ${LIMITS.chatHistorySearchSubjectDecisionsMax}
      `),
            )
          )
            .map((rows) => rows.map((row) => row.subjectDecisionId))
            .mapError(searchFailed),
      }),
    );
    const collected = valueOrToolError(
      await collectAdmittedChatHits({
        limit,
        readCopies,
        message: "Failed to search past chats.",
        readCandidates: async (count) =>
          (
            await safeDb((tx) =>
              tx.execute<PastChatSearchRow>(sql`
        SELECT
          d.message_id AS "messageId",
          d.thread_id AS "threadId",
          t.title AS "threadTitle",
          t.title_source AS "threadTitleSource",
          t.generation_provenance,
          t.subject_decision_id AS "subjectDecisionId",
          t.workspace_id AS "workspaceId",
          t.data_workspace_ids AS "dataWorkspaceIds",
          d.role,
          m.revision,
          m.content,
          ts_headline(
            'simple',
            left(d.searchable_text, 2000),
            ${tsQuery},
            ${PAST_CHAT_HEADLINE_CONFIG}
          ) AS excerpt,
          ${indexedDecisionIdsSql()} AS "indexedDecisionIds",
          d.created_at AS "createdAt"
        FROM chat_message_search_documents d
        JOIN chat_threads t ON t.id = d.thread_id
        JOIN chat_messages m ON m.id = d.message_id
        WHERE d.tsv @@ ${tsQuery}
          AND d.thread_id <> ${threadId}
          AND t.user_id = ${userId}
          AND t.organization_id = ${organizationId}
          ${pastChatScopeSql(searchScope)}
          ${hiddenSubjectRowsSql(hidden)}
        ORDER BY ts_rank(d.tsv, ${tsQuery}) DESC, d.created_at DESC, d.message_id DESC
        LIMIT ${count}
      `),
            )
          ).mapError(searchFailed),
      }),
    );
    const references = await readTitleReferences(safeDb, collected.hits);
    const referenced = references.named.map((named) => named.id);
    const titleProjection =
      referenced.length === 0
        ? collected.projection
        : valueOrToolError(
            await widenChatToolCopyProjection({
              readCopies,
              rows: collected.candidates,
              decisionIds: referenced,
              message: "Failed to search past chats.",
            }),
          );

    return {
      query: normalizedQuery,
      scope: searchScope.type,
      hint,
      results: collected.hits.map((row) => {
        // Registering every matter the source chat embeds folds them into
        // this thread's data scope at turn end, so copied content cannot
        // outlive the user's access to its matter.
        for (const workspaceId of row.dataWorkspaceIds) {
          refRegistry.toMatterRef(workspaceId);
        }
        return {
          threadId: row.threadId,
          threadTitle: pastChatTitle(titleProjection, row, references),
          matterRef:
            row.workspaceId === null
              ? null
              : refRegistry.toMatterRef(row.workspaceId),
          messageId: row.messageId,
          role: row.role,
          revision: row.revision,
          edited: row.revision > 0,
          // Another chat's raw refs name nothing here; its excerpt shows them
          // neutrally (expand-chat-history spells them as this chat's refs).
          excerpt: refRegistry.hydrateAssistantTextRefs(
            neutralizeChatRefTokens(row.excerpt),
          ),
          createdAt: row.createdAt.toISOString(),
        };
      }),
    };
  };

  const searchTool = toolDefinition({
    name: SEARCH_PAST_CHATS_TOOL_NAME,
    description:
      scope.type === PAST_CHAT_SCOPE_TYPE.matters
        ? `Search the user's earlier chats about this chat's matters (not this chat; use search-chat-history for that). Use when the user refers to an earlier conversation or a detail discussed before. Follow up with expand-chat-history for surrounding context. When nothing relevant is found, call ${SEARCH_ALL_PAST_CHATS_TOOL_NAME}.`
        : "Search all the user's earlier chats (not this chat; use search-chat-history for that). Use when the user refers to an earlier conversation or a detail discussed before. Follow up with expand-chat-history for surrounding context.",
    inputSchema: toTanStackToolSchema(searchPastChatsInputSchema),
    outputSchema: toTanStackToolSchema(searchPastChatsOutputSchema),
  }).server(
    async ({ limit, query }) =>
      await searchPastChats({ limit, query, searchScope: scope }),
  );

  const searchAllTool = toolDefinition({
    name: SEARCH_ALL_PAST_CHATS_TOOL_NAME,
    description: `Search all the user's earlier chats, including chats about other matters. The user is asked to approve it. Call it when ${SEARCH_PAST_CHATS_TOOL_NAME} found nothing relevant, or when the user asks to search all chats. Results from chats outside this chat's matters cannot be expanded; search again with a more specific query instead.`,
    inputSchema: toTanStackToolSchema(searchPastChatsInputSchema),
    outputSchema: toTanStackToolSchema(searchPastChatsOutputSchema),
  }).server(
    async ({ limit, query }) =>
      await searchPastChats({
        limit,
        query,
        searchScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      }),
  );

  return {
    [SEARCH_PAST_CHATS_TOOL_NAME]: searchTool,
    [SEARCH_ALL_PAST_CHATS_TOOL_NAME]: searchAllTool,
  };
};
