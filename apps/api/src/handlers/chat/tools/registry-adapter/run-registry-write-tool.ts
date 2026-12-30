import { panic, Result } from "better-result";

import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";

import { projectForChat } from "@/api/lib/chat/projection-schema";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { resourcesAreVisible } from "@/api/lib/entities/resource-access";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { BILLING_TOOL_HANDLERS } from "@/api/mcp/billing-tools";
import { CAPABILITY_TOOL_HANDLERS } from "@/api/mcp/capability-tools";
import type { McpRequestResources } from "@/api/mcp/context";
import { DOCUMENT_EDIT_TOOL_HANDLERS } from "@/api/mcp/document-edit-tools";
import { DOCUMENT_TOOL_HANDLERS } from "@/api/mcp/document-tools";
import { finalizeToolEgress } from "@/api/mcp/egress";
import {
  isMcpDescriptorFeatureEnabled,
  isMcpFeatureInputEnabled,
} from "@/api/mcp/feature-access";
import { FEEDBACK_TOOL_HANDLERS } from "@/api/mcp/feedback-tools";
import { isMcpToolFeatureEnabled } from "@/api/mcp/gateway/list-tools";
import { templateSkillReader } from "@/api/mcp/gateway/skill-prompts";
import {
  agentInputValidationError,
  normalizeObjectInputAtBoundary,
} from "@/api/mcp/input-normalization";
import { KNOWLEDGE_TOOL_HANDLERS } from "@/api/mcp/knowledge-tools";
import { matterRequiredResult } from "@/api/mcp/matter-requirement";
import { MATTER_TOOL_HANDLERS } from "@/api/mcp/matter-tools";
import { MEMORY_TOOL_HANDLERS } from "@/api/mcp/memory-tools";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { READER_ANNOTATION_TOOL_HANDLERS } from "@/api/mcp/reader-annotation-tools";
import { RESEARCH_ADMIN_TOOL_HANDLERS } from "@/api/mcp/research-admin-tools";
import { SITE_NOTES_TOOL_HANDLERS } from "@/api/mcp/site-notes-tools";
import {
  getChatRegistryToolDefinition,
  getStaticMcpToolOutputContract,
} from "@/api/mcp/static-tool-definitions";
import { STELLA_TOOL_HANDLERS } from "@/api/mcp/stella-tools";
import { TEMPLATE_TOOL_HANDLERS } from "@/api/mcp/template-tools";
import {
  chatToolCallEnvelope,
  runToolHandlerCall,
} from "@/api/mcp/tool-handler-call";
import { runToolWithRealtime } from "@/api/mcp/tool-realtime";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import { wordToolResponse } from "@/api/mcp/tool-utils";
import {
  ACCOUNT_ACCESS_UNAVAILABLE_MESSAGE,
  type AccountOperationCheck,
  authorizeMcpToolContext,
  hasMcpToolAuthority,
  isAccountAuthorizedForMcpTool,
} from "@/api/mcp/write-tool-authority";

import type {
  ChatProjectableToolName,
  RegistryWriteToolName,
} from "./ref-field-map";
import { WRITE_TOOL_REF_FIELD_MAP } from "./ref-field-map";
import { dehydrateRefs } from "./ref-mediation";
import { toRegistryChatToolError } from "./registry-tool-error";
import {
  describeVersionRead,
  recordCurrentVersion,
  reportShownVersionRead,
  withVersionRead,
} from "./version-read-note";

/**
 * The write registry handlers chat may drive, gathered from the per-domain
 * exports and keyed by `RegistryWriteToolName` via `satisfies`. Exhaustive by
 * construction (a second class-guard beside the ref-field map): a write tool
 * with no handler wired here cannot compile. `fill_template` is included to
 * keep the map exhaustive even though the orchestrator refuses to project it
 * (the hand-written chat tool serves it instead; see `WRITE_TOOL_REF_FIELD_MAP`).
 */
