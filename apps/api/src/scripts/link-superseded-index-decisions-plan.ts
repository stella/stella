import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { PortalDocumentCheck } from "@/api/handlers/case-law/ingestion/portal-document-check";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type PortalDocument,
  selectPortalDocuments,
} from "@/api/lib/case-law/portal-document";
import type { DecisionAliasPair } from "@/api/scripts/link-republished-decisions-plan";

/**
 * Selection and check for `link-superseded-index-decisions.ts`: which of the
 * court index's decisions the portal has published since, and whether the
 * portal's stored text is complete enough to answer for them.
 */

const portal = alias(caseLawDecisions, "superseding_portal_decision");

const sourceIdOf = (tx: Transaction, adapterKey: string) =>
  tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(eq(caseLawSources.adapterKey, adapterKey));

export type SupersededIndexDecision =
  | {
      type: "same-ecli";
      indexId: SafeId<"caseLawDecision">;
      portal: PortalDocument;
    }
  /** The portal holds several live decisions of the ECLI. */
  | {
      type: "several-portal-decisions";
      indexId: SafeId<"caseLawDecision">;
      portalIds: SafeId<"caseLawDecision">[];
    }
  /**
   * The portal holds the file's decision of that day under another ECLI, or
   * under none. It may be another decision, so the pair is only reported.
   */
  | {
      type: "ecli-differs";
      indexId: SafeId<"caseLawDecision">;
      portalIds: SafeId<"caseLawDecision">[];
    };

/** Pages are read by the index row's id; `after` is the last one seen. */
export type SupersededIndexPage = {
  decisions: SupersededIndexDecision[];
  next: SafeId<"caseLawDecision"> | null;
};

/**
 * One page of the index's live decisions the portal names too. The complete
 * ECLI alone makes a pair; docket, date and court only ever report one.
 */
export const selectSupersededIndexDecisions = async (
  tx: Transaction,
  {
    after,
    pageSize,
  }: { after: SafeId<"caseLawDecision"> | null; pageSize: number },
): Promise<SupersededIndexPage> => {
  const copies = await tx
    .select({
      id: caseLawDecisions.id,
      ecli: caseLawDecisions.ecli,
    })
    .from(caseLawDecisions)
    .where(
      and(
        inArray(
          caseLawDecisions.sourceId,
          sourceIdOf(tx, IMPORT_SOURCE_KEYS.SK_NSS_INDEX),
        ),
        isNull(caseLawDecisions.retiredAt),
        isNull(caseLawDecisions.redactedAt),
        after === null ? undefined : sql`${caseLawDecisions.id} > ${after}`,
      ),
    )
    .orderBy(asc(caseLawDecisions.id))
    .limit(pageSize);
  const next = copies.length < pageSize ? null : (copies.at(-1)?.id ?? null);
  if (copies.length === 0) {
    return { decisions: [], next };
  }
  const matches = await tx
    .select({
      indexId: caseLawDecisions.id,
      portalId: portal.id,
      sameEcli: sql<boolean>`coalesce(upper(${portal.ecli}) = upper(${caseLawDecisions.ecli}), false)`,
    })
    .from(caseLawDecisions)
    .innerJoin(
      portal,
      and(
        inArray(portal.sourceId, sourceIdOf(tx, ADAPTER_KEYS.SK_COURTS)),
        eq(portal.country, caseLawDecisions.country),
        isNull(portal.retiredAt),
        isNull(portal.redactedAt),
        ne(portal.id, caseLawDecisions.id),
        or(
          sql`upper(${portal.ecli}) = upper(${caseLawDecisions.ecli})`,
          and(
            eq(portal.court, caseLawDecisions.court),
            eq(portal.docketFamilyKey, caseLawDecisions.docketFamilyKey),
            eq(portal.decisionDate, caseLawDecisions.decisionDate),
          ),
        ),
      ),
    )
    .where(
      inArray(
        caseLawDecisions.id,
        copies.map(({ id }) => id),
      ),
    );
  const documents = new Map(
    (
      await selectPortalDocuments(
        tx,
        matches.flatMap(({ portalId, sameEcli }) =>
          sameEcli ? [portalId] : [],
        ),
      )
    ).map((document) => [document.id, document]),
  );
  const decisions = copies.flatMap(({ id }): SupersededIndexDecision[] => {
    const mine = matches.filter(({ indexId }) => indexId === id);
    const same = mine.filter(({ sameEcli }) => sameEcli);
    const [only, second] = same;
    if (only === undefined) {
      return mine.length === 0
        ? []
        : [
            {
              type: "ecli-differs",
              indexId: id,
              portalIds: mine.map(({ portalId }) => portalId).toSorted(),
            },
          ];
    }
    return second === undefined
      ? [
          {
            type: "same-ecli",
            indexId: id,
            portal:
              documents.get(only.portalId) ??
              panic("A matched portal decision must still be readable"),
          },
        ]
      : [
          {
            type: "several-portal-decisions",
            indexId: id,
            portalIds: same.map(({ portalId }) => portalId).toSorted(),
          },
        ];
  });
  return { decisions, next };
};

export type SupersededIndexReport = {
  /** Pairs to link, each with the portal text that was checked. */
  pairs: DecisionAliasPair[];
  checkedContentHash: Map<SafeId<"caseLawDecision">, string>;
  /** Index decisions that stay served, with the reason. */
  kept: {
    indexId: SafeId<"caseLawDecision">;
    portalIds: SafeId<"caseLawDecision">[];
    reason: string;
  }[];
};

const keptReason = (
  check: Exclude<PortalDocumentCheck, { status: "ready" }>,
): string => {
  switch (check.status) {
    case "waiting-for-text":
    case "text-withdrawn":
      return check.status;
    case "failed":
      return `check failed: ${check.codes.join(", ")}`;
    case "unchecked":
    case "unreadable":
      return `${check.status}: ${check.reason}`;
    default:
      check satisfies never;
      return panic("Unhandled portal document check");
  }
};

const PAGE_SIZE = 200;

/** Every index decision the portal names too, linkable or kept. */
export const planSupersededIndexDecisions = async (
  scopedDb: ScopedDb,
  limit: number,
  check: (document: PortalDocument) => Promise<PortalDocumentCheck>,
): Promise<SupersededIndexReport> => {
  const report: SupersededIndexReport = {
    pairs: [],
    checkedContentHash: new Map(),
    kept: [],
  };
  const readPage = async (after: SafeId<"caseLawDecision"> | null) =>
    await scopedDb(
      async (tx) =>
        await selectSupersededIndexDecisions(tx, {
          after,
          pageSize: PAGE_SIZE,
        }),
    );
  let after: SafeId<"caseLawDecision"> | null = null;
  for (;;) {
    const page: SupersededIndexPage =
      // db-await-in-loop: keyset pages of one read; each starts after the last.
      await readPage(after);
    for (const decision of page.decisions) {
      const { indexId } = decision;
      if (decision.type !== "same-ecli") {
        report.kept.push({
          indexId,
          portalIds: decision.portalIds,
          reason: decision.type,
        });
        continue;
      }
      if (report.pairs.length === limit) {
        return report;
      }
      const { portal: document } = decision;
      // One document's text is held in memory at a time.
      const checked = await check(document);
      if (checked.status !== "ready") {
        report.kept.push({
          indexId,
          portalIds: [document.id],
          reason: keptReason(checked),
        });
        continue;
      }
      report.pairs.push({
        canonical: { id: document.id },
        duplicate: { id: indexId },
      });
      report.checkedContentHash.set(document.id, checked.contentHash);
    }
    if (page.next === null) {
      return report;
    }
    after = page.next;
  }
};
