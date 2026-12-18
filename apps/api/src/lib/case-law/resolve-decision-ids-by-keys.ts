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
 * grouping (`HAVING COUNT(DISTINCT decision_id) = 1`, over the published
 * canonical decisions the identifiers name) so ambiguous identifiers can
 * never be truncated into false uniqueness.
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
              decisionId: sql<string>`MIN(${publishedCaseLawDecisions.id}::text)`,
            })
            .from(caseLawDecisionIdentifiers)
            // An identifier names its decision's canonical decision, whatever
            // the state of the row that carries it; only the canonical
            // decision's publication decides whether it answers.
            .innerJoin(
              publishedCaseLawDecisions,
              eq(
                publishedCaseLawDecisions.id,
                canonicalDecisionIdSql(caseLawDecisionIdentifiers.decisionId),
              ),
            )
            .where(
              caseNumberKeyAmongSql(
                caseLawDecisionIdentifiers.normalizedValue,
                batchKeys,
              ),
            )
            .groupBy(matchKeyExpr)
            .having(sql`COUNT(DISTINCT ${publishedCaseLawDecisions.id}) = 1`),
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
