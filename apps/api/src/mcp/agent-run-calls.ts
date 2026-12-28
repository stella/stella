import { panic, Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import type {
  AdmittedRunCall,
  RunCallAdmission,
} from "@/api/lib/desktop-runner/tool-grants";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { bindAdmittedRunCall } from "@/api/mcp/context";
import type {
  InternalToolErrorResult,
  McpToolDefinition,
} from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

export type AdmitAgentRunCall = (call: {
  owner: { userId: SafeId<"user">; organizationId: SafeId<"organization"> };
  runId: string;
  toolName: string;
  args: Record<string, unknown>;
}) => Promise<Result<RunCallAdmission, DatabaseError>>;

export type AdmittedAgentRunCall = AdmittedRunCall & {
  approval: { type: "approved"; requestId: string } | { type: "unasked" };
  /** The arguments the member was asked about, before any normalization. */
  args: Record<string, unknown>;
};

type AdmitAgentRunCallOptions = {
  /** The arguments as the client sent them, before any normalization. */
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
  definition: McpToolDefinition;
};

type AgentRunCallAdmission =
  | { type: "admitted"; context: AuthorizedMcpRequestContext }
  | { type: "refused"; refusal: InternalToolErrorResult };

/**
 * Let a call of a tool the member approves (`memberApproval`) through for the
 * run its credential names, once per approval. Every other tool passes.
 */
export const admitAgentRunCall = async ({
  args,
  context,
  definition,
}: AdmitAgentRunCallOptions): Promise<AgentRunCallAdmission> => {
  if (definition.memberApproval === undefined) {
    return { type: "admitted", context };
  }
  const { admitRunCall, credential, organizationId, userId } = context;
  if (credential?.type !== "agent_run" || admitRunCall === undefined) {
    return panic(
      `${definition.name} was called over MCP outside a run of the member`,
    );
  }
  const admission = await admitRunCall({
    owner: { organizationId, userId },
    runId: credential.runId,
    toolName: definition.name,
    args,
  });
  if (Result.isError(admission)) {
    return {
      type: "refused",
      refusal: internalFailureResult(
        admission.error,
        "mcp.agent_run_call.admission_error",
      ),
    };
  }
  switch (admission.value.type) {
    case "approved":
    case "unasked": {
      const { run, ...approval } = admission.value;
      return {
        type: "admitted",
        context: bindAdmittedRunCall(context, { ...run, approval, args }),
      };
    }
    case "not_approved":
      return {
        type: "refused",
        refusal: structuredErrorResult({
          code: "confirmation_required",
          message: `The member has not approved this ${definition.name} call, so it did not run.`,
          hint: `Call ${definition.name} again as one of your own tools and the member is asked. If no question reaches them, tell them to update stella on this computer, and continue without it.`,
        }),
      };
    case "run_unavailable":
      return {
        type: "refused",
        refusal: structuredErrorResult({
          code: "not_found",
          message: `This run has ended or was told to stop, so ${definition.name} did not run.`,
          hint: "Do not call it again. The member can send a new message in the chat.",
        }),
      };
    default:
      admission.value satisfies never;
      return panic("Unhandled run call admission");
  }
};
