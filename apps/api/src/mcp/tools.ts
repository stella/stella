import type {
  CallToolResult,
  Tool as McpTool,
} from "@modelcontextprotocol/server";
import { Panic, panic, Result } from "better-result";

import {
  AGENT_INPUT_REFUSAL_REASON,
  readFlatEntryAsBatch,
  wordSchemaRefusal,
} from "@stll/agent-input";
import { DOCUMENT_VERSION_UPLOAD_CAPABILITY_IDS } from "@stll/api-contract";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { resolveDeprecatedInputAliases } from "@stll/api-contract/mcp-deprecated-aliases";
import type { McpDeprecatedSingleRead } from "@stll/api-contract/mcp-deprecated-aliases";

import { captureError } from "@/api/lib/analytics/capture";
import { runWithStatementCeiling } from "@/api/lib/db/statement-ceiling";
import { resourcesAreVisible } from "@/api/lib/entities/resource-access";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { publicReadTimeoutError } from "@/api/lib/legal-search/public-read-timeout";
import {
  isSearchIndexUnavailable,
  isSearchIndexUnavailableBody,
} from "@/api/lib/legal-search/search-index-unavailable";
import {
  isExternalMcpToolName,
  isSkillToolName,
} from "@/api/lib/mcp-upstream/namespace";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import { admitAgentRunCall } from "@/api/mcp/agent-run-calls";
import type { McpMode } from "@/api/mcp/constants";
import {
  bindApprovedMcpAuditContext,
  type McpRequestResources,
} from "@/api/mcp/context";
import { withDeprecatedOutputAliases } from "@/api/mcp/deprecated-aliases";
import { finalizeToolEgress } from "@/api/mcp/egress";
import { refusalIssues } from "@/api/mcp/error-codes";
import type { ExactMcpToolArgs } from "@/api/mcp/exact-tool-args";
import {
  isMcpDescriptorFeatureEnabled,
  isMcpFeatureInputEnabled,
} from "@/api/mcp/feature-access";
import { dispatchGatewayToolCall } from "@/api/mcp/gateway/dispatch-call";
import {
  getGatewayMcpToolDefinition,
  isMcpToolFeatureEnabled,
  listGatewayMcpToolDefinitions,
  resolveMcpToolOutputContract,
  toMcpTools,
} from "@/api/mcp/gateway/list-tools";
import {
  EXTERNAL_MCP_SCOPE,
  type McpToolSession,
  modeAllowsGatewayTools,
  modeAllowsSkillTools,
  SKILL_TOOL_SCOPE,
} from "@/api/mcp/gateway/mode-policy";
import { templateSkillReader } from "@/api/mcp/gateway/skill-prompts";
import { hasGrantedScope } from "@/api/mcp/gateway/static-tool-visibility";
import {
  agentInputValidationError,
  normalizeObjectInputAtBoundary,
  toBoundaryNormalizationFailure,
  withInputNotes,
} from "@/api/mcp/input-normalization";
import { matterRequiredResult } from "@/api/mcp/matter-requirement";
import { observeMcpToolCall } from "@/api/mcp/observe-tool-call";
import {
  boundaryInputSchema,
  type BoundaryTool,
} from "@/api/mcp/opaque-cursor-markers";
import {
  getServedMcpToolDefinition,
  getStaticMcpToolHandler,
  type RegisteredMcpToolInput,
  type RegisteredMcpToolName,
  type UncheckedMcpToolName,
} from "@/api/mcp/static-tool-definitions";
import { scopeToolResultToSurface } from "@/api/mcp/surface-tool-mentions";
import type { ToolConfirmation } from "@/api/mcp/tool-confirmation";
import { runToolHandlerCall } from "@/api/mcp/tool-handler-call";
import { runToolWithRealtime } from "@/api/mcp/tool-realtime";
import type {
  InternalToolErrorResult,
  InternalToolResult,
  McpToolAccess,
  McpToolDefinition,
  McpToolInputSchema,
  RuntimeMcpToolOutputContract,
  ToolScope,
} from "@/api/mcp/tool-types";
import {
  caseLawSearchTimeoutResult,
  confirmationUnavailableResult,
  FEATURE_DISABLED_MESSAGE,
  featureDisabledHint,
  internalFailureResult,
  MCP_INTERNAL_ERROR_HINT,
  McpOutputContractError,
  notFoundResult,
  searchIndexUnavailableEnvelope,
  searchIndexUnavailableResult,
  serializeToolResult,
  structuredErrorResult,
  wordToolResponse,
} from "@/api/mcp/tool-utils";
import {
  type AuthorizedMcpRequestContext,
  authorizeMcpToolContext,
  mcpToolAuthorityRefusal,
} from "@/api/mcp/write-tool-authority";

