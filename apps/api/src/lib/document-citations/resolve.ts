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

type DecisionResolution =
  | {
      resolution: "resolved";
      decisionId: SafeId<"caseLawDecision">;
      legislationDocumentId: null;
    }
  | {
      resolution: "unresolved" | "ambiguous" | "not_checked";
      decisionId: null;
      legislationDocumentId: null;
    };

type ProvisionResolution =
  | {
      resolution: "resolved";
      eli: string;
      anchor: string;
      decisionId: null;
      legislationDocumentId: SafeId<"legislationDocument">;
    }
  | {
      resolution: "unresolved" | "not_checked";
      eli: string;
      anchor: string;
      decisionId: null;
      legislationDocumentId: null;
    }
  | {
      resolution: "ambiguous";
      eli: string | null;
      anchor: string | null;
      decisionId: null;
      legislationDocumentId: null;
    };

export type ResolvedDocumentCitation =
  | (Decision & DecisionResolution)
  | (Omit<Provision, "eli" | "anchor"> & ProvisionResolution);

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

/**
 * Fallback outcome when corpus lookup fails or is short-circuited: an
 * occurrence already known to be ambiguous without a corpus read stays
 * `ambiguous` (preserving `document_citations_reference_check`), while
 * checkable occurrences become `not_checked`.
 */
export const fallbackUncheckedCitation = (
  item: DocumentCitationOccurrence,
): ResolvedDocumentCitation => {
  if (item.kind === "decision") {
    return item.jurisdiction === null
      ? { ...item, ...AMBIGUOUS }
      : { ...item, ...NOT_CHECKED };
  }
  if (item.jurisdiction === null || item.eli === null || item.anchor === null) {
    return { ...item, ...AMBIGUOUS };
  }
  return {
    ...item,
    eli: item.eli,
    anchor: item.anchor,
    ...NOT_CHECKED,
  };
};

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
): DecisionResolution => {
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
  const targets = new Map<Decision, DecisionResolution>();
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
  const targets = new Map<Provision, ProvisionResolution>();
  const resolvable: {
    occurrence: Provision;
    eli: string;
    anchor: string;
    citedOn: string;
  }[] = [];
  for (const occurrence of provisions) {
    if (
      occurrence.jurisdiction === null ||
      occurrence.eli === null ||
      occurrence.anchor === null
    ) {
      targets.set(occurrence, {
        ...AMBIGUOUS,
        eli: occurrence.eli,
        anchor: occurrence.anchor,
      });
      continue;
    }
    resolvable.push({
      occurrence,
      eli: occurrence.eli,
      anchor: occurrence.anchor,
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
  for (const { occurrence, eli, anchor, citedOn } of resolvable) {
    const link = links.get(citedActKey({ eli, citedOn }));
    if (link !== undefined) {
      targets.set(occurrence, {
        resolution: "resolved",
        eli,
        anchor,
        decisionId: null,
        legislationDocumentId: link.documentId,
      });
    } else {
      targets.set(occurrence, {
        ...UNRESOLVED,
        eli,
        anchor,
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
    return citations.map((item): ResolvedDocumentCitation => {
      if (item.kind === "decision") {
        return { ...item, ...(decisions.get(item) ?? UNRESOLVED) };
      }
      const target = provisions.get(item);
      if (target !== undefined) {
        return { ...item, ...target };
      }
      return item.eli === null || item.anchor === null
        ? { ...item, ...AMBIGUOUS }
        : { ...item, eli: item.eli, anchor: item.anchor, ...UNRESOLVED };
    });
  });
};
