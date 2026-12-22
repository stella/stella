import { eq } from "drizzle-orm";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import type { CitationCheckDecision } from "@/api/handlers/case-law/citations/check.logic";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";
import { readPublicDecisionLanguageAlternatesInTx } from "@/api/lib/case-law/language-alternates";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";

/**
 * The decision a citation links to, under the gates its public page answers
 * to. Null when no such decision is public.
 *
 * A link already says which decision is meant, so its number is not read
 * again: a number may be held by several decisions (a judgment and an
 * opinion, a decision and its translations), and reading it could answer
 * with another one than the link opens.
 */
export const readLinkedDecision = async (
  caseLawDb: CaseLawPublicReadDb,
  decisionId: SafeId<"caseLawDecision">,
): Promise<CitationCheckDecision | null> =>
  await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id: decisionId },
    async ({ countries, id, tx }) => {
      const [row] = await tx
        .select({
          id: publishedCaseLawDecisions.id,
          caseNumber: publishedCaseLawDecisions.caseNumber,
          country: publishedCaseLawDecisions.country,
          court: publishedCaseLawDecisions.court,
          courtId: publishedCaseLawDecisions.courtId,
          decisionDate: publishedCaseLawDecisions.decisionDate,
          decisionType: publishedCaseLawDecisions.decisionType,
          language: publishedCaseLawDecisions.language,
          languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
          slug: publishedCaseLawDecisions.slug,
        })
        .from(publishedCaseLawDecisions)
        .where(eq(publishedCaseLawDecisions.id, id))
        .limit(1);
      if (row === undefined) {
        return null;
      }
      const { courtId, decisionType, languageGroupKey, ...decision } = row;
      const alternates = await readPublicDecisionLanguageAlternatesInTx(
        tx,
        [languageGroupKey],
        countries,
      );
      const registry = await readCourtRegistry(
        async () => await loadPublicCourtWeightsWithin(tx),
      );
      return {
        ...decision,
        courtAbbreviation: courtPresentation(registry, { ...decision, courtId })
          .courtAbbreviation,
        decisionTypeKind: classifiedDecisionTypeKind(
          decisionType,
          decision.country,
        ),
        languageAlternates: alternates.alternatesFor({
          id: decision.id,
          languageGroupKey,
        }),
      };
    },
  );
