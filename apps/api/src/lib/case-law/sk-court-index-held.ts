import { and, asc, eq, gt, inArray, isNull, type SQL, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  SkCourtIndexEntry,
  SkCourtIndexHeldDecision,
} from "@/api/lib/legal-search/sk-collection-enrichment";

const PAGE_SIZE = 1000;
const ECLI_BATCH_SIZE = 100;

/** The court's names as the portal states them. */
const COURT_NAMES = [
  "Najvyšší správny súd SR",
  "Najvyšší správny súd Slovenskej republiky",
] as const;

const selectHeld = (tx: Transaction, condition: SQL | undefined) =>
  tx
    .select({
      id: caseLawDecisions.id,
      adapterKey: caseLawSources.adapterKey,
      ecli: caseLawDecisions.ecli,
      docket: caseLawDecisions.caseNumber,
      fileNumber: sql<
        string | null
      >`${caseLawDecisions.metadata}->>'identifikacneCislo'`,
      decisionDate: caseLawDecisions.decisionDate,
    })
    .from(caseLawDecisions)
    .innerJoin(caseLawSources, eq(caseLawSources.id, caseLawDecisions.sourceId))
    .where(
      and(
        eq(caseLawDecisions.country, "SVK"),
        // A retired copy answers through its canonical decision.
        isNull(caseLawDecisions.retiredAt),
        condition,
      ),
    );

const readPortalPage = async (
  tx: Transaction,
  after: SafeId<"caseLawDecision"> | null,
) =>
  await selectHeld(
    tx,
    and(
      eq(caseLawSources.adapterKey, ADAPTER_KEYS.SK_COURTS),
      inArray(caseLawDecisions.court, [...COURT_NAMES]),
      after === null ? undefined : gt(caseLawDecisions.id, after),
    ),
  )
    .orderBy(asc(caseLawDecisions.id))
    .limit(PAGE_SIZE);

/**
 * Every held decision an index record could name: any source's decision under
 * a listed ECLI, and the portal's decisions of the court under a listed file
 * number, which can carry another ECLI. Other rows are dropped page by page,
 * so what is kept grows with the index and not with the corpus.
 */
export const readSkCourtIndexHeldDecisions = async (
  tx: Transaction,
  entries: readonly SkCourtIndexEntry[],
): Promise<SkCourtIndexHeldDecision[]> => {
  const eclis = [
    ...new Set(
      entries.map((entry) =>
        entry.status === "read" ? entry.record.ecli : entry.ecli,
      ),
    ),
  ];
  const fileNumbers = new Set(
    entries.flatMap((entry) =>
      entry.status === "read" ? [entry.record.fileNumber] : [],
    ),
  );
  const held = new Map<string, SkCourtIndexHeldDecision>();
  for (let start = 0; start < eclis.length; start += ECLI_BATCH_SIZE) {
    const batch = eclis.slice(start, start + ECLI_BATCH_SIZE);
    // db-await-in-loop: bounded batches of one read keep the bind count fixed.
    const rows = await selectHeld(tx, inArray(caseLawDecisions.ecli, batch));
    for (const row of rows) {
      held.set(row.id, row);
    }
  }
  let after: SafeId<"caseLawDecision"> | null = null;
  for (;;) {
    // db-await-in-loop: keyset pages of one read; each starts after the last.
    const page: Awaited<ReturnType<typeof readPortalPage>> =
      await readPortalPage(tx, after);
    for (const row of page) {
      if (row.fileNumber !== null && fileNumbers.has(row.fileNumber)) {
        held.set(row.id, row);
      }
    }
    const last = page.at(-1);
    if (last === undefined || page.length < PAGE_SIZE) {
      return [...held.values()];
    }
    after = last.id;
  }
};
