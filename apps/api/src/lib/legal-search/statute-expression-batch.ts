import { asc, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationVersionRef,
  versionSortKey,
  windowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { versionAstColumns } from "@/api/lib/legal-search/legislation-version-blocks";
import { batchWorkIdentifierCondition } from "@/api/lib/legal-search/legislation-work-identifiers";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";

const documentRef = legislationVersionRef(legislationDocuments);

/** The version of a Work whose window holds the day. */
export const applicableExpression = (
  tx: LegislationReadTransaction,
  workConditions: SQL[],
  asOf: SQL,
) =>
  tx
    .select({
      id: legislationDocuments.id,
      asOf: sql<string>`${asOf}::text`.as("applied_day"),
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(allOf([...workConditions, windowAppliesOn(documentRef, asOf)]))
    .orderBy(
      desc(versionSortKey(legislationDocuments.versionValidFrom)),
      asc(legislationDocuments.language),
      desc(legislationDocuments.id),
    )
    .limit(1);

/** Citation saves need only successful readings. Resolve all distinct work
 * addresses together and return each selected document's gated AST columns. */
export const resolveStatuteExpressionBatch = async (
  addresses: readonly { country: string; eli: string; asOf: string }[],
  legislationDb: LegislationReadDb,
  surface: PublicCountrySurface,
) => {
  if (addresses.length === 0) {
    return [];
  }
  return await legislationDb(async (tx) => {
    const chosen = applicableExpression(
      tx,
      [
        batchWorkIdentifierCondition(sql`requested.eli`),
        eq(legislationDocuments.country, sql`requested.country`),
        publishedLegislationDocumentFor(surface),
      ],
      sql`requested."asOf"`,
    ).as("chosen");
    return await tx
      .select({
        ...versionAstColumns(),
        position: sql<number>`requested.position`,
        country: legislationDocuments.country,
        eli: legislationDocuments.eli,
        versionValidFrom: legislationDocuments.versionValidFrom,
        versionValidTo: legislationDocuments.versionValidTo,
        windowDispositionBasis: legislationDocuments.windowDispositionBasis,
      })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(addresses.map(({ eli, country, asOf }, position) => ({ eli, country, asOf, position })))}::text::jsonb) AS requested(eli text, country text, "asOf" date, position integer)`,
      )
      .innerJoinLateral(chosen, sql`true`)
      .innerJoin(legislationDocuments, eq(legislationDocuments.id, chosen.id))
      .limit(addresses.length);
  });
};