const DOCUMENTS_MCP_CAPABILITY_IDS: ReadonlySet<string> = new Set(
  DOCUMENT_VERSION_UPLOAD_CAPABILITY_IDS,
);

/**
 * Central unknown-key backstop for static tools. Every curated tool derives its
 * advertised schema from a `v.strictObject` validator, so its handler already
 * rejects a key the schema does not declare; this repeats the check at dispatch
 * against the schema the client was actually shown, so a tool that ever bypasses
 * that path cannot silently swallow a typo. Top-level only: a nested payload is
 * the owning schema's business, and a schema that opts into `additionalProperties:
 * true` keeps its open contract.
 */
export type UndeclaredArgument = {
  key: string;
  /** A declared key that differs only by case or underscores, if any. */
  suggestion: string | undefined;
};

/** `matterId` and `matter_id` collapse to the same token; so do `validateOnly` and `validate_only`. */
const argumentNameToken = (name: string): string =>
  name.toLowerCase().replaceAll("_", "");

export const findUndeclaredArguments = ({
  args,
  inputSchema,
}: {
  args: Record<string, unknown>;
  inputSchema: McpToolInputSchema;
}):
  | { declared: readonly string[]; undeclared: readonly UndeclaredArgument[] }
  | undefined => {
  if (inputSchema["additionalProperties"] === true) {
    return undefined;
  }
  const { properties } = inputSchema;
  const declared = properties === undefined ? [] : Object.keys(properties);
  const undeclared = Object.keys(args)
    .filter((candidate) => !declared.includes(candidate))
    .map((key) => ({
      key,
      suggestion: declared.find(
        (name) => argumentNameToken(name) === argumentNameToken(key),
      ),
    }));
  return undeclared.length === 0 ? undefined : { declared, undeclared };
};

/**
 * Whether this call needs `confirm: true`, and what to tell a model that
 * omitted it. One switch, not two: the decision and the refusal it produces
 * cannot describe different operations.
 */
type TransportConfirmation =
  { required: false } | { required: true; message: string; hint: string };

const NO_CONFIRMATION: TransportConfirmation = { required: false };

const irreversibleConfirmation = (toolName: string): TransportConfirmation => ({
  required: true,
  message: `${toolName} is an irreversible operation and was called without confirmation`,
  hint: "This operation is irreversible. Confirm with the human user, then retry with confirm: true.",
});

const transportConfirmation = (
  definition: McpToolDefinition,
  args: Record<string, unknown>,
): TransportConfirmation => {
  const behavior = definition.destructiveBehavior;
  if (behavior === undefined) {
    return NO_CONFIRMATION;
  }

  switch (behavior.type) {
    case "always":
      return irreversibleConfirmation(definition.name);
    case "outbound":
      return {
        required: true,
        message: `${definition.name} sends data outside this workspace and was called without confirmation`,
        hint: `${behavior.reason} Show the human user exactly what will be sent, get their approval, then retry with confirm: true.`,
      };
    case "input-discriminator": {
      const value = args[behavior.property];
      return typeof value === "string" &&
        behavior.destructiveValues.includes(value)
        ? irreversibleConfirmation(definition.name)
        : NO_CONFIRMATION;
    }
    case "capability-catalog":
      // The handler resolves the selected capability from the canonical
      // catalog, then applies its target-specific confirmation gate.
      return NO_CONFIRMATION;
    case "upstream":
      // Dynamic connector tools are executed by their owning MCP server. Its
      // advertised risk remains visible to clients, while the upstream server
      // owns any operation-specific confirmation protocol.
      return NO_CONFIRMATION;
    default:
      behavior satisfies never;
      return panic("Unhandled MCP confirmation behavior");
  }
};

/**
 * Whether a call may run, and with what approval: refused when it needs a
 * confirmation the transport cannot ask for or the caller did not give.
 * Capability-catalog and upstream tools defer the final decision to their
 * owning dispatch boundary, because the selected target determines risk.
 */
type ConfirmationGate =
  | { type: "refused"; refusal: InternalToolErrorResult }
  | { type: "open"; approval: "not_required" | "confirmed" };

