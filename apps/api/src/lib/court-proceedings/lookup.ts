import { panic } from "better-result";
import * as v from "valibot";

import { CZ_INSOLVENCY_PHASES } from "@stll/business-registries/entity-checks";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import {
  infoSoudCourtSchema,
  infoSoudFileNumberSchema,
  lookupInfoSoudCase,
} from "@/api/lib/infosoud/lookup";
import { INFO_SOUD_LOOKUP_OUTPUT } from "@/api/lib/infosoud/result";

import { lookupIsirProceeding } from "./isir";

export const COURT_PROCEEDING_TOOL = "lookup_court_proceeding";

export const COURT_PROCEEDING_DESCRIPTION =
  "Look up a specific Czech court proceeding by file number. " +
  "Use cz-infosoud for civil, criminal, or other proceedings with status, events, hearings, and related cases. Give the court code or full Czech court name. " +
  "Use cz-isir for a specific insolvency proceeding. Include the court prefix in the file number or supply its court code separately. " +
  "For published decision texts use search_case_law. To screen a person or company use check_counterparty.";

export const courtProceedingInput = v.strictObject({
  source: v.pipe(
    v.variant("type", [
      v.strictObject({
        type: v.pipe(
          v.literal("cz-infosoud"),
          v.description("Czech courts (InfoSoud)"),
        ),
        court: infoSoudCourtSchema,
        file_number: infoSoudFileNumberSchema,
      }),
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
              "Official insolvency court code, such as KSPH. Omit it if the file number already starts with the court code.",
            ),
          ),
        ),
        file_number: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(64),
          v.description(
            "Czech insolvency file number, for example 'KSPH 38 INS 1234/2024'. Include the court prefix unless you pass the court code separately.",
          ),
        ),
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
      fileNumber: v.string(),
      court: v.string(),
      courtCode: v.string(),
      phase: v.picklist(CZ_INSOLVENCY_PHASES),
      stateCode: v.nullable(v.string()),
      insolvencyDeclaredOn: v.nullable(v.string()),
      insolvencyEndedOn: v.nullable(v.string()),
      sourceDataAsOf: v.nullable(v.string()),
      sourceUrl: v.nullable(v.string()),
    }),
  ]),
});

type CourtProceedingInput = {
  source: v.InferOutput<typeof courtProceedingInput>["source"];
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

export const lookupCourtProceeding = async (
  { source, observer, signal }: CourtProceedingInput,
  {
    infoSoudClient,
  }: {
    infoSoudClient?: Parameters<typeof lookupInfoSoudCase>[1];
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
      return result.map(
        (proceeding) =>
          ({
            proceeding: { source: source.type, ...proceeding },
          }) satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>,
      );
    }
    case "cz-isir": {
      const result = await lookupIsirProceeding({
        fileNumber: source.file_number,
        courtCode: source.court,
        observer,
        signal,
      });
      return result.map(
        (proceeding) =>
          ({
            proceeding: { source: source.type, ...proceeding },
          }) satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>,
      );
    }
    default:
      source satisfies never;
      return panic("Unknown court proceeding source");
  }
};
