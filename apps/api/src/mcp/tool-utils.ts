import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import type {
  AgentInputRefusalReason,
  RefusalInputIssue,
  RefusalInputIssues,
} from "@stll/agent-input";
import {
  AGENT_INPUT_REFUSAL_REASON,
  askForFix,
  askSentence,
  wordSchemaRefusal,
} from "@stll/agent-input";
import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";
import { isIssuedCursorCheck } from "@stll/api-contract/opaque-cursor";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { declareFailureClass } from "@stll/errors";
import {
  closestNames,
  MAX_TOOL_NAME_CHARS,
  toolNameDistance,
  toolNameKey,
} from "@stll/mcp-kit";

import {
  SEARCH_CALL_OUTCOME,
  type SearchCallOutcome,
  type SearchCallSettlement,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { unwrapStatus } from "@/api/http/status";
import { captureError } from "@/api/lib/analytics/capture";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import {
  corpusBlockTextProjection,
  type CorpusPlainTextBlock,
  projectCorpusFulltext,
} from "@/api/lib/case-law/corpus-plain-text";
import {
  servedBlockText,
  type ServedTextBlock,
} from "@/api/lib/case-law/served-paragraph-number";
import {
  parseStrippingUndeclaredKeys,
  reportToolOutputDegrade,
} from "@/api/lib/chat/tool-output-degrade";
import { maskUuids } from "@/api/lib/chat/uuid-mask";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { LegalMiss } from "@/api/lib/legal-search/legal-answer-basis";
import {
  PUBLIC_READ_TIMEOUT_CODE,
  PUBLIC_READ_TIMEOUT_HINT,
  publicReadTimeoutError,
  publicReadTimeoutRefusal,
} from "@/api/lib/legal-search/public-read-timeout";
import {
  isSearchIndexUnavailable,
  isSearchIndexUnavailableBody,
  SEARCH_INDEX_UNAVAILABLE_CODE,
  SEARCH_INDEX_UNAVAILABLE_HINT,
  SEARCH_INDEX_UNAVAILABLE_MESSAGE,
} from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";
import { findRequestBudgetExpiry } from "@/api/lib/load/request-latency-budget";
import { getAppOrigins } from "@/api/lib/mcp-connectors/app-origins";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { StableExceptionKey } from "@/api/lib/observability/exception-fingerprint";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { getRequestId } from "@/api/lib/observability/request-context";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { stripSearchHighlightMarkup } from "@/api/lib/search/highlight";
import { isRecord } from "@/api/lib/type-guards";
import { getAccessibleWorkspaceId } from "@/api/mcp/context";
import type { McpRequestContext } from "@/api/mcp/context";
import type {
  McpErrorAttachment,
  McpErrorCode,
  McpValidationIssue,
  McpValidationIssues,
} from "@/api/mcp/error-codes";
import {
  classifyHandlerRefusal,
  projectMcpRefusal,
} from "@/api/mcp/error-codes";
import { uuidInputSchema } from "@/api/mcp/input-schemas";
import type { CheckedOutput } from "@/api/mcp/output-excess-keys";
import { MCP_INTERNAL_TOOL_FAILURE } from "@/api/mcp/tool-call-outcome";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import type { ToolConfirmation } from "@/api/mcp/tool-confirmation";
import type {
  InternalToolErrorResult,
  InternalToolResult,
  InternalToolStructuredError,
  InternalToolSuccess,
  InternalToolUnwordedValidationResult,
  McpEgressPlan,
  McpToolResponse,
  RuntimeMcpToolOutputContract,
  TypedMcpToolResponse,
  WordedMcpToolResponse,
  WordedTypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

/**
 * Wrap the request-scoped recorder so audit rows written by the reused backing
 * handlers carry the resolved workspace. The MCP recorder binds workspaceId to
 * null (org-scoped); the shared handlers build events without a workspaceId, so
 * inject it here per event (an event that sets its own workspaceId wins).
 */
export const bindWorkspaceRecorder =
  (
    context: McpRequestContext,
    workspaceId: SafeId<"workspace">,
  ): AuditRecorder =>
  async (tx, event) => {
    const events: AuditEvent[] = Array.isArray(event) ? event : [event];
    // Events are freshly built by the backing handler and single-use, so stamp
    // the resolved workspace in place rather than cloning.
    for (const e of events) {
      if (e.workspaceId === undefined) {
        e.workspaceId = workspaceId;
      }
    }
    await context.recordAuditEvent(tx, events);
  };

export const DEFAULT_LIST_LIMIT = LIMITS.mcpListPageSizeDefault;
export const DEFAULT_SEARCH_LIMIT = LIMITS.mcpSearchPageSizeDefault;
export const MAX_LIST_LIMIT = LIMITS.mcpListPageSizeMax;
export const DEFAULT_COMPAT_SEARCH_LIMIT =
  LIMITS.mcpCompatSearchPageSizeDefault;

/**
 * Characters of long document text one tool response may carry. Every
 * corpus read that windows its text (decisions, statutes) uses this one
 * budget, so an agent paging one surface learns the page size of all of them.
 */
export const MCP_CONTENT_MAX_CHARS = 8000;

export const FEATURE_DISABLED_MESSAGE =
  "This feature is not enabled on this deployment";

/**
 * The next step for a `feature_disabled` refusal. Naming the deployment flag
 * tells a self-hosting operator what to set; a client can never flip it.
 */
export const featureDisabledHint = (feature: string | undefined): string =>
  feature === undefined
    ? "This deployment has this feature turned off; it cannot be enabled from the client."
    : `This deployment has ${feature} turned off; a server operator enables it by setting ${feature}=true. It cannot be enabled from the client.`;

/** Native task references use the same visibility owner as safe HTTP handlers. */
export const entityIdInputSchema = (description: string) =>
  v.pipe(
    uuidInputSchema(description),
    v.metadata({ "x-stella-resource-kind": "entity" }),
  );

export const enumProp = (description: string, values: readonly string[]) =>
  ({ type: "string", enum: values, description }) as const;

/**
 * Boolean input for a server confirmation gate declared by
 * `destructiveBehavior`. `handleMcpToolCall` requires `confirm === true` when
 * that behavior selects an irreversible operation or outbound send;
 * `destructiveHint` alone does not require confirmation. Set it only after a
 * human has approved the selected operation. Pass a custom `description` for
 * outbound sends or an operation-specific confirmation reason.
 */
export const confirmProp = (
  description = "Must be true to run this irreversible operation. Set it only after a " +
    "human user has explicitly approved the deletion.",
) =>
  ({
    type: "boolean",
    description,
  }) as const;

/**
 * A tool's successful output. `TData` is read from the return context (the
 * handler's declared output), and `data` may carry no property that type
 * lacks: a strict output schema would reject it after the handler succeeded.
 */
export const toolDataResult = <TData, TActual extends TData>(
  data: CheckedOutput<TActual, TData>,
): InternalToolSuccess<TData> => ({
  status: "success",
  data,
});

/**
 * Output for a surface without a declared output type (gateway families,
 * capability passthrough), which nothing validates against a Stella schema.
 */
export const untypedToolDataResult = (data: unknown): InternalToolSuccess => ({
  status: "success",
  data,
});

type StructuredEgressPlan<TPayload> = Extract<
  McpEgressPlan<TPayload>,
  { egress: "structured" }
>;

type StructuredEgressPlanOptions<TPayload, TActual> = Omit<
  StructuredEgressPlan<TPayload>,
  "egress" | "payload"
> & { payload: CheckedOutput<TActual, TPayload> };

/** `toolDataResult` for a payload the egress pipeline finalizes. */
export const structuredEgressPlan = <TPayload, TActual extends TPayload>({
  payload,
  ...plan
}: StructuredEgressPlanOptions<
  TPayload,
  TActual
>): StructuredEgressPlan<TPayload> => ({
  egress: "structured",
  payload,
  ...plan,
});

/** `untypedToolDataResult` for a payload the egress pipeline finalizes. */
export const untypedStructuredEgressPlan = (
  plan: Omit<StructuredEgressPlan<unknown>, "egress">,
): StructuredEgressPlan<unknown> => ({ egress: "structured", ...plan });

// TypeScript's JSON.stringify overload for `unknown` claims it always returns
// a string, but the runtime returns undefined for unsupported root values.
const stringifyJson = (value: unknown): unknown => JSON.stringify(value);

/**
 * A tool succeeded but its output failed the output schema it advertises on a
 * declared field (missing or invalid; undeclared extra keys alone are
 * stripped and reported instead). The cause of the panic
 * `serializeToolResult` raises; observed as a defect: the handler and its
 * contract disagree, so every call on that path fails until the code changes.
 */
export class McpOutputContractError extends TaggedError(
  "McpOutputContractError",
)<{
  message: string;
}> {
  static {
    declareFailureClass(this, "response_invalid");
  }
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `structuredContent` for a success. A Stella-owned tool (static, or a dynamic
 * family such as skills) projects and validates through the same executable
 * contract that generated its advertised `outputSchema`; a success without a
 * Stella contract retains the legacy object mirror.
 *
 * An error result never carries it: `structuredContent` is the tool's output,
 * and the `{ error: … }` envelope is the absence of one. A client validating
 * it against an output schema must not be handed a failure envelope in that
 * slot.
 *
 * Output whose only violation is undeclared extra keys is stripped of them
 * (the degrade shared with the chat projection) and reported as a defect; the
 * caller still gets exactly the advertised shape.
 */
const successStructuredContent = (
  result: InternalToolSuccess,
  outputContract: RuntimeMcpToolOutputContract | undefined,
  toolName: string | undefined,
): Record<string, unknown> | undefined => {
  if (outputContract === undefined) {
    return isJsonObject(result.data) ? result.data : undefined;
  }
  const projected = outputContract.project(result.data);
  const parsed = parseStrippingUndeclaredKeys(
    outputContract.outputSchemaSource,
    projected,
  );
  if (Result.isError(parsed)) {
    // Paths only, ids masked: an issue's `input` is the tool's output, which
    // carries matter content, and a dynamic key can be an id.
    const paths = parsed.error.issues.map((issue) =>
      maskUuids(v.getDotPath(issue) ?? "(root)"),
    );
    return panic(
      "MCP tool output violated its advertised contract",
      new McpOutputContractError({
        message: `MCP tool output violated its advertised contract at ${paths.join(", ")}`,
      }),
    );
  }
  const { output, undeclaredPaths } = parsed.value;
  if (undeclaredPaths.length > 0) {
    reportToolOutputDegrade({
      defect: "undeclared_fields",
      paths: undeclaredPaths,
      source: "mcp",
      toolName: toolName ?? "(unknown)",
    });
  }
  if (!isJsonObject(output)) {
    return panic("MCP tool output contract produced a non-object root");
  }
  return output;
};

/** Serialize a canonical Stella tool result at the external MCP boundary. */
export const serializeToolResult = (
  result: InternalToolResult,
  outputContract?: RuntimeMcpToolOutputContract,
  /** Telemetry only: names the tool in a degraded-output defect report. */
  toolName?: string,
): CallToolResult => {
  if (result.status === "success") {
    // A host shows the model either the text or `structuredContent`, so the
    // one text block is the JSON of the same validated object.
    const structuredContent = successStructuredContent(
      result,
      outputContract,
      toolName,
    );
    const text = stringifyJson(structuredContent ?? result.data);
    if (typeof text !== "string") {
      panic("Internal tool success data must be JSON-serializable");
    }
    return {
      content: [{ type: "text", text }],
      ...(structuredContent === undefined ? {} : { structuredContent }),
    };
  }

  if (result.error.type === "text") {
    return {
      content: [{ type: "text", text: result.error.message }],
      isError: true,
    };
  }

  const { type: _type, ...error } = result.error;
  return {
    content: [{ type: "text", text: JSON.stringify({ error }) }],
    isError: true,
    ...(result.error.code === "internal_error"
      ? { [MCP_INTERNAL_TOOL_FAILURE]: result.error[MCP_INTERNAL_TOOL_FAILURE] }
      : {}),
  };
};

/**
 * Serialize unwrapped upstream data at an external MCP adapter boundary. The
 * payload is foreign application output, not a stella projection, so it is
 * carried as text only: `structuredContent` stays a first-party field a client
 * can validate, never a slot an upstream server's shape lands in.
 */
export const serializeMcpData = (data: unknown): CallToolResult => {
  const { structuredContent: _upstream, ...result } = serializeToolResult(
    untypedToolDataResult(data),
  );
  return result;
};

/**
 * Legacy plain-text tool error. Kept for the handful of bespoke messages that
 * have no sensible machine-readable code (e.g. cross-field validation hints
 * surfaced verbatim). New code paths should prefer `structuredErrorResult`,
 * `notFoundResult`, or the `validation_error`-tagged arg parsers below so agents
 * and the CLI can branch on a stable `error.code`.
 */
export const errorResult = (message: string): InternalToolErrorResult => ({
  status: "error",
  error: { type: "text", message },
});

/**
 * Hint for an unexpected server-side failure. Kept as a shared constant so the
 * internal-error envelope reads the same wherever it is produced. The report
 * step names both calls: a hint that stops at the draft leaves the report
 * sitting in the model's context, unsent.
 *
 * One step per sentence: the dispatch boundary drops each sentence naming a
 * tool the serving surface does not list (`scopeToolResultToSurface`), so a
 * surface without the feedback tools keeps the first two: what failed, and
 * the step every caller can still take.
 */
export const MCP_INTERNAL_ERROR_HINT =
  "This is a server-side failure; changing the arguments will not fix it. Tell the human this step failed on the server, then continue without it. If this looks like a stella bug, draft a report with prepare_feedback, then send it with submit_feedback once the human approves.";

/**
 * Hint for a backing service that is temporarily unreachable. Same
 * sentence-per-step shape as {@link MCP_INTERNAL_ERROR_HINT}: the retry step
 * survives on every surface, the report step only where it can be filed.
 */
export const MCP_UPSTREAM_UNAVAILABLE_HINT =
  "Retry the same request. If the service remains unavailable, draft a report with prepare_feedback (put the request ID in context.request_id) and send it with submit_feedback once the human approves.";

/** An upstream answer that stays unusable on a retry. */
export const MCP_UPSTREAM_NOT_RETRYABLE_HINT =
  "Don't retry the same request; it fails the same way. Tell the user, and draft a report with prepare_feedback (put the request ID in context.request_id) to send with submit_feedback once the human approves.";

/**
 * Preserve the caller's current grants while adding every scope required by an
 * operation. Explicit CLI scopes replace the default consent bundle, so a hint
 * containing only the first missing scope can otherwise create another token
 * that still cannot perform a compound-scope operation.
 */
export const oauthScopeRecoveryHint = ({
  grantedScopes,
  missingScope,
  requiredScopes,
}: {
  grantedScopes: readonly string[];
  missingScope: string;
  requiredScopes: readonly string[];
}): string => {
  const requestedScopes = [
    ...new Set([...grantedScopes, ...requiredScopes]),
  ].join(",");

  return `Grant the '${missingScope}' scope by re-running OAuth consent (CLI: 'stella auth login --scopes ${requestedScopes}'), then retry.`;
};

/**
 * Structured tool-error envelope. The single text content is
 * `{"error":{"code","message","hint?","issues?","attachments?","retryable?","retryAfterMs?","requestId?"}}`;
 * `isError` is set so MCP clients still treat it as a failure. Undefined
 * `hint`/`issues`/`retryable` are omitted so the serialized shape stays minimal
 * (an empty `issues` array is treated as absent). Agents branch on `code`;
 * `hint` tells them the next step; `issues` pinpoints the failing fields on a
 * `validation_error`, which always carries at least one. `requestId` is the
 * receipt of the active request (when one is scoped) so a caller can quote the
 * failing server-side action back to an operator. The companion CLI keys its
 * exit codes off `error.code` and renders the receipt dimly.
 */
type StructuredErrorInput = {
  hint?: string | undefined;
  legalAnswer?: InternalToolStructuredError["legalAnswer"];
  attachments?: readonly McpErrorAttachment[] | undefined;
  message: string;
  retryable?: boolean | undefined;
  retryAfterMs?: number | undefined;
  contactUrl?: string | undefined;
} & (
  | { code: "validation_error"; issues: McpValidationIssues }
  | {
      code: Exclude<McpErrorCode, "validation_error">;
      issues?: readonly McpValidationIssue[] | undefined;
    }
);

export const structuredErrorResult = (
  input: StructuredErrorInput,
): InternalToolErrorResult => {
  const {
    legalAnswer,
    hint,
    attachments,
    message,
    retryable,
    retryAfterMs,
    contactUrl,
  } = input;
  const requestId = getRequestId();
  const fields = {
    type: "structured",
    message,
    ...(hint === undefined ? {} : { hint }),
    ...(legalAnswer === undefined ? {} : { legalAnswer }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(retryable === undefined ? {} : { retryable }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(contactUrl === undefined ? {} : { contactUrl }),
    ...(requestId === undefined ? {} : { requestId }),
  } as const;
  if (input.code === "validation_error") {
    return {
      status: "error",
      error: { code: input.code, ...fields, issues: input.issues },
    };
  }
  const issues =
    input.issues === undefined || input.issues.length === 0
      ? {}
      : { issues: input.issues };
  return {
    status: "error",
    error:
      input.code === "internal_error"
        ? {
            code: input.code,
            ...fields,
            ...issues,
            [MCP_INTERNAL_TOOL_FAILURE]: true,
          }
        : { code: input.code, ...fields, ...issues },
  };
};

/** Valibot validations whose failure is a value past a length bound. */
const TOO_LONG_ISSUE_TYPES: ReadonlySet<string> = new Set([
  "max_bytes",
  "max_entries",
  "max_graphemes",
  "max_length",
  "max_size",
  "max_words",
]);

/** Valibot validations whose failure is a value outside the allowed range. */
const OUT_OF_RANGE_ISSUE_TYPES: ReadonlySet<string> = new Set([
  "finite",
  "gt_value",
  "integer",
  "lt_value",
  "max_value",
  "min_bytes",
  "min_entries",
  "min_graphemes",
  "min_length",
  "min_size",
  "min_value",
  "min_words",
  "multiple_of",
  "not_value",
  "safe_integer",
  "value",
]);

/** Valibot schemas that refuse a value of another JSON type. */
const TYPE_ISSUE_TYPES: ReadonlySet<string> = new Set([
  "array",
  "boolean",
  "loose_object",
  "loose_tuple",
  "null",
  "number",
  "object",
  "record",
  "strict_object",
  "strict_tuple",
  "string",
  "tuple",
]);

const OBJECT_ISSUE_TYPES: ReadonlySet<string> = new Set([
  "loose_object",
  "object",
  "strict_object",
]);

/**
 * The closed reason for one Valibot issue, from its kind and type alone, so
 * no part of the value decides it. A format the value fails (a regex, a uuid,
 * a picklist, a custom check) is `unrecognized`: that is what those schemas
 * refuse.
 */
const valibotIssueReason = (
  issue: v.BaseIssue<unknown>,
): AgentInputRefusalReason => {
  if (issue.kind === "schema" && issue.received === "undefined") {
    return AGENT_INPUT_REFUSAL_REASON.missing;
  }
  if (OBJECT_ISSUE_TYPES.has(issue.type) && issue.expected === "never") {
    return AGENT_INPUT_REFUSAL_REASON.unknownParameter;
  }
  if (isIssuedCursorCheck(issue)) {
    return AGENT_INPUT_REFUSAL_REASON.malformedCursor;
  }
  if (issue.type === "partial_check") {
    return AGENT_INPUT_REFUSAL_REASON.conflict;
  }
  if (TOO_LONG_ISSUE_TYPES.has(issue.type)) {
    return AGENT_INPUT_REFUSAL_REASON.tooLong;
  }
  if (OUT_OF_RANGE_ISSUE_TYPES.has(issue.type)) {
    return AGENT_INPUT_REFUSAL_REASON.outOfRange;
  }
  return TYPE_ISSUE_TYPES.has(issue.type)
    ? AGENT_INPUT_REFUSAL_REASON.wrongType
    : AGENT_INPUT_REFUSAL_REASON.unrecognized;
};

/** What a failed Valibot parse reports: at least one issue. */
type ValibotIssues = readonly [v.BaseIssue<unknown>, ...v.BaseIssue<unknown>[]];

/**
 * Collect short string properties from parent objects along a Valibot issue
 * path so `wordSchemaRefusal` can narrow discriminated `anyOf`/`oneOf`
 * branches without ever echoing caller values.
 */
const activeDiscriminatorOf = (
  issue: v.BaseIssue<unknown>,
): Record<string, string> | undefined => {
  const pathItems = issue.path;
  if (pathItems === undefined || pathItems.length === 0) {
    return undefined;
  }
  const entries: [string, string][] = [];
  for (const item of pathItems) {
    if (!isRecord(item.input)) {
      continue;
    }
    for (const [key, value] of Object.entries(item.input)) {
      if (typeof value === "string" && value.length > 0 && value.length <= 64) {
        entries.push([key, value]);
      }
    }
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/**
 * Exact `label` arguments passed to `_addIssue` in the installed Valibot
 * runtime (`valibot@1.6.0`), keyed by `issue.type` for every non-schema action.
 * Schema issues always use `"type"`, except object schemas which use `"key"`
 * when the failing path leaf has `origin === "key"`.
 */
const VALIBOT_ACTION_LABELS = new Map<string, string>(
  Object.entries({
    base64: "Base64",
    bic: "BIC",
    bytes: "bytes",
    check: "input",
    check_items: "item",
    code_points: "code points",
    credit_card: "credit card",
    cuid2: "Cuid2",
    decimal: "decimal",
    digits: "digits",
    domain: "domain",
    email: "email",
    emoji: "emoji",
    empty: "length",
    ends_with: "end",
    entries: "entries",
    every_item: "item",
    excludes: "content",
    finite: "finite",
    graphemes: "graphemes",
    gt_value: "value",
    guard: "input",
    hash: "hash",
    hex_color: "hex color",
    hexadecimal: "hexadecimal",
    imei: "IMEI",
    includes: "content",
    integer: "integer",
    ip: "IP",
    ipv4: "IPv4",
    ipv6: "IPv6",
    isbn: "ISBN",
    iso_date: "date",
    iso_date_time: "date-time",
    iso_date_time_second: "date-time-second",
    iso_time: "time",
    iso_time_second: "time-second",
    iso_timestamp: "timestamp",
    iso_week: "week",
    isrc: "ISRC",
    jws_compact: "JWS compact",
    ksuid: "KSUID",
    length: "length",
    lt_value: "value",
    mac: "MAC",
    mac48: "48-bit MAC",
    mac64: "64-bit MAC",
    max_bytes: "bytes",
    max_code_points: "code points",
    max_entries: "entries",
    max_graphemes: "graphemes",
    max_length: "length",
    max_size: "size",
    max_value: "value",
    max_words: "words",
    mime_type: "MIME type",
    min_bytes: "bytes",
    min_code_points: "code points",
    min_entries: "entries",
    min_graphemes: "graphemes",
    min_length: "length",
    min_size: "size",
    min_value: "value",
    min_words: "words",
    multiple_of: "multiple",
    nanoid: "Nano ID",
    non_empty: "length",
    non_trimmed: "whitespace",
    not_bytes: "bytes",
    not_code_points: "code points",
    not_entries: "entries",
    not_graphemes: "graphemes",
    not_length: "length",
    not_size: "size",
    not_value: "value",
    not_values: "value",
    not_words: "words",
    octal: "octal",
    parse_boolean: "boolean",
    parse_json: "JSON",
    partial_check: "input",
    raw_check: "input",
    raw_transform: "input",
    regex: "format",
    rfc_email: "email",
    safe_integer: "safe integer",
    size: "size",
    slug: "slug",
    some_item: "item",
    starts_with: "start",
    stringify_json: "JSON",
    to_bigint: "bigint",
    to_date: "date",
    to_number: "number",
    to_string: "string",
    trimmed: "whitespace",
    ulid: "ULID",
    url: "URL",
    uuid: "UUID",
    value: "value",
    values: "value",
    words: "words",
  }),
);

const OBJECT_KEY_SCHEMA_TYPES = new Set([
  "loose_object",
  "object",
  "object_with_rest",
  "strict_object",
]);

/**
 * Rebuild the exact default message that the installed Valibot `_addIssue`
 * builds for `issue`. A message is schema-authored (ours) if and only if
 * `issue.message` differs from this rebuilt default.
 */
export const valibotDefaultMessage = (
  issue: v.BaseIssue<unknown>,
): string | undefined => {
  let label: string | undefined;
  if (issue.kind === "schema") {
    label =
      OBJECT_KEY_SCHEMA_TYPES.has(issue.type) &&
      issue.path?.at(-1)?.origin === "key"
        ? "key"
        : "type";
  } else {
    label = VALIBOT_ACTION_LABELS.get(issue.type);
  }
  if (label === undefined) {
    return undefined;
  }
  return `Invalid ${label}: ${
    issue.expected ? `Expected ${issue.expected} but r` : "R"
  }eceived ${issue.received}`;
};

const hasDeclaredValibotMessage = (issue: v.BaseIssue<unknown>): boolean => {
  if (isIssuedCursorCheck(issue)) {
    return true;
  }
  const defaultMessage = valibotDefaultMessage(issue);
  return defaultMessage !== undefined && issue.message !== defaultMessage;
};

/**
 * Extract path and closed reason from Valibot issues without carrying raw
 * validator text. Any issue whose message differs from the exact default
 * Valibot builds for that issue keeps its schema-authored `declaredMessage`;
 * every default issue is worded solely from the tool's served input schema at
 * the dispatch boundary.
 */
export const extractValibotIssues = (
  [first, ...rest]: ValibotIssues,
  pathAliases: Readonly<Record<string, string>> = {},
): RefusalInputIssues => {
  const toIssue = (issue: v.BaseIssue<unknown>): RefusalInputIssue => {
    const pathItems = issue.path ?? [];
    const rawKeys = pathItems
      .map((item) => item.key)
      .filter(
        (key): key is string | number =>
          typeof key === "string" || typeof key === "number",
      )
      .map(String);
    const [firstKey, ...restKeys] = rawKeys;
    const aliasedFirst =
      firstKey === undefined ? undefined : (pathAliases[firstKey] ?? firstKey);
    const aliasedKeys =
      aliasedFirst === undefined ? [] : [aliasedFirst, ...restKeys];
    const path = aliasedKeys.join(".");
    const reason = valibotIssueReason(issue);
    const keepDeclaredMessage =
      reason !== AGENT_INPUT_REFUSAL_REASON.unknownParameter &&
      hasDeclaredValibotMessage(issue);
    const unknownKey =
      reason === AGENT_INPUT_REFUSAL_REASON.unknownParameter
        ? aliasedKeys.at(-1)
        : undefined;
    const parentPath =
      unknownKey === undefined ? undefined : aliasedKeys.slice(0, -1).join(".");
    const activeDiscriminator = activeDiscriminatorOf(issue);
    return {
      path,
      reason,
      ...(keepDeclaredMessage ? { declaredMessage: issue.message } : {}),
      ...(unknownKey === undefined ? {} : { unknownKey, parentPath }),
      ...(activeDiscriminator === undefined ? {} : { activeDiscriminator }),
    };
  };
  return [toIssue(first), ...rest.map(toIssue)];
};

/**
 * Return an unworded validation refusal carrying path and reason only. The
 * dispatch boundary that owns the tool's served input schema words it through
 * {@link wordToolResponse} / {@link wordToolValidationError} before egress or
 * serialization.
 */
export const validationErrorResult = (
  issues: ValibotIssues,
  extraHint?: string,
  pathAliases?: Readonly<Record<string, string>>,
): InternalToolUnwordedValidationResult => ({
  status: "error",
  error: {
    type: "unworded_validation",
    issues: extractValibotIssues(issues, pathAliases),
    ...(extraHint === undefined ? {} : { extraHint }),
  },
});

export const isUnwordedValidationResult = (
  value: McpToolResponse,
): value is InternalToolUnwordedValidationResult =>
  "status" in value &&
  value.status === "error" &&
  value.error.type === "unworded_validation";

/**
 * Word an unworded validation refusal from the tool's served JSON Schema.
 * Appends `extraHint` only when the caller supplied one for facts the schema
 * cannot express.
 */
const joinHint = (
  wordedHint: string,
  extraHint: string | undefined,
): string => {
  if (extraHint === undefined || extraHint.trim().length === 0) {
    return wordedHint;
  }
  return wordedHint.length === 0 ? extraHint : `${wordedHint} ${extraHint}`;
};

export const wordToolValidationError = (
  unworded: InternalToolUnwordedValidationResult,
  inputSchema: Record<string, unknown>,
): InternalToolErrorResult => {
  const worded = wordSchemaRefusal(inputSchema, unworded.error.issues);
  return structuredErrorResult({
    code: "validation_error",
    message: worded.message,
    hint: joinHint(worded.hint, unworded.error.extraHint),
    issues: worded.issues,
  });
};

/** Word any unworded validation error in a handler's response from the served schema. */
export function wordToolResponse<TData>(
  response: TypedMcpToolResponse<TData>,
  inputSchema: Record<string, unknown>,
): WordedTypedMcpToolResponse<TData>;
export function wordToolResponse<TData = unknown>(
  response: McpToolResponse<TData>,
  inputSchema: Record<string, unknown>,
): WordedMcpToolResponse<TData>;
export function wordToolResponse<TData = unknown>(
  response: McpToolResponse<TData>,
  inputSchema: Record<string, unknown>,
): WordedMcpToolResponse<TData> {
  return isUnwordedValidationResult(response)
    ? wordToolValidationError(response, inputSchema)
    : response;
}

/**
 * The status a reused backing handler answered with, when it answered with
 * one rather than a payload. The HTTP core's `status(code, body)` returns an
 * `HttpStatusResponse`, `{ code, response }`; a bare `{ message }` is
 * accepted too because some
 * handlers return that shape directly. One reader for both, so a tool that
 * branches on a handler's refusal cannot read it differently from its
 * neighbour.
 */
export type HandlerStatus = { code: number | null; message: string | null };

export const handlerStatusOf = (value: unknown): HandlerStatus | null => {
  if (!isRecord(value)) {
    return null;
  }

  if (typeof value["message"] === "string") {
    return { code: null, message: value["message"] };
  }

  const response = value["response"];
  if (!isRecord(response) || typeof response["message"] !== "string") {
    return null;
  }

  return {
    code: typeof value["code"] === "number" ? value["code"] : null,
    message: response["message"],
  };
};

/** Just the message of {@link handlerStatusOf}, for a caller that only reports it. */
export const handlerResultMessage = (value: unknown): string | null =>
  handlerStatusOf(value)?.message ?? null;

export const legalNotFound = ({
  message,
  hint,
  legalAnswer,
}: {
  message: string;
  hint: string;
  legalAnswer: LegalMiss;
}) => structuredErrorResult({ code: "not_found", message, hint, legalAnswer });

/** `not_found` envelope for a resource that does not exist or is inaccessible. */
export const notFoundResult = (
  message: string,
  hint?: string,
): InternalToolErrorResult =>
  structuredErrorResult({ code: "not_found", hint, message });

/** A bounded case-law read may be retried with a narrower search. */
const CASE_LAW_SEARCH_TIMEOUT_SINK = failureSink({
  event: "mcp.case_law_search_timeout",
  expected: [],
});

/**
 * Whether a case-law search failure is its time budget running out: a
 * cancelled statement, a read the request's deadline ended (the corpus
 * database reports that as the budget's own `TimeoutError`, not a refusal), or
 * a public-read timeout, thrown or answered. Reads
 * only; `caseLawSearchTimeoutResult` records and answers the same failures.
 */
export const isCaseLawSearchTimeout = (error: unknown): boolean => {
  const response = isRecord(error) ? error["response"] : undefined;
  return (
    getPgErrorCode(error) === PG_ERROR.QUERY_CANCELED ||
    findRequestBudgetExpiry(error) !== undefined ||
    resolveHandlerError(error)?.code === PUBLIC_READ_TIMEOUT_CODE ||
    (isRecord(response) && response["code"] === PUBLIC_READ_TIMEOUT_CODE)
  );
};

/**
 * How a case-law search call that answered no page ended, from what it threw
 * or the refusal it answered, read in the order the tool reads them: an
 * expired budget before an unavailable index, and both before the caller's
 * mistake. Grades only; nothing is recorded.
 */
export const caseLawSearchFailureOutcome = (
  failure: unknown,
): SearchCallOutcome => {
  if (isCaseLawSearchTimeout(failure)) {
    return SEARCH_CALL_OUTCOME.timeout;
  }
  const handlerError = resolveHandlerError(failure);
  if (
    isSearchIndexUnavailable(failure) ||
    handlerError?.code === "upstream_unavailable"
  ) {
    return SEARCH_CALL_OUTCOME.capacity;
  }
  const status = handlerError?.status ?? unwrapStatus(failure).code;
  return status !== undefined && status < 500
    ? SEARCH_CALL_OUTCOME.refused
    : SEARCH_CALL_OUTCOME.failed;
};

/**
 * How a search tool's call ended, from the result its caller is given: the
 * tool grades its own answer, and its failures are graded alike.
 */
export const searchToolCallOutcome = <TData>(
  settled: SearchCallSettlement<InternalToolResult<TData>>,
  answerOutcome: (data: TData) => SearchCallOutcome,
): SearchCallOutcome => {
  if (settled.type === "thrown") {
    return caseLawSearchFailureOutcome(settled.error);
  }
  const response = settled.answer;
  if (response.status === "error") {
    if (response.error.type !== "structured") {
      return SEARCH_CALL_OUTCOME.failed;
    }
    // Every other code is the caller's to fix.
    const { code } = response.error;
    if (code === "public_read_timeout") {
      return SEARCH_CALL_OUTCOME.timeout;
    }
    if (
      code === SEARCH_INDEX_UNAVAILABLE_CODE ||
      code === "upstream_unavailable"
    ) {
      return SEARCH_CALL_OUTCOME.capacity;
    }
    return code === "internal_error"
      ? SEARCH_CALL_OUTCOME.failed
      : SEARCH_CALL_OUTCOME.refused;
  }
  return answerOutcome(response.data);
};

/** The public searches, which answer inside their call. */
export type PublicSearchToolName =
  "search" | "search_case_law" | "search_legislation";

/** How each search's caller narrows a read that ran out of time. */
const NARROWING_BY_TOOL = {
  search: "narrow the query",
  search_case_law:
    "use fewer queries or a narrower court, date range or provision filter",
  search_legislation: "narrow the query or its filters",
} as const satisfies Record<PublicSearchToolName, string>;

/**
 * A search that ran and did not finish in its call's time. Repeating it
 * unchanged meets the same cost, so the hint narrows it; a search that could
 * not start for capacity answers `busy` with `retryAfterMs` instead.
 */
export const publicSearchTimedOutResult = (toolName: PublicSearchToolName) =>
  structuredErrorResult({
    code: "public_read_timeout",
    message: `This ${toolName} call ran out of time before it finished. Nothing was returned, so do not treat it as an empty result.`,
    hint: `Do not repeat it unchanged: it would run out of time again. Instead, ${NARROWING_BY_TOOL[toolName]}.`,
    retryable: false,
  });

export const caseLawSearchTimeoutResult = (
  error: unknown,
): InternalToolErrorResult | null => {
  if (!isCaseLawSearchTimeout(error)) {
    return null;
  }
  // Observed as the refusal it stands for, whichever shape it arrived in: a
  // handler's returned 503 is a status body and a cancelled statement a driver
  // error, and neither grades as a timeout on its own.
  observeFailure(publicReadTimeoutRefusal(error), {
    sink: CASE_LAW_SEARCH_TIMEOUT_SINK,
    ctx: { source: "mcp" },
  });
  return publicSearchTimedOutResult("search_case_law");
};

const SEARCH_INDEX_UNAVAILABLE_SINK = failureSink({
  event: "mcp.search_index_unavailable",
  expected: [],
});

/**
 * Envelope for a search whose index could not be reached. Every tool backed
 * by the public-law search index answers it the same way, whichever path the
 * refusal took to the boundary (a thrown handler error, a failed `Result`, a
 * safe handler's or a capability's 503 body): the stable code to branch on,
 * the cause in the message, and a retry, because the arguments did not cause
 * it. It observes nothing: a 503 body answers with it directly, because
 * `searchIndexUnavailableResponse` observed the cause where it built the body.
 */
export const searchIndexUnavailableEnvelope = (): InternalToolErrorResult =>
  structuredErrorResult({
    code: SEARCH_INDEX_UNAVAILABLE_CODE,
    message: SEARCH_INDEX_UNAVAILABLE_MESSAGE,
    hint: SEARCH_INDEX_UNAVAILABLE_HINT,
    retryable: true,
  });

/**
 * The envelope for a refusal that reached the MCP boundary thrown or as a
 * failed `Result`, which nothing has observed yet: it is observed here, so an
 * index that stays away is seen.
 */
export const searchIndexUnavailableResult = (
  error: unknown,
): InternalToolErrorResult => {
  observeFailure(error, {
    sink: SEARCH_INDEX_UNAVAILABLE_SINK,
    ctx: { source: "mcp" },
  });
  return searchIndexUnavailableEnvelope();
};

/**
 * The envelope for a refusal a public-law search handler answered with (a
 * read that ran out of time, an index that could not serve it), returned or
 * thrown, or null for any other answer. The timeout is read first, so an
 * expired budget never reads as the index being down.
 */
export const searchRefusalResult = (
  answer: unknown,
): InternalToolErrorResult | null =>
  publicReadTimeoutError(answer) !== null || isSearchIndexUnavailable(answer)
    ? internalFailureResult(answer, "mcp.searchRefusal")
    : null;

/**
 * Envelope for a failed backing-handler `Result`, the single sink for the
 * `errorResult(result.error.message)` class. Every tool site that unwraps a
 * `context.safeDb(...)` / `Result.gen(() => handler(...))` failure routes here
 * instead of surfacing the raw `.message` as plain text. Pass `result.error`
 * (the `Result` error), not its message, so the cause reaches `captureError`
 * intact.
 *
 * The backing safe handlers return two distinct kinds of error, and they must
 * not be conflated:
 *  - An *expected* business failure is a `HandlerError` carrying a curated
 *    message and a 4xx status (e.g. "date is in the future" = 400, "already
 *    archived" = 409). An agent needs that message and a branchable code, so it
 *    is surfaced with the status mapped to an envelope code and the handler's
 *    own message preserved. It is *not* recorded as a telemetry error: it is
 *    normal, caller-driven flow, not a fault.
 *  - A genuine internal failure (a 5xx `HandlerError`, an `UnhandledException`
 *    or `DatabaseError` from a driver/ORM throw, or any non-`HandlerError`) is
 *    captured and returned as the same generic, code-bearing `internal_error`
 *    envelope the central pipeline's catch-all emits (see `handleMcpToolCall`),
 *    so no internal detail leaks to an external agent.
 */
export const internalFailureResult = (
  error: unknown,
  fingerprintKey: StableExceptionKey,
): InternalToolErrorResult => {
  // A read the request's budget ended is a timeout whatever it was waiting
  // on, so it is read before the dependency's own failure.
  const timeout = publicReadTimeoutError(error);
  if (timeout === null && isSearchIndexUnavailableBody(error)) {
    return searchIndexUnavailableEnvelope();
  }
  if (timeout === null && isSearchIndexUnavailable(error)) {
    return searchIndexUnavailableResult(error);
  }
  if (
    timeout === null &&
    HandlerError.is(error) &&
    error.code !== "upstream_unavailable" &&
    classifyHandlerRefusal(error.status, error.code) !== "internal_error"
  ) {
    return structuredErrorResult(projectMcpRefusal(error));
  }
  captureError(
    timeout ?? error,
    handlerErrorContext(fingerprintKey, { source: "mcp" }),
  );
  if (timeout !== null) {
    return structuredErrorResult({
      code: "public_read_timeout",
      message: timeout.message,
      hint: PUBLIC_READ_TIMEOUT_HINT,
      retryable: true,
    });
  }
  if (HandlerError.is(error) && error.code === "upstream_unavailable") {
    // The mapped error decides whether a retry can help, and the hint says
    // the same: one that cannot be retried keeps its own next step.
    const retryable = error.retryable ?? true;
    return structuredErrorResult({
      code: "upstream_unavailable",
      message: error.message,
      hint: retryable
        ? MCP_UPSTREAM_UNAVAILABLE_HINT
        : (error.hint ?? MCP_UPSTREAM_NOT_RETRYABLE_HINT),
      retryable,
      ...(error.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: error.retryAfterMs }),
    });
  }
  return structuredErrorResult({
    code: "internal_error",
    message: "Tool execution failed",
    hint: MCP_INTERNAL_ERROR_HINT,
  });
};

export { MAX_TOOL_NAME_CHARS, toolNameDistance, toolNameKey };

/**
 * Up to three known tool names closest to `target`, through the shared bounded
 * suggestion owner.
 */
export const closestToolNames = (
  target: string,
  candidates: readonly string[],
): string[] => closestNames(target, candidates);

/** A tool name as agent-facing text quotes it. */
export const quoteToolName = (name: string): string => `\`${name}\``;

/**
 * The one "did you mean" sentence every unknown-name answer uses (MCP
 * `unknown_tool` hints, capability ids, chat script functions), over labels
 * the caller already quoted. Empty when there is nothing to suggest.
 */
export const didYouMean = (labels: readonly string[]): string => {
  const [only, ...rest] = labels;
  if (only === undefined) {
    return "";
  }
  return rest.length === 0
    ? `Did you mean ${only}?`
    : `Did you mean one of ${labels.join(", ")}?`;
};

export const isToolErrorResult = (
  value: unknown,
): value is InternalToolErrorResult =>
  isRecord(value) &&
  value["status"] === "error" &&
  isRecord(value["error"]) &&
  (value["error"]["type"] === "structured" ||
    value["error"]["type"] === "text");

/**
 * The one refusal for a cursor inside the issued class that does not decode:
 * one the caller invented on a later call, or a real one that arrived cut
 * short.
 *
 * It asks rather than restarting at page one. Both readings mean the
 * position is lost, and a silent restart would hand a paging caller its
 * first page again as if it were the next one: results repeat, and a caller
 * that stops at a page it has seen concludes it has read everything. Asking
 * costs one round trip and keeps every page a caller is given the one it
 * asked for, so the hint names the restart explicitly instead.
 */
export const invalidCursorResult = ({
  cursor,
  tool,
}: {
  cursor: string;
  /** The tool that issues this cursor, named in the hint; omit when shared. */
  tool?: string | undefined;
}): InternalToolErrorResult => {
  const ask = askForFix({
    input: cursor,
    expected: `a cursor ${tool ?? "this tool"} issued`,
    hint:
      `This cursor does not decode, so the position it held is lost. Call ` +
      `${tool ?? "the tool"} again without cursor to start from the first ` +
      "page, or pass nextCursor exactly as the previous response returned it.",
    reason: AGENT_INPUT_REFUSAL_REASON.malformedCursor,
  });
  return structuredErrorResult({
    code: "validation_error",
    message: "Invalid cursor",
    issues: [{ path: "cursor", message: askSentence(ask), reason: ask.reason }],
    hint: ask.hint,
  });
};

export type TextWindowResult = {
  /** Where the window opens in the whole text. */
  start: number;
  text: string;
  charCount: number;
  nextCursor: string | null;
  truncated: boolean;
};

export type WindowBounds = {
  start: number;
  end: number;
  /** Offset to resume at for the next window, or null when fully consumed. */
  nextOffset: number | null;
};

/**
 * Resolve a half-open `[start, end)` window of `size` items into a stream of
 * `length` items, starting at `offset` (clamped into range). `nextOffset` is
 * the resume point for the next window, or null when the window reaches the
 * end. Use resolveTextWindowBounds for Unicode text windows.
 */
export const resolveWindowBounds = (
  length: number,
  offset: number,
  size: number,
): WindowBounds => {
  const start = Math.min(Math.max(offset, 0), length);
  const end = Math.min(start + size, length);

  return { start, end, nextOffset: end < length ? end : null };
};

const MAX_BMP_CODE_POINT = 0xff_ff;

type TextWindowBoundsOptions = {
  text: string;
  offset: number;
  size: number;
};

/**
 * UTF-16 cursor offsets, with windows ending on complete Unicode code points.
 * A one-unit budget includes a whole surrogate pair to guarantee progress.
 */
export const resolveTextWindowBounds = ({
  text,
  offset,
  size,
}: TextWindowBoundsOptions): WindowBounds => {
  const bounds = resolveWindowBounds(text.length, offset, size);
  const splitsCodePoint = (at: number) => {
    const previous = text.codePointAt(at - 1);
    return previous !== undefined && previous > MAX_BMP_CODE_POINT;
  };
  const start = splitsCodePoint(bounds.start) ? bounds.start - 1 : bounds.start;
  let end = bounds.end;
  if (splitsCodePoint(end)) {
    end = end - 1 > start ? end - 1 : end + 1;
  }
  return { start, end, nextOffset: end < text.length ? end : null };
};

const decodeTextWindowOffset = (
  cursor: string | undefined,
): number | InternalToolErrorResult => {
  if (cursor === undefined) {
    return 0;
  }
  const candidate = decodePaginationCursor(cursor)?.[0];
  if (
    typeof candidate !== "number" ||
    !Number.isInteger(candidate) ||
    candidate < 0
  ) {
    return invalidCursorResult({ cursor });
  }
  return candidate;
};

/**
 * Return a `maxChars` window of `text` starting at the offset encoded in
 * `cursor` (absent cursor = start). `nextCursor` is the opaque cursor for the
 * next window, or null when the window reaches the end. Callers paginate long
 * content by passing the returned `nextCursor` back as `cursor`. The size may
 * depend on where the window opens.
 */
export const windowTextByCursor = ({
  cursor,
  maxChars,
  text,
}: {
  cursor: string | undefined;
  maxChars: number | ((start: number) => number);
  text: string;
}): TextWindowResult | InternalToolErrorResult => {
  const offset = decodeTextWindowOffset(cursor);
  if (typeof offset !== "number") {
    return offset;
  }

  const { start, end, nextOffset } = resolveTextWindowBounds({
    text,
    offset,
    size: typeof maxChars === "number" ? maxChars : maxChars(offset),
  });

  return {
    start,
    text: text.slice(start, end),
    charCount: text.length,
    nextCursor:
      nextOffset === null ? null : encodePaginationCursor([nextOffset]),
    truncated: nextOffset !== null,
  };
};

export const ensureWorkspaceAccess = ({
  context,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: string;
}) => {
  const resolved = getAccessibleWorkspaceId({
    accessibleWorkspaceIdSet: context.accessibleWorkspaceIdSet,
    workspaceId,
  });
  if (resolved && context.pinServerValidatedWorkspaceId?.(resolved) === false) {
    return null;
  }
  return resolved;
};

/** Status of an accessible workspace, or undefined when it is not accessible. */
export const getWorkspaceStatus = ({
  context,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: string;
}): AccessibleWorkspace["status"] | undefined =>
  context.accessibleWorkspaceStatusById.get(workspaceId);

/**
 * Resolve an accessible workspace that is also writable. Mirrors the HTTP
 * core's `authorizeWorkspace`, which by default rejects any workspace whose
 * status is not "active": archived matters stay readable but are read-only through MCP
 * write tools. Returns the branded id when active, or an error result naming
 * the reason (not accessible vs archived). Callers that need to allow an
 * unarchive (`save_matter` with status:"active") should use
 * `ensureWorkspaceAccess` plus `getWorkspaceStatus` instead.
 */
export const ensureActiveWorkspace = ({
  context,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: string;
}): SafeId<"workspace"> | InternalToolErrorResult => {
  const resolved = getAccessibleWorkspaceId({
    accessibleWorkspaceIdSet: context.accessibleWorkspaceIdSet,
    workspaceId,
  });
  if (!resolved) {
    return notFoundResult("Matter not found or not accessible");
  }
  if (!workspaceAcceptsWrites(getWorkspaceStatus({ context, workspaceId }))) {
    return errorResult("Matter is archived; unarchive it first");
  }
  if (context.pinServerValidatedWorkspaceId?.(resolved) === false) {
    return notFoundResult("Matter not found or not accessible");
  }
  return resolved;
};

export const buildMatterUrl = (workspaceId: string) =>
  `${getAppBaseUrl()}/workspaces/${workspaceId}`;

export { buildDocumentUrl } from "@/api/lib/mcp-connectors/app-urls";

/** Return the primary reader or publisher link with its distinct source. */
export const legalCitationLinkFields = ({
  url,
  sourceUrl,
}: {
  url: string | null;
  sourceUrl: string | null;
}) => {
  const links = resolveLegalCitationLinks({
    url,
    sourceUrl,
    appOrigins: getAppOrigins(),
  });
  return {
    url: links.url,
    ...(links.type === "external" || links.source_url === undefined
      ? {}
      : { source_url: links.source_url }),
  };
};

export {
  buildCaseLawDecisionAppUrl,
  buildCaseLawDecisionUrl,
  buildLegislationDocumentAppUrl,
} from "@/api/lib/legal-search/public-law-app-urls";

/**
 * The plain text of one corpus document: its stored plain-text consolidation
 * when the corpus holds one, else the text its parsed blocks carry.
 *
 * Callers pass the blocks their own read already produced (a decision parses
 * them out of `documentAst`, a statute read hands over an AST it has parsed),
 * so nothing is parsed twice; what lives here is the projection both corpora
 * must agree on. A block with no text of its own (an unlabelled figure)
 * contributes nothing rather than a blank paragraph.
 */
export const toPlainCorpusText = ({
  blocks,
  fulltext,
}: {
  blocks: readonly (ServedTextBlock & CorpusPlainTextBlock)[] | null;
  fulltext: string | null;
}): string | null => {
  if (typeof fulltext === "string" && fulltext.length > 0) {
    return blocks === null ? fulltext : projectCorpusFulltext(blocks, fulltext);
  }
  if (blocks === null) {
    return null;
  }

  const textOf = corpusBlockTextProjection(blocks);
  return blocks
    .flatMap((block, index) => {
      const plainText = textOf(block);
      return plainText === ""
        ? []
        : [servedBlockText({ ...block, plainText }, blocks[index - 1])];
    })
    .join("\n\n");
};

/**
 * Plain text for a search snippet built for the web UI. A snippet is
 * HTML-escaped and wraps its matches in `<mark>`; an MCP client is an agent or
 * a terminal, never a browser, so the markup is noise there. The format's
 * owner (`lib/search/highlight.ts`) reads it back; what this adds is the
 * absent-snippet contract every tool here wants.
 */
export const toPlainTextSnippet = (snippet: string | null): string | null =>
  snippet === null ? null : stripSearchHighlightMarkup(snippet);

export const normalizeTextField = ({
  allowEmptyFallback = true,
  fallback,
  missingFallback,
  value,
}: {
  allowEmptyFallback?: boolean;
  fallback: string;
  missingFallback?: string;
  value: string | undefined;
}) => {
  if (value === undefined) {
    return missingFallback ?? fallback;
  }

  if (!allowEmptyFallback) {
    return value;
  }

  return value.length > 0 ? value : fallback;
};

/**
 * The refusal for a confirmation-gated call from a session that cannot
 * confirm, or null when the session may proceed to the usual `confirm` check.
 */
export const confirmationUnavailableResult = ({
  toolConfirmation = TOOL_CONFIRMATION.caller,
  subject,
}: {
  toolConfirmation?: ToolConfirmation | undefined;
  subject: string;
}): InternalToolErrorResult | null =>
  toolConfirmation === TOOL_CONFIRMATION.unavailable
    ? structuredErrorResult({
        code: "permission_denied",
        message: `${subject} needs a person's confirmation and is not available in agent runs`,
        hint: "Describe the change in your reply so the user can make it in stella; do not retry it from this run.",
      })
    : null;