const confirmationGate = ({
  definition,
  args,
  toolConfirmation,
  toolName,
}: {
  definition: McpToolDefinition;
  args: Record<string, unknown>;
  toolConfirmation: ToolConfirmation | undefined;
  toolName: string;
}): ConfirmationGate => {
  const confirmation = transportConfirmation(definition, args);
  if (!confirmation.required) {
    return { type: "open", approval: "not_required" };
  }
  const unconfirmable = confirmationUnavailableResult({
    toolConfirmation,
    subject: toolName,
  });
  if (unconfirmable !== null) {
    return { type: "refused", refusal: unconfirmable };
  }
  return args["confirm"] === true
    ? { type: "open", approval: "confirmed" }
    : {
        type: "refused",
        refusal: structuredErrorResult({
          code: "confirmation_required",
          message: confirmation.message,
          hint: confirmation.hint,
        }),
      };
};

export const isDocumentsMcpCapabilityAllowed = (
  args: Record<string, unknown>,
): boolean => {
  const capability = args["capability"];
  return (
    typeof capability === "string" &&
    DOCUMENTS_MCP_CAPABILITY_IDS.has(capability)
  );
};

export const getMcpToolDefinition = async (
  toolName: string,
  context: McpRequestResources,
  mode: McpMode = "default",
): Promise<McpToolDefinition | undefined> =>
  await getGatewayMcpToolDefinition({ context, mode, toolName });

export const getMcpToolRequiredScopesHint = (
  toolName: string,
  mode: McpMode = "default",
  /** The caller's credential; without it, the tools every client is served. */
  session: McpToolSession = {},
): readonly ToolScope[] | undefined => {
  const staticTool = getServedMcpToolDefinition(toolName, { mode, session });
  if (staticTool) {
    if (staticTool.additionalScopes === undefined) {
      return [staticTool.scope];
    }
    return [staticTool.scope, ...staticTool.additionalScopes];
  }

  if (isExternalMcpToolName(toolName)) {
    return modeAllowsGatewayTools(mode) ? [EXTERNAL_MCP_SCOPE] : undefined;
  }

  if (isSkillToolName(toolName)) {
    return modeAllowsSkillTools(mode, session) ? [SKILL_TOOL_SCOPE] : undefined;
  }

  return undefined;
};

export const listMcpTools = async (
  context: McpRequestResources,
  mode: McpMode = "default",
  scopes?: readonly string[],
): Promise<McpTool[]> => {
  if (scopes === undefined) {
    return toMcpTools(await listGatewayMcpToolDefinitions({ context, mode }), {
      mode,
      context,
    });
  }

  return toMcpTools(
    await listGatewayMcpToolDefinitions({ context, mode, scopes }),
    { mode, context },
  );
};

/**
 * Whether this session could call a static tool: the surface lists it, its
 * feature is on, and the credential holds every scope it requires (the same
 * checks `tools/call` applies before dispatch).
 */
const isStaticToolCallable = ({
  context,
  grantedScopes,
  mode,
  toolName,
}: {
  context: McpRequestResources;
  grantedScopes: readonly string[];
  mode: McpMode;
  toolName: string;
}): boolean => {
  const definition = getServedMcpToolDefinition(toolName, {
    mode,
    session: context,
  });
  if (
    !definition ||
    !isMcpToolFeatureEnabled(definition.feature) ||
    !isMcpDescriptorFeatureEnabled({
      context,
      kind: "tools",
      id: definition.name,
      featureId: definition.featureId,
    })
  ) {
    return false;
  }
  return [definition.scope, ...(definition.additionalScopes ?? [])].every(
    (scope) => hasGrantedScope(grantedScopes, scope),
  );
};

type McpToolSurface = { context: McpRequestResources; mode: McpMode };

/** What can answer a call instead of the egress of its handler's result. */
export type DispatchRefusal =
  | "admission"
  | "arguments"
  | "authority"
  | "confirmation"
  | "failure"
  | "feature"
  | "reference"
  | "unknownTool";

type RefuseCall = (refusal: InternalToolErrorResult) => CallToolResult;

/**
 * The answers composed here, before or in place of a handler's. They hold
 * fixed words and the call's own arguments, so they skip `finalizeToolEgress`;
 * an answer that repeats anything a handler read belongs there instead.
 */
