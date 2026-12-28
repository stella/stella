import type { RefObject } from "react";

import { useQuery } from "@tanstack/react-query";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import type { Block } from "@stll/legal-ast/document-ast";

import { AnnotatedStatuteText } from "@/features/statutes/components/annotated-statute-text";
import {
  versionAnchors,
  wordingToday,
} from "@/features/statutes/provision-reading";
import { statuteCitationCountsOptions } from "@/features/statutes/queries/citing-decisions";
import type { PublicStatute } from "@/features/statutes/queries/statutes";
import { provisionCitationCountByBlockAnchor } from "@/features/statutes/statute-reader-blocks";
import type { StatuteMasthead } from "@/features/statutes/statute-reader-blocks";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type StatuteReaderBodyProps = {
  /** Parsed blocks. The caller owns the parse: the page also builds an outline. */
  blocks: readonly Block[];
  /** The rendered blocks the reader was sent to, the first scrolled to. */
  landingAnchorIds?: readonly string[] | undefined;
  masthead: StatuteMasthead | null;
  scrollContainerRef: RefObject<HTMLElement | null>;
  statute: PublicStatute;
  /** A Work with a single consolidation has no history to offer. */
  versionCount: number;
};

/**
 * One consolidation's wording, with the citations its provisions carry.
 *
 * The scroll container is the caller's, because the two readers scroll
 * differently: the page scrolls its whole column, the inspector pane scrolls
 * inside the pane.
 */
export const StatuteReaderBody = ({
  blocks,
  landingAnchorIds,
  masthead,
  scrollContainerRef,
  statute,
  versionCount,
}: StatuteReaderBodyProps) => {
  // The keys a provision's incoming citations are filed under. Both come off
  // the document itself: nothing about the work is inferred here.
  const eli = statute.eli.trim();
  const jurisdiction = statute.country.trim().toUpperCase();
  const citationWork =
    eli === "" || jurisdiction === "" ? null : { eli, jurisdiction };
  const citationCounts = useQuery({
    ...statuteCitationCountsOptions(
      citationWork ?? { eli: "", jurisdiction: "" },
    ),
    enabled: citationWork !== null && statute.citedBy.status === "counted",
  });
  const citationCountsView = queryView(citationCounts);
  useQueryViewError(citationCountsView, "StatuteReaderBody:query");
  const countsData =
    citationCountsView.type === "items" ? citationCountsView.items : undefined;
  const provisionCitationCounts = provisionCitationCountByBlockAnchor(
    { blocks, scheme: statuteAnchorSchemeFor(statute.country) },
    countsData?.status === "ready" ? countsData.provisions : [],
    versionAnchors({
      blocks,
      version: statute,
      wording: wordingToday(statute.country),
    }),
  );

  return (
    // The act's own publisher is the only host its markup may link to; a
    // consolidation typeset with links into a commercial database renders
    // those references as text, or as our own statute link.
    <SourceLinkPolicyProvider urls={[statute.documentUrl, statute.sourceUrl]}>
      <AnnotatedStatuteText
        blocks={blocks}
        citationWork={citationWork}
        country={statute.country}
        documentId={statute.id}
        documentType={statute.documentType}
        eli={statute.eli}
        fulltext={statute.fulltext}
        landingAnchorIds={landingAnchorIds}
        language={statute.language}
        masthead={masthead}
        officialTitle={statute.title}
        provisionCitationCounts={provisionCitationCounts}
        scrollContainerRef={scrollContainerRef}
        statuteTitle={statuteDisplayLabel(statute).text}
        versionCount={versionCount}
        versionValidFrom={statute.versionValidFrom}
      />
    </SourceLinkPolicyProvider>
  );
};
