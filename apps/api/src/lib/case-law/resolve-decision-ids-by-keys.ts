import { Result } from "better-result";
import { eq } from "drizzle-orm";

import {
  caseLawDecisionIdentifiers,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { caseNumberKeyAmongSql } from "@/api/lib/case-law/case-number-match-key";

/**
 * Resolves normalized case-law citation keys to unambiguous published decision
 * IDs in the public-law corpus, preserving tenant/public-law database
 * isolation (no SQL foreign keys from tenant tables).
 */
export const resolvePublishedDecisionIdsByKeys = async (
  normalizedKeys: readonly string[],
): Promise<Result<ReadonlyMap<string, string>, unknown>> => {
  const uniqueKeys = [...new Set(normalizedKeys)].filter((k) => k.length > 0);
  const [firstKey, ...restKeys] = uniqueKeys;
  if (firstKey === undefined) {
    return Result.ok(new Map());
  }
  const nonEmptyKeys: readonly [string, ...string[]] = [firstKey, ...restKeys];

  const rows = await Result.tryPromise(
    async () =>
      await caseLawPublicReadDb(async (tx) =>
        tx
          .select({
            normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
            decisionId: caseLawDecisionIdentifiers.decisionId,
          })
          .from(caseLawDecisionIdentifiers)
          .innerJoin(
            publishedCaseLawDecisions,
            eq(
              publishedCaseLawDecisions.id,
              caseLawDecisionIdentifiers.decisionId,
            ),
          )
          .where(
            caseNumberKeyAmongSql(
              caseLawDecisionIdentifiers.normalizedValue,
              nonEmptyKeys,
            ),
          )
          .limit(Math.min(nonEmptyKeys.length * 4, 2000)),
      ),
  );

  if (Result.isError(rows)) {
    return rows;
  }

  const candidatesByKey = new Map<string, Set<string>>();
  for (const row of rows.value) {
    const set = candidatesByKey.get(row.normalizedValue) ?? new Set<string>();
    set.add(row.decisionId);
    candidatesByKey.set(row.normalizedValue, set);
  }

  const resolved = new Map<string, string>();
  for (const [key, set] of candidatesByKey) {
    if (set.size === 1) {
      const [only] = [...set];
      if (only !== undefined) {
        resolved.set(key, only);
      }
    }
  }
  return Result.ok(resolved);
};