const createSurfaceRefusals = ({
  context,
  mode,
}: McpToolSurface): Record<DispatchRefusal, RefuseCall> => {
  const refuse: RefuseCall = (refusal) =>
    serializeToolResult(scopeToolResultToSurface(refusal, { mode, context }));
  return {
    admission: refuse,
    arguments: refuse,
    authority: refuse,
    confirmation: refuse,
    failure: refuse,
    feature: refuse,
    reference: refuse,
    unknownTool: refuse,
  };
};

const serializeForSurface = (
  result: InternalToolResult,
  {
    context,
    mode,
    outputContract,
    toolName,
  }: McpToolSurface & {
    outputContract: RuntimeMcpToolOutputContract | undefined;
    toolName: string;
  },
): CallToolResult =>
  serializeToolResult(
    scopeToolResultToSurface(result, { mode, context }),
    outputContract,
    toolName,
  );

const featureUnavailableToolResult = ({
  context,
  mode,
  toolName,
  args,
}: McpToolSurface & { toolName: string; args: Record<string, unknown> }):
  CallToolResult | undefined => {
  const definition = getServedMcpToolDefinition(toolName, {
    mode,
    session: context,
  });
  if (
    isMcpDescriptorFeatureEnabled({
      context,
      kind: "tools",
      id: toolName,
      featureId: definition?.featureId,
    })
  ) {
    if (
      definition !== undefined &&
      !isMcpFeatureInputEnabled({ context, definition, args })
    ) {
      return createSurfaceRefusals({ context, mode }).feature(
        notFoundResult("Not found"),
      );
    }
    return undefined;
  }
  return createSurfaceRefusals({ context, mode }).unknownTool(
    structuredErrorResult({
      code: "unknown_tool",
      message: `Unknown tool: ${toolName}`,
      hint: "Call tools/list for the tools available to this session.",
    }),
  );
};

type McpToolCallArgs = {
  args: Record<string, unknown>;
  context: McpRequestResources;
  mode?: McpMode;
  toolName: string;
  dependencies?: {
    dispatchGatewayToolCall: typeof dispatchGatewayToolCall;
    admitPublicRead?: typeof withMcpPublicReadAdmission;
  };
};
const unknownToolResult = (toolName: string) =>
  structuredErrorResult({
    code: "unknown_tool",
    message: `Unknown tool: ${toolName}`,
    hint: "Call tools/list for the tools available to this session.",
  });

const callGatewayTool = async ({
  args,
  context,
  mode = "default",
  toolName,
  dependencies,
}: McpToolCallArgs): Promise<CallToolResult | undefined> => {
  const gatewayResult = await (
    dependencies?.dispatchGatewayToolCall ?? dispatchGatewayToolCall
  )({
    args,
    context,
    mode,
    toolName,
  });
  if (gatewayResult) {
    if (gatewayResult.type === "external_mcp") {
      return gatewayResult.result;
    }
    // A Stella-owned dynamic family (skills) serves through its shared
    // contract exactly like a static tool: the projection is validated and a
    // violation answers with the same internal_error envelope.
    const serialized = Result.try({
      try: () =>
        serializeForSurface(gatewayResult.result, {
          context,
          mode,
          outputContract: resolveMcpToolOutputContract(toolName),
          toolName,
        }),
      catch: (error) => error,
    });
    if (Result.isError(serialized)) {
      return internalErrorResult({
        mode,
        context,
        toolName,
        error: serialized.error,
      });
    }
    // What the call delivered is a use only now that it is served.
    if (gatewayResult.uses !== undefined) {
      await recordLibraryUsesAfterCommit({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        userId: context.userId,
        uses: gatewayResult.uses,
      });
    }
    return serialized.value;
  }

  return undefined;
};

const staticToolReferenceRefusal = async ({
  context,
  definition,
  args,
  mode,
  toolName,
}: {
  context: McpRequestResources;
  definition: McpToolDefinition;
  args: Record<string, unknown>;
  mode: McpMode;
  toolName: string;
}) => {
  if (
    !(await resourcesAreVisible({
      inputs: [
        {
          schema:
            "inputSchemaSource" in definition
              ? definition.inputSchemaSource
              : definition.inputSchema,
          value: args,
        },
      ],
      scopedDb: context.scopedDb,
    }))
  ) {
    return notFoundResult("Not found");
  }
  // Before confirmation: asking a human to approve a call that cannot run
  // would only defer the same answer.
  const needsMatter = matterRequiredResult({
    args,
    context,
    saveMatterCallable: isStaticToolCallable({
      context,
      grantedScopes: context.grantedScopes,
      mode,
      toolName: "save_matter",
    }),
    toolName,
  });
  if (needsMatter !== null) {
    return needsMatter;
  }

  return null;
};

