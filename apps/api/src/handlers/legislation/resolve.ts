import { inArray } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT } from "@stll/api-contract/legislation-expression";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";

import { legislationDocuments } from "@/api/db/schema";
import { projectResolveStatutesResponse } from "@/api/handlers/legislation/catalog-response";
import {
  wordingBasis,
  wordingCheck,
} from "@/api/lib/legal-search/legal-answer-basis";
import { legislationDocumentStatusToday } from "@/api/lib/legal-search/legislation-current-version";
import { legislationCountriesFor } from "@/api/lib/legal-search/legislation-redistribution";
import { resolveWorksAtDate } from "@/api/lib/legal-search/legislation-works-at-date";
import type { WorkAtDateRequest } from "@/api/lib/legal-search/legislation-works-at-date";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";

export const resolveStatutesBodySchema = v.object({
  works: v.pipe(
    v.array(
      v.object({
        country: tPublicLawCountry,
        eli: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(LIMITS.legislationEliMaxChars),
        ),
        asOf: apiDateSchema,
      }),
    ),
    v.maxLength(LIMITS.legislationResolveWorksMax),
  ),
});

type ResolveStatutesBody = v.InferOutput<typeof resolveStatutesBodySchema>;

/** What a link to a consolidation needs, the same fields the list returns. */
const resolvedStatuteColumns = {
  id: legislationDocuments.id,
  eli: legislationDocuments.eli,
  slug: legislationDocuments.slug,
  title: legislationDocuments.title,
  country: legislationDocuments.country,
  language: legislationDocuments.language,
  status: legislationDocumentStatusToday,
  versionValidFrom: legislationDocuments.versionValidFrom,
  claimCutoff: legislationDocuments.claimCutoff,
  versionValidTo: legislationDocuments.versionValidTo,
  expressionKind: legislationDocuments.expressionKind,
  windowDisposition: legislationDocuments.windowDisposition,
  windowDispositionBasis: legislationDocuments.windowDispositionBasis,
};

/**
 * Many point-in-time reads at once: for each Work plus date, the consolidation
 * whose window covers it, or null when the corpus holds none. An answer is the
 * wording on record for the date, not a claim that it was in force: its
 * `status` is the one the list and the document show, with the publisher's
 * statement (`unknown`, `repealed`, `draft`) where there is one.
 *
 * A null answer says why when the corpus knows: `unresolvedReason` is
 * `publisher-data-inconsistent` when the publisher's own dates leave that
 * date without an in-force reading, so a citator can show the reason rather
 * than silence. It is null otherwise.
 *
 * A reader linking a decision's citations asks about every act the text
 * names; answering them together keeps that one request however many acts
 * are cited. Each answer echoes the request it answers, in request order, so
 * the caller matches on what it sent. A country this surface cannot read or
 * holds no law for answers null rather than failing the batch: one odd
 * citation must not unlink the others.
 */
export const resolveStatutesHandler = async (
  body: ResolveStatutesBody,
  legislationDb: LegislationReadDb,
) => {
  const requests: WorkAtDateRequest[] = [];
  for (const [index, work] of body.works.entries()) {
    const countryRead = readPublicLawCountry(work.country, {
      domain: "legislation",
      admitted: PUBLIC_LEGISLATION_COUNTRIES,
      surface: "search",
    });
    if (countryRead.kind === "read") {
      requests.push({
        key: String(index),
        country: countryRead.country,
        eli: work.eli,
        asOf: work.asOf,
      });
    }
  }

  const { idByKey, inconsistentKeys, statutes } = await legislationDb(
    async (tx) => {
      // The batch read admits search countries only (above), so it resolves
      // against the same list.
      const resolved = await resolveWorksAtDate(
        tx,
        requests,
        legislationCountriesFor("search"),
      );
      const ids = [...new Set(resolved.idByKey.values())];

      return {
        idByKey: resolved.idByKey,
        inconsistentKeys: resolved.inconsistentKeys,
        statutes:
          ids.length === 0
            ? []
            : await tx
                .select(resolvedStatuteColumns)
                .from(legislationDocuments)
                .where(inArray(legislationDocuments.id, ids)),
      };
    },
  );

  const statuteById = new Map(statutes.map((row) => [row.id, row]));

  return projectResolveStatutesResponse({
    items: body.works.map((work, index) => {
      const countryRead = readPublicLawCountry(work.country, {
        domain: "legislation",
        admitted: PUBLIC_LEGISLATION_COUNTRIES,
        surface: "search",
      });
      if (countryRead.kind === "unavailable") {
        return {
          ...work,
          basis: wordingBasis({ scope: work.eli }),
          statute: null,
          unresolvedReason: countryRead.answer.response.reason,
          availability: countryRead.answer.response,
        };
      }
      const key = String(index);
      const id = idByKey.get(key);
      const statute = id === undefined ? null : (statuteById.get(id) ?? null);
      return {
        country: work.country,
        eli: work.eli,
        asOf: work.asOf,
        basis: wordingBasis({ scope: work.eli, asOf: work.asOf }),
        statute:
          statute === null
            ? null
            : { ...statute, wordingCheck: wordingCheck(statute, work.asOf) },
        unresolvedReason:
          statute === null && inconsistentKeys.has(key)
            ? LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT
            : null,
      };
    }),
  });
};
