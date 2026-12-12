import { create } from "zustand";
import { shallow } from "zustand/shallow";

import type { BusinessRegistrySlug } from "@stll/api-contract";

import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";

export type BusinessRegistrySourceReference = {
  registry: BusinessRegistrySlug;
  companyId: string;
};

/** A decision from stella's own corpus: it opens in stella, not at its publisher. */
export type CaseLawDecisionSourceReference = {
  caseNumber: string;
  decisionId: string;
  citation?:
    | Pick<
        DecisionCitationMetadata,
        "court" | "courtShortCode" | "decisionDate"
      >
    | undefined;
};

export type ExternalSourceReference = {
  sourceUrl?: string | undefined;
  businessRegistry?: BusinessRegistrySourceReference | undefined;
  caseLawDecision?: CaseLawDecisionSourceReference | undefined;
  connectorSlug?: string | undefined;
  iconHref?: string | undefined;
  provider?: string | undefined;
  snippet?: string | undefined;
  sourceToolName?: string | undefined;
  text?: string | undefined;
  title: string;
  url: string;
};

const sourceKey = (url: string) =>
  URL.canParse(url) ? new URL(url).href : url;

type ExternalSourceState = {
  sourcesByUrl: Record<string, ExternalSourceReference>;
  getSource: (url: string) => ExternalSourceReference | undefined;
  getDecisionSource: (ref: string) => ExternalSourceReference | undefined;
  registerSources: (sources: ExternalSourceReference[]) => void;
};

const sameExternalSource = (
  a: ExternalSourceReference | undefined,
  b: ExternalSourceReference,
) =>
  a !== undefined &&
  a.url === b.url &&
  a.title === b.title &&
  a.snippet === b.snippet &&
  a.sourceUrl === b.sourceUrl &&
  a.connectorSlug === b.connectorSlug &&
  a.iconHref === b.iconHref &&
  a.provider === b.provider &&
  a.sourceToolName === b.sourceToolName &&
  a.text === b.text &&
  shallow(a.businessRegistry, b.businessRegistry) &&
  a.caseLawDecision?.decisionId === b.caseLawDecision?.decisionId &&
  a.caseLawDecision?.caseNumber === b.caseLawDecision?.caseNumber &&
  shallow(a.caseLawDecision?.citation, b.caseLawDecision?.citation);

export const useExternalSourceStore = create<ExternalSourceState>()((
  set,
  get,
) => {
  let indexedSources: ExternalSourceState["sourcesByUrl"] | undefined;
  const byDecision = new Map<string, ExternalSourceReference>();
  return {
    sourcesByUrl: {},
    getSource: (url) => get().sourcesByUrl[sourceKey(url)],
    getDecisionSource: (ref) => {
      const { sourcesByUrl } = get();
      if (indexedSources !== sourcesByUrl) {
        byDecision.clear();
        for (const source of Object.values(sourcesByUrl)) {
          const id = source.caseLawDecision?.decisionId;
          if (id !== undefined && !byDecision.has(id)) {
            byDecision.set(id, source);
          }
        }
        indexedSources = sourcesByUrl;
      }
      return byDecision.get(ref);
    },
    registerSources: (sources) => {
      if (sources.length === 0) {
        return;
      }
      set((state) => {
        // An alias can change and then return to its original value in one batch.
        const changes = new Map<string, ExternalSourceReference>();
        const previous = (key: string) =>
          Object.hasOwn(state.sourcesByUrl, key)
            ? state.sourcesByUrl[key]
            : undefined;
        const lookup = (key: string) => changes.get(key) ?? previous(key);
        for (const source of sources) {
          const existing =
            lookup(sourceKey(source.url)) ??
            (source.sourceUrl === undefined
              ? undefined
              : lookup(sourceKey(source.sourceUrl)));
          const merged = {
            ...existing,
            ...source,
            // A publisher-only refresh enriches the citation without replacing its reader.
            url:
              existing?.sourceUrl !== undefined &&
              sourceKey(source.url) === sourceKey(existing.sourceUrl)
                ? existing.url
                : source.url,
            sourceUrl: source.sourceUrl ?? existing?.sourceUrl,
            businessRegistry:
              source.businessRegistry ?? existing?.businessRegistry,
            caseLawDecision:
              source.caseLawDecision ?? existing?.caseLawDecision,
          };
          for (const url of [source.url, merged.url, merged.sourceUrl]) {
            if (url !== undefined) {
              const key = sourceKey(url);
              if (sameExternalSource(previous(key), merged)) {
                changes.delete(key);
              } else {
                changes.set(key, merged);
              }
            }
          }
        }
        return changes.size > 0
          ? {
              sourcesByUrl: {
                ...state.sourcesByUrl,
                ...Object.fromEntries(changes),
              },
            }
          : state;
      });
    },
  };
});
