import { Result } from "better-result";

import { legalToday } from "@stll/api-contract/public-country-legal-day";

import type { SafeId } from "@/api/lib/branded-types";
import {
  type CaseLawPublicReadDb,
  caseLawPublicReadDb,
  caseLawPublicReadUnderSchemaLane,
} from "@/api/lib/case-law-public-read-db";
import { CITATION_COURT_COUNTRY_HOLDINGS } from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  type PublishedDecisionReferenceOutcome,
  type PublishedDecisionReferenceProbe,
  resolvePublishedDecisionReferences,
} from "@/api/lib/case-law/public-reference-resolution";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import {
  citedActKey,
  readCorpusActLinks,
} from "@/api/lib/library/corpus-act-links";

import type { DocumentCitationOccurrence } from "./extract";

export const CITATION_BATCH_SIZE = 200;

type Decision = Extract<DocumentCitationOccurrence, { kind: "decision" }>;
type Provision = Extract<DocumentCitationOccurrence, { kind: "provision" }>;
type NoTarget = {
  resolution: "unresolved" | "ambiguous" | "not_checked";
  decisionId: null;
  legislationDocumentId: null;
};
type DecisionTarget = {
  resolution: "resolved";
  decisionId: SafeId<"caseLawDecision">;
  legislationDocumentId: null;
};
type ProvisionTarget = {
  resolution: "resolved";
  decisionId: null;
  legislationDocumentId: SafeId<"legislationDocument">;
};

export type ResolvedDocumentCitation =
  | (Decision & (DecisionTarget | NoTarget))
  | (Provision & (ProvisionTarget | NoTarget));

export const UNRESOLVED = {
  resolution: "unresolved",
  decisionId: null,
  legislationDocumentId: null,
} as const;
export const AMBIGUOUS = {
  resolution: "ambiguous",
  decisionId: null,
  legislationDocumentId: null,
} as const;
export const NOT_CHECKED = {
  resolution: "not_checked",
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
}: Decision): Omit<PublishedDecisionReferenceProbe, "position"> | null => {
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
    typeHint: citation.citedDecisionTypeHint,
  };
};

const toDecisionTarget = (
  outcome: PublishedDecisionReferenceOutcome,
): DecisionTarget | NoTarget => {
  if (outcome.status === "resolved") {
    return {
      resolution: "resolved",
      decisionId: outcome.decisionId,
      legislationDocumentId: null,
    };
  }
  return outcome.status === "ambiguous" ? AMBIGUOUS : UNRESOLVED;
};

const decisionTargets = async (
  decisions: readonly Decision[],
  db: CaseLawPublicReadDb,
) => {
  const targets = new Map<Decision, DecisionTarget | NoTarget>();
  const groups = new Map<
    string,
    {
      probe: Omit<PublishedDecisionReferenceProbe, "position">;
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
  const probes: PublishedDecisionReferenceProbe[] = entries.map(
    ({ probe }, position) => ({ ...probe, position }),
  );
  const outcomes = await caseLawPublicReadUnderSchemaLane(
    db,
    async (tx) => await resolvePublishedDecisionReferences(tx, probes),
  );
  for (const outcome of outcomes) {
    const entry = entries.at(outcome.position);
    if (entry === undefined) {
      continue;
    }
    const target = toDecisionTarget(outcome);
    for (const occurrence of entry.occurrences) {
      targets.set(occurrence, target);
    }
  }
  return targets;
};

/**
 * Resolve which published ACT is meant from Postgres metadata alone (never
 * reading AST columns or corpus object storage). Anchor existence is not
 * asserted here; read-time link construction builds the current-wording URL
 * plus the cited provision's anchor.
 */
const provisionTargets = async (
  provisions: readonly Provision[],
  db: LegislationReadDb,
  asOf: string | undefined,
) => {
  const targets = new Map<Provision, ProvisionTarget | NoTarget>();
  const resolvable: {
    occurrence: Provision;
    eli: string;
    citedOn: string;
  }[] = [];
  for (const occurrence of provisions) {
    if (
      occurrence.jurisdiction === null ||
      occurrence.eli === null ||
      occurrence.anchor === null
    ) {
      targets.set(occurrence, AMBIGUOUS);
      continue;
    }
    resolvable.push({
      occurrence,
      eli: occurrence.eli,
      citedOn: asOf ?? legalToday(occurrence.jurisdiction),
    });
  }
  if (resolvable.length === 0) {
    return targets;
  }
  const links = await readCorpusActLinks(
    resolvable.map(({ eli, citedOn }) => ({ eli, citedOn })),
    db,
  );
  for (const { occurrence, eli, citedOn } of resolvable) {
    const link = links.get(citedActKey({ eli, citedOn }));
    if (link !== undefined) {
      targets.set(occurrence, {
        resolution: "resolved",
        decisionId: null,
        legislationDocumentId: link.documentId,
      });
    }
  }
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
