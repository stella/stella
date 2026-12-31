import { panic } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ObservedDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { DecisionInputProvenance } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { sortDeep } from "@/api/lib/sort-deep";

export type SourceDatePolicy = {
  /** Source-owned projections whose changes must survive an unchanged raw hash. */
  metadataKeys: readonly string[];
  decide: (input: {
    storedDate: string | null;
    observedDate: string | null | undefined;
    observationKind: "fresh-fetch" | "stored-raw-reparse";
    metadata: IngestionResult["metadata"];
  }) =>
    | { type: "write" }
    | { type: "keep-and-signal"; metadata: IngestionResult["metadata"] };
};

/** A new policy projection must not disappear behind an unchanged raw hash. */
export const sourceDatePolicyNeedsWrite = ({
  metadataKeys,
  incomingMetadata,
  storedMetadata,
}: {
  metadataKeys: readonly string[] | undefined;
  incomingMetadata: IngestionResult["metadata"];
  storedMetadata: Record<string, unknown> | null;
}): boolean =>
  metadataKeys?.some(
    (key) =>
      JSON.stringify(sortDeep(storedMetadata?.[key])) !==
      JSON.stringify(sortDeep(incomingMetadata[key])),
  ) ?? false;

/** The source sees only its own projection; canonical identity has already settled. */
export const applySourceDatePolicy = ({
  policy,
  storedDate,
  observation,
  provenance,
}: {
  policy: SourceDatePolicy | undefined;
  storedDate: string | null;
  observation: ObservedDecision;
  provenance: DecisionInputProvenance;
}): ObservedDecision => {
  if (policy === undefined) {
    return observation;
  }
  const choice = policy.decide({
    storedDate,
    observedDate: observation.persistedDecisionDate,
    observationKind:
      provenance.type === "stored" ? "stored-raw-reparse" : "fresh-fetch",
    metadata: observation.observed.metadata,
  });
  switch (choice.type) {
    case "write":
      return observation;
    case "keep-and-signal":
      return {
        ...observation,
        persistedDecisionDate: undefined,
        observed: {
          ...observation.observed,
          // Derived keys and metadata describe the date the row retains;
          // the source candidate remains in its separate evidence projection.
          decisionDate: storedDate ?? undefined,
          refutedFields: observation.observed.refutedFields?.filter(
            (key) => key !== "decisionDate",
          ),
          metadata: choice.metadata,
        },
      };
    default:
      choice satisfies never;
      return panic("Unhandled source date policy choice");
  }
};
