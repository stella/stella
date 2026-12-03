import { Result } from "better-result";

import type { ChatMessageRole } from "@/api/handlers/chat/types";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import type { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";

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

/**
 * Whether a search hit may match and preview: a user's own words always may;
 * an assistant or tool copy that names a withdrawn decision, or sits in a
 * thread about one, does not take part at all, so its text cannot surface
 * through a query either.
 */
export const admitsChatToolCopy = (
  projection: WithdrawnCopyProjection,
  row: {
    role: ChatMessageRole;
    content: unknown;
    subjectDecisionId: string | null;
  },
): boolean =>
  row.role === "user" ||
  projection.marker(row.content, row.subjectDecisionId) === null;

/** How many ranked candidates a search reads for each hit it may return. */
export const CHAT_TOOL_SEARCH_CANDIDATES_PER_HIT = 4;

type ChatToolCopyRow = {
  role: ChatMessageRole;
  content: unknown;
  subjectDecisionId: string | null;
};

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