const undeclaredToolArgumentsResult = ({
  args,
  inputSchema,
}: {
  args: Record<string, unknown>;
  inputSchema: McpToolInputSchema;
}): InternalToolErrorResult | undefined => {
  const unknownArgs = findUndeclaredArguments({ args, inputSchema });
  if (unknownArgs === undefined) {
    return undefined;
  }
  const [first, ...rest] = unknownArgs.undeclared;
  if (first === undefined) {
    return undefined;
  }
  const worded = wordSchemaRefusal(inputSchema, [
    {
      path: first.key,
      unknownKey: first.key,
      parentPath: "",
      reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
    },
    ...rest.map((entry) => ({
      path: entry.key,
      unknownKey: entry.key,
      parentPath: "",
      reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
    })),
  ]);
  return structuredErrorResult({
    code: "validation_error",
    message: worded.message,
    issues: worded.issues,
    hint: worded.hint,
  });
};

type ToolArgumentsReading =
  | { type: "refused"; result: InternalToolErrorResult }
  | { type: "read"; args: Record<string, unknown>; notes: readonly string[] };

/**
 * The argument stage every static tool call passes: one entry sent beside its
 * batch is read as that batch, a key the tool does not declare is refused,
 * and each value goes through its agent-input reader.
 */
const readToolArguments = ({
  args,
  tool,
  toolName,
}: {
  args: Record<string, unknown>;
  tool: BoundaryTool & { access: McpToolAccess };
  toolName: string;
}): ToolArgumentsReading => {
  const { access, inputSchema } = tool;
  const flatEntry = readFlatEntryAsBatch({ schema: inputSchema, value: args });
  if (flatEntry.type === "ask") {
    return {
      type: "refused",
      result: agentInputValidationError({
        failure: toBoundaryNormalizationFailure([flatEntry.issue]),
        subject: `${toolName} arguments`,
      }),
    };
  }
  const callArgs = flatEntry.type === "batch" ? flatEntry.value : args;
  const undeclared = undeclaredToolArgumentsResult({
    args: callArgs,
    inputSchema,
  });
  if (undeclared !== undefined) {
    return { type: "refused", result: undeclared };
  }
  const normalized = normalizeObjectInputAtBoundary({
    access,
    exactProperties: ["confirm", "validate_only"],
    tool,
    value: callArgs,
  });
  if (!normalized.ok) {
    return {
      type: "refused",
      result: agentInputValidationError({
        failure: normalized,
        subject: `${toolName} arguments`,
      }),
    };
  }
  return {
    type: "read",
    args: normalized.value,
    notes:
      flatEntry.type === "batch"
        ? [flatEntry.note, ...normalized.notes]
        : normalized.notes,
  };
};

// Handlers never see the mode: they return either a finished result or an
// egress plan. The central pipeline applies anonymization (anonymized mode)
// before windowing; this transport boundary then serializes. Both steps run
// inside one Result so an anonymization or windowing failure is captured like
// any handler failure.
type ArgumentRefusal = ReturnType<typeof structuredErrorResult>;

/**
 * A client that listed the tools before a rename still sends the old input
 * name; the dispatcher below sees the current names only. Two names that
 * disagree are an argument error, so it is reported where argument errors
 * are: after every gate that decides whether the caller may know the tool.
 */
const dispatchMcpToolCall = async (
  call: McpToolCallArgs,
): Promise<CallToolResult> => {
  const aliased = resolveDeprecatedInputAliases(call.toolName, call.args);
  return aliased.ok
    ? await dispatchCurrentMcpToolCall({
        ...call,
        args: aliased.value,
        ...(aliased.singleRead === undefined
          ? {}
          : { singleRead: aliased.singleRead }),
      })
    : await dispatchCurrentMcpToolCall({
        ...call,
        argumentRefusal: structuredErrorResult({
          code: "validation_error",
          message: `${call.toolName} received an input under both its current and its deprecated name`,
          issues: refusalIssues(
            aliased.issues.map(({ path, message }) => ({
              path,
              message,
              reason: AGENT_INPUT_REFUSAL_REASON.conflict,
            })),
          ),
          hint: "Send each input once, under its current name.",
        }),
      });
};

