import { panic, Result } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import { GLOBAL_SEARCH_CHAT_COVERAGE } from "@stll/api-contract/search";
import type { GlobalSearchChatCoverage } from "@stll/api-contract/search";

import type { Transaction } from "@/api/db/types";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { decodeRawThreadArtefactProvenance } from "@/api/lib/chat/artefact-provenance";
import { LIMITS } from "@/api/lib/limits";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

import {
  chatSearchSegmentsVectorSql,
  extractMessageSearchText,
} from "./chat-search-text";
import { TS_HEADLINE_CONFIG } from "./highlight";
import { globalSearchCursorSql } from "./pagination";
import type { GlobalSearchCursor, SearchRankingTier } from "./pagination";
import { searchTitleTierSql } from "./search-ranking";

export type ChatSearchCandidateRow = Record<string, unknown> & {
  id: string;
  generation_provenance: unknown;
  score: number;
  tier: SearchRankingTier;
};
export type ChatCandidateRead = {
  rows: ChatSearchCandidateRow[];
  coverage: GlobalSearchChatCoverage;
};
type ReadChatCandidateBatchesOptions = {
  readBatch: (
    cursor: GlobalSearchCursor | null,
  ) => Promise<ChatSearchCandidateRow[]>;
};

const hasOverflowingSource = (row: ChatSearchCandidateRow) => {
  const messages = row["source_messages"];
  return (
    Array.isArray(messages) &&
    messages.some(
      (message: unknown) => isRecord(message) && message["overflow"] === true,
    )
  );
};

/**
 * Reads the candidate window ranking may spend work on. A thread past the
 * source limit ranks on its admitted prefix, and a window past the batch or
 * byte limit keeps the threads already read: exhausting a chat budget narrows
 * chat results and never reaches the other result types. Every page of one
 * query reads this window from its start, so its order stays stable, and
 * `coverage` says when the ranking did not see all of the matching text.
 */
export const readChatCandidateBatches = async ({
  readBatch,
}: ReadChatCandidateBatchesOptions): Promise<ChatCandidateRead> => {
  const rows: ChatSearchCandidateRow[] = [];
  let cursor: GlobalSearchCursor | null = null;
  let bytes = 0;
  let coverage: GlobalSearchChatCoverage = GLOBAL_SEARCH_CHAT_COVERAGE.COMPLETE;
  for (let round = 0; round < LIMITS.searchChatCandidateBatchesMax; round++) {
    const batch = await readBatch(cursor);
    const page = batch.slice(0, LIMITS.searchChatCandidateThreadsMax);
    for (const row of page) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > LIMITS.searchChatCandidateBytesMax) {
        return { rows, coverage: GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL };
      }
      rows.push(row);
      if (hasOverflowingSource(row)) {
        coverage = GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL;
      }
    }
    if (batch.length <= LIMITS.searchChatCandidateThreadsMax) {
      return { rows, coverage };
    }
    const last =
      page.at(-1) ?? panic("A full candidate batch must have a final row");
    cursor = {
      tier: last.tier,
      score: last.score,
      id: `chat:${last.id}`,
      seen: 0,
    };
  }
  return { rows, coverage: GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL };
};
type ProjectChatCandidatesOptions = {
  database: Pick<Transaction, "execute">;
  rows: ChatSearchCandidateRow[];
  query: string;
  /** The parsed typed text; null when nothing was typed. */
  tsQuery: SQL | null;
  cursor: GlobalSearchCursor | null;
  limit: number;
};

