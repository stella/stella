// parser-output-unchanged: [case-law-citations] moved from the ingestion handlers unchanged; every jurisdiction keeps its citation mode.
import { readsUsReporterCitations } from "@stll/api-contract/us-reporter-citation";

/**
 * Where a jurisdiction's decisions keep their outgoing citations: as rows of
 * the citation graph, or only in the document's own annotations, as the US
 * reporter citations are. The one owner of that choice: the writer plans a
 * decision's citations with it, and the identifier backfill walks citations
 * only for a scope whose decisions keep them in the graph.
 */
export const CITATION_MODE = {
  GRAPH: "graph",
  ANNOTATION_ONLY: "annotation-only",
} as const;

export type CitationMode = (typeof CITATION_MODE)[keyof typeof CITATION_MODE];

export const citationModeOf = (country: string): CitationMode =>
  readsUsReporterCitations(country)
    ? CITATION_MODE.ANNOTATION_ONLY
    : CITATION_MODE.GRAPH;
