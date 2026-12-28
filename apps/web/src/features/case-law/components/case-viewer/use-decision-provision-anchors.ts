import { useQueries, useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type { ProvisionPlacementFailure } from "@stll/api-contract/provision-placement";
import {
  DECISION_DATE_VERSION_BASIS,
  provisionVersionAsOf,
} from "@stll/api-contract/provision-version-basis";
import { statuteAnchorNestingFor } from "@stll/api-contract/statute-anchor-schemes";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import {
  pickCitedVersion,
  referencesOutsideVersion,
  versionCoversDate,
  wordingDayOf,
} from "@stll/api-contract/statute-version";
import { locateAbbreviatedProvisionCitations } from "@stll/decision-reader/fallback-legal-anchors";
import { provisionOccurrenceContexts } from "@stll/decision-reader/provision-anchors";
import type {
  DecisionProvisionAnchor,
  ExternalDecisionProvisionAnchor,
} from "@stll/decision-reader/reader-types";
import type { Block } from "@stll/legal-ast/document-ast";
import { provisionHeadingAnchor } from "@stll/legal-ast/provision-preview";
import { euProvisionSourceUrl } from "@stll/legal-atlas/eu-provision-citations";
import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";
import type { SupportedProvisionCitationGrammar } from "@stll/legal-atlas/provision-citation-grammars";
import { useExternalSyncEffect } from "@stll/ui/effects";

import type { ProvisionRow } from "@/features/case-law/components/case-viewer/provisions-cited.logic";
import type { DecisionReaderSurface } from "@/features/case-law/decision-reader-surfaces";
import { formatProvisionLabel } from "@/features/case-law/provision-label";
import { resolveProvisionDocument } from "@/features/case-law/provision-placement";
import {
  allowsLegacyProvisionFallback,
  citedWorkAtDateKey,
  decisionProvisionsForLinkingOptions,
  statuteByCitedWork,
  statutesResolveOptions,
} from "@/features/case-law/queries/provisions";
import type { ResolvedCitedStatute } from "@/features/case-law/queries/provisions";
import { useProvisionPartRenderer } from "@/features/case-law/use-provision-part-renderer";
import { useProvisionPlacementTelemetry } from "@/features/case-law/use-provision-placement-telemetry";
import { statuteVersionsOptions } from "@/features/statutes/queries/statutes";
import { getAnalytics } from "@/lib/analytics/provider";
import { optionalArray } from "@/lib/arrays";
import { decisionDateToIso } from "@/lib/decision-date";
import { ClientTelemetryError } from "@/lib/errors/telemetry";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import type { SafeId } from "@/lib/safe-id";
import { useQueryViewError, useQueryViewErrors } from "@/lib/use-query-view";

// The items a read settled with, or undefined while it has none to show.
const itemsOf = <TData, TError>(
  view: QueryView<TData, TError>,
): TData | undefined => (view.type === "items" ? view.items : undefined);

type UseDecisionProvisionAnchorsOptions = {
  blocks: readonly Block[];
  /** The citing court's jurisdiction; null while the decision is loading. */
  country: string | null;
  decisionDate: string | null;
  court: string | null;
  caseNumber: string | null;
  decisionId: SafeId<"caseLawDecision">;
  surface: DecisionReaderSurface;
};

/**
 * The grammar of the citing court, or null where its citations read as text.
 * A decision row is history and may carry a code no jurisdiction declares;
 * such a code is reported when it is first seen rather than parsed by
 * another country's grammar.
 */
const useCitingProvisionCitationGrammar = (
  country: string | null,
): SupportedProvisionCitationGrammar | null => {
  const declared =
    country !== null && isCaseLawJurisdiction(country) ? country : null;
  const undeclared = declared === null ? country : null;
  useExternalSyncEffect(() => {
    if (undeclared === null) {
      return;
    }
    getAnalytics().captureError(
      new ClientTelemetryError({
        area: "case-law-provision-grammar",
        message: `[Case-law provision grammar] Undeclared jurisdiction ${undeclared}`,
      }),
      {
        fingerprintKey:
          "useCitingProvisionCitationGrammar:ClientTelemetryError",
        scope: {
          type: "handler",
          handlerId: "useCitingProvisionCitationGrammar:ClientTelemetryError",
        },
      },
    );
  }, [undeclared]);
  if (declared === null) {
    return null;
  }
  const grammar = PROVISION_CITATION_GRAMMARS[declared];
  return grammar.status === "supported" && grammar.target === "hosted"
    ? grammar
    : null;
};

type WorkKey = { asOf: string; eli: string; jurisdiction: string };

/**
 * A work to resolve, carrying the references that named it. The array is the
 * one the grouping accumulates into, so references seen after the work was
 * collected are in it too.
 */
type LinkedWork = WorkKey & {
  rows: Parameters<typeof provisionVersionAsOf>[0][];
};

const workKeyOf = ({
  eli,
  jurisdiction,
}: Pick<WorkKey, "eli" | "jurisdiction">): string => `${jurisdiction}/${eli}`;

const collectHostedWorks = (
  rows: readonly ProvisionRow[],
  decisionAsOf: string | null,
): LinkedWork[] => {
  const works: LinkedWork[] = [];
  const seen = new Set<string>();
  const rowsByWork = new Map<
    string,
    Parameters<typeof provisionVersionAsOf>[0][]
  >();
  for (const row of rows) {
    if (row.jurisdiction === "EU" || row.workEli === null) {
      continue;
    }
    const key = workKeyOf({ eli: row.workEli, jurisdiction: row.jurisdiction });
    let workRows = rowsByWork.get(key);
    if (workRows === undefined) {
      workRows = [];
      rowsByWork.set(key, workRows);
    }
    workRows.push(row);
    const asOf = provisionVersionAsOf(row, decisionAsOf);
    if (asOf === null) {
      continue;
    }
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    works.push({
      asOf,
      eli: row.workEli,
      jurisdiction: row.jurisdiction,
      rows: workRows,
    });
  }
  return works;
};

/**
 * The provisions a decision applies, each resolved to the consolidation it
 * was made against, ready to be located in the text. A reference whose work
 * the corpus does not hold, or whose cited version is not yet known, is left
 * out: it reads as text until it can link somewhere it belongs.
 */
export const useDecisionProvisionAnchors = ({
  blocks,
  country,
  court,
  caseNumber,
  decisionDate,
  decisionId,
  surface,
}: UseDecisionProvisionAnchorsOptions) => {
  const renderPart = useProvisionPartRenderer();
  const dataQuery = useQuery(decisionProvisionsForLinkingOptions(decisionId));
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useDecisionProvisionAnchors:query");
  const data = itemsOf(dataView);
  const rows = optionalArray(data?.items);
  // The list carries the wording of the provisions it could read, keyed by
  // the server that resolved them; a row it could not read hovers to its own
  // preview request.
  const previewByKey = new Map(
    optionalArray(data?.previews).map(
      (preview) => [preview.key, preview] as const,
    ),
  );

  const grammar = useCitingProvisionCitationGrammar(country);
  const fallbackReferences =
    grammar === null || !allowsLegacyProvisionFallback(data)
      ? []
      : locateAbbreviatedProvisionCitations(blocks, grammar);
  const decisionAsOf = decisionDateToIso(decisionDate);
  const works = collectHostedWorks(rows, decisionAsOf);
  for (const reference of fallbackReferences) {
    if (decisionAsOf === null) {
      continue;
    }
    const key = workKeyOf({
      eli: reference.abbreviation.eli,
      jurisdiction: reference.jurisdiction,
    });
    const existing = works.find((work) => workKeyOf(work) === key);
    if (existing !== undefined) {
      existing.rows.push({
        versionBasis: DECISION_DATE_VERSION_BASIS,
        versionValidFrom: decisionAsOf,
      });
      continue;
    }
    works.push({
      asOf: decisionAsOf,
      eli: reference.abbreviation.eli,
      jurisdiction: reference.jurisdiction,
      rows: [
        {
          versionBasis: DECISION_DATE_VERSION_BASIS,
          versionValidFrom: decisionAsOf,
        },
      ],
    });
  }

  // Every cited work resolves in one request, however many the text names.
  const citedWorks = works.map((work) => ({
    asOf: work.asOf,
    country: work.jurisdiction,
    eli: work.eli,
  }));
  const resolvedQuery = useQuery(statutesResolveOptions(citedWorks));
  const resolvedView = queryView(resolvedQuery);
  useQueryViewError(resolvedView, "useDecisionProvisionAnchors:query-2");
  const resolved = itemsOf(resolvedView);
  const statutesPending = resolvedQuery.isPending;
  const resolvedByCitedWork = statuteByCitedWork(resolved);
  const statuteByWork = new Map<string, ResolvedCitedStatute>();
  for (const [index, work] of works.entries()) {
    const citedWork = citedWorks[index];
    const statute =
      citedWork === undefined
        ? undefined
        : resolvedByCitedWork.get(citedWorkAtDateKey(citedWork));
    if (statute !== undefined) {
      statuteByWork.set(workKeyOf(work), statute);
    }
  }

  // Only a work some reference reaches past reads its version list; the
  // consolidation already resolved answers every reference it covers.
  const versionedWorks: { key: string; statuteId: string }[] = [];
  for (const work of works) {
    const key = workKeyOf(work);
    const statute = statuteByWork.get(key);
    if (
      statute === undefined ||
      !referencesOutsideVersion(statute, {
        decisionAsOf,
        references: work.rows,
      })
    ) {
      continue;
    }
    versionedWorks.push({ key, statuteId: statute.id });
  }
  const versions = useQueries({
    queries: versionedWorks.map(({ statuteId }) =>
      statuteVersionsOptions(statuteId),
    ),
  });
  const versionsByWork = new Map<
    string,
    NonNullable<(typeof versions)[number]["data"]>
  >();
  const versionViews = versions.map((query) => queryView(query));
  useQueryViewErrors(versionViews, "useDecisionProvisionAnchors:query-3");
  for (const [index, { key }] of versionedWorks.entries()) {
    const view = versionViews.at(index);
    if (view === undefined) {
      continue;
    }
    if (view.type === "items") {
      versionsByWork.set(key, view.items);
    }
  }

  const occurrences = provisionOccurrenceContexts(
    rows.map((row) => ({
      id: `${row.anchor}-${String(row.spanStart)}`,
      reference: row,
      sentenceText: row.sentenceText,
      spanStart: row.spanStart,
    })),
  );
  const anchors: DecisionProvisionAnchor[] = [];
  const externalAnchors: ExternalDecisionProvisionAnchor[] = [];
  const failures: ProvisionPlacementFailure[] = [];
  if (data !== undefined && data.nextCursor !== null) {
    failures.push({ id: "linking-page-limit", reason: "page-limit-reached" });
  }
  for (const row of rows) {
    const id = `${row.anchor}-${String(row.spanStart)}`;
    if (row.jurisdiction === "EU") {
      const href = euProvisionSourceUrl(row.workIdentifier, row);
      if (href === null) {
        failures.push({ id, reason: "work-identity-invalid" });
        continue;
      }
      externalAnchors.push({
        id,
        occurrence: occurrences.get(id),
        reference: row,
        sentenceText: row.sentenceText,
        spanStart: row.spanStart,
        spanEnd: row.spanEnd,
        target: { href },
      });
      continue;
    }
    const key = workKeyOf({
      eli: row.workEli ?? "",
      jurisdiction: row.jurisdiction,
    });
    const statute = statuteByWork.get(key);
    const versionIndex = versionedWorks.findIndex((work) => work.key === key);
    const versionQuery =
      versionIndex === -1 ? undefined : versions.at(versionIndex);
    const asOf = provisionVersionAsOf(row, decisionAsOf);
    const placement = resolveProvisionDocument({
      row,
      asOf,
      statute,
      versions: optionalArray(versionsByWork.get(key)),
      statuteState: statutesPending ? "loading" : "settled",
      versionsState: versionQuery?.isPending === true ? "loading" : "settled",
    });
    switch (placement.status) {
      case "pending":
        continue;
      case "unplaced":
        failures.push({ id, reason: placement.reason });
        continue;
      case "placed":
        break;
      default: {
        placement satisfies never;
        panic("Unknown provision placement outcome");
      }
    }
    const document = placement.document;
    // A seed only: one when this reader never had reason to read the list.
    // The provision view reads it itself and counts from there.
    const versionCount = versionsByWork.get(key)?.length ?? 1;
    // The card quotes the consolidation the link opens, so a preview read
    // from another one is dropped rather than shown beside the wrong link.
    const preview =
      row.previewKey === null ? undefined : previewByKey.get(row.previewKey);
    anchors.push({
      id,
      occurrence: occurrences.get(id),
      reference: row,
      sentenceText: row.sentenceText,
      spanStart: row.spanStart,
      spanEnd: row.spanEnd,
      target: {
        windowEnd: legislationWindowEnd(document),
        document: {
          country: document.country,
          eli: document.eli,
          id: document.id,
          slug: document.slug,
          versionValidFrom: document.versionValidFrom,
        },
        preview: preview?.documentId === document.id ? preview : null,
        payload: {
          decisionContext:
            court === null || caseNumber === null
              ? undefined
              : { court, caseNumber, appliedDocumentId: document.id },
          anchorId: provisionHeadingAnchor(
            row.anchor,
            statuteAnchorNestingFor(row.jurisdiction),
          ),
          highlightAnchorId: row.anchor,
          wording: {
            type: "on_day",
            // An act that had ended by then is read on its last day in force.
            day: wordingDayOf(
              document,
              asOf ?? panic("A placed provision has no reading day"),
            ),
          },
          documentId: document.id,
          eli: row.workEli ?? panic("Placed provision has no work ELI"),
          jurisdiction: row.jurisdiction,
          provisionLabel: formatProvisionLabel(
            row.jurisdiction,
            row,
            renderPart,
          ),
          statuteTitle: statuteDisplayLabel(document).text,
          versionCount,
          versionValidFrom: document.versionValidFrom,
        },
      },
    });
  }

  for (const reference of fallbackReferences) {
    if (decisionAsOf === null) {
      continue;
    }
    const { eli } = reference.abbreviation;
    const key = workKeyOf({ eli, jurisdiction: reference.jurisdiction });
    const statute = statuteByWork.get(key);
    if (statute === undefined) {
      continue;
    }
    const document = versionCoversDate(statute, decisionAsOf)
      ? statute
      : pickCitedVersion(optionalArray(versionsByWork.get(key)), decisionAsOf);
    if (document === null) {
      continue;
    }
    anchors.push({
      exactSpan: {
        blockId: reference.blockId,
        end: reference.end,
        start: reference.start,
      },
      id: reference.id,
      reference: reference.reference,
      sentenceText: reference.sentenceText,
      spanStart: reference.spanStart,
      target: {
        windowEnd: legislationWindowEnd(document),
        document: {
          country: document.country,
          eli: document.eli,
          id: document.id,
          slug: document.slug,
          versionValidFrom: document.versionValidFrom,
        },
        payload: {
          decisionContext:
            court === null || caseNumber === null
              ? undefined
              : { court, caseNumber, appliedDocumentId: document.id },
          anchorId: provisionHeadingAnchor(
            reference.anchor,
            statuteAnchorNestingFor(reference.jurisdiction),
          ),
          highlightAnchorId: reference.anchor,
          wording: {
            type: "on_day",
            day: wordingDayOf(document, decisionAsOf),
          },
          documentId: document.id,
          eli,
          jurisdiction: reference.jurisdiction,
          provisionLabel: formatProvisionLabel(
            reference.jurisdiction,
            reference.reference,
            renderPart,
          ),
          statuteTitle: statuteDisplayLabel(document).text,
          versionCount: versionsByWork.get(key)?.length ?? 1,
          versionValidFrom: document.versionValidFrom,
        },
        preview: null,
      },
    });
  }

  useProvisionPlacementTelemetry({ decisionId, failures, surface });
  return { anchors, externalAnchors };
};