/** Ranks and previews only admitted source text from a bounded candidate window. */
export const projectChatSearchCandidates = async ({
  database,
  rows: candidates,
  query,
  tsQuery,
  cursor,
  limit,
}: ProjectChatCandidatesOptions) => {
  if (candidates.length === 0) {
    return Result.ok([]);
  }
  const rows = [];
  for (const row of candidates) {
    const provenance = decodeRawThreadArtefactProvenance(row);
    if (provenance.isErr()) {
      return Result.err(provenance.error);
    }
    rows.push({ row, provenance: provenance.value });
  }
  const projection = await readWithdrawnCopyProjection({ values: candidates });
  const admitted = rows.map(({ row, provenance }) => {
    const subject =
      typeof row["subject_decision_id"] === "string"
        ? row["subject_decision_id"]
        : null;
    const titleMarker = projection.threadTitleMarker({
      title: row["title"],
      titleSource: row["title_source"],
      subjectDecisionId: subject?.toLowerCase() ?? null,
      ...provenance,
      source_messages: row["source_messages"],
    });
    const title = titleMarker === null ? String(row["title"]) : "";
    const messages = isUnknownArray(row["source_messages"])
      ? row["source_messages"]
      : [];
    // Retained neighbours share positions; a withdrawn slot starts a new segment.
    const segments: string[] = [];
    let parts = [title];
    for (const message of messages) {
      // Overflow slots carry no source text, so they cannot rank or preview.
      if (!isRecord(message) || message["overflow"] === true) {
        continue;
      }
      if (
        message["role"] !== "user" &&
        projection.marker(message["content"], subject) !== null
      ) {
        segments.push(parts.join(" "));
        parts = [];
        continue;
      }
      parts.push(extractMessageSearchText(message["content"]));
    }
    segments.push(parts.join(" "));
    return {
      id: row.id,
      title,
      segments,
      updated_at: row["updated_at"],
    };
  });
  const ranked = await database.execute<{
    id: string;
    score: number;
    tier: SearchRankingTier;
    headline: string | null;
  }>(sql`
    WITH source AS (
      SELECT *, ${chatSearchSegmentsVectorSql(sql`segments`)} AS tsv
      FROM jsonb_to_recordset(${JSON.stringify(admitted)}::text::jsonb)
        AS r(id text, title text, segments jsonb, updated_at timestamptz)
    ), ranked AS (
    SELECT id,
      ${searchTitleTierSql(sql`title`, query)} AS tier,
      ${tsQuery === null ? sql`extract(epoch from updated_at)::float8 * 1000` : sql`ts_rank(tsv, ${tsQuery})::float8`} AS score,
      ${tsQuery === null ? sql`NULL::text` : sql`ts_headline('public.stella_unaccent'::regconfig, left(array_to_string(ARRAY(SELECT value FROM jsonb_array_elements_text(segments) WITH ORDINALITY AS segment(value, ordinal) ORDER BY ordinal LIMIT ${LIMITS.searchChatCandidateSourceMessagesMax + 1}), ' '), ${LIMITS.searchHeadlineDocumentMaxChars}), ${tsQuery}, ${TS_HEADLINE_CONFIG})`} AS headline
    FROM source
    WHERE ${tsQuery === null ? sql`true` : sql`tsv @@ ${tsQuery}`}
    )
    SELECT id, tier, score, headline FROM ranked
    WHERE TRUE
      ${globalSearchCursorSql({ cursor, tier: sql`tier`, score: sql`score`, id: sql`'chat:' || id` })}
    ORDER BY tier DESC, score DESC, id COLLATE "C" DESC
    LIMIT ${limit}
  `);
  const byId = new Map(ranked.map((row) => [row.id, row]));
  return Result.ok(
    rows.flatMap(({ row, provenance }) => {
      const safe = byId.get(row.id);
      if (safe === undefined) {
        return [];
      }
      const subject =
        typeof row["subject_decision_id"] === "string"
          ? row["subject_decision_id"]
          : null;
      const titleMarker = projection.threadTitleMarker({
        title: row["title"],
        titleSource: row["title_source"],
        subjectDecisionId: subject?.toLowerCase() ?? null,
        ...provenance,
        source_messages: row["source_messages"],
      });
      return [
        {
          ...row,
          title: titleMarker ?? row["title"],
          score: safe.score,
          tier: safe.tier,
          headline: safe.headline,
        },
      ];
    }),
  );
};
