import { panic, Result, TaggedError } from "better-result";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { loadAnonymizationAllowlistCanonicalsByWorkspace } from "@/api/lib/anonymization-allowlist";
import { loadAnonymizationGazetteerEntriesByWorkspace } from "@/api/lib/anonymization-blacklist";
import { arrayOrEmpty } from "@/api/lib/array";
import { hasVisibleMoney } from "@/api/lib/billing/money-response";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { powerInWindow } from "@/api/lib/legal-search/statute-figure-note";
import {
  servedWindowSize,
  statuteTextGapFields,
  windowWithGaps,
} from "@/api/lib/legal-search/statute-text-gaps";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { emitAnonymizationRefusalMetric } from "@/api/lib/observability/request-metrics";
import { projectionPayload } from "@/api/lib/projection-totality";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import type { AnonymizedTextFields } from "@/api/mcp/anonymization-core";
import {
  COMPAT_FETCH_OUTPUT_SCHEMA,
  COMPAT_SEARCH_OUTPUT_SCHEMA,
} from "@/api/mcp/compat-contract";
import type { McpMode } from "@/api/mcp/constants";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { hasIssues } from "@/api/mcp/error-codes";
import type { AnonymizedFieldBoundaryError } from "@/api/mcp/field-markers";
import {
  REFUSAL_SENTENCES,
  REFUSAL_WITHOUT_CODE_SENTENCE,
  REFUSED_ARGUMENT_SENTENCE,
} from "@/api/mcp/refusal-sentences";
import {
  runTextFieldSpecs,
  textUnit,
  textUnitTextFieldSpec,
} from "@/api/mcp/text-field-spec";
import type {
  InternalToolError,
  InternalToolErrorResult,
  InternalToolResult,
  McpAnonymizedPolicy,
  McpCompatFetchSubject,
  McpEgressPlan,
  McpStructuredTextField,
  WordedMcpToolResponse,
  WordedTypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import {
  isToolErrorResult,
  MCP_INTERNAL_ERROR_HINT,
  normalizeTextField,
  structuredErrorResult,
  untypedToolDataResult,
  windowTextByCursor,
} from "@/api/mcp/tool-utils";
import { anonymizeWindowFields } from "@/api/mcp/window-anonymization-cache";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

const ANONYMIZED_FIELD_MISSING_FALLBACK = "[REDACTED]";

/**
 * Central egress pipeline. A handler never sees the request mode: it returns a
 * finished internal result or an egress plan carrying the full pre-window
 * payload. A tool that anonymizes answers with a plan, because only a plan
 * says which of its fields are text. In anonymized mode this anonymizes
 * the plan's declared text fields on the whole payload, then windows, so an
 * entity name can never be split across a window edge and
 * placeholders stay stable across consecutive windows of one document.
 *
 * Deliberately out of scope: tenant/entity ids. This pipeline (and the
 * `textFields` a tool declares) anonymizes authored PII/tenant *text*, never
 * identifiers — an id is never a declared text field and this function never
 * touches one. MCP is a programmatic API surface for authenticated,
 * tenant-scoped callers (OAuth/machine-API-key external clients, and the chat
 * registry adapter in default mode) that need real ids back to make follow-up
 * calls (e.g. `read_document({ document_id })`); redacting them would break the
 * surface's basic usability. Which ids a caller can even see is enforced
 * upstream, by each handler's own workspace-scoped query and
 * `AuthorizedMcpRequestContext.accessibleWorkspaceIdSet` (`workspace-access-boundary.ts`),
 * not here. The chat registry adapter (`run-registry-tool.ts`) is the one
 * caller that also crosses into third-party model context: it runs this same
 * pipeline, then separately rewrites ids into opaque chat refs and fails
 * closed on any raw uuid that slips through (`projectForChat` in
 * `projection-schema.ts`). That backstop belongs there, not here, because
 * this pipeline itself never hands output to a model.
 */
type FinalizeToolEgressOptions<TResponse extends WordedMcpToolResponse> = {
  context: AuthorizedMcpRequestContext;
  mode: McpMode;
  /** The tool's own policy; a caller that names none gets the strict one. */
  exposure?: McpAnonymizedPolicy["exposure"] | undefined;
  /** The call's arguments: a refusal is held to the terms of their matter. */
  args?: Readonly<Record<string, unknown>> | undefined;
  response: TResponse;
  outputSchema: unknown;
};

type EgressDependencies = {
  /** Provider boundary for anonymizing tenant-authored text. */
  anonymizeTextFields?: typeof anonymizeTextFields | undefined;
  loadAnonymizationAllowlistCanonicalsByWorkspace?:
    typeof loadAnonymizationAllowlistCanonicalsByWorkspace | undefined;
  loadAnonymizationGazetteerEntriesByWorkspace?:
    typeof loadAnonymizationGazetteerEntriesByWorkspace | undefined;
};

const responsePayload = (response: WordedMcpToolResponse): unknown => {
  if (!isMcpEgressPlan(response)) {
    switch (response.status) {
      case "success":
        return response.data;
      case "error":
        return undefined;
      default:
        response satisfies never;
        return panic("Unhandled MCP response status");
    }
  }
  switch (response.egress) {
    case "structured":
      return response.payload;
    case "compatSearch":
    case "compatFetch":
      return response;
    default:
      response satisfies never;
      return panic("Unhandled MCP egress plan");
  }
};

export function finalizeToolEgress<TData>(
  options: FinalizeToolEgressOptions<WordedTypedMcpToolResponse<TData>>,
  dependencies?: EgressDependencies,
): Promise<InternalToolResult<TData>>;
export function finalizeToolEgress(
  options: FinalizeToolEgressOptions<WordedMcpToolResponse>,
  dependencies?: EgressDependencies,
): Promise<InternalToolResult>;
export async function finalizeToolEgress(
  {
    context,
    mode,
    exposure = "anonymize",
    args = {},
    response,
    outputSchema,
  }: FinalizeToolEgressOptions<WordedMcpToolResponse>,
  {
    anonymizeTextFields: anonymize = anonymizeTextFields,
    loadAnonymizationAllowlistCanonicalsByWorkspace:
      loadAllowlist = loadAnonymizationAllowlistCanonicalsByWorkspace,
    loadAnonymizationGazetteerEntriesByWorkspace:
      loadGazetteer = loadAnonymizationGazetteerEntriesByWorkspace,
  }: EgressDependencies = {},
): Promise<InternalToolResult> {
  const payload = responsePayload(response);
  if (
    hasVisibleMoney(outputSchema, payload) &&
    !hasEffectiveAuthority(context, BILLING_MATTER_READ_PERMISSION)
  ) {
    return structuredErrorResult({
      code: "permission_denied",
      message: "Forbidden",
    });
  }
  const anonymizer = {
    anonymize: countingRefusals(anonymize),
    loadAllowlist,
    loadGazetteer,
  };

  if (!isMcpEgressPlan(response)) {
    if (mode !== "anonymized" || exposure === "passthrough") {
      return response;
    }
    return response.status === "error"
      ? await anonymizeErrorResult({
          anonymizer,
          context,
          result: response,
          scopeId: refusalScope(context, args),
        })
      : panic("A tool that anonymizes must answer with an egress plan");
  }

  if (response.egress === "compatSearch") {
    return await finalizeCompatSearch({
      anonymizer,
      context,
      mode,
      plan: response,
    });
  }

  if (response.egress === "compatFetch") {
    return await finalizeCompatFetch({
      anonymizer,
      context,
      mode,
      plan: response,
    });
  }

  return await finalizeStructured({
    anonymizer,
    context,
    mode,
    plan: response,
  });
}

const EGRESS_ANONYMIZER_FAILED_SINK = failureSink({
  event: "mcp.egress.anonymizer_failed",
  expected: [],
});

/** The anonymizer itself failed: nothing of the payload was anonymized. */
class EgressAnonymizerFailedError extends TaggedError(
  "EgressAnonymizerFailedError",
)<{ cause: unknown; message: string }> {}

/** Why a payload's anonymization did not complete. */
type EgressAnonymizationError =
  AnonymizedFieldBoundaryError | EgressAnonymizerFailedError;

type EgressAnonymize = (
  input: Parameters<typeof anonymizeTextFields>[0],
) => Promise<Result<AnonymizedTextFields, EgressAnonymizationError>>;

/**
 * The anonymizer every egress variant calls, failing closed and counting each
 * call that fails: one that throws (`pipeline_error`) and one whose field
 * structure did not survive (`field_boundary`). Either way the caller returns
 * the anonymization-failed envelope, so without this an anonymized tool that
 * can no longer anonymize is indistinguishable from any other failing tool.
 * Wrapped once at the entry, so no variant reaches the anonymizer uncounted.
 */
const countingRefusals =
  (anonymize: typeof anonymizeTextFields): EgressAnonymize =>
  async (input) => {
    const called = await Result.tryPromise({
      try: async () => await anonymize(input),
      catch: (cause) =>
        new EgressAnonymizerFailedError({
          cause,
          message: "The anonymizer failed",
        }),
    });
    if (Result.isError(called)) {
      // The real failure stays observable; the caller only sees the envelope.
      observeFailure(called.error, { sink: EGRESS_ANONYMIZER_FAILED_SINK });
      emitAnonymizationRefusalMetric({
        reason: "pipeline_error",
        site: "mcp_egress",
      });
      return Result.err(called.error);
    }
    if (Result.isError(called.value)) {
      emitAnonymizationRefusalMetric({
        reason: "field_boundary",
        site: "mcp_egress",
      });
    }
    return called.value;
  };

type EgressAnonymizer = {
  anonymize: EgressAnonymize;
  loadAllowlist: typeof loadAnonymizationAllowlistCanonicalsByWorkspace;
  loadGazetteer: typeof loadAnonymizationGazetteerEntriesByWorkspace;
};

/** Both loaders answer for every id they are handed, so a miss is a defect. */
const catalogFor = <TCatalog>(
  catalogs: ReadonlyMap<string, TCatalog>,
  workspaceId: string,
): TCatalog => {
  const catalog = catalogs.get(workspaceId);
  if (catalog === undefined) {
    return panic(
      "Anonymization catalog missing for a workspace the payload names",
      { workspaceId },
    );
  }
  return catalog;
};

/**
 * Anonymize a flat list of text fields grouped by their `workspaceId` scope.
 * All fields sharing a scope are fed to `anonymizeTextFields` in one call so
 * placeholders stay consistent within that workspace. Each field's anonymized
 * value is written back through its `apply`; a field the redactor drops falls
 * back to `[REDACTED]` rather than leaking the original. Shared by
 * `compatSearch` and the generic `structured` variant.
 *
 * Both catalogs are read once here, for exactly the workspaces the payload
 * names, and handed to each call pre-resolved: two queries for the payload
 * rather than two per workspace. Each group still gets its own tier — org-wide
 * terms plus that workspace's own — so nothing is held to the firm-wide half
 * alone, and the per-workspace loop holds no database handle.
 */
const anonymizeTextFieldsByWorkspace = async ({
  anonymizer: { anonymize, loadAllowlist, loadGazetteer },
  context,
  fields,
}: {
  anonymizer: EgressAnonymizer;
  context: AuthorizedMcpRequestContext;
  fields: readonly McpStructuredTextField[];
}): Promise<Result<void, EgressAnonymizationError>> => {
  if (fields.length === 0) {
    return Result.ok(undefined);
  }

  const byWorkspace = new Map<string, McpStructuredTextField[]>();
  for (const field of fields) {
    const group = byWorkspace.get(field.workspaceId);
    if (group) {
      group.push(field);
      continue;
    }
    byWorkspace.set(field.workspaceId, [field]);
  }

  // Exactly the workspaces the loop would have queried one by one: the
  // handlers established access to each of them when they attributed a field
  // to it, and nothing here widens that set.
  const workspaceIds = [...byWorkspace.keys()];
  const [gazetteerByWorkspace, excludedCanonicalsByWorkspace] =
    await Promise.all([
      loadGazetteer({
        organizationId: context.organizationId,
        scopedDb: context.scopedDb,
        workspaceIds,
      }),
      loadAllowlist({
        organizationId: context.organizationId,
        scopedDb: context.scopedDb,
        workspaceIds,
      }),
    ]);

  for (const [workspaceId, group] of byWorkspace) {
    const catalogs = {
      type: "preloaded",
      excludedCanonicals: catalogFor(
        excludedCanonicalsByWorkspace,
        workspaceId,
      ),
      gazetteerEntries: catalogFor(gazetteerByWorkspace, workspaceId),
    } as const;
    const fieldValues = group.map((field) => field.value);
    const anonymized = await anonymizeWindowFields({
      context,
      workspaceId,
      source: { catalogs, fields: fieldValues },
      anonymize: async () => {
        const result = await anonymize({
          catalogs,
          fields: fieldValues,
          organizationId: context.organizationId,
          workspaceId,
        });
        return result.map((value) => value.fields);
      },
    });
    // Fail closed: the caller discards the whole payload, so no field of this
    // or any other group leaves unanonymized.
    if (Result.isError(anonymized)) {
      return Result.err(anonymized.error);
    }

    for (const [index, field] of group.entries()) {
      field.apply(
        normalizeTextField({
          allowEmptyFallback: false,
          fallback: field.value,
          missingFallback: ANONYMIZED_FIELD_MISSING_FALLBACK,
          value: anonymized.value[index],
        }),
      );
    }
  }
  return Result.ok(undefined);
};

/**
 * The refusal returned in place of a payload whose anonymization did not
 * complete. It carries no field text.
 */
const anonymizationFailedResult = (): InternalToolResult =>
  structuredErrorResult({
    code: "internal_error",
    message: "Tool output could not be anonymized",
    hint: MCP_INTERNAL_ERROR_HINT,
  });

/** The one matter the arguments name, else the organization. */
const refusalScope = (
  { accessibleWorkspaceIdSet, organizationId }: AuthorizedMcpRequestContext,
  args: Readonly<Record<string, unknown>>,
): string => {
  const named = new Set(
    Object.values(args)
      .flat()
      .filter(
        (value) =>
          typeof value === "string" && accessibleWorkspaceIdSet.has(value),
      ),
  );
  const [matterId] = named;
  return named.size === 1 && typeof matterId === "string"
    ? matterId
    : organizationId;
};

const withFixedWords = (error: InternalToolError): InternalToolError => {
  if (error.type === "text") {
    return { ...error, message: REFUSAL_WITHOUT_CODE_SENTENCE };
  }
  const { hint: _ownWords, ...rest } = error;
  return { ...rest, message: REFUSAL_SENTENCES[error.code] };
};

/**
 * A refusal can repeat stored text (the name a lookup matched, the value a
 * check refused), so its words leave under the same rules as a payload's. A
 * file the caller must choose keeps its id and is called by its position.
 *
 * The refusal itself always leaves: when its words cannot be masked, a fixed
 * sentence per code stands for them, so a caller never reads a server failure
 * where the item is missing or not theirs.
 */
const anonymizeErrorResult = async ({
  anonymizer,
  context,
  result,
  scopeId,
}: {
  anonymizer: EgressAnonymizer;
  context: AuthorizedMcpRequestContext;
  result: InternalToolErrorResult;
  scopeId: string;
}): Promise<InternalToolErrorResult> => {
  const error = { ...result.error };
  const issues =
    error.type === "structured"
      ? arrayOrEmpty(error.issues).map((issue) => ({ ...issue }))
      : [];
  if (error.type === "structured") {
    if (hasIssues(issues)) {
      error.issues = issues;
    }
    if (error.attachments !== undefined) {
      error.attachments = error.attachments.map(({ attachmentId }, index) => ({
        attachmentId,
        fileName: `File ${index + 1}`,
      }));
    }
  }
  const words = [
    textUnit(
      () => error.message,
      (value) => {
        error.message = value;
      },
    ),
    ...(error.type === "structured"
      ? [
          textUnit(
            () => error.hint,
            (value) => {
              error.hint = value;
            },
          ),
        ]
      : []),
    ...issues.map((issue) =>
      textUnit(
        () => issue.message,
        (value) => {
          issue.message = value;
        },
      ),
    ),
  ];
  const anonymized = await Result.tryPromise({
    try: async () =>
      await anonymizeTextFieldsByWorkspace({
        anonymizer,
        context,
        fields: runTextFieldSpecs(
          [
            textUnitTextFieldSpec({
              path: "error",
              scopeId,
              units: () => words,
            }),
          ],
          error,
        ),
      }),
    catch: (cause) =>
      new EgressAnonymizerFailedError({
        cause,
        message: "The terms to mask a refusal with could not be read",
      }),
  });
  if (Result.isError(anonymized)) {
    observeFailure(anonymized.error, { sink: EGRESS_ANONYMIZER_FAILED_SINK });
  }
  if (Result.isOk(anonymized) && Result.isOk(anonymized.value)) {
    return { status: "error", error };
  }
  for (const issue of issues) {
    issue.message = REFUSED_ARGUMENT_SENTENCE;
  }
  return { status: "error", error: withFixedWords(error) };
};

const finalizeStructured = async ({
  anonymizer,
  context,
  mode,
  plan,
}: {
  anonymizer: EgressAnonymizer;
  context: AuthorizedMcpRequestContext;
  mode: McpMode;
  plan: Extract<McpEgressPlan, { egress: "structured" }>;
}): Promise<InternalToolResult> => {
  // Anonymize the declared text fields on the whole payload first (anonymized
  // mode only), THEN window, so an entity name can never straddle a window edge
  // and placeholders stay stable across windows of one field.
  if (mode === "anonymized") {
    const anonymized = await anonymizeTextFieldsByWorkspace({
      anonymizer,
      context,
      fields: plan.textFields,
    });
    if (Result.isError(anonymized)) {
      return anonymizationFailedResult();
    }
    plan.redactInAnonymized?.();
  }

  if (plan.window) {
    const textWindow = windowTextByCursor({
      cursor: plan.window.cursor,
      maxChars: plan.window.maxChars,
      text: plan.window.read(),
    });
    if (isToolErrorResult(textWindow)) {
      return textWindow;
    }
    plan.window.apply(textWindow);
  }

  return untypedToolDataResult(plan.payload);
};

const finalizeCompatSearch = async ({
  anonymizer,
  context,
  mode,
  plan,
}: {
  anonymizer: EgressAnonymizer;
  context: AuthorizedMcpRequestContext;
  mode: McpMode;
  plan: Extract<McpEgressPlan, { egress: "compatSearch" }>;
}): Promise<InternalToolResult> => {
  // `kind` and `workspaceId` are per-hit egress attribution; both are stripped
  // before the result reaches the client.
  const results = plan.results.map((hit) => ({
    id: hit.id,
    title: hit.title,
    ...(hit.kind === "corpus" && hit.reference && { reference: hit.reference }),
    url: hit.url,
    ...(hit.kind === "corpus" && hit.source_url !== undefined
      ? { source_url: hit.source_url }
      : {}),
  }));

  // MCP access is for authorized Stella users only. In anonymized mode we still
  // search raw, non-anonymized indexed text so retrieval quality stays useful,
  // then anonymize the returned titles, grouped per workspace, before they
  // leave Stella for the AI client. A corpus hit is published law with no
  // tenant attribution to group by, so it leaves as written: the per-hit
  // `kind`, not the request mode alone, decides.
  if (mode === "anonymized") {
    const anonymized = await anonymizeTextFieldsByWorkspace({
      anonymizer,
      context,
      fields: plan.results.flatMap((hit, index) =>
        hit.kind === "corpus"
          ? []
          : [
              {
                apply: (value: string) => {
                  const target = results[index];
                  if (target) {
                    target.title = value;
                  }
                },
                value: hit.title,
                workspaceId: hit.workspaceId,
              },
            ],
      ),
    });
    if (Result.isError(anonymized)) {
      return anonymizationFailedResult();
    }
  }

  const answered = untypedToolDataResult(
    projectionPayload(COMPAT_SEARCH_OUTPUT_SCHEMA, {
      nextCursor: plan.nextCursor,
      ...(plan.paginationOutcome === undefined
        ? {}
        : { paginationOutcome: toolSearchOutcome(plan.paginationOutcome) }),
      ...(plan.jurisdictionsNotSearched === undefined
        ? {}
        : { jurisdictionsNotSearched: plan.jurisdictionsNotSearched }),
      results,
    }),
  );
  return answered;
};

const finalizeCompatFetch = async ({
  anonymizer,
  context,
  mode,
  plan,
}: {
  anonymizer: EgressAnonymizer;
  context: AuthorizedMcpRequestContext;
  mode: McpMode;
  plan: Extract<McpEgressPlan, { egress: "compatFetch" }>;
}): Promise<InternalToolResult> => {
  // The subject kind decides anonymization, not the request mode alone: a
  // matter document carries tenant-authored text, while a decision or a statute
  // is published law every reader may see as written.
  if (mode === "anonymized" && plan.subject.kind === "document") {
    const { missingText, workspaceId } = plan.subject;
    // Same boundary as anonymized search: the user may fetch a raw document
    // internally, but the AI client receives only the anonymized title/body.
    // Anonymize the whole document first, then window the redacted text so no
    // entity name is split across a window edge.
    const anonymizedPayload = await anonymizeCompatFetchPayload({
      anonymize: anonymizer.anonymize,
      context,
      text: plan.text,
      title: plan.title,
      workspaceId,
    });
    if (Result.isError(anonymizedPayload)) {
      return anonymizationFailedResult();
    }
    const anonymized = anonymizedPayload.value;

    const textWindow = windowTextByCursor({
      cursor: plan.cursor,
      maxChars: plan.maxChars,
      text: anonymized.text,
    });
    if (isToolErrorResult(textWindow)) {
      return textWindow;
    }

    return untypedToolDataResult(
      projectionPayload(COMPAT_FETCH_OUTPUT_SCHEMA, {
        id: plan.id,
        title: anonymized.title,
        text: textWindow.text,
        url: plan.url,
        ...(plan.source_url === undefined
          ? {}
          : { source_url: plan.source_url }),
        nextCursor: textWindow.nextCursor,
        metadata: {
          kind: "document",
          anonymized: true,
          anonymizedEntityCount: anonymized.anonymizedEntityCount,
          charCount: textWindow.charCount,
          missingText,
          source: "stella",
          truncated: textWindow.truncated,
          workspaceId,
        },
      }),
    );
  }

  const gaps = plan.subject.kind === "statute" ? plan.subject.gaps : [];
  const whole = { gaps, text: plan.text };
  const textWindow = windowTextByCursor({
    cursor: plan.cursor,
    maxChars: servedWindowSize(whole, plan.maxChars),
    text: plan.text,
  });
  if (isToolErrorResult(textWindow)) {
    return textWindow;
  }
  const served = windowWithGaps(whole, textWindow);

  return untypedToolDataResult(
    projectionPayload(COMPAT_FETCH_OUTPUT_SCHEMA, {
      id: plan.id,
      title: plan.title,
      ...(plan.reference && { reference: plan.reference }),
      text: served.text,
      url: plan.url,
      ...(plan.source_url === undefined ? {} : { source_url: plan.source_url }),
      nextCursor: textWindow.nextCursor,
      metadata: {
        ...compatFetchSubjectMetadata(plan.subject),
        ...statuteTextGapFields(served),
        ...(plan.subject.kind === "statute"
          ? inlineScriptWarning({
              inlineScriptVersion: plan.subject.inlineScriptVersion,
              powerOnLine: powerInWindow(plan.subject.powerSpans, textWindow),
              // An answer without `source_url` links the publisher as `url`.
              sourceUrl: plan.source_url ?? plan.url,
            })
          : {}),
        charCount: textWindow.charCount,
        source: "stella",
        truncated: textWindow.truncated,
      },
    }),
  );
};

/**
 * The subject's own half of `metadata`: its kind, plus the workspace a matter
 * document belongs to and the other kinds do not. A switch with an
 * exhaustiveness check, so a new compat subject cannot reach a client without
 * a decision here.
 */
const compatFetchSubjectMetadata = (subject: McpCompatFetchSubject) => {
  switch (subject.kind) {
    case "document":
      return {
        kind: subject.kind,
        missingText: subject.missingText,
        workspaceId: subject.workspaceId,
      };
    case "decision":
      return {
        kind: subject.kind,
        ...(subject.textState === undefined
          ? {}
          : { textState: subject.textState }),
      };
    case "statute":
      return {
        kind: subject.kind,
        documentStatus: subject.documentStatus,
        wordingCheck: subject.wordingCheck,
      };
    default:
      subject satisfies never;
      return panic("Unhandled compat fetch subject");
  }
};

const anonymizeCompatFetchPayload = async ({
  anonymize,
  context,
  text,
  title,
  workspaceId,
}: {
  anonymize: EgressAnonymize;
  context: AuthorizedMcpRequestContext;
  text: string;
  title: string;
  workspaceId: string;
}) => {
  const anonymized = await anonymize({
    catalogs: { type: "database", scopedDb: context.scopedDb },
    fields: [title, text],
    organizationId: context.organizationId,
    workspaceId,
  });
  if (Result.isError(anonymized)) {
    return Result.err(anonymized.error);
  }

  return Result.ok({
    anonymizedEntityCount: anonymized.value.entityCount,
    text: normalizeTextField({
      allowEmptyFallback: false,
      fallback: text,
      missingFallback: ANONYMIZED_FIELD_MISSING_FALLBACK,
      value: anonymized.value.fields[1],
    }),
    title: normalizeTextField({
      allowEmptyFallback: false,
      fallback: title,
      missingFallback: ANONYMIZED_FIELD_MISSING_FALLBACK,
      value: anonymized.value.fields[0],
    }),
  });
};
