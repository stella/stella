import { asc, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleExpression,
  legislationVersionRef,
  notWithdrawn,
  versionSortKey,
  windowAppliesOn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { batchWorkIdentifierCondition } from "@/api/lib/legal-search/legislation-work-identifiers";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";

import { type CorpusActAddress, corpusActAddress } from "./act-address";

export type CorpusActLink = {
  documentId: SafeId<"legislationDocument">;
  country: string;
  eli: string;
  slug: string | null;
  title: string;
  versionValidFrom: string | null;
};

/** An act as a citation names it, on the day the citation was read for. */
export type CitedAct = { eli: string; citedOn: string };

export const citedActKey = ({ eli, citedOn }: CitedAct): string =>
  `${eli}@${citedOn}`;

const documentRef = legislationVersionRef(legislationDocuments);

type RequestedAct = CorpusActAddress & { citedOn: string };

/**
 * For each requested act, the version its citations were read against: the one
 * that applied on the day, else the newest the publisher still lists. Only an
 * act whose page the reader serves answers.
 */
export const corpusActLinksQuery = (
  tx: LegislationReadTransaction,
  requested: readonly RequestedAct[],
) => {
  const citedOn: SQL = sql`requested."citedOn"`;
  const version = tx
    .select({
      documentId: legislationDocuments.id,
      country: legislationDocuments.country,
      eli: legislationDocuments.eli,
      slug: legislationDocuments.slug,
      title: legislationDocuments.title,
      versionValidFrom: legislationDocuments.versionValidFrom,
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(
      allOf([
        batchWorkIdentifierCondition(sql`requested.eli`),
        eq(legislationDocuments.country, sql`requested.country`),
        publishedLegislationDocumentFor("pages"),
        notWithdrawn(documentRef),
      ]),
    )
    .orderBy(
      desc(windowAppliesOn(documentRef, citedOn)),
      desc(eligibleExpression(documentRef)),
      desc(versionSortKey(legislationDocuments.versionValidFrom)),
      asc(legislationDocuments.language),
      desc(legislationDocuments.id),
    )
    .limit(1)
    .as("version");
  return tx
    .select({
      position: sql<number>`requested.position`,
      documentId: version.documentId,
      country: version.country,
      eli: version.eli,
      slug: version.slug,
      title: version.title,
      versionValidFrom: version.versionValidFrom,
    })
    .from(
      sql`jsonb_to_recordset(${JSON.stringify(
        requested.map((act, position) => ({ ...act, position })),
      )}::text::jsonb) AS requested(eli text, country text, "citedOn" date, position integer)`,
    )
    .innerJoinLateral(version, sql`true`)
    .limit(requested.length);
};

/** The corpus versions cited acts open, by `citedActKey`. */
export const readCorpusActLinks = async (
  acts: readonly CitedAct[],
  legislationDb: LegislationReadDb,
): Promise<ReadonlyMap<string, CorpusActLink>> => {
  const requested = new Map<string, RequestedAct>();
  for (const act of acts) {
    const address = corpusActAddress(act.eli);
    if (address !== null) {
      requested.set(citedActKey(act), { ...address, citedOn: act.citedOn });
    }
  }
  if (requested.size === 0) {
    return new Map();
  }
  const rows = await legislationDb(
    async (tx) => await corpusActLinksQuery(tx, [...requested.values()]),
  );
  const keys = [...requested.keys()];
  return new Map(
    rows.flatMap(({ position, ...link }) => {
      const key = keys.at(position);
      return key === undefined ? [] : [[key, link] as const];
    }),
  );
};
