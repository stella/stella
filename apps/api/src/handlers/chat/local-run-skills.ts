import { Result } from "better-result";

import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import { classifyFailure, readFailureBrand } from "@stll/errors";

import { LOCAL_RUN_MCP_MODE } from "@/api/handlers/chat/local-run-plan";
import type { LocalRunStellaTools } from "@/api/handlers/chat/local-run-prompt";
import type { AvailableChatSkill } from "@/api/lib/agent-skills/skills";
import {
  type AdmittedMcpSession,
  plannedRunCredential,
} from "@/api/lib/auth/oauth-grant-admission";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { agentRunScopes } from "@/api/mcp/agent-run-token";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { loadServedSkillTools } from "@/api/mcp/gateway/skills";
import {
  loadOfferedStaticMcpToolDefinitions,
  usableStaticMcpToolNames,
} from "@/api/mcp/gateway/static-tool-visibility";
import { plannedRunDocument } from "@/api/mcp/run-document-calls";

/** One skill a run on the member's computer can load, as its prompt lists it. */
export type LocalRunSkillTool = {
  /** The skill's slug, as a skill reference in a message names it. */
  name: string;
  /** The tool the stella MCP server serves the skill as, to this run. */
  toolName: string;
  description: string;
  source: AvailableChatSkill["source"];
};

/** What the stella MCP server serves one run, as the run's prompt names it. */
export type LocalRunMcpTools = {
  skillTools: readonly LocalRunSkillTool[];
  stellaTools: LocalRunStellaTools;
};

type LoadLocalRunMcpToolsOptions = {
  organizationId: SafeId<"organization">;
  /** The document the turn's run may suggest changes to, once it starts. */
  openDocument: ChatLocalRunDocument | null;
  /** The chat run the turn belongs to; it names the session, nothing is audited. */
  runId: string;
  userId: SafeId<"user">;
  /** The matters the run's token is minted for. */
  workspaceIds: readonly SafeId<"workspace">[];
};

/**
 * The tools the stella MCP server will serve this turn's run: the session its
 * agent-run token opens (`mcp/agent-run-token.ts`) on the surface the run is
 * handed (`LOCAL_RUN_MCP_MODE`), listed by the same functions `tools/list`
 * uses. The run's prompt names only these, so it never sends the agent to a
 * tool or skill its MCP server would refuse.
 */
export const loadLocalRunMcpTools = async ({
  openDocument,
  organizationId,
  runId,
  userId,
  workspaceIds,
}: LoadLocalRunMcpToolsOptions): Promise<
  Result<LocalRunMcpTools, HandlerError<500>>
> => {
  const session: AdmittedMcpSession = {
    credential: plannedRunCredential(runId),
    organizationId,
    scopes: [...agentRunScopes("desktop_chat")],
    userId,
    workspaceIds: [...workspaceIds],
  };
  return await Result.tryPromise({
    try: async () => {
      // The session is the run's own, not the chat request's: a turn's run
      // outlives its request, and listing tools records nothing about it.
      const context = {
        ...(await resolveMcpSessionContext(session, {
          request: new Request(getMcpResourceUrl(LOCAL_RUN_MCP_MODE), {
            method: "POST",
          }),
        })),
        // The run has no row yet, and `runId` is the client's own id: what the
        // run will be bound to is told here, never read by that id.
        runDocumentCalls: plannedRunDocument(openDocument),
      };
      const served = await loadServedSkillTools({
        context,
        mode: LOCAL_RUN_MCP_MODE,
        scopes: session.scopes,
      });
      return {
        skillTools: served.map((skill) => ({
          name: skill.name,
          toolName: skill.exposedName,
          description: skill.description,
          source: skill.source,
        })),
        stellaTools: usableStaticMcpToolNames(
          await loadOfferedStaticMcpToolDefinitions({
            audience: "model",
            context,
            mode: LOCAL_RUN_MCP_MODE,
            scopes: session.scopes,
          }),
          session.scopes,
        ),
      };
    },
    // A failed read of the member's organization state; a cause that names
    // its own failure (a lost connection, a deadline) keeps that reason.
    catch: (cause) =>
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Failed to load the tools for a run on a computer",
          cause,
        }),
        readFailureBrand(cause)?.reason ?? "organization_state_unreadable",
      ),
  });
};
