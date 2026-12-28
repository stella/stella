import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";

import { modelMayStartUninvoked } from "@/api/lib/agent-skills/invocation";
import {
  describeMissingSkillTools,
  SKILL_TOOL_AVAILABILITY_STATUS,
} from "@/api/lib/agent-skills/required-tools";
import { windowSkillResource } from "@/api/lib/agent-skills/resource-window";
import {
  recordSkillReadAudit,
  SKILL_READ_OUTCOME,
  SKILL_READ_SURFACE,
  skillUsesOf,
} from "@/api/lib/agent-skills/skill-read-audit";
import type { SkillReadOutcome } from "@/api/lib/agent-skills/skill-read-audit";
import { chatSkillId, chatSkillOrigin } from "@/api/lib/agent-skills/skills";
import {
  isExternalMcpToolName,
  isSkillToolName,
} from "@/api/lib/mcp-upstream/namespace";
import { projectionPayload } from "@/api/lib/projection-totality";
import { freshLibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import type { LibraryUse } from "@/api/lib/templates/library-usage/record";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import {
  SKILL_TOOL_INPUT,
  SKILL_TOOL_OUTPUT,
  SKILL_TOOL_OUTPUT_TYPE,
} from "@/api/mcp/gateway/dynamic-tool-policy";
import type { SkillToolOutput } from "@/api/mcp/gateway/dynamic-tool-policy";
import {
  callGatewayExternalMcpTool,
  gatewayLoadErrorResult,
} from "@/api/mcp/gateway/external-tools";
import {
  type McpToolAudience,
  modeAllowsGatewayTools,
  modeAllowsSkillTools,
} from "@/api/mcp/gateway/mode-policy";
import {
  readSkillTool,
  resolveSkillTool,
  SKILL_TOOL_READ_TYPE,
} from "@/api/mcp/gateway/skills";
import type {
  ResolvedSkillTool,
  SkillToolRead,
} from "@/api/mcp/gateway/skills";
import { getServedMcpToolDefinition } from "@/api/mcp/static-tool-definitions";
import type {
  InternalToolErrorResult,
  InternalToolResult,
} from "@/api/mcp/tool-types";
import {
  oauthScopeRecoveryHint,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
  wordToolValidationError,
} from "@/api/mcp/tool-utils";

export type GatewayDispatchDependencies = {
  callGatewayExternalMcpTool: typeof callGatewayExternalMcpTool;
  gatewayLoadErrorResult: typeof gatewayLoadErrorResult;
  readSkillTool: typeof readSkillTool;
  recordSkillReadAudit: typeof recordSkillReadAudit;
  resolveSkillTool: typeof resolveSkillTool;
};

const defaultDependencies: GatewayDispatchDependencies = {
  callGatewayExternalMcpTool,
  gatewayLoadErrorResult,
  readSkillTool,
  recordSkillReadAudit,
  resolveSkillTool,
};

const unknownToolResult = (toolName: string) =>
  structuredErrorResult({
    code: "unknown_tool",
    message: `Unknown tool: ${toolName}`,
    hint: "Call tools/list for the tools available to this session.",
  });

/**
 * A skill this session does not list because it lacks a tool the skill
 * requires. The instructions are not served: a client that ran them would
 * reach a step it cannot take. When a missing scope is the reason, the hint
 * is the OAuth recovery; otherwise the skill needs the stella app.
 */
const unavailableSkillResult = ({
  audience,
  grantedScopes,
  missingTools,
  skillName,
}: {
  audience: McpToolAudience;
  grantedScopes: readonly string[];
  missingTools: readonly string[];
  skillName: string;
}): InternalToolErrorResult => {
  const message = `The skill "${skillName}" cannot run in this session. ${describeMissingSkillTools(missingTools)}`;
  const missingScopes = [
    ...new Set(
      missingTools.flatMap((name) => {
        const definition = getServedMcpToolDefinition(name, audience);
        if (definition === undefined) {
          return [];
        }
        const { additionalScopes = [], scope } = definition;
        return [scope, ...additionalScopes].filter(
          (required) => !grantedScopes.includes(required),
        );
      }),
    ),
  ];
  const missingScope = missingScopes.at(0);
  if (missingScope !== undefined) {
    return structuredErrorResult({
      code: "missing_scope",
      message,
      hint: oauthScopeRecoveryHint({
        grantedScopes,
        missingScope,
        requiredScopes: [...missingScopes, "stella:skills"],
      }),
    });
  }
  return structuredErrorResult({
    code: "feature_disabled",
    message,
    hint: "Run this skill from a stella chat that offers those tools, or continue the task without it.",
  });
};

export type GatewayDispatchResult =
  | { type: "external_mcp"; result: CallToolResult }
  | {
      type: "internal";
      result: InternalToolResult<SkillToolOutput>;
      /** The library uses this result delivers, recorded only once it is
       *  served: a result that fails its contract is no use. */
      uses?: readonly LibraryUse[];
    };

type GatewayToolCallOptions = {
  args: Record<string, unknown>;
  context: McpRequestResources;
  mode: McpMode;
  toolName: string;
  dependencies?: GatewayDispatchDependencies;
};

export const dispatchGatewayToolCall = async ({
  args,
  context,
  mode,
  toolName,
  dependencies = defaultDependencies,
}: GatewayToolCallOptions): Promise<GatewayDispatchResult | null> => {
  if (isExternalMcpToolName(toolName)) {
    if (!modeAllowsGatewayTools(mode)) {
      return null;
    }
    return {
      type: "external_mcp",
      result: await dependencies.callGatewayExternalMcpTool({
        mode,
        args,
        context,
        toolName,
      }),
    };
  }

  if (!isSkillToolName(toolName) || !modeAllowsSkillTools(mode, context)) {
    return null;
  }

  const input = v.safeParse(SKILL_TOOL_INPUT.inputSchemaSource, args);
  if (!input.success) {
    const result = wordToolValidationError(
      validationErrorResult(input.issues),
      SKILL_TOOL_INPUT.inputSchema,
    );
    return { type: "internal", result };
  }

  let resolved: ResolvedSkillTool | null;
  try {
    resolved = await dependencies.resolveSkillTool({ context, mode, toolName });
  } catch (error) {
    return loadFaultResult({ dependencies, error });
  }
  if (resolved === null) {
    return { type: "internal", result: unknownToolResult(toolName) };
  }
  if (
    resolved.availability.status === SKILL_TOOL_AVAILABILITY_STATUS.unavailable
  ) {
    return {
      type: "internal",
      result: unavailableSkillResult({
        audience: { mode, session: context },
        grantedScopes: context.grantedScopes,
        missingTools: resolved.availability.missingTools,
        skillName: resolved.name,
      }),
    };
  }

  // A `manual` skill is not a tool on this surface (`tools/list` leaves it
  // out); it is a prompt the user starts.
  if (!modelMayStartUninvoked(resolved)) {
    return {
      type: "internal",
      result: structuredErrorResult({
        code: "unknown_tool",
        message: `The skill ${resolved.name} runs only when the user invokes it, so it is not a tool.`,
        hint: `Ask the user to start the prompt ${toolName} from their client's prompt list.`,
      }),
    };
  }

  if (
    input.output.cursor !== undefined &&
    input.output.resource === undefined
  ) {
    return {
      type: "internal",
      result: structuredErrorResult({
        code: "validation_error",
        message: "cursor needs resource",
        issues: [
          {
            path: "cursor",
            message: "A cursor continues one resource file's text.",
            reason: AGENT_INPUT_REFUSAL_REASON.conflict,
          },
        ],
        hint: `Pass the same \`resource\` the cursor came from, or call ${toolName} without \`cursor\`.`,
      }),
    };
  }

  const skill = resolved;
  const resourcePath = input.output.resource ?? null;
  const readOf = (outcome: SkillReadOutcome) => ({
    outcome,
    path: resourcePath,
    skill,
    slug: skill.name,
    surface: SKILL_READ_SURFACE.mcp,
  });
  // The use is counted by the gateway once the result is served, not here.
  const auditRead = async (outcome: SkillReadOutcome) =>
    await dependencies.recordSkillReadAudit({
      reads: [readOf(outcome)],
      recordAuditEvent: context.recordAuditEvent,
      safeDb: context.safeDb,
      use: { type: "not-counted" },
    });

  let read: SkillToolRead | null;
  try {
    read = await dependencies.readSkillTool({
      context,
      resourcePath: input.output.resource,
      skill,
    });
  } catch (error) {
    await auditRead(SKILL_READ_OUTCOME.error);
    return loadFaultResult({ dependencies, error });
  }
  if (read === null) {
    // Disabled or deleted between resolution and this read.
    await auditRead(SKILL_READ_OUTCOME.error);
    return { type: "internal", result: unknownToolResult(toolName) };
  }

  switch (read.type) {
    case SKILL_TOOL_READ_TYPE.resourceNotFound:
      await auditRead(SKILL_READ_OUTCOME.error);
      return {
        type: "internal",
        result: structuredErrorResult({
          code: "not_found",
          message: `This skill has no resource file at ${read.path}.`,
          hint: `Call ${toolName} without \`resource\` to list the skill's resource paths.`,
        }),
      };
    case SKILL_TOOL_READ_TYPE.skill:
      await auditRead(SKILL_READ_OUTCOME.success);
      // Bound to the family's shared output contract at compile time; dispatch
      // validates the served value against the same Valibot source at runtime.
      return {
        type: "internal",
        // Each served call hands the skill to the client once.
        uses: skillUsesOf(
          [readOf(SKILL_READ_OUTCOME.success)],
          freshLibraryUseOperationKey("mcp-call"),
        ),
        result: toolDataResult(
          projectionPayload(SKILL_TOOL_OUTPUT.outputSchemaSource, {
            type: SKILL_TOOL_OUTPUT_TYPE.skill,
            body: read.skill.body,
            compatibility: read.skill.compatibility,
            id: chatSkillId(read.skill),
            license: read.skill.license,
            metadata: read.skill.metadata,
            name: read.skill.name,
            origin: chatSkillOrigin(read.skill),
            resources: read.skill.resources,
            version: read.skill.version,
          }),
        ),
      };
    case SKILL_TOOL_READ_TYPE.resource: {
      const skillId = chatSkillId(read.skill);
      const window = windowSkillResource({
        content: read.content,
        cursor: input.output.cursor,
        path: read.path,
        skillId,
        skillName: read.skill.name,
      });
      if (window.type === "invalid-cursor") {
        await auditRead(SKILL_READ_OUTCOME.error);
        return {
          type: "internal",
          result: structuredErrorResult({
            code: "validation_error",
            message: "Invalid cursor",
            issues: [
              {
                path: "cursor",
                message:
                  "This cursor does not continue this resource as it is " +
                  "now: it came from another file or the file has changed.",
                reason: AGENT_INPUT_REFUSAL_REASON.foreignCursor,
              },
            ],
            hint: `Call ${toolName} with this \`resource\` and without \`cursor\` to read the file from the start.`,
          }),
        };
      }
      await auditRead(SKILL_READ_OUTCOME.success);
      return {
        type: "internal",
        result: toolDataResult(
          projectionPayload(SKILL_TOOL_OUTPUT.outputSchemaSource, {
            type: SKILL_TOOL_OUTPUT_TYPE.resource,
            charCount: window.charCount,
            content: window.content,
            id: skillId,
            name: read.skill.name,
            nextCursor: window.nextCursor,
            path: read.path,
          }),
        ),
      };
    }
    default: {
      read satisfies never;
      return panic("skill tool read returned an unknown type");
    }
  }
};

/**
 * A load fault means we cannot tell whether the skill exists: answer with a
 * retryable error, never a definitive `unknown_tool`.
 */
const loadFaultResult = ({
  dependencies,
  error,
}: {
  dependencies: GatewayDispatchDependencies;
  error: unknown;
}): GatewayDispatchResult => {
  const loadError = dependencies.gatewayLoadErrorResult(error);
  if (loadError) {
    return { type: "internal", result: loadError };
  }
  throw error;
};
