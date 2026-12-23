import { Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import {
  createStatutePath,
  createStatuteRouteParams,
} from "@stll/api-contract/statute-route";
import { mapWithConcurrency } from "@stll/concurrency";
import { chunk } from "@stll/concurrency/chunk";

import {
  caseLawDecisionIdentifiers,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type CaseLawPublicReadDb,
  caseLawPublicReadDb,
} from "@/api/lib/case-law-public-read-db";
import { caseNumberKeysMatchSql } from "@/api/lib/case-law/case-number-match-key";
import { courtNameKeySql } from "@/api/lib/case-law/citation-court-hint";
import { CITATION_DECISION_TYPE_HINT_FAMILIES } from "@/api/lib/case-law/citation-decision-type-hint";
import { CITATION_COURT_COUNTRY_HOLDINGS } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { provisionAnchorLineage } from "@/api/lib/case-law/provision-anchor-lineage";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { readCappedByGroup } from "@/api/lib/db/read-bounded";
import { persistedCorpusAstSchema } from "@/api/lib/legal-search/corpus-ast";
import { resolveStatuteExpressionBatch } from "@/api/lib/legal-search/statute-expression-batch";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";

import type { DocumentCitationOccurrence } from "./extract";

export const CITATION_BATCH_SIZE = 200;

type Decision = Extract<DocumentCitationOccurrence, { kind: "decision" }>;
type Provision = Extract<DocumentCitationOccurrence, { kind: "provision" }>;
type NoTarget = {
  readerPath: null;
  resolution: "unresolved" | "ambiguous";
  decisionId: null;
  legislationDocumentId: null;
};
type DecisionTarget = {
  resolution: "resolved";
  readerPath: string;
  decisionId: SafeId<"caseLawDecision">;
  legislationDocumentId: null;
};
type ProvisionTarget = {
  resolution: "resolved";
  readerPath: string;
  decisionId: null;
  legislationDocumentId: SafeId<"legislationDocument">;
};

export type ResolvedDocumentCitation =
  | (Decision & (DecisionTarget | NoTarget))
  | (Provision & (ProvisionTarget | NoTarget));

export const UNRESOLVED = {
  resolution: "unresolved",
  readerPath: null,
  decisionId: null,
  legislationDocumentId: null,
} as const;
const AMBIGUOUS = {
  resolution: "ambiguous",
  readerPath: null,
  decisionId: null,
  legislationDocumentId: null,
} as const;

// A marked court names its own holding, including the historical cut-off.
// A bare docket without a jurisdiction cannot safely name a court system.
const decisionProbe = ({
  citation,
  jurisdiction,
  key,
  identifier,
}: Decision) => {
  const holding =
    citation.citedCourtCountry === null
      ? null
      : CITATION_COURT_COUNTRY_HOLDINGS[citation.citedCourtCountry];
  const country = holding?.jurisdiction ?? jurisdiction;
  if (country === null || !key) {
    return null;
  }
  return {
    country,
    key,
    type: identifier.type,
    before: holding?.decidedBefore ?? null,
    date: citation.citedDecisionDate,
    court: citation.citedCourtHint,
    sheet: citation.citedSheetNumber,
    kinds:
      citation.citedDecisionTypeHint === null
        ? null
        : CITATION_DECISION_TYPE_HINT_FAMILIES[citation.citedDecisionTypeHint],
  };
};

// A typed, indexed probe per distinct reference. Collapse aliases before
// limiting: two distinct eligible ids prove ambiguity, however many follow.
const decisionTargets = async (
  decisions: readonly Decision[],
  db: CaseLawPublicReadDb,
) => {
  const targets = new Map<Decision, DecisionTarget | NoTarget>();
  const groups = new Map<
    string,
    {
      probe: NonNullable<ReturnType<typeof decisionProbe>>;
      occurrences: Decision[];
    }
  >();
  for (const decision of decisions) {
    const probe = decisionProbe(decision);
    if (probe === null) {
      if (decision.jurisdiction === null) {
        targets.set(decision, AMBIGUOUS);
      }
      continue;
    }
    const key = JSON.stringify(probe);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { probe, occurrences: [decision] });
    } else {
      group.occurrences.push(decision);
    }
  }
  if (groups.size === 0) {
    return targets;
  }
  const entries = [...groups.values()];
  const requests = entries.map(({ probe }, position) => ({
    ...probe,
    position,
  }));
  const { rows, overflowed } = await db(async (tx) => {
    const d = publishedCaseLawDecisions;
    const ids = caseLawDecisionIdentifiers;
    const matching = tx
      .select({
        decisionId: d.id,
        country: d.country,
        court: d.court,
        language: d.language,
        slug: d.slug,
        caseNumber: d.caseNumber,
      })
      .from(ids)
      .innerJoin(d, eq(d.id, canonicalDecisionIdSql(ids.decisionId)))
      .innerJoin(caseLawSources, eq(d.sourceId, caseLawSources.id))
      .where(
        and(
          eq(ids.type, sql`q.type`),
          caseNumberKeysMatchSql(ids.normalizedValue, sql`q.key`),
          eq(d.country, sql`q.country`),
          inArray(d.country, [...CASE_LAW_SURFACE_COUNTRIES.pages]),
          redistributableCaseLawSourceFor(caseLawSources.descriptor),
          sql`(q.before IS NULL OR ${d.decisionDate} < q.before)`,
          sql`(q.date IS NULL OR ${d.decisionDate} = q.date)`,
          sql`(q.court IS NULL OR ${courtNameKeySql(sql`${d.court}`)} = ${courtNameKeySql(sql`q.court`)})`,
          sql`(q.kinds IS NULL OR lower(${d.decisionType}) = ANY(q.kinds))`,
          // A sheet on a different docket or inferred from the bare year
          // is not evidence that this is the order the document names.
          sql`(q.sheet IS NULL OR (
            ${d.metadata} ->> 'sheetNumber' = q.sheet
            AND ${caseNumberKeysMatchSql(d.citationKey, sql`q.key`)}
          ))`,
        ),
      )
      .groupBy(d.id, d.country, d.court, d.language, d.slug, d.caseNumber);
    // The second distinct decision is enough to rule out a unique match.
    return await readCappedByGroup(matching, {
      cap: 1,
      readRows: async (limited) => {
        const candidates = limited.as("candidates");
        return await tx
          .select({
            position: sql<number>`q.position`,
            decisionId: candidates.decisionId,
            country: candidates.country,
            court: candidates.court,
            language: candidates.language,
            slug: candidates.slug,
            caseNumber: candidates.caseNumber,
          })
          .from(
            sql`jsonb_to_recordset(${JSON.stringify(requests)}::text::jsonb)
        AS q(position integer, type text, key text, country text, before date, date date, court text, kinds text[], sheet text)`,
          )
          .innerJoinLateral(candidates, sql`true`)
          .limit(2 * requests.length);
      },
      groupKeyOf: (row) => row.position,
    });
  });
  const byPosition = Map.groupBy(rows, (row) => row.position);
  for (const [position, { occurrences }] of entries.entries()) {
    const matches = byPosition.get(position);
    const hit = matches?.at(0);
    if (!matches || !hit) {
      continue;
    }
    const target = !overflowed.has(position)
      ? ({
          resolution: "resolved",
          readerPath: createCaseLawDecisionPath(
            createCaseLawDecisionRouteParams({
              ...hit,
              languageAlternates: null,
            }),
          ),
          decisionId: hit.decisionId,
          legislationDocumentId: null,
        } as const)
      : AMBIGUOUS;
    for (const occurrence of occurrences) {
      targets.set(occurrence, target);
    }
  }
  return targets;
};

