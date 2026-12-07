import * as v from "valibot";

import { adapterSourceControls } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { CheckPublisherProceedings } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  type CorpusSourceDescriptor,
  isRedistributable,
} from "@/api/lib/legal-search/corpus-source";

/** The source config key that switches the publisher removal sweep on. */
export const REMOVAL_RECONCILIATION_CONFIG_KEY = "removalReconciliation";

const removalControl = v.strictObject({
  status: v.picklist(["enabled", "disabled"]),
});

/**
 * The publisher removal sweep switch a source row stores; an absent switch
 * reads as disabled and a malformed one as invalid.
 */
export const removalReconciliationStatus = (
  config: Readonly<Record<string, unknown>> | null,
): "enabled" | "disabled" | "invalid" => {
  const value = config?.[REMOVAL_RECONCILIATION_CONFIG_KEY];
  if (value === undefined) {
    return "disabled";
  }
  const parsed = v.safeParse(removalControl, value);
  return parsed.success ? parsed.output.status : "invalid";
};

/** Why a source row does not meet its adapter's declared controls. */
export const SOURCE_CONTROL_REFUSAL = {
  REDISTRIBUTABLE: "redistributable",
  REMOVAL_RECONCILIATION_OFF: "removal-reconciliation-off",
  PROCEEDING_CHECK_MISSING: "proceeding-check-missing",
} as const;

type SourceControlRefusal =
  (typeof SOURCE_CONTROL_REFUSAL)[keyof typeof SOURCE_CONTROL_REFUSAL];

type SourceControlInput = {
  adapterKey: string;
  descriptor: CorpusSourceDescriptor | null;
  config: Record<string, unknown> | null;
  /**
   * The proceeding check the runner hands the adapter, or `"bound-by-entry"`
   * for an entry that binds its own to every listing request: the
   * reconciliation engine per lease (`leasedListingOptions`) and the listing
   * census per slice.
   */
  checkPublisherProceedings:
    CheckPublisherProceedings | undefined | "bound-by-entry";
};

/**
 * The first control the source row or runner fails, or null when the adapter
 * declares none or all hold. Checked before any publisher request, so a row
 * created without them never reads or writes anything.
 */
export const sourceControlRefusal = ({
  adapterKey,
  descriptor,
  config,
  checkPublisherProceedings,
}: SourceControlInput): SourceControlRefusal | null => {
  const controls = adapterSourceControls(adapterKey);
  if (controls === undefined) {
    return null;
  }
  if (controls.redistribution === "withheld" && isRedistributable(descriptor)) {
    return SOURCE_CONTROL_REFUSAL.REDISTRIBUTABLE;
  }
  if (
    controls.removalReconciliation === "enabled" &&
    removalReconciliationStatus(config) !== "enabled"
  ) {
    return SOURCE_CONTROL_REFUSAL.REMOVAL_RECONCILIATION_OFF;
  }
  if (
    controls.proceedingFence === "required" &&
    checkPublisherProceedings === undefined
  ) {
    return SOURCE_CONTROL_REFUSAL.PROCEEDING_CHECK_MISSING;
  }
  return null;
};
