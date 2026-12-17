import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { CourtTierLabel } from "@stll/api-contract/case-law-court-tiers";
import type { CaseLawDecisionLanguageAlternate } from "@stll/api-contract/case-law-decision-route";
import { isPublicCaseLawPageCountry } from "@stll/api-contract/case-law-launch-readiness";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import { readPublicDecisionLanguageAlternatesByGroup } from "@/api/lib/case-law/language-alternates";
import { loadPublicCourtWeights } from "@/api/lib/case-law/public-case-law-config";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * A decision as a compact reference draws it elsewhere in the product: the
 * court chip, the case number and the date, plus what a client needs to open
 * the decision itself.
 */
export type PublicDecisionBadge = {
  caseNumber: string;
  country: string;
  court: string;
  courtAbbreviation: string | null;
  courtTier: CourtTierLabel;
  decisionDate: string | null;
  id: SafeId<"caseLawDecision">;
  language: string | null;
  languageAlternates: readonly CaseLawDecisionLanguageAlternate[];
  slug: string | null;
};

type ReadPublicDecisionBadgesOptions = {
  caseLawDb?: CaseLawPublicReadDb;
  decisionIds: readonly SafeId<"caseLawDecision">[];
  /** The court registry the chip is drawn from; a harness supplies its own. */
  readCourtWeights?: () => Promise<CourtWeightMap>;
};

const selectBadgeRows = async (
  tx: CaseLawPublicReadTransaction,
  ids: readonly ResolvedDecisionId[],
) =>
  ids.length === 0
    ? []
    : await tx
        .select({
          caseNumber: publishedCaseLawDecisions.caseNumber,
          country: publishedCaseLawDecisions.country,
          court: publishedCaseLawDecisions.court,
          courtId: publishedCaseLawDecisions.courtId,
          decisionDate: publishedCaseLawDecisions.decisionDate,
          ecli: publishedCaseLawDecisions.ecli,
          id: publishedCaseLawDecisions.id,
          language: publishedCaseLawDecisions.language,
          languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
          slug: publishedCaseLawDecisions.slug,
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(and(publishedDecisionAmong(ids), redistributableCaseLawSource))
        .limit(ids.length);

/**
 * The badges of named decisions, keyed by id, in one snapshot. An absorbed
 * row's id draws the decision it went into.
 *
 * Read through the public gate: a decision that is no longer published,
 * redistributable or in a public country is absent from the map, exactly as
 * the reader would answer "not found" for it. A failed read is an error, not
 * an empty map, so a caller can tell "nothing to draw" from "could not tell".
 * The court registry degrades on its own: without it a badge has no chip.
 */
export const readPublicDecisionBadges = async ({
  caseLawDb = caseLawPublicReadDb,
  decisionIds,
  readCourtWeights = loadPublicCourtWeights,
}: ReadPublicDecisionBadgesOptions): Promise<
  Result<
    ReadonlyMap<SafeId<"caseLawDecision">, PublicDecisionBadge>,
    HandlerError<500>
  >
> => {
  const uniqueIds = [...new Set(decisionIds)];
  if (uniqueIds.length === 0) {
    return Result.ok(new Map());
  }
  return await Result.tryPromise({
    try: async () => {
      const [{ rows, resolutions }, courtWeights] = await Promise.all([
        caseLawDb(
          async (tx) => {
            const opened = await resolveDecisionIds(tx, uniqueIds);
            return {
              rows: await selectBadgeRows(tx, resolvedDecisionIdsOf(opened)),
              resolutions: opened,
            };
          },
          { isolation: "repeatable-read" },
        ),
        readCourtRegistry(readCourtWeights),
      ]);
      const publicRows = rows.filter((row) =>
        isPublicCaseLawPageCountry(row.country),
      );
      const alternatesByGroupKey =
        await readPublicDecisionLanguageAlternatesByGroup({
          caseLawDb,
          languageGroupKeys: [
            ...new Set(
              publicRows
                .map((row) => row.languageGroupKey)
                .filter((value): value is string => value !== null),
            ),
          ],
        });
      const badges = new Map<SafeId<"caseLawDecision">, PublicDecisionBadge>(
        publicRows.map((row) => {
          const presentation = courtPresentation(courtWeights, row);
          return [
            row.id,
            {
              caseNumber: row.caseNumber,
              country: row.country,
              court: row.court,
              courtAbbreviation: presentation.courtAbbreviation,
              courtTier: presentation.courtTier,
              decisionDate: row.decisionDate,
              id: row.id,
              language: row.language,
              // Only what opening the decision needs: which languages it
              // reads in, not a page of alternate rows per badge.
              languageAlternates: alternatesByGroupKey
                .alternatesFor(row.languageGroupKey)
                .map(({ language }) => ({ language })),
              slug: row.slug,
            },
          ] as const;
        }),
      );
      // Keyed by the id asked for: an absorbed row's badge is the decision
      // it opens, whose own id the badge carries.
      return new Map(
        [...resolutions.values()].flatMap(({ requestedId, decisionId }) => {
          const badge = badges.get(decisionIdOf(decisionId));
          return badge === undefined ? [] : [[requestedId, badge] as const];
        }),
      );
    },
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Reading decision badges failed",
        cause,
      }),
  });
};
