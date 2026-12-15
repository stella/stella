import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawSources,
  legislationDocuments,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { CorpusResourceCountryResolver } from "@/api/handlers/chat/tools/corpus-scope";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const uuidSchema = v.pipe(v.string(), v.uuid());

/**
 * The stored country of the public resources a scoped keyed read names: one
 * indexed select per read, on the same public read boundary the read itself
 * uses. A decision id that is not a UUID cannot exist, so it is left out (and
 * so refused) rather than sent to a uuid column. A decision whose source may
 * not be redistributed is left out the same way: the read would not serve it,
 * so its country is not this resolver's to state either. An absorbed row's id
 * states the country of the decision it reads (`resolveDecisionIds`), the one
 * the keyed read then serves.
 */
export const readDecisionCountries = async (
  ids: readonly string[],
  /** The public case-law reader; tests pass their own. */
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<Map<string, string>> => {
  const known = ids.filter((id) => v.is(uuidSchema, id));
  if (known.length === 0) {
    return new Map();
  }
  return await caseLawDb(
    async (tx) => {
      const resolutions = await resolveDecisionIds(
        tx,
        known.map(brandPersistedCaseLawDecisionId),
      );
      const resolved = resolvedDecisionIdsOf(resolutions);
      const rows = await tx
        .select({
          id: publishedCaseLawDecisions.id,
          country: publishedCaseLawDecisions.country,
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(
          and(publishedDecisionAmong(resolved), redistributableCaseLawSource),
        )
        .limit(resolved.length);
      const countryOf = new Map<string, string>(
        rows.map(({ id, country }) => [id, country]),
      );
      return new Map(
        [...resolutions.values()].flatMap(({ requestedId, decisionId }) => {
          const country = countryOf.get(decisionIdOf(decisionId));
          return country === undefined
            ? []
            : [[String(requestedId), country] as const];
        }),
      );
    },
    { isolation: "repeatable-read" },
  );
};

export const corpusResourceCountries: CorpusResourceCountryResolver = {
  decisions: async (ids) => await readDecisionCountries(ids),
  // The same exact ELI match the statute read resolves a work by; every
  // consolidation of a work shares its ELI and its country.
  statutes: async (elis) => {
    if (elis.length === 0) {
      return new Map();
    }
    const rows = await legislationPublicReadDb(
      async (tx) =>
        await tx
          .select({
            eli: legislationDocuments.eli,
            country: legislationDocuments.country,
          })
          .from(legislationDocuments)
          .where(inArray(legislationDocuments.eli, [...elis]))
          .groupBy(legislationDocuments.eli, legislationDocuments.country),
    );
    return new Map(rows.map(({ eli, country }) => [eli, country]));
  },
};
