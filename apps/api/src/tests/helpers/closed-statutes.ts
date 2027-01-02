import { sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";

import { legislationSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { legislationNameMatchKey } from "@/api/lib/legal-search/legislation-work-names";
import { EU_SOURCE_DESCRIPTOR } from "@/api/tests/helpers/legislation-test-db";
import {
  EU_ACT,
  OPEN_ACT,
  SHARED_NAME,
  SLOVAK_ACT,
} from "@/api/tests/helpers/statute-roads";

/** The citation other titles write the shared name beside, as it is matched. */
export const SHARED_CITATION_KEY = "open citation";

const CLOSED_SOURCE = {
  ...EU_SOURCE_DESCRIPTOR,
  allowsRedistribution: false,
  allowsDerivedAi: false,
};

/** What keeps the statutes of a crowd from being shown. */
export const CLOSED_BY = {
  country: {
    country: EU_ACT.country,
    idPrefix: "00000000-0000-4000-8000-",
    descriptor: EU_SOURCE_DESCRIPTOR,
  },
  czechSource: {
    country: OPEN_ACT.country,
    idPrefix: "00000000-0000-4000-8001-",
    descriptor: CLOSED_SOURCE,
  },
  slovakSource: {
    country: SLOVAK_ACT.country,
    idPrefix: "00000000-0000-4000-8002-",
    descriptor: CLOSED_SOURCE,
  },
} as const;

/**
 * Stores closed statutes that a read would put first: each carries the name
 * and the words the open ones do, more often and newer, is cited by that name
 * beside a citation of its own and beside the open one, and has one of a
 * thousand kinds. The first two also have the numbers of the open ones, in the
 * address and in the text. Their ids sort before every id minted today, so a
 * limit reads them first.
 */
export const insertClosedStatutes = async (
  db: Pick<PgliteDatabase, "execute" | "insert">,
  { closedBy, count }: { closedBy: keyof typeof CLOSED_BY; count: number },
) => {
  const { country, descriptor, idPrefix } = CLOSED_BY[closedBy];
  const sourceId = createSafeId<"legislationSource">();
  const matchKey = legislationNameMatchKey(SHARED_NAME);
  const words = `${OPEN_ACT.term} `.repeat(4);
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: `closed-statutes-${closedBy}`,
    name: `Statutes closed by their ${closedBy}`,
    descriptor,
  });
  await db.execute(sql`
    INSERT INTO legislation_documents
      (id, source_id, eli, title, slug, country, language, document_type,
       status, expression_kind, window_disposition, version_valid_from, fulltext)
    SELECT (${idPrefix} || lpad(to_hex(n), 12, '0'))::uuid, ${sourceId}, 'https://closed.test/' || ${closedBy} ||
        CASE n WHEN 1 THEN '/eli/cz/sb/2016/70' WHEN 2 THEN '/eli/sk/zz/2016/90'
          ELSE '/eli/' || n END,
      ${SHARED_NAME}, 'closed-' || lower(${closedBy}) || '-' || n, ${country}, 'en',
      'kind-' || n % 1000, 'current', 'consolidation', 'effective',
      current_date - 1, ${words} || CASE n WHEN 1 THEN ${OPEN_ACT.number}
        WHEN 2 THEN ${SLOVAK_ACT.number} ELSE '' END
    FROM generate_series(1, ${count}::integer) AS n
  `);
  await db.execute(sql`
    INSERT INTO legislation_search_documents
      (document_id, searchable_text, language, regconfig, tsv)
    SELECT id, fulltext, 'en', 'simple', to_tsvector('simple', fulltext)
    FROM legislation_documents WHERE source_id = ${sourceId}
  `);
  await db.execute(sql`
    INSERT INTO legislation_work_names
      (id, document_id, country, official_title, derived_name, derivation,
       cited_key, match_key)
    SELECT gen_random_uuid(), d.id, d.country, form.official_title,
      form.derived_name, form.derivation, form.cited_key, form.match_key
    FROM legislation_documents AS d
    CROSS JOIN LATERAL (VALUES
      (${SHARED_NAME}, NULL, NULL, NULL, ${matchKey}),
      (NULL, ${SHARED_NAME}, 'derived_from_citation', d.slug, ${matchKey}),
      (NULL, ${SHARED_NAME}, 'derived_from_citation', ${SHARED_CITATION_KEY}, ${matchKey}),
      (NULL, d.slug, 'derived_title_citation', NULL, d.slug),
      (NULL, d.slug, 'derived_title_citation', NULL, ${SHARED_CITATION_KEY})
    ) AS form(official_title, derived_name, derivation, cited_key, match_key)
    WHERE d.source_id = ${sourceId}
  `);
  await db.execute(sql`
    INSERT INTO legislation_facet_counts
      (country, source_id, document_type, works)
    SELECT country, source_id, document_type, count(*)
    FROM legislation_documents WHERE source_id = ${sourceId}
    GROUP BY country, source_id, document_type
  `);
};
