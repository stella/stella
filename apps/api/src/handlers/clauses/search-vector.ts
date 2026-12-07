import { Result } from "better-result";
import { sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { clauses } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { ClauseBody } from "@/api/lib/clauses/types";

/**
 * Concatenate all paragraph `text` fields from a clause body
 * into a single string for search indexing.
 */
const bodyToPlainText = (body: ClauseBody): string => {
  const texts: string[] = [];
  for (const p of body) {
    if (!p.isDirective) {
      texts.push(p.text);
    }
  }
  return texts.join(" ");
};

export const buildClauseSearchVector = (
  title: string,
  description: string | null | undefined,
  body: ClauseBody,
) =>
  sql`to_tsvector(
    'english',
    ${title} || ' ' ||
    coalesce(${description ?? null}, '') || ' ' ||
    ${bodyToPlainText(body)}
  )`;

type UpdateSearchVectorOptions = {
  safeDb: SafeDb;
  clauseId: SafeId<"clause">;
  title: string;
  description: string | null | undefined;
  body: ClauseBody;
};

/**
 * Recompute and persist the tsvector search column for a
 * single clause. Called after create and update.
 */
export const updateSearchVector = async ({
  safeDb,
  clauseId,
  title,
  description,
  body,
}: UpdateSearchVectorOptions) => {
  const updateResult = await Result.tryPromise(async () => {
    const searchVector = buildClauseSearchVector(title, description, body);

    return await safeDb((tx) =>
      // last-editor: none - a derived search column, written after the edit that set it
      // audit: skip — search index maintenance; rebuilds derived state
      tx
        .update(clauses)
        .set({ searchVector })
        .where(sql`${clauses.id} = ${clauseId}`),
    );
  });

  return Result.flatten(updateResult);
};