export const REGISTRY_WRITE_TOOL_HANDLERS = {
  save_matter: MATTER_TOOL_HANDLERS.save_matter,
  delete_matter: MATTER_TOOL_HANDLERS.delete_matter,
  save_contact: MATTER_TOOL_HANDLERS.save_contact,
  delete_contact: MATTER_TOOL_HANDLERS.delete_contact,
  save_task: MATTER_TOOL_HANDLERS.save_task,
  delete_task: MATTER_TOOL_HANDLERS.delete_task,
  link_matter_contact: MATTER_TOOL_HANDLERS.link_matter_contact,
  save_document: DOCUMENT_TOOL_HANDLERS.save_document,
  upload_document_version: DOCUMENT_TOOL_HANDLERS.upload_document_version,
  open_document_version_upload:
    DOCUMENT_TOOL_HANDLERS.open_document_version_upload,
  delete_document: DOCUMENT_TOOL_HANDLERS.delete_document,
  compare_documents: DOCUMENT_TOOL_HANDLERS.compare_documents,
  prepare_file_comparison: DOCUMENT_TOOL_HANDLERS.prepare_file_comparison,
  prepare_file_comparison_from_links:
    DOCUMENT_TOOL_HANDLERS.prepare_file_comparison_from_links,
  open_file_comparison: DOCUMENT_TOOL_HANDLERS.open_file_comparison,
  set_field_value: DOCUMENT_TOOL_HANDLERS.set_field_value,
  save_time_entry: BILLING_TOOL_HANDLERS.save_time_entry,
  delete_time_entry: BILLING_TOOL_HANDLERS.delete_time_entry,
  save_clause: KNOWLEDGE_TOOL_HANDLERS.save_clause,
  save_playbook: KNOWLEDGE_TOOL_HANDLERS.save_playbook,
  delete_clause: KNOWLEDGE_TOOL_HANDLERS.delete_clause,
  run_document_review: KNOWLEDGE_TOOL_HANDLERS.run_document_review,
  run_playbook: KNOWLEDGE_TOOL_HANDLERS.run_playbook,
  create_reader_annotation:
    READER_ANNOTATION_TOOL_HANDLERS.create_reader_annotation,
  update_reader_annotation:
    READER_ANNOTATION_TOOL_HANDLERS.update_reader_annotation,
  delete_reader_annotation:
    READER_ANNOTATION_TOOL_HANDLERS.delete_reader_annotation,
  add_matter_member: RESEARCH_ADMIN_TOOL_HANDLERS.add_matter_member,
  remove_matter_member: RESEARCH_ADMIN_TOOL_HANDLERS.remove_matter_member,
  update_organization_settings:
    RESEARCH_ADMIN_TOOL_HANDLERS.update_organization_settings,
  set_practice_jurisdictions: STELLA_TOOL_HANDLERS.set_practice_jurisdictions,
  fill_template: TEMPLATE_TOOL_HANDLERS.fill_template,
  save_filled_template: TEMPLATE_TOOL_HANDLERS.save_filled_template,
  reformat_into_template: TEMPLATE_TOOL_HANDLERS.reformat_into_template,
  create_template: TEMPLATE_TOOL_HANDLERS.create_template,
  configure_template_fields: TEMPLATE_TOOL_HANDLERS.configure_template_fields,
  // Non-projectable (`chatProjectable: false`): write_capability runs an
  // arbitrary catalog capability over MCP/CLI, never from chat; the orchestrator
  // refuses it before dispatch. Wired only to keep this map exhaustive.
  [MCP_CAPABILITY_EXECUTORS.write]:
    CAPABILITY_TOOL_HANDLERS[MCP_CAPABILITY_EXECUTORS.write],
  // Non-projectable (`chatProjectable: false`): chat files feedback through
  // its own UI. Wired only to keep this map exhaustive.
  submit_feedback: FEEDBACK_TOOL_HANDLERS.submit_feedback,
  // Non-projectable: chat keeps website notes through its own tool beside
  // the browser tool.
  save_site_notes: SITE_NOTES_TOOL_HANDLERS.save_site_notes,
  remember: MEMORY_TOOL_HANDLERS.remember,
  suggest_changes: DOCUMENT_EDIT_TOOL_HANDLERS.suggest_changes,
  // Account-level creation is intentionally excluded from chat projection.
  create_organization: RESEARCH_ADMIN_TOOL_HANDLERS.create_organization,
} satisfies Record<RegistryWriteToolName, McpToolHandler>;

type ProjectableRegistryWriteToolName = ChatProjectableToolName<
  typeof WRITE_TOOL_REF_FIELD_MAP
>;

const isProjectableRegistryWriteToolName = (
  toolName: RegistryWriteToolName,
): toolName is ProjectableRegistryWriteToolName =>
  WRITE_TOOL_REF_FIELD_MAP[toolName].chatProjectable;

export type RunRegistryWriteToolProps = {
  toolName: RegistryWriteToolName;
  args: Record<string, unknown>;
  context: McpRequestResources;
  refRegistry: ChatRefRegistry;
};

