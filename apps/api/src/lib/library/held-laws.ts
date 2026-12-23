import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, or, sql } from "drizzle-orm";

import { extractCaseLawDecisionIdFromIdRouteParam } from "@stll/api-contract/case-law-decision-route";
import { caseNumberMatchKey } from "@stll/api-contract/case-number-match-key";
import { extractStatuteDocumentIdFromRouteParam } from "@stll/api-contract/statute-route";
import { mapWithConcurrency } from "@stll/concurrency";
import { chunk } from "@stll/concurrency/chunk";
import {
  DECISION_IDENTIFIER_TYPES,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import {
  type CaseLawPublicReadDb,
  caseLawPublicReadDb,
} from "@/api/lib/case-law-public-read-db";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { resolvePublishedDecisionIdsByKeys } from "@/api/lib/case-law/resolve-decision-ids-by-keys";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import {
  type CorpusNamedLaw,
  corpusNamedLawKey,
  type HeldLaw,
  type HeldLawReader,
} from "./stated-citations";

class HeldLawReadError extends TaggedError("HeldLawReadError")<{
  message: string;
  cause: unknown;
}> {}

type ReaderAct = Extract<CorpusNamedLaw, { type: "reader_act" }>;
type ReaderDecision = Extract<CorpusNamedLaw, { type: "reader_decision" }>;

/** Addresses read in one statement, and how many reads run at once. */
const ACT_BATCH = 100;
const READ_CONCURRENCY = 2;

/** The acts a batch of the reader's own addresses shows. */
const readActBatch = async (
  batch: readonly ReaderAct[],
  legislationDb: LegislationReadDb,
): Promise<[string, HeldLaw][]> => {
  const requested = batch.map(({ route }, position) => ({
    position,
    country: route.country.toUpperCase(),
    slug: route.slug,
    id: extractStatuteDocumentIdFromRouteParam(route.slug),
  }));
  const rows = await legislationDb(async (tx) => {
    const document = tx
      .select({
        eli: legislationDocuments.eli,
        versionValidFrom: legislationDocuments.versionValidFrom,
      })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          eq(legislationDocuments.country, sql`requested.country`),
          or(
            eq(legislationDocuments.slug, sql`requested.slug`),
            eq(legislationDocuments.id, sql`requested.id`),
          ),
          publishedLegislationDocumentFor("pages"),
        ),
      )
      .orderBy(asc(legislationDocuments.eli), asc(legislationDocuments.id))
      .limit(1)
      .as("document");
    return await tx
      .select({
        position: sql<number>`requested.position`,
        eli: document.eli,
        versionValidFrom: document.versionValidFrom,
      })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(requested)}::text::jsonb) AS requested(position integer, country text, slug text, id uuid)`,
      )
      .innerJoinLateral(document, sql`true`)
      .limit(batch.length);
  });
  return rows.map(({ position, eli, versionValidFrom }) => {
    const act = batch[position] ?? panic("An act nobody asked for");
    const isOneWording =
      extractStatuteDocumentIdFromRouteParam(act.route.slug) !== null;
    return [
      corpusNamedLawKey(act),
      { type: "act", eli, date: isOneWording ? versionValidFrom : null },
    ];
  });
};

const readReaderActs = async (
  acts: readonly ReaderAct[],
  legislationDb: LegislationReadDb,
): Promise<[string, HeldLaw][]> =>
  (
    await mapWithConcurrency({
      items: chunk(acts, ACT_BATCH),
      limit: READ_CONCURRENCY,
      operation: async (batch) => await readActBatch(batch, legislationDb),
    })
  ).flat();

const readReaderDecisions = async (
  decisions: readonly ReaderDecision[],
  caseLawDb: CaseLawPublicReadDb,
): Promise<[string, HeldLaw][]> =>
  (
    await mapWithConcurrency({
      items: decisions,
      limit: READ_CONCURRENCY,
      operation: async (decision): Promise<[string, HeldLaw][]> => {
        const { country, language, slug } = decision.route;
        const id = extractCaseLawDecisionIdFromIdRouteParam(slug);
        const decisionId = await withRedistributableSubject(
          caseLawDb,
          "pages",
          id === null
            ? { kind: "slug", country, slug, language }
            : { kind: "id", id: brandPersistedCaseLawDecisionId(id) },
          async (subject) => await Promise.resolve(subject.id),
        );
        return decisionId === null
          ? []
          : [[corpusNamedLawKey(decision), { type: "decision", decisionId }]];
      },
    })
  ).flat();

const ecliKey = (ecli: string): string =>
  caseNumberMatchKey(
    normalizeStructuredDecisionIdentifier({
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      value: ecli,
    }),
  );

export const heldLawReaderFor =
  (
    legislationDb: LegislationReadDb,
    caseLawDb: CaseLawPublicReadDb,
  ): HeldLawReader =>
  async (laws) => {
    const acts = laws.filter((law) => law.type === "reader_act");
    const decisions = laws.filter((law) => law.type === "reader_decision");
    const eclis = laws.filter((law) => law.type === "decision");
    const byEcli = await resolvePublishedDecisionIdsByKeys(
      eclis.map(({ ecli }) => ecliKey(ecli)),
      caseLawDb,
    );
    if (Result.isError(byEcli)) {
      return byEcli;
    }
    const cited = eclis.flatMap((law): [string, HeldLaw][] => {
      const decisionId = byEcli.value.get(ecliKey(law.ecli));
      return decisionId === undefined
        ? []
        : [[corpusNamedLawKey(law), { type: "decision", decisionId }]];
    });
    return await Result.tryPromise({
      try: async () =>
        new Map([
          ...cited,
          ...(await readReaderActs(acts, legislationDb)),
          ...(await readReaderDecisions(decisions, caseLawDb)),
        ]),
      catch: (cause) =>
        new HeldLawReadError({
          message: "Could not read the acts and decisions a book links to",
          cause,
        }),
    });
  };

export const readPublicHeldLaws = heldLawReaderFor(
  legislationPublicReadDb,
  caseLawPublicReadDb,
);
