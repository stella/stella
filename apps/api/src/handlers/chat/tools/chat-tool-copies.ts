import { Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import type { ChatMessageRole } from "@/api/handlers/chat/types";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import type { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { typedPgArray } from "@/api/lib/search/sql";

export type ReadChatToolCopies = typeof readWithdrawnCopyProjection;

/**
 * The withdrawal projection for the decisions a batch of persisted chat rows
 * names, as every other chat reader applies it. An unreadable status is an
 * error for the tool call: no row leaves unchecked.
 */
export const readChatToolCopyProjection = async ({
  readCopies,
  rows,
  subjectDecisionIds,
  message,
}: {
  readCopies: ReadChatToolCopies;
  rows: readonly unknown[];
  subjectDecisionIds: readonly (string | null | undefined)[];
  message: string;
}): Promise<Result<WithdrawnCopyProjection, ChatToolError>> => {
  const decisionIds = subjectDecisionIds.filter(
    (id): id is string => typeof id === "string",
  );
  return await Result.tryPromise({
    try: async () => await readCopies({ values: rows, decisionIds }),
    catch: (cause) =>
      new ChatToolError({ kind: "server-defect", message, cause }),
  });
};

type ChatToolCopyRow = {
  role: ChatMessageRole;
  content: unknown;
  /** `indexedDecisionIdsSql`: the decisions its search document names. */
  indexedDecisionIds: readonly string[];
  subjectDecisionId: string | null;
};

/** A decision id as a message's text carries it, in a link or a marker. */
export const DECISION_ID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/**
 * Every decision identifier found in the hit's search document, for a
 * search over `chat_message_search_documents d`. The excerpt is cut from
 * that document, which is refreshed after a message's content changes and so
 * can still hold the earlier text; the cut can also end inside a link,
 * leaving an identifier the reader no longer recognises. A hit is admitted
 * only when no identifier found here names a decision that may not be shown.
 * Like the rest of the copy projection, this recognises a decision by its
 * identifier, not by its case number or citation text.
 */
export const indexedDecisionIdsSql = (): SQL<string[]> =>
  sql<
    string[]
  >`ARRAY(SELECT DISTINCT lower(u.found[1]) FROM regexp_matches(d.searchable_text, ${DECISION_ID_PATTERN}, 'g') AS u(found))`;

/**
 * Whether a search hit may match and preview: a user's own words always may;
 * an assistant or tool copy that names a withdrawn decision, or sits in a
 * thread about one, does not take part at all, so its text cannot surface
 * through a query either.
 */
const admitsChatToolCopy = (
  projection: WithdrawnCopyProjection,
  row: ChatToolCopyRow,
): boolean =>
  row.role === "user" ||
  projection.marker(
    [row.content, { indexedDecisionIds: row.indexedDecisionIds }],
    row.subjectDecisionId,
  ) === null;

/** How many ranked candidates a search reads for each hit it may return. */
export const CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT = 4;

type CollectAdmittedChatHitsOptions<Row extends ChatToolCopyRow> = {
  limit: number;
  readCopies: ReadChatToolCopies;
  message: string;
  /** The best `count` candidates, in rank order. */
  readCandidates: (
    count: number,
  ) => Promise<Result<readonly Row[], ChatToolError>>;
};

/**
 * The first `limit` hits that may be shown, in rank order. One read takes
 * `limit` times `CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT` ranked candidates and
 * hidden ones are left out before the page is cut, so they neither take a
 * visible hit's place nor change how many come back. `candidates` is every
 * row read, hidden ones included, and `projection` covers all of them.
 */
export const collectAdmittedChatHits = async <Row extends ChatToolCopyRow>({
  limit,
  readCopies,
  message,
  readCandidates,
}: CollectAdmittedChatHitsOptions<Row>): Promise<
  Result<
    {
      hits: Row[];
      candidates: readonly Row[];
      projection: WithdrawnCopyProjection;
    },
    ChatToolError
  >
> => {
  const candidates = await readCandidates(
    limit * CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT,
  );
  if (Result.isError(candidates)) {
    return candidates;
  }
  const projection = await readChatToolCopyProjection({
    readCopies,
    rows: candidates.value,
    subjectDecisionIds: candidates.value.map((row) => row.subjectDecisionId),
    message,
  });
  if (Result.isError(projection)) {
    return projection;
  }
  return Result.ok({
    hits: candidates.value
      .filter((row) => admitsChatToolCopy(projection.value, row))
      .slice(0, limit),
    candidates: candidates.value,
    projection: projection.value,
  });
};

type ReadHiddenSubjectDecisionIdsOptions = {
  readCopies: ReadChatToolCopies;
  message: string;
  /**
   * Subject decisions of the chats in scope, at most
   * `LIMITS.chatHistorySearchSubjectDecisionsMax`, most recently active first.
   */
  readSubjects: () => Promise<Result<readonly string[], ChatToolError>>;
};

/**
 * The subject decisions in scope that are no longer published, read before
 * a ranked search so `hiddenSubjectRowsSql` leaves their chats' assistant
 * and tool rows out of the ranking itself. A chat past the read's bound is
 * still left out per hit by `collectAdmittedChatHits`.
 */
export const readHiddenSubjectDecisionIds = async ({
  readCopies,
  message,
  readSubjects,
}: ReadHiddenSubjectDecisionIdsOptions): Promise<
  Result<readonly string[], ChatToolError>
> => {
  const subjects = await readSubjects();
  if (Result.isError(subjects) || subjects.value.length === 0) {
    return subjects;
  }
  const projection = await readChatToolCopyProjection({
    readCopies,
    rows: [],
    subjectDecisionIds: subjects.value,
    message,
  });
  if (Result.isError(projection)) {
    return projection;
  }
  return Result.ok(
    subjects.value.filter((id) => projection.value.marker(null, id) !== null),
  );
};

/**
 * Leaves out the assistant and tool rows of chats about a hidden decision,
 * for a search over `chat_message_search_documents d` joined to
 * `chat_threads t`.
 */
export const hiddenSubjectRowsSql = (hidden: readonly string[]): SQL =>
  hidden.length === 0
    ? sql``
    : sql`AND (d.role = 'user' OR t.subject_decision_id IS NULL OR NOT (t.subject_decision_id = ANY(${typedPgArray(hidden, "uuid")})))`;

type WidenChatToolCopyProjectionOptions = {
  readCopies: ReadChatToolCopies;
  /** The rows the projection already covers, read again as they are. */
  rows: readonly ChatToolCopyRow[];
  /** Decisions named outside those rows. */
  decisionIds: readonly string[];
  message: string;
};

/**
 * One projection over a batch of rows and decisions named elsewhere: the
 * union of both, so widening a projection never drops what the rows name
 * (their content, titles and subjects).
 */
export const widenChatToolCopyProjection = async ({
  readCopies,
  rows,
  decisionIds,
  message,
}: WidenChatToolCopyProjectionOptions): Promise<
  Result<WithdrawnCopyProjection, ChatToolError>
> =>
  await readChatToolCopyProjection({
    readCopies,
    rows,
    subjectDecisionIds: [
      ...rows.map((row) => row.subjectDecisionId),
      ...decisionIds,
    ],
    message,
  });