/** The documents audience executes only the capabilities its upload panel uses. */
const documentsCapabilityRefusal = (
  mode: McpMode,
  toolName: string,
  args: Record<string, unknown>,
): ArgumentRefusal | undefined =>
  mode === "documents" &&
  toolName === MCP_CAPABILITY_EXECUTORS.write &&
  !isDocumentsMcpCapabilityAllowed(args)
    ? structuredErrorResult({
        code: "feature_disabled",
        message:
          "This capability is not available on the documents MCP surface",
        hint: "Use one of the upload lifecycle operations exposed by the document upload panel.",
      })
    : undefined;

const handlerContext = (
  context: AuthorizedMcpRequestContext,
  { mode, toolName }: { mode: McpMode; toolName: string },
) =>
  toolName === "fill_template" || toolName === "save_filled_template"
    ? { ...context, templateSkills: templateSkillReader(context, mode) }
    : context;

const dispatchCurrentMcpToolCall = async ({
  args,
  argumentRefusal,
  singleRead,
  context,
  mode = "default",
  toolName,
  dependencies,
}: McpToolCallArgs & {
  argumentRefusal?: ArgumentRefusal;
  singleRead?: McpDeprecatedSingleRead;
}): Promise<CallToolResult> => {
  const refuse = createSurfaceRefusals({ context, mode });
  const staticTool = getServedMcpToolDefinition(toolName, {
    mode,
    session: context,
  });
  if (staticTool) {
    // Role and credential refusals are independent of the caller's enrolment.
    const toolRefusal = mcpToolAuthorityRefusal({
      authority: context,
      definition: staticTool,
      toolName,
      userEmail: context.userEmail,
    });
    if (toolRefusal !== null) {
      return refuse.authority(structuredErrorResult(toolRefusal));
    }
  }
  const unavailableResult = featureUnavailableToolResult({
    args,
    context,
    mode,
    toolName,
  });
  if (unavailableResult !== undefined) {
    return unavailableResult;
  }

  const gatewayCall = {
    args,
    context,
    mode,
    toolName,
    ...(dependencies === undefined ? {} : { dependencies }),
  };
  if (!staticTool) {
    const gatewayResult = await callGatewayTool(gatewayCall);
    return gatewayResult ?? refuse.unknownTool(unknownToolResult(toolName));
  }
  const outputContract = resolveMcpToolOutputContract(toolName, mode);
  if (outputContract === undefined) {
    panic(`Static MCP tool is missing its output contract: ${toolName}`);
  }

  const documentsRefusal = documentsCapabilityRefusal(mode, toolName, args);
  if (documentsRefusal !== undefined) {
    return refuse.feature(documentsRefusal);
  }

  // Reject a gated-off tool even when the caller names it directly: the list
  // surface hides it, and this closes the guess-the-name bypass so the gate
  // holds on both the advertisement and the dispatch path.
  if (!isMcpToolFeatureEnabled(staticTool.feature)) {
    return refuse.feature(
      structuredErrorResult({
        code: "feature_disabled",
        message: FEATURE_DISABLED_MESSAGE,
        hint: featureDisabledHint(staticTool.feature),
      }),
    );
  }

  if (argumentRefusal !== undefined) {
    return refuse.arguments(argumentRefusal);
  }
  const read = readToolArguments({ args, tool: staticTool, toolName });
  if (read.type === "refused") {
    return refuse.arguments(read.result);
  }
  const { args: normalizedArgs, notes: inputNotes } = read;
  const authorization = authorizeMcpToolContext({
    context,
    dataAccess: context,
    definition: staticTool,
    input: normalizedArgs,
    toolName,
  });
  if (!authorization.authorized) {
    return refuse.authority(structuredErrorResult(authorization.refusal));
  }
  const authorizedContext = authorization.context;
  const handler = getStaticMcpToolHandler(toolName, mode);
  if (!handler) {
    return refuse.unknownTool(unknownToolResult(toolName));
  }

  return await runToolHandlerCall({
    toolName,
    caller: authorizedContext,
    signal: authorizedContext.request?.signal,
    admit:
      dependencies?.admitPublicRead ??
      authorizedContext.testDependencies?.admitPublicRead ??
      withMcpPublicReadAdmission,
    run: async () => {
      const gatewayResult = await callGatewayTool(gatewayCall);
      if (gatewayResult !== undefined) {
        return gatewayResult;
      }

      const finished = await Result.tryPromise({
        try: async () => {
          const referenceRefusal = await staticToolReferenceRefusal({
            context,
            definition: staticTool,
            args: normalizedArgs,
            mode,
            toolName,
          });
          if (referenceRefusal !== null) {
            return refuse.reference(referenceRefusal);
          }

          const gate = confirmationGate({
            definition: staticTool,
            args: normalizedArgs,
            toolConfirmation: context.toolConfirmation,
            toolName,
          });
          if (gate.type === "refused") {
            return refuse.confirmation(gate.refusal);
          }
          const admission = await admitAgentRunCall({
            args,
            context: authorizedContext,
            definition: staticTool,
          });
          if (admission.type === "refused") {
            return refuse.admission(admission.refusal);
          }
          const executionContext =
            gate.approval === "confirmed"
              ? bindApprovedMcpAuditContext(admission.context)
              : admission.context;
          const response = wordToolResponse(
            await runToolWithRealtime({
              args: normalizedArgs,
              context: handlerContext(executionContext, { mode, toolName }),
              handler,
              toolName,
            }),
            boundaryInputSchema(staticTool),
          );
          const finalized = await finalizeToolEgress(
            {
              context: executionContext,
              mode,
              exposure: staticTool.anonymized.exposure,
              args: normalizedArgs,
              response,
              outputSchema: outputContract.outputSchemaSource,
            },
            {
              anonymizeTextFields:
                executionContext.testDependencies?.anonymizeTextFields,
              loadAnonymizationAllowlistCanonicalsByWorkspace:
                executionContext.testDependencies
                  ?.loadAnonymizationAllowlistCanonicalsByWorkspace,
              loadAnonymizationGazetteerEntriesByWorkspace:
                executionContext.testDependencies
                  ?.loadAnonymizationGazetteerEntriesByWorkspace,
            },
          );
          return withInputNotes(
            withDeprecatedOutputAliases(
              toolName,
              serializeForSurface(finalized, {
                context,
                mode,
                outputContract,
                toolName,
              }),
              singleRead,
            ),
            inputNotes,
          );
        },
        catch: (error) => error,
      });
      if (Result.isError(finished)) {
        return internalErrorResult({
          mode,
          context,
          toolName,
          error: finished.error,
        });
      }
      return finished.value;
    },
    failed: (error) =>
      internalErrorResult({
        mode,
        context: authorizedContext,
        toolName,
        error,
      }),
  });
};

