import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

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
import { unretiredDecisionSql } from "@/api/lib/case-law/decision-alias";

const LOOKUP_BATCH_SIZE = 100;

/**
 * Resolves normalized case-law citation keys to unambiguous published decision
 * IDs in the public-law corpus, keyed by folded `caseNumberMatchKey`. Uses SQL
 * grouping (`HAVING COUNT(DISTINCT decision_id) = 1`) so ambiguous identifiers
 * can never be truncated into false uniqueness.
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
        await caseLawDb(async (tx) =>
          tx
            .select({
              matchKey: matchKeyExpr.as("match_key"),
              decisionId: sql<string>`MIN(${caseLawDecisionIdentifiers.decisionId}::text)`,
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
              and(
                caseNumberKeyAmongSql(
                  caseLawDecisionIdentifiers.normalizedValue,
                  batchKeys,
                ),
                // A retired copy is its canonical decision, not a second
                // holder that would make the key ambiguous.
                unretiredDecisionSql(publishedCaseLawDecisions.id),
              ),
            )
            .groupBy(matchKeyExpr)
            .having(
              sql`COUNT(DISTINCT ${caseLawDecisionIdentifiers.decisionId}) = 1`,
            ),
        ),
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
