import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";

import { pushEach } from "@stll/collections";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { SkCourtIndexHeldDecision } from "@/api/lib/legal-search/sk-collection-enrichment";

const PAGE_SIZE = 1000;

/** The court's names as Slovak sources state them. */
const COURT_NAMES = [
  "Najvyšší správny súd SR",
  "Najvyšší správny súd Slovenskej republiky",
] as const;

type HeldPageOptions = {
  eclis: readonly string[];
  after: SafeId<"caseLawDecision"> | null;
};

const readHeldPage = async (
  tx: Transaction,
  { eclis, after }: HeldPageOptions,
) =>
  await tx
    .select({
      id: caseLawDecisions.id,
      ecli: caseLawDecisions.ecli,
      docket: caseLawDecisions.caseNumber,
      fileNumber: sql<
        string | null
      >`${caseLawDecisions.metadata}->>'identifikacneCislo'`,
      decisionDate: caseLawDecisions.decisionDate,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.country, "SVK"),
        // A retired copy answers through its canonical decision.
        isNull(caseLawDecisions.retiredAt),
        or(
          inArray(caseLawDecisions.court, [...COURT_NAMES]),
          eclis.length === 0
            ? undefined
            : inArray(caseLawDecisions.ecli, [...eclis]),
        ),
        after === null ? undefined : gt(caseLawDecisions.id, after),
      ),
    )
    .orderBy(asc(caseLawDecisions.id))
    .limit(PAGE_SIZE);

/**
 * Every held decision an index record could name: the court's own, and any
 * decision stored under a stated ECLI whatever court its source printed.
 */
export const readSkCourtIndexHeldDecisions = async (
  tx: Transaction,
  eclis: readonly string[],
): Promise<SkCourtIndexHeldDecision[]> => {
  const held: SkCourtIndexHeldDecision[] = [];
  let after: SafeId<"caseLawDecision"> | null = null;
  for (;;) {
    // db-await-in-loop: keyset pages of one read; each starts after the last.
    const page: Awaited<ReturnType<typeof readHeldPage>> = await readHeldPage(
      tx,
      { eclis, after },
    );
    pushEach(held, page);
    const last = page.at(-1);
    if (last === undefined || page.length < PAGE_SIZE) {
      return held;
    }
    after = last.id;
  }
};
