import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { publishedLegislationCountryFor } from "@/api/lib/legal-search/legislation-redistribution";
import { redistributableLegislationSourceFor } from "@/api/lib/legal-search/legislation-redistribution-sql";

const incumbent = alias(legislationDocuments, "reader_address_incumbent");
const incumbentSource = alias(legislationSources, "reader_address_source");
type AddressReference = {
  sourceId: SQLWrapper;
  eli: SQLWrapper;
  language: SQLWrapper;
  country: SQLWrapper;
  slug: SQLWrapper;
};

/** A public segment only when the established by-slug reader chooses this Work.
 * Retained non-incumbent aliases remain stored; their document-id route stays
 * canonical instead of redirecting to a different Work. */
export const readerOwnedLegislationSlug = (document: AddressReference) => sql<
  string | null
>`
  CASE WHEN ${document.slug} IS NULL THEN NULL
  WHEN (
    SELECT ${incumbent.sourceId} = ${document.sourceId}
       AND ${incumbent.eli} = ${document.eli}
       AND ${incumbent.language} = ${document.language}
    FROM ${legislationDocuments} AS ${incumbent}
    JOIN ${legislationSources} AS ${incumbentSource}
      ON ${incumbentSource.id} = ${incumbent.sourceId}
    WHERE ${incumbent.country} = ${document.country}
      AND ${incumbent.slug} = ${document.slug}
      AND ${redistributableLegislationSourceFor(incumbentSource.descriptor)}
      AND ${publishedLegislationCountryFor(incumbent.country, "pages")}
    ORDER BY ${incumbent.eli}, ${incumbent.id}
    LIMIT 1
  ) THEN ${document.slug} ELSE NULL END
`;
