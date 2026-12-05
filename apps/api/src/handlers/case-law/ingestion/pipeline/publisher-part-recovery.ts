import type { Result } from "better-result";

import type { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import type {
  CanaryPublisherPart,
  PartProbeTarget,
  PublisherPartAbsence,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import type {
  SourceRawPartPresence,
  SourceRawParts,
} from "@stll/case-law-ingestion-core/source-raw-envelope";

export type PublisherPartRead =
  | { type: "served" | "unavailable" }
  | { type: "absent"; evidence: PublisherPartAbsence };

type PublisherPartRecovery = {
  probe: (
    target: PartProbeTarget,
    documentId: string,
    signal: AbortSignal,
  ) => Promise<Result<PublisherPartRead, AdapterFetchError>>;
  targetFromRaw: (
    part: CanaryPublisherPart,
    raw: string,
  ) => PartProbeTarget | undefined;
  legacyTarget: (
    part: CanaryPublisherPart,
    documentId: string,
  ) => PartProbeTarget | undefined;
  evaluatePresence: (parts: SourceRawParts | null) => SourceRawPartPresence;
};

const recoveries = new Map<string, PublisherPartRecovery>();

export const registerPublisherPartRecovery = (
  adapterKey: string,
  recovery: PublisherPartRecovery,
): void => {
  recoveries.set(adapterKey, recovery);
};

export const publisherPartRecoveryFor = (adapterKey: string) =>
  recoveries.get(adapterKey);
