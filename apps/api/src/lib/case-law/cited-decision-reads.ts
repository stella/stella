/**
 * The decisions a tenant's stored citations name, read on the public
 * corpus's own connection, for tenant code that holds no public-read
 * transaction.
 */
import { and, eq } from "drizzle-orm";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";

/** What a stored citation shows of the decision it opens. */
export type CitedDecision = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  court: string;
  country: string;
  language: string;
  slug: string | null;
};

/** A reader of the decisions named ids open, as tenant reads take it. */
export type CitedDecisionsReader = (
  ids: readonly SafeId<"caseLawDecision">[],
) => Promise<ReadonlyMap<string, CitedDecision>>;

/**
 * The decision each named id opens, keyed by the id as named: an absorbed
 * row's id opens the decision it went into (`resolveDecisionIds`), and an id
 * no published decision answers to is absent.
 */
export const readCitedDecisions = async (
  ids: readonly SafeId<"caseLawDecision">[],
  /** The public case-law reader; tests pass their own. */
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<ReadonlyMap<string, CitedDecision>> =>
  ids.length === 0
    ? new Map()
    : await caseLawDb(
        async (tx) => {
          const resolutions = await resolveDecisionIds(tx, ids);
          const resolved = resolvedDecisionIdsOf(resolutions);
          const rows = await tx
            .select({
              id: publishedCaseLawDecisions.id,
              caseNumber: publishedCaseLawDecisions.caseNumber,
              court: publishedCaseLawDecisions.court,
              country: publishedCaseLawDecisions.country,
              language: publishedCaseLawDecisions.language,
              slug: publishedCaseLawDecisions.slug,
            })
            .from(publishedCaseLawDecisions)
            .innerJoin(
              caseLawSources,
              eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
            )
            .where(
              and(
                publishedDecisionAmong(resolved),
                redistributableCaseLawSource,
              ),
            )
            .limit(resolved.length);
          const decisionById = new Map<string, CitedDecision>(
            rows.map((row) => [row.id, row]),
          );
          return new Map(
            [...resolutions.values()].flatMap(({ requestedId, decisionId }) => {
              const decision = decisionById.get(decisionIdOf(decisionId));
              return decision === undefined
                ? []
                : [[String(requestedId), decision] as const];
            }),
          );
        },
        { isolation: "repeatable-read" },
      );
