import { Result } from "better-result";
import { eq, sql } from "drizzle-orm";

import {
  caseLawDecisionIdentifiers,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  caseNumberKeyAmongSql,
  caseNumberMatchKey,
  caseNumberMatchKeySql,
} from "@/api/lib/case-law/case-number-match-key";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";

const LOOKUP_BATCH_SIZE = 100;

/**
 * Resolves normalized case-law citation keys to unambiguous published decision
 * IDs in the public-law corpus, keyed by folded `caseNumberMatchKey`. Uses SQL
 * grouping (`HAVING COUNT(DISTINCT` canonical decision `) = 1`) so ambiguous
 * identifiers can never be truncated into false uniqueness.
 */
export const resolvePublishedDecisionIdsByKeys = async (
  normalizedKeys: readonly string[],
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<Result<ReadonlyMap<string, string>, unknown>> => {
  const uniqueMatchKeys = [
    ...new Set(
      normalizedKeys
        .filter((k) => k.length > 0)
        .map((k) => caseNumberMatchKey(k)),
    ),
  ];
  if (uniqueMatchKeys.length === 0) {
    return Result.ok(new Map());
  }

  const resolved = new Map<string, string>();
  const matchKeyExpr = caseNumberMatchKeySql(
    caseLawDecisionIdentifiers.normalizedValue,
  );

  for (let i = 0; i < uniqueMatchKeys.length; i += LOOKUP_BATCH_SIZE) {
    const slice = uniqueMatchKeys.slice(i, i + LOOKUP_BATCH_SIZE);
    const [firstKey, ...restKeys] = slice;
    if (firstKey === undefined) {
      continue;
    }
    const batchKeys: readonly [string, ...string[]] = [firstKey, ...restKeys];

    const rows = await Result.tryPromise(
      async () =>
        await caseLawDb(async (tx) => {
          // A retired copy's identifier names its canonical decision, so the
          // key counts canonical decisions, and one that is not published
          // resolves the key to nothing rather than to the copy.
          const canonicalId = canonicalDecisionIdSql(
            caseLawDecisionIdentifiers.decisionId,
          );
          const keyed = tx
            .select({
              matchKey: matchKeyExpr.as("match_key"),
              decisionId: sql<string>`MIN(${canonicalId}::text)`.as(
                "decision_id",
              ),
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
                batchKeys,
              ),
            )
            .groupBy(matchKeyExpr)
            .having(sql`COUNT(DISTINCT ${canonicalId}) = 1`)
            .as("keyed");
          return await tx
            .select({ matchKey: keyed.matchKey, decisionId: keyed.decisionId })
            .from(keyed)
            .innerJoin(
              publishedCaseLawDecisions,
              eq(publishedCaseLawDecisions.id, sql`${keyed.decisionId}::uuid`),
            );
        }),
    );

    if (Result.isError(rows)) {
      return rows;
    }

    for (const row of rows.value) {
      if (typeof row.matchKey === "string" && row.decisionId.length > 0) {
        resolved.set(row.matchKey, row.decisionId);
      }
    }
  }

  return Result.ok(resolved);
};
