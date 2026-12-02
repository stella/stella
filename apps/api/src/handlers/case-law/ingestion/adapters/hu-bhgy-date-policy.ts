import { panic, Result } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { SourceDatePolicy } from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import { toPlainTextMetadataObject } from "@/api/lib/case-law/plain-text";
import { isRecord } from "@/api/lib/type-guards";

type CandidateEvidence = {
  closingClass:
    "judicial" | "court-clerk" | "legacy-judicial-unmapped" | "not-projected";
  boundDocket: string | null;
};

type StoredDateDisagreement = CandidateEvidence & {
  type: "stored-date-disagrees";
  candidateDate: string | null;
  candidateEvidence: IngestionResult["metadata"][string];
};

const candidateEvidenceOf = (resolution: unknown): CandidateEvidence => {
  if (!isRecord(resolution) || !isRecord(resolution["writeEvidence"])) {
    return { closingClass: "not-projected", boundDocket: null };
  }
  const evidence = resolution["writeEvidence"];
  const closingClass = evidence["closingClass"];
  if (
    closingClass !== "judicial" &&
    closingClass !== "court-clerk" &&
    closingClass !== "legacy-judicial-unmapped"
  ) {
    return { closingClass: "not-projected", boundDocket: null };
  }
  return {
    closingClass,
    boundDocket:
      typeof evidence["boundDocket"] === "string"
        ? evidence["boundDocket"]
        : null,
  };
};

/** A parse may supply an absent date, but changing a stored date is a separate operation. */
const decide: SourceDatePolicy["decide"] = ({
  storedDate,
  observedDate,
  metadata,
}) => {
  if (
    storedDate === null ||
    observedDate === undefined ||
    observedDate === storedDate
  ) {
    return { type: "write" };
  }
  // Older reader projections do not vouch for a signing role or a bound
  // docket. Keep that absence explicit rather than infer either from text.
  const signal = toPlainTextMetadataObject({
    [DECISION_DATE_OBSERVATION_METADATA_KEY]: {
      type: "stored-date-disagrees",
      candidateDate: observedDate,
      ...candidateEvidenceOf(metadata["decisionDateResolution"]),
      candidateEvidence: metadata["decisionDateResolution"] ?? null,
    } satisfies StoredDateDisagreement,
    decisionDate: storedDate,
  });
  if (Result.isError(signal)) {
    return panic(`Invalid source date signal: ${signal.error.message}`);
  }
  return {
    type: "keep-and-signal",
    metadata: { ...metadata, ...signal.value },
  };
};

/** These are publisher-reader projections, independent of canonical row storage. */
export const huBhgyDatePolicy: SourceDatePolicy = {
  metadataKeys: [
    "decisionDate",
    "decisionDateResolution",
    DECISION_DATE_OBSERVATION_METADATA_KEY,
  ],
  decide,
};
