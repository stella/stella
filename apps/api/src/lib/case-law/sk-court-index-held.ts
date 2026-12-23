import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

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

const selectDecisions = (tx: Transaction) =>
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
      corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
    })
    .from(caseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, caseLawDecisions.sourceId),
    );

const isHeld = () =>
  and(
    eq(caseLawDecisions.country, "SVK"),
    // A retired copy answers through its canonical decision.
    isNull(caseLawDecisions.retiredAt),
  );

const readPortalPage = async (
  tx: Transaction,
  after: SafeId<"caseLawDecision"> | null,
) =>
  await selectDecisions(tx)
    .where(
      and(
        isHeld(),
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
 * so what is kept grows with the index and not with the corpus. Each batch is
 * a transaction of its own, so a long walk holds none open.
 */
export const readSkCourtIndexHeldDecisions = async (
  read: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>,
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
    // db-await-in-loop: bounded batches of one read, one after the other
    const rows = await read(
      async (tx) =>
        await selectDecisions(tx).where(
          and(isHeld(), inArray(caseLawDecisions.ecli, batch)),
        ),
    );
    for (const row of rows) {
      held.set(row.id, row);
    }
  }
  let after: SafeId<"caseLawDecision"> | null = null;
  for (;;) {
    const startsAfter: SafeId<"caseLawDecision"> | null = after;
    const page: Awaited<ReturnType<typeof readPortalPage>> =
      // db-await-in-loop: keyset pages of one read; each starts after the last.
      await read(async (tx) => await readPortalPage(tx, startsAfter));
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

/** Whether the portal holds a live decision of the complete ECLI now. */
export const portalHoldsEcli = async (
  tx: Transaction,
  ecli: string,
): Promise<boolean> =>
  (
    await selectDecisions(tx)
      .where(
        and(
          isHeld(),
          eq(caseLawSources.adapterKey, ADAPTER_KEYS.SK_COURTS),
          eq(caseLawDecisions.ecli, ecli),
        ),
      )
      .limit(1)
  ).length > 0;
