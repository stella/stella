import { panic } from "better-result";

import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";

import type { ExternalSourceReference } from "@/components/chat/external-source-store";
import { decisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { QueryView } from "@/lib/query-view.logic";

export type DecisionCitationRead =
  | { type: "source"; metadata: DecisionCitationMetadata }
  | { type: "query"; view: QueryView<PublicCaseLawDecision, unknown> };

export const indexSourceCitationMetadata = (
  sources: readonly ExternalSourceReference[],
  appOrigins: ReadonlySet<string>,
) => {
  // Retain first-seen ID order for route collisions, even when a later
  // source supplies the first usable citation for that ID.
  const byId = new Map<string, DecisionCitationMetadata | null>();
  for (const source of sources) {
    const reference = source.caseLawDecision;
    if (reference === undefined) {
      continue;
    }
    const { decisionId } = reference;
    if (byId.get(decisionId)) {
      continue;
    }
    byId.set(decisionId, null);
    if (reference.citation === undefined) {
      continue;
    }
    const links = resolveLegalCitationLinks({
      url: source.url,
      sourceUrl: source.sourceUrl ?? source.url,
      appOrigins,
    });
    if (links.type !== "decision") {
      continue;
    }
    byId.set(decisionId, {
      ...reference.citation,
      decisionId,
      caseNumber: reference.caseNumber,
      readerUrl: links.url,
      originalUrl: links.source_url ?? null,
    });
  }
  return byId;
};

export const readyCitationMetadata = (
  read: DecisionCitationRead,
): DecisionCitationMetadata | null => {
  switch (read.type) {
    case "source":
      return read.metadata;
    case "query":
      switch (read.view.type) {
        case "pending":
        case "error":
        case "empty":
          return null;
        case "items":
          return decisionCitationMetadata(read.view.items);
        default:
          read.view satisfies never;
          return panic("Unhandled citation query state");
      }
    default:
      read satisfies never;
      return panic("Unhandled citation metadata read");
  }
};