const MCP_OUTPUT_CONTRACT_SINK = failureSink({
  event: "mcp.output_contract_violated",
  expected: [],
});

/**
 * The one envelope for a handler, egress, or output-contract failure. Generic
 * message: never leak internals to the caller. `captureError` keeps the real
 * exception for observability. An output-contract violation goes through the
 * failure owner instead, which grades it a defect and logs it at ERROR: the
 * caller sees an ordinary tool error, so nothing else would surface it. A
 * search index that could not be reached is not a defect of the call, so it
 * keeps its own retryable `search_index_unavailable` envelope, and a public
 * read the request's latency budget ended keeps `public_read_timeout`.
 */
const internalErrorResult = ({
  mode,
  context,
  toolName,
  error,
}: {
  mode: McpMode;
  context: McpRequestResources;
  toolName: string;
  error: unknown;
}): CallToolResult => {
  const contractViolation =
    Panic.is(error) && McpOutputContractError.is(error.cause)
      ? error.cause
      : undefined;
  const refuse = createSurfaceRefusals({ context, mode });
  if (ActionAdmissionError.is(error)) {
    return refuse.admission(
      structuredErrorResult(actionAdmissionRefusal(error)),
    );
  }
  // A read the request's budget ended is a timeout, not the index being
  // unavailable, whatever the read was waiting on.
  if (publicReadTimeoutError(error) !== null) {
    return refuse.failure(
      internalFailureResult(error, "mcp.internalErrorResult"),
    );
  }
  if (isSearchIndexUnavailable(error)) {
    // A 503 body was observed where it was built; a thrown refusal was not.
    const refusal = isSearchIndexUnavailableBody(error)
      ? searchIndexUnavailableEnvelope()
      : searchIndexUnavailableResult(error);
    return refuse.failure(refusal);
  }
  const timeout =
    toolName === "search_case_law" ? caseLawSearchTimeoutResult(error) : null;
  if (timeout !== null) {
    return refuse.failure(timeout);
  }
  if (contractViolation !== undefined) {
    observeFailure(contractViolation, {
      sink: MCP_OUTPUT_CONTRACT_SINK,
      ctx: { source: "mcp", tool: toolName },
    });
  } else {
    captureError(
      error,
      handlerErrorContext("mcp.internalErrorResult", {
        source: "mcp",
        toolName,
      }),
    );
  }
  return refuse.failure(
    structuredErrorResult({
      code: "internal_error",
      message: "Tool execution failed",
      hint: MCP_INTERNAL_ERROR_HINT,
    }),
  );
};

