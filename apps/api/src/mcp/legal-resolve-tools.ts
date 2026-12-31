import { panic, Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_NORMALIZATION_KIND } from "@stll/agent-input";
import {
  decisionResolveResponseSchema,
  legalResolveResponseSchema,
} from "@stll/api-contract/legal-resolve";
import { EXCLUSIVE_END_NOTE } from "@stll/api-contract/legislation-expression";
import {
  PUBLIC_COUNTRIES,
  PUBLIC_COUNTRY_CAPABILITIES,
} from "@stll/api-contract/public-country-capability";
import { CASE_LAW_RESULTS_RESOURCE_URI } from "@stll/mcp-apps/resource-uri";

import { admitLawRead } from "@/api/handlers/legal-resolve/admission";
import type { resolveDecision } from "@/api/handlers/legal-resolve/decision";
import type { resolveLawCitation } from "@/api/handlers/legal-resolve/law";
import { LAW_READ_SCOPE } from "@/api/handlers/legal-resolve/scope";
import { mcpCaseLawReadingLanguages } from "@/api/mcp/case-law-reading-languages";

import { countryNormalization } from "./input-schemas";
import {
  RESOLVE_DECISION_INPUT_NORMALIZATION,
  resolveDecisionArgsSchema,
  resolveLawArgsSchema,
} from "./legal-resolve-input";
import { defineMcpToolSet } from "./tool-types";
import type { TypedMcpToolHandler } from "./tool-types";
import {
  featureDisabledHint,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "./tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "./valibot-tool-definition";
import { openMcpRead } from "./write-tool-authority";

type AdmissionFailure = Extract<
  ReturnType<typeof admitLawRead>,
  { error: unknown }
>["error"];

const ADMISSION_ERRORS = {
  missing_scope: {
    code: "feature_disabled",
    message: "Public law is not enabled on this deployment.",
    hint: featureDisabledHint("FEATURE_PUBLIC_LAW"),
    retryable: false,
  },
} as const satisfies Record<
  AdmissionFailure["type"],
  Parameters<typeof structuredErrorResult>[0]
>;

const defaultResolveDecision: typeof resolveDecision = async (...input) =>
  await (
    await import("@/api/handlers/legal-resolve/decision")
  ).resolveDecision(...input);
const defaultResolveLawCitation: typeof resolveLawCitation = async (...input) =>
  await (
    await import("@/api/handlers/legal-resolve/law")
  ).resolveLawCitation(...input);

const admittedLawCountries = PUBLIC_COUNTRIES.filter(
  (country) => PUBLIC_COUNTRY_CAPABILITIES[country].legislation === "admitted",
);

const common = {
  consumesServices: false,
  access: "read",
  permissions: openMcpRead("public law corpus"),
  readClass: "public",
  anonymized: { exposure: "passthrough" },
  feature: "FEATURE_PUBLIC_LAW",
  scope: LAW_READ_SCOPE,
} as const;

const LEGAL_RESOLVE_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    ...common,
    name: "resolve_case_law_decision",
    annotations: {
      title: "Resolve a decision by docket or ECLI",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Resolve docket or ECLI. For descriptions use search_case_law. CZ/SK court narrows lookup; otherCourtCandidates: distinct decisions, ask which court. Only elsewhere: not_found/not_at_this_court; unknown court: not_found/court_unrecognized. resolved: identity, identityMatch (only_held: case's sole stored decision; sheet_unchecked: stored sheet unknown), appealReviews (not_read: check court records). Text: read_case_law_decision. ambiguous: add court/ECLI. incomplete_identifier: missing parts. Missing stella:read needs OAuth consent.",
    inputSchema: resolveDecisionArgsSchema,
    inputNormalization: RESOLVE_DECISION_INPUT_NORMALIZATION,
    _meta: {
      ui: {
        resourceUri: CASE_LAW_RESULTS_RESOURCE_URI,
        visibility: ["model", "app"],
      },
    },
  }),
  defineValibotMcpTool({
    ...common,
    name: "resolve_law_citation",
    annotations: {
      title: "Resolve a statute provision",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description: `Resolve one statute provision from a citation or structured gazette identity and section. Supported countries: ${admittedLawCountries.join(", ")}; other countries return country_unavailable. Omit as_of for today. resolved: provision, readerUrl, recorded dates, documentStatus, wordingCheck, versionStatus and blocks. ${EXCLUSIVE_END_NOTE} \`inForce.to\` repeats versionValidTo. not_found gives reason and basis; incomplete_identifier lists missing parts; ambiguous lists candidates without choosing. Open through readerUrl; supply missing parts and retry. For unknown_document use search_legislation; for section syntax or missing wording check read_statute. Add missing stella:search (search) or stella:read (read) through OAuth consent before recovery calls.`,
    inputSchema: resolveLawArgsSchema,
    inputNormalization: {
      country: {
        ...countryNormalization({
          spelling: "alpha-3",
          admitted: admittedLawCountries,
        }),
        invalidValueDisposition: "handler-owned",
      },
      as_of: { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "start" },
    },
  }),
] as const;

type ResolveData = v.InferInput<typeof legalResolveResponseSchema>;
const handleResolveDecision: TypedMcpToolHandler<ResolveData> = async ({
  args,
  context,
}) => {
  const parsed = v.safeParse(resolveDecisionArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const admission = (context.testDependencies?.admitLawRead ?? admitLawRead)({
    organizationId: context.organizationId,
  });
  if (Result.isError(admission)) {
    return structuredErrorResult(ADMISSION_ERRORS[admission.error.type]);
  }
  const { country, identifier } = parsed.output;
  return toolDataResult(
    await (context.testDependencies?.resolveDecision ?? defaultResolveDecision)(
      {
        admission: admission.value,
        country,
        identifier,
        readingLanguages: await mcpCaseLawReadingLanguages(context),
      },
    ),
  );
};
const handleResolveLaw: TypedMcpToolHandler<ResolveData> = async ({
  args,
  context,
}) => {
  const parsed = v.safeParse(resolveLawArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const admission = (context.testDependencies?.admitLawRead ?? admitLawRead)({
    organizationId: context.organizationId,
  });
  if (Result.isError(admission)) {
    return structuredErrorResult(ADMISSION_ERRORS[admission.error.type]);
  }
  const { country, source, section, as_of: asOf } = parsed.output;
  switch (source.type) {
    case "citation":
      return toolDataResult(
        await (
          context.testDependencies?.resolveLawCitation ??
          defaultResolveLawCitation
        )({
          admission: admission.value,
          country,
          input: { citation: source.citation, section, asOf },
        }),
      );
    case "structured":
      return toolDataResult(
        await (
          context.testDependencies?.resolveLawCitation ??
          defaultResolveLawCitation
        )({
          admission: admission.value,
          country,
          input: {
            collection: source.collection,
            year: source.year,
            number: source.number,
            section,
            asOf,
          },
        }),
      );
    default:
      source satisfies never;
      return panic("Unknown statute citation source");
  }
};

export const LEGAL_RESOLVE_TOOL_HANDLERS = {
  resolve_case_law_decision: handleResolveDecision,
  resolve_law_citation: handleResolveLaw,
};
export const LEGAL_RESOLVE_TOOL_SET = defineMcpToolSet(
  LEGAL_RESOLVE_TOOL_DEFINITIONS,
  LEGAL_RESOLVE_TOOL_HANDLERS,
  {
    resolve_case_law_decision: defineMcpToolOutput(
      decisionResolveResponseSchema,
    ),
    // Retain the shared envelope for listed clients. Review outcomes only
    // describe decisions, so their examples do not guide statute lookups.
    resolve_law_citation: defineMcpToolOutput(legalResolveResponseSchema, {
      examples: { omitUnder: "appealReviews" },
    }),
  },
);
