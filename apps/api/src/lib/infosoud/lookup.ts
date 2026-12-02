import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  InfoSoudAPIError,
  InfoSoudError,
  isPragueDistrictCourtsGroup,
  resolveCourtCode,
  resolveCourtCodeAlias,
  SPIS_ZN_WITHOUT_COURT_PATTERN,
} from "@stll/infosoud";
import type { InfoSoudClient } from "@stll/infosoud";

import { getInfoSoudClient } from "./client";
import { mapInfoSoudResult } from "./result";

export const infoSoudFileNumberSchema = v.pipe(
  v.string(),
  v.maxLength(64),
  v.regex(
    SPIS_ZN_WITHOUT_COURT_PATTERN,
    "Enter a spisová značka such as 21 C 123/2024. Put the court in its own field.",
  ),
  v.description(
    "Spisová značka as one string, for example '21 C 123/2024'. Omit any court suffix.",
  ),
);

export const infoSoudCourtSchema = v.pipe(
  v.string(),
  v.maxLength(160),
  v.regex(/\S/u, "Enter a court code or the full Czech court name."),
  v.description(
    "Official court code, such as 'NS', or the full Czech court name, such as 'Nejvyšší soud'.",
  ),
);

const LOOKUP_TIMEOUT_MS = 30_000;

type LookupFailure =
  | { code: "validation_error"; message: string; hint: string }
  | { code: "not_found"; message: string; hint: string }
  | {
      code: "upstream_unavailable";
      message: string;
      hint: string;
      retryable: true;
    };

export const lookupInfoSoudCase = async (
  {
    court,
    spisZn,
    signal,
  }: { court: string; spisZn: string; signal?: AbortSignal | undefined },
  client: Pick<
    InfoSoudClient,
    "buildCourtMap" | "searchCaseWithHearings"
  > = getInfoSoudClient(),
) => {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const result = await Result.tryPromise({
    try: async () => {
      const courts = await client.buildCourtMap({ signal: lookupSignal });
      const courtCode = resolveCourtCode(resolveCourtCodeAlias(court), courts, {
        match: "exact",
      });
      if (courtCode === null || isPragueDistrictCourtsGroup(courtCode)) {
        return Result.err({
          code: "validation_error",
          message: "InfoSoud could not identify a single court",
          hint: "Repeat the lookup using the official court code or the full Czech court name, including its branch or district.",
        } satisfies LookupFailure);
      }
      const lookupResult = await client.searchCaseWithHearings({
        courtCode,
        signal: lookupSignal,
        spisZn,
      });
      return Result.ok(
        mapInfoSoudResult({ lookupResult, selectedCourtCode: courtCode }),
      );
    },
    catch: (error): LookupFailure => {
      if (
        error instanceof InfoSoudAPIError &&
        error.status === 400 &&
        error.path === "/rizeni/vyhledej"
      ) {
        return {
          code: "not_found",
          message:
            "InfoSoud found no proceeding for this court and file number",
          hint: "Verify the court and spisová značka on the court document, then repeat the lookup with the corrected values.",
        };
      }
      if (!(error instanceof InfoSoudError) && !lookupSignal.aborted) {
        return panic("Unexpected InfoSoud lookup failure", error);
      }
      return {
        code: "upstream_unavailable",
        message: "InfoSoud could not complete the lookup",
        hint: "Retry the same lookup later.",
        retryable: true,
      };
    },
  });
  return result.isOk() ? result.value : Result.err(result.error);
};