const handleAnyMcpToolCall = async ({
  args,
  context,
  mode = "default",
  toolName,
  dependencies,
}: McpToolCallArgs): Promise<CallToolResult> => {
  const run = async () =>
    await runWithStatementCeiling({
      kind: "mcp",
      key: toolName,
      run: async () =>
        observeMcpToolCall({
          context,
          mode,
          toolName,
          run: async () =>
            await dispatchMcpToolCall({
              args,
              context,
              mode,
              toolName,
              ...(dependencies === undefined ? {} : { dependencies }),
            }),
        }),
    });
  return await run();
};

/**
 * The name a call carries: a registered tool's, or an unchecked one from
 * `resolveMcpToolName` (a name read at run time) or `uncheckedMcpToolName`
 * (a test or eval exemption). A plain `string` is neither.
 */
export type McpCallToolName = RegisteredMcpToolName | UncheckedMcpToolName;

/**
 * What a call carries for `TName`: the advertised input of a registered tool
 * (any one of them for a union, which `ExactMcpToolCallArgs` then holds to
 * every member), and the open record the tool's schema checks at run time
 * once an unchecked name is among them.
 */
export type McpToolCallInput<TName extends McpCallToolName> = [TName] extends [
  RegisteredMcpToolName,
]
  ? RegisteredMcpToolInput<TName>
  : Record<string, unknown>;

/** True when `TName` is one name rather than a union of several. */
type IsOneName<TName extends string> = [
  { [TKey in TName]: Exclude<TName, TKey> }[TName],
] extends [never]
  ? true
  : false;

/** The members of `TName` whose input `TArgs` does not exactly fit. */
type McpToolsRefusing<
  TArgs,
  TName extends string,
> = TName extends RegisteredMcpToolName
  ? [TArgs] extends [ExactMcpToolArgs<TArgs, RegisteredMcpToolInput<TName>>]
    ? never
    : TName
  : never;

/**
 * `TArgs` held exactly to the input `TName` advertises. For a union of names
 * the arguments must fit every member: a key one member lacks, or a required
 * key one member misses, names the members that refuse them. Once an
 * unchecked name is among them, the arguments are the open record the tool's
 * schema checks at run time.
 */
type ExactMcpToolCallArgs<TArgs, TName extends McpCallToolName> = [
  TName,
] extends [RegisteredMcpToolName]
  ? IsOneName<TName> extends true
    ? ExactMcpToolArgs<TArgs, RegisteredMcpToolInput<TName>>
    : [McpToolsRefusing<TArgs, TName>] extends [never]
      ? TArgs
      : {
          readonly "named tools that refuse these arguments": McpToolsRefusing<
            TArgs,
            TName
          >;
        }
  : Record<string, unknown>;

/**
 * A call to `handleMcpToolCall` for `TName` that sends `TArgs`. For a
 * registered name, `TArgs` is held to exactly the advertised input: an open
 * record or a key the input lacks, at any depth, fails typecheck even when the
 * object is not a fresh literal. For a union of names it must fit every one.
 * `TArgs` is bounded by `object` alone, not by the input: a bound that hangs
 * on `TName` widens the literals of a fresh argument object while it is read,
 * and inference then falls back to the bound instead of the arguments sent.
 */
export type McpToolCall<
  TName extends McpCallToolName = McpCallToolName,
  TArgs extends object = McpToolCallInput<TName> & object,
> = Omit<McpToolCallArgs, "args" | "toolName"> & {
  args: TArgs & ExactMcpToolCallArgs<TArgs, TName>;
  toolName: TName;
};

export async function handleMcpToolCall<
  const TName extends McpCallToolName = McpCallToolName,
  const TArgs extends object = never,
>(call: McpToolCall<TName, TArgs>): Promise<CallToolResult>;
export async function handleMcpToolCall(
  call: McpToolCallArgs,
): Promise<CallToolResult> {
  return await handleAnyMcpToolCall(call);
}
