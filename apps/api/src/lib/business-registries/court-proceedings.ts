import { panic, Result } from "better-result";
import * as v from "valibot";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  ISIR_PROCEEDING_OUTPUT,
  type IsirLookup,
  lookupIsirWithDocket,
} from "@/api/lib/business-registries/isir-proceeding";
import {
  infoSoudCourtSchema,
  infoSoudFileNumberSchema,
  lookupInfoSoudCase,
} from "@/api/lib/infosoud/client";
import { INFO_SOUD_LOOKUP_OUTPUT } from "@/api/lib/infosoud/result";
import { cursorInput } from "@/api/mcp/input-schemas";

export const COURT_PROCEEDING_TOOL = "lookup_court_proceeding";

const INFO_SOUD_LOOKUP_DESCRIPTION =
  "Look up a Czech court proceeding by file number. " +
  "Use cz-infosoud for civil, criminal or other proceedings: status, events, hearings and related cases.";

export const COURT_PROCEEDING_DESCRIPTION =
  `${INFO_SOUD_LOOKUP_DESCRIPTION} ` +
  "Use cz-isir for an insolvency case: status, filings with links and incidental disputes. " +
  "For published decision texts use search_case_law. To screen a person or company use check_counterparty.";

export const CASE_LAW_COURT_PROCEEDING_DESCRIPTION = `${INFO_SOUD_LOOKUP_DESCRIPTION} For published decision texts use search_case_law.`;

const infoSoudProceedingSource = v.strictObject({
  type: v.pipe(
    v.literal("cz-infosoud"),
    v.description("Czech courts (InfoSoud)"),
  ),
  court: infoSoudCourtSchema,
  file_number: infoSoudFileNumberSchema,
});

export const caseLawCourtProceedingInput = v.strictObject({
  source: infoSoudProceedingSource,
});

export const courtProceedingInput = v.strictObject({
  source: v.pipe(
    v.variant("type", [
      infoSoudProceedingSource,
      v.strictObject({
        type: v.pipe(
          v.literal("cz-isir"),
          v.description("Czech insolvency register (ISIR)"),
        ),
        court: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(16),
            v.description(
              "Court code, such as KSPH, if file_number does not start with it.",
            ),
          ),
        ),
        file_number: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(64),
          v.description("For example 'KSPH 38 INS 1234/2024'."),
        ),
        cursor: cursorInput({ description: "nextCursor, for older filings." }),
      }),
    ]),
    v.description("Registry and exact court file number."),
  ),
});

export const COURT_PROCEEDING_OUTPUT = v.strictObject({
  proceeding: v.variant("source", [
    v.strictObject({
      source: v.literal("cz-infosoud"),
      ...INFO_SOUD_LOOKUP_OUTPUT.entries,
    }),
    v.strictObject({
      source: v.literal("cz-isir"),
      ...ISIR_PROCEEDING_OUTPUT.entries,
    }),
  ]),
});

type CourtProceedingInput = {
  source: v.InferOutput<typeof courtProceedingInput>["source"];
  permit: ThirdPartyOutboundPermit;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

export const lookupCourtProceeding = async (
  { source, permit, observer, signal }: CourtProceedingInput,
  {
    infoSoudClient,
    lookupIsir = lookupIsirWithDocket,
  }: {
    infoSoudClient?: Parameters<typeof lookupInfoSoudCase>[1];
    lookupIsir?: IsirLookup | undefined;
  } = {},
) => {
  switch (source.type) {
    case "cz-infosoud": {
      const result = await lookupInfoSoudCase(
        {
          court: source.court,
          spisZn: source.file_number,
          signal,
        },
        infoSoudClient,
      );
      return result.status === "error"
        ? result
        : Result.ok({
            proceeding: { source: source.type, ...result.value },
          } satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>);
    }
    case "cz-isir": {
      const result = await lookupIsir({
        fileNumber: source.file_number,
        courtCode: source.court,
        cursor: source.cursor,
        permit,
        observer,
        signal,
      });
      return result.status === "error"
        ? result
        : Result.ok({
            proceeding: { source: source.type, ...result.value },
          } satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>);
    }
    default:
      source satisfies never;
      return panic("Unknown court proceeding source");
  }
};
