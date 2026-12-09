import { DECISION_DOCUMENT_ROLE_METADATA_KEY } from "@stll/api-contract/decision-document-role";
import { DECISION_INSTANCE_METADATA_KEY } from "@stll/api-contract/decision-instance";

import { getCaseLawIngestionMetadata } from "@/api/handlers/case-law/metadata";

/** Pipeline-owned projections of typed publisher enums. */
const TYPED_PUBLISHER_ENUM_METADATA_KEYS = [
  DECISION_DOCUMENT_ROLE_METADATA_KEY,
  DECISION_INSTANCE_METADATA_KEY,
] as const;

type RefreshPolicyInput = {
  existingMetadata: Record<string, unknown> | null;
  existingSourceRawContentType?: string | null;
  existingSourceHash: string | null;
  incomingMetadata: Record<string, unknown>;
  incomingRawHash: string;
  incomingSourceRawContentType?: string;
  incomingUsesSourceRawBytes?: boolean;
};

const shouldUpgradeFromDumpToDetail = ({
  existingMetadata,
  incomingMetadata,
}: Omit<
  RefreshPolicyInput,
  "existingSourceHash" | "incomingRawHash"
>): boolean => {
  const existingMarker = getCaseLawIngestionMetadata(existingMetadata);
  const incomingMarker = getCaseLawIngestionMetadata(incomingMetadata);

  return (
    existingMarker?.dumpHash !== undefined &&
    existingMarker.dumpHash === incomingMarker?.dumpHash &&
    existingMarker.sourceTier === "dump" &&
    incomingMarker.sourceTier === "detail"
  );
};

const shouldSkipDetailDowngrade = ({
  existingMetadata,
  incomingMetadata,
}: Omit<
  RefreshPolicyInput,
  "existingSourceHash" | "incomingRawHash"
>): boolean => {
  const existingMarker = getCaseLawIngestionMetadata(existingMetadata);
  const incomingMarker = getCaseLawIngestionMetadata(incomingMetadata);

  return (
    existingMarker?.dumpHash !== undefined &&
    existingMarker.dumpHash === incomingMarker?.dumpHash &&
    existingMarker.sourceTier === "detail" &&
    incomingMarker.sourceTier === "dump"
  );
};

const shouldRefreshChangedDetail = ({
  existingMetadata,
  incomingMetadata,
}: Omit<
  RefreshPolicyInput,
  "existingSourceHash" | "incomingRawHash"
>): boolean => {
  const existingMarker = getCaseLawIngestionMetadata(existingMetadata);
  const incomingMarker = getCaseLawIngestionMetadata(incomingMetadata);

  return (
    incomingMarker?.sourceTier === "detail" &&
    incomingMarker.detailHash !== undefined &&
    incomingMarker.detailHash !== existingMarker?.detailHash
  );
};

export const shouldSkipRefresh = ({
  existingMetadata,
  existingSourceRawContentType,
  existingSourceHash,
  incomingMetadata,
  incomingRawHash,
  incomingSourceRawContentType,
  incomingUsesSourceRawBytes,
}: RefreshPolicyInput): boolean => {
  if (existingSourceHash === null) {
    return false;
  }

  if (existingSourceHash !== incomingRawHash) {
    return false;
  }

  if (
    incomingUsesSourceRawBytes === true &&
    existingSourceRawContentType !== incomingSourceRawContentType
  ) {
    return false;
  }

  if (shouldSkipDetailDowngrade({ existingMetadata, incomingMetadata })) {
    return true;
  }

  // A parser can recover a publisher enum from unchanged raw. Its typed
  // projection must refresh even when the source fingerprint is identical.
  if (
    TYPED_PUBLISHER_ENUM_METADATA_KEYS.some(
      (key) => existingMetadata?.[key] !== incomingMetadata[key],
    )
  ) {
    return false;
  }

  if (shouldRefreshChangedDetail({ existingMetadata, incomingMetadata })) {
    return false;
  }

  return !shouldUpgradeFromDumpToDetail({
    existingMetadata,
    incomingMetadata,
  });
};
