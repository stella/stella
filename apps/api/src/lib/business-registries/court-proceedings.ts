import { panic, Result } from "better-result";
import * as v from "valibot";

import type { AgentInputRefusalReason } from "@stll/agent-input";
import type { EntityCheckInput } from "@stll/business-registries/entity-checks";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  ISIR_PROCEEDING_OUTPUT,
  type IsirLookup,
  lookupIsirWithDocket,
} from "@/api/lib/business-registries/isir-proceeding";
import {
  COURT_INPUT_MAX_CHARS,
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
  "Use cz-isir for an insolvency case: status, trustee, claims deadline, filings, incidental disputes and, by document_url, a filing's text. " +
  "For published decisions use search_case_law. To screen a party use check_counterparty.";

export const CASE_LAW_COURT_PROCEEDING_DESCRIPTION = `${INFO_SOUD_LOOKUP_DESCRIPTION} For published decision texts use search_case_law.`;

const infoSoudProceedingSource = v.strictObject({
  type: v.literal("cz-infosoud"),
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
        type: v.literal("cz-isir"),
        court: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(COURT_INPUT_MAX_CHARS),
            v.description(
              "Court code (KSPH) or name, unless file_number starts with it.",
            ),
          ),
        ),
        file_number: v.pipe(
          v.string(),
          v.maxLength(64),
          v.description("For example 'KSPH 38 INS 1234/2024'."),
        ),
        document_url: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(128),
            v.description("A filing's documentUrl or attachmentUrl, to read."),
          ),
        ),
        cursor: cursorInput({
          description: "nextCursor, for older filings or more text.",
        }),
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

/** Every source's own fields: a union's plain keyof keeps only shared ones. */
type SourceFields<Source> = Source extends unknown
  ? keyof Omit<Source, "type">
  : never;

type RefusedSourceField = SourceFields<CourtProceedingInput["source"]>;

/** A register's refusal of one source field, as the tool's input names it. */
const refusedSource = (
  field: RefusedSourceField,
  {
    message,
    hint,
    reason,
  }: { message: string; hint: string; reason: AgentInputRefusalReason },
) =>
  Result.err({
    code: "validation_error",
    message,
    hint,
    issues: [{ path: `source.${field}`, message, reason }],
  } as const);

/** The source field an insolvency lookup's refusal names: its file number
 *  or its filings cursor; it reads no other input. */
const ISIR_SOURCE_FIELDS = {
  fileNumber: "file_number",
  courtCode: "court",
  cursor: "cursor",
  value: null,
  firstName: null,
  lastName: null,
  birthDate: null,
  asOf: null,
} as const satisfies Record<
  EntityCheckInput | "cursor",
  RefusedSourceField | null
>;

const isirSourceField = (
  input: keyof typeof ISIR_SOURCE_FIELDS,
): RefusedSourceField =>
  ISIR_SOURCE_FIELDS[input] ??
  panic(`An insolvency file number refused ${input}`);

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
      if (result.status === "ok") {
        return Result.ok({
          proceeding: { source: source.type, ...result.value },
        } satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>);
      }
      return result.error.code === "validation_error"
        ? refusedSource("court", result.error)
        : Result.err(result.error);
    }
    case "cz-isir": {
      const result = await lookupIsir({
        fileNumber: source.file_number,
        courtCode: source.court,
        documentUrl: source.document_url,
        cursor: source.cursor,
        permit,
        observer,
        signal,
      });
      if (result.status === "ok") {
        return Result.ok({
          proceeding: { source: source.type, ...result.value },
        } satisfies v.InferOutput<typeof COURT_PROCEEDING_OUTPUT>);
      }
      return result.error.code === "validation_error"
        ? refusedSource(isirSourceField(result.error.input), result.error)
        : Result.err(result.error);
    }
    default:
      source satisfies never;
      return panic("Unknown court proceeding source");
  }
};
