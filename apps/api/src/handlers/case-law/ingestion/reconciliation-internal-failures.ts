import { TaggedError } from "better-result";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import { readEvidence } from "@/api/lib/observability/failure-evidence";

export class ReconciliationRepeatedInternalFailure extends TaggedError(
  "ReconciliationRepeatedInternalFailure",
)<{
  message: string;
  failureClass: string;
  failedItems: number;
}> {}

const internalFailureClass = (error: unknown): string | undefined => {
  if (ingestionStopKindOf(error) !== INGESTION_STOP_KIND.INTERNAL_ERROR) {
    return undefined;
  }
  const cause = readEvidence(error).nodes.at(-1);
  return (
    cause?.sqlState ?? (cause?.kind === "tagged" ? cause.tag : cause?.className)
  );
};

/** Stop only when every item in the initial sample shows the same defect. */
export const initialReconciliationFailures = (limit: number) => {
  let sampled = 0;
  let disabled = false;
  let expectedClass: string | undefined;
  let itemFailure: string | undefined;
  return {
    observe: (error: unknown): void => {
      if (!disabled) {
        itemFailure = internalFailureClass(error);
      }
    },
    completeItem: (): ReconciliationRepeatedInternalFailure | undefined => {
      if (disabled) {
        return undefined;
      }
      const observed = itemFailure;
      itemFailure = undefined;
      if (
        observed === undefined ||
        (expectedClass !== undefined && expectedClass !== observed)
      ) {
        disabled = true;
        return undefined;
      }
      expectedClass ??= observed;
      sampled += 1;
      if (sampled < limit) {
        return undefined;
      }
      return new ReconciliationRepeatedInternalFailure({
        message:
          "Initial reconciliation items failed with the same internal error",
        failureClass: observed,
        failedItems: sampled,
      });
    },
  };
};
