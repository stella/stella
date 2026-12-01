import { panic } from "better-result";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  createStatutePath,
  createStatuteRouteParams,
} from "@stll/api-contract/statute-route";

import {
  legislationDocuments,
  legislationSources,
  legislationWorkIdentifiers,
} from "@/api/db/schema";
import { executedRows } from "@/api/lib/db/executed-rows";
import { LEGISLATION_AMENDMENT_PAGE_MAX } from "@/api/lib/legal-search/legislation-amendments";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import { versionSortKey } from "@/api/lib/legal-search/legislation-validity-window";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";

const addressDocument = alias(
  legislationDocuments,
  "amendment_address_document",
);
const otherDocument = alias(legislationDocuments, "amendment_other_address");
const addressRow = v.object({
  key: v.string(),
  id: v.pipe(v.string(), v.uuid()),
  country: v.string(),
  eli: v.string(),
  slug: v.nullable(v.string()),
});

/** Resolve publisher identifiers to stored Works; never mint a citation URL.
 * Ambiguous ELI ownership has no link. A colliding legacy slug uses the
 * existing document-id route rather than selecting another Work by slug. */
export const readAmendmentAddresses = async (
  tx: LegislationReadTransaction,
  identifiers: readonly string[],
  language: string,
): Promise<ReadonlyMap<string, string>> => {
  const distinct = [...new Set(identifiers)];
  if (distinct.length === 0) {
    return new Map();
  }
  if (distinct.length > LEGISLATION_AMENDMENT_PAGE_MAX) {
    return panic("Too many amendment addresses to resolve");
  }
  const payload = JSON.stringify(
    distinct.flatMap((key) => {
      const text = key.trim();
      const relative = text.replace(/^\/(?=eli\/)/u, "");
      const variants = new Set([text, relative]);
      if (relative.startsWith("eli/")) {
        variants.add(`/${relative}`);
      }
      return [...variants].map((identifier) => ({ key, identifier }));
    }),
  );
  const rows = executedRows(
    await tx.execute(sql`
    WITH identifiers AS (
      SELECT * FROM jsonb_to_recordset(${payload}::text::jsonb) AS i(key text, identifier text)
    ), works AS (
      SELECT i.key, ${legislationDocuments.sourceId} AS source_id,
             ${legislationDocuments.eli} AS eli, ${legislationDocuments.language} AS language,
             ${legislationDocuments.country} AS country
      FROM identifiers i
      JOIN ${legislationDocuments} ON ${legislationDocuments.eli} = i.identifier
      JOIN ${legislationSources} ON ${legislationSources.id} = ${legislationDocuments.sourceId}
      WHERE ${legislationDocuments.language} = ${language} AND ${publishedLegislationDocumentFor("pages")}
      UNION
      SELECT i.key, ${legislationDocuments.sourceId} AS source_id,
             ${legislationDocuments.eli} AS eli, ${legislationDocuments.language} AS language,
             ${legislationDocuments.country} AS country
      FROM identifiers i
      JOIN ${legislationWorkIdentifiers} ON ${legislationWorkIdentifiers.identifier} = i.identifier
      JOIN ${legislationDocuments} ON ${legislationDocuments.sourceId} = ${legislationWorkIdentifiers.sourceId}
        AND ${legislationDocuments.eli} = ${legislationWorkIdentifiers.eli}
      JOIN ${legislationSources} ON ${legislationSources.id} = ${legislationDocuments.sourceId}
      WHERE ${legislationDocuments.language} = ${language} AND ${publishedLegislationDocumentFor("pages")}
    ), counted AS (
      SELECT works.*, count(*) OVER (PARTITION BY key) AS owners FROM works
    )
    SELECT w.key, a.id, w.country, w.eli,
      CASE WHEN EXISTS (
        SELECT 1 FROM ${legislationDocuments} AS ${otherDocument}
        WHERE ${otherDocument.country} = w.country AND ${otherDocument.slug} = a.slug
          AND (${otherDocument.sourceId} <> w.source_id OR ${otherDocument.eli} <> w.eli OR ${otherDocument.language} <> w.language)
      ) THEN NULL ELSE a.slug END AS slug
    FROM counted w
    CROSS JOIN LATERAL (
      SELECT ${addressDocument.id} AS id, ${addressDocument.slug} AS slug
      FROM ${legislationDocuments} AS ${addressDocument}
      WHERE ${addressDocument.sourceId} = w.source_id AND ${addressDocument.eli} = w.eli
        AND ${addressDocument.language} = w.language
      ORDER BY (${addressDocument.windowDisposition} <> 'withdrawn') DESC,
        ${versionSortKey(addressDocument.versionValidFrom)} DESC,
        ${addressDocument.id} DESC
      LIMIT 1
    ) a
    WHERE w.owners = 1
  `),
  ).map((row) => v.parse(addressRow, row));
  return new Map(
    rows.map((row) => [
      row.key,
      createStatutePath(
        createStatuteRouteParams({
          country: row.country,
          documentId: row.id,
          eli: row.eli,
          slug: row.slug,
          version: null,
        }),
      ),
    ]),
  );
};