export type RunRegistryWriteToolDependencies = {
  isMcpToolFeatureEnabled: typeof isMcpToolFeatureEnabled;
  checkAccountOperation?: AccountOperationCheck;
};

const defaultRunRegistryWriteToolDependencies = {
  isMcpToolFeatureEnabled,
} satisfies RunRegistryWriteToolDependencies;

export const applyChatApprovalConfirmation = ({
  args,
  toolName,
}: {
  toolName: RegistryWriteToolName;
  args: Record<string, unknown>;
}): Record<string, unknown> => {
  if (toolName === "remove_matter_member") {
    return { ...args, confirm: true };
  }
  return args;
};

/**
 * Run one write MCP registry tool as a per-call chat tool. Mirrors
 * `runRegistryReadTool`; the differences are intrinsic to writes:
 *
 * - The MCP handler mutates tenant state and records its own audit event via
 *   `context.recordAuditEvent`. Chat threads its real audit recorder into
 *   `buildMcpContextFromChat`, so a projected write leaves the same audit trail
 *   an MCP or REST write would; there is no separate audit step here.
 * - The definition's declared write permissions are enforced here exactly as
 *   MCP dispatch enforces them; the handler keeps its input-specific role and
 *   workspace-status checks (`ensureActiveWorkspace`). This orchestrator also
 *   applies the feature-flag gate MCP dispatch applies.
 * - Approval is enforced upstream by the chat tool policy (`mutation` ->
 *   `needsApproval`), not here. Because the MCP handler re-validates existence
 *   and access against current state at execution time, a stale approval (the
 *   approval-requested parts never expire) simply executes against current
 *   state or fails cleanly; no separate staleness check is warranted.
 *
 * Output hydration is minimal (writes mostly return ids/acks) but the
 * fail-closed UUID backstop still runs so no raw tenant id can reach the model
 * through a write result either.
 */
const CHAT_RESOURCE_ADMISSION_FAILURE = failureSink({
  event: "chat.resource_admission_failed",
  expected: [],
});

const executeAndWordRegistryWrite = async ({
  args,
  authorizedContext,
  staticDefinition,
  toolName,
}: {
  args: Record<string, unknown>;
  authorizedContext: Parameters<typeof runToolWithRealtime>[0]["context"];
  staticDefinition: Parameters<typeof boundaryInputSchema>[0];
  toolName: RegistryWriteToolName;
}) => {
  const rawResponse = await runToolHandlerCall({
    ...chatToolCallEnvelope(authorizedContext, toolName),
    run: async () =>
      await runToolWithRealtime({
        args: applyChatApprovalConfirmation({ args, toolName }),
        context: authorizedContext,
        handler: REGISTRY_WRITE_TOOL_HANDLERS[toolName],
        toolName,
      }),
  });
  return finalizeToolEgress({
    outputSchema:
      getStaticMcpToolOutputContract(toolName)?.outputSchemaSource ??
      panic("Registry tool output contract missing"),
    context: authorizedContext,
    mode: "default",
    response: wordToolResponse(
      rawResponse,
      boundaryInputSchema(staticDefinition),
    ),
  });
};