// A row can contain a whole statute. Keep only two such payloads at a time,
// and only the matching ids after checking the requested anchors.
const ACT_BATCH_SIZE = 2;
const provisionTargets = async (
  provisions: readonly Provision[],
  db: LegislationReadDb,
  asOf: string | undefined,
) => {
  const targets = new Map<Provision, ProvisionTarget | NoTarget>();
  const resolvable: (Provision & {
    jurisdiction: NonNullable<Provision["jurisdiction"]>;
    eli: string;
    anchor: string;
  })[] = [];
  for (const item of provisions) {
    if (
      item.jurisdiction === null ||
      item.eli === null ||
      item.anchor === null
    ) {
      targets.set(item, AMBIGUOUS);
      continue;
    }
    resolvable.push({
      ...item,
      jurisdiction: item.jurisdiction,
      eli: item.eli,
      anchor: item.anchor,
    });
  }
  const acts = [
    ...Map.groupBy(resolvable, (item) =>
      JSON.stringify([item.jurisdiction, item.eli]),
    ).values(),
  ];
  await mapWithConcurrency({
    items: chunk(acts, ACT_BATCH_SIZE),
    limit: 1,
    operation: async (group) => {
      const batch = group.flatMap((occurrences) => {
        const first = occurrences.at(0);
        return first?.jurisdiction
          ? [
              {
                country: first.jurisdiction,
                eli: first.eli,
                asOf: asOf ?? legalToday(first.jurisdiction),
                occurrences,
              },
            ]
          : [];
      });
      const rows = await resolveStatuteExpressionBatch(batch, db, "pages");
      for (const row of rows) {
        const act = batch.at(row.position);
        if (!act) {
          continue;
        }
        // The document worker only has tenant storage access. If a version
        // lives in corpus object storage the projection withholds its AST.
        // Keep the mention unresolved until a public reader can check it.
        const structure = v.safeParse(
          persistedCorpusAstSchema,
          row.documentAst,
        );
        if (
          !structure.success ||
          structure.output === null ||
          !("blocks" in structure.output)
        ) {
          continue;
        }
        // The ID route fixes this wording even when a newer one becomes current.
        const path = createStatutePath(
          createStatuteRouteParams({
            country: row.country,
            documentId: row.id,
            eli: row.eli,
            slug: null,
            version: null,
          }),
        );
        const wanted = Map.groupBy(act.occurrences, (item) => item.anchor);
        for (const block of structure.output.blocks) {
          for (const anchor of provisionAnchorLineage({
            jurisdiction: act.country,
            anchor: block.anchorId,
          })) {
            for (const occurrence of arrayOrEmpty(wanted.get(anchor))) {
              targets.set(occurrence, {
                resolution: "resolved",
                decisionId: null,
                legislationDocumentId: row.id,
                readerPath: `${path}#${encodeURIComponent(anchor)}`,
              });
            }
          }
        }
      }
    },
  });
  return targets;
};

type ResolveOptions = {
  asOf?: string;
  caseLawDb?: CaseLawPublicReadDb;
  legislationDb?: LegislationReadDb;
};

export const resolveDocumentCitations = async (
  citations: readonly DocumentCitationOccurrence[],
  {
    asOf,
    caseLawDb = caseLawPublicReadDb,
    legislationDb = legislationPublicReadDb,
  }: ResolveOptions = {},
): Promise<Result<ResolvedDocumentCitation[], unknown>> => {
  if (citations.length > CITATION_BATCH_SIZE) {
    return Result.err({
      type: "citation_batch_too_large",
      limit: CITATION_BATCH_SIZE,
    } as const);
  }
  return await Result.tryPromise(async () => {
    const decisions = await decisionTargets(
      citations.filter((item) => item.kind === "decision"),
      caseLawDb,
    );
    const provisions = await provisionTargets(
      citations.filter((item) => item.kind === "provision"),
      legislationDb,
      asOf,
    );
    return citations.map((item): ResolvedDocumentCitation =>
      item.kind === "decision"
        ? { ...item, ...(decisions.get(item) ?? UNRESOLVED) }
        : { ...item, ...(provisions.get(item) ?? UNRESOLVED) },
    );
  });
};
