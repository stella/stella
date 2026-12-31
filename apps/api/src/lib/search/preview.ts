import { panic, Result, type UnhandledException } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { isNonNullObject } from "@stll/template-conditions/path";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { publishedCaseLawDecisions } from "@/api/db/schema";
import { withTightenedSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import { corpusStorageMode } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import {
  decisionTextReadableSql,
  decisionTextShownSql,
  whileDecisionTextShownSql,
} from "@/api/lib/case-law/decision-text-availability";
import type { CaseLawPayloadOwner } from "@/api/lib/case-law/payload-read-admission";
import { publicCaseLawDecisionJoin } from "@/api/lib/case-law/search-sql";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { decodeRawThreadArtefactProvenance } from "@/api/lib/chat/artefact-provenance";
import type { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  caseLawSearchableText,
  caseLawSearchTitle,
} from "@/api/lib/legal-search/case-law-searchable-text";
import { maintainsPgFtsProjection } from "@/api/lib/legal-search/pg-fts-projection";
import type { LegalSearchEngine } from "@/api/lib/legal-search/types";
import { LIMITS } from "@/api/lib/limits";
import { isPgStatementTimeout } from "@/api/lib/pg-error";
import { CHAT_SEARCH_DISPLAY_METADATA_GENERATION } from "@/api/lib/search/chat-search-generation";
import { normalizeSearchableChatMessageContent } from "@/api/lib/search/chat-search-text";
import { chatThreadScopeSql } from "@/api/lib/search/chat-thread-scope-sql";
import {
  contactWorkspaceAccessSql,
  searchDocumentsAccessSql,
  workspaceSearchDocumentsAccessSql,
} from "@/api/lib/search/contact-workspace-access-sql";
import {
  escapeAndHighlight,
  restoreOriginalSearchPreview,
  SEARCH_PREVIEW_HEADLINE_CONFIG,
  truncateSearchPreviewAroundCandidates,
} from "@/api/lib/search/highlight";
import { previewPassageJoin } from "@/api/lib/search/preview-passage-sql";
import {
  cutStoredTextPassages,
  SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT,
  SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT,
  type SearchPreviewPassage,
  storedTextPassageJoin,
} from "@/api/lib/search/preview-passages";
import {
  buildSearchCandidateTsQuery,
  buildSearchPreviewLocatorTsQuery,
  buildSearchTsQuery,
  getSearchPreviewLocatorCandidates,
} from "@/api/lib/search/query";
import type { GlobalSearchResultType } from "@/api/lib/search/types";

type SearchPreviewQuery = {
  query: string;
  resultId: string;
  /**
   * What the client says the search showed for this hit: untrusted, used only
   * to find a place in the decision's text.
   */
  excerpt?: string | undefined;
  type: GlobalSearchResultType;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  accessibleWorkspaceIds: readonly SafeId<"workspace">[];
};

type SearchPreview =
  | {
      messages: SearchPreviewChatMessage[];
      type: "chat-messages";
    }
  | {
      /**
       * The start of a text that continues past the part a preview searches,
       * when that part does not hold the query's words. Plain text.
       */
      content: string;
      type: "beginning-only";
    }
  | {
      content: string;
      type: "highlighted-html";
    }
  | {
      content: string;
      type: "plain-text";
    };

type SearchPreviewChatMessage = {
  content: string;
  id: string;
  role: SearchPreviewChatRole;
};

type SearchPreviewChatMessageRow = {
  content: unknown;
  id: SafeId<"chatMessage">;
  isTarget: unknown;
  role: unknown;
};

type SearchPreviewChatRow = {
  generation_provenance: unknown;
  subjectDecisionId?: unknown;
  titleSource?: unknown;
  isTitleOnlyMatch: unknown;
  messages: SearchPreviewChatMessageRow[];
  title: unknown;
};

type SearchPreviewChatRole = "assistant" | "system" | "user";

const isSearchPreviewChatRole = (
  value: unknown,
): value is SearchPreviewChatRole =>
  value === "assistant" || value === "system" || value === "user";

const extractChatPreviewTextParts = (content: unknown): string[] => {
  const normalized = normalizeSearchableChatMessageContent(content);
  if (!normalized) {
    return [];
  }

  const textParts: string[] = [];
  for (const part of normalized.parts) {
    if (part.content.trim()) {
      textParts.push(part.content);
    }
  }

  const sourceDocuments = normalized.metadata.sourceDocuments;
  if (!sourceDocuments) {
    return textParts;
  }
  for (const sourceDocument of sourceDocuments) {
    if (!isNonNullObject(sourceDocument)) {
      continue;
    }
    for (const value of [
      sourceDocument.title,
      sourceDocument.mention,
      sourceDocument.kind,
    ]) {
      if (typeof value === "string" && value.trim()) {
        textParts.push(value);
      }
    }
  }
  return textParts;
};

const SEARCH_PREVIEW_BODY_CHARACTER_LIMIT =
  SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT -
  SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT -
  1;
const SEARCH_PREVIEW_NORMALIZED_SOURCE_CHARACTER_LIMIT = 100_000;
/** How much of a decision's stored text a preview takes into memory. */
const SEARCH_PREVIEW_STORED_TEXT_CHARACTER_LIMIT = 1_000_000;
/**
 * The database time one stored-text preview may use. A search it ends is
 * answered with the text's beginning.
 */
const SEARCH_PREVIEW_STORED_TEXT_TIMEOUT_MS = 300;

type PreviewTextConfig = {
  normalizeSourceContent: (text: SQL) => SQL;
  regconfig: SQL;
  useUnaccent: SQL;
};

type PreviewHeadlineOptions = PreviewTextConfig & {
  sourceContent: SQL;
  tsQuery: SQL;
};

type PreviewContentOptions = PreviewTextConfig & {
  body: SQL;
  passageContent: SQL | null;
  title: SQL;
  headlineTsQuery: SQL | null;
};

const normalizeSearchPreviewText = (text: SQL): SQL =>
  sql`unaccent(arabic_normalize(${text}))`;

const normalizeCaseLawPreviewText = (text: SQL): SQL => sql`
  CASE
    WHEN coalesce(clfc.use_unaccent, true)
    THEN unaccent(arabic_normalize(${text}))
    ELSE arabic_normalize(${text})
  END
`;

type PreviewMarkedTextOptions = {
  normalizedContent: SQL;
  regconfig: SQL;
  tsQuery: SQL;
};

const previewMarkedText = ({
  normalizedContent,
  regconfig,
  tsQuery,
}: PreviewMarkedTextOptions): SQL => sql`
  left(
    ts_headline(
      ${regconfig},
      ${normalizedContent},
      ${tsQuery},
      ${SEARCH_PREVIEW_HEADLINE_CONFIG}
    ),
    ${LIMITS.searchPreviewResponseCharacterLimit}
  )
`;

// PostgreSQL finds and marks passages in index-normalized text. The original
// bounded source travels beside it so readSearchPreview can restore the exact
// legal text around those markers before HTML rendering.
const previewHeadline = (options: PreviewHeadlineOptions) => sql`
    (
      SELECT json_build_object(
        'content',
        ${previewMarkedText({
          normalizedContent: sql`normalized_preview_source.content`,
          regconfig: options.regconfig,
          tsQuery: options.tsQuery,
        })},
        'sourceContent',
        preview_source.content,
        'normalizedSourceContent',
        normalized_preview_source.content,
        'useUnaccent',
        ${options.useUnaccent}
      )
      FROM (VALUES (${options.sourceContent})) AS preview_source(content)
      CROSS JOIN LATERAL (
        SELECT left(
          ${options.normalizeSourceContent(sql`preview_source.content`)},
          ${SEARCH_PREVIEW_NORMALIZED_SOURCE_CHARACTER_LIMIT}
        ) AS content
      ) normalized_preview_source
    ) AS preview
  `;

const previewUnhighlighted = (title: SQL, body: SQL) => sql`
  left(
    left(${title}, ${SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT})
      || ' ' ||
    left(${body}, ${SEARCH_PREVIEW_BODY_CHARACTER_LIMIT}),
    ${LIMITS.searchPreviewResponseCharacterLimit}
  )
`;

const previewContent = ({
  body,
  passageContent,
  normalizeSourceContent,
  regconfig,
  title,
  headlineTsQuery,
  useUnaccent,
}: PreviewContentOptions): SQL =>
  headlineTsQuery
    ? (() => {
        const boundedHead = sql`
          left(${title}, ${SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT})
            || ' ' ||
          left(${body}, ${SEARCH_PREVIEW_BODY_CHARACTER_LIMIT})
        `;
        return previewHeadline({
          normalizeSourceContent,
          regconfig,
          sourceContent: passageContent
            ? sql`coalesce(${passageContent}, ${boundedHead})`
            : boundedHead,
          tsQuery: headlineTsQuery,
          useUnaccent,
        });
      })()
    : sql`
        json_build_object(
          'content',
          ${previewUnhighlighted(title, body)},
          'sourceContent',
          NULL,
          'normalizedSourceContent',
          NULL,
          'useUnaccent',
          ${useUnaccent}
        ) AS preview
      `;

const previewTextFilter = (searchVector: SQL, tsQuery: SQL | null): SQL =>
  tsQuery ? sql`AND ${searchVector} @@ ${tsQuery}` : sql.empty();

const chatPreviewTargetMessageId = (tsQuery: SQL | null): SQL => {
  const latestMessageId = sql`
    SELECT latest.message_id
    FROM chat_message_search_documents latest
    WHERE latest.thread_id = cst.thread_id
    ORDER BY latest.created_at DESC, latest.message_id DESC
    LIMIT 1
  `;

  if (!tsQuery) {
    return latestMessageId;
  }

  return sql`
    SELECT coalesce(
      (
        SELECT matching.message_id
        FROM chat_message_search_documents matching
        WHERE matching.thread_id = cst.thread_id
          AND matching.tsv @@ ${tsQuery}
        ORDER BY
          ts_rank_cd(matching.tsv, ${tsQuery}) DESC,
          matching.created_at DESC,
          matching.message_id DESC
        LIMIT 1
      ),
      (${latestMessageId})
    )
  `;
};

const chatPreviewTitleOnlyMatch = (tsQuery: SQL | null): SQL =>
  tsQuery
    ? sql`
        (
          to_tsvector(
            'simple',
            unaccent(arabic_normalize(coalesce(t.title, '')))
          ) @@ ${tsQuery}
          AND NOT EXISTS (
            SELECT 1
            FROM chat_message_search_documents matching
            WHERE matching.thread_id = cst.thread_id
              AND matching.tsv @@ ${tsQuery}
          )
        ) AS "isTitleOnlyMatch"
      `
    : sql`false AS "isTitleOnlyMatch"`;

const chatPreviewMessages = (tsQuery: SQL | null): SQL => {
  const precedingLimit = tsQuery
    ? Math.ceil(LIMITS.searchChatPreviewMessageLimit / 2)
    : LIMITS.searchChatPreviewMessageLimit;
  const followingLimit = tsQuery
    ? LIMITS.searchChatPreviewMessageLimit - precedingLimit
    : 0;

  return sql`
    (
      WITH target AS (
        SELECT target_message.created_at, target_message.message_id
        FROM chat_message_search_documents target_message
        WHERE target_message.message_id = (${chatPreviewTargetMessageId(tsQuery)})
      ),
      preceding AS (
        SELECT
          candidate.message_id,
          candidate.role,
          candidate.created_at
        FROM chat_message_search_documents candidate
        CROSS JOIN target
        WHERE candidate.thread_id = cst.thread_id
          AND (candidate.created_at, candidate.message_id)
            <= (target.created_at, target.message_id)
        ORDER BY candidate.created_at DESC, candidate.message_id DESC
        LIMIT ${precedingLimit}
      ),
      following AS (
        SELECT
          candidate.message_id,
          candidate.role,
          candidate.created_at
        FROM chat_message_search_documents candidate
        CROSS JOIN target
        WHERE candidate.thread_id = cst.thread_id
          AND (candidate.created_at, candidate.message_id)
            > (target.created_at, target.message_id)
        ORDER BY candidate.created_at, candidate.message_id
        LIMIT ${followingLimit}
      ),
      nearby AS (
        SELECT * FROM preceding
        UNION ALL
        SELECT * FROM following
      )
      SELECT coalesce(
        json_agg(
          json_build_object(
            'id', nearby.message_id,
            'role', nearby.role,
            'content', message.content,
            'isTarget', nearby.message_id = target.message_id
          )
          ORDER BY nearby.created_at, nearby.message_id
        ),
        '[]'::json
      )
      FROM nearby
      CROSS JOIN target
      JOIN chat_messages message ON message.id = nearby.message_id
    ) AS messages
  `;
};

/** The decision row a case-law preview reads, under the alias its SQL names. */
const previewDecision = alias(publishedCaseLawDecisions, "d");

export const buildSearchPreviewQuery = ({
  query,
  resultId,
  type,
  organizationId,
  userId,
  accessibleWorkspaceIds,
}: SearchPreviewQuery): SQL => {
  const tsQuery = query.trim() ? buildSearchTsQuery(query) : null;
  const locatorTsQuery = query.trim()
    ? buildSearchPreviewLocatorTsQuery(query)
    : null;
  const workspaceScope = {
    accessibleWorkspaceIds,
    selectedWorkspaceIds: [],
  };

  switch (type) {
    case "matter":
      return sql`
        SELECT ${previewContent({
          body: sql`wsd.searchable_text`,
          headlineTsQuery: locatorTsQuery,
          normalizeSourceContent: normalizeSearchPreviewText,
          passageContent: sql`preview_passage.content`,
          regconfig: sql`'simple'::regconfig`,
          title: sql`wsd.title`,
          useUnaccent: sql`true`,
        })}
        FROM workspace_search_documents wsd
        ${previewPassageJoin({
          generation: sql`wsd.preview_generation`,
          locatorTsQuery,
          table: "matter",
          tenantFilter: sql`
            AND passage.organization_id = ${organizationId}
            AND passage.workspace_id = wsd.workspace_id
          `,
        })}
        WHERE wsd.workspace_id = ${resultId}
          AND wsd.organization_id = ${organizationId}
          ${previewTextFilter(sql`wsd.tsv`, tsQuery)}
          ${workspaceSearchDocumentsAccessSql({
            ...workspaceScope,
          })}
        LIMIT 1
      `;
    case "contact":
      return sql`
        SELECT ${previewContent({
          body: sql`csd.searchable_text`,
          headlineTsQuery: locatorTsQuery,
          normalizeSourceContent: normalizeSearchPreviewText,
          passageContent: sql`preview_passage.content`,
          regconfig: sql`'simple'::regconfig`,
          title: sql`csd.title`,
          useUnaccent: sql`true`,
        })}
        FROM contact_search_documents csd
        ${previewPassageJoin({
          generation: sql`csd.preview_generation`,
          locatorTsQuery,
          table: "contact",
          tenantFilter: sql`AND passage.organization_id = ${organizationId}`,
        })}
        WHERE csd.contact_id = ${resultId}
          AND csd.organization_id = ${organizationId}
          ${previewTextFilter(sql`csd.tsv`, tsQuery)}
          ${contactWorkspaceAccessSql({
            organizationId,
            ...workspaceScope,
          })}
        LIMIT 1
      `;
    case "case-law":
      // A point read by id. The hit came from the corpus search engine, whose
      // matching (an any-word top-up, legal alternatives) is not this
      // tsquery's, so the decision is not asked to match it again; the query
      // still picks the passage the preview opens on.
      return sql`
        SELECT ${previewContent({
          body: sql`clsd.searchable_text`,
          headlineTsQuery: locatorTsQuery,
          normalizeSourceContent: normalizeCaseLawPreviewText,
          passageContent: sql`preview_passage.content`,
          regconfig: sql`clsd.regconfig::regconfig`,
          title: sql`clsd.title`,
          useUnaccent: sql`coalesce(clfc.use_unaccent, true)`,
        })}
        FROM case_law_search_documents clsd
        JOIN case_law_published_decisions d ON d.id = clsd.decision_id
        LEFT JOIN case_law_fts_configs clfc ON clfc.language = clsd.language
        ${publicCaseLawDecisionJoin}
        ${previewPassageJoin({
          generation: sql`clsd.preview_generation`,
          locatorTsQuery,
          parentFilter: sql`passage.decision_id = clsd.decision_id`,
          table: "case-law",
        })}
        WHERE clsd.decision_id = ${resultId}
          -- The copy is read from the text: none is shown while it is not.
          AND ${decisionTextReadableSql(previewDecision)}
        LIMIT 1
      `;
    case "chat": {
      // Search admits chat hits on positive terms before projecting withdrawn
      // text away, so a negated term in a masked title cannot hide a hit here.
      const candidateTsQuery = query.trim()
        ? buildSearchCandidateTsQuery(query)
        : null;
      // The title is read from the thread row with its provenance, never from
      // the index document, which can trail a rename.
      return sql`
        SELECT
          t.title,
          t.subject_decision_id AS "subjectDecisionId",
          t.title_source AS "titleSource",
          t.generation_provenance,
          ${chatPreviewTitleOnlyMatch(tsQuery)},
          ${chatPreviewMessages(locatorTsQuery)}
        FROM chat_thread_search_documents cst
        JOIN chat_threads t ON t.id = cst.thread_id
        WHERE cst.thread_id = ${resultId}
          AND cst.preview_generation =
            ${CHAT_SEARCH_DISPLAY_METADATA_GENERATION}::uuid
          ${previewTextFilter(sql`cst.tsv`, candidateTsQuery)}
          AND ${chatThreadScopeSql({
            userId,
            organizationId,
            accessibleWorkspaceIds,
            selectedWorkspaceIds: [],
          })}
        LIMIT 1
      `;
    }
    case "document":
    case "folder":
    case "task":
    case "message":
    case "link":
      return sql`
        SELECT ${previewContent({
          body: sql`sd.searchable_text`,
          headlineTsQuery: locatorTsQuery,
          normalizeSourceContent: normalizeSearchPreviewText,
          passageContent: sql`preview_passage.content`,
          regconfig: sql`coalesce(sd.language, 'simple')::regconfig`,
          title: sql`sd.title`,
          useUnaccent: sql`true`,
        })}
        FROM search_documents sd
        ${previewPassageJoin({
          generation: sql`sd.preview_generation`,
          locatorTsQuery,
          table: "document",
          tenantFilter: sql`
            AND passage.organization_id = ${organizationId}
            AND passage.workspace_id = sd.workspace_id
          `,
        })}
        WHERE sd.entity_id = ${resultId}
          AND sd.kind = ${type}
          AND sd.organization_id = ${organizationId}
          ${previewTextFilter(sql`sd.tsv`, tsQuery)}
          ${searchDocumentsAccessSql({
            ...workspaceScope,
          })}
        LIMIT 1
      `;
    default: {
      (type) satisfies never;
      return panic(`Unhandled type: ${String(type)}`);
    }
  }
};

type SearchPreviewRow =
  | {
      content: string;
      normalizedSourceContent: null;
      sourceContent: null;
      useUnaccent: boolean;
    }
  | {
      content: string;
      normalizedSourceContent: string;
      sourceContent: string;
      useUnaccent: boolean;
    };

const isSearchPreviewRow = (value: unknown): value is SearchPreviewRow =>
  typeof value === "object" &&
  value !== null &&
  "content" in value &&
  typeof value.content === "string" &&
  "sourceContent" in value &&
  "normalizedSourceContent" in value &&
  ((typeof value.sourceContent === "string" &&
    typeof value.normalizedSourceContent === "string") ||
    (value.sourceContent === null && value.normalizedSourceContent === null)) &&
  "useUnaccent" in value &&
  typeof value.useUnaccent === "boolean";

type CaseLawDecisionTextSource = {
  owner: CaseLawPayloadOwner;
  fulltext: string | null;
  textS3Key: string | null;
  contentHash: string | null;
};

/** What a read of a decision's flat text found. */
export type CaseLawDecisionText =
  /** The text itself: the stored object's, or the row's own when it names none. */
  | { type: "read"; text: string }
  /** The row names no stored text and holds none. */
  | { type: "absent" }
  /**
   * The row names a stored text that was not read. The row's older copy may
   * still show a reader something; it is no proof of what the text says now.
   */
  | {
      type: "unread";
      reason: "object_unavailable" | "storage_off";
      rowCopy: string | null;
    }
  /** The row or the store refuses the text; no copy of it may be used. */
  | { type: "withheld" };

/**
 * A published decision's flat text wherever its corpus storage keeps it: the
 * Postgres column, or, once storage is canonical, the stored text object (the
 * column then stays NULL). The same read the decision reader's text fallback
 * makes; the corpus module loads on first use, so the search routes do not
 * pull the object-storage graph in for every other result type.
 */
export const readCaseLawDecisionText = async (
  { owner, fulltext, textS3Key, contentHash }: CaseLawDecisionTextSource,
  {
    storageMode = corpusStorageMode(),
    readStoredText,
  }: {
    storageMode?: CorpusStorageMode;
    /** The stored text object's read; the corpus reader when omitted. */
    readStoredText?: (textS3Key: string) => Promise<string>;
  } = {},
): Promise<Result<CaseLawDecisionText, UnhandledException>> => {
  const { caseLawPayloadDenial } =
    await import("@/api/lib/case-law/payload-read-authority");
  if (caseLawPayloadDenial(owner) !== null) {
    return Result.ok({ type: "withheld" });
  }
  if (textS3Key === null) {
    return Result.ok(
      fulltext === null ? { type: "absent" } : { type: "read", text: fulltext },
    );
  }
  if (storageMode === "off") {
    return Result.ok({
      type: "unread",
      reason: "storage_off",
      rowCopy: fulltext,
    });
  }
  if (contentHash === null) {
    return Result.ok({
      type: "unread",
      reason: "object_unavailable",
      rowCopy: fulltext,
    });
  }
  const { readAdmittedCaseLawPayload } =
    await import("@/api/lib/case-law/payload-read-admission");
  const { readCorpusPayloadOrFallback } =
    await import("@/api/lib/legal-search/corpus-storage");
  return await Result.tryPromise(async (): Promise<CaseLawDecisionText> => {
    const served = { byRow: false };
    const text = await readCorpusPayloadOrFallback({
      documentId: owner.decisionId,
      key: textS3Key,
      step: "searchPreview.decisionText",
      read: async () =>
        await readAdmittedCaseLawPayload(
          owner,
          async ({ readCorpusText }) =>
            await (readStoredText ?? readCorpusText)(textS3Key),
        ),
      fallback: () => {
        served.byRow = true;
        return fulltext;
      },
      whenUnserved: "absent",
    });
    if (text === null) {
      return { type: "withheld" };
    }
    return served.byRow
      ? { type: "unread", reason: "object_unavailable", rowCopy: text }
      : { type: "read", text };
  });
};

/** What a preview may show of the text: the row's copy when the object is out of reach. */
const previewableText = (text: CaseLawDecisionText): string => {
  switch (text.type) {
    case "read":
      return text.text;
    case "unread":
      return text.rowCopy ?? "";
    case "absent":
    case "withheld":
      return "";
    default:
      text satisfies never;
      return panic("Unhandled decision text outcome");
  }
};

/**
 * The published, redistributable decision a case-law hit names, as `d`. Same
 * gate as the projection read.
 */
export const buildCaseLawDecisionPreviewQuery = (resultId: string): SQL => sql`
  SELECT
    d.id,
    d.case_number,
    d.court,
    d.ecli,
    ARRAY(
      SELECT identifier.value
      FROM case_law_decision_identifiers identifier
      WHERE identifier.decision_id = d.id
      ORDER BY identifier.type, identifier.value
    ) AS identifiers,
    -- No text is previewed while the decision's text is not shown.
    ${whileDecisionTextShownSql(previewDecision, sql<string>`left(d.fulltext, ${SEARCH_PREVIEW_STORED_TEXT_CHARACTER_LIMIT + 1})`)} AS fulltext,
    ${whileDecisionTextShownSql(previewDecision, sql<string>`d.text_s3_key`)} AS text_s3_key,
    d.content_hash,
    d.updated_at::text AS payload_generation,
    d.redacted_at::text AS redacted_at,
    d.text_withdrawn_at::text AS text_withdrawn_at
  FROM case_law_published_decisions d
  ${publicCaseLawDecisionJoin}
  WHERE d.id = ${resultId}
  LIMIT 1
`;

type StoredTextPreviewOptions = {
  passages: readonly SearchPreviewPassage[];
  query: string;
};

/**
 * The first passage that matches, marked. Locating and marking parse the text
 * under one rule, the locator query's own, so the marks depend on no language
 * setting.
 */
const buildStoredTextPreviewQuery = ({
  passages,
  query,
}: StoredTextPreviewOptions): SQL => {
  const locatorTsQuery = buildSearchPreviewLocatorTsQuery(query);
  return sql`
    SELECT
      preview_passage.ordinal,
      ${previewMarkedText({
        normalizedContent: sql`preview_passage.content`,
        regconfig: sql`'simple'::regconfig`,
        tsQuery: locatorTsQuery,
      })} AS content,
      preview_passage.content AS normalized_source_content
    FROM (VALUES (1)) AS request
    ${storedTextPassageJoin({ locatorTsQuery, passages })}
  `;
};

const nullableText = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const isNullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isTextArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

type SearchPreviewDependencies = {
  readDecision?: StoredTextStatementRunner;
  readCaseLawText?: (
    source: CaseLawDecisionTextSource,
  ) => ReturnType<typeof readCaseLawDecisionText>;
  /** The search provider, `LEGAL_SEARCH_PROVIDER` when absent. */
  provider?: LegalSearchEngine;
  runStoredTextStatement?: StoredTextStatementRunner;
};

/** Runs the one statement that searches a decision's passages. */
type StoredTextStatementRunner = (
  statement: SQL,
) => Promise<Record<string, unknown>[]>;

/**
 * The passages are public text, so the read-only role of the public corpus
 * searches them, under this preview's own deadline.
 */
export const runStoredTextStatementReadOnly: StoredTextStatementRunner = async (
  statement,
) => {
  const { caseLawPublicReadDb } =
    await import("@/api/lib/case-law-public-read-db");
  return await caseLawPublicReadDb(
    async (tx) =>
      await withTightenedSharedStatementTimeout(
        tx,
        SEARCH_PREVIEW_STORED_TEXT_TIMEOUT_MS,
        async () => await tx.execute(statement, "objects"),
      ),
  );
};

type StoredTextMatch =
  | { type: "matched"; preview: SearchPreviewRow }
  | { type: "no-match" }
  | { type: "timed-out" };

const readStoredTextMatch = async (
  options: StoredTextPreviewOptions,
  run: StoredTextStatementRunner,
): Promise<Result<StoredTextMatch, UnhandledException>> => {
  const rows = await Result.tryPromise(
    async () => await run(buildStoredTextPreviewQuery(options)),
  );
  if (rows.isErr()) {
    return isPgStatementTimeout(rows.error)
      ? Result.ok({ type: "timed-out" })
      : rows;
  }
  const row = rows.value.at(0);
  if (row === undefined) {
    return Result.ok({ type: "no-match" });
  }
  const passage = options.passages.find(
    ({ ordinal }) => ordinal === row["ordinal"],
  );
  const preview = {
    content: row["content"],
    normalizedSourceContent: row["normalized_source_content"],
    sourceContent: passage?.content,
    useUnaccent: true,
  };
  return isSearchPreviewRow(preview)
    ? Result.ok({ type: "matched", preview })
    : panic("Case-law preview returned an unknown passage");
};

const renderSearchPreviewRow = (preview: SearchPreviewRow): SearchPreview => {
  if (preview.sourceContent === null) {
    return { type: "plain-text", content: preview.content };
  }
  return {
    type: "highlighted-html",
    content: escapeAndHighlight(
      restoreOriginalSearchPreview({
        headline: preview.content,
        maxLength: LIMITS.searchPreviewResponseCharacterLimit,
        normalizedSource: preview.normalizedSourceContent,
        source: preview.sourceContent,
        useUnaccent: preview.useUnaccent,
      }),
    ),
  };
};

/**
 * Previews a case-law hit from the decision itself: its heading and, with a
 * query, the passage of its stored text the query's words are marked in.
 * This is the preview of every hit the corpus engine returns, and of one the
 * Postgres projection does not hold yet.
 */
const readCaseLawDecisionPreview = async (
  input: SearchPreviewQuery,
  {
    readDecision = runStoredTextStatementReadOnly,
    readCaseLawText = readCaseLawDecisionText,
    runStoredTextStatement = runStoredTextStatementReadOnly,
  }: SearchPreviewDependencies,
): Promise<Result<SearchPreview | null, UnhandledException>> => {
  const rows = await readDecision(
    buildCaseLawDecisionPreviewQuery(input.resultId),
  );
  const row = rows.at(0);
  if (row === undefined) {
    return Result.ok(null);
  }
  const id = row["id"];
  const caseNumber = row["case_number"];
  const court = row["court"];
  const identifiers = row["identifiers"];
  const generation = row["payload_generation"];
  const redactedAt = row["redacted_at"];
  const textWithdrawnAt = row["text_withdrawn_at"];
  if (
    typeof id !== "string" ||
    typeof caseNumber !== "string" ||
    typeof court !== "string" ||
    !isTextArray(identifiers)
  ) {
    return panic("Case-law preview is missing its selected identity");
  }
  if (
    typeof generation !== "string" ||
    !isNullableText(redactedAt) ||
    !isNullableText(textWithdrawnAt)
  ) {
    return panic("Case-law preview is missing its selected visibility state");
  }
  const { caseLawPayloadOwnerFromRow } =
    await import("@/api/lib/case-law/payload-read-admission");
  const text = await readCaseLawText({
    owner: caseLawPayloadOwnerFromRow({
      decisionId: id,
      generation,
      redactedAt,
      textWithdrawnAt,
    }),
    fulltext: nullableText(row["fulltext"]),
    textS3Key: nullableText(row["text_s3_key"]),
    contentHash: nullableText(row["content_hash"]),
  });
  if (text.isErr()) {
    return text;
  }
  const title = caseLawSearchTitle({ caseNumber, court });
  const storedText = previewableText(text.value);
  // Postgres text holds no NUL, which a stored object may carry.
  const body = storedText
    .slice(0, SEARCH_PREVIEW_STORED_TEXT_CHARACTER_LIMIT)
    .replaceAll("\u0000", " ")
    .toWellFormed();
  if (body.trim().length === 0) {
    return Result.ok({ type: "plain-text", content: title });
  }
  const searchableText = caseLawSearchableText({
    caseNumber,
    court,
    ecli: nullableText(row["ecli"]),
    identifiers,
    text: body,
  });
  const beginning = `${title} ${searchableText}`
    .slice(0, LIMITS.searchPreviewResponseCharacterLimit)
    .toWellFormed();
  if (!input.query.trim()) {
    return Result.ok({ type: "plain-text", content: beginning });
  }
  const { coverage, passages } = cutStoredTextPassages({
    excerpt: input.excerpt,
    text: searchableText,
    title,
  });
  const match = await readStoredTextMatch(
    {
      passages,
      query: input.query,
    },
    runStoredTextStatement,
  );
  if (match.isErr()) {
    return match;
  }
  switch (match.value.type) {
    case "matched":
      return Result.ok(renderSearchPreviewRow(match.value.preview));
    case "timed-out":
      return Result.ok({ type: "beginning-only", content: beginning });
    case "no-match":
      return Result.ok({
        type:
          coverage === "whole" &&
          storedText.length <= SEARCH_PREVIEW_STORED_TEXT_CHARACTER_LIMIT
            ? "plain-text"
            : "beginning-only",
        content: beginning,
      });
    default:
      match.value satisfies never;
      return panic("Unhandled stored text match");
  }
};

// The scoped role sees the projection passages. Only the public reader
// sees aliases, so check the returned hit there before serving it.
const projectedTextShown = async (
  id: string,
  { readDecision = runStoredTextStatementReadOnly }: SearchPreviewDependencies,
) =>
  (
    await readDecision(sql`SELECT 1 FROM case_law_published_decisions d
  WHERE d.id = ${id} AND ${decisionTextShownSql(previewDecision)}`)
  ).length > 0;

/** Preview of one search hit, read on the request's scoped handle. */
export const readSearchPreview = async (
  input: SearchPreviewQuery,
  scopedDb: ScopedDb,
  dependencies: SearchPreviewDependencies = {},
): Promise<
  Result<
    SearchPreview | null,
    ArtefactProvenanceDecodeError | UnhandledException
  >
> => {
  if (input.type === "chat") {
    const rows = await scopedDb(
      async (tx) =>
        await tx.execute<SearchPreviewChatRow>(
          buildSearchPreviewQuery(input),
          "objects",
        ),
    );
    const row = rows.at(0);
    if (!row) {
      return Result.ok(null);
    }

    const provenance = decodeRawThreadArtefactProvenance(row);
    if (provenance.isErr()) {
      return Result.err(provenance.error);
    }
    if (!Array.isArray(row.messages)) {
      return Result.ok(null);
    }
    const withdrawal = await readWithdrawnCopyProjection({ values: row });
    const subject =
      typeof row.subjectDecisionId === "string" ? row.subjectDecisionId : null;
    const titleMarker = withdrawal.threadTitleMarker({
      title: row.title,
      titleSource: row.titleSource,
      subjectDecisionId: subject?.toLowerCase() ?? null,
      ...provenance.value,
      messages: row.messages,
    });
    // A withdrawn title replaces only the title: message matches keep their
    // message-level projection.
    if (row.isTitleOnlyMatch === true) {
      if (titleMarker !== null) {
        return Result.ok({ type: "plain-text", content: titleMarker });
      }
      if (typeof row.title === "string") {
        const title = row.title.trim();
        if (title) {
          return Result.ok({ type: "plain-text", content: title });
        }
      }
    }

    const candidates: (SearchPreviewChatMessage & {
      isTarget: boolean;
      position: number;
    })[] = [];
    for (const [position, rawMessage] of row.messages.entries()) {
      if (!isSearchPreviewChatRole(rawMessage.role)) {
        continue;
      }
      const marker =
        rawMessage.role === "user"
          ? null
          : withdrawal.marker(rawMessage.content, subject);
      const textParts =
        marker === null
          ? extractChatPreviewTextParts(rawMessage.content)
          : [marker];
      if (textParts.length === 0) {
        continue;
      }
      candidates.push({
        content: textParts.join("\n\n"),
        id: rawMessage.id,
        isTarget: rawMessage.isTarget === true,
        position,
        role: rawMessage.role,
      });
    }

    const targetIndex = candidates.findIndex(({ isTarget }) => isTarget);
    const targetCandidate =
      targetIndex === -1 ? undefined : candidates.at(targetIndex);
    const orderedCandidates =
      targetCandidate === undefined
        ? candidates
        : [
            targetCandidate,
            ...Array.from({ length: candidates.length - 1 }).flatMap(
              (_, offset) => {
                const distance = offset + 1;
                const beforeIndex = targetIndex - distance;
                return [
                  beforeIndex < 0 ? undefined : candidates.at(beforeIndex),
                  candidates.at(targetIndex + distance),
                ].flatMap((candidate) => (candidate ? [candidate] : []));
              },
            ),
          ];

    // The position is the sort key, not part of the payload, so it rides
    // beside each message rather than inside it.
    const messages: { position: number; message: SearchPreviewChatMessage }[] =
      [];
    const locatorCandidates = getSearchPreviewLocatorCandidates(input.query);
    let remainingCharacters = Math.max(
      0,
      LIMITS.searchPreviewResponseCharacterLimit,
    );
    for (const candidate of orderedCandidates) {
      if (remainingCharacters <= 0) {
        break;
      }
      const content = candidate.isTarget
        ? truncateSearchPreviewAroundCandidates({
            candidates: locatorCandidates,
            maxLength: remainingCharacters,
            source: candidate.content,
          })
        : candidate.content.slice(0, remainingCharacters);
      messages.push({
        position: candidate.position,
        message: { content, id: candidate.id, role: candidate.role },
      });
      remainingCharacters -= content.length;
    }

    return Result.ok({
      type: "chat-messages",
      messages: messages
        .toSorted((first, second) => first.position - second.position)
        .map((entry) => entry.message),
    });
  }

  // A projection the provider does not search is not maintained either: a row
  // left in it can lack the decision's text or hold a former one.
  if (
    input.type === "case-law" &&
    !maintainsPgFtsProjection(dependencies.provider)
  ) {
    return await readCaseLawDecisionPreview(input, dependencies);
  }

  const rows = await scopedDb(
    async (tx) => await tx.execute(buildSearchPreviewQuery(input), "objects"),
  );
  const preview = rows.at(0)?.["preview"];
  if (!isSearchPreviewRow(preview)) {
    return input.type === "case-law"
      ? await readCaseLawDecisionPreview(input, dependencies)
      : Result.ok(null);
  }
  if (
    input.type === "case-law" &&
    !(await projectedTextShown(input.resultId, dependencies))
  ) {
    return Result.ok(null);
  }
  return Result.ok(renderSearchPreviewRow(preview));
};
