import { Result } from "better-result";

import {
  lookupCzInsolvencyProceeding,
  parseCzInsolvencyFileNumber,
} from "@stll/business-registries/entity-checks";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import { reserveIsirLookup } from "@/api/lib/business-registries/isir-lookup-budget";

const LOOKUP_TIMEOUT_MS = 30_000;

const unavailable = () =>
  Result.err({
    code: "upstream_unavailable",
    message: "The insolvency register could not complete the lookup",
    hint: "Retry the same lookup later.",
    retryable: true,
  } as const);

type IsirLookupInput = {
  fileNumber: string;
  courtCode?: string | undefined;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

export const lookupIsirProceeding = async ({
  fileNumber,
  courtCode,
  observer,
  signal,
}: IsirLookupInput) => {
  const subject = parseCzInsolvencyFileNumber({ fileNumber, courtCode });
  if (subject.isErr()) {
    return Result.err({
      code: "validation_error",
      message: subject.error.message,
      hint: "Use KSPH 38 INS 1234/2024, or provide 38 INS 1234/2024 with court code KSPH.",
    } as const);
  }

  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const reservation = await reserveIsirLookup(lookupSignal);
  if (reservation.isErr()) {
    return unavailable();
  }
  const answer = await lookupCzInsolvencyProceeding({
    fileNumber,
    courtCode,
    signal: lookupSignal,
    observer,
  });
  if (answer.isErr()) {
    return unavailable();
  }

  const result = answer.value;
  switch (result.type) {
    case "clear":
      return Result.err({
        code: "not_found",
        message:
          "The insolvency register found no proceeding for this file number",
        hint: "Verify the court prefix and file number on the court document, then repeat the lookup.",
      } as const);
    case "found": {
      const [finding, ...otherFindings] = result.findings;
      if (
        otherFindings.some(
          (other) =>
            other.phase !== finding.phase ||
            other.stateCode !== finding.stateCode ||
            other.insolvencyDeclaredOn !== finding.insolvencyDeclaredOn ||
            other.insolvencyEndedOn !== finding.insolvencyEndedOn,
        )
      ) {
        return unavailable();
      }
      return Result.ok({
        fileNumber: finding.fileNumber,
        court: finding.court ?? result.docket.courtCode,
        courtCode: result.docket.courtCode,
        phase: finding.phase,
        stateCode: finding.stateCode,
        insolvencyDeclaredOn: finding.insolvencyDeclaredOn,
        insolvencyEndedOn: finding.insolvencyEndedOn,
        sourceDataAsOf: result.sourceDataAsOf,
        sourceUrl: finding.url,
      });
    }
  }
};