export const runRegistryWriteTool = async (
  { toolName, args, context, refRegistry }: RunRegistryWriteToolProps,
  dependencies: RunRegistryWriteToolDependencies = defaultRunRegistryWriteToolDependencies,
): Promise<Result<unknown, ChatToolError>> => {
  if (!isProjectableRegistryWriteToolName(toolName)) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: `Tool ${toolName} is not available in chat.`,
      }),
    );
  }
  const staticDefinition =
    getChatRegistryToolDefinition(toolName) ??
    panic(`Write tool ${toolName} is missing from the static registry`);
  // The tool's declared account access, as its REST counterpart declares it.
  if (
    !isAccountAuthorizedForMcpTool(
      context.userEmail,
      staticDefinition,
      dependencies.checkAccountOperation,
    )
  ) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: ACCOUNT_ACCESS_UNAVAILABLE_MESSAGE,
      }),
    );
  }
  const entry = WRITE_TOOL_REF_FIELD_MAP[toolName];

  if ("unavailableInputParams" in entry) {
    for (const param of entry.unavailableInputParams) {
      if (Object.hasOwn(args, param)) {
        return Result.err(
          new ChatToolError({
            kind: "invalid-input",
            message: `Input ${param} is not available in chat.`,
          }),
        );
      }
    }
  }

  // Registration already withholds the tool from a member without its
  // declared permissions; this keeps the refusal on the execution path.
  if (!hasMcpToolAuthority(context, staticDefinition)) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: `Your member role does not permit ${toolName}.`,
      }),
    );
  }

  if (
    !isMcpDescriptorFeatureEnabled({
      context,
      kind: "tools",
      id: staticDefinition.name,
      featureId: staticDefinition.featureId,
    })
  ) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: "Tool is unavailable.",
      }),
    );
  }
  if (!dependencies.isMcpToolFeatureEnabled(staticDefinition.feature)) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: "This feature is not enabled on this deployment.",
      }),
    );
  }

  const dehydrated = dehydrateRefs({
    args,
    inputRefs: entry.inputRefs,
    refRegistry,
  });
  if (Result.isError(dehydrated)) {
    return Result.err(dehydrated.error);
  }

  const normalized = normalizeObjectInputAtBoundary({
    access: "write",
    exactProperties: ["confirm", "validate_only"],
    tool: staticDefinition,
    value: dehydrated.value.args,
  });
  if (!normalized.ok) {
    return Result.err(
      toRegistryChatToolError(
        agentInputValidationError({
          failure: normalized,
          subject: `${toolName} arguments`,
        }).error,
      ),
    );
  }

  if (
    !isMcpFeatureInputEnabled({
      context,
      definition: staticDefinition,
      args: normalized.value,
    })
  ) {
    return Result.err(
      new ChatToolError({ kind: "not-found", message: "Not found" }),
    );
  }

  // The exact grant of the operation the normalized input selects.
  const authorization = authorizeMcpToolContext({
    templateSkillReader,
    mode: "default",
    context,
    dataAccess: context,
    definition: staticDefinition,
    input: normalized.value,
    toolName,
  });
  if (!authorization.authorized) {
    return Result.err(
      new ChatToolError({
        kind: "unavailable",
        message: `Your member role does not permit this ${toolName} operation.`,
      }),
    );
  }
  const authorizedContext = authorization.context;

  const visible = await Result.tryPromise(
    async () =>
      await resourcesAreVisible({
        inputs: [
          {
            schema:
              "inputSchemaSource" in staticDefinition
                ? staticDefinition.inputSchemaSource
                : staticDefinition.inputSchema,
            value: normalized.value,
          },
        ],
        scopedDb: authorizedContext.scopedDb,
      }),
  );
  if (visible.isErr()) {
    observeFailure(visible.error, {
      sink: CHAT_RESOURCE_ADMISSION_FAILURE,
      ctx: { source: "chat", tool: toolName },
    });
    return Result.err(
      new ChatToolError({
        kind: "server-defect",
        message: "Tool execution failed",
        cause: visible.error,
      }),
    );
  }
  if (!visible.value) {
    return Result.err(
      new ChatToolError({ kind: "not-found", message: "Not found" }),
    );
  }

  const needsMatter = matterRequiredResult({
    args: normalized.value,
    context: authorizedContext,
    // Chat carries no OAuth scopes, and save_matter is always projected.
    saveMatterCallable: WRITE_TOOL_REF_FIELD_MAP.save_matter.chatProjectable,
    toolName,
  });
  if (needsMatter !== null) {
    return Result.err(toRegistryChatToolError(needsMatter.error));
  }

  const call = {
    args: normalized.value,
    context: authorizedContext,
    toolName,
  };
  // Named before the write: a failure after it would invite a second one.
  const versionRead = await describeVersionRead(call);
  if (Result.isError(versionRead)) {
    return Result.err(versionRead.error);
  }

  const current = recordCurrentVersion(authorizedContext);
  const finished = await executeAndWordRegistryWrite({
    args: normalized.value,
    authorizedContext: current.context,
    staticDefinition,
    toolName,
  });

  if (finished.status === "error") {
    return Result.err(toRegistryChatToolError(finished.error));
  }
  reportShownVersionRead(call);

  // Same single schema-driven pass as the read path: strict parse (an
  // undeclared field fails closed by construction), then strip, ref
  // hydration, and the fail-closed UUID invariant in one walk. Failures
  // carry only paths to telemetry, never values.
  return projectForChat({
    dehydration: dehydrated.value,
    payload: finished.data,
    refRegistry,
    schema: entry.projection,
    source: "run-registry-write-tool",
    toolName,
  }).map((payload) =>
    withVersionRead(payload, versionRead.value ?? current.savedSinceNote()),
  );
};
