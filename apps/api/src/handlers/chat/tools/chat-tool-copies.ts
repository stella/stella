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
