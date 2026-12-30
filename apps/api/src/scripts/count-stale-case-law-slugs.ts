/**
 * Count stored decisions whose allocated reader slug no longer matches their
 * primary citation. Sum page counts for the corpus and pass each resumeAfter
 * as --after until it is null. Each page is an independent read-only transaction.
 *
 * Usage: bun run src/scripts/count-stale-case-law-slugs.ts [--after <id>]
 */
import { and, asc, gt, isNull, sql } from "drizzle-orm";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { caseLawDecisions } from "@/api/db/schema";
import { caseLawDecisionSlugNeedsRefresh } from "@/api/handlers/case-law/decisions/slug";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const PAGE_SIZE = 1000;
const cursorSchema = v.pipe(v.string(), v.uuid());

type SlugCounts = {
  scanned: number;
  stale: number;
  publishedStale: number;
  unallocated: number;
};

const emptyCounts = (): SlugCounts => ({
  scanned: 0,
  stale: 0,
  publishedStale: 0,
  unallocated: 0,
});

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: { after: { type: "string" } },
  });
  const after =
    values.after === undefined
      ? undefined
      : brandPersistedCaseLawDecisionId(v.parse(cursorSchema, values.after));
  const { ingestionDb } = await openCaseLawReadOnlySession({
    reads: "paged",
    boundedRead: {
      laneWaitMs: 2000,
      statementTimeoutMs: 5000,
      transactionTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 5000,
      lockTimeoutMs: 1000,
    },
  });
  const totals = emptyCounts();
  const byCountry = new Map<string, SlugCounts>();
  const rows = await ingestionDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
          country: caseLawDecisions.country,
          slug: caseLawDecisions.slug,
          published: sql<boolean>`${publishedCaseLawDecisionFor(caseLawDecisions)}`,
        })
        .from(caseLawDecisions)
        .where(
          and(
            isNull(caseLawDecisions.redactedAt),
            after === undefined ? undefined : gt(caseLawDecisions.id, after),
          ),
        )
        .orderBy(asc(caseLawDecisions.id))
        .limit(PAGE_SIZE + 1),
  );
  const counted = rows.slice(0, PAGE_SIZE);
  for (const { caseNumber, country, slug, published } of counted) {
    const countryCounts = byCountry.get(country) ?? emptyCounts();
    countryCounts.scanned++;
    totals.scanned++;
    if (slug === null) {
      countryCounts.unallocated++;
      totals.unallocated++;
    } else if (caseLawDecisionSlugNeedsRefresh({ caseNumber, slug })) {
      countryCounts.stale++;
      totals.stale++;
      if (published) {
        countryCounts.publishedStale++;
        totals.publishedStale++;
      }
    }
    byCountry.set(country, countryCounts);
  }
  const output = {
    totals,
    byCountry: [...byCountry.entries()]
      .toSorted(([left], [right]) => compareCodeUnit(left, right))
      .map(([country, counts]) => ({ country, ...counts })),
    resumeAfter: rows.length > PAGE_SIZE ? (counted.at(-1)?.id ?? null) : null,
  };
  console.log(JSON.stringify(output, null, 2));
  process.exit(0);
});
